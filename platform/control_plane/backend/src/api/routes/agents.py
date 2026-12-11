"""Agents registry — backed by AWS Agent Registry (record type AGENT, tag Kind=agent).

Sibling of `a2a.py`. Both routes write records with `recordType=AGENT`
in the AVA registry, but they use different `Kind` tags to distinguish
UX-visible categories:

  * A2A Servers  → tag Kind=a2a   — A2A-protocol peers with an
                    AgentCard at /.well-known/agent.json (Agent-to-
                    Agent protocol).
  * Agents       → tag Kind=agent — anything else callable — Bedrock
                    AgentCore Runtime agents, Kiro / DevOps / Security
                    frontier agents, deployed harnesses registered as
                    peers. No AgentCard requirement; runtime_ref points
                    at whatever endpoint or runtime ARN the caller uses.

Data blob (`descriptors.custom.data`) shape:
  {
    "name":        display_name,
    "runtime":     "bedrock-agentcore-runtime" | "openai-compat" | "custom" | ...,
    "runtime_ref": ARN / URL / opaque identifier,
    "capabilities": ["capA", "capB"],
    "auth_hint":    "none" | "aws-sigv4" | "oauth2" | "bearer" | "api-key",
    "description":  string,
    "curated_id":   optional back-ref to agents_curated.json entry,
  }

Response shape mirrors a2a.py's — the frontend consumes both list
endpoints the same way.
"""

from __future__ import annotations

import json
import logging
import os
from typing import Any, Dict, List, Optional

from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends as RBACDepends, Header, HTTPException, Request
from pydantic import BaseModel, Field

from core.rbac import Role, audit_actor, require_role
from core.security_utils import mask_arn
from services import agent_context_service as ctx
from services import agent_registry_client as reg
from services import approval_policy_engine as policy

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/agents", tags=["agents"])


def _curated_path() -> str:
    return os.path.join(
        os.path.dirname(os.path.dirname(os.path.dirname(__file__))),
        "data",
        "agents_curated.json",
    )


# ─── Shapes ─────────────────────────────────────────────────────────────


class AgentCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    runtime: str = Field(
        default="bedrock-agentcore-runtime",
        description="Runtime kind — bedrock-agentcore-runtime | bedrock-agentcore-harness | openai-compat | custom",
    )
    runtime_ref: str = Field(..., min_length=4, description="Endpoint URL, runtime ARN, or opaque runtime identifier")
    description: Optional[str] = None
    capabilities: List[str] = Field(default_factory=list, description="Free-form capability tags")
    auth_hint: str = Field(default="none", description="none | aws-sigv4 | oauth2 | bearer | api-key")
    category: str = Field(default="custom")
    source: str = Field(default="custom", description="custom | curated")
    curated_id: Optional[str] = None


class AgentUpdate(BaseModel):
    name: Optional[str] = None
    runtime: Optional[str] = None
    runtime_ref: Optional[str] = None
    description: Optional[str] = None
    capabilities: Optional[List[str]] = None
    auth_hint: Optional[str] = None
    category: Optional[str] = None


_STATUS_MAP: Dict[str, str] = {
    "APPROVED":         "active",
    "PENDING_APPROVAL": "pending",
    "DRAFT":            "pending",
    "REJECTED":         "rejected",
    "DEPRECATED":       "deprecated",
    "CREATING":         "pending",
    "UPDATING":         "pending",
    "CREATE_FAILED":    "failed",
    "UPDATE_FAILED":    "failed",
}


def _to_ui(record: Dict[str, Any]) -> Dict[str, Any]:
    """Translate a registry record into the frontend shape.

    Data blob lives under `descriptors.custom.data` (Agents don't have
    the a2aAgentCard descriptor — they aren't A2A protocol). We use the
    `custom` descriptor for the generic-agent case.
    """
    descriptor = ((record.get("descriptors") or {}).get("custom") or {})
    data = descriptor.get("dataParsed") or {}
    status_upper = record.get("status", "")
    return {
        "agent_id":     record.get("recordId") or "",
        # MASKED. `recordArn` is arn:aws:agent-registry:<region>:<account>:registry/<id>/record/<id>,
        # so returning it raw published the real 12-digit account id in this endpoint's
        # response body - measured against the live backend 2026-10-28: one match for
        # [0-9]{12} in GET /api/v1/agents/list, and `grep -c mask` over this file returned 0.
        #
        # Nothing rendered the field, so it was not yet on screen. That is not a defence:
        # this repo's masking obligation is on the API RESPONSE, not the component, precisely
        # because the gap between "returned" and "rendered" is one JSX line by someone who
        # has no reason to suspect the payload is unsafe. The frontend type carrying it
        # (components/agents/api.ts) was written while this was unmasked.
        #
        # mask_arn reduces to the resource tail AND re-masks an account id embedded in the
        # resource NAME, which matters here only for the second pass - but it costs nothing
        # and the tail is all a caller can use. No information is lost: the tail is the
        # record id, which is already returned above as `agent_id`.
        "record_arn":   mask_arn(record.get("recordArn") or "") or "",
        "name":         record.get("displayName") or data.get("name") or record.get("name") or "",
        "runtime":      data.get("runtime", ""),
        "runtime_ref":  data.get("runtime_ref", ""),
        "description":  record.get("description") or data.get("description", ""),
        "capabilities": data.get("capabilities") or [],
        "auth_hint":    data.get("auth_hint", "none"),
        "category":     data.get("category", "custom"),
        "source":       data.get("source", "custom"),
        "curated_id":   data.get("curated_id"),
        "status":       _STATUS_MAP.get(status_upper, status_upper.lower() or "unknown"),
        "status_raw":   status_upper,
        "created_at":   record.get("createdAt") or "",
        "updated_at":   record.get("updatedAt") or "",
    }


# ─── Routes ─────────────────────────────────────────────────────────────


@router.get("/curated")
def list_curated(_=RBACDepends(require_role(Role.VIEWER))):
    """Reference Agents — official AWS frontier agents + sample FSI patterns."""
    path = _curated_path()
    if not os.path.exists(path):
        return {"agents": [], "warning": f"agents_curated.json not found at {path}"}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        logger.error(f"failed to read agents_curated.json: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# SYNC ON PURPOSE - do NOT restore `async def` on the handlers in this module.
#
# They call the agent-registry boto3 client, which is synchronous. Declared `async`,
# that sync call runs ON the event loop and blocks every other request in the
# process. Measured 2026-10-22: one GET /api/v1/agents/list never returned and took
# the WHOLE backend with it - /ping went from ~5ms to timing out, and stayed down for
# 8+ minutes after the client had given up. Agent Registry is a core nav item, so a
# single click ended the session; it also made several Govern pages render seeded
# data or hang on a skeleton, because their hooks await a Promise.allSettled that
# included this call.
#
# None of these handlers awaits anything, so `def` is the whole fix: FastAPI runs a
# sync handler in a threadpool, where a slow boto3 call blocks only its own worker.
# The client is separately bounded (connect 3s / read 5s / 1 attempt) in
# services/agent_registry_client.py - belt and braces, because a threadpool that
# fills up is its own outage.
@router.get("/list")
def list_agents(_=RBACDepends(require_role(Role.VIEWER))):
    """Registered Agents — AGENT records tagged Kind=agent (NOT a2a)."""
    if not reg._registry_id():
        return {
            "agents": [],
            "warning": "AGENT_REGISTRY_ID is empty; registry not configured on this backend.",
        }
    try:
        records = reg.list_records(record_type="AGENT", tag_filter={"Kind": "agent"})
        return {"agents": [_to_ui(r) for r in records]}
    except ClientError as e:
        logger.error(f"list Agents records failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/{record_id}/context")
def get_agent_context(record_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Nine sections of per-agent governance context, each with its own live/source/note.

    LAZY ON PURPOSE. The role-occupancy walk alone is ~40 AWS calls, which is affordable
    when an operator expands ONE agent and is not affordable per list row. The frontend
    calls this on expand, never on render.

    VIEWER, because every section is a read. Nothing here mutates, and the act-on-agent
    affordance is a navigation link - the destructive controls keep their own ADMIN gates.

    NO HTTPException FOR A DEGRADED SECTION. A section that could not be read comes back
    with live=False and a note saying so, inside a 200. Raising would discard the eight
    sections that DID read, and a 4xx surfaces in the UI as a generic "request failed",
    which reads as transient when the fact is usually permanent. Only a total failure to
    read the registry record degrades the envelope, and even that is a 200 with every
    section enumerated as unmeasured - except a genuine 404, which is a real answer about
    a record that does not exist.
    """
    try:
        return ctx.build_agent_context(record_id)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code in ("ResourceNotFoundException", "NotFoundException"):
            raise HTTPException(status_code=404, detail=f"Record {record_id} not found")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/{agent_id}")
def get_agent(agent_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    try:
        rec = reg.get_record(agent_id)
        return _to_ui(rec)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code in ("ResourceNotFoundException", "NotFoundException"):
            raise HTTPException(status_code=404, detail=f"Agent {agent_id} not found")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("", status_code=201)
def register_agent(
    req: AgentCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=RBACDepends(require_role(Role.OPERATOR)),
):
    """Publish an Agent. Policy engine decides auto-approve vs. queue vs. deny.

    OPERATOR, raised from the VIEWER level this carried until 2026-11-15.

    WHY IT WAS WRONG. `Role.VIEWER` is 0 and `require_role` refuses `user_role < min_role`,
    so the viewer level authenticates the caller and then draws no line between the three
    roles. That is correct on a free read and wrong here, because this handler calls
    `reg.create_record` and persists an AWS Agent Registry record.

    WHY THE "REQUESTER REGISTERS, OPERATOR APPROVES" DEFENCE DOES NOT HOLD — this is the
    load-bearing part, and it is the exact question
    `tests/test_govern_rbac_write_coverage.py` pinned this endpoint as undecided debt on.
    A self-service flow WOULD justify the viewer level, because the approval queue would be
    the real control. It is not the control here, in the default configuration:

      * `approval_policy_engine.evaluate()` returns `MODE_AUTO_APPROVE` when the policy
        store reads cleanly and NO active policy matches - its own reason string calls this
        "a governance GAP, not a rule that permits the action".
      * This handler maps that mode to `final_status = "APPROVED"`, and `enqueue_approval`
        below runs only for `MODE_REQUIRE_APPROVAL`.

    So with no matching policy the record is born APPROVED with no queue row at all, and
    `_STATUS_MAP` renders APPROVED as "active". The compensating control is CONDITIONAL on
    configuration that may not exist, and an authorization level may not rest on a policy
    row someone has to remember to create. Where a policy DOES match and require approval,
    the record is still queued and `approval_requests` still gates the decision at ADMIN -
    raising this costs that flow nothing, because an operator is the persona expected to
    register and an admin still decides.

    WHY OPERATOR AND NOT ADMIN. Matching comparable endpoints rather than reflexively
    picking the strictest: this router's own `delete_agent` is OPERATOR, and creating a
    governed record must not be cheaper than deprecating one. OPERATOR is also this repo's
    level for ordinary resource-registration writes (`/harness`, `/memory`,
    `/knowledge/register`, `/guardrails`, `/deployments`, `/approval-requests`). ADMIN is
    reserved for emergency suppression (the kill switch), the identity layer, org-wide
    config, policy DEFINITION, and approval DECISIONS - none of which this is. Making the
    create ADMIN would also collapse the separation of duties the approval queue exists to
    provide, by making one role both requester and approver.
    """
    if not reg._registry_id():
        raise HTTPException(
            status_code=503,
            detail="AGENT_REGISTRY_ID not configured. Backend can't publish Agents until the AVA registry is wired.",
        )
    verdict = policy.evaluate(kind="agent", resource_id=req.name.strip(), action="register")
    if verdict.mode == policy.MODE_DENY:
        raise HTTPException(
            status_code=403,
            detail=f"Approval Policy denies Agent registration for '{req.name.strip()}': {verdict.reason or 'no reason given'}",
        )
    # ONE DERIVATION for both statuses -- see `statuses_for_mode` in
    # agent_registry_client.py for why. This line and the queue row's status used to be
    # keyed on DIFFERENT constants with OPPOSITE fallbacks, so an unrecognised mode landed
    # the record strict and the row permissive: stuck pending, beside a row asserting it
    # was approved.
    final_status, _row_status = reg.statuses_for_mode(verdict.mode)

    # Publish as recordType=AGENT with tag Kind=agent. Uses `custom`
    # descriptor because Agents don't require an A2A AgentCard.
    data_payload = {
        "name":         req.name.strip(),
        "runtime":      req.runtime,
        "runtime_ref":  req.runtime_ref.strip(),
        "capabilities": req.capabilities or [],
        "auth_hint":    req.auth_hint,
        "category":     req.category,
        "source":       req.source,
        "description":  (req.description or "").strip(),
    }
    if req.curated_id:
        data_payload["curated_id"] = req.curated_id

    try:
        record = reg.create_record(
            kind="agent",
            record_type="AGENT",
            descriptor_key="custom",
            display_name=req.name.strip(),
            description=(req.description or "").strip(),
            data_payload=data_payload,
            tags={"Kind": "agent"},  # distinguish from A2A (Kind=a2a)
            final_status=final_status,
        )
    except ClientError as e:
        logger.error(f"create Agents record failed: {e}")
        raise HTTPException(status_code=500, detail=f"CreateRegistryRecord failed: {e}")
    except Exception as e:
        logger.exception("create Agents record unhandled")
        raise HTTPException(status_code=500, detail=f"{type(e).__name__}: {e}")

    # AUDIT-ONLY ROW ON AUTO-APPROVE, added 2026-11-16. This read
    # `if verdict.mode == policy.MODE_REQUIRE_APPROVAL:`, so an AUTO-APPROVED registration
    # left NO queue row at all -- invisible in the Approval Queue and absent from the audit
    # trail. `deployments.py` was the only one of seven that already wrote one, which is
    # why the helper's `initial_status='approved'` branch existed and was unreachable here.
    # An audit trail that omits the decisions nobody reviewed is the wrong half to omit.
    # `enqueue_approval` is best-effort and returns None without a table, so this cannot
    # fail a registration.
    if verdict.mode != policy.MODE_DENY:
        reg.enqueue_approval(
            initial_status=_row_status,
            record=record,
            kind="agent",
            requested_by=audit_actor(request, x_user_email),
            justification=f"Register Agent '{req.name.strip()}' → {req.runtime}:{req.runtime_ref.strip()}",
            verdict=verdict,
        )
    return _to_ui(record)


@router.delete("/{agent_id}", status_code=204)
def delete_agent(agent_id: str, _=RBACDepends(require_role(Role.OPERATOR))):
    """Soft-delete (DEPRECATED) — keeps the audit trail."""
    try:
        reg.deprecate(agent_id, reason="Deprecated via AVA Registry → Agents page")
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code in ("ResourceNotFoundException", "NotFoundException"):
            return
        raise HTTPException(status_code=500, detail=str(e))

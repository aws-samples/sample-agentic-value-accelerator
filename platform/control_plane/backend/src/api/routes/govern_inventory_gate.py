"""The AI-inventory gate — status (GET) and enforcement (POST).

HKMA B1/15C ("Responsible Adoption of Artificial Intelligence"), Annex A Principle 3,
asks for two controls over an AI estate in one sentence: maintain an up-to-date inventory
of A.I. use cases approved for deployment, AND restrict the use of solutions not covered
in it. Every other Govern surface implements the first and merely OBSERVES the second.
These two endpoints are the second. (Paraphrased, not quoted - the verbatim sentence and
why that distinction matters are in models/govern_inventory_gate.py.)

See models/govern_inventory_gate.py for the three-state membership model, the safety
invariant ("we could not read your tag" is not "you are not in the inventory"), and the
measured role-sharing trap that makes the enforce set smaller than the finding.

Single region (the primary GOVERNED region, tier 2 in core/region_config.py) because
enforcement writes to an IAM role resolved from a region-scoped agent id, and a
multi-region enforce would need the region on the request. The status read inherits the
same scope so the two cannot describe different fleets.
"""

from __future__ import annotations

import logging
from typing import Optional

from fastapi import APIRouter, Body, Depends, Request

from core import region_scope
from core.rbac import Role, require_role
from models.govern_inventory_gate import (
    InventoryGateEnforceRequest,
    InventoryGateEnforceResponse,
    InventoryGateStatus,
)
from services.govern_control_audit_service import GovernControlAuditService
from services.govern_inventory_gate_service import GovernInventoryGateService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/govern/inventory-gate", tags=["govern-inventory-gate"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare(
    "govern_inventory_gate", region_scope.SINGLE_REGION, prefix="/govern/inventory-gate"
)

# One cached service instance, so its TTL cache (and the agentcore cache underneath it)
# survives across requests.
_svc: Optional[GovernInventoryGateService] = None


def _service() -> GovernInventoryGateService:
    global _svc
    if _svc is None:
        # Region resolved inside the service from region_config.get_governed_regions(),
        # so the governed-region rule lives in exactly one place.
        _svc = GovernInventoryGateService()
    return _svc


def _control_audit() -> GovernControlAuditService:
    """Built per call, not module-level: the service holds a boto3 client, and a
    process-lifetime memo under a scoped role starts raising ExpiredToken ~50 minutes in.
    Same reasoning as `_service()` above."""
    return GovernControlAuditService()


def _record_inventory_gate(
    *,
    endpoint: str,
    result: InventoryGateEnforceResponse,
    principal: Optional[str],
    reason: Optional[str],
) -> InventoryGateEnforceResponse:
    """Attach a durable audit receipt to a live enforcement, or return it unchanged.

    NEVER raises, and the failure arm is the important half. If the audit write fails, the
    enforcement has ALREADY happened — the Deny is on the roles. Re-raising here would turn
    a bookkeeping failure into an apparent enforcement failure and invite an operator to
    retry an act that already succeeded. So the exception is logged at `exception` level
    and the response goes back with `audit: null`, which the field's own description
    states is the honest report of an unattested act rather than a claim of no act.

    `model_copy` rather than mutation, matching the kill-switch wrapper: the response is
    handed straight to FastAPI and a copy leaves the service's own object untouched for
    any caller holding it.
    """
    try:
        receipt = _control_audit().record_inventory_gate_enforce(
            endpoint=endpoint, response=result, principal=principal, reason=reason,
        )
        return result.model_copy(update={"audit": receipt})
    except Exception:
        logger.exception(
            "Control-action audit attachment FAILED for the AI-inventory gate enforcement "
            "on %s. The Deny was already written to %s role(s) and that stands; this "
            "response carries audit: null, which means unattested, NOT not-enforced.",
            endpoint, len(result.roles_would_deny or []),
        )
        return result


def _authenticated_principal(request: Request) -> Optional[str]:
    """The caller's identity from the VERIFIED token, never a client-supplied header.

    Same derivation as api/routes/govern_agent_killswitch.py. An `x-user-email` header
    would make the audit record of who restricted an agent spoofable by anyone who can
    reach the route.
    """
    from core.rbac import authenticated_principal

    return authenticated_principal(request)


# SYNC ON PURPOSE - do NOT change either handler below to `async def`. The service makes
# blocking boto3 calls (the cached agent inventory, plus a bounded 38-call
# execution-role fan-out, plus iam:PutRolePolicy on a live run). Under `async def` that
# sync work runs ON the event loop and blocks every other request in the process for its
# duration; as a plain `def`, FastAPI runs it in a threadpool where a slow call blocks
# only its own worker. Same reasoning as api/routes/agents.py. The service's own count
# cap and monotonic deadline (_ROLE_MAX_READS / _ROLE_BUDGET_S) are belt and braces,
# because a threadpool that fills up is its own outage.
@router.get("/status", response_model=InventoryGateStatus)
def get_inventory_gate_status(_=Depends(require_role(Role.VIEWER))):
    """Who is inside the AI use-case inventory, who is outside it, and who is unassessed.

    THREE STATES, NEVER TWO. `in_inventory` / `measured_absence` / `unreadable` partition
    the fleet and are published with their own self-check (`partitions`). The middle one
    is the finding; the last one is explicitly NOT a finding, because an unread tag is
    not an absent tag.

    Every count is None rather than 0 when nothing was measured, so a failed read can
    never be mistaken for a clean estate. `live` is a FLOOR - read it beside
    `scope_measured`/`total` and `roles_measured`/`roles_total`.

    `role_groups` is the blast-radius table: enforcement acts on an execution ROLE, and
    on a real AgentCore estate one role is shared by many runtimes, so an agent can be a
    measured absence and still be un-enforceable. `enforceable_count` is therefore
    normally smaller than `measured_absence`, and the difference is a finding about the
    estate's role hygiene rather than a limitation of this endpoint.
    """
    return _service().status()


@router.post("/enforce", response_model=InventoryGateEnforceResponse)
def enforce_inventory_gate(
    request: Request,
    body: InventoryGateEnforceRequest = Body(...),
    _=Depends(require_role(Role.ADMIN)),
):
    """Plan (default) or apply the restriction on agents outside the inventory.

    ADMIN, because an applied restriction stops an agent doing its job. `body.dry_run`
    defaults to True, so this endpoint is safe to call for a plan and requires
    `dry_run: false` to take effect. `reason` is required with min_length=8 - this is the
    auditable record, and an optional reason field produces an audit trail of blanks.

    THE SAFETY INVARIANT, which this endpoint will not be talked out of:

      * It acts ONLY on agents in MEASURED_ABSENCE. An agent whose use-case tag could not
        be READ is returned in `excluded` with "reason: tag unreadable" and is never
        touched.
      * It refuses the whole operation when the tag dimension measured nothing, because
        then "carries no tag" is a default rather than a reading.
      * It refuses an agent whose execution role is shared with any agent that is not
        itself a measured absence, naming the collateral.
      * `agent_ids` can only NARROW the set. Naming an id is not a way to widen it past
        these checks.
      * A pre-action guard re-asserts all of the above immediately before the AWS call
        and logs an error plus refuses, rather than enforcing, if a future edit lets an
        ineligible agent reach it.

    Enforcement delegates to services/govern_agent_killswitch_service.py - the same
    inline Deny (`AvaAgentKillSwitchDeny`) on the same execution role, reversible with
    POST /govern/agent-killswitch/{agent_id}/disarm. There is deliberately no second
    suppression mechanism to audit.
    """
    principal = _authenticated_principal(request)
    result = _service().enforce(body, requested_by=principal)

    # Logged at WARNING for a live run regardless of outcome, because an attempt that
    # failed matters as much to a reviewer as one that succeeded.
    #
    # THIS LOG LINE IS NOT THE AUDIT RECORD, and the comment here claimed it was until
    # 2026-11-12. A `logger.warning` is in-process: it is not durable, not queryable, and
    # does not outlive the container that wrote it — and this container's ASGI server
    # exited six times in one day. So the widest-blast-radius act in AVA, an inline Deny on
    # the execution role of every agent the gate found non-compliant, was attested by
    # nothing that survives a restart. Its per-agent sibling
    # (`POST /govern/agent-killswitch/{id}/arm`) has always written a durable
    # `ControlAuditReceipt`; this path missed it only because it calls `arm()` at the
    # SERVICE layer and so never passed through the route-level wrapper.
    if not body.dry_run:
        logger.warning(
            "AI-INVENTORY GATE enforce attempt: by=%s reason=%r refused=%s "
            "enforced=%s roles=%s",
            principal or "unknown", body.reason, result.refused,
            [a.agent_id for a in result.enforceable], result.roles_would_deny,
        )

    # The durable record. Attached AFTER the action, matching the ordering the audit
    # service's module docstring argues for: a receipt written before the act could attest
    # something that never happened.
    #
    # A dry run gets no receipt because nothing happened — there is nothing to attest, and
    # a receipt for a plan would make the log unusable for answering "what was actually
    # enforced". A REFUSAL does get one: "enforcement was attempted and the control
    # declined" is a different fact from "nobody tried", and this repo has a recorded
    # instance of an unexercised control reading as a satisfied one.
    if not body.dry_run:
        result = _record_inventory_gate(
            endpoint="POST /govern/inventory-gate/enforce",
            result=result,
            principal=principal,
            reason=body.reason,
        )
    return result

"""Shared helpers for the AWS Agent Registry (`agent-registry-control`).

MCP servers and A2A servers both persist as AWS Agent Registry records
rather than DDB rows now (Aug 2026 migration). Both routes converge on
the same handful of operations: create-record-in-DRAFT, submit-for-approval,
list, get, deprecate. This module keeps the boto3 plumbing + serialization
in one place so `mcp.py` and `a2a.py` don't repeat it.

Record layout used by AVA:
  * `recordType`     — 'MCP' or 'AGENT' (the API's enum names)
  * `name`           — URL-safe id, unique in the registry
  * `displayName`    — what the user typed
  * `description`    — free text
  * `descriptors.<kind>.data`
                     — JSON string carrying AVA-specific fields
                       (url, auth_hint, curated_id, etc.). The registry
                       stores it opaquely; only AVA reads it back.
  * `tags`           — {ManagedBy: AVA, Kind: mcp|a2a}

Approval flow (per Q2=b):
  1. `create_registry_record` → status DRAFT
  2. `submit_registry_record_for_approval` → status PENDING_APPROVAL
  3. Backend also writes an entry into the `approval_requests` table so
     the Operate → Approval Queue shows it (see mcp.py / a2a.py).
  4. Operator approves via the queue → `update_registry_record_status`
     with status=APPROVED.
"""

from __future__ import annotations

import json
import logging
import re
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import ClientError

from core.config import settings
from core import aws_clients
from core.model_decision_store import DECISION_PROVENANCE_AUTO
from core.use_case_scope import scope_item_attrs

logger = logging.getLogger(__name__)

def control_client():
    # Cached for the process lifetime through aws_clients.process_cached rather than a
    # module-level global: the client is built through core.aws_clients, so under a scoped
    # role it holds assumed credentials STATICALLY and a plain global starts raising
    # ExpiredToken ~50 minutes in. process_cached makes a rotation an ordinary cache miss.
    def _build():
        # BOUNDED ON PURPOSE. Without a Config, botocore defaults to a 60s connect and
        # 60s read with 5 retries - up to ~10 MINUTES on one call. Measured 2026-10-22:
        # GET /api/v1/agents/list never returned, and because the route awaited this
        # synchronously on the event loop it wedged the WHOLE backend - /ping went from
        # ~5ms to timing out, and stayed down for 8+ minutes after the client gave up.
        # Agent Registry is a core nav item, so one click took the module out.
        #
        # agent-registry-control is an optional dependency here (AGENT_REGISTRY_ID is
        # frequently unset), so failing fast and degrading is strictly better than
        # blocking: a caller that cannot read the registry shows "unread", which this
        # codebase already handles everywhere.
        # AGENT_REGISTRY_REGION, not AWS_REGION. The registry describes agents that live in
        # the GOVERNED region, and building the client against the control-plane region
        # pointed it at a region holding no registry - which returns zero records, not an
        # error, so it reads exactly like an empty registry. settings resolves an empty
        # value to GOVERN_AWS_REGION, so there is one place that decides.
        return aws_clients.client(
            "agent-registry-control",
            settings.AGENT_REGISTRY_REGION,
            config=BotoConfig(
                connect_timeout=3,
                read_timeout=5,
                retries={"max_attempts": 1},
            ),
        )

    return aws_clients.process_cached("agent_registry:control", _build)


def _registry_id() -> str:
    """Return the AVA registry ID with defensive cleanup.

    In production we saw `AGENT_REGISTRY_ID` env arrive as
    ``"4h0JCw88RghhrH3v\\nNone"`` because Terraform's `terraform output
    -raw` printed a literal `None` line when a downstream module output
    was empty, and the shell concatenation captured both lines. The
    boto3 call then failed regex validation because the newline+`None`
    trailer isn't `[a-zA-Z0-9]{12,16}`.

    Rather than fix that at deploy time (which is fragile — the same
    class of bug can recur on any env var wired through Terraform + a
    shell), we defensively pick the first non-empty, non-``None`` line
    from whatever the env var carries. Under-normal inputs are pass-
    through; polluted inputs are cleaned.
    """
    raw = (settings.AGENT_REGISTRY_ID or "").strip()
    if not raw:
        return ""
    for line in raw.splitlines():
        line = line.strip()
        if line and line != "None":
            return line
    return ""


# ─── Naming ─────────────────────────────────────────────────────────────

# AWS Agent Registry record names accept a limited character set.  We
# sanitize the user's display name and append a short uuid so names are
# unique in the registry even when two users pick the same display name.
_NAME_ALLOWED = re.compile(r"[^A-Za-z0-9._-]")


def build_record_name(kind: str, display_name: str) -> str:
    """Return a URL-safe registry record name.

    Format: ``{kind}-{sanitized-display}-{uuid8}``. Kind is a short prefix
    ('mcp' / 'a2a') so operators can guess the type from the name at a
    glance in the AWS console.
    """
    slug = _NAME_ALLOWED.sub("-", (display_name or "").strip())
    slug = re.sub(r"-+", "-", slug).strip("-.")
    if not slug:
        slug = "unnamed"
    return f"{kind}-{slug[:40]}-{uuid.uuid4().hex[:8]}"


# ─── Record creation ────────────────────────────────────────────────────


def create_record(
    *,
    kind: str,  # 'mcp' or 'a2a'
    record_type: str,  # 'MCP' or 'AGENT'
    descriptor_key: str,  # 'mcpServer' or 'a2aAgentCard'
    display_name: str,
    description: str,
    data_payload: Dict[str, Any],
    data_schema_version: str = "1.0",
    tags: Optional[Dict[str, str]] = None,
    final_status: str = "PENDING_APPROVAL",  # or "APPROVED" for auto-approve path
) -> Dict[str, Any]:
    """Create a record and move it to `final_status`.

    `final_status` is either `PENDING_APPROVAL` (default — route through
    the queue) or `APPROVED` (policy said auto-approve, so skip the
    queue). The record is created in DRAFT either way — this function
    submits + optionally flips to APPROVED via UpdateRegistryRecordStatus.

    Returns the record shape after status flip — `{recordArn, recordId,
    name, status, ...}`.
    """
    if not _registry_id():
        raise RuntimeError(
            "AGENT_REGISTRY_ID env var is empty (or contained only whitespace / 'None'). "
            "Backend can't publish to the AVA registry until Terraform apply completes "
            "and the ECS task picks up the new env vars."
        )
    c = control_client()
    name = build_record_name(kind, display_name)
    merged_tags = {"ManagedBy": "AVA", "Kind": kind, **(tags or {})}

    # Build the descriptor block. `custom` accepts ONLY `data` (no
    # dataSchemaVersion / additionalData / source). Every other typed
    # descriptor (mcpServer, a2aAgentCard, agentSkillsDefinition) also
    # accepts `dataSchemaVersion`. Sending it on `custom` returns
    # ParamValidationError: "Unknown parameter in descriptors.custom:
    # 'dataSchemaVersion', must be one of: data".
    _descriptor: Dict[str, Any] = {"data": json.dumps(data_payload)}
    if descriptor_key != "custom":
        _descriptor["dataSchemaVersion"] = data_schema_version

    resp = c.create_registry_record(
        registryId=_registry_id(),
        recordType=record_type,
        name=name,
        displayName=(display_name or "").strip() or name,
        description=(description or "").strip(),
        descriptors={descriptor_key: _descriptor},
        recordVersion="1",
        tags=merged_tags,
    )
    record_id = _extract_record_id(resp.get("recordArn", ""))
    # AWS creates records in `CREATING` state; submit-for-approval requires
    # DRAFT. Poll a few times before submitting or we get
    # ConflictException: cannot be modified while in CREATING state.
    _wait_for_status(record_id, target={"DRAFT"}, timeout_s=15)
    # Move DRAFT → PENDING_APPROVAL (always — records must be submitted
    # to exit DRAFT). Then, if the caller wants auto-approve, follow
    # with a status flip to APPROVED via UpdateRegistryRecordStatus.
    try:
        c.submit_registry_record_for_approval(
            registryId=_registry_id(),
            recordId=record_id,
        )
    except ClientError as e:
        logger.warning(f"submit_registry_record_for_approval failed for {record_id}: {e}")

    if final_status == "APPROVED":
        # UpdateRegistryRecordStatus rejects DRAFT → APPROVED. The valid
        # path is DRAFT → PENDING_APPROVAL → APPROVED. Wait for the submit
        # above to land the record in PENDING_APPROVAL before flipping.
        _wait_for_status(record_id, target={"PENDING_APPROVAL"}, timeout_s=15)
        try:
            c.update_registry_record_status(
                registryId=_registry_id(),
                recordId=record_id,
                status="APPROVED",
                statusReason="Auto-approved by AVA policy (no active require_approval policy matched)",
            )
        except ClientError as e:
            logger.warning(f"auto-approve status flip failed for {record_id}: {e}")

    return get_record(record_id)


def _wait_for_status(record_id: str, *, target: set, timeout_s: int = 15) -> Optional[str]:
    """Poll GetRegistryRecord until the record's status is in `target`
    or the timeout elapses. Returns the last observed status (or None).

    Used to bridge async status transitions in AWS Agent Registry:
      * CREATING → DRAFT after CreateRegistryRecord
      * DRAFT → PENDING_APPROVAL after SubmitRegistryRecordForApproval
    Both transitions are non-instant; downstream calls that assume the
    new state fail with ConflictException / ValidationException.
    """
    deadline = time.monotonic() + timeout_s
    last_status: Optional[str] = None
    while time.monotonic() < deadline:
        try:
            rec = get_record(record_id)
            last_status = rec.get("status")
            if last_status in target:
                return last_status
        except ClientError:
            pass
        time.sleep(0.5)
    logger.warning(
        f"_wait_for_status: record {record_id} did not reach {target} within {timeout_s}s "
        f"(last observed: {last_status})"
    )
    return last_status


def submit_for_approval(record_id: str) -> Dict[str, Any]:
    c = control_client()
    return c.submit_registry_record_for_approval(
        registryId=_registry_id(),
        recordId=record_id,
    )


def set_status(record_id: str, status: str, reason: str = "") -> Dict[str, Any]:
    """Move a record to `status` (APPROVED / REJECTED / DEPRECATED).

    AWS enforces valid transitions:
      DRAFT → {PENDING_APPROVAL, DEPRECATED, DRAFT, UPDATING}
      PENDING_APPROVAL → {APPROVED, REJECTED, DEPRECATED, PENDING_APPROVAL, UPDATING}
      APPROVED → {DEPRECATED, UPDATING}
    In particular, DRAFT → APPROVED is NOT valid — attempting it returns
    ValidationException. To keep the queue's approve action working on
    records that got stuck in DRAFT (e.g. because submit-for-approval
    raced with CREATING), submit them for approval first and wait for
    PENDING_APPROVAL to land, then flip to the requested status.
    """
    c = control_client()
    current = None
    try:
        current = get_record(record_id).get("status")
    except ClientError:
        current = None

    if current == "DRAFT" and status in ("APPROVED", "REJECTED"):
        try:
            c.submit_registry_record_for_approval(
                registryId=_registry_id(),
                recordId=record_id,
            )
        except ClientError as e:
            logger.warning(
                f"set_status: submit-for-approval to unblock DRAFT→{status} failed for {record_id}: {e}"
            )
        _wait_for_status(record_id, target={"PENDING_APPROVAL"}, timeout_s=15)

    return c.update_registry_record_status(
        registryId=_registry_id(),
        recordId=record_id,
        status=status,
        statusReason=reason or f"Set to {status} by AVA",
    )


def deprecate(record_id: str, reason: str = "Deprecated via AVA") -> Dict[str, Any]:
    return set_status(record_id, "DEPRECATED", reason)


# ─── Record read ────────────────────────────────────────────────────────


def get_record(record_id: str) -> Dict[str, Any]:
    """Return the record with its `data` payload already deserialized.

    The AWS shape carries `descriptors.<kind>.data` as a JSON string; we
    parse it back into a dict for consumers. Timestamps become ISO strings
    so the FastAPI JSON serializer can encode them.
    """
    c = control_client()
    resp = c.get_registry_record(
        registryId=_registry_id(),
        recordId=record_id,
    )
    return _hydrate(resp)


def list_records(
    record_type: Optional[str] = None,
    max_results: int = 100,
    tag_filter: Optional[Dict[str, str]] = None,
) -> List[Dict[str, Any]]:
    """List every record of a given type (paginated).

    If `tag_filter` is supplied, records that don't match ALL of those
    tag key/value pairs are dropped client-side. Used to distinguish
    A2A Servers (tag `Kind=a2a`) from Agents (tag `Kind=agent`) — both
    live as recordType=AGENT in AWS Agent Registry but AVA surfaces them
    as separate views because the semantics differ (A2A = protocol peers
    with AgentCards; Agents = runtime-bound / MCP-callable / auto-
    registered peers).

    We don't push tag filtering to the API filter block because the API
    doesn't support arbitrary tag filters in v1 preview — client-side
    filter is cheap at expected volume (dozens per environment).
    """
    c = control_client()
    kwargs: Dict[str, Any] = {
        "registryId": _registry_id(),
        "maxResults": max_results,
    }
    if record_type:
        kwargs["filters"] = [{"name": "recordType", "values": [record_type]}]
    out: List[Dict[str, Any]] = []
    token: Optional[str] = None
    for _ in range(50):  # runaway guard — 50 pages × 100 = 5000 records
        if token:
            kwargs["nextToken"] = token
        resp = c.list_registry_records(**kwargs)
        for rec in resp.get("registryRecords") or []:
            hydrated = _hydrate(rec)
            if tag_filter:
                # Tags are NOT returned by ListRegistryRecords or
                # GetRegistryRecord — they only come from the separate
                # ListTagsForResource call keyed on the record ARN.
                tags = hydrated.get("tags") or {}
                if not tags and hydrated.get("recordArn"):
                    try:
                        tag_resp = c.list_tags_for_resource(resourceArn=hydrated["recordArn"])
                        tags = tag_resp.get("tags") or {}
                    except ClientError:
                        tags = {}
                if not all(tags.get(k) == v for k, v in tag_filter.items()):
                    continue
                # Cache the resolved tags on the record so downstream
                # callers (UI mappers) don't need to re-fetch.
                hydrated["tags"] = tags
            out.append(hydrated)
        token = resp.get("nextToken")
        if not token:
            break
    return out


def delete_record(record_id: str) -> None:
    """Hard delete. Only ADMIN should ever hit this route — the normal
    lifecycle path is DEPRECATED (set_status) so the record stays around
    for audit."""
    c = control_client()
    c.delete_registry_record(
        registryId=_registry_id(),
        recordId=record_id,
    )


# ─── Internal helpers ───────────────────────────────────────────────────


def _extract_record_id(record_arn: str) -> str:
    """Registry record ARN shape:
        arn:aws:agent-registry:<region>:<acct>:registry/<rid>/record/<recid>
    Returns the last segment.
    """
    if not record_arn:
        return ""
    return record_arn.rsplit("/", 1)[-1]


def _hydrate(rec: Dict[str, Any]) -> Dict[str, Any]:
    """Parse `descriptors.<kind>.data` JSON string back into a dict,
    stringify timestamps, and return a plain dict the caller can pass to
    FastAPI response serialization.
    """
    out = dict(rec)
    # Serialize timestamps
    for k in ("createdAt", "updatedAt"):
        v = out.get(k)
        if v is not None and hasattr(v, "isoformat"):
            out[k] = v.isoformat()
    # Deserialize the `data` string on each descriptor kind that carries one
    desc = out.get("descriptors") or {}
    for key in ("mcpServer", "a2aAgentCard", "agentSkillsDefinition", "custom"):
        inner = desc.get(key)
        if isinstance(inner, dict) and isinstance(inner.get("data"), str):
            try:
                inner["dataParsed"] = json.loads(inner["data"])
            except json.JSONDecodeError:
                inner["dataParsed"] = None
    # Ensure the top-level 'recordId' is populated even if the API only
    # returned recordArn (some paginated shapes elide it).
    if not out.get("recordId") and out.get("recordArn"):
        out["recordId"] = _extract_record_id(out["recordArn"])
    return out


# ─── Convenience wrappers for the two shapes AVA uses today ────────────
# Each wrapper takes the AVA-visible fields, packs them into the `data`
# JSON blob, and delegates to `create_record`. Keeps mcp.py / a2a.py free
# of serialization details.


def publish_mcp_server(
    *,
    display_name: str,
    url: str,
    auth_hint: str = "none",
    description: str = "",
    curated_id: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
    final_status: str = "PENDING_APPROVAL",
) -> Dict[str, Any]:
    """Publish an MCP server as an AWS Agent Registry record.

    The registry validates `descriptors.mcpServer.data` against the
    official MCP server.json schema. Minimum shape per AWS docs:
        {name, description, version}
    `name` should be a namespace-slash-name (e.g. "my-org/weather"). AVA
    stores its extra fields (url, auth_hint, curated_id, ...) inside
    `_meta.ava` so validation passes while the AVA UI can still reconstruct
    them on read. `_meta` is allowed by the schema (draft-07 permits
    unknown properties by default).
    """
    # Sanitize the display name into an MCP-conformant namespaced name.
    # Schema allows `[a-zA-Z0-9-_/.]` (informal); we keep it safe.
    import re as _re
    slug = _re.sub(r'[^A-Za-z0-9._-]', '-', display_name).strip('-') or "server"
    mcp_name = f"ava/{slug}"[:100]
    ava_extras: Dict[str, Any] = {"url": url, "auth_hint": auth_hint}
    if curated_id: ava_extras["curated_id"] = curated_id
    if extra:      ava_extras.update(extra)
    data = {
        "name":        mcp_name,
        "description": (description or f"AVA-registered MCP server: {display_name}")[:1000],
        "version":     "1.0.0",
        "_meta":       {"ava": ava_extras},
    }
    return create_record(
        kind="mcp",
        record_type="MCP",
        descriptor_key="mcpServer",
        display_name=display_name,
        description=description,
        data_payload=data,
        data_schema_version="2025-12-11",  # latest per AWS docs
        final_status=final_status,
    )


def publish_deployed_app_as_agent(
    *,
    display_name: str,
    runtime: str,
    runtime_ref: str,
    description: str = "",
    capabilities: Optional[List[str]] = None,
    deployment_id: str = "",
    template_id: str = "",
    final_status: str = "APPROVED",
) -> Dict[str, Any]:
    """Auto-publish a successfully-deployed Foundry / reference app as
    an AGENT record in the AVA registry.

    Called from the deploy path on success — the app becomes discoverable
    in Registry → Agents without a separate registration step. Tags carry
    the deployment_id + template_id so the record can be cross-linked
    with the deployment record for audit.

    `final_status` defaults to APPROVED because the policy engine already
    OK'd the deploy at request-creation time. If your org later flips
    application.deploy to require_approval, this call sites still tags
    the record; the approval flow just goes through the queue instead.
    """
    data = {
        "name": display_name,
        "runtime": runtime,
        "runtime_ref": runtime_ref,
        "capabilities": capabilities or [],
        "auth_hint": "none",
        "category": "foundry-deploy",
        "source": "auto-published",
        "deployment_id": deployment_id,
        "template_id": template_id,
        "description": description,
    }
    return create_record(
        kind="agent",
        record_type="AGENT",
        descriptor_key="custom",
        display_name=display_name,
        description=description,
        data_payload=data,
        tags={
            "Kind": "agent",
            "Source": "foundry-deploy",
            "DeploymentId": deployment_id or "unknown",
        },
        final_status=final_status,
    )


def publish_a2a_server(
    *,
    display_name: str,
    agent_card_url: str,
    agent_card: Dict[str, Any],
    description: str = "",
    curated_id: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
    final_status: str = "PENDING_APPROVAL",
) -> Dict[str, Any]:
    """Publish an A2A server as an AWS Agent Registry AGENT record with
    an a2aAgentCard descriptor.

    The registry validates `descriptors.a2aAgentCard.data` against the
    A2A AgentCard schema (v0.3). Required top-level fields per AWS docs:
        {name, description, version, protocolVersion, url, capabilities,
         defaultInputModes, defaultOutputModes, skills[]}
    When the caller supplies a live-fetched AgentCard, we start from it
    and fill in any missing required fields; that way an unreachable-
    at-register-time endpoint can still create a valid record.
    """
    # Start from the fetched card if valid, then top up any missing
    # required fields. Frontend fetches the card at wizard time; a
    # non-live endpoint yields {} — we still produce a valid stub.
    card: Dict[str, Any] = dict(agent_card) if isinstance(agent_card, dict) else {}
    card.setdefault("name", display_name)
    card.setdefault("description", description or f"AVA-registered A2A server: {display_name}")
    card.setdefault("version", "1.0.0")
    card.setdefault("protocolVersion", "0.3.0")
    card.setdefault("url", agent_card_url)
    card.setdefault("capabilities", {})
    card.setdefault("defaultInputModes", ["text/plain"])
    card.setdefault("defaultOutputModes", ["text/plain"])
    card.setdefault(
        "skills",
        [{"id": "default-skill", "name": "Default", "description": "Default skill", "tags": ["general"]}],
    )
    # AVA extras go inside _meta so the AgentCard passes schema validation.
    meta = dict(card.get("_meta") or {})
    ava = dict(meta.get("ava") or {})
    ava["agent_card_url"] = agent_card_url
    if curated_id: ava["curated_id"] = curated_id
    if extra:      ava.update(extra)
    meta["ava"] = ava
    card["_meta"] = meta
    return create_record(
        kind="a2a",
        record_type="AGENT",
        descriptor_key="a2aAgentCard",
        display_name=display_name,
        description=description,
        data_payload=card,
        data_schema_version="0.3",  # only version AWS supports today
        final_status=final_status,
    )


# ─── Approval-Queue integration hook ───────────────────────────────────
# Every publish also creates a row in the `approval_requests` DDB table so
# operators can approve/deny through the existing Operate → Approval Queue
# UI. The queue's approve handler in turn calls `set_status(APPROVED)` on
# the registry record; deny calls `set_status(REJECTED)`.


#: The ONE place a policy mode becomes a pair of statuses.
#:
#: ══════════════════════════════════════════════════════════════════════════════════════
#: WHY THIS EXISTS: ONE VALUE WAS READ TWICE WITH OPPOSITE FALLBACKS
#: ══════════════════════════════════════════════════════════════════════════════════════
#:
#: Found 2026-11-16 two ways at once -- by a mutation sweep (two survivors: a call site
#: could hardcode `initial_status="approved"` and every test stayed green) and
#: independently by a peer session reviewing the same commit. Both landed on the same
#: asymmetry. Across seven registration routes the decision was spelled FOUR ways:
#:
#:     record status   "APPROVED" if mode == MODE_AUTO_APPROVE else "PENDING_APPROVAL"
#:     row status      "pending"  if mode == MODE_REQUIRE_APPROVAL else "approved"
#:     deployments.py  "approved" if mode == "auto_approve" else "pending"   <- STRING literal
#:     identity_prov.  approved = mode == MODE_AUTO_APPROVE; then ... if approved
#:
#: The first two are keyed on DIFFERENT constants with OPPOSITE fallbacks. An unrecognised
#: mode therefore falls to the STRICT side on the record (`PENDING_APPROVAL`) and the
#: PERMISSIVE side on the queue row (`approved`) -- producing a record stuck pending
#: forever **beside a queue row asserting it was approved**, carrying a synthetic decision
#: naming a policy that never decided. That is a fabricated-evidence defect of exactly the
#: class this commit removed from `deployments.py`, reachable by a different route.
#:
#: And `deployments.py` compares the STRING `"auto_approve"` rather than the constant, so
#: renaming `MODE_AUTO_APPROVE` would silently match nothing and land every deploy
#: `pending` with no error anywhere.
#:
#: No fourth mode is reachable today -- `evaluate()` has three returns and all three are
#: handled -- so this was LATENT, not live. It is collapsed here anyway, because the old
#: guard against adding a mode ("it won't enqueue") was easy to check and its replacement
#: ("one value is read twice with opposite defaults") is not.
#:
#: AN UNKNOWN MODE FALLS STRICT ON BOTH. A mode this function does not recognise is a mode
#: nobody has reasoned about, and the safe reading of "I do not know" in an approval
#: pipeline is "a human looks at it", never "it is approved".
_MODE_STATUSES: Dict[str, Tuple[str, str]] = {
    # mode                 -> (record status, queue-row status)
    "auto_approve":          ("APPROVED", "approved"),
    "require_approval":      ("PENDING_APPROVAL", "pending"),
    # DENY never reaches here: the call sites raise 403 before enqueueing. Mapped anyway so
    # the table is total over the engine's modes and a reader does not have to go and check.
    "deny":                  ("PENDING_APPROVAL", "pending"),
}


def statuses_for_mode(mode: Optional[str]) -> Tuple[str, str]:
    """`(record_status, row_status)` for a policy mode. Unknown falls STRICT on both.

    Call sites must use this rather than comparing the mode themselves -- that is the whole
    point, and `test_approval_queue_records_why.py` asserts no route spells the mapping on
    its own. Takes the mode STRING so it works with the engine's constants and with
    `deployments.py`'s string literal without either having to change first.
    """
    return _MODE_STATUSES.get(str(mode or ""), ("PENDING_APPROVAL", "pending"))


def enqueue_approval(
    *,
    record: Dict[str, Any],
    kind: str,
    requested_by: str,
    justification: str = "",
    verdict: Optional[Any] = None,  # PolicyVerdict (avoid circular import)
    initial_status: str = "pending",  # 'pending' | 'approved' — for audit-only rows
    action: str = "publish",  # 'publish' | 'deploy' | 'delete' | ...
    scope_use_case_id: Optional[str] = None,
) -> Optional[str]:
    """Best-effort — write an Approval Queue row for the just-created
    record. If a `verdict` is supplied (from approval_policy_engine.evaluate)
    it carries the required_role / quorum / sla_hours from the matched
    policy plus a full snapshot for audit; otherwise the row falls back to
    'OPERATOR / quorum=1 / sla=72h' defaults.

    `scope_use_case_id` is the registered-use-case anchor (`uc-<10hex>`) this approval is
    about, and it is OPTIONAL because most callers honestly have none: a registry record -
    an MCP server, an A2A agent, a skill, a custom resource, an identity provider - is not
    a use case, and inventing an attribution for one would be worse than leaving it
    unattributed. Of the eight call sites, exactly ONE has a use case in hand today
    (`routes/deployments.py`, whose `DeploymentCreate` already carries the field), and it
    passes it.

    SPARSE, through `core.use_case_scope.scope_item_attrs`, so an unattributed row carries
    NO `scope_use_case_id` attribute at all. That is what makes
    `GovernUseCaseApprovalService` able to report a per-use-case zero as a FLOOR -
    "0 attributed decisions, and N decisions in the store carry no attribution" - rather
    than as a measurement. A NULL or an empty string here would make every unattributed
    decision look like a decision attributed to nothing in particular.

    UNVALIDATED INPUT, VALIDATED STORAGE. Unlike `RequestCreate.scope_use_case_id`, this is
    a plain keyword argument with no pydantic boundary in front of it, so a malformed value
    cannot be refused with a 422 from here. `scope_item_attrs` normalises and DROPS anything
    that is not a `uc-` id, which is the correct degradation for a best-effort audit write:
    the row lands honestly unattributed rather than carrying a typo every later reader would
    try to join on. The caller that cares about refusal validates at its own boundary, which
    `DeploymentCreate` does.
    """
    if not settings.APPROVAL_REQUESTS_TABLE_NAME:
        logger.warning("APPROVAL_REQUESTS_TABLE_NAME not set; skipping queue row for record")
        return None

    from datetime import datetime, timedelta, timezone

    # Pull policy details off the verdict if present. Duck-typed to avoid
    # importing the dataclass here (which would create a services→services
    # dependency cycle).
    policy_id     = getattr(verdict, "policy_id", "") or ""
    policy_name   = getattr(verdict, "policy_name", "") or f"AVA Registry: {kind.upper()} publish"
    required_role = getattr(verdict, "required_role", "OPERATOR") or "OPERATOR"
    quorum        = int(getattr(verdict, "quorum", 1) or 1)
    sla_hours     = int(getattr(verdict, "sla_hours", 72) or 72)
    snapshot      = dict(getattr(verdict, "snapshot", {}) or {})

    # ── WAS A POLICY ACTUALLY CONSULTED? ────────────────────────────────────────────────
    #
    # ADDED 2026-11-16. `acd77a6c` added `governed` to the verdict precisely so an auditor
    # could tell "policy `prod-allow` permitted this" from "no rule mentioned this kind" --
    # its own field comment says the point is to make the ungoverned case "legible to an
    # auditor reading a queue row". **The row never carried it.** Measured: no call site
    # read `verdict.governed`, the verdict was never persisted wholesale, and nothing on the
    # approvals surface rendered it. The analysis landed; the plumbing did not.
    #
    # DEFAULTS TO False, NOT True, and that asymmetry is the whole point. A verdict that
    # does not carry the attribute is one this code cannot vouch for -- an older caller, a
    # synthetic verdict, a duck-typed stand-in -- and an audit trail must not upgrade
    # "unknown provenance" to "a policy approved it". The engine sets `governed=True` only
    # on the branch where a policy genuinely matched.
    # THREE STATES, NOT TWO, and the third is why `governed` alone is not enough.
    # Raised by a peer session reviewing this change, and it is the measurement P1 depends
    # on:
    #
    #   verdict is None   -> policy was NEVER CONSULTED on this path
    #   governed=False    -> consulted, store read fine, NO RULE MATCHED  (the gap)
    #   governed=True     -> a real policy matched
    #
    # Collapsing the first two into `false` reproduces, one level up, the exact conflation
    # `governed` was created to break -- and it would make a gap-rate measurement count
    # "nobody wired the engine here" together with "nobody wrote a rule", which are
    # different problems with different fixes. `verdict=None` is a LEGAL call: this
    # function's own docstring offers it ("otherwise the row falls back to ...defaults").
    policy_evaluated = verdict is not None
    governed       = bool(getattr(verdict, "governed", False))
    policy_read_ok = bool(getattr(verdict, "policy_read_ok", False))
    verdict_reason = str(getattr(verdict, "reason", "") or "")

    request_id = str(uuid.uuid4())
    now = datetime.now(timezone.utc)
    # For `initial_status='approved'` (audit-only rows), record a
    # synthetic decision so the queue row's `decisions[]` isn't empty
    # and the "who approved this" column in the UI has content.
    decisions: List[Dict[str, Any]] = []
    if initial_status == "approved":
        # THE COMMENT MUST NOT CLAIM A POLICY DID THIS WHEN NONE MATCHED. It read
        # "Auto-approved by policy (audit-only row)" unconditionally -- a stored audit
        # string attributing the decision to a policy that, in the ungoverned case, does
        # not exist. That is a fabricated attribution in an audit trail, the same class as
        # a random number labelled as a SHA-256 hash elsewhere in this repo.
        if governed:
            comment = (
                f"Auto-approved by policy '{policy_name}' ({policy_id}) — audit-only row"
            )
        elif not policy_evaluated:
            comment = (
                "AUTO-APPROVED WITHOUT CONSULTING THE APPROVAL POLICY ENGINE — no verdict "
                "was supplied on this path, so no rule was even looked for. This is a "
                "WIRING gap, not a policy gap."
            )
        else:
            comment = (
                "AUTO-APPROVED WITH NO MATCHING POLICY — this is a governance GAP, not an "
                "approval. The policy store was read and no rule mentions this resource "
                "kind, so nothing decided it. "
                + (f"Engine reason: {verdict_reason}" if verdict_reason else "")
            ).strip()
        decisions.append({
            "by": requested_by or "system",
            "outcome": "approved",
            "comment": comment,
            "at": now.isoformat(),
            # STAMPED `auto`, and this is the half of the pair that matters most. This
            # entry exists so the queue UI's "who approved this" column has content, and
            # `by` is the REQUESTER - a real address - so by shape it is identical to a
            # decision an approver recorded. Anything counting "approval decisions
            # recorded for this use case" therefore counted this row, whose own `comment`
            # above can read "AUTO-APPROVED WITH NO MATCHING POLICY - this is a governance
            # GAP, not an approval". Naming the provenance is what lets a gate honour that
            # sentence instead of contradicting it.
            "provenance": DECISION_PROVENANCE_AUTO,
        })
    row = {
        "request_id": request_id,
        "resource_kind": f"registry_record:{kind}",  # e.g. registry_record:mcp
        "resource_id": record.get("recordId") or "",
        "resource_label": record.get("displayName") or record.get("name") or "",
        "action": action,
        "justification": justification,
        "policy_id": policy_id,
        "policy_name": policy_name,
        #: TRUE only when a real policy MATCHED. False means nothing decided this -- see the
        #: block above. Persisted because `policy_id == ""` already encoded it and nothing
        #: read it, which is exactly why `acd77a6c` added a field named for the question.
        "governed": governed,
        #: Was the policy engine consulted on this path AT ALL? Distinguishes "nobody wired
        #: the engine here" from "nobody wrote a rule" -- different problems, different
        #: fixes, and a gap-rate measurement that adds them together sizes the blast radius
        #: wrong. See the three-state note above.
        "policy_evaluated": policy_evaluated,
        #: FALSE when the policy store could not be read at all. Distinct from `governed`:
        #: an unreadable store fails CLOSED (the engine returns require_approval), so this
        #: row would be `pending` rather than an audit-only `approved` -- but an auditor
        #: still needs to know the difference between "no rule matched" and "we could not
        #: look".
        "policy_read_ok": policy_read_ok,
        #: The engine's own sentence for this verdict. Stored so the row explains itself
        #: without a reader having to reconstruct the decision from the other fields.
        "policy_reason": verdict_reason,
        # Snapshot of the matched policy — persisted so audit sees the
        # exact rule that fired, even if the policy is later edited.
        "verdict_snapshot": snapshot,
        "required_role": required_role,
        "quorum": quorum,
        "sla_hours": sla_hours,
        "requested_by": requested_by or "unknown",
        "status": initial_status,
        "decisions": decisions,
        "created_at": now.isoformat(),
        "updated_at": now.isoformat(),
        "expires_at": (now + timedelta(hours=sla_hours)).isoformat(),
        # Extra field so the queue's approve handler knows to route through
        # the registry instead of just flipping the queue row's status.
        "registry_record_id": record.get("recordId") or "",
        "registry_record_arn": record.get("recordArn") or "",
        # SPARSE. Splatted rather than assigned because an assignment cannot express
        # "omit", and omission is the contract - see the docstring and
        # `core.use_case_scope.scope_item_attrs`.
        **scope_item_attrs(scope_use_case_id),
    }
    try:
        ddb = aws_clients.resource("dynamodb", settings.AWS_REGION).Table(
            settings.APPROVAL_REQUESTS_TABLE_NAME
        )
        ddb.put_item(Item=row)
        return request_id
    except ClientError as e:
        logger.warning(f"Failed to write approval-queue row for record {row['resource_id']}: {e}")
        return None

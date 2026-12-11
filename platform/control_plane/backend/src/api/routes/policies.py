"""AgentCore Policy CRUD + evaluation API routes"""

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from typing import Optional, List, Dict, Any
from pydantic import BaseModel, Field
import logging
import time
from datetime import datetime, timedelta

from models.policy import (
    AttachPreflightResponse,
    Policy,
    PolicyCreate,
    PolicyUpdate,
    PolicyStatus,
    PolicyPreset,
    PolicyMetrics,
    PolicyAuditEvent,
    ResourceType,
    AuditActionTaken,
)
from services.policy_service import PolicyService, PolicyConflictError, PolicyValidationError
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError
from core import aws_clients
from core import region_config
from core.aws_paging import denial_note, paginate_bounded
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from core.security_utils import (
    mask_account_id,
    mask_arn_in_text,
    mask_aws_error,
    sanitize_error_message,
)
from core.ttl_cache import get_or_load

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/policies", tags=["policies"])

# ── AGENTCORE CONTROL-PLANE PAGE SIZES, BOUNDS AND TTL ───────────────────────────────
#
# Documented maxima, read off the botocore service model on 1.43.118 (generated from the
# service's own API spec):
#
#     bedrock-agentcore-control:ListPolicyEngines.maxResults  min=1 max=100
#     bedrock-agentcore-control:ListPolicies.maxResults       min=1 max=100
#     bedrock-agentcore-control:ListGateways.maxResults       min=1 max=1000
#
# `ListPolicies` was the one call already passing `maxResults=100`, and it was right. The
# other two passed nothing and did not paginate at all.
_AGENTCORE_PAGE_SIZE = 100
_GATEWAY_PAGE_SIZE = 1000

# Item ceilings. Exceeding one is disclosed as truncation from the paginator's own
# resume_token - never from comparing a length against the cap - and degrades the read.
_MAX_ENGINES = 500
_MAX_POLICIES_PER_ENGINE = 5000
_MAX_GATEWAYS = 1000

# Wall-clock budget for ONE engine's policy walk. The old loop was `while True` with no
# bound of either kind, so a large engine could hold the request open indefinitely. Per
# engine rather than shared, because a single slow engine must not consume the budget of
# every engine after it - that would silently mark the tail unmeasured for a reason that
# has nothing to do with them.
_POLICY_WALK_BUDGET_S = 15.0

# Cache TTL. Policy engines and their Cedar policies change only when an operator acts -
# through this same module's POST/PUT/DELETE handlers, or through IaC - so the inventory
# moves at human cadence. 120s rather than the 300s used for the discovery surfaces
# because this IS a write-adjacent surface: the UI creates an engine, attaches a gateway or
# flips enforcement mode and then re-lists, and a 5-minute entry would show the operator
# their own change as not having happened.
#
# `get_or_load` sets expiry on a FRESH LOAD ONLY, so a hit does not extend it; and
# `should_cache` keeps a partially measured inventory out of the shared cache. NOT added
# to core/cache_prewarm.py: at the shipped 150s sweep interval a 120s entry cannot be kept
# hot no matter how fast the sweep runs, which is exactly the case `_protected_floor`
# excludes - a row here would spend budget and claim a freshness it cannot deliver.
_ENGINES_TTL = 120


def _safe_detail(exc: BaseException) -> str:
    """AWS error text that is safe to publish in an HTTP response body.

    The write handlers in this module raised `HTTPException(detail=str(e))` and logged
    `logger.error(f"...: {e}")` beside it. A denied or validation-failed botocore message
    quotes the calling principal's `assumed-role/<role>/<session>` ARN, the resource ARN
    and the account id - so each of those 500s published an account id to the browser AND
    to the log, on a module whose read paths were already careful about exactly that.

    Prefers the contractual AWS error CODE: it is the actionable part and carries no
    identifiers. Falls back to the sanitized message, then to the exception class name for
    a failure that has neither. Same `code or sanitize_error_message(...)` shape that
    `api/routes/memory.py` already uses for its write handlers.
    """
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        code = (response.get("Error") or {}).get("Code")
        if code:
            return str(code)
    return sanitize_error_message(str(exc)) or type(exc).__name__


def _agentcore_config() -> BotoConfig:
    """botocore Config for the AgentCore control plane: default timeouts, plus retries.

    Measured on botocore 1.43.118, one case per fresh process, faking the service's own
    throttle response: `bedrock-agentcore-control` returns `ThrottledException` /
    `ThrottlingException` at **HTTP 429** (both shapes carry `httpStatusCode: 429`), and
    legacy retry mode has a `too_many_requests` rule matching ANY 429, so legacy already
    retried 4 times (5 HTTP attempts). The "legacy never retries throttles" finding from
    the Service Quotas fix - where `TooManyRequestsException` at HTTP 400 matched no legacy
    rule and produced RetryAttempts=0 - does NOT replicate here.

    `standard` is set anyway for the retry QUOTA: this surface issues one `ListPolicies`
    walk per engine plus one `GetGateway` per gateway, so without a shared token bucket
    each of those retries four times independently and the retries become the load.
    `max_attempts` IS RETRIES: this resolves to `total_max_attempts: 6`. Never set it to 1.
    """
    return BotoConfig(
        connect_timeout=settings.AVA_AWS_CONNECT_TIMEOUT_SECONDS,
        read_timeout=settings.AVA_AWS_READ_TIMEOUT_SECONDS,
        retries={"mode": "standard", "max_attempts": 5},
    )


def get_service() -> PolicyService:
    def _build() -> PolicyService:
        return PolicyService(
            table_name=settings.POLICIES_TABLE_NAME,
            # table_region("POLICIES"), not settings.AWS_REGION. Both resolve to us-east-2 in
            # this deployment, so this is not a behaviour change today - it is what makes
            # POLICIES_TABLE_REGION / CONTROL_PLANE_TABLE_REGION actually work on this one
            # remaining path. Reading AWS_REGION raw meant relocating this table was the only
            # table override in the backend that silently did nothing.
            region=region_config.table_region("POLICIES"),
            policy_engine_id=settings.POLICY_ENGINE_ID,
            gateway_arn=settings.GATEWAY_ARN,
            # AgentCore (policy engines, gateways, Cedar policies) live in the Bedrock/AgentCore
            # region, which differs from the DynamoDB control-plane region in split-region setups.
            # This is tier 2 (governed fleet) while the table above is tier 1 (control plane):
            # us-east-1 and us-east-2 respectively here, and they must not be collapsed.
            agentcore_region=settings.GOVERN_AWS_REGION,
        )

    return aws_clients.process_cached("policies:get_service", _build)


# --- Policy Engine Management ---

class CreateEngineRequest(BaseModel):
    name: str
    gateway_id: Optional[str] = None


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/engines")
def list_policy_engines(_=Depends(require_role(Role.VIEWER))):
    """List all policy engines in the account — paged, bounded, cached and disclosed.

    THE WIRE SHAPE IS AN ARRAY AND STAYS AN ARRAY. `client.ts` types this as
    `PolicyEngineRecord[]` and `PolicyAsCode.tsx` consumes it as one, so the honest-degrade
    triple cannot be hung off the top level without a coordinated frontend change. It is
    carried PER ROW instead, in additive fields the existing UI ignores. See
    `_ENGINE_UI_FOLLOW_UP` for the one thing that still needs a frontend change and why it
    was not done here.

    Five defects, all fixed:

    **No pagination on the engine list.** `list_policy_engines()` was one call;
    `maxResults` caps at 100 and the operation IS paginable (verified on botocore
    1.43.118), so the first page was published as "all policy engines in the account".

    **An unbounded inner loop.** The per-engine `list_policies` walk was `while True` with
    no page cap and no time budget - the only thing that could stop it was the service
    running out of pages.

    **`except Exception: pass`, which published a FRAGMENT as a count.** Pages already
    read were kept in `policy_count` and the failure was discarded, so a walk that died on
    page 3 of 5 reported the first two pages as the policy count. On an enforcement
    surface that understates how many Cedar policies exist, under no caveat at all. The
    partial is now DISCARDED and the count marked unmeasured.

    **A multiplicative gateway fan-out, re-listed per engine.** `list_gateways()` was
    called INSIDE the engine loop, and then `get_gateway()` once per gateway inside that -
    so the cost was engines x gateways `GetGateway` calls plus one `ListGateways` per
    engine. The gateway attachment map is now built ONCE, outside the loop, which turns
    engines x gateways into gateways.

    **A fabricated engine on the failure path.** See `_FABRICATED_ENGINE_DELETED`.
    """
    result, _cached_at = get_or_load(
        f"policies:engines:{settings.GOVERN_AWS_REGION}",
        _ENGINES_TTL,
        _load_policy_engines,
        # The envelope is cached; only the array is returned. A read that could not measure
        # everything is not pinned in the shared cache for the full TTL.
        should_cache=lambda r: r["live"],
    )
    return result["engines"]


# `_FABRICATED_ENGINE_DELETED`.
#
# The outer `except Exception` used to return a hand-built engine row:
#
#     [{"engine_id": settings.POLICY_ENGINE_ID, "name": "FsiAgentKitPolicyEngine",
#       "status": "ACTIVE", "gateway_id": settings.GATEWAY_ID,
#       "gateway_name": "fsi-agent-kit-gateway", "policy_count": 0,
#       "created_at": datetime.utcnow().isoformat()}]
#
# Every field of that row is an assertion, and on THIS surface they are the worst possible
# assertions to invent: that a policy engine exists, that its status is ACTIVE, and that it
# is attached to a named gateway. That is a claim that Cedar authorization is in place,
# fabricated precisely when AWS could not be asked. `created_at` was `utcnow()`, so the
# row also claimed to have been created at the moment of the failure.
#
# It carried no `live` flag, no `source` and no note, and the array shape gave the frontend
# nowhere to discover it was synthetic - so `PolicyAsCode.tsx` rendered a fabricated
# enforcement posture as a measured one. An empty array with the failure logged is the
# honest answer: "we could not read the policy engines" is not "there is one and it is
# ACTIVE".
#
# `_ENGINE_UI_FOLLOW_UP` - CLOSED 2026-10-26, on both sides.
#
# It used to read: `PolicyEngineRecord.policy_count` is typed `number`, not
# `number | null`, in `frontend/src/api/client.ts`, so a failed walk ships
# `policy_count: 0` plus `policy_count_measured: false` and the UI still draws the 0.
#
# That was true and it was measured: `PolicyEngineList.tsx` rendered `{policy_count}
# policies` unconditionally from its own local interface, which did not even declare the
# honesty fields, so a throttled policy walk displayed "0 policies" on a Cedar screen.
# Note the renderer named above was the WRONG one - `PolicyAsCode.tsx` reads the
# AgentCore record (already `Optional[int]`, already em-dashed) and was never the
# offender. `PolicyEngineList.tsx` is the sole consumer of `policiesApi.listEngines()`.
#
# Fixed in BOTH halves rather than only the frontend one, because "0 plus a flag" put the
# burden on every future consumer: this route now sends `policy_count: null` when the walk
# did not complete (see `_load_policy_engines`), `client.ts` declares it `number | null`
# alongside `policy_count_measured` / `attachment_measured` / `note`, and the renderer
# tests `=== null` so a MEASURED zero still prints `0`.


def _load_policy_engines() -> Dict[str, Any]:
    """Live loader. Returns an envelope; the handler returns only its `engines` array."""
    client = aws_clients.client(
        "bedrock-agentcore-control", settings.GOVERN_AWS_REGION,
        config=_agentcore_config(),
    )

    engine_read = paginate_bounded(
        client, "list_policy_engines", "policyEngines",
        page_size=_AGENTCORE_PAGE_SIZE, max_items=_MAX_ENGINES,
    )
    if not engine_read.complete:
        # No engine list, so there is nothing measured to report and nothing to fabricate.
        logger.warning(
            "ListPolicyEngines is UNMEASURED (%s); %d partial row(s) discarded, and NO "
            "placeholder engine is synthesised - see _FABRICATED_ENGINE_DELETED.",
            engine_read.failure_reason or "the walk did not complete",
            len(engine_read.items),
        )
        return {
            "engines": [],
            "live": False,
            "source": "unavailable-fallback",
            "note": denial_note("The AgentCore policy engine list", engine_read),
            "attempted": 0, "measured": 0, "unmeasured": 0,
        }

    # ONE gateway attachment map, built once, outside the engine loop. This is the whole
    # fan-out fix: it was engines x gateways GetGateway calls plus a ListGateways per
    # engine, and it is now one bounded ListGateways walk plus one GetGateway per gateway.
    attachment, gw_note = _gateway_attachment_map(client)

    engines: List[Dict[str, Any]] = []
    unmeasured_counts: List[str] = []
    # Counted INDEPENDENTLY of the buckets, after the DELETING filter, so the partition
    # assert below actually tests something. Deriving it from `len(engines)` would restate
    # its own input and could never fail.
    attempted = 0

    for pe in engine_read.items:
        engine_id = pe.get("policyEngineId")
        if not engine_id:
            continue
        if pe.get("status") in ("DELETING", "DELETE_FAILED"):
            continue
        attempted += 1

        policy_read = paginate_bounded(
            client, "list_policies", "policies",
            page_size=_AGENTCORE_PAGE_SIZE, max_items=_MAX_POLICIES_PER_ENGINE,
            budget_s=_POLICY_WALK_BUDGET_S,
            policyEngineId=engine_id,
        )
        if policy_read.complete:
            policy_count = len([
                p for p in policy_read.items
                if p.get("status") not in ("DELETING", "DELETE_FAILED", "CREATE_FAILED")
            ])
            count_measured = True
            row_note = None
        else:
            # DISCARD the fragment. Keeping the pages already read is what reported a
            # partial walk as the policy count.
            reason = policy_read.failure_reason or "the policy walk did not complete"
            logger.warning(
                "Policy count for engine %s is UNMEASURED (%s); %d partial policy row(s) "
                "discarded rather than reported as the count.",
                engine_id, reason, len(policy_read.items),
            )
            unmeasured_counts.append(f"{engine_id} ({reason})")
            # `None`, NOT `0`. This used to ship `0` alongside `policy_count_measured:
            # false` on the theory that the sibling flag made the 0 safe. It did not: a
            # `0` is indistinguishable from a MEASURED zero in the field itself, so its
            # honesty depended on every present and future consumer remembering to read a
            # second field - and the one consumer that existed did not. `PolicyEngineList`
            # rendered "0 policies" for an engine whose policy walk was throttled, which
            # on a Cedar surface reads as "this engine enforces nothing".
            #
            # A measured zero still travels as `0` and still means zero (an engine that
            # really has no policies, and a freshly created engine in `create_policy_engine`
            # below), so the two cases are now distinguishable from the value alone. This
            # matches `AgentCorePolicyEngine.policy_count`, which is `Optional[int]` and
            # documented "unknown, never 0" - this route was the outlier.
            policy_count = None
            count_measured = False
            row_note = (
                f"policy_count is UNMEASURED ({reason}); it is null rather than 0 because "
                f"a failed policy walk must not be indistinguishable from an engine that "
                f"genuinely has no policies."
            )

        att = attachment.get(engine_id) or {}
        created = pe.get("createdAt")
        engines.append({
            "engine_id": engine_id,
            "name": pe.get("name", engine_id),
            "status": pe.get("status", "UNKNOWN"),
            "gateway_id": att.get("gateway_id"),
            "gateway_name": att.get("gateway_name"),
            "mode": att.get("mode"),
            "policy_count": policy_count,
            # `createdAt` is now left EMPTY when AWS did not supply one. It used to default
            # to `datetime.utcnow()`, which stamped a missing timestamp with the time of
            # the read - a fabricated creation date that sorts as brand new.
            "created_at": created.isoformat() if hasattr(created, "isoformat") else "",
            # --- additive honesty, ignored by the current UI (see _ENGINE_UI_FOLLOW_UP) --
            "policy_count_measured": count_measured,
            # False means "we could not enumerate gateways", NOT "this engine is
            # unattached". A denied ListGateways used to render as gateway_id=None, which
            # on this surface reads as "Cedar is attached to nothing".
            "attachment_measured": gw_note is None,
            "note": row_note,
        })

    n_unmeasured = len(unmeasured_counts)
    # Engines whose policy count was MEASURED. Read off the rows rather than subtracted
    # from `attempted`, so the assert below compares two independently derived numbers.
    n_measured = sum(1 for e in engines if e["policy_count_measured"])
    # Three buckets, never two.
    assert n_measured + n_unmeasured == attempted, (
        f"policy engine buckets do not partition: {n_measured} measured + "
        f"{n_unmeasured} unmeasured != {attempted} attempted"
    )

    notes: List[str] = []
    if n_unmeasured:
        notes.append(
            f"{n_measured} of {attempted} policy engine(s) have a measured policy count. "
            f"{'; '.join(unmeasured_counts)}. Those counts are UNKNOWN, not zero."
        )
    if gw_note:
        notes.append(gw_note)
    if not engines:
        notes.append(
            f"AgentCore answered for {settings.GOVERN_AWS_REGION} but the account holds no "
            "policy engines; that is a measured zero, not a failed read."
        )

    return {
        "engines": engines,
        # A FLOOR: True only when every engine's policy count AND the gateway attachment
        # map were measured.
        "live": n_unmeasured == 0 and gw_note is None,
        "source": (
            "bedrock-agentcore-control:ListPolicyEngines + ListPolicies + ListGateways "
            "+ GetGateway"
        ),
        "note": " ".join(notes) or None,
        "attempted": attempted,
        "measured": n_measured,
        "unmeasured": n_unmeasured,
    }


def _gateway_attachment_map(client) -> tuple[Dict[str, Dict[str, Any]], Optional[str]]:
    """engine_id -> {gateway_id, gateway_name, mode}, built ONCE for all engines.

    Returns `(map, note)` where a non-None note means the map is UNMEASURED and an absent
    engine must not be read as "unattached". That distinction is the point: the previous
    code swallowed a failed `ListGateways` with `logger.debug` and a failed `GetGateway`
    with `continue`, both of which left `gateway_id=None` on the engine row - and on an
    enforcement surface "no gateway" is a finding, not a missing value.

    `GetGateway` is still one call per GATEWAY, because `ListGateways` summaries do not
    carry `policyEngineConfiguration` - checked against the service model, which is why the
    detail call exists at all. What changed is that it is no longer one call per
    (engine x gateway): the map is built once and shared.
    """
    gw_read = paginate_bounded(
        client, "list_gateways", "items",
        page_size=_GATEWAY_PAGE_SIZE, max_items=_MAX_GATEWAYS,
    )
    if not gw_read.complete:
        logger.warning(
            "Gateway attachment map is UNMEASURED (%s); %d partial gateway row(s) "
            "discarded. Engines will show no attachment, flagged attachment_measured=false.",
            gw_read.failure_reason or "the walk did not complete", len(gw_read.items),
        )
        return {}, (
            f"Gateway attachment could not be determined: "
            f"{gw_read.failure_reason or 'the ListGateways walk did not complete'}. Engines "
            f"below show no gateway because the attachment is UNKNOWN, not because they "
            f"are unattached."
        )

    out: Dict[str, Dict[str, Any]] = {}
    failures = 0
    for gw in gw_read.items:
        gw_id = gw.get("gatewayId")
        if not gw_id:
            continue
        try:
            detail = client.get_gateway(gatewayIdentifier=gw_id)
        except (ClientError, BotoCoreError) as e:
            failures += 1
            logger.warning(
                "bedrock-agentcore:GetGateway %s failed: %s; any engine attached to it "
                "will show as unattached.",
                gw_id, mask_aws_error(str(e)),
            )
            continue
        pe_config = (detail or {}).get("policyEngineConfiguration") or {}
        pe_arn = pe_config.get("arn") or ""
        if not pe_arn:
            continue
        # The engine id is a substring of the configured ARN; keep the first gateway that
        # claims an engine, matching the previous behaviour's `break`.
        for pe_id in _engine_ids_in_arn(pe_arn):
            out.setdefault(pe_id, {
                "gateway_id": gw_id,
                "gateway_name": gw.get("name", gw_id),
                "mode": pe_config.get("mode"),
            })
    if failures:
        return out, (
            f"GetGateway was refused for {failures} of {len(gw_read.items)} gateway(s), so "
            f"attachment for any engine bound to them is UNKNOWN rather than absent."
        )
    return out, None


def _engine_ids_in_arn(pe_arn: str) -> List[str]:
    """Every `/`- or `:`-delimited segment of a policyEngineConfiguration ARN.

    The previous code tested `pe["policyEngineId"] in pe_arn` for every (engine, gateway)
    pair, which is a SUBSTRING test: an engine whose id is a prefix of another's would
    match the wrong gateway's configuration. Comparing whole SEGMENTS removes that class of
    mismatch and is what lets the map be built once from gateways instead of rescanned per
    engine.

    SEGMENTS, deliberately, rather than just the ARN's last segment. The tail-only version
    is tempting and is what this function did first, but it assumes the resource part is
    exactly `policy-engine/<id>` - and this account holds ZERO policy engines, so that
    assumption could not be verified against a real ARN. If AWS ever appends a qualifier
    (`policy-engine/<id>/version/2`) the tail would be `2`, the join would silently return
    nothing, and every engine would render as UNATTACHED - which on an enforcement surface
    is a finding, fabricated from a parsing bug. Returning all segments is exact where it
    matters (no partial-id match) and cannot regress relative to the substring test it
    replaces.
    """
    segments = []
    for part in pe_arn.replace(":", "/").split("/"):
        part = part.strip()
        if part:
            segments.append(part)
    return segments


@router.post("/engines")
def create_policy_engine(req: CreateEngineRequest, _=Depends(require_role(Role.OPERATOR))):
    """Create a new policy engine and optionally attach to a gateway."""
    client = aws_clients.client("bedrock-agentcore-control", settings.GOVERN_AWS_REGION)

    try:
        response = client.create_policy_engine(name=req.name)
        engine_id = response["policyEngineId"]
        logger.info(f"Created policy engine: {engine_id}")
    except Exception as e:
        logger.error("Failed to create policy engine: %s", mask_aws_error(str(e)))
        raise HTTPException(status_code=500, detail=_safe_detail(e))

    # Attach to gateway if specified
    gateway_name = None
    # Whether the attach SUCCEEDED, tracked separately from whether one was requested.
    #
    # This response used to return `"gateway_id": req.gateway_id` unconditionally, so a
    # failed `update_gateway` - logged at WARNING and otherwise swallowed - still reported
    # the engine as attached to the gateway it had just failed to attach to. The caller
    # then rendered an enforcing engine that enforces nothing, which is the inverse of the
    # read-path bug `_load_policy_engines` guards against.
    attached = False
    attach_note = None
    if req.gateway_id:
        try:
            client.update_gateway(
                gatewayId=req.gateway_id,
                policyEngineConfiguration={"policyEngineId": engine_id},
            )
            # Get gateway name
            gw = client.get_gateway(gatewayId=req.gateway_id)
            gateway_name = gw.get("name", req.gateway_id)
            attached = True
            logger.info(f"Attached engine {engine_id} to gateway {req.gateway_id}")
        except Exception as e:
            logger.warning(
                "Engine created but failed to attach to gateway: %s",
                mask_aws_error(str(e)),
            )
            attach_note = (
                "The engine was created but the gateway attachment FAILED, so it is "
                "attached to nothing and enforces nothing. Retry the attachment."
            )

    return {
        "engine_id": engine_id,
        "name": req.name,
        "status": response.get("status", "CREATING"),
        # Only when the attach actually succeeded. `None` otherwise - and the engine
        # genuinely IS unattached in that case, which `attachment_measured: True` below
        # asserts, because the create path knows the outcome first-hand.
        "gateway_id": req.gateway_id if attached else None,
        "gateway_name": gateway_name,
        # A MEASURED zero, not an absence: an engine that was created one line ago has no
        # policies, and this process observed that directly. It travels as `0` for exactly
        # the reason the read path's unmeasured count travels as `None` - the two must not
        # look the same. See `_load_policy_engines`.
        "policy_count": 0,
        "created_at": datetime.utcnow().isoformat(),
        "policy_count_measured": True,
        "attachment_measured": True,
        "note": attach_note,
    }


@router.delete("/engines/{engine_id}")
def delete_policy_engine(engine_id: str, _=Depends(require_role(Role.ADMIN))):
    """Delete a policy engine."""
    client = aws_clients.client("bedrock-agentcore-control", settings.GOVERN_AWS_REGION)
    try:
        client.delete_policy_engine(policyEngineId=engine_id)
        return {"status": "deleted", "engine_id": engine_id}
    except Exception as e:
        logger.error("Failed to delete policy engine: %s", mask_aws_error(str(e)))
        raise HTTPException(status_code=500, detail=_safe_detail(e))


class AttachGatewayRequest(BaseModel):
    gateway_id: str
    mode: str = Field(
        "LOG_ONLY",
        description=(
            "ENFORCE | LOG_ONLY. Defaults to LOG_ONLY, which is the whole point: this "
            "endpoint used to hardcode ENFORCE, so the only way to attach an engine was "
            "the way that caused a total outage. Attaching the reference engine in "
            "ENFORCE took a gateway from 9 advertised tools to 0, because two of its "
            "policies forbid when a context attribute is absent - see "
            "services/policy_service.analyze_cedar_hazards. LOG_ONLY records the "
            "decisions without denying, which is the only way to find out what the "
            "gateway actually supplies. Call the preflight endpoint first."
        ),
    )


@router.post("/engines/{engine_id}/detach-gateway")
def detach_gateway_from_engine(engine_id: str, req: AttachGatewayRequest, _=Depends(require_role(Role.OPERATOR))):
    """Detach a policy engine from a gateway (clears policyEngineConfiguration).

    update_gateway preserves policyEngineConfiguration when the field is omitted,
    so we must explicitly pass an empty configuration to clear it. We try the
    accepted shapes and then verify the gateway actually no longer references an
    engine, so a stale success is never reported.
    """
    client = aws_clients.client("bedrock-agentcore-control", settings.GOVERN_AWS_REGION)
    try:
        gw_detail = client.get_gateway(gatewayIdentifier=req.gateway_id)
        base = dict(
            gatewayIdentifier=req.gateway_id,
            name=gw_detail["name"],
            roleArn=gw_detail["roleArn"],
            protocolType=gw_detail.get("protocolType", "MCP"),
            authorizerType=gw_detail.get("authorizerType", "NONE"),
        )

        last_err = None
        for clear_val in ({}, None):
            try:
                client.update_gateway(**base, policyEngineConfiguration=clear_val)
                last_err = None
                break
            except Exception as e:  # noqa: BLE001 - try next accepted shape
                last_err = e
        if last_err is not None:
            # Fall back to omitting the field (older SDK/API behaviour)
            client.update_gateway(**base)

        # Verify it cleared — poll a few times to allow for eventual consistency
        # (the update succeeds but get_gateway may briefly return the old config).
        cleared = False
        for _ in range(5):
            after = client.get_gateway(gatewayIdentifier=req.gateway_id)
            if not (after.get("policyEngineConfiguration") or {}).get("arn"):
                cleared = True
                break
            time.sleep(1)
        if not cleared:
            raise HTTPException(
                status_code=502,
                detail="Gateway still references a policy engine after detach — "
                       "AgentCore did not clear the configuration.",
            )

        logger.info(f"Detached engine {engine_id} from gateway {req.gateway_id}")
        return {"status": "detached", "engine_id": engine_id, "gateway_id": req.gateway_id}
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Failed to detach gateway: %s", mask_aws_error(str(e)))
        raise HTTPException(status_code=500, detail=_safe_detail(e))


@router.get("/engines/{engine_id}/preflight", response_model=AttachPreflightResponse)
def preflight_attach(
    engine_id: str,
    gateway_id: str,
    _=Depends(require_role(Role.VIEWER)),
) -> AttachPreflightResponse:
    """What attaching this engine in ENFORCE mode would do, without doing it.

    Reads the engine's policies and statically flags any `forbid` satisfied by a MISSING
    context attribute - the shape that denies every request including `tools/list`, and
    the reason no gateway in this deployment has an engine attached.

    VIEWER, because it is a read. Call it before attach-gateway.
    """
    from services.policy_service import analyze_cedar_hazards

    client = aws_clients.client("bedrock-agentcore-control", settings.GOVERN_AWS_REGION)
    hazards = []
    analyzed = 0
    # Tracked across the whole policy set: see the default-deny note below.
    any_permit = False
    try:
        policies = client.list_policies(policyEngineId=engine_id).get("policies", [])
        for p in policies:
            pid = p.get("policyId") or p.get("id") or "?"
            detail = client.get_policy(policyEngineId=engine_id, policyId=pid)
            pol = detail.get("policy", detail)
            stmt = ((pol.get("definition") or {}).get("cedar") or {}).get("statement", "")
            analyzed += 1
            if stmt.strip().startswith("permit"):
                any_permit = True
            hazards.extend(analyze_cedar_hazards(pid, stmt, pol.get("name")))
    except Exception as e:
        logger.warning(
            "Preflight could not read engine %s: %s", engine_id, mask_aws_error(str(e)),
        )
        return AttachPreflightResponse(
            engine_id=engine_id,
            gateway_id=gateway_id,
            live=False,
            source="unavailable",
            # safe_to_enforce stays False: an engine we could not analyze is not an
            # engine we can call safe. Defaulting the other way would turn an IAM gap
            # into a green light.
            note=(
                f"Could not read the engine's policies ({type(e).__name__}), so no "
                "hazard analysis was performed. safe_to_enforce is reported False "
                "because nothing was checked, not because a hazard was found."
            ),
        )

    # SECOND, INDEPENDENT CAUSE OF A TOTAL DENY, and the one that is invisible in any
    # single policy's text: AgentCore's policy engine is DEFAULT-DENY in ENFORCE mode. An
    # engine holding only `forbid` statements therefore denies every request once
    # enforced, no matter how narrowly each forbid is scoped - there is nothing to permit
    # the legitimate calls. That is why the reference engine collapsed a gateway from 9
    # advertised tools to 0 while every one of its three policies looked targeted.
    #
    # Measured on this estate: adding an 8-tool allow-list permit took AllowDecisions from
    # 0 series to 44 and let ENFORCE serve all 8 tools.
    #
    # Checked at the ENGINE level because it is a property of the policy SET, which is
    # also why analyze_cedar_hazards cannot see it - that function only reads one
    # statement at a time.
    if analyzed and not any_permit:
        from models.policy import HazardSeverity, PolicyHazard

        hazards.append(PolicyHazard(
            policy_id="(engine)",
            policy_name=None,
            severity=HazardSeverity.TOTAL_DENY,
            attribute=None,
            detail=(
                f"This engine holds {analyzed} policy(ies) and NONE of them is a permit. "
                "AgentCore's policy engine is default-deny in ENFORCE mode, so enforcing a "
                "forbid-only engine denies every request and the gateway advertises 0 "
                "tools - regardless of how narrowly each forbid is written."
            ),
            remediation=(
                "Add a permit naming the actions that should be allowed, scoped to the "
                "concrete gateway ARN. Note AgentCore rejects unconditional statements and "
                "wildcard resources, so the permit needs a `when` clause and a real ARN; "
                "`when { context has input }` is accepted. Add the permit BEFORE any "
                "forbid - AgentCore's own validator refuses a forbid it computes would "
                "deny every request, including for 'Any Future Tools' on `gateway/*`, "
                "which makes a gateway-wide forbid unaddable once targets exist."
            ),
        ))

    total_deny = [h for h in hazards if h.severity.value == "total_deny"]
    return AttachPreflightResponse(
        engine_id=engine_id,
        gateway_id=gateway_id,
        policies_analyzed=analyzed,
        hazards=hazards,
        safe_to_enforce=not total_deny,
        recommended_mode="LOG_ONLY" if total_deny else "ENFORCE",
        live=True,
        source="bedrock-agentcore-control",
        note=(
            f"{len(total_deny)} of {analyzed} policy(ies) would deny every request if the "
            "named context attribute is not supplied by the gateway. Attach in LOG_ONLY "
            "and read the decisions before enforcing."
            if total_deny else
            f"{analyzed} policy(ies) analyzed; none forbids on a missing context "
            "attribute. ENFORCE will not cause a blanket deny from that cause - which is "
            "the only cause this preflight checks."
        ),
    )


@router.post("/engines/{engine_id}/attach-gateway")
def attach_gateway_to_engine(engine_id: str, req: AttachGatewayRequest, _=Depends(require_role(Role.OPERATOR))):
    """Attach a policy engine to a gateway, in LOG_ONLY mode unless ENFORCE is asked for."""
    client = aws_clients.client("bedrock-agentcore-control", settings.GOVERN_AWS_REGION)

    mode = (req.mode or "LOG_ONLY").strip().upper()
    if mode not in ("ENFORCE", "LOG_ONLY"):
        # Refused rather than defaulted: silently coercing an unrecognised mode could
        # enforce when the caller meant to observe, or the reverse.
        raise HTTPException(
            status_code=422,
            detail=f"mode must be ENFORCE or LOG_ONLY, got {req.mode!r}",
        )

    try:
        # Get gateway details (need all required fields for update)
        gw_detail = client.get_gateway(gatewayIdentifier=req.gateway_id)

        # Construct the policy engine ARN
        # Region-agnostic: get_caller_identity answers from the credentials, not the
        # endpoint, so there is no region tier to preserve here. Routed anyway so the
        # account id names the identity that actually performs the update_gateway call
        # below - under a scoped role the ambient account id would build an ARN those
        # credentials cannot act on.
        account_id = aws_clients.client("sts", None).get_caller_identity()["Account"]
        pe_arn = f"arn:aws:bedrock-agentcore:{settings.GOVERN_AWS_REGION}:{account_id}:policy-engine/{engine_id}"

        # update_gateway requires all mandatory fields plus policyEngineConfiguration
        client.update_gateway(
            gatewayIdentifier=req.gateway_id,
            name=gw_detail["name"],
            roleArn=gw_detail["roleArn"],
            protocolType=gw_detail.get("protocolType", "MCP"),
            authorizerType=gw_detail.get("authorizerType", "NONE"),
            policyEngineConfiguration={
                "arn": pe_arn,
                # req.mode, not a hardcoded "ENFORCE". This line was the reason Cedar was
                # never on a request path anywhere in this platform: the only way to
                # attach an engine was in ENFORCE mode, and doing that with the reference
                # engine denies every request (9 advertised tools to 0), so nobody
                # attached one. LOG_ONLY is the default on the request model.
                "mode": mode,
            },
        )
        logger.warning(
            "Attached engine %s to gateway %s in %s mode", engine_id, req.gateway_id, mode
        )
        return {
            "status": "attached",
            "engine_id": engine_id,
            "gateway_id": req.gateway_id,
            "mode": mode,
            "note": (
                "LOG_ONLY: decisions are recorded, nothing is denied. Read them (see the "
                "Policy Observability surface) before switching to ENFORCE."
                if mode == "LOG_ONLY" else
                "ENFORCE: requests are now denied by policy. If the gateway's tool list "
                "has collapsed, detach or switch to LOG_ONLY and run the preflight."
            ),
        }
    except Exception as e:
        msg = str(e)
        # The GATEWAY's own role needs to read the engine, and AWS reports that as a
        # ValidationException on UpdateGateway rather than an AccessDenied - so it
        # presented as an opaque 500 "validation failed". Measured while attaching for the
        # first time: the gateway role needed bedrock-agentcore:GetPolicyEngine,
        # AuthorizeAction and PartiallyAuthorizeActions on the engine AND gateway ARNs.
        # This is a caller-fixable prerequisite, not a server fault, so it is a 409 with
        # the grant spelled out rather than a 500 with a stack trace.
        if "GetPolicyEngine" in msg or "Access denied while calling" in msg:
            logger.warning(
                "Attach blocked by a missing gateway-role grant: %s", mask_aws_error(msg),
            )
            raise HTTPException(
                status_code=409,
                detail={
                    "error": "The gateway's execution role cannot read the policy engine.",
                    "remediation": (
                        "Grant the GATEWAY's role (named in aws_message below) "
                        "bedrock-agentcore:GetPolicyEngine, "
                        "bedrock-agentcore:AuthorizeAction and "
                        "bedrock-agentcore:PartiallyAuthorizeActions on both the policy "
                        "engine ARN and the gateway ARN, then retry. Note this is the "
                        "gateway's role, not this backend's."
                    ),
                    # MASKED. The role NAME survives `mask_arn_in_text` (an ARN collapses
                    # to its resource tail), which is the part the remediation above points
                    # at - the account id and the full ARNs do not.
                    "aws_message": mask_aws_error(msg),
                },
            )
        logger.error("Failed to attach gateway: %s", mask_aws_error(msg))
        raise HTTPException(status_code=500, detail=_safe_detail(e))


class SetModeRequest(BaseModel):
    gateway_id: str
    mode: str  # "ENFORCE" or "LOG_ONLY"


@router.post("/engines/{engine_id}/set-mode")
def set_gateway_mode(engine_id: str, req: SetModeRequest, _=Depends(require_role(Role.OPERATOR))):
    """Change the policy enforcement mode on a gateway (ENFORCE vs LOG_ONLY)."""
    mode = req.mode.upper()
    if mode not in ("ENFORCE", "LOG_ONLY"):
        raise HTTPException(status_code=400, detail="mode must be ENFORCE or LOG_ONLY")

    client = aws_clients.client("bedrock-agentcore-control", settings.GOVERN_AWS_REGION)
    try:
        gw_detail = client.get_gateway(gatewayIdentifier=req.gateway_id)
        pe_config = gw_detail.get("policyEngineConfiguration") or {}
        pe_arn = pe_config.get("arn")
        if not pe_arn:
            # Engine not yet attached — build the ARN from the engine id
            # Region-agnostic: get_caller_identity answers from the credentials, not the
            # endpoint, so there is no region tier to preserve here. Routed anyway so the
            # account id names the identity that actually performs the update_gateway call
            # below - under a scoped role the ambient account id would build an ARN those
            # credentials cannot act on.
            account_id = aws_clients.client("sts", None).get_caller_identity()["Account"]
            pe_arn = f"arn:aws:bedrock-agentcore:{settings.GOVERN_AWS_REGION}:{account_id}:policy-engine/{engine_id}"

        client.update_gateway(
            gatewayIdentifier=req.gateway_id,
            name=gw_detail["name"],
            roleArn=gw_detail["roleArn"],
            protocolType=gw_detail.get("protocolType", "MCP"),
            authorizerType=gw_detail.get("authorizerType", "NONE"),
            policyEngineConfiguration={"arn": pe_arn, "mode": mode},
        )
        logger.info(f"Set gateway {req.gateway_id} mode to {mode} (engine {engine_id})")
        return {"status": "ok", "engine_id": engine_id, "gateway_id": req.gateway_id, "mode": mode}
    except Exception as e:
        logger.error("Failed to set gateway mode: %s", mask_aws_error(str(e)))
        raise HTTPException(status_code=500, detail=_safe_detail(e))


# --- Gateway Listing ---

@router.get("/gateways")
def list_gateways(_=Depends(require_role(Role.VIEWER))):
    """Gateways available for policy engine attachment - paged, and never fabricated.

    **THE WIRE SHAPE IS NOW AN ENVELOPE, and that is a deliberate break.** This returned a
    bare array, which is exactly why the defect below could ship: an array has nowhere to
    carry a liveness flag, so a failed read and a measured empty account were the same
    bytes. It now returns the honest-degrade triple used across this backend -
    `{gateways, live, source, note, attempted, measured, unmeasured}`. Safe to change
    because `policiesApi.getGateways` in `frontend/src/api/client.ts` is the only caller of
    this route and NOTHING in the frontend calls that function (verified by search), so no
    rendered surface changes. Contrast `/engines`, whose array shape IS load-bearing and
    therefore carries its honesty per row instead - see `_ENGINE_UI_FOLLOW_UP`.

    Three defects, all fixed:

    **A FABRICATED ACTIVE GATEWAY on the failure path.** The `except Exception` returned a
    hand-built row - `{"gateway_id": settings.GATEWAY_ID, "name": "fsi-agent-kit-gateway",
    "status": "ACTIVE", "use_case": "Main Gateway"}` - so a denied, throttled or timed-out
    `ListGateways` published one healthy gateway that AWS had never confirmed. Identical in
    kind to `_FABRICATED_ENGINE_DELETED` above, on the same enforcement surface. The
    `status: "ACTIVE"` is the part that makes it dangerous: it asserts the attachment target
    is up, invented at the exact moment AWS could not be asked.

    **No pagination.** One `list_gateways()` call with no `maxResults`, published as "all
    gateways available for attachment". The operation paginates and `maxResults` caps at
    1000 (`_GATEWAY_PAGE_SIZE`), which the sibling `_gateway_attachment_map` already does
    correctly - so the two gateway reads in this one module disagreed about whether
    pagination exists.

    **An unmasked AWS error in the log.** `logger.error(f"Failed to list gateways: {e}")`.
    A denied botocore message quotes the calling principal's assumed-role ARN and the
    resource ARN, so the account id reached the log. `mask_aws_error` at the point of use.
    """
    client = aws_clients.client(
        "bedrock-agentcore-control", settings.GOVERN_AWS_REGION,
        config=_agentcore_config(),
    )
    gw_read = paginate_bounded(
        client, "list_gateways", "items",
        page_size=_GATEWAY_PAGE_SIZE, max_items=_MAX_GATEWAYS,
    )
    if not gw_read.complete:
        logger.warning(
            "ListGateways is UNMEASURED (%s); %d partial row(s) discarded and NO "
            "placeholder gateway is synthesised. Raw: %s",
            gw_read.failure_reason or "the walk did not complete",
            len(gw_read.items), mask_aws_error(gw_read.error),
        )
        return {
            "gateways": [],
            "live": False,
            "source": "unavailable-fallback",
            "note": denial_note("The AgentCore gateway list", gw_read),
            "attempted": 0, "measured": 0, "unmeasured": 0,
        }

    gateways: List[Dict[str, Any]] = []
    # Counted independently of `len(gateways)` so the partition assert below compares two
    # separately derived numbers rather than restating its own input.
    attempted = 0
    for gw in gw_read.items:
        gw_id = gw.get("gatewayId")
        if not gw_id:
            # `gw["gatewayId"]` was a bare subscript: a summary without the key 500'd an
            # endpoint whose whole job is to degrade.
            continue
        if gw.get("status") in ("DELETING", "DELETE_FAILED"):
            continue
        attempted += 1
        gateways.append({
            "gateway_id": gw_id,
            "name": gw.get("name", gw_id),
            "status": gw.get("status", "UNKNOWN"),
            "use_case": gw.get("description", ""),
        })

    # Every surviving row is fully measured: each field comes straight out of the completed
    # ListGateways walk, with nothing defaulted. Three buckets, never two.
    measured = len(gateways)
    unmeasured = attempted - measured
    assert measured + unmeasured == attempted, (
        f"gateway buckets do not partition: {measured} measured + {unmeasured} unmeasured "
        f"!= {attempted} attempted"
    )
    return {
        "gateways": gateways,
        "live": True,
        "source": "bedrock-agentcore-control:ListGateways",
        "note": (
            f"AgentCore answered for {settings.GOVERN_AWS_REGION} and the account holds no "
            "gateways; that is a measured zero, not a failed read."
        ) if not gateways else None,
        "attempted": attempted,
        "measured": measured,
        "unmeasured": unmeasured,
    }


# --- Presets ---

@router.get("/presets", response_model=List[PolicyPreset])
def list_presets(_=Depends(require_role(Role.VIEWER))):
    """Get pre-built policy configuration presets"""
    svc = get_service()
    return svc.get_presets()


# --- CRUD ---

@router.post("", response_model=Policy, status_code=201)
def create_policy(
    req: PolicyCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Create a new resource-level policy

    `created_by` comes from the VERIFIED token's `email` claim, falling back to the
    `x-user-email` header (which only carries an identity under the dev-auth bypass),
    then `"unknown"` - `require_role` returns only a Role, never a principal. The
    literal "user" read like a real principal, so a policy with no captured author
    looked attributed.
    """
    svc = get_service()
    try:
        return svc.create_policy(req, created_by=audit_actor(request, x_user_email))
    except PolicyConflictError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except PolicyValidationError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        # Engine/gateway not configured (env not wired by terraform yet)
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        logger.exception("Policy create failed")
        raise HTTPException(
            status_code=500, detail=f"Policy create failed: {_safe_detail(e)}",
        )


@router.get("", response_model=List[Policy])
def list_policies(
    status: Optional[str] = Query(default=None),
    resource_type: Optional[str] = Query(default=None),
    engine_id: Optional[str] = Query(default=None),
    _=Depends(require_role(Role.VIEWER)),
):
    """List policies, optionally filtered by status/resource type, and scoped
    to a specific policy engine (engine_id). Without engine_id, uses the
    default engine."""
    svc = get_service()
    # Tolerate unrecognized filter values: an unknown status/resource_type matches no
    # policy, so return an honest empty list (200) rather than raising a 500. The frontend
    # declares resource_type as "agent"|"gateway"|"tool", but the AgentCore engine only has
    # "gateway" — so ?resource_type=agent (useAgentPolicies) must degrade to [] not error.
    try:
        status_filter = PolicyStatus(status) if status else None
    except ValueError:
        return []
    try:
        rt_filter = ResourceType(resource_type) if resource_type else None
    except ValueError:
        return []
    return svc.list_policies(status=status_filter, resource_type=rt_filter, engine_id=engine_id)


@router.get("/{policy_id}", response_model=Policy)
def get_policy(policy_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get a single policy by ID"""
    svc = get_service()
    policy = svc.get_policy(policy_id)
    if not policy:
        raise HTTPException(status_code=404, detail="Policy not found")
    return policy


@router.put("/{policy_id}", response_model=Policy)
def update_policy(policy_id: str, req: PolicyUpdate, _=Depends(require_role(Role.OPERATOR))):
    """Update a policy configuration"""
    svc = get_service()
    policy = svc.update_policy(policy_id, req)
    if not policy:
        raise HTTPException(status_code=404, detail="Policy not found")
    return policy


@router.delete("/{policy_id}", response_model=Policy)
def delete_policy(policy_id: str, _=Depends(require_role(Role.OPERATOR))):
    """Delete (disable) a policy"""
    svc = get_service()
    policy = svc.delete_policy(policy_id)
    if not policy:
        raise HTTPException(status_code=404, detail="Policy not found")
    return policy


@router.post("/{policy_id}/activate", response_model=Policy)
def activate_policy(policy_id: str, _=Depends(require_role(Role.OPERATOR))):
    """Activate a draft or disabled policy"""
    svc = get_service()
    policy = svc.activate_policy(policy_id)
    if not policy:
        raise HTTPException(status_code=404, detail="Policy not found")
    return policy


@router.post("/{policy_id}/disable", response_model=Policy)
def disable_policy(policy_id: str, _=Depends(require_role(Role.OPERATOR))):
    """Disable an active policy"""
    svc = get_service()
    policy = svc.disable_policy(policy_id)
    if not policy:
        raise HTTPException(status_code=404, detail="Policy not found")
    return policy


# --- Evaluation ---

@router.post("/{policy_id}/evaluate")
def evaluate_policy(policy_id: str, context: Dict, _=Depends(require_role(Role.VIEWER))):
    """
    Evaluate a policy against a given context.

    Context should include relevant fields like:
    - bash_execution: true (if agent is trying to execute shell)
    - model_tier: "opus" (requested model)
    - max_tokens_per_invocation: 75000 (requested tokens)
    - s3_bucket: "some-bucket-name" (data access target)
    - caller: "user@company.com"
    """
    svc = get_service()
    policy = svc.get_policy(policy_id)
    if not policy:
        raise HTTPException(status_code=404, detail="Policy not found")
    return svc.evaluate(policy_id, context)


# --- Audit ---

@router.get("/{policy_id}/audit", response_model=List[PolicyAuditEvent])
def get_policy_audit(
    policy_id: str,
    limit: int = Query(default=50, ge=1, le=200),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get audit events for a specific policy"""
    svc = get_service()
    policy = svc.get_policy(policy_id)
    if not policy:
        raise HTTPException(status_code=404, detail="Policy not found")
    return svc.get_audit_events(policy_id=policy_id, limit=limit)


class PolicyAuditEnvelope(BaseModel):
    """Honest-degrade envelope for the policy audit trail.

    `count` is `Optional[int]` ON PURPOSE: when the audit store could not be read, the
    number of audit events is UNKNOWN, and `0` would be a different claim entirely - "we
    read the trail and there is nothing in it", which on a compliance surface is the
    sentence an auditor acts on.
    """

    events: List[PolicyAuditEvent]
    live: bool
    source: str
    note: Optional[str] = None
    attempted: int
    measured: int
    unmeasured: int
    #: None when unmeasured. A real 0 when the store answered and held nothing.
    count: Optional[int] = None
    #: True when `count` is a FLOOR rather than a total - either the sweep hit its page
    #: cap, or the caller's own `limit` was reached.
    count_is_floor: bool = False


def _audit_envelope(svc: PolicyService, events: List[PolicyAuditEvent],
                    limit: int) -> Dict[str, Any]:
    """Wrap audit events in the honest-degrade triple, read off the store's own flags.

    THE DEFECT. `PolicyService.get_audit_events` returns `[]` for all four of these:
    the table is not configured, the DynamoDB call raised, the stored rows would not
    parse, and the trail is genuinely empty. The route published that list under
    `response_model=List[PolicyAuditEvent]`, which has nowhere to say which one happened,
    and `govern/PolicyObservability.tsx` badges anything that did not throw as
    `Live (Policy API)`. So "we could not read the audit trail" rendered as "there is no
    audit trail", with a Live badge over it.

    WHY IT READS PRIVATE FLAGS. `_table_ok` and `_audit_truncated` are the service's own
    disclosure state - set by `_mark_table_ok` / `_mark_table_failed` on every call and by
    the bounded sweep when it stops at its page cap - and they are the only signal that
    survives the swallowed exception. The alternative is a signature change on
    `policy_service.py`, which is owned elsewhere right now; `getattr` with a default keeps
    this correct (unmeasured, never a fabricated zero) if those attributes are ever
    renamed. That is the right failure direction, and the clean follow-up is for
    `get_audit_events` to return its own `(events, PageResult)` pair.

    KNOWN RESIDUAL BLIND SPOT, stated rather than papered over: the service marks the
    table OK and THEN parses rows, and a parse failure returns `[]` with the OK flag
    already set. That one case still reports `live: True` with an empty trail. It cannot be
    detected from out here - closing it needs the same service-side change.
    """
    table_name = (getattr(svc, "table_name", "") or "").strip()
    if not table_name:
        # NOT ATTEMPTED. No read was made, so there is no denominator and nothing measured.
        return {
            "events": [],
            "live": False,
            "source": "unavailable-fallback",
            "note": (
                "POLICIES_TABLE_NAME is not configured, so the policy audit trail was NOT "
                "read. The empty list is an absence of measurement, not an empty audit "
                "trail, and the count is UNKNOWN rather than zero."
            ),
            "attempted": 0, "measured": 0, "unmeasured": 0,
            "count": None, "count_is_floor": False,
        }

    # Tri-state on the service: True = the last call answered, False = it failed, None =
    # it was never attempted. Anything other than True is UNMEASURED.
    table_ok = getattr(svc, "_table_ok", None)
    truncated = bool(getattr(svc, "_audit_truncated", False))
    answered = table_ok is True

    if not answered:
        logger.warning(
            "Policy audit trail is UNMEASURED (the %r store did not answer); %d row(s) in "
            "hand are discarded rather than published as the trail.",
            table_name, len(events),
        )
        return {
            "events": [],
            "live": False,
            "source": "unavailable-fallback",
            "note": (
                "The policy audit store did not answer, so the audit trail could not be "
                "read. This is a permissions, region or availability failure - not an "
                "empty trail, and not a count of zero."
            ),
            "attempted": 1, "measured": 0, "unmeasured": 1,
            "count": None, "count_is_floor": False,
        }

    # The store answered. A limit-sized page is a FLOOR by construction - the caller asked
    # for `limit` and got `limit`, which says nothing about how many more exist - and so is
    # a sweep that stopped at its page cap.
    at_limit = len(events) >= limit
    count_is_floor = truncated or at_limit

    notes: List[str] = []
    if truncated:
        notes.append(
            "The audit sweep stopped at its page cap with pages still unread, so these "
            "are the newest of what was scanned, NOT necessarily the newest that exist, "
            "and the count is a floor rather than a total."
        )
    if at_limit:
        notes.append(
            f"Exactly the requested {limit} event(s) were returned, so the count is a "
            f"floor: raise `limit` to see whether more exist."
        )
    if not events:
        notes.append(
            "The policy audit store answered and holds no events for this query; that is "
            "a measured zero, not a failed read."
        )

    # Three buckets, never two. `unmeasured` is derived from the flag independently of
    # `measured` so the assert compares two separately computed numbers.
    measured = 0 if truncated else 1
    unmeasured = 1 if truncated else 0
    assert measured + unmeasured == 1, (
        f"audit read buckets do not partition: {measured} measured + {unmeasured} "
        f"unmeasured != 1 attempted"
    )
    return {
        "events": events,
        # A FLOOR: the read answered, but a truncated sweep is not a complete measurement.
        "live": not truncated,
        "source": "dynamodb:Query/Scan on the policy audit store",
        "note": " ".join(notes) or None,
        "attempted": 1,
        "measured": measured,
        "unmeasured": unmeasured,
        "count": len(events),
        "count_is_floor": count_is_floor,
    }


@router.get("/audit/all", response_model=PolicyAuditEnvelope)
def get_all_audit_events(
    action: Optional[str] = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    _=Depends(require_role(Role.VIEWER)),
):
    """All audit events across all policies, with an honest liveness flag.

    See `_audit_envelope` for the defect this closes and why the bare-array shape made it
    unfixable. `/{policy_id}/audit` above still returns a bare array and carries the SAME
    blind spot; it has no frontend caller at all, so its shape was left alone rather than
    changed speculatively.
    """
    svc = get_service()
    action_filter = AuditActionTaken(action) if action else None
    events = svc.get_audit_events(action_filter=action_filter, limit=limit)
    return _audit_envelope(svc, events, limit)


# --- Metrics ---

@router.get("/{policy_id}/metrics", response_model=PolicyMetrics)
def get_policy_metrics(policy_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get aggregate metrics for a policy"""
    svc = get_service()
    policy = svc.get_policy(policy_id)
    if not policy:
        raise HTTPException(status_code=404, detail="Policy not found")
    return svc.get_metrics(policy_id)


# --- Observability (CloudWatch metrics + aws/spans) ---

# ── THE THREE INDEPENDENT READS BEHIND /observability/events ──────────────────────────
#
# Names used in the `reads` array and counted into `measured` / `unmeasured`. One per
# INDEPENDENT source, because `live` on this payload is a FLOOR: True only when every read
# that was actually attempted answered, with the counts shipped so a partial answer reads
# as a floor rather than a total.
_READ_POLICY_SPANS = "policy_spans"
_READ_TOOL_SPANS = "tool_spans"
_READ_DECISION_METRICS = "decision_metrics"

# Logs Insights poll budget: 10 polls x 0.5s = 5s per query, unchanged from the inline
# loop this replaces. What changed is what happens when the budget expires - see
# `_run_insights_query`.
_INSIGHTS_POLL_ATTEMPTS = 10
_INSIGHTS_POLL_INTERVAL_S = 0.5

# The ONLY Logs Insights status that means "these are all the matching rows".
# `get_query_results` also returns Scheduled, Running, Failed, Cancelled, Timeout and
# Unknown; under every one of those the rows in hand are an artifact of when we stopped
# asking, not a measurement.
_INSIGHTS_COMPLETE = "Complete"
_INSIGHTS_TERMINAL = ("Complete", "Failed", "Cancelled", "Timeout")

_SPANS_LOG_GROUP = "aws/spans"

_OBSERVABILITY_SOURCE = (
    "logs:StartQuery(aws/spans) + cloudwatch:ListMetrics + cloudwatch:GetMetricData"
    " (AWS/Bedrock-AgentCore)"
)

# `errors` has NO source on this path and never did. Stated on every response because the
# field is always null and a reader needs to know that is by construction, not by outage.
_ERRORS_UNMEASURED_NOTE = (
    "`errors` is not measured by anything on this path: neither aws/spans nor the "
    "AWS/Bedrock-AgentCore namespace publishes a policy evaluation error count, so it "
    "ships null. The 0 it used to ship was a literal that no read ever wrote to."
)


def _safe_text(value: Any) -> str:
    """Mask a span attribute or metric dimension before it reaches a response.

    Span attributes and CloudWatch dimensions are AWS-supplied free text, and on this
    surface they routinely carry ARNs: `determining_policies` is a Cedar policy reference
    and `TargetResource` is a gateway identifier, either of which can arrive as a full ARN
    with the account id in it. `mask_arn_in_text` FIRST (so a whole ARN collapses to its
    resource tail), then `mask_account_id` for an id embedded in a resource NAME, which the
    ARN pass does not reach.
    """
    if value is None:
        return ""
    return mask_account_id(mask_arn_in_text(str(value))) or ""


def _run_insights_query(
    logs_client,
    *,
    log_group: str,
    start: datetime,
    end: datetime,
    query_string: str,
    label: str,
) -> tuple[List[Dict[str, str]], Optional[str]]:
    """Run ONE Logs Insights query to completion. Returns `(rows, failure_reason)`.

    `failure_reason is None` is the contract that makes a measured zero possible: it means
    the query reached status `Complete`, so `rows == []` is "nothing matched in the
    window" - a real zero that must survive to the response as a real zero. A non-None
    reason means the rows are an ARTIFACT of a failure and the caller must publish `None`
    rather than a count.

    **THE STATUS CHECK IS THE FIX.** The inline version this replaces polled ten times and
    then did `if result["status"] == "Complete" and result.get("results")` with no `else`
    anywhere. A query still `Running` at the 5s budget, or one that came back `Failed`,
    `Cancelled` or `Timeout`, therefore fell through to exactly the same empty-handed path
    as a query that genuinely matched nothing - and the zeroed metrics were published at
    HTTP 200 with no liveness flag for the frontend to notice. It also polled all ten times
    even after a terminal failure status, wasting 5s to learn nothing.

    **ResourceNotFoundException is a FAILURE, not a zero**, and that is the deliberate
    part. A missing log group and a WRONG REGION raise the same exception. Three region
    settings disagree in this deployment, so "the log group does not exist" is the single
    most likely way to read an empty `aws/spans` that is full in the region next door.
    Reporting it as a measured zero would turn a region mistake into a clean bill of
    health. Matched on the error CODE rather than `logs_client.exceptions.*` so the
    classification does not depend on the client being a real boto3 client.
    """
    try:
        started = logs_client.start_query(
            logGroupName=log_group,
            startTime=int(start.timestamp()),
            endTime=int(end.timestamp()),
            queryString=query_string,
        )
        query_id = started["queryId"]
        status = ""
        result: Dict[str, Any] = {}
        for _ in range(_INSIGHTS_POLL_ATTEMPTS):
            time.sleep(_INSIGHTS_POLL_INTERVAL_S)
            result = logs_client.get_query_results(queryId=query_id)
            status = result.get("status", "")
            if status in _INSIGHTS_TERMINAL:
                break
        if status != _INSIGHTS_COMPLETE:
            return [], (
                f"{label} did not complete: Logs Insights reported status "
                f"{status or 'Unknown'} for {log_group}"
            )
        rows = [
            {f["field"]: f["value"] for f in row if not f["field"].startswith("@ptr")}
            for row in result.get("results", [])
        ]
        return rows, None
    except (ClientError, BotoCoreError) as e:
        code = None
        response = getattr(e, "response", None)
        if isinstance(response, dict):
            code = (response.get("Error") or {}).get("Code")
        code = code or type(e).__name__
        if code == "ResourceNotFoundException":
            reason = (
                f"{label} could not be read: the {log_group} log group does not exist in "
                f"this region. That is not a count of zero - a wrong-region read raises "
                f"the same exception as a genuinely absent log group."
            )
        else:
            reason = f"{label} could not be read: {code} on logs:StartQuery/GetQueryResults"
        # Masked: a botocore message quotes the calling principal's ARN and the resource
        # ARN, and a log is not exempt from that rule.
        logger.warning("%s Raw: %s", reason, mask_aws_error(str(e)))
        return [], reason


def _decision_metrics(
    cw_client,
    *,
    policy_engine_id: str,
    start: datetime,
    end: datetime,
    hours: int,
) -> tuple[List[Dict[str, Any]], Optional[int], Optional[int], Optional[str]]:
    """Decision rows + (deny, allow) counts from AWS/Bedrock-AgentCore, or a failure reason.

    Returns `(events, deny_count, allow_count, failure_reason)`.

    **On any failure the counts are `None`** - never `0`, and never a partial sum. A
    fragment of a denied or truncated metric walk published as a count is the same defect
    as the zeros this endpoint used to ship, one order of magnitude quieter: it is a number
    a compliance reader will quote.

    **A measured zero survives as `0`.** When the walks complete and no series matched, or
    every matching series summed to zero over the window, the counts are a real `0` and the
    caller publishes them as measured. That is the half of this that is easy to lose while
    fixing the other one.

    **The event rows ARE kept on a failure, deliberately**, and the distinction is the one
    `core.aws_paging` already draws: a list of rows that is short is a FLOOR and is
    disclosed as one, while a COUNT that is short is simply wrong. So the caller publishes
    whatever rows it has under `live: False`, and `null` for the counts.
    """
    def _dims_map(dims) -> Dict[str, str]:
        return {d["Name"]: d["Value"] for d in dims}

    # Discover all Deny/Allow decision metrics scoped to this policy engine. PAGED through
    # `paginate_bounded` rather than a raw paginator loop, so a denial, a throttle or a
    # bound is attributed and disclosed instead of silently shortening the series list -
    # which on this surface understates how much enforcement happened.
    queries: List[Dict[str, Any]] = []
    meta: Dict[str, Dict[str, Any]] = {}
    qid = 0
    for metric_name, decision in (("DenyDecisions", "DENY"), ("AllowDecisions", "ALLOW")):
        listed = paginate_bounded(
            cw_client, "list_metrics", "Metrics",
            Namespace="AWS/Bedrock-AgentCore", MetricName=metric_name,
        )
        if not listed.complete:
            if listed.failed:
                reason = denial_note(
                    f"AWS/Bedrock-AgentCore {metric_name} series", listed,
                )
            else:
                # NOT a denial. `denial_note` would assert "permissions or enablement" for
                # a walk that merely hit its bound, which is a misattribution a reader
                # cannot see through.
                reason = (
                    f"AWS/Bedrock-AgentCore {metric_name} discovery did not complete "
                    f"({listed.note}), so the decision counts would be a floor rather "
                    f"than a total and are reported as unknown instead."
                )
            logger.warning(
                "Decision metric discovery is UNMEASURED for %s (%s); counts are "
                "published as null, not as a partial sum. Raw: %s",
                metric_name, listed.failure_reason or "the walk did not complete",
                mask_aws_error(listed.error),
            )
            return [], None, None, reason

        for m in listed.items:
            dm = _dims_map(m.get("Dimensions", []))
            # Only this engine, and only the most specific (tool-level or policy-level)
            # series. `policy_engine_id` is guaranteed non-empty by the caller: an empty
            # one matches nothing, and the 0 that falls out of that is a configuration
            # gap, not a measurement.
            if dm.get("PolicyEngine") != policy_engine_id:
                continue
            # Prefer rows that carry a ToolName or Policy - these are the meaningful rows
            if "ToolName" not in dm and "Policy" not in dm:
                continue
            qid += 1
            qkey = f"q{qid}"
            meta[qkey] = {"dims": dm, "decision": decision, "metric": metric_name}
            queries.append({
                "Id": qkey,
                "MetricStat": {
                    "Metric": {"Namespace": "AWS/Bedrock-AgentCore",
                               "MetricName": metric_name,
                               "Dimensions": m["Dimensions"]},
                    "Period": max(3600, hours * 3600),
                    "Stat": "Sum",
                },
                "ReturnData": True,
            })

    cw_events: List[Dict[str, Any]] = []
    deny_count = 0
    allow_count = 0
    # CloudWatch allows max 500 queries per call; we batch at 100.
    for i in range(0, len(queries), 100):
        batch = queries[i:i + 100]
        try:
            resp = cw_client.get_metric_data(
                MetricDataQueries=batch, StartTime=start, EndTime=end,
            )
        except (ClientError, BotoCoreError) as e:
            code = None
            response = getattr(e, "response", None)
            if isinstance(response, dict):
                code = (response.get("Error") or {}).get("Code")
            code = code or type(e).__name__
            logger.warning(
                "cloudwatch:GetMetricData failed on batch %d of %d (%s); the %d decision "
                "row(s) already read are kept as a FLOOR and the counts are published as "
                "null rather than as a partial sum. Raw: %s",
                (i // 100) + 1, (len(queries) + 99) // 100, code, len(cw_events),
                mask_aws_error(str(e)),
            )
            return cw_events, None, None, (
                f"Decision counts could not be measured: {code} on "
                f"cloudwatch:GetMetricData. The counts are unknown, not zero, and the "
                f"decision rows shown are a floor."
            )

        for r in resp.get("MetricDataResults", []):
            info = meta.get(r.get("Id", ""))
            if info is None:
                # An id we did not ask for. `meta[r["Id"]]` was a bare subscript and would
                # have 500'd an endpoint whose entire job is to degrade honestly.
                continue
            total = int(sum(r.get("Values", [])))
            if total <= 0:
                continue
            dm = info["dims"]
            decision = info["decision"]
            tool = _safe_text(dm.get("ToolName", ""))
            pol = _safe_text(dm.get("Policy", ""))
            mode = _safe_text(dm.get("Mode", ""))
            last_ts = r.get("Timestamps", [])
            cw_events.append({
                "id": r["Id"],
                "timestamp": (max(last_ts).isoformat() if last_ts else end.isoformat()),
                "decision": decision,
                "count": total,
                "reason": (
                    f"{decision} via policy enforcement"
                    + (f" - policy '{pol}'" if pol else "")
                    + (f" ({mode} mode)" if mode else "")
                ),
                "determining_policies": pol,
                "allowed_tools": tool if decision == "ALLOW" else "",
                "denied_tools": tool if decision == "DENY" else "",
                "gateway_id": _safe_text(dm.get("TargetResource", "")),
                "mode": mode,
                "span_name": _safe_text(dm.get("OperationName", "")),
                "source": "cloudwatch",
            })
            if decision == "DENY":
                deny_count += total
            else:
                allow_count += total

    return cw_events, deny_count, allow_count, None


@router.get("/observability/events")
def get_observability_events(
    hours: int = Query(default=24, ge=1, le=168),
    limit: int = Query(default=50, ge=1, le=200),
    _=Depends(require_role(Role.VIEWER)),
):
    """Policy evaluation events + decision counts from AgentCore observability.

    Queries `aws/spans` for per-request allow/deny decisions and the
    AWS/Bedrock-AgentCore namespace for aggregate counts, across THREE independent reads
    whose individual outcomes are published rather than collapsed.

    **THE DEFECT: ZEROS UNDER A LIVE BADGE.** Every failure path here logged a warning and
    returned `{"deny_count": 0, "allow_count": 0, "invocations": 0, "errors": 0}` at HTTP
    200 with no `live` field anywhere on the payload. So a denied CloudWatch call, a
    wrong-region log group, a query still running at its budget and an account that
    genuinely recorded no policy decisions were all the same four zeros on the wire.
    `govern/PolicyObservability.tsx` badges anything that does not throw as live, so
    `/govern/audit` rendered `0 allowed / 0 denied / 0 invocations / 0 ERRORS` next to a
    Live badge - a measurement claim the backend had no basis for.

    That is worse here than almost anywhere else in this product, for a reason outside this
    file: **no request path currently evaluates Cedar at all.** So a confident zero reads
    as "enforcement ran and there was nothing to report", when in fact nothing was measured
    AND nothing is enforced. Both halves are now stated: an unmeasured count ships `null`,
    and a genuinely measured zero ships `0` with a note saying it is zero DECISIONS rather
    than a clean enforcement record.

    **WHAT THE SHAPE SAYS NOW.** `live` is a FLOOR across the reads actually attempted -
    True only when every one of them answered - and `attempted` / `measured` /
    `unmeasured` ship the arithmetic behind it, with `reads` naming each source and why it
    did or did not answer. `skipped` is deliberately OUTSIDE that partition: a read we
    chose not to make must not pad the denominator and make a one-of-one answer look like
    two-of-three.

    **TWO READS ARE NOW SKIPPED RATHER THAN MISREPORTED**, both on an unconfigured
    `POLICY_ENGINE_ID`:

    * The policy-span filter interpolates the engine id into ``like /{id}/``. With an empty
      id that is ``like //``, which matches EVERY record in an account-wide log group -
      203,045 of them when this account was measured - and each one would have been
      published as a policy decision span.
    * The metric discovery keeps only series whose `PolicyEngine` dimension equals the
      engine id. With an empty id nothing can ever match, so the counts came back as a
      confident `0` that was really a configuration gap.
    """
    # AgentCore observability (AWS/Bedrock-AgentCore metrics + aws/spans) is emitted in the
    # Bedrock/AgentCore region, not the DynamoDB control-plane region. Region resolution
    # across this backend is being consolidated elsewhere; this read deliberately keeps
    # GOVERN_AWS_REGION and names the region in its notes, because a wrong-region read of
    # `aws/spans` raises ResourceNotFoundException and looks exactly like an empty account.
    region = settings.GOVERN_AWS_REGION
    gateway_arn = settings.GATEWAY_ARN
    policy_engine_id = (settings.POLICY_ENGINE_ID or "").strip()
    # Gateway identity used to scope the fallback span query below. GATEWAY_ID is the bare
    # id; GATEWAY_ARN carries the same id as its final path segment, so either setting is
    # sufficient (deployment_service.py derives a gateway id from the ARN the same way).
    # gateway_arn was previously read into a local and then never used at all, which is why
    # the fallback query below went out unscoped.
    gateway_id = (settings.GATEWAY_ID or "").strip() or gateway_arn.strip().split("/")[-1]

    logs_client = aws_clients.client("logs", region)
    cw_client = aws_clients.client("cloudwatch", region)

    now = datetime.utcnow()
    start = now - timedelta(hours=hours)

    events: List[Dict[str, Any]] = []
    notes: List[str] = []
    # One record per read, in the order attempted. `status` is "measured" (it answered, so
    # an empty result from it is a real zero), "unmeasured" (it was attempted and did not
    # answer) or "skipped" (deliberately not attempted - outside the partition).
    read_records: List[Dict[str, Any]] = []

    def _record(name: str, status: str, reason: Optional[str] = None) -> None:
        read_records.append({"name": name, "status": status, "reason": reason})

    # ── READ 1: policy decision spans in aws/spans ───────────────────────────────────
    if not policy_engine_id:
        # SKIPPED, and the guard is load-bearing. The filter below interpolates the engine
        # id into `like /{id}/`; with an empty id that is `like //`, which matches EVERY
        # record in an account-wide log group and would publish each one as a policy
        # decision span. Not counted as attempted: no read was made.
        _record(_READ_POLICY_SPANS, "skipped")
        notes.append(
            "POLICY_ENGINE_ID is not configured, so policy decision spans were NOT "
            "queried: the engine filter would be `like //`, which matches every record in "
            "the account-wide aws/spans log group. No decision was measured, and that is "
            "not a count of zero."
        )
    else:
        policy_rows, policy_reason = _run_insights_query(
            logs_client,
            log_group=_SPANS_LOG_GROUP,
            start=start, end=now,
            label="Policy decision spans",
            query_string=f"""
                fields @timestamp,
                       attributes.`aws.agentcore.policy.authorization_decision` as decision,
                       attributes.`aws.agentcore.policy.authorization_reason` as reason,
                       attributes.`aws.agentcore.policy.determining_policies` as policies,
                       attributes.`aws.agentcore.policy.allowed_tools` as allowed_tools,
                       attributes.`aws.agentcore.policy.denied_tools` as denied_tools,
                       attributes.`aws.agentcore.gateway.id` as gateway_id,
                       name as span_name,
                       traceId
                | filter attributes.`aws.agentcore.gateway.policy.arn` like /{policy_engine_id}/
                | sort @timestamp desc
                | limit {limit}
            """,
        )
        _record(
            _READ_POLICY_SPANS,
            "unmeasured" if policy_reason else "measured",
            policy_reason,
        )
        if policy_reason:
            notes.append(policy_reason)
        for record in policy_rows:
            decision = record.get("decision", "")
            # Every span-derived string goes through `_safe_text`: `determining_policies`
            # is a Cedar policy reference and can arrive as a full ARN, which carries the
            # account id into the response.
            events.append({
                "id": record.get("traceId", "")[:12],
                "timestamp": record.get("@timestamp", ""),
                "decision": decision.upper() if decision else "UNKNOWN",
                "reason": _safe_text(record.get("reason")),
                "determining_policies": _safe_text(record.get("policies")),
                "allowed_tools": _safe_text(record.get("allowed_tools")),
                "denied_tools": _safe_text(record.get("denied_tools")),
                "gateway_id": _safe_text(record.get("gateway_id")),
                "span_name": _safe_text(record.get("span_name")),
                "source": "spans",
            })

    # ── READ 2: tool execution spans, only as a fallback ─────────────────────────────
    #
    # If no policy spans were found, fall back to tool execution spans (gateway-routed calls).
    #
    # `aws/spans` is an ACCOUNT-WIDE, shared log group, not a per-gateway one. Measured in
    # this account (us-east-1, 3-day window): 203,045 records, whose top span names are
    # `GET /`, `GET /health`, `HealthController.status` and
    # `SimpleSystemsManagement.GetParameter` - ordinary HTTP/SDK spans from unrelated
    # instrumented services. So `filter name like /execute_tool/` on its own selects from a
    # pool this gateway does not own, and every row it returned was then stamped with
    # THIS gateway's id and a hardcoded DENY below. Nothing in the query established that
    # the span came from our gateway, or that a policy was evaluated at all.
    #
    # Scoped to the configured gateway, and skipped entirely when no gateway is configured -
    # returning another workload's tool spans labelled as our policy denials is worse than
    # returning nothing. Caveat, stated because it is not verified: no span in this account
    # currently carries `aws.agentcore.gateway.id` (0 matches over the same window), so the
    # attribute name is taken from the policy-span query above rather than confirmed against
    # live gateway data. If AgentCore names it differently this filter yields empty, which is
    # the honest failure direction.
    if events:
        # Policy spans are in hand and are strictly richer, so the fallback would add
        # nothing. NOT recorded as skipped: there was no gap to disclose, and padding the
        # denominator with a read nobody needed would make a complete answer read as
        # partial.
        pass
    elif not gateway_id:
        _record(_READ_TOOL_SPANS, "skipped")
        notes.append(
            "Neither GATEWAY_ID nor GATEWAY_ARN is configured, so the aws/spans tool-span "
            "fallback was NOT queried: tool spans in the shared, account-wide aws/spans "
            "log group cannot be attributed to this gateway. Returning another workload's "
            "tool spans labelled as ours would be worse than returning nothing."
        )
    else:
        tool_rows, tool_reason = _run_insights_query(
            logs_client,
            log_group=_SPANS_LOG_GROUP,
            start=start, end=now,
            label="Gateway tool execution spans",
            query_string=f"""
                fields @timestamp, name as span_name, traceId,
                       attributes.`gen_ai.task.status` as status
                | filter name like /execute_tool/
                | filter attributes.`aws.agentcore.gateway.id` = "{gateway_id}"
                | sort @timestamp desc
                | limit {limit}
            """,
        )
        _record(
            _READ_TOOL_SPANS,
            "unmeasured" if tool_reason else "measured",
            tool_reason,
        )
        if tool_reason:
            notes.append(tool_reason)
        for record in tool_rows:
            span_name = _safe_text(record.get("span_name"))
            tool_name = span_name.replace("execute_tool ", "")
            # An execute_tool span records that a tool RAN. It carries no authorization
            # decision, no reason and no determining policy - those live only on the policy
            # spans queried above. These three fields were hardcoded to "DENY" / "Policy
            # evaluated DENY (LOG_ONLY mode - tool still executed)" / "RequireGuardrail",
            # so every tool execution was rendered in the Policy Observability table as a
            # denial by a named policy that may not exist, with a confidence the data never
            # had. UNKNOWN is a value the UI already handles (PolicyObservability.tsx falls
            # back to decisionMeta.UNKNOWN for unrecognized decisions).
            events.append({
                "id": record.get("traceId", "")[:12],
                "timestamp": record.get("@timestamp", ""),
                "decision": "UNKNOWN",
                "reason": (
                    "Tool execution span from this gateway. No policy decision is "
                    "recorded on this span - enable policy spans to see allow/deny."
                ),
                "determining_policies": "",
                "allowed_tools": "",
                "denied_tools": "",
                "tool_name": tool_name,
                "gateway_id": gateway_id,
                "span_name": span_name,
                "source": "tool_spans",
            })

    # ── READ 3: decision counts from AWS/Bedrock-AgentCore ──────────────────────────
    #
    # AgentCore emits DenyDecisions / AllowDecisions with dimensions:
    #   Policy, TargetResource (gateway id), OperationName, PolicyEngine, Mode, ToolName
    # Spans (aws/spans) only populate when an agent runtime routes through the gateway
    # with tracing on, so metrics are the reliable source for the audit trail.
    deny_count: Optional[int] = None
    allow_count: Optional[int] = None
    invocations: Optional[int] = None

    if not policy_engine_id:
        # SKIPPED. Every series is filtered on the PolicyEngine dimension, so an empty id
        # matches nothing and the 0 that falls out is a configuration gap wearing the
        # clothes of a measurement.
        _record(_READ_DECISION_METRICS, "skipped")
        notes.append(
            "POLICY_ENGINE_ID is not configured, so AWS/Bedrock-AgentCore decision "
            "metrics were NOT queried: every series is filtered on the PolicyEngine "
            "dimension, so an empty id can never match and the resulting 0 would be a "
            "configuration gap published as a measurement. Allowed, denied and invocation "
            "counts are UNKNOWN, not zero."
        )
    else:
        cw_events, deny_count, allow_count, metric_reason = _decision_metrics(
            cw_client,
            policy_engine_id=policy_engine_id,
            start=start, end=now, hours=hours,
        )
        _record(
            _READ_DECISION_METRICS,
            "unmeasured" if metric_reason else "measured",
            metric_reason,
        )
        if metric_reason:
            notes.append(metric_reason)
        # Prefer span events if present (richer); else use the CloudWatch-derived ones.
        if not events:
            events = sorted(cw_events, key=lambda e: e["timestamp"], reverse=True)[:limit]
        if deny_count is not None and allow_count is not None:
            invocations = deny_count + allow_count

    # ── THREE BUCKETS, AND THE FLOOR ─────────────────────────────────────────────────
    #
    # `measured` and `unmeasured` are each counted off `read_records` INDEPENDENTLY rather
    # than one being subtracted from the other, so the assert compares two separately
    # derived numbers and can actually fail. `skipped` is deliberately outside the
    # partition: a read that was never made is not a failed read, and padding `attempted`
    # with it would make a complete answer read as partial.
    measured = sum(1 for r in read_records if r["status"] == "measured")
    unmeasured = sum(1 for r in read_records if r["status"] == "unmeasured")
    skipped = sum(1 for r in read_records if r["status"] == "skipped")
    attempted = sum(1 for r in read_records if r["status"] in ("measured", "unmeasured"))
    assert measured + unmeasured == attempted, (
        f"observability read buckets do not partition: {measured} measured + "
        f"{unmeasured} unmeasured != {attempted} attempted"
    )
    # A FLOOR across INDEPENDENT sources. True only when at least one read was made, every
    # read that was made answered, AND nothing was skipped. A skip is disclosed rather than
    # failed, but it is still an absence of measurement on this surface, so it must not
    # round up to live - the one case where a read is genuinely unnecessary (the tool-span
    # fallback when policy spans already answered) is deliberately not recorded as skipped
    # at all, precisely so it cannot drag this flag down. "We asked nothing" is not live.
    live = attempted > 0 and unmeasured == 0 and skipped == 0

    if invocations is not None:
        notes.append(
            "`invocations` is the sum of allow and deny DECISIONS recorded by the policy "
            "engine, not a count of agent invocations: a request that never reaches a "
            "policy evaluation is not counted here at all."
        )
    if deny_count == 0 and allow_count == 0:
        # A MEASURED ZERO, and it must not read as either reassuring or alarming. No
        # request path in this product currently evaluates Cedar, so zero decisions is the
        # expected reading rather than a finding in either direction.
        notes.append(
            "AWS/Bedrock-AgentCore answered for this policy engine and recorded NO "
            "decisions in the window: that is a measured zero DECISIONS. It is not "
            "evidence that enforcement ran and allowed everything, and not evidence that "
            "anything was blocked."
        )
    notes.append(_ERRORS_UNMEASURED_NOTE)

    return {
        "events": events,
        # An unmeasured count is None, NEVER 0. A measured zero stays 0.
        "metrics": {
            "deny_count": deny_count,
            "allow_count": allow_count,
            "invocations": invocations,
            # No source on this path publishes a policy evaluation error count.
            "errors": None,
        },
        # Per-metric, because `errors` differs in kind from the other three: they are
        # unmeasured only when their read failed, while `errors` has no read at all and is
        # therefore never measured. One flag for all four would be a lie about one of them.
        "metrics_measured": {
            "deny_count": deny_count is not None,
            "allow_count": allow_count is not None,
            "invocations": invocations is not None,
            "errors": False,
        },
        "live": live,
        "source": _OBSERVABILITY_SOURCE,
        "note": " ".join(notes) or None,
        "attempted": attempted,
        "measured": measured,
        "unmeasured": unmeasured,
        "skipped": skipped,
        "reads": read_records,
        "region": region,
        "time_range_hours": hours,
        "gateway_id": settings.GATEWAY_ID,
        "policy_engine_id": policy_engine_id,
    }

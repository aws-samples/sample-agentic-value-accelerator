"""Agent kill switch routes — HKMA R.4.3 "prompt suspension, access revocation and
prevention of further actions".

Distinct from `govern_aidlc.py`'s `/killswitch`, which toggles harness DISCOVERY and
stops no agent. See models/govern_agent_killswitch.py for why both exist.

TWO THINGS THIS MODULE DOES DIFFERENTLY FROM THE OLDER SWITCH
-------------------------------------------------------------
1. `dry_run` defaults to True in the request model, so arming is always explicit. A
   caller that omits the field gets a plan.
2. The audit principal comes from the VERIFIED token, not from an `x-user-email`
   header. The harness switch writes `disabled_by` straight from that header on an
   ADMIN-gated route, so its record of who tripped it is spoofable by anyone who can
   reach the route. `_authenticated_principal` below reuses the same derivation
   `api/routes/users.py::get_current_user` uses, which only honours the header when
   `_is_dev_auth_allowed()` - i.e. never in production.

THE FLEET CONTROLS LIVE HERE TOO, UNDER `/fleet/*`
--------------------------------------------------
`EmergencyControls.tsx` ("Fleet Controls") offered its actions and called ZERO
endpoints. The four with a genuine, reversible AWS mechanism are served from this router
rather than a new one, for two reasons:

  1. Two of the four ARE this file's kill switch, generalised from one agent to every
     execution role in the fleet. They delegate to the same
     `GovernAgentKillSwitchService`, write the same `AvaAgentKillSwitchDeny` policy name,
     and are undone by the same `DeleteRolePolicy`. A separate router would imply a
     separate mechanism.
  2. Registering on an existing router means `main.py` and `api/routes/__init__.py` are
     untouched - seven sibling branches are live and both of those files are contended.

Path shapes were checked against this router's existing routes: the `/{agent_id}/...`
routes all require a second segment of `state`, `arm` or `disarm`, so nothing under
`/fleet/...` can be captured by them. Order of registration therefore does not matter,
but the fleet routes are added after the per-agent ones regardless.
"""

from __future__ import annotations

import logging
from typing import Optional

from fastapi import APIRouter, Body, Depends, Request

from core import region_config, region_scope
from core.rbac import Role, require_role
from models.govern_agent_killswitch import (
    AgentKillSwitchRequest,
    AgentKillSwitchResponse,
    AgentKillSwitchState,
)
from models.govern_fleet_actions import (
    FleetActionCatalogResponse,
    FleetActionId,
    FleetActionRequest,
    FleetActionResponse,
    KillFleetRequest,
    LogOnlyRequest,
    PatternFilterRequest,
    RestrictRoleRequest,
)
from models.govern_control_audit import ControlAction, ControlActionFeed
from services.govern_agent_killswitch_service import GovernAgentKillSwitchService
from services.govern_audit_service import GovernAuditService
from services.govern_control_audit_service import GovernControlAuditService
from services.govern_fleet_actions_service import GovernFleetActionsService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/govern/agent-killswitch", tags=["govern-agent-killswitch"])

# Tier 2, and SINGLE_REGION rather than MULTI_REGION because that is what the code below
# actually does: it takes `get_governed_regions()[0]` and reads that one region. An agent
# of the same kind in a second governed region is not seen and cannot be stopped from
# here, so claiming multi-region coverage would overstate the reach of a safety control -
# the worst place to be optimistic. The IAM policy write underneath is account-global, but
# the surface's coverage is bounded by the discovery read, not by the write.
#
# ONE ROUTE ON THIS ROUTER IS NOT TIER 2: `GET /audit/actions` reads AVA's OWN audit table
# (tier 1, `region_config.table_region("GOVERN_AUDIT")`), not the governed fleet. The
# declared scope still describes this surface correctly - it is a claim about how much of
# the CUSTOMER'S estate the controls here can see and stop, and the audit read makes no
# claim about the estate at all. See `_control_audit()` for why that route resolves a
# different region, and note that on a dev host the two tiers genuinely differ.
REGION_SCOPE = region_scope.declare(
    "govern_agent_killswitch", region_scope.SINGLE_REGION, prefix="/govern/agent-killswitch"
)


def _service() -> GovernAgentKillSwitchService:
    # Tier 2, the GOVERNED fleet - not AVA's own control-plane region. Using
    # control_region() here would look correct in a single-region deployment and fail to
    # find the agent in every other.
    #
    # First governed region as the default, with the service resolving per call where a
    # region is passed. A kill switch spanning several governed regions needs the region
    # on the request, which the agent id does not carry; that is a follow-up, and until
    # then arming an agent outside the first governed region reports its execution role
    # as unresolvable rather than silently acting on the wrong account.
    governed = region_config.get_governed_regions()
    return GovernAgentKillSwitchService(
        region=governed[0] if governed else region_config.control_region()
    )


def _expected_role_param(value: Optional[str]) -> Optional[str]:
    """Treat an EMPTY `expected_role` as not supplied; anything else is passed through.

    `?expected_role=` arrives as `""`, not None, and that is almost always a client
    serialising an undefined value rather than an operator stating a role. The service is
    deliberately strict - any non-None value it receives must reduce to a legal role name
    or the call is refused - so this one HTTP-shaped ambiguity is resolved HERE, where it
    originates, rather than by loosening the guard. Refusing an arm during an incident
    over an empty query string would be a real cost for no safety gain: an empty string
    carries no expectation that could be violated.
    """
    return value if (value or "").strip() else None


def _control_audit() -> GovernControlAuditService:
    """The durable audit recorder for every control action on this router.

    TIER 1, AVA'S OWN CONTROL PLANE - NOT the governed-fleet region the rest of this file
    resolves. That distinction is the one thing to get right here: `_service()` and
    `_fleet_service()` above deliberately use `get_governed_regions()[0]` because they act
    on the CUSTOMER'S agents, while the audit log is AVA's own system of record and lives
    in AVA's own table region. Writing the record into the governed region would scatter
    the examiner-facing log across every region AVA governs, and on this host the three
    tiers resolve to three DIFFERENT regions, so the mistake would not show up locally as
    an error - just as rows nobody can find.

    `region_config.table_region("GOVERN_AUDIT")` is the same resolution
    `api/routes/govern_audit.py:38` uses, so this router's records land in the one table
    `GET /govern/audit/events/feed` reads. `process_cached` matches the sibling audit route
    so the boto3 handle is rebuilt when credentials rotate rather than being pinned for the
    process lifetime.
    """
    from core import aws_clients
    from core.config import settings

    def _build() -> GovernControlAuditService:
        return GovernControlAuditService(
            GovernAuditService(
                table_name=settings.GOVERN_AUDIT_TABLE_NAME,
                region=region_config.table_region("GOVERN_AUDIT"),
            )
        )

    return aws_clients.process_cached("govern_agent_killswitch:control_audit", _build)


def _authenticated_principal(request: Request) -> Optional[str]:
    """The caller's identity from the verified token, or None.

    Thin alias over `core.rbac.authenticated_principal`, which is where this derivation
    now lives so the harness kill-switch toggle in govern_aidlc.py shares it rather than
    carrying a second copy that can drift.
    """
    from core.rbac import authenticated_principal

    return authenticated_principal(request)


# ───────────────────────── durable audit, attached to the response ─────────────────────────
#
# ACT, THEN AUDIT. Both helpers below are called only AFTER the service call has returned,
# so a failure in the audit path cannot stop an operator containing an agent. The full
# reasoning - including why audit-then-act is worse even when non-blocking, and what covers
# the window this opens - is in services/govern_control_audit_service.py's module
# docstring. `record*()` is documented never to raise; the `try` here is belt-and-braces
# for the import and the attribute access, because "the audit layer 500'd a successful
# containment" is the one outcome this whole change must not produce.


def _record_killswitch(
    action: ControlAction,
    endpoint: str,
    agent_id: str,
    result: AgentKillSwitchResponse,
    principal: Optional[str],
    reason: Optional[str],
    *,
    reason_supplied: bool,
) -> AgentKillSwitchResponse:
    """Record a live arm/disarm and return the response with its audit receipt attached."""
    try:
        receipt = _control_audit().record_killswitch(
            action=action, endpoint=endpoint, agent_id=agent_id, response=result,
            principal=principal, reason=reason, reason_supplied=reason_supplied,
        )
        # model_copy rather than mutation: these responses are returned straight to
        # FastAPI, and a copy keeps the service's own object unmodified for any caller
        # that holds it (the fleet service calls the kill-switch service directly).
        return result.model_copy(update={"audit": receipt})
    except Exception:
        logger.exception(
            "Control-action audit attachment failed for %s on %s. The action itself "
            "completed and its result is being returned unchanged.", action.value, endpoint,
        )
        return result


def _record_fleet(
    action: ControlAction,
    endpoint: str,
    result: FleetActionResponse,
    principal: Optional[str],
    reason: Optional[str],
    *,
    agent_id: Optional[str] = None,
) -> FleetActionResponse:
    """Record a live fleet action and return the response with its audit receipt attached.

    `reason` is mandatory on every fleet request model, so `reason_supplied` is True here
    unconditionally - unlike the disarm path, which has no body to carry one.
    """
    try:
        receipt = _control_audit().record_fleet_action(
            action=action, endpoint=endpoint, response=result, principal=principal,
            reason=reason, reason_supplied=bool((reason or "").strip()), agent_id=agent_id,
        )
        return result.model_copy(update={"audit": receipt})
    except Exception:
        logger.exception(
            "Control-action audit attachment failed for %s on %s. The action itself "
            "completed and its result is being returned unchanged.", action.value, endpoint,
        )
        return result


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/{agent_id}/state", response_model=AgentKillSwitchState)
def get_killswitch_state(
    agent_id: str,
    _role: Role = Depends(require_role(Role.VIEWER)),
) -> AgentKillSwitchState:
    """Whether the deny policy is currently on this agent's execution role.

    `armed` is None when IAM could not be read, which a caller MUST NOT render as "not
    armed" - that would be a false all-clear on the one control an operator checks
    during an incident.
    """
    return _service().state(agent_id)


@router.post("/{agent_id}/arm", response_model=AgentKillSwitchResponse)
def arm_killswitch(
    request: Request,
    agent_id: str,
    body: AgentKillSwitchRequest = Body(...),
    expected_role: Optional[str] = None,
    _role: Role = Depends(require_role(Role.ADMIN)),
) -> AgentKillSwitchResponse:
    """Plan (default) or arm the kill switch for one agent.

    ADMIN, because an armed switch stops an agent doing its job. `body.dry_run` defaults
    to True, so this endpoint is safe to call for a plan and requires `dry_run: false`
    to take effect. The response echoes `dry_run` and reports every limb separately, so
    a UI cannot render a plan as an applied action.

    `expected_role` (optional) is the execution role the caller believes it is acting on -
    an ARN, the masked tail this API returns as `limbs[].target`, or a bare role name. When
    present, the access-revocation limb is REFUSED unless the agent still resolves to that
    role. A caller that showed an operator a role and a blast radius should send back the
    role it showed: approving a plan for one role and writing to another is the race this
    closes. A query param rather than a body field because `AgentKillSwitchRequest` is
    shared with the fleet-control and inventory-gate paths. A live run re-confirms the role
    immediately before the write regardless of this argument.
    """
    principal = _authenticated_principal(request)
    result = _service().arm(
        agent_id, body, requested_by=principal,
        expected_role=_expected_role_param(expected_role),
    )
    # Logged at WARNING for a live arm regardless of outcome, and KEPT now that a durable
    # record exists rather than replaced by it: the log line is written in-process with no
    # network call, so it survives the one window act-then-audit opens (a process death
    # between the IAM write and the DynamoDB write). An attempt that FAILED is exactly as
    # important to an incident reviewer as one that succeeded - more so, because the agent
    # is still running.
    if not body.dry_run:
        logger.warning(
            "AGENT KILL SWITCH arm attempt: agent=%s armed=%s by=%s reason=%r limbs=%s",
            agent_id, result.armed, principal or "unknown", body.reason,
            {l.limb.value: l.outcome.value for l in result.limbs},
        )
        result = _record_killswitch(
            ControlAction.AGENT_ARM, f"{router.prefix}/{agent_id}/arm",
            agent_id, result, principal, body.reason, reason_supplied=True,
        )
    return result


@router.post("/{agent_id}/disarm", response_model=AgentKillSwitchResponse)
def disarm_killswitch(
    request: Request,
    agent_id: str,
    dry_run: bool = True,
    expected_role: Optional[str] = None,
    reason: Optional[str] = None,
    _role: Role = Depends(require_role(Role.ADMIN)),
) -> AgentKillSwitchResponse:
    """Remove the deny policy. Dry run by default, symmetrically with arm.

    Note what this does NOT undo: terminated sessions stay terminated. Disarming
    restores the role's grants; it does not resume work that was stopped.

    `expected_role` carries the same guard as arm, for the same reason: the deny policy is
    shared by every occupant of the role, so a disarm that lands on a role the agent has
    since left releases those occupants while reporting success for an agent that is still
    denied through its new role.

    `reason` IS OPTIONAL HERE AND REQUIRED ON ARM, WHICH IS AN ASYMMETRY WORTH NAMING.
    `AgentKillSwitchRequest.reason` is mandatory with `min_length=8`; this route takes no
    body at all, and adding a required one would break every caller mid-incident on a
    destructive endpoint - so the param is optional and backward compatible. But the
    service fills its response's `reason` with the LITERAL STRING "disarm"
    (govern_agent_killswitch_service.py:1465), which is a placeholder, and storing that in
    an audit record would read as though an operator had justified releasing a containment.
    So the audit record carries `reason_supplied=False` and a NULL reason when this param
    is omitted, and the real string when it is given. Releasing containment is as
    consequential as applying it - this route's own docstring says so - so supply it.
    """
    principal = _authenticated_principal(request)
    result = _service().disarm(
        agent_id, requested_by=principal, dry_run=dry_run,
        expected_role=_expected_role_param(expected_role),
    )
    if not dry_run:
        logger.warning(
            "AGENT KILL SWITCH disarm attempt: agent=%s by=%s reason=%r limbs=%s",
            agent_id, principal or "unknown", reason,
            {l.limb.value: l.outcome.value for l in result.limbs},
        )
        supplied = bool((reason or "").strip())
        result = _record_killswitch(
            ControlAction.AGENT_DISARM, f"{router.prefix}/{agent_id}/disarm",
            agent_id, result, principal,
            reason if supplied else None, reason_supplied=supplied,
        )
    return result


# ═══════════════════════════════ FLEET CONTROLS ═══════════════════════════════
#
# Every handler below is `def`, not `async def`, DELIBERATELY. They all perform
# synchronous boto3 calls, and a sync call inside an `async def` runs on the event loop
# itself rather than in the threadpool - a measured case in this backend took a 52.7s POST
# and pushed a concurrent `/ping` into timeout. A plain `def` is run in the threadpool by
# starlette, so a slow fleet walk blocks one worker instead of the whole process. (The
# per-agent routes above are `async def` and predate this; they are not changed here
# because that is a behaviour change to a live destructive endpoint.)


@router.get("/audit/actions", response_model=ControlActionFeed)
def control_action_audit(
    limit: int = 200,
    _role: Role = Depends(require_role(Role.VIEWER)),
) -> ControlActionFeed:
    """Every fleet-control action that was actually performed, newest-first.

    THE READ PATH THAT STOPS THIS BEING A WRITE-ONLY FIELD. This repo has a named defect
    class - a value is written and no aggregate ever reads it ("`hop_coverage` is terminal:
    rendered in one component, consumed by nothing") - and a structured audit record whose
    fields are only ever echoed back would be the same defect with more ceremony. So the
    records are consumable three ways, deliberately:

      1. HERE, as a typed feed whose counts READ the structured fields: `failed` and
         `applied` off `outcome`, `unverified_actor` off `principal_verification`,
         `unmeasured_blast_radius` off the Optional-means-unmeasured rule. `unverified_actor`
         is the one to look at - it is how many containment actions on this estate have an
         actor that is not evidence, which under the dev-auth bypass is all of them.
      2. In the EXISTING audit log. The records are written into the same `GOVERN_AUDIT`
         table under the same partition, so `GET /govern/audit/events/feed` returns them
         and the Audit Trail view in `AuditIncidents.tsx` renders them with no new fetch.
      3. On the control's own response, as `audit` - see `ControlAuditReceipt`.

    VIEWER, not ADMIN. Reading who armed a kill switch is an oversight function, and
    putting the record behind the same role that can perform the action would mean the
    people who review containment are the people who can do it. The record contains no
    unmasked ARN (targets are copied already-masked from the action's own response).

    `limit` caps the underlying audit page, and the control-action filter is applied AFTER
    that cap - so `truncated` makes `total` a floor rather than a total, which is the same
    caveat `AuditEventFeed` carries for the same reason.
    """
    return _control_audit().feed(limit=max(1, min(limit, 1000)))


def _fleet_service() -> GovernFleetActionsService:
    # Tier 2, the GOVERNED fleet - not AVA's own control-plane region. The service
    # resolves this itself from `get_governed_regions()`; passing nothing is correct and
    # keeps the tier decision in one place.
    return GovernFleetActionsService()


@router.get("/fleet/catalog", response_model=FleetActionCatalogResponse)
def fleet_action_catalog(
    _role: Role = Depends(require_role(Role.VIEWER)),
) -> FleetActionCatalogResponse:
    """Which fleet actions AWS can actually perform, and what is specifically missing.

    VIEWER, and it makes no AWS call: achievability is a property of the AWS API surface,
    not of this deployment's grants. The UI fetches this to decide which cards get an
    Execute button, so it is the SINGLE place that judgement is made - a second copy in
    the frontend is how a card that cannot act acquires one.
    """
    return _fleet_service().catalog()


@router.post("/fleet/kill", response_model=FleetActionResponse)
def fleet_kill(
    request: Request,
    body: KillFleetRequest = Body(...),
    _role: Role = Depends(require_role(Role.ADMIN)),
) -> FleetActionResponse:
    """Plan (default) or apply an inline Deny on EVERY execution role in the fleet.

    ADMIN. `dry_run` defaults to True; a live run additionally requires
    `acknowledge_blast_radius: true`, and is REFUSED when the fleet-wide role walk did not
    complete. The dry run names every role, every agent that role carries, AVA's own
    eval/demo agents and any default service role - that list is what the acknowledgement
    refers to.
    """
    principal = _authenticated_principal(request)
    result = _fleet_service().kill_fleet(body, requested_by=principal)
    if not body.dry_run:
        # WARNING regardless of outcome: this is the audit record, and an attempt that
        # FAILED matters at least as much to a reviewer as one that succeeded, because the
        # fleet is still running.
        logger.warning(
            "FLEET KILL attempt: outcome=%s roles=%d by=%s reason=%r",
            result.outcome.value, len(result.targets), principal or "unknown", body.reason,
        )
        result = _record_fleet(
            ControlAction.FLEET_KILL, f"{router.prefix}/fleet/kill",
            result, principal, body.reason,
        )
    return result


@router.post("/fleet/kill/undo", response_model=FleetActionResponse)
def fleet_kill_undo(
    request: Request,
    body: KillFleetRequest = Body(...),
    _role: Role = Depends(require_role(Role.ADMIN)),
) -> FleetActionResponse:
    """Remove the Deny from every execution role in the fleet.

    Subject to the SAME acknowledgement as the kill, deliberately: removing a containment
    during an incident is as consequential as applying one, and an undo that is easier to
    fire than the action it reverses is a hole in the control.
    """
    principal = _authenticated_principal(request)
    result = _fleet_service().kill_fleet(body, requested_by=principal, undo=True)
    if not body.dry_run:
        logger.warning(
            "FLEET KILL UNDO attempt: outcome=%s roles=%d by=%s reason=%r",
            result.outcome.value, len(result.targets), principal or "unknown", body.reason,
        )
        result = _record_fleet(
            ControlAction.FLEET_KILL_UNDO, f"{router.prefix}/fleet/kill/undo",
            result, principal, body.reason,
        )
    return result


@router.post("/fleet/restrict-role", response_model=FleetActionResponse)
def fleet_restrict_role(
    request: Request,
    body: RestrictRoleRequest = Body(...),
    _role: Role = Depends(require_role(Role.ADMIN)),
) -> FleetActionResponse:
    """Deny the ONE execution role resolved from the agent id you name.

    Reads as a per-agent action and is not one. Execution roles are SHARED by default - the
    AgentCore SDK reuses one per workspace - so this resolves the role, lists every other
    occupant, and refuses a live run on a shared role until `acknowledge_co_occupants: true`
    is sent. The gap between `blast_radius.agents_requested` and `.agents` is the finding,
    and it is MEASURED on each request. No occupancy figure is quoted here: the one this
    description used to carry was made false by the role-isolation migration and went on
    being served in the OpenAPI schema afterwards.
    """
    principal = _authenticated_principal(request)
    result = _fleet_service().restrict_role(body, requested_by=principal)
    if not body.dry_run:
        logger.warning(
            "FLEET RESTRICT ROLE attempt: agent=%s outcome=%s reached=%s by=%s reason=%r",
            body.agent_id, result.outcome.value,
            result.blast_radius.agents if result.blast_radius else None,
            principal or "unknown", body.reason,
        )
        result = _record_fleet(
            ControlAction.FLEET_RESTRICT_ROLE, f"{router.prefix}/fleet/restrict-role",
            result, principal, body.reason, agent_id=body.agent_id,
        )
    return result


@router.post("/fleet/log-only", response_model=FleetActionResponse)
def fleet_log_only(
    request: Request,
    body: LogOnlyRequest = Body(...),
    _role: Role = Depends(require_role(Role.ADMIN)),
) -> FleetActionResponse:
    """Move the Cedar policies in the policy engine(s) to LOG_ONLY, or back to ACTIVE.

    `UpdatePolicy` per policy - NOT `UpdatePolicyEngine`, whose input shape carries no
    mode. Send `mode: "ACTIVE"` to undo; each target row reports the `prior_value` it read
    before changing, so a mixed engine is restored exactly rather than flattened.

    ADMIN, because LOG_ONLY means a Cedar `forbid` is recorded and NOT enforced - anything
    the policy was blocking becomes allowed.
    """
    principal = _authenticated_principal(request)
    result = _fleet_service().set_log_only(body, requested_by=principal)
    if not body.dry_run:
        logger.warning(
            "FLEET LOG_ONLY attempt: mode=%s outcome=%s policies=%d by=%s reason=%r",
            body.mode, result.outcome.value, len(result.targets),
            principal or "unknown", body.reason,
        )
        result = _record_fleet(
            ControlAction.FLEET_LOG_ONLY, f"{router.prefix}/fleet/log-only",
            result, principal, body.reason,
        )
    return result


@router.post("/fleet/pattern-filter", response_model=FleetActionResponse)
def fleet_pattern_filter(
    request: Request,
    body: PatternFilterRequest = Body(...),
    _role: Role = Depends(require_role(Role.ADMIN)),
) -> FleetActionResponse:
    """Add one named regex to a guardrail's sensitive-information policy.

    A live run publishes a guardrail VERSION first, so there is an immutable snapshot to
    roll back to, and refuses the edit outright if that snapshot cannot be created.
    `UpdateGuardrail` is a full replacement, so the service re-reads and resends all six
    policy blocks; if any field cannot be round-tripped faithfully it refuses rather than
    writing a guardrail that is quietly weaker than the one on screen.
    """
    principal = _authenticated_principal(request)
    result = _fleet_service().set_pattern_filter(body, requested_by=principal)
    if not body.dry_run:
        logger.warning(
            "FLEET PATTERN FILTER attempt: guardrail=%s regex=%s outcome=%s by=%s reason=%r",
            body.guardrail_id, body.pattern_name, result.outcome.value,
            principal or "unknown", body.reason,
        )
        result = _record_fleet(
            ControlAction.FLEET_PATTERN_FILTER, f"{router.prefix}/fleet/pattern-filter",
            result, principal, body.reason,
        )
    return result


@router.post("/fleet/pattern-filter/undo", response_model=FleetActionResponse)
def fleet_pattern_filter_undo(
    request: Request,
    body: PatternFilterRequest = Body(...),
    _role: Role = Depends(require_role(Role.ADMIN)),
) -> FleetActionResponse:
    """Remove that one named regex, resending every other block unchanged.

    `pattern` is still required by the shared request model and is IGNORED here - the
    regex is identified by `pattern_name`. Removing by name rather than by pattern text is
    deliberate: a caller who mistypes the pattern would otherwise delete nothing and be
    told it succeeded.
    """
    principal = _authenticated_principal(request)
    result = _fleet_service().set_pattern_filter(body, requested_by=principal, undo=True)
    if not body.dry_run:
        logger.warning(
            "FLEET PATTERN FILTER UNDO attempt: guardrail=%s regex=%s outcome=%s by=%s",
            body.guardrail_id, body.pattern_name, result.outcome.value,
            principal or "unknown",
        )
        result = _record_fleet(
            ControlAction.FLEET_PATTERN_FILTER_UNDO,
            f"{router.prefix}/fleet/pattern-filter/undo",
            result, principal, body.reason,
        )
    return result


@router.post("/fleet/attempt/{action}", response_model=FleetActionResponse)
def fleet_attempt(
    request: Request,
    action: FleetActionId,
    body: FleetActionRequest = Body(...),
    _role: Role = Depends(require_role(Role.OPERATOR)),
) -> FleetActionResponse:
    """The honest answer for an action AWS offers no mechanism for.

    Returns **200** with `outcome: "unavailable"` and a `missing` string naming the
    specific API that does not exist or the specific identifier that cannot be enumerated.
    Deliberately not a 404 or a 400: the UI has to render something for every card, and a
    4xx surfaces as a generic "request failed", which reads as transient when the fact is
    permanent.

    An ACHIEVABLE action sent here is refused with a pointer to its own endpoint rather
    than being performed. A generic executor that could perform a destructive action from
    a base request body - no acknowledgement field, no target - is exactly the shape this
    whole change exists to remove.

    OPERATOR rather than ADMIN, because by construction nothing here writes.
    """
    svc = _fleet_service()
    row = next((r for r in svc.catalog().rows if r.action is action), None)
    if row is not None and row.achievable.value == "achievable":
        resp = svc.unavailable(action, body.reason, requested_by=_authenticated_principal(request))
        return resp.model_copy(update={
            "refusal_reason": (
                f"Refused: {row.label} IS achievable and has its own endpoint, which takes "
                "the target and the acknowledgement this generic request cannot carry. "
                "Nothing was done. Call the specific endpoint instead."
            ),
            "missing": None,
        })
    return svc.unavailable(action, body.reason, requested_by=_authenticated_principal(request))

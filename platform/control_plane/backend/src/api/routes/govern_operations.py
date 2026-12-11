"""Govern Operations - API routes for the Operations Hub.

Live operations data for fleet health, incidents, alerts, SLAs, on-call,
changes, metrics, and capacity monitoring.

Sources: CloudWatch, Service Quotas, DynamoDB, PagerDuty (optional).
Follows the Govern route pattern: lazy service singleton, RBAC, graceful degradation.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request

from core import aws_clients, region_config, region_scope
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from models.govern_operations import (
    ActiveAlertsResponse,
    AgentDetailResponse,
    AlertRule,
    AlertRuleCreate,
    AlertRulesResponse,
    AlertSilenceCreate,
    CapacityAlertsResponse,
    CapacityQuotasResponse,
    ChangeRecord,
    ChangeRecordCreate,
    ChangeStatusUpdate,
    ChangeTransitionError,
    CurrentOnCallResponse,
    EscalationPoliciesResponse,
    FleetAgentsResponse,
    FleetStatusResponse,
    Incident,
    IncidentCreate,
    IncidentResponse,
    IncidentUpdate,
    MetricsSummaryResponse,
    MetricsTrendsResponse,
    OnCallScheduleResponse,
    PendingChangesResponse,
    SLABreach,
    SLABreachesResponse,
    SLABreachResolve,
    SLAComplianceReportResponse,
    SLADetailResponse,
    SLAErrorBudgetsResponse,
    SLATarget,
    SLATargetCreate,
    SsmCommandHistoryResponse,
    SsmManagedInstancesResponse,
    SsmRunbooksResponse,
    TimelineEvent,
    TimelineEventCreate,
)
from services.govern_operations_service import (
    # The write-path envelopes (Alert/AlertSilence plus the live/source/note triple) are
    # defined in the service module, not models/govern_operations.py. Importing them from
    # here is the documented interim: relocating them means deleting class definitions
    # from the service and editing its import block, which is a separate change.
    AlertAckResult,
    AlertSilenceResult,
    AlertSilencesResponse,
    # The read-path scope-filter envelopes, same interim placement and same reason. Each
    # SUBCLASSES the response model its route already declared and adds one optional
    # `scope_filter` block, which is OMITTED from the payload entirely when the request
    # named no use case - so an unfiltered response is byte-identical to the one that
    # shipped. See _ScopeFilteredResponse.
    ChangesListScopedResponse,
    GovernOperationsService,
    IncidentsListScopedResponse,
    SLAListScopedResponse,
    scope_filter_id,
)

logger = logging.getLogger(__name__)

# The description shared by the three `scope_use_case_id` query parameters. One string,
# because three copies of a caveat drift apart and the caveat is the important half: an
# OpenAPI consumer reading only two of them would not learn that the filtered count is a
# floor.
_SCOPE_FILTER_QUERY_DESCRIPTION = (
    "Return only records attributed to this registered use case (a `uc-` id: `uc-` plus "
    "exactly 10 lowercase hex characters). Omit it for the unfiltered list, which is "
    "unchanged in every respect. A malformed id is a 422, never a silent empty result - "
    "'no such use case' and 'no rows for this use case' are different answers. WHEN "
    "SUPPLIED, THE RESPONSE CARRIES A `scope_filter` BLOCK AND YOU MUST READ IT: the "
    "attribute is sparse and has no backfill, so while `scope_filter.unattributed` is "
    "above 0 the filtered count is a FLOOR, not a total, and a filtered 0 means 'no "
    "record SAYS it belongs to this use case' rather than 'nothing happened'."
)


def _scope_filter_or_422(raw: Optional[str]) -> Optional[str]:
    """Normalise `scope_use_case_id` at the HTTP boundary, or 422.

    The validation lives in the service module (`scope_filter_id`) so that a direct caller -
    `govern_fleet_service`, `govern_posture_score_service` and `govern_use_case_gate_service`
    all read these methods in-process - cannot bypass it. This wrapper only maps its
    ValueError onto the status code, following `create_sla` below, and is deliberately
    narrow: wrapping the whole service call in `except ValueError` would turn an unrelated
    internal ValueError into a 422 and report a server fault as the caller's typo.
    """
    try:
        return scope_filter_id(raw)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


router = APIRouter(prefix="/govern/operations", tags=["govern-operations"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_operations", region_scope.SINGLE_REGION, prefix="/govern/operations")


def get_service() -> GovernOperationsService:
    """Lazy singleton for the Operations service."""
    def _build() -> GovernOperationsService:
        # table_region("GOVERN_OPERATIONS"), not settings.AWS_REGION. Those resolve to the
        # same string today only because no override is set; passing AWS_REGION directly
        # means GOVERN_OPERATIONS_TABLE_REGION and CONTROL_PLANE_TABLE_REGION are silently
        # ignored on this one path, while every sibling Govern route (govern_audit,
        # govern_compliance, govern_cost) honours them. A relocation knob that works for
        # 3 of 4 stores is worse than none: it would move the others and leave incidents
        # reading an empty table in the old region, with no error to notice.
        #
        # `region` is the incidents TABLE's home (tier 1). `govern_region` is the governed
        # fleet's (tier 2) — Bedrock/AgentCore inventory and their CloudWatch metrics. They
        # are us-east-2 and us-east-1 in the demo account and must not be collapsed.
        return GovernOperationsService(
            table_name=settings.GOVERN_OPERATIONS_TABLE_NAME,
            region=region_config.table_region("GOVERN_OPERATIONS"),
            govern_region=settings.GOVERN_AWS_REGION,
        )

    return aws_clients.process_cached("govern_operations:get_service", _build)


# =============================================================================
# Fleet Health Endpoints
# =============================================================================


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/fleet/status", response_model=FleetStatusResponse)
def get_fleet_status(_=Depends(require_role(Role.VIEWER))):
    """Get aggregated fleet health status.

    Returns summary counts of healthy, degraded, and down agents with
    overall health percentage. Data sourced from Bedrock Agents and
    AgentCore runtimes with CloudWatch metrics for health scoring.

    `summary.pct_healthy` and `summary.avg_health_score` are NULLABLE and are null
    whenever fleet health was not measured - no agents discovered, or every discovered
    agent's health is UNKNOWN (the current state: the CloudWatch health probe returns no
    datapoints). `note` names which of the two it is. Clients must test for null, not
    truthiness: a genuinely measured 0% is a real total outage and must still render.
    """
    return get_service().get_fleet_status()


@router.get("/fleet/agents", response_model=FleetAgentsResponse)
def get_fleet_agents(
    page: int = Query(default=1, ge=1, description="Page number"),
    page_size: int = Query(default=50, ge=1, le=200, description="Items per page"),
    status: Optional[str] = Query(
        default=None,
        description="Filter by status: healthy | degraded | down | unknown",
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """List all agents with health metrics.

    Paginated list of agents with latency, error rate, and health scores.
    Pull from Bedrock Agents, AgentCore runtimes, and CloudWatch metrics.
    """
    return get_service().get_fleet_agents(page=page, page_size=page_size, status_filter=status)


@router.get("/fleet/agents/{agent_id}", response_model=AgentDetailResponse)
def get_agent_detail(agent_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get detailed health information for a single agent.

    Includes health metrics, recent incidents, and recent alerts
    affecting this agent.
    """
    result = get_service().get_agent_detail(agent_id)
    if not result:
        raise HTTPException(status_code=404, detail=f"Agent {agent_id} not found")
    return result


# =============================================================================
# Incidents Endpoints
# =============================================================================


@router.get("/incidents", response_model=IncidentsListScopedResponse)
def list_incidents(
    status: Optional[str] = Query(
        default=None,
        description="Filter by status: open | investigating | identified | monitoring | resolved",
    ),
    severity: Optional[str] = Query(
        default=None, description="Filter by severity: sev1 | sev2 | sev3 | sev4"
    ),
    days: int = Query(default=30, ge=1, le=365, description="Trailing days to include"),
    limit: int = Query(default=50, ge=1, le=200, description="Items per page"),
    page: int = Query(default=1, ge=1, description="Page number"),
    scope_use_case_id: Optional[str] = Query(
        default=None, description=_SCOPE_FILTER_QUERY_DESCRIPTION
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """List incidents with filters.

    Returns incidents with MTTR/MTTD calculations. Stored in the DynamoDB table named by
    `GOVERN_OPERATIONS_TABLE_NAME` (default `fsi-control-plane-govern-operations`), in the
    region resolved by `region_config.table_region("GOVERN_OPERATIONS")`. The response
    carries `live`/`source`/`note`: `source="memory"` means a DynamoDB call failed earlier
    in this process and incidents are NOT being persisted.

    `scope_use_case_id` narrows the list to one registered use case. `mttr_minutes` /
    `mttd_minutes` are then that initiative's, computed over its rows only. It is filtered
    in the service after the partition read, NOT by a `Query(IndexName=...)`: no scope index
    exists on this table, and naming one would raise ValidationException and badge the whole
    store unreachable. The reasoning is quoted in
    `services/govern_operations_service.py` above `scope_filter_id`.
    """
    scope = _scope_filter_or_422(scope_use_case_id)
    return get_service().list_incidents(
        status=status,
        severity=severity,
        days=days,
        limit=limit,
        page=page,
        scope_use_case_id=scope,
    )


@router.post("/incidents", response_model=Incident, status_code=201)
def create_incident(
    req: IncidentCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    x_detection_source: Optional[str] = Header(default=None, alias="x-detection-source"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Create a new incident.

    Requires OPERATOR role. Creates the incident record with an initial timeline event.
    Attribution resolves the VERIFIED bearer token's `email` claim first, then the
    `x-user-email` header, then `"unknown"` - see `core.rbac.audit_actor`.

    TIMESTAMP TRUST MODEL
    ---------------------
    Every duration this module later presents - `ttd_minutes`, `ttr_minutes`, and the
    `mttd_minutes` / `mttr_minutes` means built from them - is only as good as the two
    timestamps it subtracts. An incident opened and closed through this API records the
    gap between two HTTP calls, which says how fast somebody clicked, not how long the
    incident lasted. That number is indistinguishable from a real measurement once it is
    a float on a dashboard, so the record carries its own provenance and this route is
    what decides it:

      `detected_at` omitted
          -> `timestamp_source = "stamped"`. The service uses utcnow() as the onset.
             `ttd_minutes` stays None (there is no detection latency to compute), and any
             MTTR derived from the record MUST NOT be presented as measured.

      `detected_at` supplied, no `x-detection-source` header
          -> `timestamp_source = "asserted"`. An operator typed the onset. Plausible and
             useful, but unverifiable, so a surface may show the derived duration only
             while saying it was operator-supplied.

      `detected_at` supplied WITH a non-empty `x-detection-source` header
          -> `timestamp_source = "observed"`. The caller names the external system the
             onset came from - the intended producer is a CloudWatch alarm's
             `StateUpdatedTimestamp` (e.g. `x-detection-source: cloudwatch-alarm/<name>`).
             This is the only tier whose derived durations are measurements of the
             incident rather than of our own request timing.

    The body cannot self-certify: `IncidentCreate.timestamp_source` is overwritten here
    on every request, so a caller cannot label its own hand-typed timestamp "observed".
    `detected_at` itself is validated by the model - not in the future, not more than 90
    days old - because a bogus onset propagates straight into a presented MTTD.

    SCOPE ATTRIBUTION
    -----------------
    `scope_use_case_id` optionally names the registered use case (a `uc-` id) this incident
    belongs to. It is a foreign key, not a label: a malformed value is a 422 rather than
    being dropped, because a silently-dropped reference is indistinguishable downstream
    from an incident that was never attributed. Omitting it is perfectly valid and means
    exactly that - unattributed - and the stored item then carries no scope attribute at
    all rather than a null. `tags` is unrelated free text and is not a substitute.
    """
    # Trust tier is decided from what the REQUEST proves, not from what it claims, hence
    # the unconditional overwrite: `req.timestamp_source` arriving as "observed" is just
    # a caller's opinion of itself. A detection source named without a detected_at is NOT
    # promoted - naming an alarm does not retroactively supply the onset it saw, so the
    # record is still self-stamped.
    if req.detected_at is None:
        req.timestamp_source = "stamped"
    elif x_detection_source and x_detection_source.strip():
        req.timestamp_source = "observed"
    else:
        req.timestamp_source = "asserted"

    # created_by="user" read like a real principal, so nobody went looking for the
    # missing attribution and every incident in the table shared one author. The header
    # that replaced it is not an identity in production: core/rbac.py::_extract_role
    # honours x-user-email only under the dev-auth bypass, and otherwise takes the role
    # from the verified JWT and ignores the header - so the token claim is read first
    # here, with the header kept as the dev-path value. See acknowledge_alert below.
    return get_service().create_incident(req, created_by=audit_actor(request, x_user_email))


@router.get("/incidents/{incident_id}", response_model=IncidentResponse)
def get_incident(incident_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get incident detail with full timeline.

    Returns the complete incident record including all timeline events
    and computed MTTR/MTTD if resolved.
    """
    result = get_service().get_incident(incident_id)
    if not result:
        raise HTTPException(status_code=404, detail=f"Incident {incident_id} not found")
    return result


@router.patch("/incidents/{incident_id}", response_model=Incident)
def update_incident(
    incident_id: str,
    update: IncidentUpdate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Update an incident.

    Requires OPERATOR role. Status changes are automatically logged
    to the timeline. Resolution updates calculate TTR. Attribution resolves the verified
    bearer token's `email` claim, then the `x-user-email` header, then `"unknown"` -
    see `core.rbac.audit_actor` and the POST /incidents comment on why the header is
    not an identity in production.

    `resolved_at` may be supplied to record when the incident ACTUALLY ended instead of
    when this call happened to arrive; omit it to have the service stamp it. It is
    rejected with 422 if it is in the future (model-level) or if it precedes the
    incident's own onset (checked here, against the stored record). See the
    POST /incidents docstring for how much trust the resulting `ttr_minutes` carries -
    `Incident.timestamp_source` is what says so.

    `scope_use_case_id` may be set or corrected here, which is the only way an incident
    filed before the field existed gains an attribution. It cannot be CLEARED through this
    route: the service applies `exclude_none=True`, so a null is "not supplied" rather than
    "remove it". Clearing needs an explicit sentinel and is out of scope for this phase.
    """
    # The lower bound on resolved_at cannot live in the pydantic model: a field validator
    # sees only the payload, and the bound it must respect (detected_at, or created_at
    # when no onset was recorded) is on the STORED incident. Left unchecked, resolved_at
    # < onset yields a NEGATIVE ttr_minutes, and a negative duration averaged into MTTR
    # does not look like bad input - it silently pulls the presented mean below anything
    # any incident actually took.
    if update.resolved_at is not None:
        existing = get_service().get_incident(incident_id)
        if not existing:
            raise HTTPException(status_code=404, detail=f"Incident {incident_id} not found")
        incident = existing.incident
        # Mirrors the TTR baseline the service uses: the observed onset when there is
        # one, otherwise the creation time. Named in the error so the caller knows which
        # of the two it was compared against.
        onset_field = "detected_at" if incident.detected_at else "created_at"
        onset = incident.detected_at or incident.created_at
        if update.resolved_at < onset:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"resolved_at {update.resolved_at.isoformat()} precedes the incident's "
                    f"{onset_field} {onset.isoformat()}. An incident cannot be resolved "
                    "before it started; that ordering would produce a negative "
                    "time-to-resolve and drag the reported MTTR below any real value."
                ),
            )

    result = get_service().update_incident(
        incident_id, update, updated_by=audit_actor(request, x_user_email)
    )
    if not result:
        raise HTTPException(status_code=404, detail=f"Incident {incident_id} not found")
    return result


@router.post("/incidents/{incident_id}/timeline", response_model=TimelineEvent, status_code=201)
def add_timeline_event(
    incident_id: str, event: TimelineEventCreate, _=Depends(require_role(Role.OPERATOR))
):
    """Add a timeline event to an incident.

    Requires OPERATOR role. Use for notes, actions, or escalations
    during incident response.
    """
    result = get_service().add_timeline_event(incident_id, event)
    if not result:
        raise HTTPException(status_code=404, detail=f"Incident {incident_id} not found")
    return result


# =============================================================================
# Alerts Endpoints
# =============================================================================


@router.get("/alerts/active", response_model=ActiveAlertsResponse)
def get_active_alerts(_=Depends(require_role(Role.VIEWER))):
    """Get active CloudWatch alarms.

    Returns alarms in ALARM state from CloudWatch. Silenced alerts
    are marked with their silence expiration.
    """
    return get_service().get_active_alerts()


@router.get("/alerts/rules", response_model=AlertRulesResponse)
def get_alert_rules(_=Depends(require_role(Role.VIEWER))):
    """Get custom alert rules.

    Returns alert rules stored in DynamoDB. These are custom rules
    beyond the default CloudWatch alarms.
    """
    return get_service().get_alert_rules()


@router.post("/alerts/rules", response_model=AlertRule, status_code=201)
def create_alert_rule(req: AlertRuleCreate, _=Depends(require_role(Role.ADMIN))):
    """Create a custom alert rule.

    Requires ADMIN role. Creates a rule definition that can be used
    to create CloudWatch alarms or custom alerting logic.
    """
    return get_service().create_alert_rule(req)


# response_model is AlertAckResult, not Alert. AlertAckResult subclasses Alert, and
# FastAPI serializes a response through the DECLARED model: with Alert declared, the
# live/source/note triple the service computes was filtered out silently - no error, no
# warning - so an acknowledgement held in a dict that dies on the next restart arrived
# at the browser byte-identical to one durably written to DynamoDB, and a failed write
# rendered as a success.
@router.patch("/alerts/{alert_id}/acknowledge", response_model=AlertAckResult)
def acknowledge_alert(
    alert_id: str,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Acknowledge an alert.

    Requires OPERATOR role. Attribution resolves the VERIFIED bearer token's `email`
    claim first, then the `x-user-email` header, then `"unknown"` - see
    `core.rbac.audit_actor`.

    `live`/`source`/`note` describe where the ACKNOWLEDGEMENT was stored, not the alarm:
    `source="dynamodb"` means the ack row is durable, `source="memory"` means the write
    failed and it will be lost on restart. CloudWatch is never modified either way.
    """
    result = get_service().acknowledge_alert(
        # Not the literal "user". An audit row reading acknowledged_by="user" looks like a
        # real identity, so it is worse than an obvious "unknown": nobody goes looking for
        # the missing attribution. Nor is it x-user-email alone - core/rbac.py reads that
        # header only under the dev-auth bypass, so in production an ack could be signed
        # in any name by anyone who reached this route. audit_actor() prefers the verified
        # token and falls back to the header, which keeps the dev path byte-identical.
        alert_id,
        acknowledged_by=audit_actor(request, x_user_email),
    )
    if not result:
        raise HTTPException(status_code=404, detail=f"Alert {alert_id} not found")
    return result


@router.get("/alerts/silences", response_model=AlertSilencesResponse)
def list_silences(
    include_expired: bool = Query(
        default=False, description="Include silences whose window has already ended"
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """List stored alert silences (active only by default).

    `active_count` always counts the unexpired silences regardless of `include_expired`,
    so a caller showing history still knows how many are in force. `live=False` with
    `source="memory"` means the table read failed and only silences created in this
    process are listed - the list may be incomplete, not empty.
    """
    return get_service().list_silences(include_expired=include_expired)


# DELETE, matching govern_conformance / govern_enforcement / govern_a2a_trust, which all
# use delete-and-return-the-object. It ends the silence; it does not remove the row. The
# stored sort key embeds the ORIGINAL end time, so the service rewrites ends_at in place
# rather than delete-then-put, which would leave a window where the silence is in neither
# state. The returned record with ends_at in the past is what reports the outcome.
@router.delete("/alerts/silences/{silence_id}", response_model=AlertSilenceResult)
def expire_silence(silence_id: str, _=Depends(require_role(Role.OPERATOR))):
    """End an alert silence now.

    Requires OPERATOR role. Idempotent: expiring an already-expired silence returns that
    record rather than 404, since its end time is already in the past. 404 is reserved
    for a `silence_id` that is not stored at all.

    `live=False` means the expiry was applied in memory only, so the silence comes back
    on restart if its original row is still in DynamoDB.
    """
    result = get_service().expire_silence(silence_id)
    if not result:
        raise HTTPException(status_code=404, detail=f"Alert silence {silence_id} not found")
    return result


# Also widened from AlertSilence to AlertSilenceResult - same silent-filtering mechanism
# as the acknowledge route above.
@router.post("/alerts/silences", response_model=AlertSilenceResult, status_code=201)
def create_silence(
    req: AlertSilenceCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Create an alert silence.

    Requires OPERATOR role. Silences matching alarms for the specified
    duration (max 7 days). Uses glob patterns for alarm name matching.

    Records the caller exactly like `create_incident` and the acknowledge routes above:
    verified bearer token `email` claim -> `x-user-email` header -> `req.created_by` ->
    `"unknown"` (see `core.rbac.audit_actor`). The token claim wins because it is the
    only one of the three the caller cannot choose; the header is next because it is the
    identity `_extract_role` acts on in dev, though NOT in production, where the role
    comes from the verified JWT and the header is ignored. `req.created_by` stays last, a
    fallback for header-less server-to-server callers, so a caller that sends either of
    the first two can never attribute a paging suppression to somebody else.

    `source="memory"` in the response means the silence was NOT persisted: it applies to
    this process only and is lost on restart. The CloudWatch alarms keep evaluating and
    their own actions (SNS, paging) are untouched in every case - this suppresses the
    alarm inside AVA, it does not disable it at AWS.
    """
    # This route used to read created_by straight off the body while its siblings read the
    # header, so the same screen in the same session attributed two writes two different
    # ways - and a body value silently overrode the identity RBAC had just authorized.
    return get_service().create_silence(
        req, created_by=audit_actor(request, x_user_email or req.created_by)
    )


# =============================================================================
# SLA Endpoints
# =============================================================================


@router.get("/sla", response_model=SLAListScopedResponse)
def list_slas(
    scope_use_case_id: Optional[str] = Query(
        default=None, description=_SCOPE_FILTER_QUERY_DESCRIPTION
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """List SLAs with compliance status.

    Returns all SLA targets with current compliance computed from
    CloudWatch metrics. Includes error budget remaining.

    `overall_compliance_pct` is NULLABLE and is null when no SLA was evaluated (no targets
    defined, or none measurable) - there is no denominator. Render "no denominator", never
    0%. `slas` being empty is the same test.

    `total` counts the SLAs that could be EVALUATED (the rows in `slas`); `targets_defined`
    counts the SLA targets that EXIST. They differ, and the difference matters: with
    `targets_defined > 0` and `total == 0`, SLAs are defined and none of them can be
    measured - an instrumentation gap - whereas `targets_defined == 0` means nobody has
    defined an SLA yet, which is not a finding.

    `scope_use_case_id` narrows the TARGET population before any compliance is computed, so
    `total`, `targets_defined` and `overall_compliance_pct` all describe that initiative
    alone. Note the pairing that follows: `targets_defined == 0` with
    `scope_filter.scanned > 0` means targets exist and NONE of them is attributed to this
    use case - which is not the same finding as "nobody has defined an SLA", and the note
    says which one it is.
    """
    scope = _scope_filter_or_422(scope_use_case_id)
    return get_service().list_slas(scope_use_case_id=scope)


@router.get("/sla/breaches", response_model=SLABreachesResponse)
def get_sla_breaches(
    days: int = Query(default=30, ge=1, le=365, description="Trailing days to include"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get active and recent SLA breaches.

    Returns breach records with root cause and remediation notes
    if available.
    """
    return get_service().get_sla_breaches(days=days)


@router.get("/sla/compliance", response_model=SLAComplianceReportResponse)
def get_sla_compliance_report(
    days: int = Query(default=30, ge=1, le=365, description="Report period in days"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get SLA compliance report.

    Summary report of all SLAs with overall compliance percentage,
    total breaches, and average error budget remaining.

    `overall_compliance_pct` and `avg_error_budget_remaining_pct` are both NULLABLE and are
    both null when no SLA was evaluated. The former is forwarded verbatim from `/sla`, so
    the two endpoints cannot disagree.
    """
    return get_service().get_sla_compliance_report(days=days)


@router.get("/sla/error-budgets", response_model=SLAErrorBudgetsResponse)
def get_sla_error_budgets(_=Depends(require_role(Role.VIEWER))):
    """Get error-budget position per SLA.

    Surfaces the error budget already computed by the SLA compliance
    calculation. Budget minutes are only returned for availability SLAs;
    burn-rate trend and burn-down history need a historical store that does
    not exist yet and are returned unset rather than invented.
    """
    return get_service().get_sla_error_budgets()


@router.post("/sla", response_model=SLATarget, status_code=201)
def create_sla(req: SLATargetCreate, _=Depends(require_role(Role.ADMIN))):
    """Create an SLA target definition.

    Requires ADMIN role (SLA targets are governance definitions, like alert
    rules). Persisted to the operations DynamoDB table under the SLA partition.

    `scope_use_case_id` optionally names the registered use case (a `uc-` id) that owns this
    target, promoted to a top-level item attribute so it is queryable. It is distinct from
    `services` / `agents`, which say what the target MEASURES: a target can watch a shared
    runtime while belonging to a single initiative. A malformed id is a 422; omitting it
    means unattributed and stores no attribute at all.

    A target naming a CLASSIC BEDROCK AGENT is also a 422. Those cannot carry a per-agent
    SLA at all -- AWS dimensions their runtime metrics by Operation and Operation+ModelId
    with no agent identifier -- so it is refused at authoring time instead of being stored
    and reported unevaluated forever. A name matching NO agent is deliberately allowed:
    authoring an SLA before deploying the agent it governs is legitimate, and that case
    surfaces later as an unevaluated target naming its own cause.
    """
    try:
        return get_service().create_sla(req)
    except ValueError as exc:
        # The service raises ValueError for a target that could never be evaluated. It is
        # framework-agnostic on purpose, so the HTTP mapping lives here.
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.patch("/sla/breaches/{breach_id}/acknowledge", response_model=SLABreach)
def acknowledge_sla_breach(
    breach_id: str,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Acknowledge an SLA breach.

    Requires OPERATOR role. Records the verified bearer token's `email` claim, else
    `x-user-email`, else `"unknown"` - same attribution as the alert acknowledgement
    above, via `core.rbac.audit_actor`.
    """
    result = get_service().acknowledge_sla_breach(
        breach_id, acknowledged_by=audit_actor(request, x_user_email)
    )
    if not result:
        raise HTTPException(status_code=404, detail=f"SLA breach {breach_id} not found")
    return result


@router.patch("/sla/breaches/{breach_id}/resolve", response_model=SLABreach)
def resolve_sla_breach(
    breach_id: str, req: SLABreachResolve, _=Depends(require_role(Role.OPERATOR))
):
    """Resolve an SLA breach.

    Requires OPERATOR role. Sets the breach end time and stores the
    resolution notes as remediation.
    """
    result = get_service().resolve_sla_breach(breach_id, resolution_notes=req.resolution_notes)
    if not result:
        raise HTTPException(status_code=404, detail=f"SLA breach {breach_id} not found")
    return result


@router.get("/sla/{sla_id}", response_model=SLADetailResponse)
def get_sla_detail(sla_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get SLA detail.

    Full SLA definition with current compliance status, recent
    breaches, and historical compliance trend.
    """
    result = get_service().get_sla_detail(sla_id)
    if not result:
        raise HTTPException(status_code=404, detail=f"SLA {sla_id} not found")
    return result


# =============================================================================
# On-Call Endpoints
# =============================================================================


@router.get("/oncall/current", response_model=CurrentOnCallResponse)
def get_current_oncall(_=Depends(require_role(Role.VIEWER))):
    """Get current on-call personnel.

    Returns primary and secondary on-call with shift end time.
    Integrates with PagerDuty if PAGERDUTY_API_KEY is configured,
    otherwise falls back to DynamoDB schedule.
    """
    return get_service().get_current_oncall()


@router.get("/oncall/schedule", response_model=OnCallScheduleResponse)
def get_oncall_schedule(
    weeks: int = Query(default=1, ge=1, le=4, description="Weeks to include"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get weekly on-call schedule.

    Returns shifts for the specified number of weeks with
    override information.
    """
    return get_service().get_oncall_schedule(weeks=weeks)


@router.get("/oncall/policies", response_model=EscalationPoliciesResponse)
def get_escalation_policies(_=Depends(require_role(Role.VIEWER))):
    """Get escalation policies.

    Returns configured escalation policies with level definitions
    and timeout settings.
    """
    return get_service().get_escalation_policies()


# =============================================================================
# Changes Endpoints
# =============================================================================


@router.get("/changes", response_model=ChangesListScopedResponse)
def list_changes(
    days: int = Query(default=30, ge=1, le=365, description="Trailing days to include"),
    limit: int = Query(default=50, ge=1, le=200, description="Items per page"),
    page: int = Query(default=1, ge=1, description="Page number"),
    scope_use_case_id: Optional[str] = Query(
        default=None, description=_SCOPE_FILTER_QUERY_DESCRIPTION
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get change log.

    Returns change records for deployments, config changes, and
    infrastructure modifications.

    `scope_use_case_id` narrows the timeline to one registered use case. THIS TIMELINE IS A
    UNION and the two halves differ in what they can be attributed to: platform rows carry
    `scope_use_case_id` when the POST supplied one, while MODEL changes are projected from
    the model change log, which has no use case field at all - so every projected row is
    permanently unattributed, is counted in `scope_filter.unattributed`, and is named
    separately in the note so it does not read as a backfill gap.
    """
    scope = _scope_filter_or_422(scope_use_case_id)
    return get_service().list_changes(
        days=days, limit=limit, page=page, scope_use_case_id=scope
    )


@router.post("/changes", response_model=ChangeRecord, status_code=201)
def create_change(req: ChangeRecordCreate, _=Depends(require_role(Role.OPERATOR))):
    """Create a change record.

    Requires OPERATOR role. Records a planned or completed change
    for audit trail and change correlation.

    `scope_use_case_id` optionally names the registered use case (a `uc-` id) this change
    belongs to. It is captured at request time rather than inferred later from
    `deployment_id`, because the attribution is a fact about the request and the deployment
    it points at may since have been deleted. A malformed id is a 422; omitting it means
    unattributed. It is NOT settable on the status transition (PATCH /changes/{id}), which is
    deliberately status-only because the change log is an audit trail.
    """
    return get_service().create_change(req)


@router.patch("/changes/{change_id}", response_model=ChangeRecord)
def update_change_status(
    change_id: str,
    req: ChangeStatusUpdate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Transition a change record to a new status.

    Requires OPERATOR role. This is the only way a change ever leaves `pending`, and
    until it existed the change lifecycle was write-once: `ChangeRecordCreate` carries no
    `status`, `create_change` builds `ChangeRecord(**req.model_dump())`, and no route
    could move the result. Since `OperationsMetricsSummary.cfr_pct` counts exactly one
    status as a failure - `rolled_back` - the change-failure rate was STRUCTURALLY
    UNREACHABLE above 0%: no API caller could produce a failed change, so a non-null
    cfr_pct was pinned at 0.0 by construction while looking like a measurement of a
    well-run fleet. This route is what makes that number derived from real outcomes.

    Legal transitions (the single source of truth is
    `models.govern_operations.CHANGE_STATUS_TRANSITIONS`):

        pending  -> approved | rejected
        approved -> deployed | rejected
        deployed -> rolled_back

    `rejected` and `rolled_back` are terminal: a rolled-back change is re-attempted by
    raising a NEW change record, so the failure stays in the change-failure denominator
    instead of being edited away.

    Responses:
      200  the updated ChangeRecord.
      404  no change with that id.
      409  the transition is not legal. The detail names BOTH the current status and the
           attempted one, plus the statuses that ARE reachable from here, because
           "conflict" alone leaves the caller unable to tell which end was wrong.
      422  `reason` missing or blank for `rejected` / `rolled_back` (model-enforced): both
           are adverse outcomes that land in the audit trail, and an unexplained
           rolled_back row is a change-failure statistic nobody can defend in a review.

    The transition is appended to the change's `notes` as an audit line naming the actor,
    the old and new status, and the reason. The actor resolves verified bearer token
    `email` claim -> `x-user-email` header -> `req.actor` -> `"unknown"`, via
    `core.rbac.audit_actor`. The header is NOT the identity RBAC authorized in
    production - core/rbac.py::_extract_role reads it only under the dev-auth bypass -
    which is why the verified claim is checked first; `req.actor` remains last, for
    header-less server-to-server callers.
    """
    # Token claim then header, both WINNING over req.actor, matching create_silence
    # above: a body field is only data the caller typed, so a caller that presents either
    # of the first two can never attribute a rollback to a colleague.
    actor = audit_actor(request, x_user_email or req.actor)

    # Service contract (services/govern_operations_service.py):
    #   update_change_status(change_id, req: ChangeStatusUpdate, actor: str)
    #       -> Optional[ChangeRecord]      None when no such change exists
    #       raises ChangeTransitionError   when req.status is not reachable from the
    #                                      change's current status
    # Legality is enforced in the writer rather than here because only the writer has the
    # stored record, and checking it there makes the check atomic with the write instead
    # of leaving a read-validate-write gap.
    try:
        result = get_service().update_change_status(change_id, req, actor=actor)
    except ChangeTransitionError as exc:
        # str(exc) already names current status, attempted status, and the legal next
        # statuses - see models.govern_operations.ChangeTransitionError.
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    if not result:
        raise HTTPException(status_code=404, detail=f"Change {change_id} not found")
    return result


@router.get("/changes/pending", response_model=PendingChangesResponse)
def get_pending_changes(_=Depends(require_role(Role.VIEWER))):
    """Get pending change approvals.

    Returns changes awaiting approval, sorted by request time.
    """
    return get_service().get_pending_changes()


# =============================================================================
# Metrics Endpoints
# =============================================================================


@router.get("/metrics/summary", response_model=MetricsSummaryResponse)
def get_metrics_summary(_=Depends(require_role(Role.VIEWER))):
    """Get key operations metrics.

    Returns MTTR, MTTD, CFR (Change Failure Rate), availability,
    and counts for the trailing 30 days.

    `mttr_minutes`, `mttd_minutes`, `cfr_pct`, `fleet_health_pct` and
    `sla_compliance_pct` are ALL NULLABLE, and null means "not measured", never "zero".
    Clients must test for null rather than truthiness - a measured 0 is falsy, and in
    TypeScript `null <= 30` is true, so a null MTTR silently satisfies a "good" threshold.

    `mttd_minutes` is non-null only for incidents filed with an external onset
    (`detected_at` on POST /incidents); `cfr_pct` is non-null only once changes exist in
    the window, and its numerator now moves because PATCH /changes/{id} can reach
    `rolled_back`. Read `Incident.timestamp_source` before presenting MTTR or MTTD as
    measured: a duration derived from service-stamped timestamps is the gap between two
    API calls.
    """
    return get_service().get_metrics_summary()


@router.get("/metrics/trends", response_model=MetricsTrendsResponse)
def get_metrics_trends(
    days: int = Query(default=30, ge=7, le=90, description="Trailing days for trend"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get historical metric trends.

    Returns trend data for incident count and MTTR over the
    specified period.
    """
    return get_service().get_metrics_trends(days=days)


# =============================================================================
# Capacity Endpoints
# =============================================================================


@router.get("/capacity/quotas", response_model=CapacityQuotasResponse)
def get_capacity_quotas(
    service_code: str = Query(
        default="bedrock", description="AWS service code: bedrock | sagemaker | lambda | etc."
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get service quotas with current usage.

    Returns quota limits and current usage from Service Quotas API
    and CloudWatch metrics.
    """
    return get_service().get_capacity_quotas(service_code=service_code)


@router.get("/capacity/alerts", response_model=CapacityAlertsResponse)
def get_capacity_alerts(
    threshold_pct: float = Query(
        default=75.0, ge=50.0, le=100.0, description="Alert threshold percentage"
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get quota alerts.

    Returns alerts for quotas exceeding the specified usage
    threshold percentage.
    """
    return get_service().get_capacity_alerts(threshold_pct=threshold_pct)


# =============================================================================
# SSM Fleet Manager Endpoints (READ-ONLY)
#
# These endpoints are strictly read-only. They call only describe_instance_
# information, list_documents, and list_commands. No execution APIs
# (SendCommand / StartAutomationExecution / any mutation) are exposed.
# =============================================================================


@router.get("/ssm/managed-instances", response_model=SsmManagedInstancesResponse)
def get_ssm_managed_instances(_=Depends(require_role(Role.VIEWER))):
    """List Systems Manager managed instances (READ-ONLY).

    Returns the SSM managed-instance fleet from describe_instance_information
    in the govern region, including ping status, platform, agent version, and
    last check-in time. No execution APIs are exposed by this endpoint.
    """
    return get_service().get_ssm_managed_instances()


@router.get("/ssm/runbooks", response_model=SsmRunbooksResponse)
def get_ssm_runbooks(_=Depends(require_role(Role.VIEWER))):
    """List Systems Manager documents / runbooks (READ-ONLY).

    Returns Command and Automation documents (Self + Amazon owned) from
    list_documents, with command/automation counts. This is a catalog view
    only; running a document is not exposed.
    """
    return get_service().get_ssm_runbooks()


@router.get("/ssm/command-history", response_model=SsmCommandHistoryResponse)
def get_ssm_command_history(
    days: int = Query(default=7, ge=1, le=90, description="Trailing days of command history"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get Systems Manager Run Command execution history (READ-ONLY).

    Returns past command invocations from list_commands over the trailing
    window. History only; issuing new commands is not exposed.
    """
    return get_service().get_ssm_command_history(days=days)

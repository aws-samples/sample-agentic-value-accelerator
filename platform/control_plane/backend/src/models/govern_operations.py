"""Govern Operations - Pydantic models for the Operations Hub API.

Covers: Fleet Health, Incidents, Alerts, SLAs, On-Call, Changes, Metrics, Capacity.
Data flows from CloudWatch, Service Quotas, DynamoDB, and optionally PagerDuty.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Annotated, Dict, FrozenSet, List, Literal, Optional

from pydantic import BaseModel, BeforeValidator, Field, field_validator, model_validator

from core.use_case_scope import UC_ID_RE


# ============================================================================
# Timestamp helpers
# ============================================================================
#
# Every stored timestamp in this module is NAIVE UTC, because the whole service
# stamps with datetime.utcnow(). A client is free to send an offset-aware value
# ("...T12:00:00Z" is what CloudWatch hands out), and pydantic will happily parse
# it into an aware datetime - at which point comparing it against utcnow() raises
# TypeError: can't compare offset-naive and offset-aware datetimes. That is a 500
# on a well-formed request, so aware input is converted here rather than rejected.

# How far back an externally observed onset may sit. A detected_at older than this
# is almost always a unit mistake (seconds-vs-milliseconds epoch, or a copied
# placeholder year) rather than a real 3-month-old alarm being filed now, and a
# bogus onset does not stay contained: it becomes a ttd_minutes, which becomes
# OperationsMetricsSummary.mttd_minutes, which is rendered as a measured figure.
_DETECTED_AT_MAX_AGE_DAYS = 90


def _as_naive_utc(value: datetime) -> datetime:
    """Return `value` as a naive UTC datetime, converting if it carries an offset."""
    if value.tzinfo is not None:
        return value.astimezone(timezone.utc).replace(tzinfo=None)
    return value


# ============================================================================
# Scope attribution
# ============================================================================
#
# Incidents, changes and SLA targets each get a foreign key onto the single scope anchor:
# the uc- id of a registered use case (models/prioritization.py UseCase). Before this, the
# only per-record grouping the three had was `tags` - a free-text List[str], which cannot
# serve as a join key because nothing constrains its contents, so two operators spelling
# the same initiative differently produce two initiatives. `tags` keeps its existing
# meaning: uc- ids are never encoded into it and never parsed back out of it.
#
# The attribute is SPARSE by contract. A record that was not attributed omits it rather
# than storing None or "" - see govern_operations_service._scope_attrs for why the
# difference matters at write time.


def _coerce_scope_use_case_id(value: object) -> Optional[str]:
    """Normalise and validate a registered-use-case reference at the boundary.

    Deliberately identical to models/business_case.py's coercion so one malformed id
    behaves the same on every surface that accepts one. Three outcomes, kept distinct:
      - None / blank        -> None. The record is simply not attributed to an initiative,
                              which is a fact, not an error.
      - a well-formed uc-id -> stripped and lowercased, so the `pk = USECASE#<id>` lookup
                              on the prioritization table stays exact.
      - anything else       -> ValueError, surfacing as a 422. A typo has to be refused
                              here: collapsing it to None would read downstream as "no
                              initiative" and hide the broken reference permanently, and
                              the caller would have no way to tell it had been dropped.
    """
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("scope_use_case_id must be a registered use case id string")
    candidate = value.strip().lower()
    if not candidate:
        return None
    if not UC_ID_RE.match(candidate):
        raise ValueError(
            "scope_use_case_id must be a registered use case id matching "
            f"{UC_ID_RE.pattern}; got {value!r}"
        )
    return candidate


ScopeUseCaseId = Annotated[Optional[str], BeforeValidator(_coerce_scope_use_case_id)]

_SCOPE_FIELD_DESCRIPTION = (
    "Registered use case (uc-) this record belongs to. Omitted entirely - never null and "
    "never an empty string - when the record has not been attributed to an initiative; a "
    "sentinel in a join key is a fabricated join. Not related to `tags`, which stays free "
    "text."
)


# ============================================================================
# Enums
# ============================================================================


class AgentHealthStatus(str, Enum):
    HEALTHY = "healthy"
    DEGRADED = "degraded"
    DOWN = "down"
    UNKNOWN = "unknown"


class IncidentStatus(str, Enum):
    OPEN = "open"
    INVESTIGATING = "investigating"
    IDENTIFIED = "identified"
    MONITORING = "monitoring"
    RESOLVED = "resolved"


class IncidentSeverity(str, Enum):
    SEV1 = "sev1"  # Critical - immediate response
    SEV2 = "sev2"  # High - urgent
    SEV3 = "sev3"  # Medium - normal priority
    SEV4 = "sev4"  # Low - minor issue


class AlertSeverity(str, Enum):
    CRITICAL = "critical"
    HIGH = "high"
    MEDIUM = "medium"
    LOW = "low"
    INFO = "info"


class AlertState(str, Enum):
    ALARM = "alarm"
    OK = "ok"
    INSUFFICIENT_DATA = "insufficient_data"


class SLAStatus(str, Enum):
    COMPLIANT = "compliant"
    AT_RISK = "at_risk"
    BREACHED = "breached"


class ChangeStatus(str, Enum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    DEPLOYED = "deployed"
    ROLLED_BACK = "rolled_back"


# The only legal change-status transitions, and the single source of truth for them:
# the PATCH /changes/{id} route and the service writer both read this table, so the
# API cannot accept a transition the store would refuse (or vice versa). Modelled on
# models/deployment.py VALID_TRANSITIONS, which does the same job for deployments.
#
# Why this exists at all: ChangeRecordCreate has no `status` field and create_change
# builds `ChangeRecord(**req.model_dump())`, so every change was born PENDING and there
# was no route anywhere that could move it. ROLLED_BACK - the ONLY status
# OperationsMetricsSummary.cfr_pct counts as a failure - was therefore unreachable
# through the API, which made a 0% change-failure rate structurally guaranteed rather
# than measured. A metric that can only ever print its most flattering value is worse
# than an absent one, because it looks like evidence.
#
# REJECTED and ROLLED_BACK are terminal; a rolled-back change is re-deployed by raising
# a NEW change record, not by resurrecting the failed one, so that the failure stays in
# the denominator of the change-failure rate forever.
CHANGE_STATUS_TRANSITIONS: Dict[ChangeStatus, FrozenSet[ChangeStatus]] = {
    ChangeStatus.PENDING: frozenset({ChangeStatus.APPROVED, ChangeStatus.REJECTED}),
    ChangeStatus.APPROVED: frozenset({ChangeStatus.DEPLOYED, ChangeStatus.REJECTED}),
    ChangeStatus.DEPLOYED: frozenset({ChangeStatus.ROLLED_BACK}),
    ChangeStatus.REJECTED: frozenset(),
    ChangeStatus.ROLLED_BACK: frozenset(),
}

# Transitions that must carry a reason. Both are adverse outcomes that end up in an
# audit trail and (for ROLLED_BACK) in the change-failure rate, so "why" is not
# optional - an unexplained rolled_back row is a number nobody can defend in a review.
CHANGE_STATUSES_REQUIRING_REASON: FrozenSet[ChangeStatus] = frozenset(
    {ChangeStatus.REJECTED, ChangeStatus.ROLLED_BACK}
)


def is_change_transition_legal(current: ChangeStatus, attempted: ChangeStatus) -> bool:
    """True when `current -> attempted` is one of the permitted change transitions.

    A no-op transition (`current == attempted`) is NOT legal: it would append an audit
    line claiming a state change that did not happen.
    """
    return attempted in CHANGE_STATUS_TRANSITIONS.get(current, frozenset())


class ChangeTransitionError(ValueError):
    """An illegal change-status transition was requested.

    Subclasses ValueError so the service layer can raise it from a plain validation
    path, and carries both statuses as attributes AND in the message, because the API
    contract is that a rejected transition names the current status and the attempted
    one - "409 Conflict" on its own leaves the caller guessing which end was wrong.
    """

    def __init__(self, change_id: str, current: ChangeStatus, attempted: ChangeStatus) -> None:
        self.change_id = change_id
        self.current = current
        self.attempted = attempted
        legal = sorted(s.value for s in CHANGE_STATUS_TRANSITIONS.get(current, frozenset()))
        allowed = ", ".join(legal) if legal else "none (terminal status)"
        super().__init__(
            f"Change {change_id} is currently '{current.value}' and cannot transition to "
            f"'{attempted.value}'. Legal next status from '{current.value}': {allowed}."
        )


# ============================================================================
# Fleet Health Models
# ============================================================================


class AgentHealthMetrics(BaseModel):
    """Health metrics for a single agent."""

    latency_p50_ms: float = Field(0.0, description="50th percentile latency in ms")
    # Optional because CloudWatch can return a latency datapoint with no p99 in it. The
    # collector used to substitute `p50 * 2` there; None is the honest answer, and a
    # consumer must test `is not None` rather than truthiness (a measured 0 is falsy).
    latency_p99_ms: Optional[float] = Field(
        None, description="99th percentile latency in ms; None when CloudWatch returned no p99"
    )
    error_rate_pct: float = Field(0.0, description="Error rate percentage (0-100)")
    invocations_24h: int = Field(0, description="Invocations in last 24 hours")
    success_rate_pct: float = Field(100.0, description="Success rate percentage (0-100)")


class AgentHealthRecord(BaseModel):
    """Health record for a single agent in the fleet."""

    agent_id: str
    agent_name: str
    platform: str = Field(description="bedrock-agent | agentcore | sagemaker")
    status: AgentHealthStatus = AgentHealthStatus.UNKNOWN
    health_score: int = Field(0, ge=0, le=100, description="Composite health score")
    metrics: AgentHealthMetrics = Field(default_factory=AgentHealthMetrics)
    last_invocation: Optional[datetime] = None
    last_health_check: Optional[datetime] = None
    open_incidents: int = 0
    # Optional, and None by default. As a non-Optional Literal defaulting to "dev" this
    # shape COULD NOT EXPRESS "unmeasured" - so the service had no honest option and
    # hardcoded "prod" on every agent instead. No AWS field or tag carries an agent's
    # environment; it is declared on the registered use case the agent's
    # `ava:use-case-id` tag binds it to. Render None as "not determined", never as "dev":
    # dev is the most reassuring thing you can say about an ungoverned production agent.
    environment: Optional[Literal["prod", "pilot", "dev"]] = None
    region: str = "us-east-1"


class FleetStatusSummary(BaseModel):
    """Summary of fleet health status."""

    total: int = 0
    healthy: int = 0
    degraded: int = 0
    down: int = 0
    unknown: int = 0
    # None when there is nothing to measure: no agents were discovered, or every agent
    # resolved to UNKNOWN health. The latter is the CURRENT state of the running account -
    # the CloudWatch health probe finds no datapoints, so every discovered agent lands in
    # `unknown` - and the old `float = 0.0` therefore published a 0% healthy figure, i.e. a
    # total outage, for a fleet whose health was never determined. Under a Live badge that
    # is not a caveat, it is a false alarm.
    #
    # The rule matches the one OperationsMetricsSummary.fleet_health_pct already applies to
    # this very quantity (govern_operations_service._compute_metrics_summary: `None if
    # fleet.total == 0 or fleet.unknown >= fleet.total`), so the snapshot field and the
    # derived metric can no longer disagree about whether health was measured.
    pct_healthy: Optional[float] = Field(
        None,
        description=(
            "Percentage of agents reporting healthy RIGHT NOW. None when fleet health is "
            "unmeasured (no agents discovered, or every agent's health is UNKNOWN), so "
            "there is no denominator. Render as 'not measured', never as 0, and never in "
            "a success or alarm colour."
        ),
    )
    # Same gate as pct_healthy: an UNKNOWN agent scores 0, so averaging an all-UNKNOWN
    # fleet produced a confident 0/100 "worst possible fleet" score for a fleet nobody
    # measured.
    avg_health_score: Optional[float] = Field(
        None,
        description=(
            "Average composite health score across the fleet. None when fleet health is "
            "unmeasured (no agents discovered, or every agent's health is UNKNOWN)."
        ),
    )


class FleetStatusResponse(BaseModel):
    """Response for fleet status endpoint."""

    summary: FleetStatusSummary
    last_updated: datetime = Field(default_factory=datetime.utcnow)
    live: bool = False
    source: str = "aggregation"
    note: Optional[str] = None


class FleetAgentsResponse(BaseModel):
    """Response for fleet agents list endpoint."""

    agents: List[AgentHealthRecord] = Field(default_factory=list)
    total: int = 0
    page: int = 1
    page_size: int = 50
    live: bool = False
    source: str = "aggregation"
    note: Optional[str] = None


class AgentDetailResponse(BaseModel):
    """Detailed response for a single agent."""

    agent: AgentHealthRecord
    recent_incidents: List[str] = Field(default_factory=list, description="Recent incident IDs")
    recent_alerts: List[str] = Field(default_factory=list, description="Recent alert IDs")
    live: bool = False
    source: str = "aggregation"
    note: Optional[str] = None


# ============================================================================
# Incidents Models
# ============================================================================


class TimelineEvent(BaseModel):
    """A single event in an incident timeline."""

    id: str = Field(default_factory=lambda: f"te-{uuid.uuid4().hex[:12]}")
    ts: datetime = Field(default_factory=datetime.utcnow)
    event_type: str = Field(description="status_change | note | action | escalation")
    actor: str
    description: str
    metadata: Optional[Dict] = None


class TimelineEventCreate(BaseModel):
    """Payload to create a timeline event."""

    event_type: str
    actor: str
    description: str
    metadata: Optional[Dict] = None


class IncidentBase(BaseModel):
    """Base incident fields."""

    title: str = Field(..., min_length=1, max_length=500)
    description: str = Field(default="", max_length=5000)
    severity: IncidentSeverity = IncidentSeverity.SEV3
    status: IncidentStatus = IncidentStatus.OPEN
    affected_agents: List[str] = Field(default_factory=list)
    affected_services: List[str] = Field(default_factory=list)
    owner: Optional[str] = None
    tags: List[str] = Field(default_factory=list)
    # On the BASE, so IncidentCreate can accept it and Incident carries it - one
    # declaration for the payload and the record, which is what stops a caller supplying a
    # scope the stored record then drops. See the Scope attribution block above.
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )


class IncidentCreate(IncidentBase):
    """Payload to create an incident."""

    # EXTERNAL ONSET: when the condition STARTED, not when this record was filed. The
    # intended producer is a CloudWatch alarm's StateUpdatedTimestamp, forwarded by
    # whatever files the incident. Supplying it is what makes time-to-detect measurable
    # at all: ttd_minutes = created_at - detected_at, and with no onset there is no
    # detection latency to compute, so Incident.ttd_minutes (and therefore
    # OperationsMetricsSummary.mttd_minutes) stays None. Leave it unset rather than
    # passing "now" - a stamped onset makes ttd ~0 by construction, i.e. it manufactures
    # a perfect detection time out of nothing.
    detected_at: Optional[datetime] = Field(
        None,
        description=(
            "When the condition started, from an external observer (e.g. a CloudWatch "
            "alarm's StateUpdatedTimestamp). Must not be in the future and must be "
            f"within the last {_DETECTED_AT_MAX_AGE_DAYS} days. Omit it entirely when "
            "no onset was observed - it is never a substitute for the creation time."
        ),
    )

    # Route-controlled, NOT caller-controlled. POST /incidents overwrites whatever
    # arrives here before handing the payload to the service (which carries it through
    # to Incident.timestamp_source via **req.model_dump()), so a caller cannot certify
    # its own timestamps as "observed" - that judgement belongs to the layer that can
    # see whether an external source was named. It lives on the create payload rather
    # than as a separate service argument purely so the value travels with the record it
    # describes. See Incident.timestamp_source for what the three values mean.
    timestamp_source: Literal["observed", "asserted", "stamped"] = Field(
        "stamped",
        description=(
            "Ignored on input: the create route sets this from whether an external "
            "detection source was named alongside detected_at."
        ),
    )

    @field_validator("detected_at")
    @classmethod
    def _validate_detected_at(cls, value: Optional[datetime]) -> Optional[datetime]:
        """Reject onsets that cannot be true: in the future, or absurdly old.

        Strict on the future end, with no clock-skew grace: a detected_at after the
        record's created_at yields a NEGATIVE time-to-detect, and a negative duration
        averaged into MTTD is not a slightly-off measurement, it is a number that
        silently drags the mean below what any incident actually took. A caller whose
        clock runs fast gets a loud 422 instead.
        """
        if value is None:
            return None
        value = _as_naive_utc(value)
        now = datetime.utcnow()
        if value > now:
            raise ValueError(
                f"detected_at {value.isoformat()} is in the future (now {now.isoformat()} "
                "UTC). An incident cannot have been detected before it existed; send the "
                "onset timestamp in UTC, or omit it."
            )
        oldest = now - timedelta(days=_DETECTED_AT_MAX_AGE_DAYS)
        if value < oldest:
            raise ValueError(
                f"detected_at {value.isoformat()} precedes now by more than "
                f"{_DETECTED_AT_MAX_AGE_DAYS} days (oldest accepted "
                f"{oldest.isoformat()} UTC). This is nearly always a unit or epoch "
                "mistake, and it would be averaged into MTTD as if measured."
            )
        return value


class IncidentUpdate(BaseModel):
    """Payload to update an incident (partial)."""

    title: Optional[str] = None
    description: Optional[str] = None
    severity: Optional[IncidentSeverity] = None
    status: Optional[IncidentStatus] = None
    affected_agents: Optional[List[str]] = None
    affected_services: Optional[List[str]] = None
    owner: Optional[str] = None
    tags: Optional[List[str]] = None
    resolution_summary: Optional[str] = None
    # Re-declared because this model does not inherit IncidentBase. It is also the ONLY way
    # an already-filed incident gains attribution: every incident in the table today
    # predates the field, so without it the 16 existing rows could never be joined to an
    # initiative and a scope filter would render them as belonging to none.
    #
    # ASYMMETRY, on purpose: update_incident applies `model_dump(exclude_none=True)`, so an
    # attribution can be set or corrected here but NOT cleared - None is indistinguishable
    # from "not supplied". Clearing needs an explicit sentinel and is out of scope for this
    # phase; it is not an accident of the dump.
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )
    # Lets a caller record when the incident ACTUALLY ended, instead of accepting the
    # moment the PATCH happened to arrive. Without it, ttr_minutes is the wall-clock gap
    # between two API calls - an incident resolved overnight and closed out the next
    # morning reports a ~10h resolution time, and an incident closed the instant it is
    # filed reports ~0. Both get averaged into MTTR and rendered as measured.
    #
    # The upper bound (not in the future) is enforced here. The lower bound - at or after
    # the incident's own onset - CANNOT be enforced here: a field validator sees only the
    # payload, never the stored record, so the comparison is made by the PATCH route,
    # which fetches the incident first. See update_incident in the routes module.
    resolved_at: Optional[datetime] = Field(
        None,
        description=(
            "When the incident actually ended. Must not be in the future, and must be at "
            "or after the incident's detected_at (or created_at when no onset was "
            "recorded). Omit it to have the service stamp the resolution time."
        ),
    )

    @field_validator("resolved_at")
    @classmethod
    def _validate_resolved_at(cls, value: Optional[datetime]) -> Optional[datetime]:
        """Reject a resolution time in the future.

        Same reasoning as IncidentCreate.detected_at: a future resolved_at inflates
        ttr_minutes, and ttr_minutes is averaged into a presented MTTR.
        """
        if value is None:
            return None
        value = _as_naive_utc(value)
        now = datetime.utcnow()
        if value > now:
            raise ValueError(
                f"resolved_at {value.isoformat()} is in the future (now {now.isoformat()} "
                "UTC). An incident cannot be resolved later than the present; send the "
                "timestamp in UTC, or omit it to use the current time."
            )
        return value


class Incident(IncidentBase):
    """Full incident record."""

    id: str = Field(default_factory=lambda: f"inc-{uuid.uuid4().hex[:12]}")
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)
    detected_at: Optional[datetime] = None
    resolved_at: Optional[datetime] = None
    created_by: Optional[str] = None
    timeline: List[TimelineEvent] = Field(default_factory=list)
    resolution_summary: Optional[str] = None

    # WHICH CLOCK PRODUCED detected_at. This field is the difference between an MTTR/MTTD
    # that is evidence and one that is an artefact of how the UI was driven:
    #
    #   "observed" - detected_at came from an external system, named by the caller (an
    #                alarm's StateUpdatedTimestamp). The only value that makes a derived
    #                duration a measurement of the incident.
    #   "asserted" - an operator typed the timestamp by hand. Plausible, unverifiable.
    #   "stamped"  - nothing was supplied, so the service used utcnow(). Any duration
    #                derived from this is the wall-clock gap between two API calls, and
    #                must NOT be presented as measured.
    #
    # It defaults to "stamped" because that is the conservative reading: an unmarked
    # record is assumed to be self-stamped rather than assumed trustworthy. POST
    # /incidents sets it; see that route's docstring for the trust model. Any surface
    # that renders MTTR or MTTD must be able to say which of the three it is standing on.
    timestamp_source: Literal["observed", "asserted", "stamped"] = Field(
        "stamped",
        description=(
            "Provenance of detected_at: 'observed' (external system), 'asserted' "
            "(operator-supplied), or 'stamped' (service used utcnow() because nothing "
            "was supplied). A duration derived from a 'stamped' timestamp is the gap "
            "between two API calls and must never be presented as measured."
        ),
    )

    # Computed metrics.
    #
    # ttd_minutes is `created_at - detected_at` and is populated ONLY when an external
    # onset was supplied on creation. It stays None when detected_at is absent: without
    # an onset there is no detection latency, and substituting created_at would make
    # every incident report a perfect ~0-minute detection. Consumers must therefore test
    # `is not None`, never truthiness - a genuinely instant detection is 0.0 and falsy.
    # See OperationsMetricsSummary.mttd_minutes, which averages only the populated ones.
    ttd_minutes: Optional[float] = Field(
        None,
        description=(
            "Time to detect in minutes (created_at - detected_at). None when no onset "
            "was supplied, i.e. detection latency was not measured for this incident."
        ),
    )
    ttr_minutes: Optional[float] = Field(
        None,
        description=(
            "Time to resolve in minutes (resolved_at - detected_at, or - created_at when "
            "no onset was recorded). None while unresolved. Read timestamp_source before "
            "presenting this as measured."
        ),
    )


class IncidentResponse(BaseModel):
    """Response wrapper for a single incident."""

    incident: Incident
    live: bool = False
    source: str = "dynamodb"
    note: Optional[str] = None


class IncidentsListResponse(BaseModel):
    """Response for incidents list endpoint."""

    incidents: List[Incident] = Field(default_factory=list)
    total: int = 0
    page: int = 1
    page_size: int = 50
    mttr_minutes: Optional[float] = Field(None, description="Mean Time To Resolve")
    mttd_minutes: Optional[float] = Field(
        None,
        description=(
            "Mean Time To Detect, averaged over incidents that carry a ttd_minutes "
            "value - i.e. those created with an external onset (see "
            "Incident.detected_at). None when no incident in the window recorded an "
            "onset, which means detection latency was not measured: render 'not "
            "measured', never 0."
        ),
    )
    live: bool = False
    source: str = "dynamodb"
    note: Optional[str] = None


# ============================================================================
# Alerts Models
# ============================================================================


class AlertRule(BaseModel):
    """Alert rule definition."""

    id: str = Field(default_factory=lambda: f"ar-{uuid.uuid4().hex[:12]}")
    name: str
    description: str = ""
    metric_namespace: str
    metric_name: str
    dimensions: Dict[str, str] = Field(default_factory=dict)
    threshold: float
    comparison: str = Field(description="GreaterThanThreshold | LessThanThreshold | etc.")
    period_seconds: int = 300
    evaluation_periods: int = 1
    severity: AlertSeverity = AlertSeverity.MEDIUM
    enabled: bool = True
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)


class AlertRuleCreate(BaseModel):
    """Payload to create an alert rule."""

    name: str
    description: str = ""
    metric_namespace: str
    metric_name: str
    dimensions: Dict[str, str] = Field(default_factory=dict)
    threshold: float
    comparison: str
    period_seconds: int = 300
    evaluation_periods: int = 1
    severity: AlertSeverity = AlertSeverity.MEDIUM
    enabled: bool = True


class Alert(BaseModel):
    """Active alert instance."""

    id: str
    alarm_name: str
    alarm_arn: Optional[str] = None
    state: AlertState
    severity: AlertSeverity = AlertSeverity.MEDIUM
    metric_namespace: str
    metric_name: str
    dimensions: Dict[str, str] = Field(default_factory=dict)
    state_reason: str = ""
    state_updated: Optional[datetime] = None
    acknowledged: bool = False
    acknowledged_by: Optional[str] = None
    acknowledged_at: Optional[datetime] = None
    silenced_until: Optional[datetime] = None


class AlertSilence(BaseModel):
    """Alert silence definition."""

    id: str = Field(default_factory=lambda: f"as-{uuid.uuid4().hex[:12]}")
    alarm_name_pattern: str = Field(description="Glob pattern to match alarm names")
    reason: str
    created_by: str
    starts_at: datetime = Field(default_factory=datetime.utcnow)
    ends_at: datetime
    created_at: datetime = Field(default_factory=datetime.utcnow)


class AlertSilenceCreate(BaseModel):
    """Payload to create an alert silence."""

    alarm_name_pattern: str
    reason: str
    # Optional, and NOT authoritative. The route records the caller from the `x-user-email`
    # header - the same header core/rbac.py:88 reads to decide the role - and that header
    # wins over this field. A body field is data the caller typed; the header is what the
    # auth layer acted on, so a caller who sends one can never attribute a silence to
    # somebody else. This is only a fallback for header-less server-to-server callers.
    created_by: Optional[str] = Field(
        None,
        description=(
            "Fallback actor for header-less server-to-server callers. The `x-user-email` "
            "request header is authoritative and overrides this; unset on both resolves "
            "to \"unknown\"."
        ),
    )
    duration_minutes: int = Field(60, ge=1, le=10080, description="Silence duration (max 7 days)")


class ActiveAlertsResponse(BaseModel):
    """Response for active alerts endpoint."""

    alerts: List[Alert] = Field(default_factory=list)
    total: int = 0
    critical_count: int = 0
    high_count: int = 0
    live: bool = False
    source: str = "cloudwatch"
    note: Optional[str] = None


class AlertRulesResponse(BaseModel):
    """Response for alert rules endpoint."""

    rules: List[AlertRule] = Field(default_factory=list)
    total: int = 0
    live: bool = False
    source: str = "dynamodb"
    note: Optional[str] = None


# ============================================================================
# SLA Models
# ============================================================================


# What each metric_type is actually evaluated from, and which unit makes it evaluatable -
# stated in the schema because the schema is what an operator authors a target against.
# These used to read "percent | ms | count", and `count` is the trap: a bare count names no
# time denominator, so a throughput target declared that way can never be evaluated, and the
# schema was the thing recommending it. Naming the real units here is what stops an
# unevaluatable target being authored in the first place.
_SLA_METRIC_TYPE_DESCRIPTION = (
    "latency | error_rate | throughput | availability. All four are measured from "
    "CloudWatch's AWS/Bedrock-AgentCore namespace over this target's own window, for the "
    "runtimes `agents` names. availability is (Invocations - SystemErrors) / Invocations "
    "and counts SERVER-side failures only, so a caller's malformed requests (UserErrors) "
    "do not read as a service outage. For both ratio types a window with zero invocations "
    "is reported as unevaluated rather than as a perfect score: the value is 0/0, and a "
    "service nobody called has not met its SLA."
)
_SLA_TARGET_UNIT_DESCRIPTION = (
    "The unit target_value is declared in; it has to match metric_type or the target cannot "
    "be evaluated. latency takes a time unit (ms | s). error_rate takes a percentage unit "
    "(percent | %), and is strict about it because a percentage (1.0 = 1%) and a ratio "
    "(0.01 = 1%) differ by 100x in the direction that turns a breach into a pass. throughput "
    "takes a time DENOMINATOR (per_second | per_minute | per_hour | per_day), because a rate "
    "needs one - a bare `count` is not a rate. availability takes a percentage unit "
    "(percent | %), strict for the same 100x reason as error_rate: 99.9 and 0.999 express "
    "the same floor and only one of them is in this unit."
)


class SLATarget(BaseModel):
    """SLA target definition."""

    id: str = Field(default_factory=lambda: f"sla-{uuid.uuid4().hex[:12]}")
    name: str
    description: str = ""
    metric_type: str = Field(description=_SLA_METRIC_TYPE_DESCRIPTION)
    target_value: float = Field(
        description=(
            "Target value. A CEILING for latency and error_rate (lower is better) and a "
            "FLOOR for throughput and availability (higher is better), in the unit "
            "target_unit names. An availability floor must be >0 and <=100."
        )
    )
    target_unit: str = Field(description=_SLA_TARGET_UNIT_DESCRIPTION)
    measurement_window: str = Field("monthly", description="hourly | daily | weekly | monthly")
    services: List[str] = Field(default_factory=list)
    agents: List[str] = Field(default_factory=list)
    # `services` and `agents` say what this target MEASURES; this says which business
    # initiative it belongs to. They are not substitutes - a target can watch a shared
    # runtime while being owned by one initiative, and an initiative can own several
    # targets over the same agent list.
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)


class SLATargetCreate(BaseModel):
    """Payload to create an SLA target."""

    name: str
    description: str = ""
    metric_type: str = Field(description=_SLA_METRIC_TYPE_DESCRIPTION)
    target_value: float = Field(
        description=(
            "Target value. A CEILING for latency and error_rate (lower is better) and a "
            "FLOOR for throughput and availability (higher is better), in the unit "
            "target_unit names. An availability floor must be >0 and <=100."
        )
    )
    target_unit: str = Field("percent", description=_SLA_TARGET_UNIT_DESCRIPTION)
    measurement_window: str = Field("monthly", description="hourly | daily | weekly | monthly")
    services: List[str] = Field(default_factory=list)
    agents: List[str] = Field(default_factory=list)
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )


class SLACompliance(BaseModel):
    """SLA compliance status."""

    sla_id: str
    sla_name: str
    target_value: float
    current_value: float
    status: SLAStatus
    error_budget_remaining_pct: float = Field(100.0, description="Remaining error budget")
    measurement_start: datetime
    measurement_end: datetime
    breaches_in_window: int = 0

    # ── What the two numbers above ARE ───────────────────────────────────────
    #
    # ADDED 2026-11-24 BECAUSE OMITTING THEM MADE THE UI RENDER MILLISECONDS AS A
    # PERCENTAGE. `current_value` and `target_value` are returned in the TARGET'S OWN
    # DECLARED UNIT (see _evaluate_latency_sla, which multiplies by `per_ms` so a target
    # declared in seconds gets seconds back), and nothing in this response said what that
    # unit was. The consumer therefore could not distinguish 99.9 percent from 99.9
    # milliseconds, and the SLA Center treated every row as a percentage: a 201,826.9ms p99
    # rendered as "201826.90%", and the header averaged three millisecond values across
    # metric types into "Overall Compliance 98147.13%" under a LIVE badge. Measured on the
    # deployed demo the day these fields were added.
    #
    # Guessing the unit from metric_type is the one thing a consumer must NOT do: labelling
    # a latency value 'ms' when the target was declared in 's' is a 1000x misstatement
    # applied to the number a breach decision is read from. So the unit is published.
    metric_type: str = Field(
        "",
        description=(
            "The evaluated target's metric_type (latency | error_rate | throughput | "
            "availability). Only `availability` makes current_value a percentage; rendering "
            "any other type with a % suffix is wrong by construction."
        ),
    )
    target_unit: str = Field(
        "",
        description=(
            "Unit BOTH target_value and current_value are expressed in, copied from the "
            "target definition. Empty only when the stored target carries no unit."
        ),
    )
    agents: List[str] = Field(
        default_factory=list,
        description=(
            "AgentCore runtime names the target DECLARES - not necessarily the subset that "
            "was measured. Published because the UI asserted 'No agent assigned' on every "
            "row while every row named agents; it had no field to read. "
            "KNOWN GAP, stated rather than implied: when a target names five runtimes and "
            "only two publish a series, the evaluator measures those two and this list "
            "still reports five, so it must be read as scope rather than as coverage. "
            "Closing it needs a measured-subset field on all four evaluator arms."
        ),
    )

    # ── Precision of the measurement, for ratio metrics ──────────────────────
    #
    # A RATIO IS ONLY AS FINE AS ITS DENOMINATOR, and without these a true number reads
    # far stronger than its sample supports. Measured on the demo fleet 2026-11-23: an
    # availability target over 38 invocations can only ever report 100% or 97.37%, because
    # one failure is 1/38 = 2.63%. A 99.9% target permits 0.1 percentage points, so
    # expressing it needs >=1000 invocations -- at 38 the error budget is all-or-nothing
    # and "100% available, 100% budget remaining" is true but uninformative.
    #
    # Published as FACTS rather than only prose so a consumer can decide how to render it
    # (a caveat chip, a disabled burn-down) instead of parsing a sentence.
    sample_size: Optional[int] = Field(
        None,
        description=(
            "Denominator the ratio was computed over (invocations in the window) for "
            "availability and error_rate. None for metrics that are not ratios."
        ),
    )
    finest_resolvable_pct: Optional[float] = Field(
        None,
        description=(
            "Smallest non-zero change this sample can express, 100/sample_size. A target "
            "tighter than this cannot be distinguished from a perfect score."
        ),
    )
    precision_note: Optional[str] = Field(
        None,
        description=(
            "Set ONLY when the target is tighter than finest_resolvable_pct, i.e. when the "
            "sample cannot express the promise being measured. Null when the sample is "
            "adequate, so its presence is itself the signal and it does not become noise."
        ),
    )


class SLABreach(BaseModel):
    """SLA breach record."""

    id: str = Field(default_factory=lambda: f"sb-{uuid.uuid4().hex[:12]}")
    sla_id: str
    sla_name: str
    breach_start: datetime
    breach_end: Optional[datetime] = None
    target_value: float
    actual_value: float
    impact_description: str = ""
    root_cause: Optional[str] = None
    remediation: Optional[str] = None
    # Which SLA metric breached, and how severe. Optional because no writer
    # populates them yet; consumers must render "unknown" rather than guess.
    metric_name: Optional[str] = None
    severity: Optional[str] = Field(None, description="critical | high | medium | low")
    # Acknowledgement state (mirrors Alert.acknowledged*).
    acknowledged: bool = False
    acknowledged_by: Optional[str] = None
    acknowledged_at: Optional[datetime] = None


class SLABreachResolve(BaseModel):
    """Payload to resolve an SLA breach."""

    resolution_notes: str = ""


class SLAListResponse(BaseModel):
    """Response for SLA list endpoint."""

    slas: List[SLACompliance] = Field(default_factory=list)
    # Rows returned in `slas`, i.e. how many SLAs could actually be EVALUATED. It is not
    # the number of SLAs that exist - see targets_defined.
    total: int = 0
    # How many SLA targets exist in the store, independent of how many produced a
    # compliance figure. Added because those two counts are far apart today - 2 targets
    # are defined and 0 evaluate - and the response could only report the second one, so
    # a reader saw "0" and could not tell "nobody has defined an SLA" (nothing to do)
    # from "SLAs are defined and none of them can be measured" (a real instrumentation
    # gap worth fixing). Same disambiguation as CurrentOnCallResponse.shifts_defined.
    #
    # 0 here is a genuine measured zero: the target partition was read and held nothing.
    targets_defined: int = Field(
        0,
        description=(
            "Count of SLA targets that EXIST, regardless of whether any could be "
            "evaluated. `total` is the number of evaluated SLAs returned in `slas`. "
            "targets_defined > 0 with total == 0 means the targets cannot be measured, "
            "not that no SLAs exist."
        ),
    )
    compliant_count: int = 0
    at_risk_count: int = 0
    breached_count: int = 0
    # None when no SLA was evaluated - either no targets are defined at all, or none of the
    # defined targets could be measured. `float = 0.0` published total non-compliance for
    # the case where there was nothing to comply with, and the service's own note for that
    # state said so in words ("NOT A MEASUREMENT: overall_compliance_pct=0.0 ... placeholders
    # required by the response schema, not findings") - but a note beside a number does not
    # stop the number being read, and the schema left the service no way to say "not
    # measured". Same treatment as OperationsMetricsSummary.sla_compliance_pct, which
    # already gated on `if sla_resp.slas` before publishing this value.
    overall_compliance_pct: Optional[float] = Field(
        None,
        description=(
            "Share of evaluated SLAs that are compliant. None when no SLA was evaluated, "
            "so the rate has no denominator. Render as 'no denominator', never as 0%."
        ),
    )
    live: bool = False
    source: str = "computed"
    note: Optional[str] = None


class SLADetailResponse(BaseModel):
    """Response for SLA detail endpoint."""

    sla: SLATarget
    # Optional because SLACompliance has no honest "not measured" shape: current_value,
    # status and error_budget_remaining_pct are all required, and nothing in this system
    # measures any of them (see GovernOperationsService._compute_sla_compliance). The
    # alternatives were both lies - construct an SLACompliance around a stand-in
    # current_value, or 404 an SLA that demonstrably exists. Same reasoning as
    # SLABreach.metric_name / .severity above: a field no writer can populate is null and
    # the consumer renders "not measured", rather than being handed a guess.
    compliance: Optional[SLACompliance] = None
    recent_breaches: List[SLABreach] = Field(default_factory=list)
    trend: List[Dict] = Field(default_factory=list, description="Historical compliance data points")
    live: bool = False
    source: str = "computed"
    note: Optional[str] = None


class SLABreachesResponse(BaseModel):
    """Response for SLA breaches endpoint."""

    breaches: List[SLABreach] = Field(default_factory=list)
    total: int = 0
    live: bool = False
    source: str = "dynamodb"
    note: Optional[str] = None


class SLAComplianceReportResponse(BaseModel):
    """Response for SLA compliance report endpoint."""

    report_period_start: datetime
    report_period_end: datetime
    slas: List[SLACompliance] = Field(default_factory=list)
    # Forwarded verbatim from SLAListResponse.overall_compliance_pct (see
    # GovernOperationsService.get_sla_compliance_report), so it has to carry the same
    # nullability - a non-Optional float here would have rejected the None the list now
    # sends and 500ed the report endpoint.
    overall_compliance_pct: Optional[float] = Field(
        None,
        description=(
            "Share of evaluated SLAs that are compliant, forwarded from the SLA list. "
            "None when no SLA was evaluated. Render as 'no denominator', never as 0%."
        ),
    )
    total_breaches: int = 0
    # Optional, and None when no SLA was evaluated. It was `float = 100.0`, which made the
    # response report a full error budget remaining precisely when nothing had been measured -
    # the most reassuring value available for the least informative state. A note said so, but
    # a note beside a number does not stop the number being read, and the schema left the
    # service no way to say "not measured".
    avg_error_budget_remaining_pct: Optional[float] = None
    live: bool = False
    source: str = "computed"
    note: Optional[str] = None


class SLAErrorBudget(BaseModel):
    """Error budget position for a single SLA.

    `remaining_pct` is surfaced straight from the SLA compliance calculation
    (SLACompliance.error_budget_remaining_pct) rather than recomputed.
    Budget minutes are only derivable for availability SLAs; burn-rate trend,
    projected exhaustion, and history need a historical store that does not
    exist yet, so they stay unset instead of being invented.
    """

    sla_id: str
    sla_name: str
    metric_type: str
    measurement_window: str
    target_value: float
    current_value: float
    remaining_pct: float
    measurement_start: datetime
    measurement_end: datetime
    total_budget_minutes: Optional[float] = None
    used_budget_minutes: Optional[float] = None
    burn_rate: Optional[float] = None
    burn_rate_trend: Optional[str] = Field(
        None, description="increasing | stable | decreasing (needs history)"
    )
    projected_exhaustion: Optional[datetime] = None
    history: List[Dict] = Field(
        default_factory=list, description="Burn-down history points (empty until stored)"
    )


class SLAErrorBudgetsResponse(BaseModel):
    """Response for the SLA error-budget endpoint."""

    budgets: List[SLAErrorBudget] = Field(default_factory=list)
    total: int = 0
    avg_remaining_pct: Optional[float] = None
    live: bool = False
    source: str = "computed"
    note: Optional[str] = None


# ============================================================================
# On-Call Models
# ============================================================================


class OnCallPerson(BaseModel):
    """Person on call."""

    id: str
    name: str
    email: str
    phone: Optional[str] = None
    role: str = "engineer"
    escalation_level: int = 1


class OnCallShift(BaseModel):
    """On-call shift definition."""

    id: str = Field(default_factory=lambda: f"ocs-{uuid.uuid4().hex[:12]}")
    person: OnCallPerson
    start_time: datetime
    end_time: datetime
    schedule_name: str
    is_override: bool = False


class EscalationPolicy(BaseModel):
    """Escalation policy definition."""

    id: str = Field(default_factory=lambda: f"ep-{uuid.uuid4().hex[:12]}")
    name: str
    description: str = ""
    levels: List[Dict] = Field(default_factory=list, description="Escalation levels with timeouts")
    repeat_enabled: bool = False
    repeat_after_minutes: int = 30
    created_at: datetime = Field(default_factory=datetime.utcnow)


class CurrentOnCallResponse(BaseModel):
    """Response for current on-call endpoint."""

    primary: Optional[OnCallPerson] = None
    secondary: Optional[OnCallPerson] = None
    escalation_policy: Optional[str] = None
    schedule_name: Optional[str] = None
    shift_ends_at: Optional[datetime] = None
    # How many shifts exist in the store at all, independent of whether one covers
    # right now. Added because `primary is None` was ambiguous across two states that
    # demand opposite UI treatment:
    #
    #   shifts_defined == 0  -> nobody ever configured a rotation. NOT an incident.
    #   shifts_defined  > 0  -> rotations exist and none covers this hour. A REAL
    #                           coverage gap, and worth alarming on.
    #
    # Without this the UI could only tell them apart by parsing the free-text `note`,
    # so it rendered a red "No one on call" coverage alarm for tenants that had simply
    # never connected a rotation system. None when the source cannot report a count
    # (e.g. PagerDuty answers for the current shift only) — never 0, which would
    # assert "no rotations exist" on a source that was not asked.
    shifts_defined: Optional[int] = Field(
        None,
        description=(
            "Count of shifts in the store, regardless of current coverage. 0 means no "
            "rotation was ever defined (not an incident); >0 with no primary is a real "
            "coverage gap. None means this source cannot report a count."
        ),
    )
    live: bool = False
    source: str = "pagerduty"
    note: Optional[str] = None


class OnCallScheduleResponse(BaseModel):
    """Response for on-call schedule endpoint."""

    shifts: List[OnCallShift] = Field(default_factory=list)
    week_start: datetime
    week_end: datetime
    live: bool = False
    source: str = "pagerduty"
    note: Optional[str] = None


class EscalationPoliciesResponse(BaseModel):
    """Response for escalation policies endpoint."""

    policies: List[EscalationPolicy] = Field(default_factory=list)
    total: int = 0
    live: bool = False
    source: str = "pagerduty"
    note: Optional[str] = None


# ============================================================================
# Changes Models
# ============================================================================


class OpsChangeType(str, Enum):
    """The closed set of platform change types. THERE WAS NO ENUM HERE UNTIL 2026-11-04.

    `ChangeRecord.change_type` documented four legal values in a `Field(description=...)`
    and validated NONE of them, so `POST /operations/changes` accepted any string at all --
    "deploymnet", "", "model" from a caller who guessed right, anything. A change type that
    is not a closed set cannot support "an AWS decision and ours must never render
    identically", because nothing stops a value appearing that no renderer has a branch for.

    THE LIVE STORE IS CLEAN, measured so that tightening this was a decision rather than a
    gamble: the CHANGE partition of `fsi-control-plane-govern-operations` in us-east-2 held
    6 rows on 2026-11-04 -- config 1, deployment 2, infrastructure 1, policy 2 -- every one
    inside this set.

    READ-TOLERANT, WRITE-CLOSED, and the asymmetry is deliberate. `ChangeRecord.change_type`
    stays a plain `str`: `_store_rows` parses every stored row in a bare list comprehension
    (`[parse(item) for item in read.items]`, services/govern_operations_service.py), so a
    single hand-written row with an out-of-set value would raise a ValidationError that
    propagates out of `_fetch_changes` and 500s the whole endpoint. One bad row taking down
    the timeline is a worse failure than one odd value on it. `ChangeRecordCreate` is where
    the set is enforced, because that is the boundary where refusing costs nothing.
    """

    DEPLOYMENT = "deployment"
    CONFIG = "config"
    INFRASTRUCTURE = "infrastructure"
    POLICY = "policy"

    #: A model lifecycle change -- an approval, a retirement, a migration, an AWS
    #: end-of-life, a routing change or a threshold change. Rows of this type are PROJECTED
    #: onto this timeline from the model change log
    #: (`services.govern_model_change_service.project_to_ops_changes`); the system of record
    #: is `GET /govern/models/changes`.
    #:
    #: NOT WRITABLE THROUGH `POST /operations/changes` -- see
    #: `OPS_CHANGE_TYPES_WRITABLE_HERE`. A model change requires before/after state capture
    #: and a three-leg successor verification that this payload cannot express, so accepting
    #: one here would create a second, unverified way to claim a model changed. That is the
    #: exact shape of the fabrication this whole feature replaced.
    MODEL = "model"


#: Change types `POST /operations/changes` will accept. `MODEL` is excluded; derived from
#: the enum rather than restated so the two cannot be edited into disagreement.
OPS_CHANGE_TYPES_WRITABLE_HERE: FrozenSet[OpsChangeType] = frozenset(
    set(OpsChangeType) - {OpsChangeType.MODEL}
)


class ChangeRecord(BaseModel):
    """Change record for audit trail."""

    id: str = Field(default_factory=lambda: f"chg-{uuid.uuid4().hex[:12]}")
    title: str
    description: str = ""
    change_type: str = Field(
        description=(
            "One of OpsChangeType: deployment | config | infrastructure | policy | model. "
            "Typed as `str` rather than the enum ON PURPOSE -- see OpsChangeType's docstring: "
            "stored rows are parsed in a bare list comprehension, so a strict read model "
            "would let one out-of-set row 500 GET /operations/changes. The set is enforced "
            "on ChangeRecordCreate, which is the boundary where refusing is free."
        )
    )
    status: ChangeStatus = ChangeStatus.PENDING
    risk_level: str = Field("low", description="low | medium | high | critical")
    affected_services: List[str] = Field(default_factory=list)
    affected_agents: List[str] = Field(default_factory=list)
    requested_by: str
    approved_by: Optional[str] = None
    deployed_by: Optional[str] = None
    requested_at: datetime = Field(default_factory=datetime.utcnow)
    scheduled_at: Optional[datetime] = None
    deployed_at: Optional[datetime] = None
    rollback_at: Optional[datetime] = None
    deployment_id: Optional[str] = None
    # Which initiative this change belongs to, recorded at request time. `deployment_id`
    # points at the artefact that moved; this points at the business scope that owns it, and
    # it is captured here rather than inferred later because a change's attribution is a
    # fact about the request, not something to reconstruct from a deployment that may since
    # have been deleted.
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )
    notes: str = ""


class ChangeRecordCreate(BaseModel):
    """Payload to create a change record. THE boundary where the type set is enforced."""

    title: str
    description: str = ""
    change_type: OpsChangeType = Field(
        description=(
            "deployment | config | infrastructure | policy. `model` is REFUSED here with a "
            "422 -- a model change is recorded through POST /govern/models/change, which "
            "captures before/after state and verifies any named successor."
        )
    )
    risk_level: str = "low"
    affected_services: List[str] = Field(default_factory=list)
    affected_agents: List[str] = Field(default_factory=list)
    requested_by: str
    scheduled_at: Optional[datetime] = None
    deployment_id: Optional[str] = None
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )
    notes: str = ""

    @field_validator("change_type")
    @classmethod
    def _model_changes_are_not_writable_here(cls, v: "OpsChangeType") -> "OpsChangeType":
        """Refuse `model`, naming the endpoint that does record one.

        This is a WRITE-PATH SECURITY PROPERTY, not input hygiene. A model change carries a
        before/after state snapshot and a three-leg successor verification (ACTIVE +
        evaluated + approved), none of which this payload can express. Accepting `model`
        here would let a caller put a row on the model timeline with no prior state, no
        verification and no link to a decision -- which is precisely what the deleted
        change-management surface did when it rendered 8 invented change records.

        Checked against the derived `OPS_CHANGE_TYPES_WRITABLE_HERE` rather than against a
        literal `!= MODEL`, so a future non-writable type is one line in the set.
        """
        if v not in OPS_CHANGE_TYPES_WRITABLE_HERE:
            allowed = ", ".join(sorted(t.value for t in OPS_CHANGE_TYPES_WRITABLE_HERE))
            raise ValueError(
                f"change_type '{v.value}' cannot be created through this endpoint "
                f"(accepted here: {allowed}). A model change is recorded through "
                "POST /govern/models/change, which captures before/after state and verifies "
                "any named successor as ACTIVE + evaluated + approved; those rows are then "
                "PROJECTED onto this timeline read-only. Writing one here would be a change "
                "record with no prior state and no verification."
            )
        return v


class ChangeStatusUpdate(BaseModel):
    """Payload to transition a change record to a new status.

    Deliberately NOT a general-purpose patch of ChangeRecord: status is the only
    mutable field, because the change log is an audit trail. Rewriting a change's
    title or its affected services after the fact would leave the audit line in
    `notes` describing something that no longer matches the record.
    """

    status: ChangeStatus = Field(
        description="Target status. Must be a legal transition - see CHANGE_STATUS_TRANSITIONS."
    )
    reason: str = Field(
        "",
        max_length=2000,
        description=(
            "Why the transition happened. REQUIRED (non-empty) for 'rejected' and "
            "'rolled_back': both are adverse outcomes that land in the audit trail, and "
            "rolled_back is the numerator of the change-failure rate."
        ),
    )
    # Optional and NOT authoritative, exactly like AlertSilenceCreate.created_by: the
    # `x-user-email` header is what core/rbac.py:88 acted on to authorize the call, so it
    # wins over a body field. Otherwise a caller who is authorized as one principal could
    # attribute a rollback to a colleague. This is the fallback for header-less
    # server-to-server callers.
    actor: Optional[str] = Field(
        None,
        description=(
            "Fallback actor for header-less server-to-server callers. The `x-user-email` "
            "request header is authoritative and overrides this; unset on both resolves "
            "to \"unknown\"."
        ),
    )

    @model_validator(mode="after")
    def _require_reason_for_adverse_outcomes(self) -> "ChangeStatusUpdate":
        """Demand a reason for rejected / rolled_back.

        Checked with `.strip()` so a whitespace-only string does not satisfy it - a
        blank reason is the same audit gap as a missing one.
        """
        if self.status in CHANGE_STATUSES_REQUIRING_REASON and not self.reason.strip():
            required = ", ".join(sorted(s.value for s in CHANGE_STATUSES_REQUIRING_REASON))
            raise ValueError(
                f"reason is required and must be non-empty when status is "
                f"'{self.status.value}' (applies to: {required})."
            )
        return self


class ChangesListResponse(BaseModel):
    """Response for changes list endpoint."""

    changes: List[ChangeRecord] = Field(default_factory=list)
    total: int = 0
    page: int = 1
    page_size: int = 50
    live: bool = False
    source: str = "dynamodb"
    note: Optional[str] = None


class PendingChangesResponse(BaseModel):
    """Response for pending changes endpoint."""

    changes: List[ChangeRecord] = Field(default_factory=list)
    total: int = 0
    live: bool = False
    source: str = "dynamodb"
    note: Optional[str] = None


# ============================================================================
# Metrics Models
# ============================================================================


class OperationsMetricsSummary(BaseModel):
    """Summary of key operations metrics."""

    # None when NO incident has been resolved in the window, which is the current
    # state. A hard 0.0 rendered "0m" in success green under a Live badge, reading as
    # "we resolve every incident instantly" when the truth is "nothing was resolved,
    # so there is no resolution time to average". Same reasoning as mttd_minutes
    # below, which was already fixed; this field was left behind.
    mttr_minutes: Optional[float] = Field(
        None,
        description=(
            "Mean Time To Resolve in minutes, over resolved incidents only. None when "
            "no incident was resolved in the window — there is nothing to average. "
            "Render as 'not measured', never as 0, and never in a success colour."
        ),
    )
    # None whenever no incident in the window carries a ttd_minutes value - i.e. no
    # incident was filed with an external onset (IncidentCreate.detected_at), so
    # detection latency was never measured. A hard 0.0 here read as an instant-detection
    # "Excellent" MTTD under a Live badge, so callers must render "no data" instead of a
    # number. Now REACHABLE rather than structurally always-None: an incident created
    # with a detected_at gets a real ttd_minutes and contributes to this mean.
    mttd_minutes: Optional[float] = Field(
        None,
        description=(
            "Mean Time To Detect in minutes, over incidents that recorded an external "
            "onset. None when no incident in the window recorded one, so detection "
            "latency is unmeasured. Render as 'not measured', never as 0."
        ),
    )
    # None when no change was recorded in the window. 0.0 reads as a perfect
    # change-failure rate — the single most flattering number this summary can show —
    # when it actually means no changes were tracked at all.
    #
    # A second, subtler version of the same problem is now fixed: the numerator counts
    # only ChangeStatus.ROLLED_BACK, and until PATCH /changes/{id} existed no API caller
    # could put a change into that status (create always produced PENDING, and nothing
    # transitioned it). A non-null cfr_pct was therefore pinned at exactly 0.0 by
    # construction. It is now genuinely derived from recorded outcomes.
    cfr_pct: Optional[float] = Field(
        None,
        description=(
            "Change Failure Rate percentage. None when no changes were recorded in "
            "the window, so the rate has no denominator. Render as 'no denominator', "
            "never as 0%."
        ),
    )
    # Not availability in the SLO sense, and None when unmeasured. Two separate
    # problems lived in the old `float = 100.0`:
    #
    #  1. The value is a point-in-time healthy-agent ratio (FleetStatusSummary.
    #     pct_healthy), not uptime over a window. Nothing here samples health over
    #     time, so no window can be attached to it - see the field description.
    #  2. When every agent resolves to UNKNOWN health, pct_healthy is a hard 0.0.
    #     Under a Live badge that reads as a total outage, when in fact nothing was
    #     measured. The default of 100.0 had the mirror-image problem: perfect
    #     availability asserted for a fleet nobody looked at.
    #
    # Same treatment as mttd_minutes and sla_compliance_pct above/below.
    fleet_health_pct: Optional[float] = Field(
        None,
        description=(
            "Percentage of the fleet reporting healthy RIGHT NOW, not uptime over a "
            "window - this system takes no health samples over time. None when fleet "
            "health is unmeasured (no agents discovered, or every agent's health is "
            "UNKNOWN). Render as 'not measured', never as 0 or 100."
        ),
    )
    incident_count_30d: int = 0
    change_count_30d: int = Field(
        0,
        description=(
            "PLATFORM changes in the window: deployment / config / infrastructure / policy. "
            "MODEL changes are excluded, and so are they from `cfr_pct`, deliberately -- a "
            "model change is projected onto the timeline with status=DEPLOYED and no route "
            "can ever move it to ROLLED_BACK, so it would enlarge the change-failure rate's "
            "denominator while being incapable of being its numerator. The MERGED count "
            "(platform + model) is on GET /operations/changes, whose note states both "
            "figures. Two numbers over two populations, each named, rather than one number "
            "that is quietly neither."
        ),
    )
    alert_count_24h: int = 0
    # None when no SLAs are defined: there is nothing to measure, so callers must
    # render "no data" rather than 0% (which reads as total non-compliance) or
    # 100% (which reads as perfect compliance).
    sla_compliance_pct: Optional[float] = Field(
        None, description="Overall SLA compliance %; None when no SLAs are defined"
    )
    measurement_period_days: int = 30


class MetricsTrendPoint(BaseModel):
    """Single data point in a trend."""

    timestamp: datetime
    value: float
    label: Optional[str] = None


class MetricsTrend(BaseModel):
    """Trend data for a single metric."""

    metric_name: str
    unit: str
    points: List[MetricsTrendPoint] = Field(default_factory=list)


class MetricsSummaryResponse(BaseModel):
    """Response for metrics summary endpoint."""

    summary: OperationsMetricsSummary
    live: bool = False
    source: str = "computed"
    note: Optional[str] = None


class MetricsTrendsResponse(BaseModel):
    """Response for metrics trends endpoint."""

    trends: List[MetricsTrend] = Field(default_factory=list)
    period_start: datetime
    period_end: datetime
    live: bool = False
    source: str = "computed"
    note: Optional[str] = None


# ============================================================================
# Capacity Models
# ============================================================================


class QuotaUsage(BaseModel):
    """Service quota with current usage."""

    quota_code: str
    quota_name: str
    service_code: str
    service_name: str
    value: float = Field(description="Quota limit")
    usage: float = Field(description="Current usage")
    usage_pct: float = Field(description="Usage as percentage of quota")
    unit: str
    adjustable: bool = False
    global_quota: bool = False
    region: str = "us-east-1"


class QuotaAlert(BaseModel):
    """Alert for quota approaching limit."""

    quota_code: str
    quota_name: str
    service_code: str
    current_usage_pct: float
    threshold_pct: float
    severity: AlertSeverity
    message: str


class CapacityQuotasResponse(BaseModel):
    """Response for capacity quotas endpoint."""

    quotas: List[QuotaUsage] = Field(default_factory=list)
    total: int = 0
    critical_count: int = Field(0, description="Quotas at >90% usage")
    warning_count: int = Field(0, description="Quotas at >75% usage")
    live: bool = False
    source: str = "service-quotas"
    note: Optional[str] = None


class CapacityAlertsResponse(BaseModel):
    """Response for capacity alerts endpoint."""

    alerts: List[QuotaAlert] = Field(default_factory=list)
    total: int = 0
    live: bool = False
    source: str = "computed"
    note: Optional[str] = None


# ============================================================================
# SSM Fleet Manager Models (READ-ONLY)
# ============================================================================
#
# These models back the read-only Systems Manager Fleet Manager view:
# managed instances, the document/runbook catalog, and command history.
# No execution (SendCommand / StartAutomationExecution) is modeled or exposed.


class SsmManagedInstance(BaseModel):
    """A Systems Manager managed instance (read-only)."""

    instance_id: str
    name: Optional[str] = None
    ping_status: str = "Unknown"
    platform_type: Optional[str] = None
    platform_name: Optional[str] = None
    agent_version: Optional[str] = None
    ip_address: Optional[str] = None
    resource_type: Optional[str] = None
    last_ping_at: Optional[datetime] = None


class SsmManagedInstancesResponse(BaseModel):
    """Response for the SSM managed-instance fleet endpoint."""

    instances: List[SsmManagedInstance] = Field(default_factory=list)
    total: int = 0
    online_count: int = 0
    live: bool = False
    source: str = "ssm"
    note: Optional[str] = None


class SsmRunbookDoc(BaseModel):
    """A Systems Manager document (Command or Automation runbook), read-only."""

    name: str
    document_type: str
    document_format: Optional[str] = None
    owner: Optional[str] = None
    platform_types: List[str] = Field(default_factory=list)
    target_type: Optional[str] = None
    default_version: Optional[str] = None


class SsmRunbooksResponse(BaseModel):
    """The remediation-document catalogue — Systems Manager Command/Automation documents.

    `truncated` is EXPLICIT rather than inferable from `note` prose. This endpoint was the
    SECOND of two surfaces in this module reduced to pattern-matching a server message to
    decide whether a count was a floor: `catalogueTruncation` in
    `operations/RemediationPlaybooks.tsx` ran a regex for "first N" over `note` and OR-ed it
    with `total >= 250`, and its own comment called that the argument for fixing the
    endpoint. `AwsConfigRulesResponse` (models/govern_controls.py) and `AwsScpResponse`
    (models/govern_governance.py) are the two precedents; this is the same fix for a
    DIFFERENT endpoint, which is why it carries its own fields rather than borrowing theirs.

    Why prose was never a safe signal here. `get_ssm_runbooks` runs every response through
    `_add_cache_stamp`, which APPENDS to this same `note` field, so "a note exists" cannot
    be read as "truncated" — and the frontend's length fallback (`total >= 250`) cannot
    tell a walk that stopped at the cap from an account holding exactly 250 documents. The
    first is a floor, the second is an exact total, and they are different claims.

    `truncated` is therefore taken from the paginator's own `resume_token`, which botocore
    populates only when data genuinely remained past `MaxItems`. Verified in
    `core/aws_paging`: `MaxItems=3` against exactly 3 items leaves `resume_token` None, so
    an exact count does not acquire a false caveat.

    When `truncated` is True, `total`, `command_count` and `automation_count` are all
    FLOORS, not totals.
    """

    runbooks: List[SsmRunbookDoc] = Field(default_factory=list)
    total: int = Field(0, description="Documents returned. A FLOOR when `truncated`.")
    command_count: int = Field(
        0, description="Documents with DocumentType Command. A FLOOR when `truncated`."
    )
    automation_count: int = Field(
        0, description="Documents with DocumentType Automation. A FLOOR when `truncated`."
    )
    truncated: bool = Field(
        False,
        description=(
            "The ListDocuments walk stopped before the service ran out of documents — it "
            "hit the item cap, the wall-clock deadline, or ran out of budget before an "
            "owner was reached. Every count on this response is then a floor. Read from "
            "the paginator's resume_token, NOT from comparing `total` against the cap."
        ),
    )
    scanned: int = Field(
        0,
        description=(
            "Documents the walk actually read, which is the number the counts above are "
            "computed over. Equal to `total` today because every document read is kept; "
            "published separately so a consumer can name where the walk stopped without "
            "having to know that."
        ),
    )
    live: bool = False
    source: str = "ssm"
    note: Optional[str] = None


class SsmCommandRecord(BaseModel):
    """A Systems Manager Run Command execution record (read-only history)."""

    command_id: str
    document_name: str
    status: str
    targets_count: int = 0
    requested_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    comment: Optional[str] = None
    error_count: Optional[int] = None


class SsmCommandHistoryResponse(BaseModel):
    """Response for the SSM command-history endpoint."""

    commands: List[SsmCommandRecord] = Field(default_factory=list)
    total: int = 0
    live: bool = False
    source: str = "ssm"
    note: Optional[str] = None

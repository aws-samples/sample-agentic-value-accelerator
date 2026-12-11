"""Govern Posture Score — Single metric for AI fleet governance health.

Aggregates signals from multiple governance dimensions to produce an overall
"Governance Posture Score" (0-100) with letter grade (A/B/C/D/F).

Dimensions:
- POLICY_COVERAGE (25%): % of detected harnesses with policies applied
- KILLSWITCH_READY (15%): kill-switch PROVISIONING. Not "and tested" - nothing in this
  service arms or tests anything. TWO different switches are scored here, and only one of
  them is about the harness; see DIMENSION_CONFIG[KILLSWITCH_READY] for the measured
  split and for why the label still says "Harness".
- AUDIT_COMPLETENESS (20%): % of harness runs with audit artifacts
- INCIDENT_RESPONSE (15%): % of recorded incidents and SLA breaches that were
  acknowledged or resolved. Deliberately NOT "within SLA" - see the note on
  DIMENSION_CONFIG[INCIDENT_RESPONSE] for why timeliness is not measurable here.
- VALIDATION_COVERAGE (15%): % of high-risk operations with validation panel review
- DETECTION_BREADTH (10%): Multi-source detection active (CloudTrail + config + git)

Grade thresholds:
- A: 90+
- B: 80-89
- C: 70-79
- D: 60-69
- F: <60
"""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import List, Optional

from pydantic import BaseModel, Field, computed_field


class PostureDimension(str, Enum):
    """Dimensions that contribute to the overall posture score."""
    POLICY_COVERAGE = "policy_coverage"
    KILLSWITCH_READY = "killswitch_ready"
    AUDIT_COMPLETENESS = "audit_completeness"
    INCIDENT_RESPONSE = "incident_response"
    VALIDATION_COVERAGE = "validation_coverage"
    DETECTION_BREADTH = "detection_breadth"


class PostureGrade(str, Enum):
    """Letter grades for posture score."""
    A = "A"
    B = "B"
    C = "C"
    D = "D"
    F = "F"


class PostureTrend(str, Enum):
    """Trend direction for posture score over time."""
    IMPROVING = "improving"
    STABLE = "stable"
    DEGRADING = "degrading"


class UnscoredReason(str, Enum):
    """Why a dimension has score=None.

    `score=None` alone cannot be acted on: "there was nothing to assess" and "the
    assessment blew up" need opposite responses, and the aggregate used to lump them
    into one `unmeasured_dimensions` list. Worse, several dimensions never reached
    None at all - their exception handlers returned an invented number instead - so a
    failed calculation was indistinguishable from a successful one. See the
    per-dimension comments in govern_posture_score_service.py.
    """
    #: Reached the backing store or API successfully; it held no items to score.
    #: A measured zero, and therefore live data.
    NOTHING_ASSESSED = "nothing_assessed"
    #: The calculation raised, or the backing service could not be constructed.
    #: Nothing was verified, so nothing may be asserted about this dimension.
    CALCULATION_FAILED = "calculation_failed"


class DimensionFinding(BaseModel):
    """A specific finding that contributed to a dimension score."""
    item: str = Field(..., description="The item assessed (e.g., harness ID, incident ID)")
    status: str = Field(..., description="Status of the item (e.g., 'covered', 'missing', 'partial')")
    detail: Optional[str] = Field(default=None, description="Additional context")
    impact: float = Field(
        default=0.0,
        ge=-100.0,
        le=100.0,
        description=(
            "Points of this dimension's 0-100 score attributable to this item: positive = "
            "points this item contributed, negative = points lost because of it. Same unit "
            "and scale as DimensionScore.score, so a dimension's findings sum toward its "
            "score. NOT a -10..10 severity rating. The bound used to be -10..10 with the "
            "unit left unstated ('Impact on dimension score'), and the two producers that "
            "did the arithmetic properly - killswitch_ready's 40/20/20/20 check points and "
            "detection_breadth's 33.3 per active source - therefore failed validation and "
            "took their whole dimension down with them, while producers passing an "
            "arbitrary -10 or -5 severity validated fine. The unit is spelled out here "
            "because leaving it implicit is what let the two sides drift apart."
        ),
    )


class DimensionRecommendation(BaseModel):
    """A recommended action to improve a dimension score."""
    action: str = Field(..., description="Recommended action")
    impact: str = Field(..., description="Estimated impact on score (e.g., '+5 points')")
    effort: str = Field(..., description="Effort level (low/medium/high)")
    priority: int = Field(..., ge=1, le=5, description="Priority (1=highest)")


class DimensionScore(BaseModel):
    """Score and details for a single governance dimension.

    FOUR STATES, AND `scored` IS THE ONE GATE THAT MATTERS
    ------------------------------------------------------
    Read (`score`, `live`, `unscored_reason`) together; `scored` is the derived gate:

      score != None, live=True   -> MEASURED. Contributes to overall_score. scored=True.
      score != None, live=False  -> COMPUTED OFF SEEDED / FALLBACK INPUT. Excluded from
                                    overall_score. scored=False, unscored_reason=None.
                                    The score stays in the payload because it is a true
                                    statement about the input it was given; it is simply
                                    not a measurement of this estate.
      score == None, nothing_assessed  -> the store answered and held nothing. A measured
                                    empty population, and live data. scored=False.
      score == None, calculation_failed -> nothing was verified. scored=False.

    All four are distinguishable, which is the point: "unreadable", "measured zero" and
    "nothing to assess" demand different responses and a bare None cannot tell them apart.
    `unscored_reason` deliberately gains NO third member for the not-live case - it is
    documented as "always set when score is None and always None when score is set", and
    a non-live dimension HAS a score. `live` already says what happened.
    """
    dimension: PostureDimension
    label: str = Field(..., description="Human-readable label")
    description: str = Field(..., description="What this dimension measures")
    score: Optional[float] = Field(
        None,
        ge=0.0,
        le=100.0,
        description=(
            "Score 0-100, or None when this dimension assessed nothing. None is NOT zero: "
            "three dimensions used to return an arbitrary midpoint when they had no items "
            "(audit_completeness 50, validation_coverage 50, killswitch_ready 40) and one "
            "returned 100 for 'no incidents detected'. Together those carried half the total "
            "weight, so half of a graded A-F posture score was invented. An unmeasured "
            "dimension must be excluded from the weighted average, not given half marks."
        ),
    )
    unscored_reason: Optional[UnscoredReason] = Field(
        default=None,
        description=(
            "Why score is None. Always set when score is None and always None when score "
            "is set. Distinguishes a measured empty result (nothing_assessed - live data) "
            "from a calculation that failed (calculation_failed - nothing verified), which "
            "a bare None cannot."
        ),
    )
    weight: float = Field(..., ge=0.0, le=1.0, description="Weight in overall score")
    weighted_contribution: Optional[float] = Field(
        default=None,
        ge=0.0,
        description=(
            "Contribution to overall score (score * weight). None whenever this dimension "
            "does not contribute - i.e. exactly when `scored` is False, which covers both "
            "score=None AND a score computed off a non-live source. Previously it was set "
            "from any non-None score, so a dimension excluded from the mean still published "
            "a contribution to it."
        ),
    )
    findings: List[DimensionFinding] = Field(
        default_factory=list,
        description="Items that contributed to this score"
    )
    recommendations: List[DimensionRecommendation] = Field(
        default_factory=list,
        description="Actions to improve this dimension"
    )
    items_assessed: int = Field(default=0, ge=0, description="Number of items assessed")
    items_compliant: int = Field(default=0, ge=0, description="Number of compliant items")
    live: bool = Field(default=False, description="Whether data is from live AWS APIs")
    source: str = Field(default="unknown", description="Data source")
    note: Optional[str] = Field(default=None, description="Additional context")

    # COMPUTED, not stored, and deliberately so: `scored` is a pure function of `score`
    # and `live`, and the one thing that must never happen is for a dimension to be
    # excluded from the aggregate while advertising itself as scored (or the reverse).
    # A stored flag can drift from the aggregation that reads it; a computed one cannot.
    # It also means the single-dimension route (GET /dimensions/{dimension}), which
    # bypasses the aggregate entirely, reports the same gate as the score page.
    #
    # This mirrors the frontend's own doctrine, where it was settled first:
    # `data/useDataReadiness.ts` gives EVERY readiness dimension a `scored` gate set
    # from that feed's `live` flag, and `dataReadinessEngine.ts::pooledScore` is called
    # over the filtered list - "a source nobody could read is not a source that scored
    # badly; it is excluded". Applying it there moved data readiness from 67/100 over 6
    # dimensions to 60/100 over 5, on purpose. This is the same move on the backend.
    @computed_field  # type: ignore[prop-decorator]
    @property
    def scored(self) -> bool:
        """Whether this dimension contributes its score to the overall posture score.

        True only when the dimension produced a score AND read live data. A score
        computed off seeded or fallback input (detection_breadth with
        `source="mock"`, policy_coverage over a seeded harness inventory) is a true
        statement about its input and not a measurement of this estate, so it is
        excluded from the weighted mean rather than averaged in at full confidence.
        """
        return self.score is not None and self.live


# The store behind every trend figure in this module is
# `GovernPostureScoreService._history`: a CLASS-LEVEL Python list in process memory,
# appended to only inside `calculate_posture`. Three consequences a consumer cannot see
# from the payload, which is why they are stated in it — the same disclosure
# `models/govern_compliance_evidence.py::STORAGE_NOT_PERSISTED_NOTE` makes for the
# evidence store, for the same reason:
#
#   1. It does not survive a restart. After a restart the trend is unmeasured again and
#      the "30-day" window can only ever span this process's uptime.
#   2. With more than one worker process, each worker holds a DIFFERENT list, so two
#      identical requests can legitimately report different trends — or one a trend and
#      the other none at all, depending on which worker answered.
#   3. Nothing else writes to it. A posture point exists only because somebody loaded the
#      score page; it is a log of this process's own requests, not of the estate's history.
#
# `persisted: False` is a field rather than prose so a machine consumer can gate on it,
# and it is hardcoded False rather than computed: a computed value would read as True the
# day someone adds a TTL cache, which is not the same as durability. Flip it only when
# the store is genuinely a table — and do not meanwhile "improve" the trend by widening
# the window or back-filling points, because a longer window over a list that dies on
# restart is a bigger claim resting on the same nothing.
HISTORY_NOT_PERSISTED_NOTE = (
    "Posture history is held in PROCESS MEMORY only (a class-level list), not in a "
    "database. It does not survive a restart, nothing but this process's own score "
    "calculations write to it, and with multiple worker processes each worker holds a "
    "different list - so two identical requests can report different trends. The real "
    "span of any series is this process's uptime, not the requested window. Do not treat "
    "this as a durable or auditable record of governance posture over time."
)


class PostureScore(BaseModel):
    """Overall governance posture score with dimensional breakdown."""
    overall_score: float = Field(
        ...,
        ge=0.0,
        le=100.0,
        description=(
            "Overall posture score (0-100): the weight-renormalised mean over the "
            "dimensions where `scored` is True - produced a score AND read live data. A "
            "dimension scored off seeded input is excluded, not averaged in. Only "
            "meaningful read together with measured_weight_pct, which says how much of the "
            "model is behind it; when that is 0 this field is a schema-required "
            "placeholder and `note` opens with NOT A MEASUREMENT."
        ),
    )
    grade: PostureGrade = Field(..., description="Letter grade (A/B/C/D/F)")
    grade_label: str = Field(..., description="Grade descriptor (e.g., 'Excellent', 'Good')")
    dimensions: List[DimensionScore] = Field(..., description="Breakdown by dimension")
    # NULLABLE, and the default is None rather than STABLE.
    #
    # `_calculate_trend` needs at least two previously recorded calculations to compare
    # against; below that it has nothing to compare and used to return
    # (PostureTrend.STABLE, 0.0). "Stable" is a MEASUREMENT CLAIM - it says posture was
    # checked over time and did not move - so on a cold process the card asserted a
    # stability it had no basis for, under the score payload's own Live badge. The empty
    # store is the normal state, not an edge case: the history store is in-process and
    # starts empty after every restart.
    #
    # Why nullable rather than `trend_measured: bool` alongside a retained STABLE, or a
    # fourth `UNKNOWN` enum member:
    #
    #   * A flag beside a retained value leaves the fabricated value in the payload. Every
    #     existing consumer keeps reading "stable" unless it opts in to the new flag, which
    #     is precisely the defect - a defaulted value that a reader must know to ignore.
    #   * An `UNKNOWN` member keeps "unknown" inside the trend vocabulary, so
    #     `trend == "stable"` comparisons, groupings and `Record<PostureTrend, ...>` lookups
    #     still type-check and still silently do the wrong thing.
    #   * None is STRUCTURALLY distinguishable. A consumer indexing a trend config by it
    #     gets nothing back and has to handle the case; it cannot be mistaken for a reading.
    #
    # `trend_basis` carries the count, so "unknown" is never mute about why.
    trend: Optional[PostureTrend] = Field(
        default=None,
        description=(
            "Score trend direction, or None when no trend has been measured. None is NOT "
            "'stable': it means fewer than two previous calculations are recorded in this "
            "process (see trend_basis), so there was nothing to compare against. Render it "
            "as absent - never fall back to a direction or a flat arrow."
        ),
    )
    trend_delta: Optional[float] = Field(
        default=None,
        description=(
            "Change in score over the trailing period (positive = improving), or None when "
            "trend is None. Always None exactly when trend is None - a 0.0 delta beside an "
            "unmeasured trend reads as 'measured, and it did not move'."
        ),
    )
    trend_basis: int = Field(
        default=0,
        ge=0,
        description=(
            "How many previously recorded posture calculations the trend was computed "
            "from. 0 or 1 means trend and trend_delta are None, because a trend needs at "
            "least two. This counts entries in an IN-PROCESS store that is empty after a "
            "restart and is not shared between replicas, so it is a statement about this "
            "process's uptime, not about how long posture has been tracked."
        ),
    )
    calculated_at: datetime = Field(
        default_factory=lambda: datetime.now(timezone.utc),
        description="When this score was calculated"
    )
    cached_at: Optional[datetime] = Field(
        default=None,
        description="When this was cached (if from cache)"
    )
    measured_weight_pct: float = Field(
        default=0.0,
        ge=0.0,
        le=100.0,
        description=(
            "Share of total dimension weight that CONTRIBUTED to the overall score - i.e. "
            "produced a score AND read live data (`DimensionScore.scored`). The overall "
            "score is a weighted mean over exactly those dimensions, renormalised by this, "
            "so a low value means the score and grade rest on a narrow base. Render it "
            "alongside them.\n\n"
            "It used to count any non-None score as 'measured', from live or seeded data "
            "alike, and the previous version of this text said so explicitly - which made "
            "it the field that published the defect. Measured on the reference account: "
            "detection_breadth scored 100.0 off a harness inventory whose own `source` was "
            "the literal string \"mock\", policy_coverage scored 100.0 off the same seeded "
            "inventory, and the two carried 35% of the weight into a 'measured' 65% behind "
            "an overall_score of 86.5. An unmeasured dimension is EXCLUDED from a score, "
            "not scored - see DimensionScore.scored for where that doctrine was settled. "
            "The honest figures on the same account are 30% and 70.9."
        ),
    )
    live_weight_pct: float = Field(
        default=0.0,
        ge=0.0,
        le=100.0,
        description=(
            "Share of TOTAL dimension weight that both produced a score and read live AWS "
            "data. Always <= measured_weight_pct, and since the `scored` gate started "
            "requiring `live` the two are EQUAL by construction - kept because it is the "
            "field consumers already read for provenance, because it states the provenance "
            "claim independently of how `scored` happens to be defined today, and because "
            "it is the invariant to assert against: measured_weight_pct > live_weight_pct "
            "means a non-live dimension has got back into the mean. Before the gate, the "
            "gap between them WAS the defect and this field was the only thing reporting "
            "it: 65% 'measured' against 30% live. For the dimensions that produced a score "
            "and were excluded anyway, read unverified_dimensions."
        ),
    )
    unmeasured_dimensions: List[str] = Field(
        default_factory=list,
        description=(
            "Every dimension excluded from the overall score, for any reason. Union of the "
            "nothing-assessed, failed-to-compute and scored-but-not-live cases; "
            "failed_dimensions and unverified_dimensions carry the latter two separately."
        ),
    )
    unverified_dimensions: List[str] = Field(
        default_factory=list,
        description=(
            "Dimensions that DID produce a score but were excluded from it because their "
            "source was not live - seeded, mock or fallback input. A subset of "
            "unmeasured_dimensions, split out because the fix is different again: "
            "nothing-assessed is a governance gap to close, failed-to-compute is a broken "
            "integration to fix, and this is an integration that was never connected to "
            "real data in the first place. Their per-dimension `score` is still in "
            "`dimensions` with `scored: false` and `live: false`, which is how a reader "
            "sees what the score WOULD have been; it is not in the headline figure."
        ),
    )
    failed_dimensions: List[str] = Field(
        default_factory=list,
        description=(
            "Dimensions whose calculation raised or whose backing service could not be "
            "loaded. A subset of unmeasured_dimensions, split out because the two demand "
            "opposite responses: nothing-assessed is a governance gap to close, "
            "failed-to-compute is a broken integration to fix. These used to be invisible - "
            "three dimensions raised on a single request against the reference account, each "
            "warning was logged and swallowed, and the exception handlers substituted "
            "invented scores (incident_response 75.0 with a fabricated 10 items / 7 "
            "compliant, detection_breadth 33.3) that then counted as measured weight. The "
            "endpoint returned 200 with 79.2 (C) and nothing in the body said a quarter of "
            "the model had failed."
        ),
    )
    live: bool = Field(default=False, description="Whether all dimensions used live data")
    partial_live: bool = Field(default=False, description="Whether some dimensions used live data")
    source: str = Field(default="calculated", description="Data source summary")
    note: Optional[str] = Field(default=None, description="Additional context or caveats")


class PostureRecommendation(BaseModel):
    """A prioritized action to improve the overall posture score."""
    action: str = Field(..., description="Recommended action")
    dimension: PostureDimension = Field(..., description="Which dimension this improves")
    current_score: Optional[float] = Field(
        None, ge=0.0, le=100.0,
        description="Current dimension score. None when the dimension is not scored yet.",
    )
    projected_score: Optional[float] = Field(
        None, ge=0.0, le=100.0,
        description=(
            "Projected score after the action. None when there is no measured baseline to "
            "project from - projecting off an invented starting point is not a projection."
        ),
    )
    overall_impact: float = Field(..., description="Estimated impact on overall score")
    effort: str = Field(..., description="Effort level (low/medium/high)")
    priority: int = Field(..., ge=1, le=10, description="Priority (1=highest)")
    reasoning: str = Field(..., description="Why this action was recommended")


class PostureRecommendationsResponse(BaseModel):
    """Response for recommendations endpoint."""
    recommendations: List[PostureRecommendation] = Field(..., description="Prioritized recommendations")
    current_score: float = Field(..., ge=0.0, le=100.0, description="Current overall score")
    current_grade: PostureGrade = Field(..., description="Current grade")
    projected_score: float = Field(
        ...,
        ge=0.0,
        le=100.0,
        description="Projected score if all recommendations implemented"
    )
    projected_grade: PostureGrade = Field(..., description="Projected grade")
    live: bool = Field(default=False)
    source: str = Field(default="calculated")


class PostureHistoryEntry(BaseModel):
    """A single point in posture score history."""
    timestamp: datetime = Field(..., description="When this score was recorded")
    overall_score: float = Field(..., ge=0.0, le=100.0)
    grade: PostureGrade
    dimensions: dict = Field(
        default_factory=dict,
        description="Dimension scores at this point {dimension: score}"
    )
    note: Optional[str] = Field(default=None, description="Any notable events")


class PostureHistoryResponse(BaseModel):
    """Response for history endpoint."""
    entries: List[PostureHistoryEntry] = Field(..., description="Historical entries")
    period_days: int = Field(..., ge=1, description="Number of days covered")
    current_score: float = Field(..., ge=0.0, le=100.0)
    period_start_score: float = Field(..., ge=0.0, le=100.0, description="Score at start of period")
    # Nullable for the same reason as PostureScore.trend above: a window holding fewer than
    # two entries has no trend, and STABLE/0.0 was a measurement claim over nothing. One
    # entry was the sneakier case - `current_score` and `period_start_score` both read from
    # the same single point, so the delta was 0.0 by construction and "stable" looked
    # computed.
    trend: Optional[PostureTrend] = Field(
        default=None,
        description=(
            "Overall trend direction, or None when fewer than two entries fall inside the "
            "window. None is not 'stable'; the entry count in `entries` is the basis."
        ),
    )
    trend_delta: Optional[float] = Field(
        default=None,
        description=(
            "Score change over the period, or None when trend is None. Always None exactly "
            "when trend is None."
        ),
    )
    live: bool = Field(default=False)
    source: str = Field(default="calculated")
    # See HISTORY_NOT_PERSISTED_NOTE above. `live` and `persisted` are different claims and
    # both are needed: `live=True` says these points are AVA's own real recorded
    # calculations (not invented), while `persisted=False` says the store holding them dies
    # on restart and differs per replica. A reader given only `live` would reasonably read
    # this series as a retrieved history.
    persisted: bool = Field(
        default=False,
        description=(
            "Whether this history is stored durably. Always False today: the store is a "
            "class-level list in process memory. Independent of `live` - a series can be a "
            "true record of real calculations and still not survive a restart."
        ),
    )
    note: Optional[str] = Field(
        default=HISTORY_NOT_PERSISTED_NOTE,
        description="Honest note on how this history is stored.",
    )


# Grade calculation helper
def calculate_grade(score: float) -> tuple[PostureGrade, str]:
    """Calculate letter grade and label from numeric score."""
    if score >= 90:
        return PostureGrade.A, "Excellent"
    elif score >= 80:
        return PostureGrade.B, "Good"
    elif score >= 70:
        return PostureGrade.C, "Fair"
    elif score >= 60:
        return PostureGrade.D, "Poor"
    else:
        return PostureGrade.F, "Critical"


# Dimension configuration
DIMENSION_CONFIG = {
    PostureDimension.POLICY_COVERAGE: {
        "label": "Policy Coverage",
        "description": "Percentage of detected harnesses with governance policies applied",
        "weight": 0.25,
    },
    # Relabelled, NOT rebalanced. "Kill-Switch Readiness / Emergency kill-switch is
    # configured and can be activated" described a capability that does not exist: the
    # mechanism this dimension scores suppresses the read-only harness-discovery endpoint
    # and cannot stop an agent, a session or an invocation. At 15% weight and a reachable
    # 100/100, the old label published emergency-stop readiness for a feature flag.
    #
    # The WEIGHT is deliberately unchanged. _calc_killswitch_ready's own comments record
    # that 40 of its 100 points are build-time constants, so the score's real range is
    # 40-100 - and that rebalancing "is a rubric change ... deliberately left for a
    # separate decision rather than folded in silently". Renaming what a number measures
    # is a correction; changing what it is worth is a policy call, and they should not
    # travel in the same commit.
    # STALE CLAIM CORRECTED 2026-10-23. This description used to end "- no such capability
    # exists in this control plane -", which was contradicted by a finding in the SAME
    # response: GET /govern/posture-score/dimensions/killswitch_ready (live=True,
    # source=harness-killswitch) returns item `agent_killswitch_armable` with status
    # "ready" and impact 50.0. An auditor reads one payload and finds it denying a
    # capability it simultaneously scores half its points for.
    #
    # WHAT IS TRUE. The agent kill switch is real and is implemented in
    # services/govern_agent_killswitch_service.py: arming attaches an inline IAM Deny
    # policy named `AvaAgentKillSwitchDeny` to the agent's AgentCore execution role,
    # denying bedrock:InvokeModel / Converse / InvokeAgent and bedrock-agentcore:*. Deny
    # beats every Allow in IAM evaluation, so it stops the agent acting even mid-session.
    # It is reversible with DeleteRolePolicy, scoped to a single role, and `dry_run`
    # defaults to True on the request model so a caller who forgets the field gets a plan
    # rather than an outage.
    #
    # WHAT IS STILL NOT TRUE, and is why the wording below is hedged rather than simply
    # inverted. (1) `ready` was established by an iam:PutRolePolicy POLICY SIMULATION
    # against one role family (AmazonBedrockAgentCoreSDKRuntime-*), not by arming
    # anything - it does not prove coverage of the classic
    # AmazonBedrockExecutionRoleForAgents_* family, which a scoped grant lists
    # separately. (2) Nothing here tests, arms or verifies either switch. (3) Of the three
    # limbs HKMA R.4.3 asks for (KillSwitchLimb: access revocation, session termination,
    # inbound block), SESSION_TERMINATION remains unmeasurable because AWS exposes no way
    # to enumerate live runtime sessions - bedrock-agentcore ListSessions is the MEMORY
    # API. (4) The harness-discovery switch scored alongside it still only suppresses a
    # read-only discovery endpoint and still cannot stop an agent.
    #
    # The LABEL is deliberately left reading "Harness" even though 50 of this dimension's
    # 100 points now come from the AGENT switch, for the same reason the weight below is
    # unchanged: a label is what consumers key off and renaming a scored dimension is a
    # rubric change, which should not ride along with a correction. Flagged, not folded in.
    PostureDimension.KILLSWITCH_READY: {
        "label": "Harness Kill-Switch Provisioning",
        "description": (
            "Kill-switch PROVISIONING across two different switches. (1) The "
            "harness-discovery switch: DynamoDB table reachable, env-var and sentinel "
            "paths compiled in - this one suppresses a read-only discovery endpoint and "
            "cannot stop an agent. (2) The AGENT kill switch, which IS real as of "
            "2026-10-23: an inline IAM Deny (AvaAgentKillSwitchDeny) on the agent's "
            "execution role, reversible via DeleteRolePolicy and dry-run by default. "
            "Scores whether this backend COULD arm it, from an iam:PutRolePolicy policy "
            "simulation against one role family - not that it has been armed, tested, or "
            "that every role family is covered. Session termination is not scored at all: "
            "AWS exposes no way to enumerate live runtime sessions."
        ),
        "weight": 0.15,
    },
    PostureDimension.AUDIT_COMPLETENESS: {
        "label": "Audit Completeness",
        "description": "Percentage of harness runs with complete audit artifacts",
        "weight": 0.20,
    },
    PostureDimension.INCIDENT_RESPONSE: {
        "label": "Incident Response",
        # "within SLA" was dropped from this description, not softened: nothing in this
        # system stores an incident-response SLA, so timeliness was never measurable.
        # SLATarget covers availability / latency / error_rate / throughput metrics, and
        # _compute_sla_compliance used to return hardcoded simulated values (99.95, 150ms,
        # 0.1%) with a "In production, this would query CloudWatch" comment; it now returns
        # None for every SLA and every metric_type instead of inventing one, so there is no
        # measured compliance figure to describe rather than a fake one. The dimension's own
        # implementation never got that far either - it multiplied a CloudTrail event count
        # by a literal 0.8 and called the result SLA compliance. What IS stored, and is
        # therefore what this now reports, is whether each recorded incident and SLA breach
        # was acknowledged or resolved at all.
        "description": (
            "Percentage of recorded incidents and SLA breaches that were acknowledged or "
            "resolved (response, not timeliness: no incident-response SLA target is stored)"
        ),
        "weight": 0.15,
    },
    PostureDimension.VALIDATION_COVERAGE: {
        "label": "Validation Coverage",
        "description": "Percentage of high-risk operations with validation panel review",
        "weight": 0.15,
    },
    PostureDimension.DETECTION_BREADTH: {
        "label": "Detection Breadth",
        "description": "Multi-source detection active (CloudTrail, config files, git commits)",
        "weight": 0.10,
    },
}

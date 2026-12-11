"""The model onboarding spine: one canonical row per model, projected by every tab.

WHY A SPINE AND NOT ANOTHER TAB. Measured on the reference account 2026-11-02, the Model
Management module contained FOUR disjoint populations of "model", one per surface, with no
shared identity:

    Registry          0 model packages      SageMaker ListModelPackages (real, empty)
    Deployment Gate   5 models              a bundled static evalIndex.json
    Model Evaluations 22 distinct models    real evaluation jobs
    Catalog/Dashboard 124 (+7 profile-only) list_foundation_models

Four tabs, four answers to "which models do we have". `ModelRegistry`'s "Pending Review"
column made it worse by looking like onboarding state while actually meaning "zero
invocations in the window". This module exists so every surface projects ONE row keyed by
`core.model_id.canonical_model_id`.

THE HONESTY PROPERTY THAT MATTERS MOST HERE, because it is the one a careless refactor
destroys: the four underlying reads (catalog, evaluations, invocations, approvals) fail
INDEPENDENTLY, and a failed read must never become a negative finding.

    `in_use=None`   means the invocation read did not answer. It does NOT mean "not used".
    `approved=None` means the approval read did not answer. It does NOT mean "not approved".

If a failed invocation read were allowed to default `in_use` to False, then
`in_use_unevaluated` would collapse to 0 and the surface would publish "no ungoverned
production use" precisely when it had lost the ability to see any. That is the most
dangerous possible failure for this feature, because the reassuring answer and the broken
answer look identical. Hence the funnel's inversion counts are themselves Optional, and
`*_measured` flags travel beside every one of them.

THE SPINE RETAINS WHAT IT RETIRES, added 2026-11-03, and the reason is a second honesty
property of the same kind. The population used to be
`set(catalog) | set(profile_only) | set(evidence) | set(usage)` -- four sets that each
describe what currently EXISTS -- so a model that left all four VANISHED from the row list
rather than changing state (the row count was watched moving 131 -> 133 -> 134 -> 132
across consecutive cold loads). A lifecycle module could therefore not answer "what did we
retire, when, by whom and why", which is the opposite of an audit trail. A recorded
retirement now keeps its row forever, and `rows` is consequently a SUPERSET of
`funnel.total`: the funnel counts the LIVE candidate pool, `population_rows` counts
everything, and `population_rows == total + decommissioned`. See `OnboardingFunnel`.

Gated by tests/test_govern_model_onboarding.py and tests/test_model_decommission.py.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_region_provenance import RegionProvenance


class OnboardingThresholds(BaseModel):
    """The gate policy, echoed to the client so a verdict is auditable.

    `provenance` is REQUIRED reading for any surface rendering these: no measurement in
    the account derives a quality floor, so these are an operator's choice and must never
    be presented as a finding.
    """

    quality_floor: float
    safety_ceiling: float
    min_records: int
    provenance: str
    describe: str = Field(..., description="Human-readable one-liner, e.g. 'quality >= 0.95, …'")


class ModelOnboardingRow(BaseModel):
    """One model's position on the onboarding ladder, with the evidence behind it."""

    model_config = {"protected_namespaces": ()}

    # ---- identity ----
    model_id: str = Field(..., description="Canonical id via canonical_model_id; the join key")
    display_name: str = ""
    provider: Optional[str] = None

    # ---- discover ----
    in_catalog: bool = Field(
        False, description="Present in list_foundation_models for a governed region"
    )
    profile_only: bool = Field(
        False,
        description="Reachable only via an inference profile and absent from the catalog. "
                    "Still a real candidate -- 7 such models exist on this account.",
    )
    evaluated_but_delisted: bool = Field(
        False,
        description="Holds real evaluation history but has no catalog row in any governed "
                    "region (4 retired dated models on this account). Its scores are real "
                    "and its model is gone.",
    )
    lifecycle: Optional[str] = Field(
        default=None, description="modelLifecycle.status: ACTIVE | LEGACY | None if unread"
    )
    eol_date: Optional[str] = Field(
        default=None,
        description="modelLifecycle.endOfLifeTime -- when the model STOPS SERVING. This is "
                    "the only date a retirement countdown may use. Distinct from "
                    "legacy_at; see legacy_at.",
    )
    legacy_at: Optional[str] = Field(
        default=None,
        description="modelLifecycle.legacyTime -- when AWS MARKED the model LEGACY. Already "
                    "in the past for every LEGACY model, by construction. Publishing it as "
                    "eol_date (the bug fixed 2026-11-03) made every end-of-life look overdue.",
    )

    # ---- evaluate ----
    evaluated: bool = Field(False, description="Has >= 1 COMPLETED ModelEvaluation job")
    eval_job_count: int = 0
    best_job_name: Optional[str] = Field(
        default=None, description="The job whose scores this row's gate verdict rests on"
    )
    quality_mean: Optional[float] = Field(
        default=None, description="null = not measured, NEVER zero"
    )
    safety_mean: Optional[float] = Field(
        default=None,
        description="null = not measured, NEVER zero. Zero is the BEST safety value, so a "
                    "fabricated zero would read as flawless.",
    )
    records_scored: Optional[int] = None
    metric_set_size: Optional[int] = None
    scale_exceeds_unit: bool = Field(
        False, description="Evaluation is not on a 0-1 scale, so 0-1 thresholds cannot judge it"
    )

    # ---- gate ----
    gate_verdict: str = Field(
        ..., description="pass | fail | undecidable | not_evaluated. See core.model_onboarding"
    )
    gate_reasons: List[str] = Field(default_factory=list)

    # ---- approve ----
    approved: Optional[bool] = Field(
        default=None,
        description="null = the approval read did not answer. NOT the same as False.",
    )
    approval_source: Optional[str] = None

    # ---- operate ----
    in_use: Optional[bool] = Field(
        default=None,
        description="null = the invocation read did not answer. NOT the same as False -- "
                    "see the module docstring on why this distinction is load-bearing.",
    )
    invocations: Optional[int] = Field(
        default=None, description="Invocations in the window; null when unread, never 0 for unread"
    )

    # ---- retire (OUR decision, not AWS's) ----
    #
    # A COMPLETED LIFECYCLE IS NOT A GAP IN THE DATA, which is what it looked like before
    # these fields existed. The population was `catalog | profile_only | evidence | usage`,
    # every member of which is a statement about what currently EXISTS, so a model that
    # left all four VANISHED rather than changing state (row count measured moving
    # 131 -> 133 -> 134 -> 132 across consecutive cold loads, 2026-11-03).
    #
    # DISTINGUISH THESE FOUR, because three of them already existed and NONE of those
    # three is a decision of ours:
    #
    #   lifecycle=LEGACY + eol_date   AWS retired it (8 models). AWS's call, read live.
    #   evaluated_but_delisted        eval history, no catalog row (4). Inference from
    #                                 absence.
    #   approved                      a recorded decision to ALLOW.
    #   decommissioned                a recorded decision to RETIRE. <- these fields.
    #
    # All four combinations of AWS-EOL and retired-by-us are legitimate and stay readable.
    decommissioned: Optional[bool] = Field(
        default=None,
        description="null = the decision store did not answer. NOT the same as False -- a "
                    "False here from an unreadable store would publish 'we have retired "
                    "nothing'.",
    )
    decommissioned_at: Optional[str] = Field(
        default=None, description="ISO-8601 UTC instant OUR retirement was decided"
    )
    decommission_reason: Optional[str] = Field(
        default=None,
        description="Why, in the decider's words. Required at write time; a retirement "
                    "with no reason is an audit row nobody can read later.",
    )
    decommission_actor: Optional[str] = Field(
        default=None,
        description="Who decided, via core.rbac.audit_actor. 'unknown' is stored as-is "
                    "rather than invented.",
    )
    successor_model_id: Optional[str] = Field(
        default=None, description="The replacement, if one was named. null = none named."
    )
    decommission_decision_id: Optional[str] = Field(
        default=None,
        description="Key of the record in the decision store. Deterministic from the "
                    "model id, so it is derivable and therefore checkable.",
    )

    # ---- derived ----
    stage: str = Field(..., description="Furthest rung with EVIDENCE, not entitlement")
    blocking_reason: Optional[str] = Field(
        default=None, description="What stands between this model and a legitimate state"
    )


class OnboardingFunnel(BaseModel):
    """Stage counts and the two inversions.

    Every inversion is Optional because each depends on a read that can fail. A `None`
    here means "cannot tell", and the surface must say so rather than render a zero.

    `total` IS THE LIVE POOL AND EXCLUDES RETIRED MODELS. `rows` on the response does NOT
    -- a tombstone keeps its row. The identity `population_rows == total + decommissioned`
    is what lets a reader reconcile the two without trusting a comment; see
    `population_rows`.
    """

    total: int = Field(
        0,
        description="Models in the LIVE candidate pool. EXCLUDES decommissioned ones, so "
                    "recording a retirement never grows the number of models the estate "
                    "appears to have.",
    )
    by_stage: dict = Field(default_factory=dict, description="All five stage keys always present")

    gate_pass: int = 0
    gate_fail: int = 0
    gate_undecidable: int = 0
    not_evaluated: int = 0

    #: Invoked with NO completed evaluation -- ungoverned production use. None when the
    #: invocation read failed, because a 0 would be the reassuring lie.
    in_use_unevaluated: Optional[int] = None
    in_use_failing: Optional[int] = None
    in_use_unapproved: Optional[int] = None
    #: Evaluated but never invoked -- evaluation spent on models nobody uses.
    evaluated_unused: Optional[int] = None

    # ---- retirements, counted SEPARATELY from every number above ----
    decommissioned: Optional[int] = Field(
        default=None,
        description="Models WE decided to retire. None = the decision store did not "
                    "answer; a measured 0 means the store answered and holds none. "
                    "Excluded from `total` and from every rung, gate and inversion count "
                    "above, so a retirement cannot move a number that is about the live "
                    "pool.",
    )
    decommissioned_in_use: Optional[int] = Field(
        default=None,
        description="Retired models the invocation log STILL shows traffic for -- a "
                    "retirement decision nobody enforced. Needs BOTH the decision read "
                    "and the invocation read; None if either is missing, because the "
                    "finding is a conjunction. A fabricated 0 here is the most flattering "
                    "possible lie on this register.",
    )
    decommissioned_with_successor: Optional[int] = Field(
        default=None, description="Of `decommissioned`, how many named a replacement model."
    )
    population_rows: int = Field(
        0,
        description="len(rows) -- the whole population INCLUDING tombstones. Published so "
                    "`population_rows == total + decommissioned` is checkable by a reader "
                    "whose `rows.length` disagrees with `total`.",
    )

    @property
    def measured(self) -> int:
        return self.gate_pass + self.gate_fail + self.gate_undecidable


class ModelOnboardingResponse(BaseModel):
    """The spine. `rows` is the canonical population; every tab is a projection of it."""

    model_config = {"protected_namespaces": ()}

    rows: List[ModelOnboardingRow] = Field(default_factory=list)
    funnel: OnboardingFunnel = Field(default_factory=OnboardingFunnel)
    thresholds: Optional[OnboardingThresholds] = None

    # ---- per-stage provenance, because the four reads degrade independently ----
    catalog_measured: bool = Field(
        False, description="list_foundation_models answered. False => the candidate pool is unknown"
    )
    evals_measured: bool = Field(
        False, description="The evaluation leaderboard answered. False => every row is not_evaluated for lack of a read, which the note must say"
    )
    evals_unscored: int = Field(
        0,
        description="Completed evaluation jobs whose S3 output was NOT read before the "
                    "leaderboard's deadline. Independent of `evals_measured`: the "
                    "leaderboard can answer and still leave jobs unread. While this is "
                    ">0 the evaluated count and every gate verdict are FLOORS, because "
                    "those models are indistinguishable from never-evaluated ones. "
                    "Observed 2026-11-03: 3 then 8 of 34, moving the evaluated count "
                    "25 -> 22 with every measured flag still True.",
    )
    evals_completed_total: int = Field(
        0,
        description="Completed evaluation jobs the leaderboard enumerated -- the "
                    "denominator for `evals_unscored`. Never publish the unscored count "
                    "without it.",
    )
    invocations_measured: bool = Field(
        False,
        description="The invocation read answered. False => every `in_use` is null and "
                    "the inversions are null, NOT zero.",
    )
    approvals_measured: bool = Field(
        False, description="The approval read answered. False => every `approved` is null"
    )
    decommissions_measured: bool = Field(
        False,
        description="The retirement read answered. False => every `decommissioned` is "
                    "null and every retirement count is null. READ THIS FLAG; never "
                    "infer retirement state from `approvals_measured`. The two happen to "
                    "be equal TODAY because both decisions live in one table behind a "
                    "`decision_type` discriminator and one scan produces both -- that is "
                    "an implementation fact, NOT a contract, and a future split of the "
                    "read would leave two surfaces trusting one number that no longer "
                    "means the same thing in both. For the same reason their agreement is "
                    "not corroboration: there is one read behind it.",
    )
    decision_store: Optional[str] = Field(
        default=None,
        description="Which decision store answered, or why it could not "
                    "('decision-store-not-configured' when APPROVAL_REQUESTS_TABLE_NAME "
                    "is unset).",
    )
    decisions_truncated: bool = Field(
        False,
        description="The bounded Scan of the decision store hit its page budget, so the "
                    "approval and retirement counts are FLOORS. The table is "
                    "`request_id` HASH with no GSI, so a Scan is the only enumeration "
                    "available; see the decommission service for the bound and the "
                    "volume that justifies it.",
    )
    invocations_truncated: bool = Field(
        False,
        description="The per-model invocation grouping hit its row cap, so `in_use` is a "
                    "FLOOR: a model marked not-in-use may simply have fallen off the list.",
    )
    invocation_window_hours: Optional[int] = None
    invocation_source: Optional[str] = Field(
        default=None,
        description="WHICH predicate decided `in_use`. Published because the repo's two "
                    "available predicates disagree: CloudWatch list_metrics has a 14-day "
                    "horizon and reported 5 models, while the invocation log group's "
                    "120-day retention reported 9-10. The shorter one produces a false "
                    "all-clear on lifecycle risk.",
    )

    cached_age_seconds: Optional[int] = Field(
        default=None,
        description=(
            "How many seconds ago the reads behind this response actually ran. 0 means "
            "THIS request measured them. null means the age was not stamped at all -- "
            "UNKNOWN, and never to be read as 0, because 0 is the one value that claims "
            "'now'.\n\n"
            "WHY THIS FIELD EXISTS, measured 2026-11-12. The response is served from a "
            "600-second process cache. An operator recorded a real approval for "
            "amazon.nova-micro-v1:0 (HTTP 201 then 200, the request reading back "
            "`status: approved`), re-read this endpoint seconds later, saw `approved: "
            "false` and `in_use_unapproved: 9` unchanged, and CONCLUDED THE WRITE HAD "
            "FAILED. It had not -- recreating the container returned `approved: true` and "
            "`in_use_unapproved: 8`. Both the write path and the read path were correct; "
            "the response simply did not say it predated the action.\n\n"
            "A model DECISION write now invalidates this cache, so a non-zero age also "
            "means no model decision was recorded since that load. Scoped to ONE PROCESS: "
            "the cache is per worker (core/ttl_cache.py), so on a multi-worker deployment "
            "a sibling worker's write does not clear this one. The Dockerfile runs a "
            "single uvicorn worker today, which is what makes the guarantee hold in "
            "practice rather than in principle."
        ),
    )

    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = None

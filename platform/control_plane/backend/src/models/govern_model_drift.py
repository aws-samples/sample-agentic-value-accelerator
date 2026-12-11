"""Evaluation drift on the wire: one row per (model, metric set, judge) series.

THE WIRE FORMAT ITSELF REFUSES TO CARRY A ONE-POINT "DRIFT". `DriftComparisonOut`
constrains `observation_count` to `ge=2` and a validator rejects a baseline whose job
name equals the latest's, so a drift of 0.0 for a model evaluated once cannot be
serialised at all -- it raises `ValidationError` instead of rendering as "stable". That
is the point of putting the constraint here rather than relying on the service to behave:
a 0.0 under a Live badge for a model nobody re-checked is the single most misleading
number this feature could emit, and discipline is not a mechanism.

The complementary guard lives in `core.model_drift.drift_for_series`, which returns
`None` below two observations, so `ModelDriftRow.drift` is simply absent for the 21 of 24
series on the reference account that have one job. Two guards, two layers, and they fail
differently on purpose: one returns None, one raises. A second guard that also returned
None would absorb a mutation of the first and make its regression test unfailable.

WHY ROWS ARE KEYED BY (MODEL, METRIC SET) AND NOT BY MODEL. The account holds four metric
sets across two scales -- one of them scores `Robustness` at 14-20 while the others sit
in 0-1 -- and `nova-pro` and `claude-3-7-sonnet` each have four jobs split across two
sets. A per-model row would have to either pick a set silently or compare across them.

AND WHY THE JUDGE JOINED THAT KEY ON 2026-11-11. An LLM-as-a-judge score is produced by a
SECOND model, so a judge swap moves every metric independently of the model under test.
Until this change the row key was (model, metric set) and the judge was carried nowhere at
all, so a judge change was indistinguishable from model drift AND no caveat could mention
one. The live instance, measured by driving `GET /api/v1/govern/model-drift` and then
re-reading the judges off `bedrock:ListEvaluationJobs`:
`anthropic.claude-3-7-sonnet-20250219-v1:0` on metric set e8431d3f8f2b published
`quality_delta +0.0975` from a baseline it had graded ITSELF to a latest graded by
`amazon.nova-pro-v1:0`; holding the judge constant the same metric set gives -0.0027.
Every row therefore publishes `judge_key`, `judge_models` and `series_identity`, and
`DriftTotalsOut.judge_split_groups` counts the (model, metric set) groups that hold more
than one judge -- which is the size of the hole that was open.

Gated by tests/test_model_drift.py.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field, model_validator


class DriftThresholdsOut(BaseModel):
    """The drift policy, echoed so a verdict is auditable.

    `provenance` is REQUIRED reading for any surface rendering these. Nothing in the
    account derives a tolerable quality drop or a re-evaluation cadence; an operator
    chose them, and they must never be presented as a measurement.
    """

    quality_drop: float = Field(..., description="Quality fall that counts as a regression")
    safety_rise: float = Field(
        ..., description="Safety RISE that counts as a regression (safety is inverted)"
    )
    staleness_days: int = Field(..., description="Days after which a model is stale")
    record_ratio_tolerance: float = Field(
        ..., description="Fractional record-count difference two runs may have and still be compared"
    )
    min_span_hours: int = Field(
        ..., description="Minimum separation for two runs to be a trend rather than a parallel A/B"
    )
    provenance: str
    describe: str = Field(..., description="Human-readable one-liner echoed onto every row")


class EvalObservationOut(BaseModel):
    """One scored evaluation job as one point in a series."""

    job_name: str
    created_at: Optional[str] = Field(
        default=None, description="ISO8601 creationTime, or null when the job carried none"
    )
    records_scored: Optional[int] = Field(
        default=None,
        description="Records the job scored. Null means unknown, which makes the pair "
                    "incomparable -- it is not treated as a match.",
    )
    quality_mean: Optional[float] = Field(
        default=None,
        description="Mean of the higher-is-better metrics. Null when unreadable, NEVER 0.",
    )
    safety_mean: Optional[float] = Field(
        default=None,
        description="Mean of the lower-is-better metrics. Null when unreadable, never 0 -- "
                    "0 is the BEST value here, so a fabricated 0 reads as perfect safety.",
    )
    scale_exceeds_unit: bool = Field(
        False, description="True if any metric mean exceeds 1.0; do not render as a percentage"
    )


class MetricDriftOut(BaseModel):
    """One metric's change between baseline and latest."""

    metric: str = Field(..., description="Builtin.-stripped metric name")
    direction: str = Field(
        ..., description="higher_is_better | lower_is_better | unknown"
    )
    baseline_mean: Optional[float] = None
    latest_mean: Optional[float] = None
    delta: Optional[float] = Field(
        default=None, description="latest - baseline. Null when either mean is unreadable."
    )
    regressed: Optional[bool] = Field(
        default=None,
        description="Null means NOT JUDGED (undecidable pair, unknown direction, or a "
                    "missing mean). Never defaulted to false, which would read as 'fine'.",
    )
    threshold_applied: Optional[float] = Field(
        default=None, description="The policy threshold this metric was judged against, signed"
    )
    note: Optional[str] = None


class DriftComparisonOut(BaseModel):
    """Baseline vs latest for one (model, metric set).

    CANNOT BE CONSTRUCTED FOR A SINGLE OBSERVATION. `observation_count` is `ge=2` and the
    validator below rejects `baseline.job_name == latest.job_name`, so the structurally
    misleading case -- a model measured once, published as drift 0.0 -- raises rather than
    serialising.
    """

    baseline: EvalObservationOut = Field(
        ..., description="The EARLIEST scored job in this series, named and dated"
    )
    latest: EvalObservationOut = Field(..., description="The most recent scored job")
    observation_count: int = Field(
        ..., ge=2,
        description="Scored jobs in this series. Two is the minimum at which drift is a "
                    "concept at all; the constraint is enforced, not documented.",
    )
    span_hours: Optional[float] = None
    span_days: Optional[int] = Field(
        default=None, description="Whole days between baseline and latest"
    )

    quality_delta: Optional[float] = Field(
        default=None,
        description="latest - baseline on the quality mean. NEGATIVE is deterioration.",
    )
    safety_delta: Optional[float] = Field(
        default=None,
        description="latest - baseline on the safety mean. POSITIVE is deterioration, "
                    "because safety is inverted.",
    )
    quality_regressed: Optional[bool] = Field(
        default=None,
        description="Null when the pair is undecidable or a mean was unreadable. A false "
                    "here is a judgement; a null is the absence of one.",
    )
    safety_regressed: Optional[bool] = None
    per_metric: List[MetricDriftOut] = Field(default_factory=list)

    records_comparable: bool = Field(
        ..., description="True only when the two runs' record counts are within policy tolerance"
    )
    record_counts: List[int] = Field(
        default_factory=list, description="The two runs' scored-record counts, published beside the delta"
    )
    time_separated: bool = Field(
        ..., description="True only when the two runs are at least min_span_hours apart"
    )
    scale_exceeds_unit: bool = False
    caveats: List[str] = Field(
        default_factory=list,
        description="Why this pair is or is not judgeable, in full sentences. Non-empty "
                    "with status=measured is possible (e.g. an off-scale note).",
    )
    thresholds_applied: str = Field("", description="The policy this comparison was judged against")
    judge_models: List[str] = Field(
        default_factory=list,
        description="The evaluator model(s) that scored BOTH runs. Equal on the two runs "
                    "by construction -- `core.model_drift.compare` refuses a cross-judge "
                    "pair -- and published beside the delta so the method travels with "
                    "the number. EMPTY means neither run used an LLM-as-a-judge metric, "
                    "which is a measured state, not a missing read.",
    )

    @model_validator(mode="after")
    def _reject_self_comparison(self) -> "DriftComparisonOut":
        if self.baseline.job_name == self.latest.job_name:
            raise ValueError(
                "A drift comparison cannot have the same job as baseline and latest: "
                "that yields a delta of 0.0 for a model measured once, which reads as "
                "'stable' about something never re-evaluated."
            )
        return self


class StalenessOut(BaseModel):
    """Days since a model's most recent evaluation -- the half of drift that works with one job.

    This is the actionable number the user asked for. Drift needs two comparable runs and
    almost nothing has them; staleness needs one and so covers the whole population.
    """

    status: str = Field(
        ..., description="fresh | stale | never_evaluated | unknown_no_timestamp"
    )
    days_since_last_eval: Optional[int] = Field(
        default=None,
        description="Null for a model never evaluated and for a missing timestamp. NEVER "
                    "0 -- zero days would read as 'evaluated today'.",
    )
    last_eval_at: Optional[str] = None
    last_eval_job: Optional[str] = None
    horizon_days: int = Field(..., description="The POLICY horizon this was judged against")
    needs_evaluation: Optional[bool] = Field(
        default=None,
        description="True when policy says re-evaluate. A never-evaluated model is true; "
                    "only a missing timestamp is null.",
    )
    note: Optional[str] = None


class ModelDriftRow(BaseModel):
    """One (model, metric set) series: its drift if any, and the model's staleness."""

    model_config = {"protected_namespaces": ()}

    model_id: str = Field(..., description="core.model_id.canonical_model_id form")
    display_name: Optional[str] = None
    metric_set_key: Optional[str] = Field(
        default=None,
        description="Signature of the metric set this series measured; equals "
                    "EvalLeaderboardResponse.groups[].key. Null for a model with no "
                    "evaluation at all -- there is no set to name.",
    )
    judge_key: Optional[str] = Field(
        default=None,
        description="The JUDGE half of this series' identity: `<count>:<judge>+<judge>`, "
                    "or `0:` when neither run used an evaluator model. Null ONLY for a "
                    "model with no evaluation at all, exactly like `metric_set_key` -- so "
                    "`0:` (no judge, measured) and null (no series) stay distinguishable. "
                    "Two rows for one model and metric set that differ here are two "
                    "series ON PURPOSE: changing who grades a run moves every metric "
                    "independently of the model under test.",
    )
    judge_models: List[str] = Field(
        default_factory=list,
        description="The evaluator model(s) every observation in this series was scored "
                    "by, canonicalised and sorted. Empty when no judge was used.",
    )
    series_identity: Optional[str] = Field(
        default=None,
        description="The whole series identity in one readable sentence, e.g. 'metric set "
                    "e8431d3f8f2b, scored by amazon.nova-pro-v1:0'. Exists so a reader "
                    "can SEE that the series is judge-scoped and which judge it is, "
                    "without reassembling it from two keys. Null for a never-evaluated "
                    "model, which has no series.",
    )
    metric_names: List[str] = Field(default_factory=list)
    observation_count: int = Field(
        0, description="Scored jobs in this series. 0 or 1 means drift is UNKNOWN."
    )
    observations: List[EvalObservationOut] = Field(
        default_factory=list,
        description="Every point in the series, oldest first, so a reader can see the "
                    "trend rather than only its endpoints.",
    )

    drift_status: str = Field(
        ...,
        description="measured | undecidable | unknown_single_observation | "
                    "unknown_never_evaluated. The two unknowns are NOT zero drift.",
    )
    drift_status_reason: Optional[str] = None
    drift: Optional[DriftComparisonOut] = Field(
        default=None,
        description="Absent for every series with fewer than two scored jobs. There is "
                    "deliberately no zero-valued fallback: see the module docstring.",
    )
    staleness: StalenessOut

    #: From the onboarding spine when it answers. None = UNKNOWN, never False.
    in_use: Optional[bool] = Field(
        default=None,
        description="Is this model actually being invoked. Null means the invocation read "
                    "did not answer -- it does NOT mean 'not used'.",
    )
    invocations: Optional[int] = None
    lifecycle: Optional[str] = Field(
        default=None, description="Bedrock modelLifecycle.status, e.g. ACTIVE | LEGACY"
    )


class DriftTotalsOut(BaseModel):
    """Roll-up, with both denominators published.

    `quality_regressions` / `safety_regressions` ARE NULL WHEN NOTHING IS JUDGEABLE, and
    that is the most important field behaviour here. On the reference account
    `drift_measured` is 0, so a 0 in these fields would publish "no quality regressions,
    no safety regressions" over an estate where not one model has a comparable pair of
    evaluations. Null says nothing could be judged.
    """

    models_total: int = Field(..., description="Distinct models covered (a denominator)")
    series_total: int = Field(
        ..., description="(model, metric set) series covered -- differs from models_total"
    )
    drift_measured: int = 0
    drift_undecidable: int = Field(
        0, description=">= 2 observations that could not be compared; see each row's caveats"
    )
    drift_single_observation: int = Field(
        0, description="Exactly one observation. Drift UNKNOWN, not zero."
    )
    drift_never_evaluated: int = 0
    quality_regressions: Optional[int] = Field(
        default=None,
        description="Null when drift_measured is 0. A 0 here would be an all-clear over "
                    "zero measurements.",
    )
    safety_regressions: Optional[int] = Field(
        default=None, description="Null when drift_measured is 0, for the same reason."
    )
    models_fresh: int = 0
    models_stale: int = 0
    models_never_evaluated: int = 0
    models_staleness_unknown: int = 0
    judge_split_groups: int = Field(
        0,
        description="(model, metric set) groups holding MORE THAN ONE judge, and so more "
                    "than one series. THIS IS THE SIZE OF THE HOLE judge-scoping closed: "
                    "before 2026-11-11 each of these was a single pooled series whose "
                    "baseline-vs-latest could cross a judge change and publish it as "
                    "model drift. A non-zero value means `series_total` is HIGHER than it "
                    "would be under metric-set-only keying, and the extra rows are "
                    "single-observation ones -- a judge change splitting a pair, not new "
                    "evaluations appearing.",
    )


class ModelDriftResponse(BaseModel):
    """Evaluation drift and staleness across the governed model population."""

    model_config = {"protected_namespaces": ()}

    rows: List[ModelDriftRow] = Field(default_factory=list)
    totals: DriftTotalsOut
    thresholds: DriftThresholdsOut

    evals_measured: bool = Field(
        ..., description="Did the evaluation leaderboard answer. False makes every row UNKNOWN."
    )
    population_measured: bool = Field(
        ...,
        description="Did the onboarding spine answer. False means `rows` covers only "
                    "models with evaluation history and models_total is a FLOOR, not a count.",
    )
    population_source: str = Field(
        "", description="Which read produced the model population"
    )
    evaluated_at: str = Field(..., description="ISO8601 instant staleness was computed against")
    live: bool
    source: str
    note: Optional[str] = None

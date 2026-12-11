"""AWS Responsible-AI posture: the eight dimensions, each graded or explicitly excluded.

WHAT THIS SURFACE REPLACES
--------------------------
`/govern/safety`'s RAI Coverage Rubric graded TWO of the eight AWS Responsible-AI
dimensions and excluded the other six, honestly but unnecessarily: both graded dimensions
came from one input (per-agent Bedrock guardrail attachment) and the other six carried a
per-dimension "no AWS source" reason that was no longer true. The APIs exist - six
`GetGuardrail` policy members, a dedicated SageMaker bias API, a dedicated explainability
API, model cards, `bedrock:ListEvaluationJobs`, `bedrock:ListEnforcedGuardrailsConfiguration`
- and four more dimensions were already measured elsewhere in AVA and simply never joined.

This response is that join, made once, server-side, so there is one derivation of each
number rather than one per renderer.

THE TWO RULES THAT MAKE IT HONEST
---------------------------------
**1. Grading signals vs context signals.** A dimension collects several independent
measurements and they are not interchangeable. Only a signal whose denominator is a
population AVA independently enumerated, AND whose high numerator means the estate is
actually protected rather than merely configured, may move the grade (`grading: true`).
The rest are published with their real numbers and cannot. `core/rai_dimension_verdicts`
owns that ladder and its docstring gives the worked example: 7 of 7 guardrails configure
six harmful-content filters while 0 of 7 readable fleet agents have any guardrail
attached, and a mean over those two reports Safety at 50% on an estate where nothing
filters anything.

**2. Unmeasured is excluded from BOTH sides, never counted as a failure and never as a
pass.** Every count that could not be measured is `null`, never `0`. `0` is reserved for
measured-and-zero, which on most of these surfaces is the likeliest true answer - on the
reference account `ListModelCards`, `ListModelBiasJobDefinitions`,
`ListModelExplainabilityJobDefinitions` and `ListEnforcedGuardrailsConfiguration` all
answer with zero rows, and each of those is a real finding that must never read as a pass.

A job DEFINITION is not a measurement. `ListModelBiasJobDefinitions` returning rows means
bias monitoring is CONFIGURED; only a monitoring EXECUTION means it ran. Definitions are
therefore context signals and executions are the grading signal, structurally - not by
convention - so the existence-as-coverage conflation removed from eight auto-detection
probes in this repo cannot be reintroduced here.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field


class RaiSignalOut(BaseModel):
    """One independent measurement contributing to (or merely informing) a dimension."""

    id: str = Field(..., description="Stable slug, e.g. 'agent-guardrail-attachment'")
    label: str
    api: str = Field(
        ...,
        description="The AWS API(s) or AVA endpoint that produced this signal, verbatim",
    )
    grading: bool = Field(
        ...,
        description=(
            "True only for a signal allowed to move the grade: its denominator is a "
            "population AVA enumerated AND a high numerator means the estate is actually "
            "protected. False means CONTEXT - published with real numbers, never graded."
        ),
    )
    measured: bool = Field(
        ..., description="The read answered AND the population is non-empty"
    )
    numerator: Optional[int] = Field(
        default=None,
        description="None when unmeasured. NEVER 0 for an unanswered read.",
    )
    denominator: Optional[int] = Field(
        default=None,
        description=(
            "None when unmeasured. 0 means the population is empty, which makes the "
            "signal UNMEASURED rather than 0% - `0/0` is undefined, not zero."
        ),
    )
    share_pct: Optional[float] = Field(
        default=None, description="numerator/denominator * 100. None when unmeasured."
    )
    unmeasured_count: Optional[int] = Field(
        default=0,
        description=(
            "Resources excluded from BOTH numerator and denominator because their state "
            "could not be read. Never folded into either side. 0 is a MEASURED claim - "
            "nothing was excluded. null means the exclusion count is ITSELF unknown "
            "because the walk failed before it learned how many resources existed; "
            "publishing 0 there would assert 'nothing was excluded' at the moment "
            "nothing was read."
        ),
    )
    detail: str = Field(..., description="One sentence naming which question the numbers answered")
    unmeasured_reason: Optional[str] = Field(
        default=None, description="Why this signal is unmeasured (masked). None when measured."
    )


class RaiDimensionOut(BaseModel):
    """One AWS Responsible-AI dimension: graded from its grading signals, or excluded."""

    id: str = Field(
        ...,
        description=(
            "fairness | explainability | privacy-security | safety | controllability | "
            "veracity-robustness | governance | transparency"
        ),
    )
    name: str
    measured: bool = Field(
        ...,
        description=(
            "At least one GRADING signal answered. False means the dimension is excluded "
            "from the numerator AND the denominator of the score - not graded, not zeroed."
        ),
    )
    coverage_pct: Optional[float] = Field(
        default=None,
        description="Mean of the measured grading signals' shares. None when unmeasured.",
    )
    grade: Optional[str] = Field(
        default=None, description="strong (>=80) | partial (>=50) | gap (<50). None when unmeasured."
    )
    signals: List[RaiSignalOut] = Field(default_factory=list)
    grading_measured: int = Field(0, description="Grading signals that answered")
    grading_total: int = Field(0, description="Grading signals attempted")
    context_measured: int = Field(0, description="Context signals that answered")
    context_total: int = Field(0, description="Context signals attempted")
    verdict: str = Field(..., description="Kind from the shared ladder in core.rai_dimension_verdicts")
    outcome: str = Field(..., description="pass | fail | partial — the vocabulary core.guardrail_coverage owns")
    confidence: float = Field(..., description="How much of the verdict to believe, 0..1")
    evidence: str = Field(..., description="One sentence naming which question the numbers answered")
    unmeasured_reason: Optional[str] = Field(
        default=None,
        description=(
            "Why this dimension is excluded, and whether an AWS API could close it. "
            "Required whenever `measured` is False."
        ),
    )


class RaiScoreBasisOut(BaseModel):
    """The denominator, travelling with the number.

    A consumer MUST render `dimensions_measured` / `dimensions_total` beside the score.
    A score averaged over two measured dimensions out of eight is not the same claim as
    one averaged over eight, and once the number is rounded there is no way to tell them
    apart. Same contract as `governanceSourceLiveness.ScoreBasis`.
    """

    dimensions_measured: int
    dimensions_total: int
    measured_ids: List[str] = Field(default_factory=list)
    excluded_ids: List[str] = Field(default_factory=list)
    fabricated: bool = Field(
        False,
        description=(
            "True when NOTHING was measured, so `score_pct` is null and there is no "
            "number to render. Never render a score under a Live badge with this set."
        ),
    )


class RaiEvalMetricCoverage(BaseModel):
    """Which Bedrock builtin evaluation metrics exist, enumerated rather than assumed.

    CONTEXT, never grading, and the reason is structural: the denominator is "models the
    customer chose to evaluate", a population selected by their own evaluation activity
    rather than by the governed estate. Measured on the reference account, 23 of 23
    evaluated models carry a harm metric - a ratio that cannot go low, because a model
    only enters the denominator by being evaluated at all.

    Only COMPLETED jobs contribute. A Stopped or Failed job is not evidence that anything
    was evaluated, and two of the 35 jobs on the reference account are Stopped.
    """

    jobs_total: Optional[int] = Field(
        default=None, description="Evaluation jobs listed. None when ListEvaluationJobs failed."
    )
    jobs_completed: Optional[int] = Field(default=None, description="Jobs with status Completed")
    jobs_described: int = Field(
        0, description="Completed jobs whose GetEvaluationJob answered (the metric-name source)"
    )
    jobs_unmeasured: int = Field(
        0, description="Completed jobs skipped for the cap/budget or whose describe failed"
    )
    metrics_available: List[str] = Field(
        default_factory=list,
        description="Distinct Builtin.* metric names requested across COMPLETED jobs, sorted",
    )
    models_evaluated: Optional[int] = Field(
        default=None, description="Distinct model identifiers with >=1 completed job"
    )


class RaiPostureResponse(BaseModel):
    """The eight dimensions, the score, and an honest account of what answered.

    `live` is a FLOOR, not a completeness claim: True when at least one of the independent
    sources answered. That is the semantics `ConnectorCensus` (multicloud_connector_service)
    and `AgentCorePostureResponse.categories_measured` settled on for the same shape of
    problem - a single boolean over several independent reads lets one success badge the
    whole panel while the failures vanish into the OR.

    So the envelope COUNTS its sources, and a consumer must render `sources_measured` /
    `sources_total` beside any badge derived from `live`.
    """

    region: str = Field(
        ...,
        description=(
            "The GOVERNED region read (tier 2 via core.region_config.get_governed_regions()[0]), "
            "not the control-plane region. A Bedrock or SageMaker call against the wrong "
            "region answers 200 with that region's smaller inventory rather than raising, "
            "so the region actually read is published here."
        ),
    )
    dimensions: List[RaiDimensionOut] = Field(default_factory=list)
    score_pct: Optional[float] = Field(
        default=None,
        description=(
            "Mean of the MEASURED dimensions' coverage shares. None when nothing was "
            "measured - there is deliberately no fallback denominator."
        ),
    )
    basis: RaiScoreBasisOut
    eval_metrics: RaiEvalMetricCoverage = Field(default_factory=RaiEvalMetricCoverage)

    # ── Honest-degrade envelope ─────────────────────────────────────────────────
    live: bool = Field(..., description="FLOOR: at least one source answered. NOT completeness.")
    sources_measured: int = Field(0, description="Independent sources that answered")
    sources_total: int = Field(0, description="Independent sources attempted")
    source: str
    note: Optional[str] = None

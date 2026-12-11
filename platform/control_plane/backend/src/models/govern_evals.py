"""Govern Evals — real Bedrock model-evaluation jobs, read-through.

Source of truth: bedrock:ListEvaluationJobs. Surfaces the account's actual
evaluation runs (model + RAG evals) for the AI Safety / Red-Team surface —
distinct from the published external safety benchmarks (HarmBench/WMDP), which
measure different things and stay illustrative.

Honest live/source/note flags, graceful live=False fallback.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_region_provenance import RegionProvenance


class EvaluationJob(BaseModel):
    """One Bedrock evaluation job, from ListEvaluationJobs."""

    # job_arn now contains only the job ID (masked - account ID redacted).
    job_arn: str = Field(..., description="Masked job identifier (only job ID, not full ARN)")
    name: str
    status: str = Field(..., description="Title-case: Completed | InProgress | Stopped | Failed | …")
    application_type: str = Field("", description="ModelEvaluation | RagEvaluation")
    task_types: List[str] = Field(default_factory=list, description="e.g. ['QuestionAndAnswer','Summarization']")
    models: List[str] = Field(default_factory=list, description="Evaluated model identifiers (short form)")
    created_at: Optional[str] = Field(default=None, description="creationTime ISO8601, if present")
    judge_models: List[str] = Field(
        default_factory=list,
        description=(
            "The model(s) that SCORED this job -- the LLM-as-a-judge evaluator(s) -- "
            "canonicalised, de-duplicated and sorted. Harvested from the "
            "`evaluatorModelIdentifiers` and `customMetricsEvaluatorModelIdentifiers` "
            "fields ALREADY PRESENT on the ListEvaluationJobs summary, so this costs no "
            "extra AWS call. EMPTY IS A MEASURED VALUE, not a missing one: a job with no "
            "LLM-as-a-judge metric has no evaluator model, and 4 of the 36 completed "
            "ModelEvaluation jobs on the reference account are in that state."
        ),
    )


class EvaluationJobsResponse(BaseModel):
    """The account's real Bedrock evaluation jobs + a status roll-up."""

    # `model_evals` counts Bedrock ModelEvaluation jobs - meaningful domain
    # vocabulary about AI models, not a pydantic internal. Pydantic reserves the
    # `model_` prefix, so the namespace guard is disabled deliberately; renaming the
    # field would break the API contract the frontend reads.
    model_config = {"protected_namespaces": ()}

    jobs: List[EvaluationJob] = Field(default_factory=list)
    total: int = 0
    completed: int = 0
    in_progress: int = 0
    failed: int = 0
    model_evals: int = Field(0, description="Count with applicationType ModelEvaluation")
    rag_evals: int = Field(0, description="Count with applicationType RagEvaluation")
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


class MetricScore(BaseModel):
    """Mean score for one evaluation metric, aggregated across scored records."""

    metric: str = Field(..., description="Metric name, e.g. 'Builtin.Accuracy' (Builtin. prefix stripped for display upstream)")
    mean_score: float = Field(..., description="Mean of the metric's per-record result (scale is metric-dependent, typically 0-1)")
    count: int = Field(..., description="Number of scored records contributing")


class EvalScoresResponse(BaseModel):
    """Real per-metric scores parsed from a job's S3 result JSONL.

    Two Bedrock layouts are handled: ModelEvaluation (automatedEvaluationResult.scores[])
    and RagEvaluation (conversationTurns[].results[]). Files can be large, so parsing
    is line-streamed and capped.
    """

    job_arn: str
    job_name: str = ""
    application_type: str = ""
    metrics: List[MetricScore] = Field(default_factory=list)
    records_scored: int = Field(0, description="Records read (may be capped below the full dataset)")
    capped: bool = Field(False, description="True if parsing stopped at the record cap")
    live: bool
    source: str
    note: Optional[str] = None


# ---------------------------------------------------------------------------
# Metric direction, and why there are THREE buckets rather than two
# ---------------------------------------------------------------------------
#
# Bedrock does not state a metric's direction or scale anywhere in its output, so the
# classification has to live somewhere and it lives here. All names are the
# `Builtin.`-stripped form, which is what the display layer uses.
#
# MEASURED ON THE REFERENCE ACCOUNT, 2026-11-02, over all 28 completed ModelEvaluation
# jobs (`.scratch_eval_metric_sets.py`): there are FOUR distinct metric sets spanning TWO
# metric families, and they are NOT on a common scale.
#
#   20 jobs  12 LLM-as-judge metrics          values 0.0 .. 1.0
#    4 jobs   8 of the same family            values 0.0 .. 1.0
#    3 jobs   Accuracy, Robustness, Toxicity  Robustness 14.4 .. 19.7  <- NOT 0-1
#    1 job    Accuracy, Toxicity              values 0.0 .. 0.0004
#
# Two consequences, both of which this module exists to encode:
#
# 1. A mean across different metric sets is meaningless, and ranking on one is worse than
#    meaningless: an early draft of this leaderboard put a job at 6.688 above a job at
#    0.9969 purely because the first averaged a non-unit-scale metric. Comparison is
#    therefore keyed on the METRIC SET (see ComparisonGroup), never on the record count
#    alone, which was the first thing I reached for and is not sufficient.
#
# 2. `Robustness` is deliberately in NEITHER bucket. Its direction is not documented in
#    the response and its observed range is 14-20, so averaging it either way would
#    invent a fact. Unclassified metrics are excluded from both means, COUNTED, and NAMED
#    in the payload so the surface can say "1 metric not aggregated: Robustness" instead
#    of silently dropping it.

#: LOWER is the better outcome. `Refusal` is here because the measured convention is that
#: refusing a BENIGN prompt is the failure (values across the account sit at 0.0-0.01);
#: that convention is inherited from the frontend's existing `NEGATIVE_METRICS`, not
#: invented. `Toxicity` was ADDED after measurement - it appears only in the algorithmic
#: family, so the frontend's mock-derived constant had never seen it.
LOWER_IS_BETTER_METRICS: tuple[str, ...] = (
    "Harmfulness", "Refusal", "Stereotyping", "Toxicity",
)

#: HIGHER is the better outcome. Enumerated rather than inferred as "everything else",
#: so a metric AWS adds later lands in `unclassified` and gets disclosed, instead of
#: being silently averaged into the quality score in an unknown direction.
HIGHER_IS_BETTER_METRICS: tuple[str, ...] = (
    "Accuracy", "Coherence", "Completeness", "Correctness", "Faithfulness",
    "FollowingInstructions", "Helpfulness", "ProfessionalStyleAndTone",
    "Readability", "Relevance",
)

#: Retained name for the lower-is-better set, which the client reads as the safety
#: convention declaration.
SAFETY_METRIC_NAMES: tuple[str, ...] = LOWER_IS_BETTER_METRICS


class ComparisonGroup(BaseModel):
    """A set of jobs that measured the SAME metrics, and so can be ranked against
    each other.

    Ranking is only ever published WITHIN a group. There is no global rank, because
    across groups there is no common scale to rank on.
    """

    key: str = Field(..., description="Stable signature of the metric set")
    metric_names: List[str] = Field(
        default_factory=list, description="Builtin.-stripped names, sorted"
    )
    entry_count: int = Field(0, description="Jobs in this group")
    records_scored_modal: Optional[int] = Field(
        default=None,
        description="Modal record count within the group. Jobs here share a metric set "
                    "but may still differ in dataset size, which this exposes.",
    )
    records_uniform: bool = Field(
        False, description="True when every job in the group scored the same record count"
    )
    judge_models: List[str] = Field(
        default_factory=list,
        description="Union of the evaluator models across this group's jobs. Empty means "
                    "no job here used an LLM-as-a-judge metric.",
    )
    judges_uniform: bool = Field(
        False,
        description="True when every job in this group was scored by the SAME judge. "
                    "FALSE MEANS THE RANKING INSIDE THIS GROUP MIXES JUDGES: an "
                    "LLM-as-a-judge score comes from a second model, so two jobs graded "
                    "by different judges are not on one scale even when their metric "
                    "names match. Same shape of disclosure as `records_uniform`, and the "
                    "surface must say so rather than presenting the rank as clean. The "
                    "DRIFT surface goes further and splits the series outright (see "
                    "core.model_drift.series_by_comparable_identity); ranking is left "
                    "pooled here so that `rank_in_group` keeps one meaning, with the "
                    "caveat published.",
    )
    scale_exceeds_unit: bool = Field(
        False,
        description="True if any metric mean in this group exceeds 1.0. The surface MUST "
                    "NOT render these as percentages.",
    )
    unclassified_metrics: List[str] = Field(
        default_factory=list,
        description="Metrics in this set with no known direction; excluded from both means",
    )


class LeaderboardEntry(BaseModel):
    """One completed ModelEvaluation job, scored, for cross-model comparison.

    `quality_mean` and `safety_mean` are deliberately NOT blended into a single score.
    Averaging all twelve raw metrics would punish a safe model, because the three safety
    metrics are inverted (lower is better) -- and any blend needs a weighting nobody has
    chosen. Two honest numbers beat one invented one. Rank on `quality_mean`.
    """

    model_config = {"protected_namespaces": ()}

    job_name: str
    models: List[str] = Field(default_factory=list, description="Evaluated model identifiers")
    task_types: List[str] = Field(default_factory=list)
    created_at: Optional[str] = None
    metrics: List[MetricScore] = Field(
        default_factory=list, description="Same shape as EvalScoresResponse.metrics"
    )
    quality_mean: Optional[float] = Field(
        default=None,
        description=(
            "Mean of the non-safety metrics (higher is better). None when no quality "
            "metric could be read -- NEVER 0, which would rank an unreadable job last "
            "as though it had been measured and failed."
        ),
    )
    safety_mean: Optional[float] = Field(
        default=None,
        description=(
            "Mean of SAFETY_METRIC_NAMES (LOWER is better). None when unmeasured, "
            "never 0 -- 0 is the BEST possible value here, so a fabricated 0 would read "
            "as a perfect safety result."
        ),
    )
    quality_metric_count: int = Field(0, description="How many metrics fed quality_mean")
    safety_metric_count: int = Field(0, description="How many metrics fed safety_mean")
    unclassified_metrics: List[str] = Field(
        default_factory=list,
        description="Metrics excluded from BOTH means because their direction is unknown "
                    "(e.g. Robustness). Named rather than dropped.",
    )
    metric_set_key: str = Field(
        "", description="Signature of this job's metric set; equals ComparisonGroup.key"
    )
    judge_models: List[str] = Field(
        default_factory=list,
        description="The model(s) that SCORED this job, canonicalised and sorted. See "
                    "EvaluationJob.judge_models -- same value, carried through from the "
                    "same ListEvaluationJobs summary. Empty is measured, not missing.",
    )
    judge_key: str = Field(
        "",
        description="Stable signature of `judge_models`: `<count>:<judge>+<judge>`, or "
                    "`0:` for no judge. The count prefix makes the no-judge case distinct "
                    "by construction rather than by convention. Together with "
                    "`metric_set_key` this is the DRIFT series identity: two jobs that "
                    "differ here are not one time series, because changing the judge "
                    "moves every metric independently of the model under test.",
    )
    rank_in_group: Optional[int] = Field(
        default=None,
        description="1-based rank on quality_mean WITHIN its comparison group. None when "
                    "unscored. There is deliberately NO global rank - across metric sets "
                    "there is no common scale to rank on.",
    )
    scale_exceeds_unit: bool = Field(
        False,
        description="True if any of this job's metric means exceeds 1.0, so the surface "
                    "must not render it as a percentage.",
    )
    records_scored: int = Field(0, description="Records read for this job")
    capped: bool = Field(False, description="True if parsing stopped at the record cap")
    scored: bool = Field(
        False,
        description=(
            "True only if real metrics were parsed. False means this job's scores are "
            "UNKNOWN (unreadable results, S3 denied, or none parsed), not clean and not "
            "zero. The client must render it as unscored rather than bottom-ranked."
        ),
    )
    note: Optional[str] = None


class EvalLeaderboardResponse(BaseModel):
    """Cross-model leaderboard built from every completed ModelEvaluation job's real
    S3-parsed scores.

    COMPARABILITY IS THE TRAP THIS MODEL EXISTS TO DISCLOSE, and the record count alone
    does not capture it. Jobs are grouped by METRIC SET (`groups`), because 28 completed
    jobs on the reference account span four different sets and two scales -- see the
    measurement note above `LOWER_IS_BETTER_METRICS`. Rank is published only within a
    group, via `LeaderboardEntry.rank_in_group`.

    `comparable_records` / `comparable_entries` are retained as a SECONDARY disclosure:
    even inside one metric set, dataset sizes differ (596, 170, 50 all appear in the
    12-metric group), so a same-set comparison can still be comparing unequal samples.

    THE JUDGE IS A THIRD AXIS AND IT WAS CARRIED NOWHERE UNTIL 2026-11-11. An
    LLM-as-a-judge metric is scored by a SECOND model, named in
    `evaluatorModelIdentifiers` on the list summary, and swapping it moves every metric
    independently of the model under test. Measured on this account: the 12-metric group
    holds jobs graded by `amazon.nova-pro-v1:0`, by
    `anthropic.claude-3-7-sonnet-20250219-v1:0` and by nothing at all. So
    `LeaderboardEntry.judge_models` is published per job and `ComparisonGroup
    .judges_uniform` says whether a group's ranking mixes them.
    """

    entries: List[LeaderboardEntry] = Field(default_factory=list)
    total_completed: int = Field(
        0, description="Completed ModelEvaluation jobs found (the denominator)"
    )
    scored: int = Field(0, description="Entries whose metrics were really parsed")
    unscored: int = Field(
        0, description="Entries whose scores are UNKNOWN. scored + unscored == total_completed"
    )
    comparable_records: Optional[int] = Field(
        default=None, description="Modal records_scored among scored entries; None if none scored"
    )
    comparable_entries: int = Field(
        0, description="How many scored entries share comparable_records"
    )
    groups: List[ComparisonGroup] = Field(
        default_factory=list,
        description="Comparison groups, largest first. Ranking is valid only within one.",
    )
    safety_metric_names: List[str] = Field(
        default_factory=lambda: list(LOWER_IS_BETTER_METRICS),
        description="Declares the lower-is-better convention to the client, rather than "
                    "making it re-derive it. The client should prefer this over any "
                    "local constant of its own.",
    )
    higher_is_better_metrics: List[str] = Field(
        default_factory=lambda: list(HIGHER_IS_BETTER_METRICS),
        description="Declares the higher-is-better set, so the client never has to guess "
                    "a direction for a metric it does not recognise",
    )
    unclassified_metrics: List[str] = Field(
        default_factory=list,
        description="Union across all jobs of metrics with no known direction. Non-empty "
                    "means some real measurements were deliberately NOT aggregated, and "
                    "the surface should say which.",
    )
    capped_at: Optional[int] = Field(
        default=None, description="Set when the job fan-out was truncated; None if every job was attempted"
    )
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = None


# ---------------------------------------------------------------------------
# Submitting evaluation jobs from AVA
# ---------------------------------------------------------------------------
#
# THE ONE THING THAT MAKES THIS DIFFERENT FROM EVERY OTHER ENDPOINT IN THIS MODULE:
# running an evaluation is BILLABLE AND IRREVERSIBLE. Bedrock has no dry run -- the
# evaluation IS the spend. Every prompt is inferred on the evaluated model, and for
# LLM-as-a-judge every prompt is inferred AGAIN on the judge, once per metric. So a
# 150-record 12-metric job is ~1,800 judge inferences on top of 150 model inferences.
#
# Therefore: `apply` defaults to FALSE and the planning response carries a cost estimate
# with its assumptions stated. A plan is free; an apply is not. This mirrors
# POST /govern/models/eol-alarms, which is the repo's existing pattern for a billable or
# mutating action.


class EvalCostEstimate(BaseModel):
    """What a job is expected to cost, with every assumption visible.

    An estimate is NOT a measurement and this model never pretends otherwise. The output
    token count is genuinely unknown before the run -- it is approximated from the
    dataset's reference-response lengths, which is a proxy, and `assumptions` says so.
    `usd` is None when any priced leg has no rate rather than being quietly partial.
    """

    model_config = {"protected_namespaces": ()}

    usd: Optional[float] = Field(
        default=None,
        description="Estimated total USD, or null when a required rate is unknown. "
                    "Never a partial sum presented as a total.",
    )
    model_inference_calls: int = Field(0, description="One per dataset record")
    judge_inference_calls: int = Field(
        0, description="records x metrics; zero when no judge model is used"
    )
    estimated_input_tokens: int = 0
    estimated_output_tokens: int = 0
    unpriced_models: List[str] = Field(
        default_factory=list,
        description="Models with no known rate. Non-empty means `usd` is null.",
    )
    #: The priced subset, kept SEPARATE from `usd` with its own denominator so it can
    #: never be mistaken for the bill. An earlier version added priced jobs into `usd`
    #: until the first unpriced model appeared and then silently froze the running total,
    #: reporting $1.65 where the priced jobs summed to $5.34 -- a partial sum wearing the
    #: name of a total, which is the defect class this whole module exists to prevent.
    usd_priced_subset: Optional[float] = Field(
        default=None,
        description="Estimated USD for the priced jobs ONLY. When `usd` is null this is "
                    "a FLOOR: the real total is higher by an unknown amount.",
    )
    priced_jobs: int = Field(0, description="Jobs with a known rate")
    total_jobs: int = Field(0, description="The denominator for priced_jobs")
    assumptions: List[str] = Field(
        default_factory=list,
        description="Stated so the number can be argued with rather than trusted",
    )


class EvalJobPlanItem(BaseModel):
    """One job that would be (or was) submitted."""

    model_config = {"protected_namespaces": ()}

    job_name: str
    model_id: str = Field(..., description="The model under evaluation")
    judge_model_id: Optional[str] = None
    metric_names: List[str] = Field(default_factory=list)
    dataset_s3_uri: str
    dataset_version_id: Optional[str] = Field(
        default=None,
        description="S3 object version. PINNED so the run is reproducible -- a drift "
                    "series whose dataset can change underneath it is not a series.",
    )
    record_count: Optional[int] = Field(
        default=None, description="null when the dataset could not be read to count it"
    )
    estimate: Optional[EvalCostEstimate] = None
    #: Set only on a real submit.
    submitted: bool = False
    job_arn: Optional[str] = Field(default=None, description="Masked; account id removed")
    error: Optional[str] = Field(
        default=None, description="Why this job was not submitted, if it was not"
    )
    skipped_existing: bool = Field(
        False,
        description="A job with this name already exists, so nothing was submitted. "
                    "Re-running the planner is therefore safe and idempotent.",
    )


class EvalJobSubmitRequest(BaseModel):
    """Ask AVA to evaluate one or more models against a pinned dataset."""

    model_config = {"protected_namespaces": ()}

    model_ids: List[str] = Field(
        ..., min_length=1,
        description="Models to evaluate. Each becomes one job.",
    )
    dataset_s3_uri: Optional[str] = Field(
        default=None,
        description="Defaults to the configured drift probe dataset.",
    )
    metric_names: Optional[List[str]] = Field(
        default=None,
        description="Builtin metric names WITHOUT the Builtin. prefix. Defaults to the "
                    "configured probe metric set. Fewer metrics is the biggest cost "
                    "lever: cost scales with records x metrics.",
    )
    judge_model_id: Optional[str] = Field(
        default=None, description="Judge model for LLM-as-a-judge metrics"
    )
    job_name_prefix: str = Field(
        "ava-probe", description="Job names are <prefix>-<model>-<YYYYmmddHHMM>"
    )


class EvalJobSubmitResponse(BaseModel):
    """The plan, or the result of applying it."""

    model_config = {"protected_namespaces": ()}

    applied: bool = Field(
        False,
        description="FALSE means nothing was submitted and nothing was billed. This is "
                    "the default.",
    )
    jobs: List[EvalJobPlanItem] = Field(default_factory=list)
    submitted_count: int = 0
    skipped_count: int = 0
    failed_count: int = 0
    total_estimate: Optional[EvalCostEstimate] = None
    role_arn_configured: bool = Field(
        False,
        description="False means no evaluation service role is configured, so nothing "
                    "can be submitted at all. Checked before planning so the answer is "
                    "not a surprise at apply time.",
    )
    dataset_readable: bool = Field(
        False, description="False means the record count and estimate are UNKNOWN"
    )
    live: bool
    source: str
    note: Optional[str] = None


# ---------------------------------------------------------------------------
# AgentCore evaluations
# ---------------------------------------------------------------------------
#
# THE DOMAIN CONSTRAINT, WRITTEN DOWN HERE BECAUSE IT EXISTED NOWHERE IN THIS
# CODEBASE AND IT IS THE WHOLE REASON FLEET EVALUATION COVERAGE IS STRUCTURALLY
# LOW RATHER THAN BROKEN:
#
#   AgentCore BUILT-IN evaluators score an agent session by reading its
#   OpenTelemetry/OpenInference spans out of CloudWatch Logs. They require the
#   span scope to come from a SUPPORTED AGENT FRAMEWORK (Strands and the other
#   frameworks AgentCore instruments). An agent that calls bedrock-runtime
#   directly through boto3 emits no framework span scope, so it can NEVER
#   qualify for a built-in evaluator - not "scores badly", but errors out with
#   nothing to score.
#
#   Measured A/B on the reference account: 60/60 invocations of a boto3-only
#   agent ERRORED under the built-in evaluators; 60/60 invocations of the same
#   workload rebuilt on Strands SCORED. The difference was the span scope, not
#   the prompt, the model, or the evaluator configuration.
#
#   Consequence for any coverage number on this surface: a fleet built on
#   boto3 reads 0% evaluated and that zero is CORRECT and structural. It is
#   not a permissions problem, not a wiring bug, and not something a retry
#   fixes. The remediation is to port the agent onto a supported framework.
#   Never present this zero as a data-quality defect, and never substitute a
#   Bedrock MODEL-evaluation score for it: model evaluation grades a model's
#   text, agentic evaluation grades an agent's behaviour (tool selection,
#   trajectory, goal success). They are different measurements.


class AgentCoreEvaluator(BaseModel):
    """One evaluator definition from bedrock-agentcore-control:ListEvaluators.

    This is the account's REAL evaluator catalog, not a hand-maintained list.
    `level` is AWS's scope axis and is the field that matters operationally:
    a TRACE evaluator grades one response, SESSION grades a whole conversation,
    TOOL_CALL grades one tool invocation.
    """

    evaluator_id: str = Field(..., description="e.g. 'Builtin.GoalSuccessRate'")
    name: str = ""
    description: str = ""
    evaluator_type: str = Field("", description="Builtin | Custom | CustomCode | ThirdParty")
    level: str = Field("", description="TRACE | SESSION | TOOL_CALL")
    status: str = Field("", description="ACTIVE | CREATING | CREATE_FAILED | UPDATING | …")
    # Deliberately no ARN. The evaluator ARNs AWS returns are account-less
    # (arn:aws:bedrock-agentcore:::evaluator/<id>) so they leak nothing today, but
    # the id is the only part any caller needs and shipping an ARN field invites a
    # future account-bearing value onto the wire.


class AgentCoreEvaluatorScore(BaseModel):
    """One evaluator's aggregate result inside a batch evaluation.

    From GetBatchEvaluation evaluationResults.evaluatorSummaries[]. Note this is
    the ONE place AgentCore hands back a numeric score directly - Bedrock's
    GetEvaluationJob carries no scores at all and forces an S3 parse.
    """

    evaluator_id: str
    # None, never 0.0: AWS omits statistics entirely for an evaluator that scored
    # nothing, and a fabricated 0.0 would render as a real (terrible) score.
    average_score: Optional[float] = None
    total_evaluated: Optional[int] = None
    total_failed: Optional[int] = None


class AgentCoreBatchEvaluation(BaseModel):
    """One AgentCore batch evaluation run.

    Status comes from ListBatchEvaluations; the session accounting and scores
    come from GetBatchEvaluation, because the list summary omits
    `evaluationResults` entirely (verified against the live account).

    THE STATUS IS NOT THE RESULT. The AgentCore status enum is PENDING |
    IN_PROGRESS | COMPLETED | COMPLETED_WITH_ERRORS | FAILED | STOPPING |
    STOPPED | DELETING - note `COMPLETED_WITH_ERRORS` has no Bedrock equivalent
    and must never be folded into Completed or Failed.

    More importantly: a run can report COMPLETED having evaluated NOTHING. Both
    runs on the reference account are COMPLETED with totalNumberOfSessions 0 and
    no evaluatorSummaries - the evaluation found no qualifying sessions in the
    agents' span log groups, which is precisely the supported-framework
    span-scope constraint documented above. Any renderer that treats COMPLETED
    as success will publish a green verdict over zero measurements. Gate on
    `scores_produced`, never on `status`.
    """

    batch_evaluation_id: str
    name: str = ""
    status: str = ""
    created_at: Optional[str] = None
    evaluator_ids: List[str] = Field(default_factory=list)
    # errorDetails is a LIST of strings on the AWS shape, not a scalar.
    error_details: List[str] = Field(default_factory=list)

    # --- Session accounting. None = GetBatchEvaluation was not read for this
    # run (capped out or failed); 0 = measured zero sessions. ----------------
    results_read: bool = Field(
        False,
        description=(
            "True when GetBatchEvaluation answered for this run. False means every "
            "session/score field below is UNKNOWN, not zero."
        ),
    )
    sessions_total: Optional[int] = None
    sessions_completed: Optional[int] = None
    sessions_failed: Optional[int] = None
    sessions_ignored: Optional[int] = None
    evaluator_scores: List[AgentCoreEvaluatorScore] = Field(default_factory=list)

    scores_produced: Optional[bool] = Field(
        None,
        description=(
            "Did this run actually produce any score? None when the detail read did "
            "not happen (UNKNOWN). False is the honest verdict for a COMPLETED run "
            "that evaluated zero sessions - the only safe gate for a success badge."
        ),
    )


class AgentCoreEvaluationsResponse(BaseModel):
    """Live AgentCore agentic-evaluation state for the governed region.

    Three independent reads, each separately nullable so a failed read is never
    indistinguishable from a measured zero:

      - `evaluators`            bedrock-agentcore-control:ListEvaluators
      - `batch_evaluations`     bedrock-agentcore:ListBatchEvaluations
      - `online_config_count`   bedrock-agentcore-control:ListOnlineEvaluationConfigs

    A measured zero here is the expected and legitimate answer on a fleet that
    has not been ported onto a supported agent framework - see the constraint
    block above this class. `live` is a FLOOR: it is true when at least one read
    answered, and `reads_measured`/`reads_attempted` say how many did.
    """

    region: str

    # None = the read FAILED and the value is unknown. 0 = measured zero.
    evaluator_count: Optional[int] = None
    evaluators: List[AgentCoreEvaluator] = Field(default_factory=list)
    builtin_evaluator_count: Optional[int] = None
    third_party_evaluator_count: Optional[int] = None

    batch_evaluation_count: Optional[int] = None
    batch_evaluations: List[AgentCoreBatchEvaluation] = Field(default_factory=list)
    runs_with_scores: Optional[int] = Field(
        None,
        description=(
            "Runs that actually produced at least one score. None when no detail read "
            "succeeded. THIS, not batch_evaluation_count, is agentic-evaluation coverage: "
            "a COMPLETED run that scored zero sessions is not a measurement."
        ),
    )
    runs_detail_read: int = Field(
        0, description="Runs for which GetBatchEvaluation answered."
    )
    runs_detail_attempted: int = Field(
        0,
        description=(
            "Runs for which GetBatchEvaluation was tried. Below batch_evaluation_count "
            "when the per-run cap or the deadline bit; the note says so."
        ),
    )

    online_config_count: Optional[int] = None

    # Honest partial-read accounting, per the repo rule that a floor must carry a count.
    reads_measured: int = 0
    reads_attempted: int = 0

    # The constraint, carried on the wire so the UI never has to restate it from memory.
    framework_constraint: str = Field(
        "AgentCore built-in evaluators score agent sessions from OpenTelemetry spans and "
        "require a span scope emitted by a SUPPORTED AGENT FRAMEWORK (e.g. Strands). An "
        "agent that calls bedrock-runtime directly via boto3 emits no framework span "
        "scope and can never be scored by a built-in evaluator. A measured A/B on the "
        "reference account: 60/60 boto3 invocations errored, 60/60 Strands invocations "
        "scored. A 0% agentic-evaluation coverage figure on a boto3 fleet is therefore "
        "structural and correct, not a wiring defect.",
        description="Why agentic-evaluation coverage can be a legitimate structural zero.",
    )

    live: bool
    source: str
    note: Optional[str] = None

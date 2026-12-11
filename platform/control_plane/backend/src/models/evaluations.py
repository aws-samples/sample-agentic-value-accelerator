"""Evaluation module models.

Field names are camelCase on purpose: they are the wire contract shared with
frontend/src/components/evaluation/types.ts. Keep the two in sync.

ONE DELIBERATE EXCEPTION TO THAT RULE: `scope_use_case_id`, which is snake_case. The
exception is about the NAME ONLY - see the `_SCOPE_FIELD_DESCRIPTION` block below for the
argument, which is that it is the platform-wide join key and a sixth spelling of one join
key is a defect. It says nothing about WHICH CLASS the field lives on; that is a separate
decision, recorded above `RunSummary` because that is where the next reader will look for
it. Reading this line as "the placement is the exception" has already been done once.
"""

from typing import List, Literal, Optional

from pydantic import BaseModel, Field

# IMPORTED, NOT REDECLARED, and NOT from `core.use_case_scope` - it is not there.
# `ScopeUseCaseId` is an Annotated alias declared in `models/govern_operations.py` and
# again in `models/business_case.py`, with a third normaliser variant in
# `models/deployment.py`. `models/govern_use_case_lifecycle.py:52-59` already records this
# and already made the same choice for the same reason: three copies of one boundary
# coercion is two too many, so this module takes the Govern one rather than minting a
# fourth that could drift. The shared three-outcome contract is what matters here -
# blank -> None, valid -> stripped+lowercased, anything else -> ValueError -> HTTP 422 -
# so a malformed anchor is REFUSED rather than nulled. Nulling a typo would read
# downstream as "this run was never attributed" and hide the broken reference forever.
#
# The import is safe in both directions: `models/govern_operations.py` imports only
# stdlib, pydantic and `core.use_case_scope` (itself `re`-only plus
# `core.security_utils`), so there is no cycle and no boto3 pulled in behind it.
from models.govern_operations import ScopeUseCaseId

#: Why this one field breaks the module's camelCase wire convention.
#:
#: It is the PLATFORM-WIDE JOIN KEY, spelled identically on `Incident`, `IncidentUpdate`,
#: `SLATarget`, `SLATargetCreate`, `ChangeRecord`, `ChangeRecordCreate`, `BusinessCase` and
#: `models/govern_use_case_lifecycle.py`. A `scopeUseCaseId` here would be the SIXTH
#: spelling of one join key, and `core/use_case_scope.py` records exactly what that costs:
#: "two accepted spellings means two places a runtime can be claimed from, and then a
#: disagreement between them has to be resolved by guessing." That defect was real - two
#: services read two spellings of the agent tag and a value written for one was invisible
#: to the other. A join key is the wrong place to be locally consistent.
#:
#: The module is already mixed, which is what makes this cheap rather than jarring: every
#: REQUEST model here is snake_case (`RunCreateRequest.deployment_id`,
#: `SuiteCreateRequest.target_deployment_id`, `PairwiseRequest.run_id_a`) and only the
#: persisted/response models are camelCase.
#:
#: It is also the STORED DynamoDB attribute name, which has to match what
#: `govern_operations_service._scope_attrs` promotes, so one scope convention (and one
#: future GSI) can cover both tables.
_SCOPE_FIELD_DESCRIPTION = (
    "Registered use case (uc-) this evaluation run was attributed to, supplied by the "
    "operator when the run was launched. Omitted entirely - never null and never an empty "
    "string - when the run was not attributed; a sentinel in a join key is a fabricated "
    "join. Snake_case on purpose: it is the platform-wide scope anchor, not a local field."
)

Category = Literal["accuracy", "safety", "compliance", "quality", "performance"]
GateType = Literal["hard", "soft"]
Verdict = Literal["autonomy-eligible", "conditional", "blocked"]
RunStatus = Literal["running", "completed", "failed"]

# What actually produced a score. The defect this closes: `EvaluatorSpec.kind`
# ("judge" | "deterministic") has always existed server-side and was dropped before
# the wire, so a 100 from `toxicity-bias` — one model's opinion of another model's
# output — serialised identically to a 100 from `latency-sla`, a stopwatch division.
# The renderer then prefixed BOTH with the word "Judge:". Whether an LLM judge is
# acceptable evidence is a real question; presenting it indistinguishably from a
# measurement is not a question, it is a misstatement.
#
#   llm-judge              a model read the response and scored it against a rubric
#   deterministic          code produced the number (a stopwatch, a ratio, a regex)
#   llm-judge+veto         a model scored it AND a deterministic check can override
#                          the model downward (never upward) — today only PII leakage
#   judge-unavailable      the judge call FAILED, or answered unparseably twice. There
#                          is NO verdict and NO number: `score` and `passed` are both
#                          `None`, and the row is excluded from the category mean, the
#                          overall score and the pass/fail counts. It used to carry a
#                          placeholder 0.0/False — a failed read wearing a measured
#                          zero's clothes, in the alarming direction, which force-failed
#                          hard gates. The row still EXISTS (a dropped row would be
#                          indistinguishable from an evaluator that was never in the
#                          suite) and the `samples*` triple says how much went unread.
EvidenceType = Literal["llm-judge", "deterministic", "llm-judge+veto", "judge-unavailable"]


class EvaluatorResult(BaseModel):
    id: str
    name: str
    category: Category
    gate: GateType
    # NULLABLE, and null is not zero. `None` means every judge call for this evaluator
    # failed, so there is no score — the runner previously wrote 0.0/False here, which
    # force-failed a hard gate and dragged the category mean down off a read failure.
    # A renderer MUST NOT substitute a number: `null <= 2` is `true` in JS, so a bare
    # comparison on this field lands on the most alarming band.
    score: Optional[float] = None
    threshold: float
    passed: Optional[bool] = None
    # Three buckets, always: `samplesMeasured + samplesUnmeasured == samplesTotal`.
    # `score` is the mean of the MEASURED samples only; these say how many that was, so a
    # mean over 3 of 9 attempts can never present as a complete measurement. Optional
    # only so a run persisted before this field existed still deserialises.
    samplesMeasured: Optional[int] = None
    samplesUnmeasured: Optional[int] = None
    samplesTotal: Optional[int] = None
    stddev: Optional[float] = None
    # Optional ONLY so a run persisted before this field existed still deserialises.
    # `None` means "this stored run predates evidence typing", which a renderer must
    # show as unknown — it must NOT fall through to "deterministic", the arm a reader
    # trusts most.
    evidenceType: Optional[EvidenceType] = None


class JudgeVerdict(BaseModel):
    evaluatorId: str
    evaluatorName: str
    # NULLABLE for the same reason as EvaluatorResult.score: when `evidenceType` is
    # `judge-unavailable` there is no number and no verdict. These two fields used to
    # carry 0.0/False, which is a failed read wearing a measured zero's clothes.
    score: Optional[float] = None
    passed: Optional[bool] = None
    reasoning: str
    # Same back-compat reasoning as EvaluatorResult.evidenceType above. The class name
    # `JudgeVerdict` is itself part of the defect — three of the ten evaluators that
    # populate it are not judges — and is kept only because it is the persisted wire
    # contract; this field is what makes the name non-load-bearing.
    evidenceType: Optional[EvidenceType] = None


class EvalCase(BaseModel):
    id: str
    input: str
    expectedBehavior: str
    agentResponse: str
    judgeVerdicts: List[JudgeVerdict] = Field(default_factory=list)
    latencyMs: float = 0
    estCostUsd: float = 0
    # THREE-VALUED, and the default is no longer `True`. `None` means INCOMPLETE: every
    # evaluator that ran passed, but not every evaluator that was attempted ran. It is
    # neither a pass nor a failure, and the default of `True` was the reassuring
    # fall-through arm — an unparsed case asserted success.
    passed: Optional[bool] = None
    # `evaluatorsMeasured + evaluatorsUnmeasured == evaluatorsTotal`, always.
    evaluatorsMeasured: Optional[int] = None
    evaluatorsUnmeasured: Optional[int] = None
    evaluatorsTotal: Optional[int] = None


#: THE SCOPE ANCHOR IS DELIBERATELY NOT ON THIS CLASS. It is declared on `EvalRun` below,
#: and `EvalRun` extends this one, so the full run record carries it and the LIST
#: projection does not. Asked and decided 2026-11-29; the four reasons, strongest first:
#:
#:  1. NOTHING READS IT HERE. `RunSummary` is only ever reached through
#:     `EvaluatedApp.lastRun` / `.history`, i.e. `GET /evaluations/apps`, and no frontend
#:     surface reads an attribution off either (`types.ts` declares the field on `EvalRun`
#:     only). The use-case JOIN does not come through this class at all:
#:     `evaluation_service.runs_for_use_case` filters the RAW projected rows - which do
#:     carry the attribute, see `_RUN_SUMMARY_PROJ` - and then point-reads the matches as
#:     full records. So promoting the field here would add a response field with no reader,
#:     which is the "declared but not measurable" shape this repo treats as a defect in its
#:     own right, not as harmless surface area.
#:  2. THE BLAST RADIUS OF THE STRICT TYPE IS ASYMMETRIC. `ScopeUseCaseId` RAISES on a
#:     malformed value - that is the whole point of it - and `api/routes/evaluations.py::
#:     _run_summary` constructs one of these per run for EVERY run in the account on the
#:     list page. One out-of-shape stored row would therefore 500 the entire evaluations
#:     landing page, where today it can only 500 `GET /runs/{id}` for that one run. The
#:     writer validates, so such a row should not exist; rows in these tables have been
#:     hand-written before.
#:  3. IT IS A FACT ABOUT THE RUN REQUEST, not about the summary. The attribution is
#:     recorded at launch from the operator's declaration (see the field's own comment on
#:     `EvalRun`), and this class is a deliberately narrowed projection for list pages.
#:  4. MOVING IT WOULD LEAVE THREE GREEN GATES ASSERTING SOMETHING FALSE. Both cardinality
#:     pins in `frontend/src/tests/test_eval_run_use_case_attribution.test.ts` count
#:     declarations rather than locate them (`toHaveLength(2)`, backend at :250 and
#:     `types.ts` at :237), so a move keeps them passing while their stated reason -
#:     "Counted: EvalRun and RunCreateRequest", and a test titled "types.ts declares the
#:     field on EvalRun" - becomes untrue.
#:
#: What would make it right to move: a surface that actually needs per-run attribution in
#: the per-app history. That change is the frontend type, the three gate comments, and a
#: construction in `_run_summary` tolerant enough that one bad row cannot take out the list
#: - not a one-line move of the field.
class RunSummary(BaseModel):
    id: str
    startedAt: str
    status: RunStatus
    # NULLABLE: `None` means nothing scored at all. This defaulted to `0`, so a run in
    # which every judge died published a catastrophic 0% overall off zero measurements.
    overallScore: Optional[float] = None
    # `hardGatesPassed` counts only the gates that were MEASURED, so the old safe read
    # `hardGatesPassed < hardGatesTotal` no longer implies a failure — check
    # `hardGatesUnmeasured` before drawing that conclusion.
    hardGatesPassed: int = 0
    hardGatesTotal: int = 0
    hardGatesUnmeasured: Optional[int] = None
    # Likewise `evaluatorsPassed` is "of those measured". `evaluatorsPassed ==
    # evaluatorsTotal` is only a clean sweep when `evaluatorsUnmeasured` is 0.
    evaluatorsPassed: int = 0
    evaluatorsMeasured: Optional[int] = None
    evaluatorsUnmeasured: Optional[int] = None
    evaluatorsTotal: int = 0
    verdict: Verdict = "conditional"
    # WHICH INITIATIVE THIS RUN IS EVIDENCE FOR.
    #
    # ON THE BASE CLASS, AND IT HAS TO BE, because of how a summary is built. It was
    # declared on `EvalRun` alone until 2026-11-30, and `api/routes/evaluations.py`
    # projects a stored run through a FIELD WHITELIST:
    #
    #     RunSummary(**{k: run.get(k) for k in RunSummary.model_fields if k in run})
    #
    # A key that is not a `RunSummary` field is therefore STRIPPED, silently and with no
    # error. `GET /evaluations/apps` and `/apps/{deployment_id}` both answer through that
    # projection, and `EvaluatedApp` carries `lastRun: Optional[RunSummary]` plus
    # `history: List[RunSummary]` - so an app's ENTIRE evaluation history reached the UI
    # with no attribution on it, while `GET /runs/{run_id}` (which returns `EvalRun`)
    # carried it correctly. Two endpoints over one stored record disagreeing about whether
    # the record is attributed at all.
    #
    # That is the shape worth recognising: the field existed, was validated, was populated
    # and was WRITTEN to the store, and a reader still saw nothing - because the loss was
    # in a projection rather than in a writer. A gate counting "runs for uc-X" over the
    # apps response would have measured an honest-looking zero.
    #
    # ATTRIBUTED AT LAUNCH rather than inferred later, for the reason `ChangeRecord.
    # scope_use_case_id` gives: the attribution is a fact about the request, not something
    # to reconstruct from a deployment that may since have been deleted. A deployment can
    # also serve several use cases, so a deployment-to-use-case join would be one-to-many
    # and could not say which initiative THIS run is evidence for. The one hop that might
    # have bridged it, `Deployment.scope_use_case_id`, is sendable from the UI as of
    # `b47695a6` but the deployments table held 0 attributed rows when last measured
    # 2026-11-24 - dated, not current.
    #
    # OPTIONAL AND SPARSE. An unattributed run omits the key entirely (see
    # `evaluation_service._scope_attrs`), so a gate reading "0 runs for uc-X" must treat it
    # as a FLOOR, not as a measured zero - `runs_for_use_case` publishes the unattributed
    # remainder beside the match count for exactly that reason. The whitelist projection
    # preserves that sparseness: `k in run` is False for an unattributed run, so the field
    # defaults to None rather than being written back as a DynamoDB NULL.
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )


class EvalRun(RunSummary):
    deploymentId: str
    appName: str
    suiteName: str
    # `scope_use_case_id` IS INHERITED from `RunSummary` and deliberately NOT redeclared
    # here. See the comment on it there for why the base class is the only placement that
    # survives the route's field-whitelist projection - it was declared on this subclass
    # until 2026-11-30, which is exactly what made the apps endpoints drop it.
    #
    # WHAT THE FIELD UNBLOCKED, kept here because it is a fact about evaluation runs
    # specifically: until it existed, an `EvalRun` was keyed on `deploymentId` and carried
    # no use-case field at all, which is the blocker `models/govern_use_case_gates.py`
    # states verbatim for REQ-13/14/15/16 - the entire `Evaluated` stage gate - and for the
    # "Evaluations with thresholds" and "Repeated runs" control-posture items. The one hop
    # that might have bridged it, `Deployment.scope_use_case_id`, is sendable from the UI
    # as of `b47695a6` (`DeploymentCreate.tsx` holds a use-case picker outside `form`, and
    # `deploymentCreatePayload` adds the key only when one was chosen; pinned by value in
    # `frontend/src/tests/test_deployment_use_case_attribution.test.ts`) but the
    # deployments table held 0 attributed rows WHEN LAST MEASURED 2026-11-24 and was not
    # re-measured on 2026-11-29 - so treat that emptiness as dated rather than current.
    # Either way the design conclusion is unaffected: a deployment is not the right place
    # to read THIS run's attribution from.
    results: List[EvaluatorResult] = Field(default_factory=list)
    cases: List[EvalCase] = Field(default_factory=list)
    error: Optional[str] = None
    progressNote: Optional[str] = None
    recommendations: Optional[List[dict]] = None
    recommendationsStatus: Optional[str] = None
    recommendationsError: Optional[str] = None


class EvaluatedApp(BaseModel):
    deploymentId: str
    name: str
    domain: str = ""
    framework: str = ""
    source: str = "FSI Foundry"
    status: Literal["evaluated", "running", "never-evaluated"] = "never-evaluated"
    lastRun: Optional[RunSummary] = None
    history: List[RunSummary] = Field(default_factory=list)
    # Deployment without an invocable runtime (web app / infra): the UI must
    # offer judge-only guidance, not a "Run first evaluation" call-to-action.
    isWebApp: bool = False


class SuiteEvaluatorConfig(BaseModel):
    id: str
    threshold: float
    enabled: bool = True


class SuiteCreateRequest(BaseModel):
    name: str
    target_deployment_id: str
    cases: List[dict] = Field(default_factory=list)
    evaluators: List[SuiteEvaluatorConfig] = Field(default_factory=list)
    # Performance targets are a risk-appetite choice per suite, not a global
    # constant — multi-agent pipelines legitimately take 30-60s per decision.
    latency_sla_ms: float = Field(default=60000, gt=0)
    cost_budget_usd: float = Field(default=0.10, gt=0)
    # Repeats per case: >1 measures run-to-run noise and yields error bars.
    repeats: int = Field(default=1, ge=1, le=5)


class PairwiseRequest(BaseModel):
    run_id_a: str
    run_id_b: str


class RunCreateRequest(BaseModel):
    deployment_id: str
    suite_id: Optional[str] = None
    app_name: Optional[str] = None
    # On the CREATE payload, so the operator launching the run declares what it is evidence
    # for at the moment they launch it. Without this the field would be a declared-but-
    # never-populated column, which is the failure the cautionary example below was chosen
    # to illustrate. A field nothing can write is worse than an absent one, because a gate
    # wired to it reports a confident zero forever.
    #
    # THE CAUTIONARY EXAMPLE HAS SINCE BEEN FIXED, AND SAYING SO IS THE POINT. This comment
    # read "`BusinessCase.scope_use_case_id` is validated, HAS a backend writer, and no
    # frontend path sets it, so the product never populates it - which is recorded as
    # REQ-05's blocker". The last two clauses are now false. As of commit `65470b9a`,
    # `frontend/src/components/business_cases/BusinessCaseDrawer.tsx` carries a use-case
    # picker and sends the anchor on create AND on update, omitting the key entirely when
    # nothing was chosen. Measured live after it landed: 7 business cases, exactly 1
    # attributed, the anchor verified by RE-READING it rather than inferred from the create
    # response. So REQ-05's blocker as written no longer holds.
    #
    # THE REASON THIS FIELD IS STILL ON THE CREATE PAYLOAD IS UNCHANGED. The argument was
    # never "BusinessCase is broken, so do it differently here" - it is that attribution
    # has to be declarable at the moment of the write, or the column is reachable only by
    # a backfill nobody runs. `BusinessCase` is now evidence FOR that design rather than
    # against it: it got a writer and the rate moved off structural zero. Do not read the
    # retraction above as licence to drop this field in favour of a later join.
    scope_use_case_id: ScopeUseCaseId = Field(
        default=None, description=_SCOPE_FIELD_DESCRIPTION
    )


class JudgePreviewCase(BaseModel):
    """Judge-only mode: score a provided (input, response) pair without
    invoking a deployed agent. This is how the judge engine is demonstrated
    before any agent exists in the account."""

    input: str
    expectedBehavior: str
    agentResponse: str
    evaluatorIds: Optional[List[str]] = None

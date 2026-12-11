"""Govern Evals — real Bedrock evaluation jobs, aggregated across governed regions."""

import logging
from collections import Counter
from datetime import datetime, timezone
from typing import List, Tuple

from fastapi import APIRouter, Depends, Query

from core import aws_clients, region_scope
from core.config import settings
from core.multiregion import as_dict, live_region_count, merge_note, provenance, run_over_regions
from core.rbac import Role, require_role
from core.region_config import get_governed_regions
from models.govern_eval_automation import (
    DESIRED_STATES,
    AutomationApplyRequest,
    AutomationApplyResponse,
    AutomationPlanResponse,
    EvalAutomationResponse,
)
from models.govern_evals import (
    AgentCoreEvaluationsResponse,
    ComparisonGroup,
    EvalJobSubmitRequest,
    EvalJobSubmitResponse,
    EvalLeaderboardResponse,
    EvalScoresResponse,
    EvaluationJobsResponse,
)
from services.govern_eval_automation_service import (
    AUTOMATION_REGION,
    GovernEvalAutomationService,
)
from services.govern_evals_service import GovernEvalsService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/evals", tags=["govern-evals"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_evals", region_scope.MULTI_REGION, prefix="/govern/evals")

# One service instance per region (preserves each region's internal TTL cache).


def _svc_for(region: str) -> GovernEvalsService:
    return aws_clients.process_cached(
        f"govern_evals:svc_for:{region}", lambda: GovernEvalsService(region=region)
    )


def _lookup_regions() -> List[str]:
    """Governed regions to search for a single job, primary first."""
    return get_governed_regions() or [settings.GOVERN_AWS_REGION]


def _automation_svc() -> GovernEvalAutomationService:
    return aws_clients.process_cached(
        f"govern_eval_automation:svc:{AUTOMATION_REGION}",
        lambda: GovernEvalAutomationService(region=AUTOMATION_REGION),
    )


def _merge_jobs(results: List[Tuple[str, object]]) -> EvaluationJobsResponse:
    jobs: list = []
    total = completed = in_progress = failed = model_evals = rag_evals = 0
    live = False
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        jobs.extend(d.get("jobs", []))
        total += d.get("total", 0)
        completed += d.get("completed", 0)
        in_progress += d.get("in_progress", 0)
        failed += d.get("failed", 0)
        model_evals += d.get("model_evals", 0)
        rag_evals += d.get("rag_evals", 0)
        live = live or bool(d.get("live"))

    n_live = live_region_count(results)
    return EvaluationJobsResponse(
        jobs=jobs,
        total=total,
        completed=completed,
        in_progress=in_progress,
        failed=failed,
        model_evals=model_evals,
        rag_evals=rag_evals,
        live=live,
        source=f"bedrock-list-evaluation-jobs ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


def _merge_leaderboard(results: List[Tuple[str, object]]) -> EvalLeaderboardResponse:
    """Pool per-region leaderboards, MERGE the comparison groups, and re-rank.

    TWO DEFECTS SHIPPED IN THE FIRST VERSION OF THIS FUNCTION, both caught only by
    driving the real endpoint rather than by the service-level tests. Recorded because the
    second one is the headline defect of this whole feature, reintroduced one layer up:

    1. `groups` and `unclassified_metrics` were never read from the per-region payloads
       nor passed to the response, so they fell back to their empty defaults. The service
       produced four groups and `['Robustness']`; the route published `[]` and `[]`, and
       the UI therefore rendered no groups at all — the entire grouping and off-scale
       disclosure was invisible on a response that still said `live: true`.

    2. Entries were re-sorted GLOBALLY by `quality_mean`, which is exactly the
       cross-scale comparison the service refuses to make. That put the 19.73-scale job
       back at the top of the list.

    A group KEY is a hash of the metric-set, so it is region-independent and the same key
    from two regions is the same comparison. Groups are therefore merged by key and
    re-ranked over the POOLED members: per-region ranks are 1..n within each region and
    would otherwise collide (two different jobs both claiming #1).

    The modal record count is likewise recomputed, never inherited — the mode of a union
    is not the mode of any part.
    """
    entries: list = []
    total_completed = scored = unscored = 0
    capped_at = None
    live = False
    group_meta: dict[str, dict] = {}
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        entries.extend(d.get("entries", []))
        total_completed += d.get("total_completed", 0)
        scored += d.get("scored", 0)
        unscored += d.get("unscored", 0)
        if d.get("capped_at") is not None:
            capped_at = max(capped_at or 0, d["capped_at"])
        live = live or bool(d.get("live"))
        for g in d.get("groups", []) or []:
            gd = as_dict(g) or {}
            key = gd.get("key", "")
            if not key:
                continue
            slot = group_meta.setdefault(key, {"metric_names": set(), "unclassified": set()})
            slot["metric_names"].update(gd.get("metric_names", []) or [])
            slot["unclassified"].update(gd.get("unclassified_metrics", []) or [])

    # Entries arrive as dicts through as_dict; read them as such.
    def _f(e, k, default=None):
        return (e.get(k, default) if isinstance(e, dict) else getattr(e, k, default))

    def _set(e, k, v):
        if isinstance(e, dict):
            e[k] = v
        else:
            setattr(e, k, v)

    scored_entries = [e for e in entries if _f(e, "scored", False)]

    # ---- Merge groups by key and RE-RANK over the pooled members ----------
    by_key: dict[str, list] = {}
    for e in scored_entries:
        by_key.setdefault(_f(e, "metric_set_key", "") or "", []).append(e)

    merged_groups: list[ComparisonGroup] = []
    for key, members in by_key.items():
        members.sort(
            key=lambda e: (
                _f(e, "quality_mean") if _f(e, "quality_mean") is not None else -1.0
            ),
            reverse=True,
        )
        for i, e in enumerate(members, 1):
            _set(e, "rank_in_group", i)
        rec_counts = Counter(_f(e, "records_scored", 0) for e in members)
        modal_recs, modal_n = rec_counts.most_common(1)[0]
        meta = group_meta.get(key, {})
        merged_groups.append(ComparisonGroup(
            key=key,
            metric_names=sorted(meta.get("metric_names", set())),
            entry_count=len(members),
            records_scored_modal=modal_recs,
            records_uniform=modal_n == len(members),
            scale_exceeds_unit=any(_f(e, "scale_exceeds_unit", False) for e in members),
            unclassified_metrics=sorted(meta.get("unclassified", set())),
        ))
    merged_groups.sort(key=lambda g: g.entry_count, reverse=True)

    # Order entries by group, then by rank inside it, then unscored last. NOT by a global
    # quality sort — see defect 2 above.
    group_order = {g.key: i for i, g in enumerate(merged_groups)}
    entries.sort(key=lambda e: (
        0 if _f(e, "scored", False) else 1,
        group_order.get(_f(e, "metric_set_key", "") or "", len(merged_groups)),
        _f(e, "rank_in_group") if _f(e, "rank_in_group") is not None else 10**6,
    ))

    all_unclassified = sorted({u for g in merged_groups for u in g.unclassified_metrics})

    comparable_records = None
    comparable_entries = 0
    if scored_entries:
        counts = Counter(_f(e, "records_scored", 0) for e in scored_entries)
        comparable_records, comparable_entries = counts.most_common(1)[0]

    n_live = live_region_count(results)
    notes = [merge_note(results)]
    if len(merged_groups) > 1:
        shape = ", ".join(f"{g.entry_count}x{len(g.metric_names)}-metric" for g in merged_groups)
        notes.append(
            f"jobs span {len(merged_groups)} different metric sets ({shape}), so rank is "
            "published WITHIN a set only and there is no overall rank"
        )
    if any(g.scale_exceeds_unit for g in merged_groups):
        notes.append(
            "at least one metric set is not on a 0-1 scale, so those scores must not be "
            "read as percentages"
        )
    if all_unclassified:
        notes.append(
            f"{len(all_unclassified)} metric(s) have no documented direction and were "
            f"excluded from both means: {', '.join(all_unclassified)}"
        )
    if comparable_records is not None and comparable_entries < len(scored_entries):
        notes.append(
            f"dataset sizes differ: {comparable_entries} of {len(scored_entries)} "
            f"scored job(s) were graded over {comparable_records} records"
        )
    return EvalLeaderboardResponse(
        entries=entries,
        total_completed=total_completed,
        scored=scored,
        unscored=unscored,
        groups=merged_groups,
        unclassified_metrics=all_unclassified,
        comparable_records=comparable_records,
        comparable_entries=comparable_entries,
        capped_at=capped_at,
        live=live,
        source=f"bedrock-eval-s3 ({n_live} region(s))",
        note="; ".join(n for n in notes if n) or None,
        regions=provenance(results),
    )


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/jobs", response_model=EvaluationJobsResponse)
def get_evaluation_jobs(max_jobs: int = Query(default=100, ge=1, le=300), _=Depends(require_role(Role.VIEWER))):
    """Real Bedrock model/RAG evaluation jobs (bedrock:ListEvaluationJobs), aggregated across governed regions."""
    results = run_over_regions(lambda r: _svc_for(r).get_jobs(max_jobs=max_jobs))
    return _merge_jobs(results)


@router.post("/jobs", response_model=EvalJobSubmitResponse)
def submit_evaluation_jobs(
    req: EvalJobSubmitRequest,
    apply: bool = Query(
        default=False,
        description=(
            "DEFAULT FALSE. Leave it false to see what would be submitted, and its cost "
            "estimate, without submitting anything. Set true to actually run."
        ),
    ),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Submit Bedrock model-evaluation jobs from AVA. Plan by default, run on request.

    THIS IS THE ONLY ENDPOINT IN THIS MODULE THAT SPENDS MONEY, and the spend is
    irreversible. Bedrock has no dry run: running the evaluation IS the cost. Every
    dataset record is inferred on the evaluated model, and for LLM-as-a-judge every
    record is inferred AGAIN on the judge, once per metric -- so a 150-record 12-metric
    job is ~1,800 judge inferences on top of 150 model inferences. Hence `apply=false` by
    default and OPERATOR rather than VIEWER, matching POST /govern/models/eol-alarms.

    WHY THIS EXISTS RATHER THAN A SCRIPT. Drift needs repeated runs of the SAME dataset,
    and a run nobody can trigger from the product is a run that happens once. The
    response pins the dataset's S3 VersionId on every planned job so a drift series cites
    immutable bytes instead of "the file as it was that day".

    IDEMPOTENT. A job whose name already exists is SKIPPED, not duplicated, and each
    create carries a deterministic clientRequestToken derived from the job name. Both
    guards exist because this is the one place where a retry after a timeout would
    double the bill.

    The cost figure is an ESTIMATE and says so: output length is unknowable before the
    run, so the dataset's reference-response length is used as a proxy. `usd` is null --
    never a partial sum -- when any model involved has no published rate.
    """
    svc = _svc_for(_lookup_regions()[0])
    dataset = req.dataset_s3_uri or settings.GOVERN_EVAL_PROBE_DATASET_S3_URI
    metrics = req.metric_names or [
        m.strip() for m in (settings.GOVERN_EVAL_PROBE_METRICS or "").split(",") if m.strip()
    ]
    if not dataset:
        return EvalJobSubmitResponse(
            applied=False, live=False, source="not-configured",
            note="No dataset given and GOVERN_EVAL_PROBE_DATASET_S3_URI is unset, so "
                 "there is nothing to evaluate against.",
        )
    if not metrics:
        return EvalJobSubmitResponse(
            applied=False, live=False, source="not-configured",
            note="No metrics given and GOVERN_EVAL_PROBE_METRICS is unset. Refusing to "
                 "guess a metric set, because the metric set decides both the cost and "
                 "whether the result is comparable to anything.",
        )

    role_arn = settings.GOVERN_EVAL_ROLE_ARN or ""
    if apply and not role_arn:
        return EvalJobSubmitResponse(
            applied=False, live=False, source="not-configured",
            role_arn_configured=False,
            note="GOVERN_EVAL_ROLE_ARN is unset, so Bedrock has no service role to "
                 "assume and nothing can be submitted. See "
                 "docs/ava-govern-model-evaluation-setup.md.",
        )

    return svc.plan_or_submit_jobs(
        model_ids=req.model_ids,
        dataset_s3_uri=dataset,
        output_s3_uri=settings.GOVERN_EVAL_OUTPUT_S3_URI or "",
        role_arn=role_arn,
        metric_names=metrics,
        judge_model_id=req.judge_model_id or settings.GOVERN_EVAL_JUDGE_MODEL_ID or None,
        job_name_prefix=req.job_name_prefix,
        stamp=datetime.now(timezone.utc).strftime("%Y%m%d%H%M"),
        apply=apply,
    )


@router.get("/leaderboard", response_model=EvalLeaderboardResponse)
def get_evaluation_leaderboard(
    max_jobs: int = Query(default=100, ge=1, le=300),
    _=Depends(require_role(Role.VIEWER)),
):
    """Cross-model leaderboard: every completed ModelEvaluation job with its real
    S3-parsed per-metric scores, ranked on quality.

    Quality and safety stay SEPARATE numbers. The three safety metrics are inverted
    (lower is better), so a single blended score would both punish a safe model and
    require a weighting nobody has chosen. See models.govern_evals.LeaderboardEntry.
    """
    results = run_over_regions(lambda r: _svc_for(r).get_leaderboard(max_jobs=max_jobs))
    return _merge_leaderboard(results)


@router.get("/scores", response_model=EvalScoresResponse)
def get_evaluation_scores(
    job_name: str = Query(..., description="Evaluation job name (safer than ARN)"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Real per-metric scores parsed from a job's S3 result files (GetEvaluationJob + s3:GetObject).

    Takes a name, not an ARN, so account IDs never round-trip through the browser. The
    name is resolved to the job's real ARN off ListEvaluationJobs, because
    GetEvaluationJob rejects a name (see GovernEvalsService.resolve_job_arn).

    Resolution walks the governed regions, primary first, and stops at the region that
    owns the job. It cannot pin to the primary region: /jobs aggregates the whole
    governed set and EvaluationJob carries no region field, so the UI can legitimately
    ask for a job that lives in a secondary region, and a primary-only lookup would
    answer "no scores" for a job whose scores exist. Only the owning region does the S3
    parse; the others cost one cached list call each.
    """
    searched: List[str] = []
    for region in _lookup_regions():
        svc = _svc_for(region)
        searched.append(region)
        job_arn = svc.resolve_job_arn(job_name)
        if job_arn:
            return svc.get_job_scores(job_arn=job_arn)

    return EvalScoresResponse(
        job_arn=job_name, job_name=job_name, live=False, source="job-not-found",
        note=(
            f"No evaluation job named '{job_name}' found in the governed region(s) "
            f"searched ({', '.join(searched)}). Scores are UNKNOWN for this job, not clean."
        ),
    )


@router.get("/agentcore", response_model=AgentCoreEvaluationsResponse)
def get_agentcore_evaluations(_=Depends(require_role(Role.VIEWER))):
    """AgentCore AGENTIC evaluation state for the governed region.

    A different measurement from the two routes above, not a different view of
    them: `/jobs` and `/scores` read Bedrock MODEL evaluation (a model's text
    graded against a dataset), while this reads AgentCore AGENTIC evaluation
    (an agent's behaviour - tool selection, trajectory, goal success - graded
    from its OpenTelemetry spans). Never substitute one for the other.

    Reads bedrock-agentcore-control:ListEvaluators,
    bedrock-agentcore:ListBatchEvaluations and
    bedrock-agentcore-control:ListOnlineEvaluationConfigs. Each is separately
    nullable, so an unreadable listing stays None and never collapses into a
    measured zero.

    Single-region deliberately, matching the REGION_SCOPE this router would
    otherwise contradict: the three AgentCore listings are region-local and a
    silent union would attribute one region's runs to another. `def`, not
    `async def` - the body is synchronous boto3, and an `async def` handler
    doing sync I/O blocks the event loop (a measured 52.7s request here once
    pushed a concurrent /ping to timeout).
    """
    region = (get_governed_regions() or [settings.GOVERN_AWS_REGION])[0]
    return _svc_for(region).get_agentcore_evaluations()


@router.get("/automation", response_model=EvalAutomationResponse)
def get_evaluation_automation(_=Depends(require_role(Role.VIEWER))):
    """Is anything RE-EVALUATING the models on a cadence, and did the last runs succeed.

    A different question from every other route in this module, and the one the drift
    surface cannot answer about itself: `/leaderboard` and `/govern/model-drift` report
    what HAS been measured, so an estate nobody re-evaluates reports
    `unknown_single_observation` forever and reads as a quiet success. 21 of 24 (model,
    metric-set) series on the reference account have exactly one observation, and the
    cause is upstream in a cadence that has never fired.

    FOUR STATES, NOT TWO, and the distinction carries the whole surface:

        no schedule exists        -> there is NO cadence. Nothing will ever run, and the
                                     governance control is ABSENT rather than paused.
        schedule exists, DISABLED -> a cadence is configured and deliberately OFF. This
                                     is the CURRENT state and it is CORRECT: every firing
                                     bills Bedrock inference per dataset record per model
                                     plus the judge once per metric, and Bedrock has no
                                     dry run, so enabling is a deliberate act.
        schedule exists, ENABLED  -> it will fire.
        the schedule READ failed  -> UNKNOWN. Never "no schedule".

    `EvalAutomationResponse` refuses to serialise either collapse (see its validator), so
    this is a structural property rather than a convention.

    SINGLE-REGION, pinned to us-east-1 and not swept over the governed set. The Bedrock
    estate and the evaluation dataset bucket are both there and an evaluation job must run
    in the region holding its dataset, so the automation can only exist in that one region;
    a multi-region sweep would return a plausible "no cadence" from every other region and
    the merge would have to pick a winner. The sibling `/agentcore` route is single-region
    for the analogous reason.

    `def`, not `async def` -- three synchronous boto3 reads
    (tests/test_api_route_handlers_are_sync.py).

    THE ACT THAT CHANGES THIS ANSWER is `POST /govern/evals/automation-apply`, planned by
    `GET /govern/evals/automation-plan`. Until 2026-11-10 this route could report a
    governance control that was configured and OFF and offer no way to turn it on, so the
    one measured finding the surface exists to produce was also the one thing nobody could
    act on.
    """
    return _automation_svc().get_automation()


# SYNC ON PURPOSE -- one scheduler:GetSchedule plus one s3:GetObject, both blocking boto3
# (tests/test_api_route_handlers_are_sync.py).
@router.get("/automation-plan", response_model=AutomationPlanResponse)
def get_evaluation_automation_plan(_=Depends(require_role(Role.VIEWER))):
    """What would change if the evaluation cadence were switched, and what it would COST.

    READ-ONLY and VIEWER, like every other plan in this repo and for the same reason: this
    is the blast-radius artifact a reviewer needs BEFORE deciding whether the act should
    exist, so it must be openable freely. It writes nothing and bills nothing -- one
    `scheduler:GetSchedule` and one `s3:GetObject` of the dataset.

    WHY THIS IS A SEPARATE ROUTE FROM `/automation`. That one answers a governance question
    in four states and is consumed by a dashboard. This one answers "what does one firing
    cost, and what already refuses the switch", which needs a dataset read `/automation`
    has no reason to pay for.

    THE COST DRIVERS ARE MEASURED, not configured. The model list, the dataset URI and the
    metric list are read out of the schedule's own `Target.Input` -- the literal payload
    EventBridge Scheduler hands the state machine on every firing -- so they are what will
    actually be spent on, not what a settings file intended. Each is NULL when it could not
    be measured, never 0, and `estimated_cost_usd_per_firing` is null whenever any driver
    is null OR any model in scope has no published rate. It is never a partial sum.

    `ready_to_confirm` is the one scalar to read. An empty `refusals` list is not the same
    statement: the two refusals only a request body can clear (a non-trivial reason, and
    `dry_run=false`) are deliberately absent here.
    """
    return _automation_svc().build_plan()


# SYNC ON PURPOSE -- scheduler:GetSchedule, scheduler:UpdateSchedule and a verify
# GetSchedule, all blocking boto3 (tests/test_api_route_handlers_are_sync.py).
@router.post("/automation-apply", response_model=AutomationApplyResponse)
def post_evaluation_automation_apply(
    body: AutomationApplyRequest,
    _=Depends(require_role(Role.ADMIN)),
):
    """Enable or disable the evaluation cadence, or REFUSE. `dry_run` defaults TRUE.

    IT IS A POST WITH A BODY, NOT A GET WITH A FLAG, so no URL can carry this write. That
    is the repo's standing rule -- a URL may PRESELECT, a URL may never ACT.

    ADMIN, NOT OPERATOR. Enabling starts a RECURRING bill: every firing bills Bedrock
    inference per dataset record per model plus the judge once per metric, Bedrock has no
    dry run, and nobody has to touch it again for it to keep charging. OPERATOR gates the
    kill switch, which suppresses and costs nothing; this one spends money on a schedule.

    DISABLING IS SAFE AND ENABLING IS NOT, and the refusals are deliberately ASYMMETRIC
    because of it. `cost_unknown_while_enabling` fires only for ENABLED: turning on a
    recurring charge of unknown size is the worst outcome reachable here, while turning one
    off without knowing its size is strictly an improvement.

    WHAT IT REFUSES, all at once rather than one per round trip: a current state that could
    not be READ (null is not DISABLED -- AVA would not know what it was changing), no
    schedule to update at all, a definition that could not be read in full (UpdateSchedule
    is a FULL REPLACEMENT and resets every omitted field to its AWS default, so a partial
    write would DESTROY the cadence), a `desired_state` the schedule is already in (a no-op
    write on a billable schedule is refused, not silently performed), a trivial reason, an
    enable whose per-firing cost could not be estimated, and `dry_run` left at its default.

    `enabled_after` IS A READ-BACK, never a prediction: it carries a fresh, uncached
    `scheduler:GetSchedule` taken after the write, and it is null on every other path
    including a successful write whose verify read failed.
    """
    desired = (body.desired_state or "").strip().upper()
    # NOT validated into a 422. An unknown value returns the named `desired_state_invalid`
    # refusal with a sentence, beside every other refusal that also holds -- matching
    # `ModelDenyApplyRequest.idempotency_key`, which is Optional in the schema for exactly
    # this reason. A 422 here would explain nothing and would hide the rest of the list.
    return _automation_svc().apply_cadence(
        desired_state=desired if desired in DESIRED_STATES else body.desired_state,
        reason=body.reason,
        dry_run=body.dry_run,
    )

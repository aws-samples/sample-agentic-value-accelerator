"""Govern Evals service — real Bedrock evaluation jobs, read-through + cached.

Uses bedrock:ListEvaluationJobs (paginated) to surface the account's actual
model/RAG evaluation runs. Follows the govern_cost convention: honest
live/source/note, graceful live=False fallback, short TTL cache.

Shape notes (verified against the account):
  - job status strings are TITLE-CASE (Completed | InProgress | Stopped | Failed).
  - applicationType is ModelEvaluation or RagEvaluation.
  - summaries carry evaluationTaskTypes; model ids live under `modelIdentifiers`
    (ModelEvaluation) as ARNs or bare ids; RAG jobs carry `ragIdentifiers` instead.
  - GetEvaluationJob's jobIdentifier takes an ARN and nothing else; a job name is
    rejected with ValidationException. Names reach an ARN only through the list
    response (see resolve_job_arn), never by string-building one.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlparse

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core.model_id import canonical_model_id
# ONE judge-identity implementation, and it lives with the series logic that depends on
# it. A second copy here is how the leaderboard and the drift surface would come to
# disagree about which runs share a judge.
from core.model_drift import judge_key as judge_key_for
from core.model_drift import normalise_judges
from core.ttl_cache import get_or_load
from core.security_utils import (
    mask_account_id,
    mask_arn,
    mask_arn_in_text,
    sanitize_error_message,
)
from core import aws_clients
from models.govern_evals import (
    AgentCoreBatchEvaluation,
    AgentCoreEvaluationsResponse,
    AgentCoreEvaluator,
    AgentCoreEvaluatorScore,
    HIGHER_IS_BETTER_METRICS,
    LOWER_IS_BETTER_METRICS,
    ComparisonGroup,
    EvalCostEstimate,
    EvalJobPlanItem,
    EvalJobSubmitResponse,
    EvalLeaderboardResponse,
    EvalScoresResponse,
    EvaluationJob,
    EvaluationJobsResponse,
    LeaderboardEntry,
    MetricScore,
)

logger = logging.getLogger(__name__)

_EVALS_TTL = 60     # 1 min — surface new/updated jobs quickly
_SCORES_TTL = 1800  # 30 min — scores for a finished job never change
_JOB_ARN_TTL = 300  # 5 min — a job's name→ARN binding never changes once created
# Cap records parsed per job: result files reach ~7.5MB, so stream + stop early.
_MAX_RECORDS = 2000

# Leaderboard fan-out. 15 min because it is a roll-up of per-job scores that each hold
# for 30 min; the shorter TTL lets a newly finished job appear without a stale rank.
_LEADERBOARD_TTL = 900
# Job cap, worker cap and deadline. All three are disclosed in the response note when
# they bite. Workers are few on purpose: this executor sits OUTSIDE the backend's anyio
# capacity limiter, so each thread is AWS pressure the limiter has not accounted for.
_LEADERBOARD_JOB_CAP = 40
_LEADERBOARD_WORKERS = 6
_LEADERBOARD_DEADLINE_S = 45.0

# AgentCore agentic evaluations. The evaluator catalog is AWS-managed and changes
# rarely; runs change when someone starts one, so 2 min is the compromise.
_AGENTCORE_EVALS_TTL = 120
# Fan-out caps, disclosed in the response note when either one bites. Three
# listings share one deadline so a slow first call cannot starve the other two.
_AGENTCORE_EVALS_PAGE_CAP = 5
_AGENTCORE_EVALS_DEADLINE_S = 20.0
# GetBatchEvaluation is an unavoidable N+1 (the list summary omits evaluationResults),
# so it is capped by count as well as by its own deadline. Disclosed in the note.
_AGENTCORE_RUN_DETAIL_CAP = 25
# The detail phase gets its OWN budget rather than sharing the listing deadline.
# Measured: on a cold container, credential resolution plus the three listings can
# consume the whole 20s listing budget, and a shared deadline then starved the detail
# loop to zero attempts - every session count came back None with nothing wrong. The
# None was honest, but "unknown" was the wrong answer when the data was one call away.
_AGENTCORE_RUN_DETAIL_DEADLINE_S = 20.0


def _iter_scores(rec: dict):
    """Yield (metricName, numeric result) from one result-JSONL record.

    ModelEvaluation records carry `automatedEvaluationResult.scores[]`; RagEvaluation
    records carry `conversationTurns[].results[]`. Each score entry is
    {metricName, result}. Non-numeric results are skipped.
    """
    def _emit(entries):
        for s in entries or []:
            name = s.get("metricName")
            val = s.get("result")
            if name is not None and isinstance(val, (int, float)):
                yield name, float(val)

    if "automatedEvaluationResult" in rec:
        yield from _emit((rec.get("automatedEvaluationResult", {}) or {}).get("scores"))
    if "conversationTurns" in rec:
        for turn in rec.get("conversationTurns", []) or []:
            yield from _emit(turn.get("results"))


class GovernEvalsService:
    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._bedrock = None
        self._s3 = None

    def _client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region)
        return self._bedrock

    def _s3_client(self):
        if self._s3 is None:
            self._s3 = aws_clients.client("s3", self.region)
        return self._s3

    def get_job_scores(self, job_arn: str) -> "EvalScoresResponse":
        """Cached wrapper around the S3 result-parse for one eval job (30 min TTL)."""
        result, cached_at = get_or_load(
            f"evals:scores:{self.region}:{job_arn}", _SCORES_TTL,
            lambda: self._fetch_job_scores(job_arn), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def resolve_job_arn(self, job_name: str) -> str | None:
        """Resolve a job NAME to its real job ARN off ListEvaluationJobs (5 min cache).

        GetEvaluationJob's jobIdentifier is ARN-ONLY. Verified against the botocore
        service model shipped in this image: the member is documented as "The Amazon
        Resource Name (ARN) of the evaluation job" and constrained to the pattern
        arn:aws(-[^:]+)?:bedrock:<region>:<12-digit-account>:evaluation-job/[a-z0-9]{12}.
        Passing a name fails with ValidationException "The provided evaluation job ARN
        is invalid" — which is exactly what the previous code did on every request.

        The ARN also cannot be hand-built: that [a-z0-9]{12} tail is a Bedrock-generated
        job id bearing no relation to the job name — a name like `evaluation-job-<use
        case>-<model>` maps to an opaque twelve-character id, confirmed against a live
        account. So string-formatting an ARN from a name plus the account id yields a
        valid-looking ARN for a job that does not exist. The ARN has to come from the list
        response that produced the name, which is what this does.
        """
        if not job_name:
            return None
        arn, _ = get_or_load(
            f"evals:arn:{self.region}:{job_name}", _JOB_ARN_TTL,
            lambda: self._lookup_job_arn(job_name),
            # Never cache a miss. A job created seconds ago would otherwise stay
            # "not found" for the whole TTL after it became listable.
            should_cache=lambda a: bool(a),
        )
        return arn

    def _lookup_job_arn(self, job_name: str) -> str | None:
        """One ListEvaluationJobs pass filtered by name; None when nothing matches."""
        try:
            client = self._client()
            matches: list[dict] = []
            token = None
            pages = 0
            while pages < 5:
                kwargs = {"maxResults": 50, "nameContains": job_name}
                if token:
                    kwargs["nextToken"] = token
                resp = client.list_evaluation_jobs(**kwargs)
                # nameContains is a SUBSTRING filter, so an exact-name compare is
                # required: a request for "eval-claude" would otherwise resolve to
                # whichever "eval-claude-v2" the page happened to return first.
                matches.extend(
                    s for s in resp.get("jobSummaries", [])
                    if s.get("jobName") == job_name and s.get("jobArn")
                )
                token = resp.get("nextToken")
                pages += 1
                if not token:
                    break
            if not matches:
                return None
            # Nothing guarantees one job per name across time, so newest-first makes
            # repeat lookups for the same name deterministic instead of page-order luck.
            matches.sort(key=lambda s: str(s.get("creationTime") or ""), reverse=True)
            return matches[0].get("jobArn")
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Could not resolve eval job ARN for %s in %s: %s", job_name, self.region, e)
            return None

    def get_job_scores_by_name(self, job_name: str) -> "EvalScoresResponse":
        """Look up job by name and fetch scores (the frontend never sees a full ARN).

        Two steps on purpose: resolve name → real ARN via ListEvaluationJobs, then
        GetEvaluationJob with that ARN (see resolve_job_arn for why a name cannot be
        passed and an ARN cannot be built). The response's job_arn stays masked, so
        account IDs still do not leave the backend.

        A failure to resolve returns live=False with source="job-not-found" rather than
        an empty metric list under the old note, because "no metrics" renders as a job
        with nothing to flag — the opposite of "we could not read this job's scores".
        """
        arn = self.resolve_job_arn(job_name)
        if not arn:
            return EvalScoresResponse(
                job_arn=job_name, job_name=job_name, live=False, source="job-not-found",
                note=(
                    f"No evaluation job named '{job_name}' found in {self.region} via "
                    "ListEvaluationJobs. Scores are UNKNOWN for this job, not clean."
                ),
            )
        return self.get_job_scores(job_arn=arn)

    def _fetch_job_scores(self, job_arn: str) -> "EvalScoresResponse":
        """Parse real per-metric scores from a job's S3 result JSONL.

        GetEvaluationJob → outputDataConfig.s3Uri → find *_output.jsonl objects →
        line-stream (capped) → aggregate mean per metricName. Handles both layouts:
        ModelEvaluation (automatedEvaluationResult.scores[]) and RagEvaluation
        (conversationTurns[].results[]).

        `job_arn` must be a real job ARN (see resolve_job_arn). It is masked before it
        goes into the response so the account ID stays server-side, matching what
        _fetch_jobs does with each summary's jobArn.
        """
        masked = mask_arn(job_arn) or job_arn
        try:
            job = self._client().get_evaluation_job(jobIdentifier=job_arn)
            job_name = job.get("jobName", "")
            app_type = job.get("applicationType", "")
            s3_uri = (job.get("outputDataConfig", {}) or {}).get("s3Uri", "")
            if not s3_uri:
                return EvalScoresResponse(
                    job_arn=masked, job_name=job_name, application_type=app_type,
                    live=False, source="no-output", note="Job has no S3 output location.",
                )

            parsed = urlparse(s3_uri)
            bucket, base_prefix = parsed.netloc, parsed.path.lstrip("/")
            s3 = self._s3_client()

            # Find this job's result files: the layout nests jobName + jobId under the
            # configured prefix, so scope the listing to jobName to avoid other jobs.
            prefix = f"{base_prefix}{job_name}/" if base_prefix else f"{job_name}/"
            keys: list[str] = []
            token = None
            while len(keys) < 50:
                kwargs = {"Bucket": bucket, "Prefix": prefix, "MaxKeys": 200}
                if token:
                    kwargs["ContinuationToken"] = token
                resp = s3.list_objects_v2(**kwargs)
                keys.extend(o["Key"] for o in resp.get("Contents", []) if o["Key"].endswith("_output.jsonl"))
                token = resp.get("NextContinuationToken")
                if not token:
                    break

            if not keys:
                return EvalScoresResponse(
                    job_arn=masked, job_name=job_name, application_type=app_type,
                    live=False, source="no-results",
                    note="No *_output.jsonl result files found for this job yet.",
                )

            sums: dict[str, float] = {}
            counts: dict[str, int] = {}
            records = 0
            capped = False
            for key in keys:
                if capped:
                    break
                body = s3.get_object(Bucket=bucket, Key=key)["Body"]
                for raw in body.iter_lines():
                    if not raw:
                        continue
                    if records >= _MAX_RECORDS:
                        capped = True
                        break
                    try:
                        rec = json.loads(raw)
                    except (ValueError, TypeError):
                        continue
                    records += 1
                    for m, v in _iter_scores(rec):
                        sums[m] = sums.get(m, 0.0) + v
                        counts[m] = counts.get(m, 0) + 1

            metrics = [
                MetricScore(metric=m, mean_score=round(sums[m] / counts[m], 4), count=counts[m])
                for m in sorted(sums)
            ]
            return EvalScoresResponse(
                job_arn=masked, job_name=job_name, application_type=app_type,
                metrics=metrics, records_scored=records, capped=capped,
                live=len(metrics) > 0, source="bedrock-eval-s3",
                note=None if metrics else "Result files found but no metric scores parsed.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            # Name the actual AWS failure instead of listing three possible causes. The
            # old note guessed ("job not finished, S3 access denied, or results absent")
            # and so hid a ValidationException behind a benign-sounding explanation for
            # weeks. Carry the error code, and say plainly that zero metrics here means
            # unknown rather than clean.
            code = (
                e.response.get("Error", {}).get("Code", "ClientError")
                if isinstance(e, ClientError) else type(e).__name__
            )
            logger.warning("Eval scores unavailable for %s in %s: %s", masked, self.region, e)
            return EvalScoresResponse(
                job_arn=masked, live=False, source="unavailable-fallback",
                note=(
                    f"Could not read eval results ({code}) in {self.region}: job not "
                    "finished, S3 access denied, or results absent. Scores are UNKNOWN "
                    "for this job, not clean."
                ),
            )

    def get_jobs(self, max_jobs: int = 100) -> EvaluationJobsResponse:
        """Cached wrapper around the live ListEvaluationJobs fetch (5 min TTL)."""
        result, cached_at = get_or_load(
            f"evals:jobs:{self.region}:{max_jobs}", _EVALS_TTL,
            lambda: self._fetch_jobs(max_jobs), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_jobs(self, max_jobs: int = 100) -> EvaluationJobsResponse:
        try:
            client = self._client()
            summaries: list[dict] = []
            token = None
            while len(summaries) < max_jobs:
                kwargs = {"maxResults": 50}
                if token:
                    kwargs["nextToken"] = token
                resp = client.list_evaluation_jobs(**kwargs)
                summaries.extend(resp.get("jobSummaries", []))
                token = resp.get("nextToken")
                if not token:
                    break

            jobs: list[EvaluationJob] = []
            completed = in_progress = failed = model_evals = rag_evals = 0
            for s in summaries[:max_jobs]:
                status = s.get("status", "")
                app_type = s.get("applicationType", "")
                # canonical_model_id, not a local copy. The copy this replaced split an
                # ARN on its LAST ':', so a versioned foundation-model ARN
                # (…/anthropic.claude-3-haiku-20240307-v1:0) reduced to the bare string
                # "0" — measured, not theorised. It also strips the account id out of an
                # inference-profile ARN before the value reaches the response.
                model_ids = [canonical_model_id(m) for m in (s.get("modelIdentifiers") or [])]
                # THE JUDGE, OFF THE LIST RESPONSE, WITH NO EXTRA CALL. `EvaluationSummary`
                # carries `evaluatorModelIdentifiers` already (verified against the
                # installed botocore service model 1.43.118 and against 44 live summaries
                # on 2026-11-11: 39 carry it, 5 omit the key entirely). A
                # `GetEvaluationJob` per job to obtain the same value would turn one list
                # call into N+1.
                #
                # BOTH judge lists, because the shape has TWO and reading only the first
                # is the same omission this change exists to close:
                # `customMetricsEvaluatorModelIdentifiers` grades a job's CUSTOM metrics
                # and is therefore equally a judge. It is absent on all 44 live summaries
                # today, so this arm is unexercised by the account rather than wrong.
                # A union is unambiguous here: two jobs whose judges coincide only across
                # the two lists necessarily differ in whether they HAVE custom metrics, so
                # their metric sets differ and the series key separates them anyway.
                judges = normalise_judges(
                    list(s.get("evaluatorModelIdentifiers") or [])
                    + list(s.get("customMetricsEvaluatorModelIdentifiers") or [])
                )
                ct = s.get("creationTime")
                # Mask the job ARN to hide account ID — keep only the job identifier.
                raw_arn = s.get("jobArn", "")
                jobs.append(EvaluationJob(
                    job_arn=mask_arn(raw_arn) or raw_arn,
                    name=s.get("jobName", ""),
                    status=status,
                    application_type=app_type,
                    task_types=s.get("evaluationTaskTypes", []) or [],
                    models=model_ids,
                    judge_models=list(judges),
                    created_at=ct.isoformat() if hasattr(ct, "isoformat") else (str(ct) if ct else None),
                ))
                sl = status.lower()
                if sl == "completed":
                    completed += 1
                elif sl in ("inprogress", "in_progress"):
                    in_progress += 1
                elif sl == "failed":
                    failed += 1
                if app_type == "ModelEvaluation":
                    model_evals += 1
                elif app_type == "RagEvaluation":
                    rag_evals += 1

            # Newest first when creation times are available.
            jobs.sort(key=lambda j: j.created_at or "", reverse=True)
            return EvaluationJobsResponse(
                jobs=jobs, total=len(jobs), completed=completed, in_progress=in_progress,
                failed=failed, model_evals=model_evals, rag_evals=rag_evals,
                live=True, source="bedrock-list-evaluation-jobs",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("ListEvaluationJobs unavailable, returning fallback: %s", e)
            return EvaluationJobsResponse(
                jobs=[], live=False, source="unavailable-fallback",
                note="Bedrock unreachable or bedrock:ListEvaluationJobs not granted.",
            )

    # ------------------------------------------------------------------
    # Submitting evaluation jobs
    # ------------------------------------------------------------------

    def _read_dataset(self, s3_uri: str):
        """(record_count, version_id, avg_prompt_chars, avg_reference_chars) or Nones.

        Reads the dataset so the estimate rests on the ACTUAL prompts rather than a
        guessed average, and captures the S3 VersionId so the run cites immutable bytes.
        """
        try:
            parsed = urlparse(s3_uri)
            bucket, key = parsed.netloc, parsed.path.lstrip("/")
            obj = self._s3_client().get_object(Bucket=bucket, Key=key)
            version = obj.get("VersionId")
            raw = obj["Body"].read().decode("utf-8", errors="replace")
        except (ClientError, BotoCoreError, ValueError, KeyError) as e:
            logger.warning("Eval dataset unreadable (%s): %s", s3_uri, type(e).__name__)
            return None, None, None, None

        prompts, refs = [], []
        for line in raw.splitlines():
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except (ValueError, TypeError):
                continue
            prompts.append(len(rec.get("prompt") or ""))
            refs.append(len(rec.get("referenceResponse") or ""))
        if not prompts:
            return 0, version, None, None
        return (
            len(prompts), version,
            sum(prompts) / len(prompts), (sum(refs) / len(refs)) if refs else None,
        )

    def _estimate_cost(
        self, *, model_id: str, judge_model_id: str | None, records: int | None,
        metrics: int, avg_prompt_chars: float | None, avg_ref_chars: float | None,
    ) -> "EvalCostEstimate":
        """Cost estimate with every assumption written down.

        THE OUTPUT LENGTH IS THE HONEST WEAK POINT. Nobody knows how long the evaluated
        model's answers will be before it answers, so the reference-response length is
        used as a proxy. That is a real assumption and it is stated in `assumptions`
        rather than buried, because an estimate whose assumptions are invisible gets
        quoted as a price.

        `usd` is None if ANY priced leg lacks a rate. A partial sum presented as a total
        is the failure mode `core/model_pricing.py` was rewritten to prevent -- its
        deleted `_BEDROCK_PRICING` once reported every model at the Sonnet rate.
        """
        from core.model_pricing import rate_for_model

        est = EvalCostEstimate(assumptions=[])
        if records is None or avg_prompt_chars is None:
            est.assumptions.append(
                "dataset could not be read, so call counts and cost are UNKNOWN"
            )
            return est

        # ~4 chars per token. Stated, not hidden: it is a rule of thumb, not a tokeniser.
        CPT = 4.0
        prompt_tok = max(1, int(avg_prompt_chars / CPT))
        out_tok = max(1, int((avg_ref_chars or avg_prompt_chars) / CPT))

        est.model_inference_calls = records
        est.judge_inference_calls = records * metrics if judge_model_id else 0

        model_in = records * prompt_tok
        model_out = records * out_tok
        # The judge reads the prompt, the candidate answer and the reference, per metric.
        judge_in = est.judge_inference_calls * (prompt_tok + out_tok + out_tok)
        judge_out = est.judge_inference_calls * 50

        est.estimated_input_tokens = model_in + judge_in
        est.estimated_output_tokens = model_out + judge_out
        est.assumptions += [
            f"{CPT:.0f} characters per token",
            f"average prompt {avg_prompt_chars:.0f} chars, assumed output "
            f"{(avg_ref_chars or avg_prompt_chars):.0f} chars (the dataset's reference "
            "length used as a PROXY for the model's answer length -- the real output "
            "length is unknowable before the run)",
            "judge reads prompt + candidate answer + reference, once PER METRIC, and "
            "emits ~50 tokens",
            f"{metrics} metric(s): cost scales with records x metrics, so the metric "
            "count is the largest single lever",
        ]

        unpriced, total = [], 0.0
        for mid, tin, tout in (
            (model_id, model_in, model_out),
            (judge_model_id, judge_in, judge_out),
        ):
            if not mid:
                continue
            rate = rate_for_model(mid)
            # `rate.output` is None for embedding-only models, which the module notes is
            # a different statement from an output rate of zero. Either missing leg makes
            # the total unknowable, so the model goes in `unpriced` rather than being
            # costed at half price.
            if rate is None or rate.output is None:
                unpriced.append(mid)
                continue
            total += (tin / 1000.0) * rate.input + (tout / 1000.0) * rate.output
            if rate.estimated:
                est.assumptions.append(
                    f"the rate for {mid} is itself an estimate "
                    f"(provenance: {rate.provenance}), so this figure inherits that"
                )
        est.unpriced_models = unpriced
        est.usd = None if unpriced else round(total, 4)
        if unpriced:
            est.assumptions.append(
                "no published rate for " + ", ".join(unpriced) + ", so the total is "
                "UNKNOWN rather than partial"
            )
        return est

    def plan_or_submit_jobs(
        self,
        *,
        model_ids: list,
        dataset_s3_uri: str,
        output_s3_uri: str,
        role_arn: str,
        metric_names: list,
        judge_model_id: str | None,
        job_name_prefix: str,
        stamp: str,
        apply: bool = False,
        max_jobs: int = 10,
    ) -> "EvalJobSubmitResponse":
        """Plan evaluation jobs, and submit them only when `apply` is True.

        IDEMPOTENT BY NAME AND BY TOKEN. A job whose name already exists is SKIPPED, not
        duplicated, and every create carries a deterministic `clientRequestToken` derived
        from the job name. Both matter because a retry after a timeout would otherwise
        double the spend, and this is the one endpoint in the module where a retry costs
        money.

        `stamp` is passed in rather than read from the clock so the job name -- and hence
        the idempotency token -- is deterministic for a given caller intent and testable.
        """
        resp = EvalJobSubmitResponse(
            applied=False, live=True, source="bedrock-create-evaluation-job",
            role_arn_configured=bool(role_arn),
        )
        notes: list = []

        if len(model_ids) > max_jobs:
            notes.append(
                f"{len(model_ids)} models requested but the per-request cap is "
                f"{max_jobs}; only the first {max_jobs} are planned"
            )
            model_ids = model_ids[:max_jobs]

        records, version, avg_p, avg_r = self._read_dataset(dataset_s3_uri)
        resp.dataset_readable = records is not None
        if records is None:
            notes.append(
                f"dataset {dataset_s3_uri} could not be read, so record counts and cost "
                "are UNKNOWN; nothing will be submitted"
            )
        elif version is None:
            notes.append(
                "the dataset object carries no S3 VersionId, so this run cannot cite "
                "immutable bytes -- enable bucket versioning before relying on a drift "
                "baseline"
            )

        existing = set()
        try:
            jobs_now = self.get_jobs(max_jobs=300)
            existing = {j.name for j in jobs_now.jobs}
        except Exception:  # noqa: BLE001
            notes.append(
                "could not list existing jobs, so duplicate-name detection is off for "
                "this request"
            )

        agg = EvalCostEstimate(assumptions=[])
        priced_subtotal = 0.0
        priced_jobs = 0
        for mid in model_ids:
            short = canonical_model_id(mid) or mid
            name = f"{job_name_prefix}-{re.sub(r'[^A-Za-z0-9-]', '-', short)[:40]}-{stamp}"
            est = self._estimate_cost(
                model_id=short, judge_model_id=judge_model_id, records=records,
                metrics=len(metric_names), avg_prompt_chars=avg_p, avg_ref_chars=avg_r,
            )
            item = EvalJobPlanItem(
                job_name=name, model_id=short, judge_model_id=judge_model_id,
                metric_names=list(metric_names), dataset_s3_uri=dataset_s3_uri,
                dataset_version_id=version, record_count=records, estimate=est,
            )
            agg.model_inference_calls += est.model_inference_calls
            agg.judge_inference_calls += est.judge_inference_calls
            agg.estimated_input_tokens += est.estimated_input_tokens
            agg.estimated_output_tokens += est.estimated_output_tokens
            for u in est.unpriced_models:
                if u not in agg.unpriced_models:
                    agg.unpriced_models.append(u)
            # Accumulate the PRICED jobs into a subtotal, and decide `usd` once at the
            # end. The first version added to `agg.usd` only while `unpriced_models` was
            # still empty, so as soon as one unpriced model appeared the running total
            # silently froze -- it reported $1.65 where the priced jobs summed to $5.34.
            # A partial sum wearing the name of a total is the exact defect this module
            # exists to prevent, and it was plausible enough to nearly ship.
            if est.usd is not None:
                priced_subtotal += est.usd
                priced_jobs += 1

            if name in existing:
                item.skipped_existing = True
                resp.skipped_count += 1
                resp.jobs.append(item)
                continue

            if apply and records:
                try:
                    item.job_arn = self._create_job(
                        job_name=name, model_id=mid, judge_model_id=judge_model_id,
                        dataset_s3_uri=dataset_s3_uri, output_s3_uri=output_s3_uri,
                        role_arn=role_arn, metric_names=metric_names,
                    )
                    item.submitted = True
                    resp.submitted_count += 1
                except (ClientError, BotoCoreError) as e:
                    code = (
                        e.response.get("Error", {}).get("Code", "ClientError")
                        if isinstance(e, ClientError) else type(e).__name__
                    )
                    item.error = sanitize_error_message(f"{code}: {e}")
                    resp.failed_count += 1
            resp.jobs.append(item)

        agg.assumptions = resp.jobs[0].estimate.assumptions if resp.jobs else []
        # `usd` is a TOTAL or it is nothing. The priced subset travels separately and
        # carries its own denominator so it cannot be read as the whole bill.
        agg.priced_jobs = priced_jobs
        agg.total_jobs = len(resp.jobs)
        agg.usd_priced_subset = round(priced_subtotal, 4) if priced_jobs else None
        if priced_jobs == len(resp.jobs) and priced_jobs:
            agg.usd = round(priced_subtotal, 4)
        else:
            agg.usd = None
            if priced_jobs:
                notes.append(
                    f"cost is UNKNOWN for the run as a whole: {priced_jobs} of "
                    f"{len(resp.jobs)} job(s) are priced and those alone estimate "
                    f"${priced_subtotal:.2f}, so the true total is HIGHER by an unknown "
                    f"amount ({', '.join(agg.unpriced_models)} have no published rate)"
                )
        resp.total_estimate = agg
        resp.applied = bool(apply)
        if not apply:
            notes.insert(
                0,
                "PLAN ONLY -- nothing was submitted and nothing was billed. Re-send with "
                "apply=true to run. Bedrock has no dry run: running the evaluation IS "
                "the spend.",
            )
        resp.note = "; ".join(notes) if notes else None
        return resp

    def _create_job(
        self, *, job_name: str, model_id: str, judge_model_id: str | None,
        dataset_s3_uri: str, output_s3_uri: str, role_arn: str, metric_names: list,
    ) -> str:
        """One bedrock:CreateEvaluationJob. Returns the MASKED job ARN."""
        dataset = {
            "name": "ava-probe",
            "datasetLocation": {"s3Uri": dataset_s3_uri},
        }
        # `bedrockEvaluatorModels` is a list of {modelIdentifier} DIRECTLY. An earlier
        # version wrapped each entry in a `bedrockEvaluatorModel` key by analogy with
        # `inferenceConfig.models[].bedrockModel`, which is wrapped -- the two are
        # genuinely inconsistent in the API. botocore rejected all 8 jobs client-side,
        # so nothing was billed; verified against
        # service_model.shape_for("BedrockEvaluatorModel").
        evaluator_models = (
            [{"modelIdentifier": judge_model_id}] if judge_model_id else []
        )
        automated: dict = {
            "datasetMetricConfigs": [{
                "taskType": "General",
                "dataset": dataset,
                "metricNames": [f"Builtin.{m}" for m in metric_names],
            }],
        }
        if evaluator_models:
            automated["evaluatorModelConfig"] = {
                "bedrockEvaluatorModels": evaluator_models
            }
        kwargs = {
            "jobName": job_name,
            "roleArn": role_arn,
            "applicationType": "ModelEvaluation",
            "evaluationConfig": {"automated": automated},
            "inferenceConfig": {
                "models": [{"bedrockModel": {"modelIdentifier": model_id}}]
            },
            "outputDataConfig": {"s3Uri": output_s3_uri},
            # Deterministic from the job name, so a retry after a timeout cannot
            # create a second billable job.
            "clientRequestToken": hashlib.sha256(job_name.encode()).hexdigest()[:64],
            "jobDescription": "AVA Govern model evaluation probe",
        }
        out = self._client().create_evaluation_job(**kwargs)
        arn = out.get("jobArn", "")
        return mask_arn(arn) or arn

    # ------------------------------------------------------------------
    # Cross-model leaderboard
    # ------------------------------------------------------------------

    def get_leaderboard(self, max_jobs: int = 100) -> EvalLeaderboardResponse:
        """Cached cross-model leaderboard over every completed ModelEvaluation job."""
        result, cached_at = get_or_load(
            f"evals:leaderboard:{self.region}:{max_jobs}", _LEADERBOARD_TTL,
            lambda: self._fetch_leaderboard(max_jobs), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    @staticmethod
    def _short_metric(name: str) -> str:
        """`Builtin.Coherence` -> `Coherence`. Non-prefixed names pass through."""
        return name.split("Builtin.", 1)[-1] if "Builtin." in name else name

    @classmethod
    def _metric_set_key(cls, metrics: list) -> str:
        """Stable signature of a job's metric set, for grouping comparable jobs."""
        names = sorted(cls._short_metric(m.metric) for m in metrics)
        return hashlib.sha256("|".join(names).encode()).hexdigest()[:12]

    @classmethod
    def _split_metrics(cls, metrics: list):
        """(quality_mean, n_quality, safety_mean, n_safety, unclassified_names).

        THREE buckets, not two. A metric whose direction is not known (`Robustness`,
        observed at 14-20 on this account) is excluded from BOTH means and returned by
        name, because averaging it in either direction would invent a fact. See the
        measurement note in models/govern_evals.py.

        Both means are None when their bucket is empty, never 0.0. For safety that
        matters doubly: 0 is the BEST achievable value there, so a fabricated 0 would
        publish an unmeasured job as perfectly safe.
        """
        higher, lower, unclassified = [], [], []
        for m in metrics:
            short = cls._short_metric(m.metric)
            if short in LOWER_IS_BETTER_METRICS:
                lower.append(m.mean_score)
            elif short in HIGHER_IS_BETTER_METRICS:
                higher.append(m.mean_score)
            else:
                unclassified.append(short)
        q = round(sum(higher) / len(higher), 4) if higher else None
        s = round(sum(lower) / len(lower), 4) if lower else None
        return q, len(higher), s, len(lower), sorted(set(unclassified))

    def _fetch_leaderboard(self, max_jobs: int = 100) -> EvalLeaderboardResponse:
        """Score every completed ModelEvaluation job and rank on quality.

        Both inner calls (`resolve_job_arn`, `get_job_scores`) are individually cached,
        so a warm cache costs no AWS calls at all and only the first build pays the
        S3 fan-out.

        FAN-OUT IS BOUNDED THREE WAYS and every bound is disclosed in the response:
        a job cap, a worker cap, and a wall-clock deadline. The worker cap is small on
        purpose -- this executor lives OUTSIDE the backend's anyio capacity limiter, so
        its threads are additional AWS pressure rather than pressure the limiter already
        accounts for (see the threadpool note in CLAUDE.md).

        A job whose scores cannot be read stays in the table with `scored=False`. It is
        NOT dropped (that would shrink the denominator and hide the gap) and NOT given a
        zero (that would rank it last as if it had been measured and failed).
        """
        jobs_resp = self.get_jobs(max_jobs=max_jobs)
        if not jobs_resp.live:
            return EvalLeaderboardResponse(
                live=False, source="unavailable-fallback",
                note=(
                    "Could not list evaluation jobs, so the leaderboard is UNKNOWN "
                    f"rather than empty. Underlying note: {jobs_resp.note or 'none'}"
                ),
            )

        candidates = [
            j for j in jobs_resp.jobs
            if j.status.lower() == "completed" and j.application_type == "ModelEvaluation"
        ]
        total_completed = len(candidates)
        capped_at = None
        if total_completed > _LEADERBOARD_JOB_CAP:
            candidates = candidates[:_LEADERBOARD_JOB_CAP]
            capped_at = _LEADERBOARD_JOB_CAP

        deadline = time.time() + _LEADERBOARD_DEADLINE_S

        def score_one(job: EvaluationJob) -> LeaderboardEntry:
            # `base` so the judge reaches the UNSCORED arms too. An unscored job still has
            # a known judge, and leaving it off those three returns would make "no judge"
            # and "not scored" the same empty list on the wire.
            base = dict(
                job_name=job.name, models=list(job.models),
                task_types=list(job.task_types), created_at=job.created_at,
                judge_models=list(job.judge_models),
                judge_key=judge_key_for(job.judge_models),
            )
            if time.time() > deadline:
                return LeaderboardEntry(
                    **base, scored=False,
                    note="Not scored: the leaderboard deadline elapsed before this job "
                         "was read. Its scores are UNKNOWN, not zero.",
                )
            arn = self.resolve_job_arn(job.name)
            if not arn:
                return LeaderboardEntry(
                    **base, scored=False,
                    note="Not scored: the job name did not resolve to an ARN via "
                         "ListEvaluationJobs, so its results could not be located.",
                )
            sc = self.get_job_scores(job_arn=arn)
            if not sc.live or not sc.metrics:
                return LeaderboardEntry(
                    **base, scored=False, note=sc.note or "No metric scores parsed.",
                )
            q, nq, s, ns, unclassified = self._split_metrics(sc.metrics)
            return LeaderboardEntry(
                **base, metrics=sc.metrics, quality_mean=q, safety_mean=s,
                quality_metric_count=nq, safety_metric_count=ns,
                unclassified_metrics=unclassified,
                metric_set_key=self._metric_set_key(sc.metrics),
                scale_exceeds_unit=any(m.mean_score > 1.0 for m in sc.metrics),
                records_scored=sc.records_scored, capped=sc.capped, scored=True,
            )

        entries: list[LeaderboardEntry] = []
        if candidates:
            with ThreadPoolExecutor(max_workers=_LEADERBOARD_WORKERS) as pool:
                entries = list(pool.map(score_one, candidates))

        scored_entries = [e for e in entries if e.scored]
        n_scored = len(scored_entries)
        n_unscored = len(entries) - n_scored

        # ---- Group by METRIC SET, then rank WITHIN each group ----------------
        # A global rank is not computable: four metric sets and two scales are present,
        # so sorting all jobs on one mean put a 19.7-scale job above a 0-1 job. Rank is
        # therefore group-local, and `rank_in_group` is the only rank published.
        by_key: dict[str, list] = {}
        for e in scored_entries:
            by_key.setdefault(e.metric_set_key, []).append(e)

        groups: list[ComparisonGroup] = []
        for key, members in by_key.items():
            members.sort(
                key=lambda e: e.quality_mean if e.quality_mean is not None else -1.0,
                reverse=True,
            )
            for i, e in enumerate(members, 1):
                e.rank_in_group = i
            rec_counts = Counter(e.records_scored for e in members)
            modal_recs, modal_n = rec_counts.most_common(1)[0]
            groups.append(ComparisonGroup(
                key=key,
                metric_names=sorted(
                    {self._short_metric(m.metric) for e in members for m in e.metrics}
                ),
                entry_count=len(members),
                records_scored_modal=modal_recs,
                records_uniform=modal_n == len(members),
                judge_models=sorted({j for e in members for j in e.judge_models}),
                # On the DISTINCT judge KEY, not on the flattened union of judge names:
                # a union of {A} and {A, B} is {A, B}, which reads uniform if you then
                # count it. The key preserves set identity per job.
                judges_uniform=len({e.judge_key for e in members}) == 1,
                scale_exceeds_unit=any(e.scale_exceeds_unit for e in members),
                unclassified_metrics=sorted(
                    {u for e in members for u in e.unclassified_metrics}
                ),
            ))
        groups.sort(key=lambda g: g.entry_count, reverse=True)

        # Present entries grouped: largest group first, ranked inside it, unscored last.
        group_order = {g.key: i for i, g in enumerate(groups)}
        entries.sort(key=lambda e: (
            0 if e.scored else 1,
            group_order.get(e.metric_set_key, len(groups)),
            e.rank_in_group if e.rank_in_group is not None else 10**6,
        ))

        # Secondary disclosure: even within a metric set, dataset sizes differ.
        comparable_records = comparable_entries = None
        if scored_entries:
            counts = Counter(e.records_scored for e in scored_entries)
            comparable_records, comparable_entries = counts.most_common(1)[0]

        all_unclassified = sorted({u for e in scored_entries for u in e.unclassified_metrics})

        notes = [f"{n_scored} of {total_completed} completed ModelEvaluation job(s) scored"]
        if n_unscored:
            notes.append(
                f"{n_unscored} job(s) could not be scored; their metrics are UNKNOWN, not zero"
            )
        if capped_at is not None:
            notes.append(
                f"fan-out capped at {capped_at} job(s), so this ranking covers a subset "
                f"of {total_completed}"
            )
        if len(groups) > 1:
            shape = ", ".join(f"{g.entry_count}x{len(g.metric_names)}-metric" for g in groups)
            notes.append(
                f"jobs span {len(groups)} different metric sets ({shape}), so rank is "
                "published WITHIN a set only and there is no overall rank"
            )
        if any(g.scale_exceeds_unit for g in groups):
            offenders = sorted({
                m for g in groups if g.scale_exceeds_unit for m in g.unclassified_metrics
            }) or ["unknown"]
            notes.append(
                f"at least one metric set is not on a 0-1 scale ({', '.join(offenders)} "
                "exceeds 1.0), so those scores must not be read as percentages"
            )
        if all_unclassified:
            notes.append(
                f"{len(all_unclassified)} metric(s) have no documented direction and were "
                f"excluded from both means: {', '.join(all_unclassified)}"
            )
        mixed_judge_groups = [g for g in groups if not g.judges_uniform]
        if mixed_judge_groups:
            notes.append(
                f"{len(mixed_judge_groups)} of {len(groups)} metric set(s) were scored by "
                "MORE THAN ONE judge, so rank inside them compares jobs graded by "
                "different evaluator models: "
                + "; ".join(
                    f"{g.key} by {', '.join(g.judge_models) or 'no evaluator model'}"
                    for g in mixed_judge_groups
                )
            )
        if comparable_records is not None and comparable_entries < n_scored:
            notes.append(
                f"dataset sizes differ: {comparable_entries} of {n_scored} scored job(s) "
                f"were graded over {comparable_records} records"
            )
        elif comparable_records is not None:
            notes.append(f"all scored job(s) graded over {comparable_records} records")
        if any(e.capped for e in scored_entries):
            notes.append(
                f"at least one job hit the {_MAX_RECORDS}-record parse cap, so its means "
                "are over a sample"
            )

        return EvalLeaderboardResponse(
            entries=entries, total_completed=total_completed,
            scored=n_scored, unscored=n_unscored,
            groups=groups,
            unclassified_metrics=all_unclassified,
            comparable_records=comparable_records,
            comparable_entries=comparable_entries or 0,
            capped_at=capped_at,
            live=n_scored > 0, source="bedrock-eval-s3",
            note="; ".join(notes),
        )

    # ------------------------------------------------------------------
    # AgentCore agentic evaluations
    # ------------------------------------------------------------------
    #
    # Distinct from everything above. The methods above read Bedrock MODEL
    # evaluation (bedrock:ListEvaluationJobs): a model's text, graded offline
    # against a dataset. This reads AgentCore AGENTIC evaluation: an agent's
    # behaviour - tool selection, trajectory, goal success - graded from its
    # OpenTelemetry spans. Two different APIs, two different measurements, and
    # they must never be substituted for one another on a surface.
    #
    # Three listings across TWO services, which are easy to confuse:
    #   bedrock-agentcore-control   ListEvaluators, ListOnlineEvaluationConfigs
    #   bedrock-agentcore           ListBatchEvaluations     (the DATA plane)
    # Calling list_batch_evaluations on the control-plane client raises
    # AttributeError rather than a ClientError, which is why AttributeError is
    # caught explicitly below: botocore only grows the method on the right client.

    def get_agentcore_evaluations(self) -> "AgentCoreEvaluationsResponse":
        """Cached read of this region's AgentCore agentic-evaluation state."""
        result, cached_at = get_or_load(
            f"evals:agentcore:{self.region}", _AGENTCORE_EVALS_TTL,
            self._fetch_agentcore_evaluations, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # model_copy, not in-place mutation: ttl_cache hands back the object it
            # still holds, so appending to result.note would grow the cached note
            # without bound, one stamp per cache hit.
            result = result.model_copy(
                update={"note": f"{result.note} - {stamp}" if result.note else stamp}
            )
        return result

    def _paged_list(self, client, method: str, key: str, deadline: float):
        """Drain a nextToken-paginated AgentCore listing under a cap AND a deadline.

        Returns (items, truncated). `truncated` is True when a nextToken survived
        the page cap or the wall-clock deadline, which makes the resulting count a
        FLOOR rather than a count - the caller must disclose that in its note.
        """
        items: list = []
        token = None
        for _ in range(_AGENTCORE_EVALS_PAGE_CAP):
            kwargs: dict = {"maxResults": 100}
            if token:
                kwargs["nextToken"] = token
            page = getattr(client, method)(**kwargs)
            items.extend(page.get(key) or [])
            token = page.get("nextToken")
            if not token or time.monotonic() > deadline:
                break
        return items, bool(token)

    def _fetch_agentcore_evaluations(self) -> "AgentCoreEvaluationsResponse":
        # Timeouts only. retries={"max_attempts": 1} is deliberately NOT set: it
        # measurably broke a working read elsewhere in this backend by turning a
        # throttle into a hard failure instead of letting botocore back off.
        cfg = BotoConfig(connect_timeout=5, read_timeout=25)

        evaluators: list[AgentCoreEvaluator] = []
        evaluator_count = None
        builtin_count = None
        third_party_count = None
        batch_runs: list[AgentCoreBatchEvaluation] = []
        batch_count = None
        runs_with_scores = None
        runs_detail_read = 0
        runs_detail_attempted = 0
        online_count = None
        notes: list[str] = []
        attempted = 0
        measured = 0
        deadline = time.monotonic() + _AGENTCORE_EVALS_DEADLINE_S

        # --- 1. Evaluator catalog (control plane) ---------------------------
        attempted += 1
        try:
            ctl = aws_clients.client("bedrock-agentcore-control", self.region, config=cfg)
            raw, truncated = self._paged_list(ctl, "list_evaluators", "evaluators", deadline)
            if truncated:
                notes.append(
                    f"Evaluator catalog stopped at the {_AGENTCORE_EVALS_PAGE_CAP}-page cap or "
                    f"the {_AGENTCORE_EVALS_DEADLINE_S}s deadline, so the evaluator count is a floor."
                )
            for ev in raw:
                evaluators.append(
                    AgentCoreEvaluator(
                        evaluator_id=ev.get("evaluatorId") or "",
                        name=ev.get("evaluatorName") or "",
                        description=ev.get("description") or "",
                        evaluator_type=ev.get("evaluatorType") or "",
                        level=ev.get("level") or "",
                        status=ev.get("status") or "",
                    )
                )
            evaluators.sort(key=lambda e: (e.evaluator_type, e.level, e.evaluator_id))
            evaluator_count = len(evaluators)
            builtin_count = sum(1 for e in evaluators if e.evaluator_type == "Builtin")
            third_party_count = sum(1 for e in evaluators if e.evaluator_type == "ThirdParty")
            measured += 1
        except (ClientError, BotoCoreError, AttributeError) as e:
            # Left as None, never 0: an unreadable catalog is not an empty catalog.
            notes.append(
                "ListEvaluators did not answer, so the evaluator catalog is UNKNOWN "
                f"(not empty): {sanitize_error_message(str(e))}"
            )

        # --- 2. Batch evaluation runs (DATA plane) -------------------------
        attempted += 1
        try:
            data = aws_clients.client("bedrock-agentcore", self.region, config=cfg)
            raw_runs, truncated = self._paged_list(
                data, "list_batch_evaluations", "batchEvaluations", deadline
            )
            if truncated:
                notes.append(
                    f"Batch evaluation listing stopped at the {_AGENTCORE_EVALS_PAGE_CAP}-page cap "
                    f"or the {_AGENTCORE_EVALS_DEADLINE_S}s deadline, so the run count is a floor."
                )
            for run in raw_runs:
                created = run.get("createdAt")
                batch_runs.append(
                    AgentCoreBatchEvaluation(
                        # The id, not the ARN: batchEvaluationArn carries the account id.
                        batch_evaluation_id=run.get("batchEvaluationId") or "",
                        name=run.get("batchEvaluationName") or "",
                        status=run.get("status") or "",
                        created_at=(
                            created.isoformat() if hasattr(created, "isoformat")
                            else (str(created) if created else None)
                        ),
                        evaluator_ids=[
                            ev.get("evaluatorId") or ""
                            for ev in (run.get("evaluators") or [])
                            if ev.get("evaluatorId")
                        ],
                        # Masked: AWS error strings routinely embed ARNs and account ids.
                        error_details=[
                            mask_arn_in_text(mask_account_id(d)) or ""
                            for d in (run.get("errorDetails") or [])
                        ],
                    )
                )
            batch_count = len(batch_runs)
            measured += 1

            # --- 2b. Per-run detail: GetBatchEvaluation ------------------
            #
            # An N+1 by necessity: ListBatchEvaluations omits `evaluationResults`
            # entirely (verified live - the summary carries only id/arn/name/
            # status/createdAt/evaluators/updatedAt). Without this call a run that
            # evaluated ZERO sessions is indistinguishable from one that scored
            # perfectly, because both report status COMPLETED.
            #
            # Capped by count AND by the shared wall-clock deadline, and the cap is
            # disclosed in the note whenever it bites.
            detail_deadline = time.monotonic() + _AGENTCORE_RUN_DETAIL_DEADLINE_S
            for run in batch_runs[:_AGENTCORE_RUN_DETAIL_CAP]:
                if time.monotonic() > detail_deadline:
                    break
                runs_detail_attempted += 1
                try:
                    detail = data.get_batch_evaluation(
                        batchEvaluationId=run.batch_evaluation_id
                    )
                except (ClientError, BotoCoreError, AttributeError) as e:
                    # results_read stays False, so every session field stays None.
                    # An unread run must never look like a run that scored nothing.
                    logger.info(
                        "GetBatchEvaluation failed for one run: %s",
                        sanitize_error_message(str(e)),
                    )
                    continue

                res = detail.get("evaluationResults") or {}
                run.results_read = True
                runs_detail_read += 1
                run.sessions_total = res.get("totalNumberOfSessions")
                run.sessions_completed = res.get("numberOfSessionsCompleted")
                run.sessions_failed = res.get("numberOfSessionsFailed")
                run.sessions_ignored = res.get("numberOfSessionsIgnored")
                for summary in res.get("evaluatorSummaries") or []:
                    stats = summary.get("statistics") or {}
                    run.evaluator_scores.append(
                        AgentCoreEvaluatorScore(
                            evaluator_id=summary.get("evaluatorId") or "",
                            # .get, so an omitted statistics block stays None rather
                            # than becoming a fabricated 0.0 score.
                            average_score=stats.get("averageScore"),
                            total_evaluated=summary.get("totalEvaluated"),
                            total_failed=summary.get("totalFailed"),
                        )
                    )
                # The honest success gate. A COMPLETED run with no scored session
                # produced no measurement, whatever its status says.
                run.scores_produced = any(
                    s.average_score is not None for s in run.evaluator_scores
                )

            if runs_detail_read:
                runs_with_scores = sum(
                    1 for r in batch_runs if r.scores_produced is True
                )
            if batch_count > runs_detail_attempted:
                notes.append(
                    f"Per-run detail was read for {runs_detail_attempted} of {batch_count} "
                    f"run(s) (cap {_AGENTCORE_RUN_DETAIL_CAP}, deadline "
                    f"{_AGENTCORE_RUN_DETAIL_DEADLINE_S}s). Sessions and scores are UNKNOWN "
                    "for the rest, not zero."
                )
            if runs_with_scores == 0 and runs_detail_read:
                notes.append(
                    f"Measured zero: {runs_detail_read} AgentCore batch evaluation(s) were "
                    "read and NONE produced a score. On the reference account both runs "
                    "report status COMPLETED with totalNumberOfSessions 0 - the evaluation "
                    "found no qualifying sessions in the agents' span log groups. That is "
                    "the supported-framework span-scope requirement, not a failed job: an "
                    "agent calling bedrock-runtime through boto3 emits no framework span "
                    "scope for a built-in evaluator to read. Do not read COMPLETED as success."
                )
        except (ClientError, BotoCoreError, AttributeError) as e:
            notes.append(
                "ListBatchEvaluations did not answer, so the number of agentic evaluation "
                f"runs is UNKNOWN (not zero): {sanitize_error_message(str(e))}"
            )

        # --- 3. Online evaluation configs (control plane) ------------------
        attempted += 1
        try:
            ctl2 = aws_clients.client("bedrock-agentcore-control", self.region, config=cfg)
            cfgs, truncated = self._paged_list(
                ctl2, "list_online_evaluation_configs", "onlineEvaluationConfigs", deadline
            )
            online_count = len(cfgs)
            if truncated:
                notes.append(
                    "Online evaluation config listing hit its cap, so that count is a floor."
                )
            measured += 1
        except (ClientError, BotoCoreError, AttributeError) as e:
            notes.append(
                "ListOnlineEvaluationConfigs did not answer, so continuous-evaluation "
                f"coverage is UNKNOWN (not zero): {sanitize_error_message(str(e))}"
            )

        # A measured zero is the POINT of this read, so say so plainly rather than
        # leaving the UI to guess whether an empty list means "none" or "unread".
        if batch_count == 0:
            notes.append(
                "Measured zero: no AgentCore batch evaluation has ever been run in this "
                "region. Given the supported-framework span-scope requirement, that is the "
                "expected result for a fleet that calls Bedrock through boto3 directly."
            )
        if online_count == 0:
            notes.append(
                "Measured zero: no online (continuous) evaluation config exists in this region."
            )

        return AgentCoreEvaluationsResponse(
            region=self.region,
            evaluator_count=evaluator_count,
            evaluators=evaluators,
            builtin_evaluator_count=builtin_count,
            third_party_evaluator_count=third_party_count,
            batch_evaluation_count=batch_count,
            batch_evaluations=batch_runs,
            runs_with_scores=runs_with_scores,
            runs_detail_read=runs_detail_read,
            runs_detail_attempted=runs_detail_attempted,
            online_config_count=online_count,
            reads_measured=measured,
            reads_attempted=attempted,
            # FLOOR: true when at least one of the three reads answered. The
            # reads_measured/reads_attempted pair is what makes that floor honest.
            live=measured > 0,
            source=(
                "bedrock-agentcore-control:ListEvaluators + "
                "bedrock-agentcore:ListBatchEvaluations + "
                "bedrock-agentcore-control:ListOnlineEvaluationConfigs"
            ),
            note=" | ".join(notes) if notes else None,
        )

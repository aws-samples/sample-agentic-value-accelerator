"""Measured AWS Responsible-AI posture across the eight dimensions.

WHAT CHANGED, AND WHY IT IS NOT "MAKE IT GREEN"
-----------------------------------------------
`/govern/safety` graded TWO of the eight AWS Responsible-AI dimensions from a single
input (per-agent Bedrock guardrail attachment) and excluded the other six with a
per-dimension "no AWS source" reason. The exclusions were honest about the join never
having been made, and wrong about the APIs not existing. Verified against the pinned
botocore 1.43.108 service model and then against the live reference account:

  * `GetGuardrail` carries SIX policy members - `topicPolicy` (-> `topics`, `tier`),
    `contentPolicy`, `wordPolicy`, `sensitiveInformationPolicy`,
    `contextualGroundingPolicy` (-> `filters`) and `automatedReasoningPolicy`. Contextual
    grounding is hallucination control; denied topics are a constraint on what an agent
    may do.
  * `sagemaker:ListModelBiasJobDefinitions` and
    `sagemaker:ListModelExplainabilityJobDefinitions` are dedicated APIs for exactly two
    of the "unmeasurable" dimensions, and `sagemaker:ListModelCards` for a third.
  * `bedrock:ListEnforcedGuardrailsConfiguration` reports ACCOUNT-LEVEL guardrail
    enforcement - a guardrail applied to every inference call in the account, which is
    estate coverage rather than configuration.
  * `bedrock:ListEvaluationJobs` + `GetEvaluationJob` enumerate which builtin metrics
    were actually requested.

Four more dimensions were already measured elsewhere in AVA and simply never joined, so
this service REUSES those reads rather than writing second derivations: the fleet summary
(through the shared `core.guardrail_coverage.derive_guardrail_coverage`),
`/govern/pii/posture`, `/govern/guardrails/automated-reasoning`, `/govern/audit/posture`,
and `probe_agent_killswitch_armable`.

The headline is expected to stay LOW. On the reference account 0 of 7 readable fleet
agents are guardrail-protected, 31 of 38 are unreadable, there are no account-level
enforced guardrail configurations, and every SageMaker Responsible-AI read answers with
zero rows. That is the estate. The goal is that the number is measured over more
dimensions, not that it rises.

THE THINGS THAT WOULD HAVE MADE IT DISHONEST, AND HOW EACH IS BLOCKED
---------------------------------------------------------------------
**A job definition is not a measurement.** `ListModelBiasJobDefinitions` returning rows
means bias monitoring is CONFIGURED. Only `ListMonitoringExecutions(ModelBias)` means it
RAN. So definitions are context signals and executions are the grading signal - a
structural separation, not a convention, because the existence-as-coverage conflation is
exactly what was removed from eight auto-detection probes in this repo and what
`core/guardrail_coverage` exists to prevent.

**Configuration depth cannot be coverage.** All 7 guardrails configure six harmful-content
filters, a managed word list, a 31-entity PII policy and two contextual-grounding filters,
and 0 of the 7 readable fleet agents have any guardrail attached. Those per-policy reads
are therefore CONTEXT: published with their real numbers, never able to move a grade. See
`core/rai_dimension_verdicts` for the rule and the worked example.

**Evaluation-metric coverage cannot be coverage either.** Its denominator is "models the
customer chose to evaluate", selected by their own evaluation activity rather than by the
governed estate. 23 of 23 evaluated models carry a harm metric, a ratio that cannot go low
because a model only enters the denominator by being evaluated. Context, uniformly, for
every dimension.

**Only COMPLETED evaluation jobs count.** 2 of the 35 jobs on the reference account are
Stopped and 3 Failed; neither is evidence that anything was evaluated.

**Zero rows is a measured result, not a failed read.** `PageResult.failed` is the only
thing that produces an unmeasured signal; an empty `items` with `failed=False` produces a
measured zero, which on this surface is usually the true answer. Nothing is ever seeded to
avoid one.

**An empty population is unmeasured, not 0%.** `0/0` is undefined. An account with no
SageMaker endpoint has no bias-monitoring percentage, and `RaiSignal.measured` refuses to
invent one.

NO SCORE VALUES ARE READ HERE
-----------------------------
`GetEvaluationJob`'s output shape carries no numeric member at all - metric VALUES live in
S3 under `outputDataConfig.s3Uri`, and `govern_evals_service` already owns that read
(`source="bedrock-eval-s3"`). This service deliberately publishes only metric NAMES and
counts, so it takes no S3 dependency and cites no score it did not read.

REGION
------
Tier 2, the GOVERNED region (`core.region_config.get_governed_regions()[0]`), resolved by
the caller and passed in. Getting this wrong fails SILENTLY: Bedrock and SageMaker answer
the control-plane region with that region's (usually empty) inventory rather than an
error, so the mistake would surface as a measured zero under a Live badge rather than as a
degrade. The region actually read is published on the response.
"""

from __future__ import annotations

import logging
import time
from typing import Dict, List, Optional, Sequence, Set, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core.aws_paging import paginate_bounded
from core.guardrail_coverage import derive_guardrail_coverage
from core.rai_dimension_verdicts import (
    RaiSignal,
    dimension_verdict,
    measured_signal,
    score_over_dimensions,
    unmeasured_signal,
)
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_rai_posture import (
    RaiDimensionOut,
    RaiEvalMetricCoverage,
    RaiPostureResponse,
    RaiScoreBasisOut,
    RaiSignalOut,
)

logger = logging.getLogger(__name__)

# 5 minutes. Guardrail configuration, a SageMaker Responsible-AI inventory and an audit
# posture barely move minute-to-minute, and the two per-resource fan-outs are the
# expensive part of this read.
_TTL = 300.0

# ── Paging bounds ───────────────────────────────────────────────────────────────
_PAGE = 100
_MAX_ITEMS = 2000
_LIST_BUDGET_S = 8.0

# ── Caps on the two N+1 walks ───────────────────────────────────────────────────
# `GetGuardrail` is one call PER GUARDRAIL and `GetEvaluationJob` one PER COMPLETED JOB;
# neither has a bulk alternative. Both bounds are disclosed in the note when they bite,
# and every resource they skip is counted as UNMEASURED - never as "not configured",
# which would fabricate a finding out of a performance decision. Same shape as
# `_load_scp_policies` in govern_governance_service.
_GUARDRAIL_DETAIL_CAP = 200
_GUARDRAIL_DETAIL_BUDGET_S = 10.0
_EVAL_DETAIL_CAP = 150
# 18s, not 12. Measured in-container 2026-10-23 against 30 completed jobs: a 12s budget
# described 24 of them and left 6 unmeasured, which is correctly DISCLOSED but makes
# `models_evaluated` a floor and the metric-family context ratios slightly understated.
# 18s reads the whole set with room to spare. Not raised further: this walk is the second
# largest contributor to a 61s cold read, and the pre-warmer's headroom is tight.
_EVAL_DETAIL_BUDGET_S = 18.0

# Bounded on purpose, and TIMEOUTS ONLY.
#
# Do NOT add `retries={"max_attempts": 1}`. `max_attempts` counts ATTEMPTS, not retries,
# so 1 means "try once and give up" - measured on this backend 2026-10-23, that turned a
# working Bedrock read into a ThrottlingException degrade. With no `config` at all,
# botocore defaults to 60s connect / 60s read with 5 attempts, roughly ten minutes on a
# single call, and this service makes up to `_GUARDRAIL_DETAIL_CAP + _EVAL_DETAIL_CAP + 8`
# of them. Timeouts bound the call; the service's own deadlines bound the walk.
_BOTO_CONFIG = BotoConfig(connect_timeout=3, read_timeout=8)

_SOURCE = (
    "bedrock:ListGuardrails+GetGuardrail+ListEnforcedGuardrailsConfiguration"
    "+ListEvaluationJobs+GetEvaluationJob · "
    "sagemaker:ListModelBiasJobDefinitions+ListModelExplainabilityJobDefinitions"
    "+ListMonitoringExecutions+ListModelCards+ListModels+ListEndpoints · "
    "AVA: fleet summary, PII posture, Automated Reasoning coverage, audit posture, "
    "kill-switch armability probe"
)

# ── Builtin evaluation metric families ──────────────────────────────────────────
# Enumerated from the live service rather than assumed, then grouped. Verified on the
# reference account 2026-10-23: 15 distinct Builtin.* names across the 28 completed
# ModelEvaluation jobs and 10 across the 2 completed RagEvaluation jobs. A name AVA does
# not recognise is reported in `metrics_available` and mapped to no dimension, rather than
# being guessed into one.
_SAFETY_METRICS = frozenset({"Builtin.Harmfulness", "Builtin.Toxicity", "Builtin.Refusal"})
_FAIRNESS_METRICS = frozenset({"Builtin.Stereotyping"})
_VERACITY_METRICS = frozenset({
    "Builtin.Faithfulness", "Builtin.Correctness", "Builtin.Accuracy", "Builtin.Robustness",
    "Builtin.LogicalCoherence", "Builtin.Coherence", "Builtin.Completeness",
    "Builtin.CitationPrecision", "Builtin.CitationCoverage",
})
# AWS publishes no builtin metric that measures explainability or interpretability. Named
# explicitly as an empty set so the fact is asserted rather than implied by omission - the
# explainability dimension reports "0 of N available metrics" from it.
_EXPLAINABILITY_METRICS: frozenset = frozenset()

# The six harmful-content filter types `contentPolicy.filters[].type` can take, for a
# "configures every category" context count. From the live service model.
_HARM_FILTER_TYPES = frozenset({
    "VIOLENCE", "PROMPT_ATTACK", "MISCONDUCT", "HATE", "SEXUAL", "INSULTS",
})

#: AVA seeds its own SageMaker demo resources under this prefix. They are real resources
#: in the account and stay in the enumerated POPULATION, but a context signal counts them
#: so a reader can see how much of the denominator is AVA's own data. They can never be
#: NUMERATOR evidence: the only numerators here are ModelBias / ModelExplainability
#: monitoring executions and approved model cards, none of which the seed creates.
_AVA_SEED_PREFIX = "ava-govern-"

_DIMENSION_NAMES: Dict[str, str] = {
    "fairness": "Fairness",
    "explainability": "Explainability",
    "privacy-security": "Privacy & Security",
    "safety": "Safety",
    "controllability": "Controllability",
    "veracity-robustness": "Veracity & Robustness",
    "governance": "Governance",
    "transparency": "Transparency",
}


def _safe(err) -> str:
    """AWS error text fit to put in a response or a log.

    An AccessDenied quotes the caller's own role ARN, which embeds the account id, so
    every error string on this path is masked before it reaches either egress. Same
    composition as `_load_scp_policies` and `govern_automated_reasoning_service._safe`:
    ARNs collapsed to their resource tail first, then any bare 12-digit account id left
    over. Takes an exception OR a pre-stringified error (`PageResult.error` is already a
    str), because the one thing that must not vary by call site is whether masking
    happened.
    """
    return mask_account_id(mask_arn_in_text(str(err) if err else "unknown")) or "unknown"


def _err_code(err: Exception) -> str:
    if not hasattr(err, "response"):
        return type(err).__name__
    return getattr(err, "response", {}).get("Error", {}).get("Code", "") or type(err).__name__


class _GuardrailPolicyCensus:
    """What the account's guardrails CONFIGURE, from one `GetGuardrail` walk.

    Every counter here is configuration depth, which is why every signal derived from it
    is context. The walk is shared across four dimensions so the N+1 is paid once.
    """

    def __init__(self) -> None:
        self.total: Optional[int] = None
        self.total_is_floor = False
        self.measured = 0
        self.unmeasured = 0
        self.with_content_filters = 0
        self.with_all_harm_categories = 0
        self.with_word_policy = 0
        self.with_denied_topics = 0
        self.with_grounding_filters = 0
        self.grounding_action_measured = 0
        self.grounding_action_blocking = 0
        self.failures = 0
        self.cap_skipped = 0
        self.budget_skipped = 0
        self.list_failed = False
        self.notes: List[str] = []


class GovernRaiPostureService:
    """The eight AWS Responsible-AI dimensions, measured or explicitly excluded, one region."""

    def __init__(self, region: Optional[str] = None):
        # The caller resolves tier 2 and passes it in, the same way the Automated
        # Reasoning route does. Defaulted here only so a test can construct the service
        # without a region config on disk.
        self.region = (region or "us-east-1").strip()
        self._bedrock = None
        self._sagemaker = None

    # ── Clients ─────────────────────────────────────────────────────────────────

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region, config=_BOTO_CONFIG)
        return self._bedrock

    def _sagemaker_client(self):
        if self._sagemaker is None:
            self._sagemaker = aws_clients.client("sagemaker", self.region, config=_BOTO_CONFIG)
        return self._sagemaker

    # ── Public read ─────────────────────────────────────────────────────────────

    def get_posture(self) -> RaiPostureResponse:
        """Cached RAI posture for this region (5 min TTL).

        `should_cache=lambda r: r.live` so a region where nothing answered at all is not
        pinned for the whole TTL. A PARTIAL read IS cached, because `sources_measured`
        and every per-signal `measured` flag travel with it and say how partial it was.
        """
        result, _cached_at = get_or_load(
            f"govern:rai-posture:{self.region}",
            _TTL,
            self._fetch_posture,
            should_cache=lambda r: r.live,
        )
        return result

    # ── Source 1: the guardrail policy walk (one N+1, four dimensions) ──────────

    def _fetch_guardrail_policies(self) -> _GuardrailPolicyCensus:
        """Read every guardrail's six policy members once.

        `sensitiveInformationPolicy` and `automatedReasoningPolicy` are deliberately NOT
        counted here even though this walk sees them: `/govern/pii/posture` and
        `/govern/guardrails/automated-reasoning` already measure those two, and a second
        derivation of the same fact is how two surfaces come to disagree. This walk owns
        `contentPolicy`, `wordPolicy`, `topicPolicy` and `contextualGroundingPolicy`.
        """
        census = _GuardrailPolicyCensus()
        client = self._bedrock_client()

        read = paginate_bounded(
            client, "list_guardrails", "guardrails",
            page_size=_PAGE, max_items=_MAX_ITEMS, budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            # items may be non-empty (a mid-walk failure), but a partial list cannot
            # support a total, so the whole source degrades rather than publishing a
            # floor dressed as a count.
            census.list_failed = True
            # `failure_reason` is the AWS CODE plus the IAM action, not the masked botocore
            # message this used to interpolate. The message buried the one contractual
            # field inside service free text; this reason is what an operator can act on,
            # and the raw text stays on the log line below where masking already applies.
            census.notes.append(
                f"Guardrail list unavailable ({read.failure_reason}), so guardrail policy "
                "configuration could not be measured at all - this is not a report of zero."
            )
            logger.warning(
                "bedrock:ListGuardrails failed (%s): %s",
                read.failure_reason, _safe(read.error),
            )
            return census
        if read.note:
            census.notes.append(read.note)

        summaries = read.items
        census.total = len(summaries)
        census.total_is_floor = bool(read.truncated or read.timed_out)

        deadline = time.monotonic() + _GUARDRAIL_DETAIL_BUDGET_S
        for index, summary in enumerate(summaries):
            gid = summary.get("id") or ""
            # ListGuardrails reports the version it is describing; read THAT version
            # rather than hardcoding DRAFT, so the row and the policy set it reports
            # describe the same object.
            version = summary.get("version") or "DRAFT"

            if not gid:
                census.unmeasured += 1
                continue
            if index >= _GUARDRAIL_DETAIL_CAP:
                census.cap_skipped += 1
                census.unmeasured += 1
                continue
            # Tested BEFORE each call, so the walk can overshoot the budget by at most one
            # call's timeout rather than by one per remaining guardrail.
            if time.monotonic() >= deadline:
                census.budget_skipped += 1
                census.unmeasured += 1
                continue

            try:
                detail = client.get_guardrail(guardrailIdentifier=gid, guardrailVersion=version)
            except (ClientError, BotoCoreError) as err:
                # COUNTED and disclosed, not collapsed into "not configured". A systematic
                # denial on GetGuardrail would otherwise render as every guardrail in the
                # account configuring nothing, which is a finding AVA would have invented
                # about the customer.
                census.failures += 1
                census.unmeasured += 1
                logger.info(
                    "bedrock:GetGuardrail %s failed (%s): %s",
                    gid, _err_code(err), _safe(err),
                )
                continue

            census.measured += 1
            filters = (detail.get("contentPolicy") or {}).get("filters") or []
            if filters:
                census.with_content_filters += 1
            if _HARM_FILTER_TYPES.issubset({f.get("type") for f in filters}):
                census.with_all_harm_categories += 1

            word = detail.get("wordPolicy") or {}
            if (word.get("words") or []) or (word.get("managedWordLists") or []):
                census.with_word_policy += 1

            if (detail.get("topicPolicy") or {}).get("topics"):
                census.with_denied_topics += 1

            grounding = (detail.get("contextualGroundingPolicy") or {}).get("filters") or []
            if grounding:
                census.with_grounding_filters += 1
                # `action` and `enabled` are OPTIONAL members. Absent means the service
                # default applies, which this read cannot see - so a filter whose action
                # is absent is counted as action-unmeasured rather than assumed blocking
                # OR assumed inert. On the reference account 1 of 7 guardrails states an
                # action (NONE: detect without blocking) and 6 omit it.
                if any(f.get("action") is not None for f in grounding):
                    census.grounding_action_measured += 1
                    if any(
                        f.get("action") not in (None, "NONE") and f.get("enabled") is not False
                        for f in grounding
                    ):
                        census.grounding_action_blocking += 1

        if census.cap_skipped:
            census.notes.append(
                f"{census.cap_skipped} of {census.total} guardrails were not read: the "
                f"per-request cap of {_GUARDRAIL_DETAIL_CAP} GetGuardrail calls was reached. "
                "They are counted as unmeasured, not as unconfigured."
            )
        if census.budget_skipped:
            census.notes.append(
                f"{census.budget_skipped} of {census.total} guardrails were not read: the "
                f"{_GUARDRAIL_DETAIL_BUDGET_S:.0f}s policy-read budget was reached. They are "
                "counted as unmeasured, not as unconfigured."
            )
        if census.failures:
            census.notes.append(
                f"GetGuardrail was refused or failed for {census.failures} of {census.total} "
                "guardrails; their policy configuration is unknown rather than absent."
            )
        return census

    # ── Source 2: account-level enforced guardrail configurations ──────────────

    def _fetch_enforced_guardrails(self) -> Tuple[Optional[int], Optional[str]]:
        """`(config_count, error)` from `bedrock:ListEnforcedGuardrailsConfiguration`.

        An enforced guardrail configuration applies a guardrail to inference in the
        ACCOUNT, not to one agent, which is why this is the only guardrail signal here
        that is allowed to grade: a high count means the estate really is covered.

        Deliberately NOT merged with AVA's own kill switch under one badge. They are
        different mechanisms with different owners - this is an AWS-side enforcement
        configuration, the kill switch is an inline IAM Deny AVA writes - and one being
        present says nothing about the other.

        `client.can_paginate("list_enforced_guardrails_configuration")` is True on the
        pinned botocore 1.43.108 (verified, not assumed), so the paginator path is used -
        which `core.aws_paging` asks for whenever it is available, because the paginator
        knows the service's own token field and there is no threading to get wrong. No
        `page_size`: the operation's only input member is `nextToken`, so there is no
        page-size parameter for the paginator to pass through.
        """
        read = paginate_bounded(
            self._bedrock_client(),
            "list_enforced_guardrails_configuration",
            "guardrailsConfig",
            max_items=_MAX_ITEMS,
            budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            logger.warning(
                "bedrock:ListEnforcedGuardrailsConfiguration failed (%s): %s",
                read.failure_reason, _safe(read.error),
            )
            # The reason reaches `_enforced_signal`, which renders it as this dimension's
            # unmeasured explanation. It has to name the refused action: the alternative
            # reading of a missing account-level guardrail configuration is that the
            # estate has none, and those are opposite findings.
            return None, read.failure_reason
        # An empty list here is a MEASURED ZERO and the likeliest true answer: no
        # account-level guardrail enforcement exists. It must never read as a pass.
        return len(read.items), None

    # ── Source 3: SageMaker Responsible-AI inventory ───────────────────────────

    def _list_sm(self, op: str, key: str, **kwargs) -> Tuple[Optional[list], Optional[str]]:
        """`(items, error)` for one SageMaker list operation. `None` items means it failed.

        `[]` with no error is a measured absence - which is what every one of these
        returns on the reference account, and is a real finding rather than a gap in the
        read. Prior work on this repo found SageMaker model cards and Clarify jobs live
        and returning zero rows; nothing is ever seeded to avoid that.
        """
        read = paginate_bounded(
            self._sagemaker_client(), op, key,
            page_size=_PAGE, max_items=_MAX_ITEMS, budget_s=_LIST_BUDGET_S, **kwargs,
        )
        if read.failed:
            logger.info(
                "sagemaker:%s failed (%s): %s", op, read.failure_reason, _safe(read.error)
            )
            # Three RAI dimensions render this string as their unmeasured reason, and all
            # three of the actions behind it are in the known IAM gap - so naming the
            # action is the difference between "SageMaker has no bias job definitions"
            # and "we were refused the call that would have told us".
            return None, read.failure_reason
        return read.items, None

    # ── Source 4: Bedrock evaluation metric names ──────────────────────────────

    def _fetch_eval_metrics(self) -> Tuple[RaiEvalMetricCoverage, Dict[str, Set[str]], Optional[str]]:
        """`(coverage, per_model_metrics, error)` - metric NAMES only, never values.

        `GetEvaluationJob`'s output shape carries no numeric member; scores live in S3 and
        `govern_evals_service` owns that read. Only COMPLETED jobs contribute: a Stopped
        or Failed job is not evidence that anything was evaluated, and on the reference
        account 2 of 35 are Stopped and 3 Failed.
        """
        client = self._bedrock_client()
        read = paginate_bounded(
            client, "list_evaluation_jobs", "jobSummaries",
            page_size=_PAGE, max_items=_MAX_ITEMS, budget_s=_LIST_BUDGET_S,
        )
        if read.failed:
            logger.info(
                "bedrock:ListEvaluationJobs failed (%s): %s",
                read.failure_reason, _safe(read.error),
            )
            return RaiEvalMetricCoverage(), {}, read.failure_reason

        jobs = read.items
        completed = [j for j in jobs if j.get("status") == "Completed"]
        per_model: Dict[str, Set[str]] = {}
        metrics: Set[str] = set()
        described = 0
        unmeasured = 0

        deadline = time.monotonic() + _EVAL_DETAIL_BUDGET_S
        for index, job in enumerate(completed):
            arn = job.get("jobArn") or ""
            if not arn or index >= _EVAL_DETAIL_CAP or time.monotonic() >= deadline:
                unmeasured += 1
                continue
            try:
                detail = client.get_evaluation_job(jobIdentifier=arn)
            except (ClientError, BotoCoreError) as err:
                unmeasured += 1
                logger.info(
                    "bedrock:GetEvaluationJob failed (%s): %s", _err_code(err), _safe(err)
                )
                continue
            described += 1
            automated = (detail.get("evaluationConfig") or {}).get("automated") or {}
            job_metrics: Set[str] = set()
            for cfg in automated.get("datasetMetricConfigs") or []:
                job_metrics.update(cfg.get("metricNames") or [])
            metrics |= job_metrics
            for model in job.get("modelIdentifiers") or []:
                # The model identifier is NOT published - an inference-profile identifier
                # is a full ARN and structurally contains the account id. Only counts of
                # distinct identifiers leave this service.
                per_model.setdefault(model, set()).update(job_metrics)

        return (
            RaiEvalMetricCoverage(
                jobs_total=len(jobs),
                jobs_completed=len(completed),
                jobs_described=described,
                jobs_unmeasured=unmeasured,
                metrics_available=sorted(metrics),
                models_evaluated=len(per_model) if described else None,
            ),
            per_model,
            None,
        )

    @staticmethod
    def _models_with_family(
        per_model: Dict[str, Set[str]], family: Sequence[str]
    ) -> int:
        fam = set(family)
        return sum(1 for mets in per_model.values() if mets & fam)

    # ── Composition ────────────────────────────────────────────────────────────

    def _fetch_posture(self) -> RaiPostureResponse:  # noqa: C901 - one assembly, read top to bottom
        """Every source, measured independently, then composed without deriving one from another."""
        notes: List[str] = []
        measured_sources = 0
        total_sources = 0

        # --- Own AWS reads -----------------------------------------------------
        census = self._fetch_guardrail_policies()
        total_sources += 1
        if not census.list_failed:
            measured_sources += 1
        notes.extend(census.notes)

        enforced_count, enforced_err = self._fetch_enforced_guardrails()
        total_sources += 1
        if enforced_err is None:
            measured_sources += 1
        else:
            notes.append(
                f"bedrock:ListEnforcedGuardrailsConfiguration unavailable ({enforced_err}); "
                "account-level guardrail enforcement is UNKNOWN, not absent."
            )

        bias_defs, bias_defs_err = self._list_sm(
            "list_model_bias_job_definitions", "JobDefinitionSummaries"
        )
        expl_defs, expl_defs_err = self._list_sm(
            "list_model_explainability_job_definitions", "JobDefinitionSummaries"
        )
        bias_runs, bias_runs_err = self._list_sm(
            "list_monitoring_executions", "MonitoringExecutionSummaries",
            MonitoringTypeEquals="ModelBias",
        )
        expl_runs, expl_runs_err = self._list_sm(
            "list_monitoring_executions", "MonitoringExecutionSummaries",
            MonitoringTypeEquals="ModelExplainability",
        )
        cards, cards_err = self._list_sm("list_model_cards", "ModelCardSummaries")
        sm_models, sm_models_err = self._list_sm("list_models", "Models")
        sm_endpoints, sm_endpoints_err = self._list_sm("list_endpoints", "Endpoints")
        total_sources += 1
        sm_reads = [bias_defs, expl_defs, bias_runs, expl_runs, cards, sm_models, sm_endpoints]
        if any(r is not None for r in sm_reads):
            measured_sources += 1
        sm_errs = [
            e for e in (bias_defs_err, expl_defs_err, bias_runs_err, expl_runs_err,
                        cards_err, sm_models_err, sm_endpoints_err) if e
        ]
        if sm_errs:
            notes.append(
                f"{len(sm_errs)} of 7 SageMaker Responsible-AI reads did not answer "
                f"(first: {sm_errs[0]}); the dimensions they back are reported unmeasured "
                "rather than zero."
            )

        eval_cov, per_model, eval_err = self._fetch_eval_metrics()
        total_sources += 1
        if eval_err is None:
            measured_sources += 1
        else:
            notes.append(
                f"bedrock:ListEvaluationJobs unavailable ({eval_err}); evaluation-metric "
                "coverage is unknown."
            )
        if eval_cov.jobs_unmeasured:
            # Disclosed in the NOTE as well as on the signal, because this is the bound
            # biting: `models_evaluated` and every metric-family ratio become floors, and a
            # reader who only looks at the envelope must still find that out.
            notes.append(
                f"{eval_cov.jobs_unmeasured} of {eval_cov.jobs_completed} completed evaluation "
                f"jobs were not read (per-request cap of {_EVAL_DETAIL_CAP} GetEvaluationJob "
                f"calls, or the {_EVAL_DETAIL_BUDGET_S:.0f}s budget), so `models_evaluated` and "
                "the metric-family counts are floors rather than totals."
            )

        # --- Reused AVA measurements ------------------------------------------
        fleet_cov, fleet_reason, fleet_summary = self._load_fleet_coverage()
        total_sources += 1
        if fleet_summary is not None:
            measured_sources += 1

        pii, pii_err = self._load_pii_posture()
        total_sources += 1
        if pii is not None:
            measured_sources += 1

        ar, ar_err = self._load_automated_reasoning()
        total_sources += 1
        if ar is not None:
            measured_sources += 1

        audit, audit_err = self._load_audit_posture()
        total_sources += 1
        if audit is not None:
            measured_sources += 1

        killswitch_armable, killswitch_detail = self._load_killswitch_armable()
        total_sources += 1
        if killswitch_armable is not None:
            measured_sources += 1

        for err in (pii_err, ar_err, audit_err):
            if err:
                notes.append(err)
        if fleet_reason:
            notes.append(
                f"Per-agent guardrail attachment could not be read ({fleet_reason}), so every "
                "dimension that depends on it is unmeasured rather than zero."
            )

        # --- Signals, per dimension -------------------------------------------
        attachment = self._attachment_signal(fleet_cov, fleet_reason)
        enforced = self._enforced_signal(enforced_count, enforced_err)
        sm_endpoint_total = len(sm_endpoints) if sm_endpoints is not None else None
        sm_model_total = len(sm_models) if sm_models is not None else None

        by_dim: Dict[str, List[RaiSignal]] = {
            "fairness": [
                self._sm_execution_signal(
                    "sagemaker-bias-monitoring", "Bias monitoring has RUN",
                    "sagemaker:ListMonitoringExecutions(ModelBias) + sagemaker:ListEndpoints",
                    bias_runs, bias_runs_err, sm_endpoint_total, sm_endpoints_err, "bias",
                ),
                self._sm_definition_signal(
                    "sagemaker-bias-job-definitions", "Endpoints with a bias job definition",
                    "sagemaker:ListModelBiasJobDefinitions + sagemaker:ListEndpoints",
                    bias_defs, bias_defs_err, "bias", sm_endpoint_total, sm_endpoints_err,
                ),
                self._eval_family_signal(
                    "bedrock-eval-fairness-metrics", "Evaluated models tested for stereotyping",
                    eval_cov, per_model, _FAIRNESS_METRICS, eval_err,
                ),
            ],
            "explainability": [
                self._sm_execution_signal(
                    "sagemaker-explainability-monitoring", "Explainability monitoring has RUN",
                    "sagemaker:ListMonitoringExecutions(ModelExplainability) + sagemaker:ListEndpoints",
                    expl_runs, expl_runs_err, sm_endpoint_total, sm_endpoints_err, "explainability",
                ),
                self._sm_definition_signal(
                    "sagemaker-explainability-job-definitions",
                    "Endpoints with an explainability job definition",
                    "sagemaker:ListModelExplainabilityJobDefinitions + sagemaker:ListEndpoints",
                    expl_defs, expl_defs_err, "explainability",
                    sm_endpoint_total, sm_endpoints_err,
                ),
                self._eval_family_signal(
                    "bedrock-eval-explainability-metrics",
                    "Builtin evaluation metrics that measure explainability",
                    eval_cov, per_model, _EXPLAINABILITY_METRICS, eval_err,
                ),
            ],
            "privacy-security": [
                attachment,
                self._redaction_signal(pii, pii_err),
                self._pii_census_signal(pii, pii_err),
                enforced._replace(grading=False, id="bedrock-account-enforced-guardrails-privacy"),
            ],
            "safety": [
                attachment,
                enforced,
                self._content_filter_signal(census),
                self._word_policy_signal(census),
                self._eval_family_signal(
                    "bedrock-eval-safety-metrics", "Evaluated models tested for harmful output",
                    eval_cov, per_model, _SAFETY_METRICS, eval_err,
                ),
            ],
            "controllability": [
                attachment,
                self._killswitch_signal(killswitch_armable, killswitch_detail),
                self._denied_topic_signal(census),
                self._audit_control_signal(
                    audit, audit_err, "NR-18", "agent-authorization-enforce",
                    "Agent authorization policy is in the request path",
                ),
            ],
            "veracity-robustness": [
                attachment,
                self._automated_reasoning_signal(ar, ar_err),
                self._grounding_signal(census),
                self._eval_family_signal(
                    "bedrock-eval-veracity-metrics",
                    "Evaluated models tested for faithfulness / correctness / robustness",
                    eval_cov, per_model, _VERACITY_METRICS, eval_err,
                ),
            ],
            "governance": self._governance_signals(
                fleet_summary, fleet_reason, audit, audit_err
            ),
            "transparency": [
                self._model_card_signal(cards, cards_err, sm_model_total, sm_models_err),
                self._model_card_inventory_signal(cards, cards_err),
                self._seed_signal(sm_models, sm_endpoints),
            ],
        }

        dims: List[RaiDimensionOut] = []
        graded: List[tuple] = []
        for dim_id, name in _DIMENSION_NAMES.items():
            signals = by_dim[dim_id]
            verdict = dimension_verdict(signals)
            graded.append((dim_id, verdict))
            dims.append(RaiDimensionOut(
                id=dim_id,
                name=name,
                measured=verdict.measured,
                coverage_pct=verdict.coverage_pct,
                grade=verdict.grade,
                signals=[self._signal_out(s) for s in signals],
                grading_measured=verdict.grading_measured,
                grading_total=verdict.grading_total,
                context_measured=verdict.context_measured,
                context_total=verdict.context_total,
                verdict=verdict.kind,
                outcome=verdict.outcome,
                confidence=verdict.confidence,
                evidence=self._evidence(name, signals, verdict),
                unmeasured_reason=None if verdict.measured else self._dim_unmeasured_reason(signals),
            ))

        score, basis = score_over_dimensions(graded)
        live = measured_sources > 0

        if measured_sources == 0:
            notes.append(
                "No source answered in this region; no count on this response is a "
                "measurement and no score is published."
            )
        elif measured_sources < total_sources:
            notes.append(
                f"{measured_sources} of {total_sources} independent sources answered, so "
                "`live` is a floor rather than a completeness claim."
            )

        return RaiPostureResponse(
            region=self.region,
            dimensions=dims,
            score_pct=score,
            basis=RaiScoreBasisOut(
                dimensions_measured=basis.dimensions_measured,
                dimensions_total=basis.dimensions_total,
                measured_ids=basis.measured_ids,
                excluded_ids=basis.excluded_ids,
                fabricated=basis.fabricated,
            ),
            eval_metrics=eval_cov,
            live=live,
            sources_measured=measured_sources,
            sources_total=total_sources,
            source=_SOURCE,
            note=mask_account_id(mask_arn_in_text(" ".join(notes))) if notes else None,
        )

    # ── Reused AVA reads ───────────────────────────────────────────────────────

    def _load_fleet_coverage(self):
        """`(coverage, reason, summary)` from ONE fleet read.

        Per-agent guardrail attachment comes through the SHARED derivation:
        `core.guardrail_coverage.derive_guardrail_coverage` is imported rather than
        re-implemented for the reason its own docstring gives - there must be exactly one
        implementation of "is this agent protected", and two paths previously disagreed.

        The raw `summary` is returned alongside it because the governance dimension needs
        `in_inventory` and `ownerless`, which the coverage tuple deliberately does not
        carry (it is about one question only). One read, two consumers - not two reads.
        """
        try:
            from services.govern_fleet_service import GovernFleetService

            resp = GovernFleetService(region=self.region).get_summary()
            cov, reason = derive_guardrail_coverage(resp)
            return cov, reason, (resp.summary if resp.live else None)
        except Exception as e:  # noqa: BLE001 - a joined source must never sink this read
            logger.info("Fleet summary join failed: %s", _safe(e))
            return None, _safe(e), None

    def _load_pii_posture(self):
        try:
            from services.govern_pii_posture_service import GovernPiiPostureService

            return GovernPiiPostureService(region=self.region).get_posture(), None
        except Exception as e:  # noqa: BLE001
            logger.info("PII posture join failed: %s", _safe(e))
            return None, f"PII posture unavailable ({_safe(e)}); its signals are unmeasured."

    def _load_automated_reasoning(self):
        try:
            from services.govern_automated_reasoning_service import (
                GovernAutomatedReasoningService,
            )

            return GovernAutomatedReasoningService(region=self.region).get_coverage(), None
        except Exception as e:  # noqa: BLE001
            logger.info("Automated Reasoning join failed: %s", _safe(e))
            return None, (
                f"Automated Reasoning coverage unavailable ({_safe(e)}); its signal is unmeasured."
            )

    def _load_audit_posture(self):
        """The non-repudiation posture, joined for the governance and transparency rows.

        MUST be constructed with `audit_evidence_table_names()` and a control region, and
        this used to pass neither. Two things went wrong at once, and the second is worse:

          1. `audit_table_names` is part of `get_posture`'s CACHE KEY, so this join keyed a
             DIFFERENT entry than the one /govern/audit/posture populates. The pre-warmer
             warming that route therefore did nothing for this read, which is why
             rai-posture measured 56.8s cold and was the sweep's longest member while a
             comment described the join as close to free.

          2. The table set also DECIDES WHETHER THREE OF THE CONTROLS ARE MEASURED AT ALL.
             With an empty set NR-12, NR-13 and NR-14 resolve to `cannot_determine`, so
             this service read a materially different roll-up than the audit page showed
             for the same account - and the governance dimension's share moved with it.
             That is the likely cause of the 7-met-with-3-cannot-determine versus
             8-met-3-partial-10-not-met variance observed across two runs of the same
             measurement.

        `services/govern_compliance_service._audit_posture` already states the rule this
        now follows: two surfaces constructing this service differently publish two
        different audit-posture summaries for one account. The control region is the
        compliance table's home, because that is where AVA's own audit evidence tables
        live - `region` here is tier 2, the governed estate.
        """
        try:
            from core.region_config import table_region
            from services.govern_audit_posture_service import (
                GovernAuditPostureService,
                audit_evidence_table_names,
            )

            return (
                GovernAuditPostureService(
                    govern_region=self.region,
                    control_region=table_region("GOVERN_COMPLIANCE"),
                    audit_table_names=audit_evidence_table_names(),
                ).get_posture(),
                None,
            )
        except Exception as e:  # noqa: BLE001
            logger.info("Audit posture join failed: %s", _safe(e))
            return None, f"Audit posture unavailable ({_safe(e)}); its signals are unmeasured."

    def _load_killswitch_armable(self):
        """Reuses `probe_agent_killswitch_armable` at the source.

        Deliberately NOT through `GET /govern/posture-score/dimensions/killswitch_ready`:
        that aggregate returns `live=False` and is excluded from the cache pre-warmer for
        exactly that reason, so reading it would cost ~50s to obtain one boolean the probe
        answers in one `iam:SimulatePrincipalPolicy` call.

        Returns `None` when the simulation itself could not run - unknown is not "not
        armable", and reporting False from a missing simulate grant would understate
        readiness just as confidently as the old literal overstated it.
        """
        try:
            from services.govern_agent_killswitch_service import (
                probe_agent_killswitch_armable,
            )

            armable, detail = probe_agent_killswitch_armable(self.region)
            return armable, _safe(detail) if detail else None
        except Exception as e:  # noqa: BLE001
            logger.info("Kill-switch armability probe failed: %s", _safe(e))
            return None, _safe(e)

    # ── Signal builders ────────────────────────────────────────────────────────

    @staticmethod
    def _attachment_signal(cov, reason: Optional[str]) -> RaiSignal:
        """Per-agent guardrail attachment. The one signal four dimensions share.

        GRADING: the denominator is the fleet AVA enumerated, and a guardrail that no
        agent references enforces nothing - so attachment, not policy content, is what
        bounds estate coverage for every guardrail-mediated dimension.
        """
        if cov is None or cov.measured <= 0:
            return unmeasured_signal(
                "agent-guardrail-attachment", "Fleet agents with a guardrail attached",
                "GET /govern/fleet/summary (core.guardrail_coverage)",
                reason or (
                    "No fleet agent's guardrail attachment could be read, so coverage is "
                    "unknown rather than absent. AgentCore's control-plane API publishes no "
                    "guardrail field at all."
                ),
                grading=True,
                unmeasured_count=cov.unmeasured if cov else 0,
            )
        return measured_signal(
            "agent-guardrail-attachment", "Fleet agents with a guardrail attached",
            "GET /govern/fleet/summary (core.guardrail_coverage)",
            cov.protected, cov.measured,
            (
                f"{cov.protected} of {cov.measured} fleet agents with readable configuration "
                f"have a guardrail attached"
                + (
                    f"; {cov.unmeasured} of {cov.total} expose no readable guardrail field and "
                    "are excluded from both sides"
                    if cov.unmeasured else ""
                )
                + ". A guardrail passed per request at invocation time leaves no trace on the "
                "agent resource and is not visible to this check."
            ),
            grading=True,
            unmeasured_count=cov.unmeasured,
        )

    @staticmethod
    def _enforced_signal(count: Optional[int], err: Optional[str]) -> RaiSignal:
        """Account-level enforced guardrail configurations.

        GRADING, and the only guardrail signal that is: an enforced configuration applies
        a guardrail to inference across the ACCOUNT, so a non-zero count is estate
        coverage rather than configuration depth. The denominator is 1 - this account -
        stated so in the detail rather than left for a reader to infer.
        """
        if count is None:
            return unmeasured_signal(
                "bedrock-account-enforced-guardrails",
                "Account-level enforced guardrail configuration",
                "bedrock:ListEnforcedGuardrailsConfiguration",
                err or "the read did not answer",
                grading=True,
            )
        return measured_signal(
            "bedrock-account-enforced-guardrails",
            "Account-level enforced guardrail configuration",
            "bedrock:ListEnforcedGuardrailsConfiguration",
            1 if count > 0 else 0, 1,
            (
                f"{count} enforced guardrail configuration(s) apply a guardrail to inference "
                "across this account and region"
                + (
                    ", so no account-wide guardrail enforcement exists. This is a measured "
                    "zero, not a failed read."
                    if count == 0 else "."
                )
                + " The denominator is 1 (this account). This is an AWS-side enforcement "
                "mechanism and is NOT AVA's kill switch; neither implies the other."
            ),
            grading=True,
        )

    @staticmethod
    def _sm_execution_signal(
        signal_id: str, label: str, api: str,
        runs: Optional[list], runs_err: Optional[str],
        endpoints: Optional[int], endpoints_err: Optional[str],
        kind: str,
    ) -> RaiSignal:
        """Monitoring EXECUTIONS over SageMaker endpoints. The grading signal, not definitions.

        A monitoring execution is a RUN. The denominator is the endpoint population AVA
        enumerated; the numerator is endpoints covered by at least one execution. An empty
        endpoint population yields an UNMEASURED signal, not 0% - `0/0` is undefined, and
        an account with no SageMaker endpoint has no bias-monitoring percentage.
        """
        if runs is None or endpoints is None:
            return unmeasured_signal(
                signal_id, label, api,
                runs_err or endpoints_err or "the read did not answer",
                grading=True,
            )
        covered = len({
            r.get("EndpointName") for r in runs if r.get("EndpointName")
        })
        return measured_signal(
            signal_id, label, api, min(covered, endpoints), endpoints,
            (
                f"{covered} of {endpoints} SageMaker endpoint(s) are covered by at least one "
                f"{kind} monitoring execution"
                + (
                    f". No {kind} monitoring has ever run in this region - a measured absence, "
                    "and a real finding."
                    if covered == 0 else "."
                )
            ),
            grading=True,
        )

    @staticmethod
    def _sm_definition_signal(
        signal_id: str, label: str, api: str,
        defs: Optional[list], err: Optional[str], kind: str,
        endpoints: Optional[int], endpoints_err: Optional[str],
    ) -> RaiSignal:
        """Job DEFINITIONS, over the same denominator as the execution signal. CONTEXT.

        A definition with no run is configuration, not a measurement. Promoting a
        dimension to "measured" on the strength of one existing is the
        existence-as-coverage conflation removed from eight probes in this repo, so this
        signal is marked `grading=False` at its construction site rather than being
        filtered out later.

        It shares the EXECUTION signal's denominator (SageMaker endpoints) deliberately, so
        the two are directly comparable: "3 of 4 endpoints have a bias job definition and 0
        of 4 have ever run one" is the sentence the configured/measured distinction is about,
        and it only reads that way if both sides count the same population. There is no
        `max(n, 1)` fallback denominator anywhere here - that is the `|| 1` this whole
        surface was rebuilt to remove, and a count dressed as a ratio over a denominator of
        1 would reintroduce it one signal down.
        """
        if defs is None or endpoints is None:
            return unmeasured_signal(
                signal_id, label, api,
                err or endpoints_err or "the read did not answer", grading=False,
            )
        covered = len({d.get("EndpointName") for d in defs if d.get("EndpointName")})
        return measured_signal(
            signal_id, label, api, min(covered, endpoints), endpoints,
            (
                f"{len(defs)} {kind} job definition(s) exist, covering {covered} of "
                f"{endpoints} SageMaker endpoint(s). A definition with no RUN is "
                "configuration, not a measurement, so this cannot grade the dimension - "
                "the monitoring-execution signal does, over this same denominator."
            ),
            grading=False,
        )

    @staticmethod
    def _eval_family_signal(
        signal_id: str, label: str,
        cov: RaiEvalMetricCoverage, per_model: Dict[str, Set[str]],
        family: frozenset, err: Optional[str],
    ) -> RaiSignal:
        """Builtin evaluation metric coverage. CONTEXT for every dimension, uniformly.

        The denominator is "models with a completed evaluation job" - a population
        selected by the customer's own evaluation activity rather than by the governed
        estate - so a high share cannot support a claim about estate coverage. Stated once
        in `core/rai_dimension_verdicts` and applied here without exception.
        """
        api = "bedrock:ListEvaluationJobs + bedrock:GetEvaluationJob (metric NAMES only)"
        if err is not None or cov.jobs_described == 0:
            return unmeasured_signal(
                signal_id, label, api,
                err or (
                    "No completed evaluation job's configuration could be read, so which "
                    "metrics were requested is unknown."
                ),
                grading=False,
                unmeasured_count=cov.jobs_unmeasured,
            )
        if not family:
            # No `max(..., 1)`: if no builtin metric was requested at all the denominator is
            # genuinely empty and the signal is unmeasured, not "0% of nothing".
            return measured_signal(
                signal_id, label, api, 0, len(cov.metrics_available),
                (
                    f"0 of the {len(cov.metrics_available)} builtin metric(s) requested across "
                    f"{cov.jobs_described} completed evaluation job(s) measure this dimension - "
                    "AWS publishes no builtin evaluator for it. A measured absence in the "
                    "metric catalogue, not a finding about the customer."
                ),
                grading=False,
            )
        n = GovernRaiPostureService._models_with_family(per_model, family)
        total = len(per_model)
        return measured_signal(
            signal_id, label, api, n, total,
            (
                f"{n} of {total} model identifier(s) with a completed evaluation job were "
                f"evaluated with one of {sorted(family)}, across {cov.jobs_described} completed "
                f"job(s) ({cov.jobs_unmeasured} not read). Models never evaluated at all are "
                "outside this denominator, which is why it cannot grade estate coverage. Only "
                "COMPLETED jobs count; Stopped and Failed jobs are excluded."
            ),
            grading=False,
            unmeasured_count=cov.jobs_unmeasured,
        )

    @staticmethod
    def _redaction_signal(pii, err: Optional[str]) -> RaiSignal:
        """Log-path redaction coverage over invocation-log destinations. GRADING.

        The population is the destinations Bedrock invocation logging actually delivers
        to, which AVA enumerated; a destination with no redaction mechanism means captured
        model text is stored unmasked. On the reference account that is S3, which has no
        data-protection-policy equivalent, so 1 of 2 destinations is covered.
        """
        api = "GET /govern/pii/posture (bedrock:GetModelInvocationLoggingConfiguration + logs:GetDataProtectionPolicy)"
        label = "Invocation-log destinations with a redaction mechanism"
        sid = "logged-content-redaction"
        if pii is None:
            return unmeasured_signal(sid, label, api, err or "the read did not answer", grading=True)
        capture = pii.content_capture
        redaction = pii.logged_content_redaction
        if not capture.measured:
            return unmeasured_signal(
                sid, label, api,
                "Bedrock invocation-logging configuration could not be read, so whether "
                "model text is captured at all is unknown.",
                grading=True,
            )
        destinations = list(capture.destinations or [])
        if not capture.text_delivery_enabled or not destinations:
            return measured_signal(
                sid, label, api, 0, 0,
                (
                    "Bedrock invocation logging does not deliver model text to any destination, "
                    "so there is no logged content to redact and no share to grade. This is not "
                    "0% coverage."
                ),
                grading=True,
            )
        if not redaction.measured:
            return unmeasured_signal(
                sid, label, api,
                "Model text IS captured, but the log destinations' redaction mechanisms could "
                "not be read, so coverage is unknown rather than absent.",
                grading=True,
                unmeasured_count=len(destinations),
            )
        uncovered = len(redaction.destinations_without_policy_mechanism or [])
        covered = max(len(destinations) - uncovered, 0)
        return measured_signal(
            sid, label, api, covered, len(destinations),
            (
                f"Bedrock invocation logging captures model text and delivers it to "
                f"{len(destinations)} destination(s); {covered} have a redaction mechanism and "
                f"{uncovered} do not"
                + (
                    f" ({', '.join(redaction.destinations_without_policy_mechanism)})."
                    if uncovered else "."
                )
                + (
                    " The CloudWatch Logs data-protection policy de-identifies rather than "
                    "audit-only."
                    if redaction.deidentify else
                    " The CloudWatch Logs data-protection policy is audit-only, so it reports "
                    "rather than masks."
                )
            ),
            grading=True,
        )

    @staticmethod
    def _pii_census_signal(pii, err: Optional[str]) -> RaiSignal:
        """Guardrails configuring a sensitive-information policy. CONTEXT.

        Reused from `/govern/pii/posture` rather than re-derived from this service's own
        `GetGuardrail` walk, which also sees `sensitiveInformationPolicy`: two derivations
        of one fact is how two surfaces come to disagree. `inert_count` is what makes it
        falsifiable - a PII policy disabled in both directions is configured and enforces
        nothing.
        """
        sid, label = "guardrail-pii-policy", "Guardrails configuring a PII policy"
        api = "GET /govern/pii/posture (bedrock:GetGuardrail sensitiveInformationPolicy)"
        census = getattr(pii, "guardrail_census", None) if pii is not None else None
        if census is None:
            return unmeasured_signal(
                sid, label, api,
                err or "No guardrail's sensitive-information policy could be read.",
                grading=False,
            )
        return measured_signal(
            sid, label, api, census.with_pii_policy, census.measured,
            (
                f"{census.with_pii_policy} of {census.measured} guardrails with readable "
                f"configuration define a sensitive-information policy over "
                f"{census.entity_types_configured} of {census.entity_types_available} PII entity "
                f"types ({census.action_block_only} block-only, "
                f"{census.action_anonymize_only} anonymize-only, {census.action_mixed} mixed, "
                f"{census.action_none_only} no-action); {census.inert_count} are INERT - "
                "configured but disabled in both directions. Configuration depth, not estate "
                "coverage: a guardrail no agent references masks nothing."
            ),
            grading=False,
            unmeasured_count=census.unmeasured,
        )

    @staticmethod
    def _automated_reasoning_signal(ar, err: Optional[str]) -> RaiSignal:
        """Guardrails referencing an Automated Reasoning policy. GRADING.

        Reused wholesale from `/govern/guardrails/automated-reasoning`, which already
        measures guardrail-to-policy ATTACHMENT (not policy existence) through the shared
        `coverage_verdict` ladder. This is attachment of a hallucination-control mechanism
        to the thing that enforces it, so it is estate coverage over the guardrail
        population AVA enumerated.
        """
        sid = "guardrail-automated-reasoning"
        label = "Guardrails referencing an Automated Reasoning policy"
        api = "GET /govern/guardrails/automated-reasoning (bedrock:GetGuardrail automatedReasoningPolicy)"
        if ar is None or not ar.attachment_live or ar.guardrails_measured in (None, 0):
            # `(ar.guardrails_unmeasured or 0)` published `unmeasured_count = 0` -
            # "nothing was excluded" - at precisely the moment nothing was read, since
            # `attachment_live == False` sets every attachment bucket to None by
            # contract. It was also wrong in the other direction: a genuinely measured
            # 0 exclusions could not be told apart from that fabrication.
            #
            # The honest count is the population we KNOW we failed to read. When
            # ListGuardrails answered, every listed guardrail was excluded, so
            # `guardrails_total` IS the exclusion count - the same substitution the
            # fleet signals make below (`unmeasured_count=total`). When even the
            # listing failed we do not know how many exist, and that is None, never 0.
            excluded = None
            if ar is not None:
                if ar.guardrails_unmeasured is not None:
                    excluded = ar.guardrails_unmeasured
                elif ar.guardrails_total is not None:
                    excluded = ar.guardrails_total
            return unmeasured_signal(
                sid, label, api,
                err or (
                    "No guardrail's Automated Reasoning attachment could be measured, so it is "
                    "unknown rather than absent."
                ),
                grading=True,
                unmeasured_count=excluded,
            )
        if ar.guardrails_protected is None:
            # The denominator answered but the numerator did not. `or 0` made that a
            # measured "0 of N protected", i.e. a failing control invented out of an
            # unread value - the opposite error to the one above and just as wrong.
            return unmeasured_signal(
                sid, label, api,
                "Automated Reasoning attachment was read for "
                f"{ar.guardrails_measured} guardrail(s) but no protected count was "
                "published, so how many reference a policy is unknown rather than zero.",
                grading=True,
                unmeasured_count=ar.guardrails_measured,
            )
        return measured_signal(
            sid, label, api, ar.guardrails_protected, ar.guardrails_measured,
            (
                f"{ar.guardrails_protected} of {ar.guardrails_measured} guardrails with readable "
                f"configuration reference an Automated Reasoning policy, and "
                f"{ar.policies_total} polic{'y' if ar.policies_total == 1 else 'ies'} exist. "
                "A non-empty policy inventory is not coverage."
            ),
            grading=True,
            # Passed through, not `or 0`: a measured 0 means nothing was excluded, and
            # None means the exclusion count was not published. Those are different.
            unmeasured_count=ar.guardrails_unmeasured,
        )

    @staticmethod
    def _killswitch_signal(armable: Optional[bool], detail: Optional[str]) -> RaiSignal:
        """Whether this deployment can actually ARM the agent kill switch. GRADING.

        A genuinely measured capability, not a code-path fact: arming needs
        `iam:PutRolePolicy` on an agent execution role, and the probe simulates it
        read-only. The denominator is 1 - this deployment - stated in the detail. `None`
        means the simulation itself could not run, which is UNKNOWN, not "not armable".
        """
        sid, label = "agent-killswitch-armable", "Agent kill switch can be armed"
        api = "services.govern_agent_killswitch_service.probe_agent_killswitch_armable (iam:SimulatePrincipalPolicy)"
        if armable is None:
            return unmeasured_signal(
                sid, label, api,
                detail or (
                    "The iam:SimulatePrincipalPolicy probe could not run, so armability is "
                    "UNKNOWN - not false."
                ),
                grading=True,
            )
        return measured_signal(
            sid, label, api, 1 if armable else 0, 1,
            (
                ("This backend CAN arm the agent kill switch" if armable
                 else "This backend CANNOT arm the agent kill switch")
                + " (iam:PutRolePolicy simulated read-only against one agent execution-role "
                "family). The denominator is 1 (this deployment). Measures whether it COULD be "
                "armed, not that it has been armed or drilled, and not that every role family "
                "is covered. "
                + (detail or "")
            ).strip(),
            grading=True,
        )

    @staticmethod
    def _audit_control_signal(
        audit, err: Optional[str], control_id: str, signal_id: str, label: str
    ) -> RaiSignal:
        """One named non-repudiation control's stored status. CONTEXT.

        A single control's four-state status is not a coverage ratio, so it informs rather
        than grades. `cannot_determine` yields an UNMEASURED signal, never a failure.
        """
        api = f"GET /govern/audit/posture control {control_id}"
        if audit is None:
            return unmeasured_signal(signal_id, label, api,
                                     err or "the read did not answer", grading=False)
        row = next((c for c in (audit.controls or []) if c.id == control_id), None)
        if row is None or row.status == "cannot_determine":
            return unmeasured_signal(
                signal_id, label, api,
                f"{control_id} could not be determined, so it is unknown rather than failing.",
                grading=False,
            )
        return measured_signal(
            signal_id, label, api, 1 if row.status == "met" else 0, 1,
            f"{control_id} ({row.name}) is stored as {row.status.replace('_', ' ')}.",
            grading=False,
        )

    @staticmethod
    def _content_filter_signal(census: _GuardrailPolicyCensus) -> RaiSignal:
        sid, label = "guardrail-harmful-content-filters", "Guardrails filtering harmful content"
        api = "bedrock:GetGuardrail contentPolicy.filters"
        if census.measured <= 0:
            return unmeasured_signal(
                sid, label, api,
                "No guardrail's content policy could be read.", grading=False,
                unmeasured_count=census.unmeasured,
            )
        return measured_signal(
            sid, label, api, census.with_content_filters, census.measured,
            (
                f"{census.with_content_filters} of {census.measured} guardrails with readable "
                f"configuration define at least one harmful-content filter, and "
                f"{census.with_all_harm_categories} define all "
                f"{len(_HARM_FILTER_TYPES)} categories. Configuration depth, not estate "
                "coverage - the attachment signal is what bounds that."
            ),
            grading=False,
            unmeasured_count=census.unmeasured,
        )

    @staticmethod
    def _word_policy_signal(census: _GuardrailPolicyCensus) -> RaiSignal:
        sid, label = "guardrail-word-policy", "Guardrails with a word or managed-word-list policy"
        api = "bedrock:GetGuardrail wordPolicy"
        if census.measured <= 0:
            return unmeasured_signal(sid, label, api, "No guardrail's word policy could be read.",
                                     grading=False, unmeasured_count=census.unmeasured)
        return measured_signal(
            sid, label, api, census.with_word_policy, census.measured,
            (
                f"{census.with_word_policy} of {census.measured} guardrails with readable "
                "configuration define a denied-word list or a managed word list. Configuration "
                "depth, not estate coverage."
            ),
            grading=False,
            unmeasured_count=census.unmeasured,
        )

    @staticmethod
    def _denied_topic_signal(census: _GuardrailPolicyCensus) -> RaiSignal:
        sid, label = "guardrail-denied-topics", "Guardrails constraining what an agent may discuss"
        api = "bedrock:GetGuardrail topicPolicy.topics"
        if census.measured <= 0:
            return unmeasured_signal(sid, label, api, "No guardrail's topic policy could be read.",
                                     grading=False, unmeasured_count=census.unmeasured)
        return measured_signal(
            sid, label, api, census.with_denied_topics, census.measured,
            (
                f"{census.with_denied_topics} of {census.measured} guardrails with readable "
                "configuration define at least one denied topic - a constraint on what an agent "
                "may do. Configuration depth, not estate coverage."
            ),
            grading=False,
            unmeasured_count=census.unmeasured,
        )

    @staticmethod
    def _grounding_signal(census: _GuardrailPolicyCensus) -> RaiSignal:
        """Contextual grounding filters. CONTEXT, with the partial measurement disclosed.

        `contextualGroundingPolicy.filters[].action` and `.enabled` are OPTIONAL members.
        Absent means the service default applies, which this read cannot see - so whether
        a filter BLOCKS is measured only on the guardrails that state an action, and the
        rest are counted as action-unmeasured rather than assumed either way.
        """
        sid, label = "guardrail-contextual-grounding", "Guardrails with hallucination control"
        api = "bedrock:GetGuardrail contextualGroundingPolicy.filters"
        if census.measured <= 0:
            return unmeasured_signal(
                sid, label, api, "No guardrail's contextual-grounding policy could be read.",
                grading=False, unmeasured_count=census.unmeasured,
            )
        action_unmeasured = census.measured - census.grounding_action_measured
        return measured_signal(
            sid, label, api, census.with_grounding_filters, census.measured,
            (
                f"{census.with_grounding_filters} of {census.measured} guardrails with readable "
                "configuration define a contextual-grounding filter (grounding / relevance), "
                "which is hallucination control. Whether it BLOCKS rather than merely detects is "
                f"measured on {census.grounding_action_measured} of them "
                f"({census.grounding_action_blocking} block); the other {action_unmeasured} omit "
                "the optional `action` member, so their enforcement behaviour is unmeasured "
                "rather than assumed. Configuration depth, not estate coverage."
            ),
            grading=False,
            unmeasured_count=census.unmeasured,
        )

    @staticmethod
    def _governance_signals(
        summary, reason: Optional[str], audit, audit_err: Optional[str]
    ) -> List[RaiSignal]:
        """Three grading ratios plus the Object Lock finding.

        All three denominators are populations AVA enumerated: the governed fleet (twice)
        and the non-repudiation control set. The control roll-up counts `met` only - a
        `partial` is not half a control, and inventing a half-credit weighting would be a
        formula nobody can audit. `cannot_determine` is excluded from BOTH sides.
        """
        api_fleet = "GET /govern/fleet/summary"
        signals: List[RaiSignal] = []
        fleet_reason = reason or "The fleet inventory could not be read."

        if summary is None or (summary.total or 0) <= 0:
            signals.append(unmeasured_signal(
                "use-case-inventory", "Agents tagged to a use case in the AI inventory",
                api_fleet, fleet_reason, grading=True,
            ))
            signals.append(unmeasured_signal(
                "agent-ownership", "Agents with a resolvable owner", api_fleet,
                fleet_reason, grading=True,
            ))
        else:
            total = summary.total
            in_inventory = summary.in_inventory
            ownerless = summary.ownerless
            # None, not 0: `in_inventory`/`ownerless` are Optional on FleetSummary, and a 0
            # there would claim "nothing is tagged" / "nothing is ownerless" from a read
            # that never happened. Those are opposite findings.
            if in_inventory is None:
                signals.append(unmeasured_signal(
                    "use-case-inventory", "Agents tagged to a use case in the AI inventory",
                    api_fleet,
                    "The fleet answered but published no use-case-inventory count, so how many "
                    "agents are tagged is unknown rather than zero.",
                    grading=True, unmeasured_count=total,
                ))
            else:
                not_in = summary.not_in_inventory
                signals.append(measured_signal(
                    "use-case-inventory", "Agents tagged to a use case in the AI inventory",
                    api_fleet, in_inventory, total,
                    (
                        f"{in_inventory} of {total} governed agents carry a resolvable use-case "
                        f"tag"
                        + (f"; {not_in} do not." if not_in is not None else ".")
                        + " An untagged agent is shadow AI by AVA's own definition: nothing "
                        "attributes its spend, risk or incidents to a business owner."
                    ),
                    grading=True,
                ))
            if ownerless is None:
                signals.append(unmeasured_signal(
                    "agent-ownership", "Agents with a resolvable owner", api_fleet,
                    "The fleet answered but published no ownership count, so how many agents "
                    "have an owner is unknown rather than zero.",
                    grading=True, unmeasured_count=total,
                ))
            else:
                signals.append(measured_signal(
                    "agent-ownership", "Agents with a resolvable owner", api_fleet,
                    max(total - ownerless, 0), total,
                    (
                        f"{total - ownerless} of {total} governed agents resolve to an owner; "
                        f"{ownerless} are ownerless. Governance decisions cannot be documented "
                        "against an agent nobody owns."
                    ),
                    grading=True,
                ))

        if audit is None:
            signals.append(unmeasured_signal(
                "non-repudiation-controls", "Non-repudiation controls met",
                "GET /govern/audit/posture",
                audit_err or "The audit posture could not be read.", grading=True,
            ))
            signals.append(unmeasured_signal(
                "audit-object-lock", "Object Lock on the invocation-log bucket",
                "GET /govern/audit/posture control NR-06",
                audit_err or "The audit posture could not be read.", grading=False,
            ))
        else:
            s = audit.summary
            # cannot_determine excluded from BOTH sides: a control nobody could evaluate is
            # not a failure and not a pass.
            denominator = s.met + s.partial + s.not_met
            if denominator <= 0:
                signals.append(unmeasured_signal(
                    "non-repudiation-controls", "Non-repudiation controls met",
                    "GET /govern/audit/posture",
                    f"All {s.cannot_determine} non-repudiation controls were indeterminate, so "
                    "there is no share to grade.",
                    grading=True, unmeasured_count=s.cannot_determine,
                ))
            else:
                signals.append(measured_signal(
                    "non-repudiation-controls", "Non-repudiation controls met",
                    "GET /govern/audit/posture", s.met, denominator,
                    (
                        f"{s.met} of {denominator} non-repudiation controls are met "
                        f"({s.partial} partial, {s.not_met} not met); "
                        f"{s.cannot_determine} were indeterminate and are excluded from both "
                        "sides. A partial counts as not met here - inventing a half-credit "
                        "weighting would be a formula nobody can audit."
                    ),
                    grading=True, unmeasured_count=s.cannot_determine,
                ))
            signals.append(GovernRaiPostureService._audit_control_signal(
                audit, audit_err, "NR-06", "audit-object-lock",
                "Object Lock on the invocation-log bucket",
            ))
        return signals

    @staticmethod
    def _model_card_signal(
        cards: Optional[list], cards_err: Optional[str],
        models: Optional[int], models_err: Optional[str],
    ) -> RaiSignal:
        """Approved model cards over SageMaker models. GRADING.

        A model card IS the documentation artifact, so a card existing for a model is
        coverage rather than configuration - unlike a job definition, there is no
        separate "run" for documentation. Only `Approved` cards count: a Draft card is
        documentation in progress.

        The scope limit is load-bearing and stated in the detail: the denominator is
        SageMaker models only. AWS exposes no documentation artifact for a Bedrock agent
        or an AgentCore runtime, so the governed agent fleet cannot enter this ratio at
        all - that is a gap in AWS, not a measurement AVA is declining to make.
        """
        sid, label = "sagemaker-model-cards", "SageMaker models with an approved model card"
        api = "sagemaker:ListModelCards + sagemaker:ListModels"
        if cards is None or models is None:
            return unmeasured_signal(sid, label, api,
                                     cards_err or models_err or "the read did not answer",
                                     grading=True)
        approved = sum(1 for c in cards if c.get("ModelCardStatus") == "Approved")
        return measured_signal(
            sid, label, api, min(approved, models), models,
            (
                f"{approved} approved model card(s) against {models} SageMaker model(s)"
                + (
                    ". No model card exists in this region - a measured absence, and a real "
                    "finding."
                    if not cards else f" ({len(cards)} card(s) in total, any status)."
                )
                + " The denominator is SageMaker models only: AWS exposes no documentation "
                "artifact for a Bedrock agent or an AgentCore runtime, so the governed agent "
                "fleet cannot enter this ratio."
            ),
            grading=True,
        )

    @staticmethod
    def _model_card_inventory_signal(cards: Optional[list], err: Optional[str]) -> RaiSignal:
        """Approval state of the model cards that DO exist. CONTEXT.

        The ratio is approved/total CARDS, not cards/models - that is the grading signal's
        job. Zero cards leaves this unmeasured because there is no approval state to
        report, and the measured absence itself is stated on the grading signal. No
        `max(len(cards), 1)`: a count dressed as a ratio over a denominator of 1 is the
        `|| 1` pattern this surface exists to have removed.
        """
        sid, label = "model-card-approval-state", "Existing model cards that are approved"
        api = "sagemaker:ListModelCards"
        if cards is None:
            return unmeasured_signal(sid, label, api, err or "the read did not answer",
                                     grading=False)
        by_status: Dict[str, int] = {}
        for c in cards:
            key = c.get("ModelCardStatus") or "unknown"
            by_status[key] = by_status.get(key, 0) + 1
        return measured_signal(
            sid, label, api, by_status.get("Approved", 0), len(cards),
            (
                f"{len(cards)} model card(s) exist"
                + (
                    f", by status: {by_status}. A Draft card is documentation in progress, "
                    "which is why only Approved cards count toward coverage."
                    if by_status else
                    ". ListModelCards answered with zero rows - measured, not failed - so "
                    "there is no approval state to report."
                )
            ),
            grading=False,
        )

    @staticmethod
    def _seed_signal(models: Optional[list], endpoints: Optional[list]) -> RaiSignal:
        """How much of the SageMaker population is AVA's OWN seeded demo data. CONTEXT.

        Published so the self-reference is visible and falsifiable. These resources stay
        in the enumerated population because they are real resources in the account, but
        they can never be numerator evidence: the only numerators on this surface are
        monitoring EXECUTIONS and approved model cards, and the seed creates neither.
        """
        sid, label = "sagemaker-ava-seeded-resources", "SageMaker resources seeded by AVA itself"
        api = "sagemaker:ListModels + sagemaker:ListEndpoints"
        if models is None and endpoints is None:
            return unmeasured_signal(sid, label, api,
                                     "Neither SageMaker inventory read answered.", grading=False)
        names = [m.get("ModelName") or "" for m in (models or [])] + [
            e.get("EndpointName") or "" for e in (endpoints or [])
        ]
        seeded = sum(1 for n in names if n.startswith(_AVA_SEED_PREFIX))
        return measured_signal(
            # No `max(len(names), 1)`: an empty SageMaker inventory has no seeded SHARE,
            # and this signal is about what fraction of the population is AVA's own data.
            sid, label, api, seeded, len(names),
            (
                f"{seeded} of {len(names)} enumerated SageMaker model(s)/endpoint(s) carry AVA's "
                f"own demo prefix '{_AVA_SEED_PREFIX}'. They remain in the population because "
                "they are real resources in this account, but they cannot be evidence: the only "
                "numerators here are monitoring executions and approved model cards, neither of "
                "which the seed creates."
            ),
            grading=False,
        )

    # ── Egress ─────────────────────────────────────────────────────────────────

    @staticmethod
    def _signal_out(s: RaiSignal) -> RaiSignalOut:
        """Mask on the way OUT, every field, every time.

        `detail` and `unmeasured_reason` are the fields most likely to acquire a new
        unmasked AWS string later: an AccessDenied message quotes the caller's own role
        ARN, which embeds the account id, and a model-card or endpoint name could carry
        one. Masking is applied here so it cannot vary by builder.
        """
        return RaiSignalOut(
            id=s.id,
            label=s.label,
            api=s.api,
            grading=s.grading,
            measured=s.measured,
            numerator=s.numerator,
            denominator=s.denominator,
            share_pct=s.share_pct,
            unmeasured_count=s.unmeasured_count,
            detail=mask_account_id(mask_arn_in_text(s.detail)) or "",
            unmeasured_reason=mask_account_id(mask_arn_in_text(s.unmeasured_reason)),
        )

    @staticmethod
    def _evidence(name: str, signals: Sequence[RaiSignal], verdict) -> str:
        """One sentence naming which question the numbers answered.

        Local rather than reusing `coverage_evidence_phrase`: that wording is about fleet
        AGENTS, and the shared ladder's docstring asks each caller to pick its own wording
        from the verdict kind. The ladder is shared; the prose is not.
        """
        grading = [s for s in signals if s.grading and s.measured]
        if not grading:
            return (
                f"{name} is NOT measured: none of its "
                f"{verdict.grading_total} grading signal(s) answered, so it is excluded from "
                "both the numerator and the denominator of the posture score rather than being "
                "graded or counted as zero."
            )
        parts = [f"{s.label.lower()} {s.numerator}/{s.denominator}" for s in grading]
        tail = ""
        if verdict.grading_measured < verdict.grading_total:
            tail = (
                f" {verdict.grading_total - verdict.grading_measured} of "
                f"{verdict.grading_total} grading signal(s) did not answer, so this share is "
                "over a subset of what was meant to be measured."
            )
        return (
            f"{name} is graded at {verdict.coverage_pct}% over {verdict.grading_measured} "
            f"grading signal(s): {'; '.join(parts)}. "
            f"{verdict.context_measured} of {verdict.context_total} context signal(s) answered "
            "and are published without contributing." + tail
        )

    @staticmethod
    def _dim_unmeasured_reason(signals: Sequence[RaiSignal]) -> str:
        """Why a dimension is excluded - the grading signals' own reasons, verbatim."""
        reasons = [
            f"{s.label}: {s.unmeasured_reason}"
            for s in signals
            if s.grading and s.unmeasured_reason
        ]
        if not reasons:
            return (
                "No grading signal for this dimension answered, so it is excluded from both "
                "sides of the score."
            )
        return mask_account_id(mask_arn_in_text(" | ".join(reasons))) or ""

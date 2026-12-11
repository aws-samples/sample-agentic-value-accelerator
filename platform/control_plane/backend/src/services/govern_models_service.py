"""Govern Models service — real Bedrock catalog + CloudWatch runtime metrics.

Read-through (no DynamoDB). THREE live AWS sources, and WHICH ONE ANSWERS WHICH QUESTION
is the part this module got wrong for weeks:
  - bedrock:ListFoundationModels  → the model catalog, and the lifecycle AWS published
  - cloudwatch AWS/Bedrock        → per-model runtime health (invocations, latency,
    tokens — and errors ONLY WHERE A SERIES EXISTS, see `_ERROR_METRICS`)
  - /aws/bedrock/model-invocations → whether a model is actually IN USE, read through
    `GovernInvocationsService`, 720h window. NOT the CloudWatch metric list, whose
    ~14-day horizon turned a LEGACY model in production into `at_risk_in_use: 0`.

Follows the govern_cost slice convention: lazy boto3 clients, honest
live/source/note flags, graceful live=False fallback that never raises.

TWO FABRICATED ZEROS WERE REMOVED FROM THIS FILE ON 2026-11-02, both of which looked like
measurements and both of which were the most reassuring value available. They are recorded
together because they are the same mistake twice: a read that did not answer was published
as a negative finding. `error_rate_pct` is now None when no error series answered (with the
attempt/measured counts beside it), and the deprecation exposure degrades to UNKNOWN rather
than to 0. Details on `_fetch_runtime_metrics` and `_fetch_lifecycle_exposure`.

CloudWatch note: the model dimension is `ModelId`, and the SAME logical model
appears under both a bare id (`anthropic.claude-...`) and a cross-region id
(`us.anthropic.claude-...`, `global.anthropic.claude-...`). We normalize with
`core.model_id.canonical_model_id` — the ONE shared implementation, see that
module — so every form rolls up into a single model row.

Region scope: one instance reads exactly one region. Every record it emits is
stamped with that region (`available_regions` / `active_regions`) so the route can
fan out over the governed set and merge without having to guess where a row came
from. Callers wanting the whole governed set go through api/routes/govern_models.py,
which owns the fan-out and the merge.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core.model_id import canonical_model_id
from core.security_utils import mask_account_id
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_models import (
    DeprecatedModelRow,
    EolAlarmPlanResponse,
    ExitContinuity,
    FailoverContinuity,
    FoundationModel,
    FoundationModelCatalog,
    InferenceProfile,
    InferenceProfilesResponse,
    LifecycleExposureResponse,
    LifecycleExposureRow,
    ModelContinuityResponse,
    ModelLifecycleRisk,
    ModelMetricsResponse,
    ModelRuntimeMetrics,
    ProfileFanout,
    PromptRouter,
    PromptRoutersResponse,
    RouterFallback,
    ServingContinuity,
    SubstitutabilityContinuity,
    serving_fanout_buckets,
    serving_fanout_floor_note,
)
from services.govern_invocations_service import model_vendor_namespace

logger = logging.getLogger(__name__)

# Read-through cache TTLs (seconds). The catalog barely changes; runtime metrics
# move slowly over a multi-day window — short TTLs keep repeat page loads instant.
_CATALOG_TTL = 900   # 15 min
_METRICS_TTL = 120   # 2 min
_ROUTING_TTL = 900   # 15 min — profiles/routers change rarely
_CONTINUITY_TTL = 900  # 15 min — lifecycle dates and routing topology move on release cycles

# Timeouts ONLY. `core.multiregion.run_over_regions` documents in so many words that the
# proper fix for an abandoned fan-out thread is "bounding the AWS clients themselves with a
# botocore connect/read timeout" — this is that bound. Retries are deliberately left at the
# botocore default: pinning `max_attempts` down has measurably broken a working read on this
# codebase, and a throttled Bedrock list needs the default backoff to succeed at all.
_BOTO_CFG = BotoConfig(connect_timeout=5, read_timeout=25)

# A `global.*` inference profile routes globally, but AWS returns only LOCAL-region model
# ARNs for it, so the ARN-derived region set is 1 for every one of them. Verified on the
# live account 2026-10-23: all 31 `global.*` profiles report exactly one region, and
# `GetInferenceProfile` returns an IDENTICAL `models` list — checked against all 97 profiles
# in the governed region, 0 of which differed from the list summary. So the fan-out of a
# global profile is NOT MEASURABLE from any Bedrock API, and publishing "1 region" for it
# would assert no redundancy on exactly the profiles designed to have the most.
_GLOBAL_PROFILE_PREFIX = "global."

# CloudWatch AWS/Bedrock metric names we roll up per model.
_METRICS = {
    "Invocations": "Sum",
    "InvocationLatency": "Average",
    "InvocationClientErrors": "Sum",
    "InvocationServerErrors": "Sum",
    "InputTokenCount": "Sum",
    "OutputTokenCount": "Sum",
    "CacheReadInputTokenCount": "Sum",
    "CacheWriteInputTokenCount": "Sum",
}

# The subset of _METRICS that an error rate is computed FROM. Named because the tri-state
# turns on it: `get_metric_data` answers for a metric that was never published with an
# empty `Values` list, indistinguishable from a series that summed to zero, and for these
# two the difference is the whole measurement. Measured in us-east-1 on 2026-11-02 by
# paginating `cloudwatch:ListMetrics(Namespace="AWS/Bedrock")`: `Invocations`,
# `InvocationLatency` and `InputTokenCount` carry 5 ModelId series each, while
# `InvocationClientErrors`, `InvocationServerErrors` and `InvocationThrottles` carry ZERO
# and are absent from the namespace entirely. Every model therefore published
# `error_rate_pct: 0.00` - and because an error rate is INVERTED, 0 is the most flattering
# value available, so the never-measured answer and the flawless answer were identical.
_ERROR_METRICS = ("InvocationClientErrors", "InvocationServerErrors")

# 30 days. The window the deprecation exposure asks its usage question over, and the same
# one `govern_model_onboarding_service` uses - a deprecation control must not have a
# shorter memory than the deprecation cycle it is policing.
_EXPOSURE_USAGE_WINDOW_HOURS = 720

# Stated on the exposure response so a reader never has to infer what "in use" meant.
_EXPOSURE_USAGE_PREDICATE = (
    "modelId field of /aws/bedrock/model-invocations (120-day retention), read via "
    "GovernInvocationsService.get_invocation_aggregates(hours=720) and keyed by "
    "core.model_id.canonical_model_id. NOT cloudwatch:ListMetrics, whose ~14-day horizon "
    "excluded a LEGACY model that was genuinely in production."
)

# `core.security_utils.mask_account_id` rewrites an account id to twelve asterisks, so a
# single asterisk anywhere is the tell. Matched on the CHARACTER rather than the twelve-run
# so a future change to the mask width cannot quietly re-admit a masked value. No real
# Bedrock model id or ARN contains one. A masked value can never be used as a CloudWatch
# dimension: CloudWatch matches dimension values EXACTLY, so an alarm named after a masked
# ARN would watch a series that does not exist - the quietest possible failure for a
# control whose entire job is to notice something.
_MASK_CHAR = "*"


class _UsageReadFailed(RuntimeError):
    """The usage predicate did not answer.

    Raised instead of returning an empty mapping so a failed read can never be mistaken
    for "nothing deprecated is in use". For an exposure count the empty answer IS the
    reassuring answer, so the two have to be different objects.
    """


@dataclass(frozen=True)
class _ModelUsage:
    """Per-model usage from the log group, with the provenance of the read attached.

    `forms` keeps the RAW ids verbatim per canonical model because the canonical id is not
    a CloudWatch dimension value and an alarm has to name one that is.
    """

    #: {canonical model id: sorted raw modelId values seen for it}
    forms: dict[str, list[str]]
    #: {canonical model id: invocations in the window}
    counts: dict[str, int]
    #: The upstream response's own `source` string, verbatim.
    source: Optional[str]
    #: True when the per-model query hit its row cap, making every count a FLOOR.
    truncated: bool
    #: Invocations whose record carried no usable modelId. Disclosed, never bucketed.
    unattributed: int


def _is_alarmable_dimension(value: str) -> bool:
    """Whether `value` can be used as a CloudWatch `ModelId` dimension verbatim.

    False for a masked ARN. The invocations service masks account ids before it returns
    anything (correctly - the id must not reach a response), so a profile-ARN call form
    arrives as `arn:aws:bedrock:us-east-1:************:inference-profile/...`. That string
    matches no series, and an alarm built on it would sit in INSUFFICIENT_DATA forever
    while reading as a control that exists.
    """
    return bool(value) and _MASK_CHAR not in value


def _region_from_model_arn(model_arn: str) -> Optional[str]:
    """Parse the region out of a model ARN: arn:aws:bedrock:REGION:acct:... .

    Foundation-model ARNs carry no account (`arn:aws:bedrock:us-east-1::…`),
    inference-profile ARNs do — both keep the region at colon-index 3.
    """
    parts = (model_arn or "").split(":")
    return parts[3] if len(parts) > 3 and parts[3] else None


def _shorten_model_ref(model_arn: str) -> str:
    """Reduce a model/profile ARN to its bare id so no account id is exposed.

    `arn:aws:bedrock:us-east-1:123:inference-profile/us.amazon.nova-pro-v1:0`
    → `us.amazon.nova-pro-v1:0`; a bare id is returned unchanged.
    """
    if model_arn and "/" in model_arn:
        return model_arn.split("/", 1)[1]
    return model_arn


def _with_cache_note(result, cached_at: float):
    """Stamp an honest 'cached as of' age onto a live response's note.

    Only annotates live results served from cache (age > ~2s); fresh loads and
    non-live fallbacks are returned untouched so their own note is preserved.
    """
    if not getattr(result, "live", False):
        return result
    age = time.time() - cached_at
    if age < 2:
        return result
    stamp = f"Cached {int(age)}s ago"
    # ttl_cache hands back the object it still holds, so mutating result.note
    # would append a stamp per hit and grow the cached note without bound.
    # model_copy swaps only this top-level scalar, leaving the cache entry intact.
    note = f"{result.note} · {stamp}" if result.note else stamp
    return result.model_copy(update={"note": note})


class GovernModelsService:
    def __init__(self, region: str = "us-east-1"):
        self.region = region
        self._bedrock = None
        self._cw = None

    def _bedrock_client(self):
        if self._bedrock is None:
            self._bedrock = aws_clients.client("bedrock", self.region, config=_BOTO_CFG)
        return self._bedrock

    def _cw_client(self):
        if self._cw is None:
            self._cw = aws_clients.client("cloudwatch", self.region)
        return self._cw

    def get_catalog(self, provider: Optional[str] = None) -> FoundationModelCatalog:
        """Cached wrapper around the live Bedrock catalog fetch (15 min TTL)."""
        key = f"models:catalog:{self.region}:{provider or 'all'}"
        result, cached_at = get_or_load(
            key, _CATALOG_TTL, lambda: self._fetch_catalog(provider),
            should_cache=lambda r: r.live,
        )
        return _with_cache_note(result, cached_at)

    def _fetch_catalog(self, provider: Optional[str] = None) -> FoundationModelCatalog:
        """Real Bedrock foundation-model catalog (bedrock:ListFoundationModels).

        provider: optional case-insensitive filter on providerName.
        """
        try:
            resp = self._bedrock_client().list_foundation_models()
            summaries = resp.get("modelSummaries", [])
            models: list[FoundationModel] = []
            for s in summaries:
                pname = s.get("providerName", "") or ""
                if provider and pname.lower() != provider.lower():
                    continue
                models.append(FoundationModel(
                    model_id=s.get("modelId", ""),
                    name=s.get("modelName", s.get("modelId", "")),
                    provider=pname,
                    input_modalities=s.get("inputModalities", []) or [],
                    output_modalities=s.get("outputModalities", []) or [],
                    streaming=bool(s.get("responseStreamingSupported", False)),
                    inference_types=s.get("inferenceTypesSupported", []) or [],
                    # `or None`, NOT a default of "ACTIVE". The old parse read
                    # `.get("status", "ACTIVE")`, which fabricated a healthy lifecycle for
                    # any model AWS published no block for - and line below then counted
                    # that fabrication into `active`, a derived number under live=True.
                    # `_continuity_substitutability` in this same file already had this
                    # right ("silence is not health"); the two readers disagreed.
                    # Live impact when fixed on 2026-10-31 was ZERO: every model in
                    # us-east-1 (124), us-east-2 (97) and us-west-2 (121) publishes a
                    # status. Latent, not shipped - stated so nobody re-inflates it.
                    lifecycle=(s.get("modelLifecycle") or {}).get("status") or None,
                    available_regions=[self.region],
                ))
            models.sort(key=lambda m: (m.provider.lower(), m.name.lower()))
            providers = sorted({m.provider for m in models if m.provider})
            active = sum(1 for m in models if m.lifecycle == "ACTIVE")
            unreported = sum(1 for m in models if m.lifecycle is None)
            return FoundationModelCatalog(
                models=models, total=len(models), providers=providers, active=active,
                lifecycle_unreported=unreported,
                live=True, source="bedrock-list-foundation-models",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("ListFoundationModels unavailable, returning fallback catalog: %s", e)
            return FoundationModelCatalog(
                models=[], total=0, providers=[], active=0,
                live=False, source="unavailable-fallback",
                note="Bedrock unreachable or bedrock:ListFoundationModels not granted.",
            )

    def get_runtime_metrics(self, days: int = 7) -> ModelMetricsResponse:
        """Cached wrapper around the live CloudWatch metrics fetch (5 min TTL)."""
        key = f"models:runtime:{self.region}:{days}"
        result, cached_at = get_or_load(
            key, _METRICS_TTL, lambda: self._fetch_runtime_metrics(days),
            should_cache=lambda r: r.live,
        )
        return _with_cache_note(result, cached_at)

    def _invoked_model_dimensions(self) -> set[str]:
        """Every `ModelId` dimension carrying an AWS/Bedrock `Invocations` series.

        THE DISCOVERY STEP FOR THE METRICS TABLE, AND NOTHING ELSE. It is the right
        predicate here and only here: this is how you find out which series
        `get_metric_data` can be asked about, so by construction it cannot miss a series
        that exists.

        IT IS THE WRONG PREDICATE FOR "IS THIS MODEL IN USE", and the old version of this
        docstring said the opposite - that the lifecycle exposure join "needs exactly
        this". That claim shipped a false all-clear. `list_metrics` only surfaces
        RECENTLY-ACTIVE series: measured in us-east-1 on 2026-11-02 it returns 5 ModelId
        dimensions, while the `/aws/bedrock/model-invocations` log group (120-day
        retention) returns 16 raw rows over 30 days, canonicalizing to 9 models plus 1
        invocation with no modelId. The models it misses are precisely those last called
        more than ~14 days ago, which for a DEPRECATION question is the population that
        matters most. See
        `_invoked_models_from_log_group`.

        Deliberately filtered to `MetricName="Invocations"` rather than listing the whole
        namespace. Measured 2026-10-31 in us-east-1: the namespace publishes 34 metrics, 26
        of them ModelId-dimensioned across 6 metric names, for 5 distinct models. Listing
        unfiltered and collecting dimensions yields the same 5 models but pages through 5x
        the metrics to get there.

        Raises rather than returning an empty set on failure: an empty set is a meaningful
        measurement ("nothing called Bedrock") and must not be confused with a failed read.
        Callers decide how to degrade.
        """
        out: set[str] = set()
        paginator = self._cw_client().get_paginator("list_metrics")
        for page in paginator.paginate(Namespace="AWS/Bedrock", MetricName="Invocations"):
            for m in page.get("Metrics", []):
                for d in m.get("Dimensions", []):
                    if d.get("Name") == "ModelId" and d.get("Value"):
                        out.add(d["Value"])
        return out

    def _invoked_models_from_log_group(self) -> _ModelUsage:
        """Models this account actually CALLED, from the invocation log group.

        THE USAGE PREDICATE FOR THE DEPRECATION JOIN. Delegates to
        `GovernInvocationsService.get_invocation_aggregates(hours=720)` - the service that
        already owns this read - rather than adding a third way to ask "what is in use".
        This repo had exactly two and they disagreed by a factor of two; a third would have
        made the disagreement unresolvable. `govern_model_onboarding_service._fetch_usage`
        is the sibling caller and uses the same window for the same reason.

        CANONICALIZED AND ROLLED UP. The log group reports one model under every form it
        was called through - measured in us-east-1 over 30 days,
        `anthropic.claude-sonnet-4-5-20250929-v1:0` appears as `global.…` (8 calls),
        `us.…` (1) and a profile ARN (1). Feeding those three raw strings into the join
        would report THREE deprecated models in use where one was called. The raw forms are
        kept per model because an alarm has to name one.

        RAISES ON A FAILED OR NON-LIVE READ. An empty mapping is a legitimate measurement
        ("nothing called Bedrock in the window") and the caller must be able to tell it
        apart from a read that died - for an exposure count they are the same number and
        opposite claims.
        """
        from services.govern_invocations_service import GovernInvocationsService

        try:
            agg = GovernInvocationsService(region=self.region).get_invocation_aggregates(
                hours=_EXPOSURE_USAGE_WINDOW_HOURS
            )
        except Exception as e:  # noqa: BLE001 - re-raised as the explicit failure signal
            raise _UsageReadFailed(type(e).__name__) from e

        if not agg.live:
            raise _UsageReadFailed(getattr(agg, "source", None) or "not-live")

        forms: dict[str, list[str]] = {}
        counts: dict[str, int] = {}
        unattributed = 0
        for row in (agg.per_model or []):
            raw = (row.model_id or "").strip()
            n = int(row.invocations or 0)
            # The invocations service substitutes the literal "unknown" for a record that
            # carried no modelId. It must NOT become a row called "unknown" in a model
            # inventory - that reads as a model nobody can identify rather than as a log
            # record missing a field. Counted and disclosed instead, matching
            # govern_model_onboarding_service._fetch_usage.
            if not raw or raw == "unknown":
                unattributed += n
                continue
            canon = canonical_model_id(raw)
            if not canon or canon == "unknown":
                unattributed += n
                continue
            bucket = forms.setdefault(canon, [])
            if raw not in bucket:
                bucket.append(raw)
            counts[canon] = counts.get(canon, 0) + n

        return _ModelUsage(
            forms={k: sorted(v) for k, v in forms.items()},
            counts=counts,
            source=agg.source,
            truncated=bool(getattr(agg, "models_truncated", False)),
            unattributed=unattributed,
        )

    def _fetch_runtime_metrics(self, days: int = 7) -> ModelMetricsResponse:
        """Per-model runtime metrics from CloudWatch AWS/Bedrock over the window.

        Discovers the models emitting metrics (list_metrics on Invocations),
        then batch-pulls each metric per ModelId via get_metric_data. Rolls up
        cross-region + bare ids into a single canonical model row.

        ERRORS ARE TRI-STATE, NOT ZERO-BY-DEFAULT. `get_metric_data` returns an empty
        `Values` list both for "this series summed to zero" and for "this series was never
        published", and the old parse coerced both to 0.0 - so `error_rate_pct` was a
        fabricated 0.00% on every model in an account where no AWS/Bedrock error metric
        carries a ModelId series at all (see `_ERROR_METRICS`). `client_errors`,
        `server_errors` and `error_rate_pct` are now None when nothing answered, with
        `error_reads_attempted` / `error_reads_measured` published beside them. A series
        that EXISTS and genuinely sums to 0 still reports 0 - losing that half would just
        trade one lie for another.
        """
        try:
            cw = self._cw_client()
            # 1) Discover which ModelId dimensions actually emit Invocations.
            model_ids = self._invoked_model_dimensions()
            if not model_ids:
                return ModelMetricsResponse(
                    by_model=[], window_days=days, live=False, source="no-data",
                    note="No AWS/Bedrock ModelId metrics found — no model invocations in this account yet.",
                )

            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            period = 86400 * max(1, days)  # single bucket over the whole window

            # 2) Build one query per (raw model id, metric).
            raw_ids = sorted(model_ids)
            queries = []
            qid_map: dict[str, tuple[str, str]] = {}  # query id -> (raw_id, metric)
            for i, rid in enumerate(raw_ids):
                for j, (metric, stat) in enumerate(_METRICS.items()):
                    qid = f"m{i}_{j}"
                    qid_map[qid] = (rid, metric)
                    queries.append({
                        "Id": qid,
                        "MetricStat": {
                            "Metric": {
                                "Namespace": "AWS/Bedrock",
                                "MetricName": metric,
                                "Dimensions": [{"Name": "ModelId", "Value": rid}],
                            },
                            "Period": period,
                            "Stat": stat,
                        },
                        "ReturnData": True,
                    })

            # 3) get_metric_data caps at 500 queries per call — chunk defensively.
            results: dict[str, float] = {}
            # Query ids whose metric returned at least one datapoint. CloudWatch returns
            # an EMPTY Values list both for "this metric summed to zero" and for "this
            # metric was never published for this model" — and for the cache metrics
            # those mean opposite things. A model that has never had prompt caching
            # requested publishes no CacheReadInputTokenCount at all; reporting that as
            # a measured 0 asserts a 0% cache hit rate was observed, when nothing was.
            # Tracked here so the cache fields can be None rather than a fabricated 0.
            #
            # THE SAME APPLIES TO THE ERROR METRICS, and that half was missing until
            # 2026-11-02. The `else 0.0` on the next-but-one line is still there and is
            # still correct - it keeps `results` a plain float map - but it is no longer
            # the thing that decides what gets PUBLISHED. `_ERROR_METRICS` are gated on
            # `measured` exactly like the cache fields, because no AWS/Bedrock error metric
            # carries a ModelId series in this account and the coerced 0.0 was reaching the
            # wire as a flawless `error_rate_pct: 0.00` on every model. Do not read the
            # `0.0` below as evidence that an absent error series means zero errors.
            with_data: set[str] = set()
            for k in range(0, len(queries), 450):
                chunk = queries[k:k + 450]
                resp = cw.get_metric_data(MetricDataQueries=chunk, StartTime=start, EndTime=end)
                for r in resp.get("MetricDataResults", []):
                    vals = r.get("Values", [])
                    results[r["Id"]] = sum(vals) if vals else 0.0
                    if vals:
                        with_data.add(r["Id"])

            # 4) Roll up per canonical model id. Organize the raw per-(id, metric)
            #    results first so latency can be invocation-weighted correctly.
            per_rid: dict[str, dict[str, float]] = {}
            # Metric names that returned data for at least one raw id rolling up to a
            # given canonical model. A canonical model can merge several raw ids (e.g.
            # regional and cross-region copies of one model), and it counts as measured
            # if ANY of them published the metric.
            measured: dict[str, set[str]] = {}
            # How many error-metric READS were issued per canonical model, and how many
            # came back with a datapoint. Published on the row so "0.00%" can never again
            # be mistaken for a measurement: `error_reads_measured: 0 of 2` is the positive
            # statement that the series do not exist. Counted over queries rather than over
            # metric names because a canonical model can merge several raw ids and the
            # attempt count has to reflect what was actually asked of CloudWatch.
            err_attempted: dict[str, int] = {}
            err_measured: dict[str, int] = {}
            for qid, (rid, metric) in qid_map.items():
                per_rid.setdefault(rid, {})[metric] = results.get(qid, 0.0)
                canon_of_rid = canonical_model_id(rid)
                if qid in with_data:
                    measured.setdefault(canon_of_rid, set()).add(metric)
                if metric in _ERROR_METRICS:
                    err_attempted[canon_of_rid] = err_attempted.get(canon_of_rid, 0) + 1
                    if qid in with_data:
                        err_measured[canon_of_rid] = err_measured.get(canon_of_rid, 0) + 1

            agg: dict[str, dict[str, float]] = {}
            for rid, rid_metrics in per_rid.items():
                canon = canonical_model_id(rid)
                bucket = agg.setdefault(canon, {})
                rid_inv = rid_metrics.get("Invocations", 0.0)
                for metric, val in rid_metrics.items():
                    if metric == "InvocationLatency":
                        continue
                    bucket[metric] = bucket.get(metric, 0.0) + val
                # InvocationLatency is a per-raw-id Average, so pool it as an
                # invocation-weighted mean — and only over raw ids that actually
                # served traffic and returned a latency, so a zero-traffic id's
                # 0.0 average can't dilute the merged model's latency.
                lat_avg = rid_metrics.get("InvocationLatency", 0.0)
                if rid_inv > 0 and lat_avg > 0:
                    bucket["_lat_weighted"] = bucket.get("_lat_weighted", 0.0) + lat_avg * rid_inv
                    bucket["_lat_inv"] = bucket.get("_lat_inv", 0.0) + rid_inv

            by_model: list[ModelRuntimeMetrics] = []
            total_inv = 0
            # None, not 0, until some model's error series actually answers. `0` here would
            # make the fleet rate 0.00% the moment any traffic existed.
            total_err: Optional[int] = None
            total_err_attempted = 0
            total_err_measured = 0
            lat_weighted_sum = 0.0
            for canon, b in agg.items():
                inv = int(b.get("Invocations", 0))
                # SAME TRI-STATE AS THE CACHE FIELDS BELOW, per metric rather than per
                # model: one of the two error series can exist while the other does not,
                # and summing an absent one as 0 would understate the rate. A metric is
                # measured iff it returned a datapoint for at least one raw id rolling up
                # to this canonical model.
                cerr = (
                    int(b.get("InvocationClientErrors", 0))
                    if "InvocationClientErrors" in measured.get(canon, ())
                    else None
                )
                serr = (
                    int(b.get("InvocationServerErrors", 0))
                    if "InvocationServerErrors" in measured.get(canon, ())
                    else None
                )
                # latency: invocation-weighted mean over the raw ids that served traffic
                lat_inv = b.get("_lat_inv", 0.0)
                lat = round(b.get("_lat_weighted", 0.0) / lat_inv, 1) if lat_inv > 0 else 0.0
                err_parts = [v for v in (cerr, serr) if v is not None]
                # None when NEITHER error series answered. A sum over the ones that did is
                # a FLOOR, disclosed by error_reads_measured < error_reads_attempted.
                errs: Optional[int] = sum(err_parts) if err_parts else None
                e_attempted = err_attempted.get(canon, 0)
                e_measured = err_measured.get(canon, 0)
                total_err_attempted += e_attempted
                total_err_measured += e_measured
                by_model.append(ModelRuntimeMetrics(
                    model_id=canon,
                    invocations=inv,
                    avg_latency_ms=lat,
                    client_errors=cerr,
                    server_errors=serr,
                    input_tokens=int(b.get("InputTokenCount", 0)),
                    output_tokens=int(b.get("OutputTokenCount", 0)),
                    # None when CloudWatch published no datapoint for the metric, i.e.
                    # prompt caching was never exercised on this model in this window.
                    # Distinct from 0, which would claim a cache hit rate of 0% was
                    # measured. The UI renders None as "not measured".
                    cache_read_tokens=(
                        int(b.get("CacheReadInputTokenCount", 0))
                        if "CacheReadInputTokenCount" in measured.get(canon, ())
                        else None
                    ),
                    cache_write_tokens=(
                        int(b.get("CacheWriteInputTokenCount", 0))
                        if "CacheWriteInputTokenCount" in measured.get(canon, ())
                        else None
                    ),
                    # None on BOTH arms of the old expression, and the second arm matters
                    # as much as the first: `inv == 0` used to publish 0.0, but a rate over
                    # a zero denominator is undefined, not zero. Same convention as
                    # InvocationOriginSplit.fleet_share_pct.
                    error_rate_pct=(
                        round((errs / inv * 100), 2)
                        if errs is not None and inv > 0
                        else None
                    ),
                    error_reads_attempted=e_attempted,
                    error_reads_measured=e_measured,
                    # Only when traffic was actually recorded: a ModelId dimension can
                    # exist in this region's CloudWatch from an older window and report
                    # zero over this one, which is not "active here".
                    active_regions=[self.region] if inv > 0 else [],
                ))
                total_inv += inv
                if errs is not None:
                    total_err = errs if total_err is None else total_err + errs
                lat_weighted_sum += lat * inv

            by_model.sort(key=lambda m: m.invocations, reverse=True)
            fleet_lat = round(lat_weighted_sum / total_inv, 1) if total_inv > 0 else 0.0
            fleet_err = (
                round(total_err / total_inv * 100, 2)
                if total_err is not None and total_inv > 0
                else None
            )
            # The note carries the METHOD with the number. Three cases, and only the first
            # is a clean measurement.
            if total_err_measured == 0 and total_err_attempted > 0:
                err_note = (
                    f"Error rate NOT MEASURED: 0 of {total_err_attempted} "
                    f"{'/'.join(_ERROR_METRICS)} reads returned a datapoint, so AWS/Bedrock "
                    f"publishes no error series for these models. Reported as null, NOT as "
                    f"0% - a 0% error rate is the most flattering value this field can take."
                )
            elif total_err_measured < total_err_attempted:
                err_note = (
                    f"Error rate is a FLOOR: {total_err_measured} of "
                    f"{total_err_attempted} error-metric reads returned a datapoint, so the "
                    f"numerator omits the series that published nothing."
                )
            else:
                err_note = (
                    f"Error rate measured over {total_err_measured} of "
                    f"{total_err_attempted} error-metric reads."
                )
            return ModelMetricsResponse(
                by_model=by_model,
                total_invocations=total_inv,
                avg_latency_ms=fleet_lat,
                fleet_error_rate_pct=fleet_err,
                error_reads_attempted=total_err_attempted,
                error_reads_measured=total_err_measured,
                window_days=days,
                live=True,
                source="cloudwatch-aws-bedrock",
                note=err_note,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("CloudWatch AWS/Bedrock metrics unavailable, returning fallback: %s", e)
            return ModelMetricsResponse(
                by_model=[], window_days=days, live=False, source="unavailable-fallback",
                note="CloudWatch unreachable or cloudwatch:GetMetricData not granted.",
            )

    def get_inference_profiles(self) -> InferenceProfilesResponse:
        """Cached wrapper around the live inference-profile fetch (15 min TTL)."""
        key = f"models:inference-profiles:{self.region}"
        result, cached_at = get_or_load(
            key, _ROUTING_TTL, self._fetch_inference_profiles,
            should_cache=lambda r: r.live,
        )
        return _with_cache_note(result, cached_at)

    def _fetch_inference_profiles(self) -> InferenceProfilesResponse:
        """Real Bedrock inference profiles (bedrock:ListInferenceProfiles).

        Cross-region system-defined + application-defined profiles. The routed
        regions are parsed from each target model's ARN.
        """
        try:
            bedrock = self._bedrock_client()
            summaries: list[dict] = []
            next_token: Optional[str] = None
            while True:
                kwargs: dict = {"maxResults": 100}
                if next_token:
                    kwargs["nextToken"] = next_token
                resp = bedrock.list_inference_profiles(**kwargs)
                summaries.extend(resp.get("inferenceProfileSummaries", []) or [])
                next_token = resp.get("nextToken")
                if not next_token:
                    break

            profiles: list[InferenceProfile] = []
            for s in summaries:
                models = s.get("models", []) or []
                regions: list[str] = []
                for m in models:
                    r = _region_from_model_arn(m.get("modelArn", "") or "")
                    if r and r not in regions:
                        regions.append(r)
                profiles.append(InferenceProfile(
                    id=s.get("inferenceProfileId", ""),
                    name=s.get("inferenceProfileName", s.get("inferenceProfileId", "")),
                    arn=mask_account_id(s.get("inferenceProfileArn")),
                    description=s.get("description"),
                    type=s.get("type", "") or "",
                    status=s.get("status", "") or "",
                    model_count=len(models),
                    regions=sorted(regions),
                    available_regions=[self.region],
                ))
            profiles.sort(key=lambda p: (p.type, p.name.lower()))
            system_defined = sum(1 for p in profiles if p.type == "SYSTEM_DEFINED")
            application_defined = sum(1 for p in profiles if p.type == "APPLICATION_DEFINED")
            return InferenceProfilesResponse(
                profiles=profiles, total=len(profiles),
                system_defined=system_defined, application_defined=application_defined,
                live=True, source="bedrock-list-inference-profiles",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("ListInferenceProfiles unavailable, returning fallback: %s", e)
            return InferenceProfilesResponse(
                profiles=[], total=0, system_defined=0, application_defined=0,
                live=False, source="unavailable-fallback",
                note="Bedrock unreachable or bedrock:ListInferenceProfiles not granted.",
            )

    def get_prompt_routers(self) -> PromptRoutersResponse:
        """Cached wrapper around the live prompt-router fetch (15 min TTL)."""
        key = f"models:prompt-routers:{self.region}"
        result, cached_at = get_or_load(
            key, _ROUTING_TTL, self._fetch_prompt_routers,
            should_cache=lambda r: r.live,
        )
        return _with_cache_note(result, cached_at)

    def _fetch_prompt_routers(self) -> PromptRoutersResponse:
        """Real Bedrock intelligent prompt routers (bedrock:ListPromptRouters).

        The fallback model ARN is shortened to a bare model id so no account id
        is surfaced to the UI.
        """
        try:
            bedrock = self._bedrock_client()
            summaries: list[dict] = []
            next_token: Optional[str] = None
            while True:
                kwargs: dict = {"maxResults": 100}
                if next_token:
                    kwargs["nextToken"] = next_token
                resp = bedrock.list_prompt_routers(**kwargs)
                summaries.extend(resp.get("promptRouterSummaries", []) or [])
                next_token = resp.get("nextToken")
                if not next_token:
                    break

            routers: list[PromptRouter] = []
            for s in summaries:
                models = s.get("models", []) or []
                fallback_arn = (s.get("fallbackModel") or {}).get("modelArn")
                # Vendor namespaces of the ROUTED models, parsed from the ARNs AWS
                # already returns. Without these, "is the fallback a different vendor"
                # has nothing to compare against and would answer "no" by construction.
                routed_vendors = sorted({
                    ns for ns in (
                        model_vendor_namespace(m.get("modelArn")) for m in models
                    ) if ns
                })
                routers.append(PromptRouter(
                    name=s.get("promptRouterName", "") or "",
                    arn=mask_account_id(s.get("promptRouterArn")),
                    description=s.get("description"),
                    status=s.get("status", "") or "",
                    type=s.get("type", "") or "",
                    model_count=len(models),
                    fallback_model=_shorten_model_ref(fallback_arn) if fallback_arn else None,
                    routed_vendors=routed_vendors,
                    available_regions=[self.region],
                ))
            routers.sort(key=lambda r: r.name.lower())
            return PromptRoutersResponse(
                routers=routers, total=len(routers),
                live=True, source="bedrock-list-prompt-routers",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("ListPromptRouters unavailable, returning fallback: %s", e)
            return PromptRoutersResponse(
                routers=[], total=0,
                live=False, source="unavailable-fallback",
                note="Bedrock unreachable or bedrock:ListPromptRouters not granted.",
            )

    # -----------------------------------------------------------------------
    # AI service continuity — HKMA ART R.5.2
    # -----------------------------------------------------------------------

    def get_model_continuity(self) -> ModelContinuityResponse:
        """Cached wrapper around the continuity read (15 min TTL)."""
        key = f"models:continuity:{self.region}"
        result, cached_at = get_or_load(
            key, _CONTINUITY_TTL, self._fetch_model_continuity,
            should_cache=lambda r: r.live,
        )
        return _with_cache_note(result, cached_at)

    def _fetch_model_continuity(self) -> ModelContinuityResponse:
        """Measure the three continuity limbs AWS can actually answer.

        Three limbs, three EXISTING list calls — no per-resource fan-out at all:

          serving          bedrock:ListInferenceProfiles  (via the cached reader)
          failover         bedrock:ListPromptRouters      (via the cached reader)
          substitutability bedrock:ListFoundationModels   (re-read raw, see below)

        The deliberate absence of a fan-out is the design, not an omission.
        `GetInferenceProfile` was measured against all 97 profiles in the governed
        region and returned a region set identical to the list summary on every one
        (and throttled once when swept in a second region), so 97 extra API calls
        would buy nothing. The cap-and-deadline rule for fan-outs therefore has
        nothing to bound here; what it would have protected is instead removed.

        The catalog is re-read raw rather than reusing `get_catalog()` because that
        parse keeps only `modelLifecycle.status` and discards `legacyTime` and
        `endOfLifeTime` — the dated deprecation signal this limb is made of. It
        also defaults a missing status to "ACTIVE", which this limb refuses to do.

        Each limb settles INDEPENDENTLY: one unavailable read leaves its own limb
        unmeasured and never zeroes the other two.
        """
        serving = self._continuity_serving()
        failover = self._continuity_failover()
        substitutability = self._continuity_substitutability()

        # Exit is hard-wired unmeasured; it is not a read that failed.
        exit_strategy = ExitContinuity()

        measured_limbs = sum(
            1 for limb in (serving, failover, substitutability) if limb.measured
        )
        live = measured_limbs > 0

        establishes, does_not = continuity_evidence(serving, failover, substitutability)

        notes = [limb.note for limb in (serving, failover, substitutability) if limb.note]
        return ModelContinuityResponse(
            limbs_measured=measured_limbs,  # exit can never contribute
            serving=serving,
            failover=failover,
            substitutability=substitutability,
            exit_strategy=exit_strategy,
            establishes=establishes,
            does_not_establish=does_not,
            live=live,
            source=(
                "bedrock-list-inference-profiles + bedrock-list-prompt-routers + "
                "bedrock-list-foundation-models"
            ),
            note=" · ".join(notes) if notes else None,
        )

    def _continuity_serving(self) -> ServingContinuity:
        """Model-serving continuity from the inference-profile region fan-out."""
        profiles_resp = self.get_inference_profiles()
        if not profiles_resp.live:
            return ServingContinuity(
                measured=False,
                note=(
                    "Inference profiles not read, so model-serving continuity is NOT ASSESSED. "
                    f"{profiles_resp.note or 'bedrock:ListInferenceProfiles did not answer.'}"
                ),
            )

        rows: list[ProfileFanout] = []
        for p in profiles_resp.profiles:
            if p.id.startswith(_GLOBAL_PROFILE_PREFIX):
                # None, not len(p.regions): AWS returns only local-region model ARNs
                # for a global profile and GetInferenceProfile returns an identical
                # list, so the 1 it would yield is an API limit, not a measurement.
                rows.append(ProfileFanout(
                    id=p.id, type=p.type, region_count=None, regions=[], fanout_measurable=False,
                ))
                continue
            rows.append(ProfileFanout(
                id=p.id, type=p.type, region_count=len(p.regions),
                regions=list(p.regions), fanout_measurable=True,
            ))

        # Shared with the cross-region merge in routes/govern_models.py. The two
        # used to count independently and disagreed on a profile with no resolved
        # region: this path said "single", the merge said "single" via `or 0`, and
        # both were asserting no redundancy from a parse that found nothing.
        multi, single, undetermined, max_fanout = serving_fanout_buckets(rows)

        return ServingContinuity(
            measured=True,
            profiles_total=len(rows),
            multi_region_profiles=multi,
            single_region_profiles=single,
            unmeasurable_profiles=undetermined,
            max_region_fanout=max_fanout,
            profiles=rows,
            note=serving_fanout_floor_note(multi, single, undetermined, len(rows)),
        )

    def _continuity_failover(self) -> FailoverContinuity:
        """Declared failover from prompt routers, classified by vendor.

        A router's `fallbackModel` is a genuine AWS-declared failover target. Whether
        it is a DIFFERENT vendor is the question that matters for R.5.2, so it is
        measured rather than assumed: on the live account every router falls back
        within one vendor, which is intra-vendor failover and not substitutability.
        """
        routers_resp = self.get_prompt_routers()
        if not routers_resp.live:
            return FailoverContinuity(
                measured=False,
                note=(
                    "Prompt routers not read, so declared model failover is NOT ASSESSED. "
                    f"{routers_resp.note or 'bedrock:ListPromptRouters did not answer.'}"
                ),
            )

        rows: list[RouterFallback] = []
        with_fallback = cross = same = 0
        for r in routers_resp.routers:
            fb_ns = model_vendor_namespace(r.fallback_model) if r.fallback_model else None
            # The vendor set spans the ROUTED models and the fallback together, so
            # `cross_vendor` is a comparison and not a constant.
            vendors = sorted(set(r.routed_vendors) | ({fb_ns} if fb_ns else set()))
            cross_vendor: Optional[bool] = None
            if r.fallback_model:
                with_fallback += 1
                # Cross-vendor means the fallback vendor is not among the routed vendors:
                # failing over to a vendor you were not already using. A router with no
                # resolvable routed vendor stays None rather than being called cross-vendor
                # on the strength of an empty comparison set.
                if fb_ns and r.routed_vendors:
                    cross_vendor = fb_ns not in set(r.routed_vendors)
                    if cross_vendor:
                        cross += 1
                    else:
                        same += 1
            rows.append(RouterFallback(
                name=r.name,
                fallback_model=r.fallback_model,
                routed_model_count=r.model_count,
                vendors=vendors,
                cross_vendor=cross_vendor,
            ))

        return FailoverContinuity(
            measured=True,
            routers_total=len(rows),
            routers_with_fallback=with_fallback,
            cross_vendor_fallback_routers=cross,
            same_vendor_fallback_routers=same,
            routers=rows,
            note=(
                f"{same} of {cross + same} classifiable router fallback(s) fall back to the SAME "
                "vendor. A same-vendor fallback is failover WITHIN a provider; it is not evidence "
                "that the provider could be substituted."
                + (
                    f" {with_fallback - cross - same} fallback(s) could not be classified because "
                    "no vendor namespace resolved from the routed models."
                    if with_fallback - cross - same else ""
                )
            ) if (cross + same) else None,
        )

    def _continuity_substitutability(self) -> SubstitutabilityContinuity:
        """Deprecation exposure from each model's own `modelLifecycle` block.

        `ListFoundationModels` already returns `status`, `legacyTime`, `endOfLifeTime`,
        `startOfLifeTime` and `publicExtendedAccessTime` — verified against the live
        response. The catalog parse kept only `status`, so the dated signal was being
        dropped at the parse rather than being unavailable.
        """
        try:
            resp = self._bedrock_client().list_foundation_models()
            summaries = resp.get("modelSummaries", []) or []
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("ListFoundationModels unavailable for continuity read: %s", e)
            return SubstitutabilityContinuity(
                measured=False,
                note=(
                    "Model lifecycle not read, so substitutability is NOT ASSESSED. Bedrock "
                    "unreachable or bedrock:ListFoundationModels not granted."
                ),
            )

        now = datetime.now(timezone.utc)
        active = legacy = unreported = dated = 0
        at_risk: list[ModelLifecycleRisk] = []
        soonest: Optional[datetime] = None

        for s in summaries:
            lc = s.get("modelLifecycle") or {}
            status = (lc.get("status") or "").strip() or None
            if status == "ACTIVE":
                active += 1
            elif status:
                legacy += 1
            else:
                # AWS said nothing. Not folded into `active` — silence is not health.
                unreported += 1

            eol = lc.get("endOfLifeTime")
            legacy_at = lc.get("legacyTime")
            if eol is not None:
                dated += 1
                if soonest is None or eol < soonest:
                    soonest = eol

            if status not in (None, "ACTIVE") or eol is not None:
                at_risk.append(ModelLifecycleRisk(
                    model_id=s.get("modelId", "") or "",
                    provider=s.get("providerName", "") or "",
                    status=status,
                    legacy_at=legacy_at.isoformat() if legacy_at is not None else None,
                    end_of_life_at=eol.isoformat() if eol is not None else None,
                    days_to_end_of_life=(eol - now).days if eol is not None else None,
                ))

        at_risk.sort(key=lambda m: (m.end_of_life_at or "9999", m.model_id))
        return SubstitutabilityContinuity(
            measured=True,
            models_total=len(summaries),
            active=active,
            legacy=legacy,
            lifecycle_unreported=unreported,
            with_end_of_life_date=dated,
            soonest_end_of_life_at=soonest.isoformat() if soonest is not None else None,
            at_risk=at_risk,
            note=(
                f"{legacy} model(s) are LEGACY and {dated} carry a dated end-of-life. A LEGACY "
                "model still answers today; the date is when the alternative stops existing, "
                "which is the substitutability signal."
            ) if (legacy or dated) else None,
        )

    # --- deprecated-model exposure, and the one act this module owns ----------

    def _catalog_lifecycle_rows(self) -> list:
        """The catalog reduced to `core.model_lifecycle.CatalogModel` rows.

        Reads `list_foundation_models` directly rather than going through
        `_fetch_catalog`, because the parsed `FoundationModel` drops the end-of-life date -
        and the date is the whole difference between "deprecated" and "deprecated, and you
        have until March". Raises on failure; the caller degrades.
        """
        from core.model_lifecycle import CatalogModel

        resp = self._bedrock_client().list_foundation_models()
        rows = []
        for s in resp.get("modelSummaries", []) or []:
            mid = s.get("modelId") or ""
            if not mid:
                continue
            lc = s.get("modelLifecycle") or {}
            eol = lc.get("endOfLifeTime")
            rows.append(CatalogModel(
                model_id=mid,
                # `or None`, never a default of ACTIVE. See _fetch_catalog for the defect
                # this mirrors the fix of.
                status=(lc.get("status") or None),
                end_of_life_date=eol.isoformat() if hasattr(eol, "isoformat") else (
                    str(eol) if eol else None
                ),
            ))
        return rows

    def get_lifecycle_exposure(self) -> LifecycleExposureResponse:
        """Cached wrapper around the deprecated-model exposure join (15 min TTL)."""
        key = f"models:lifecycle-exposure:{self.region}"
        result, cached_at = get_or_load(
            key, _CONTINUITY_TTL, self._fetch_lifecycle_exposure,
            should_cache=lambda r: r.live,
        )
        return _with_cache_note(result, cached_at)

    def _fetch_lifecycle_exposure(self) -> LifecycleExposureResponse:
        """Join what AWS has deprecated against what this account actually invokes.

        TWO READS, AND THEY DEGRADE DIFFERENTLY, which is why they are not in one `try`:

          catalog   `bedrock:ListFoundationModels`. Without it there is NO lifecycle
                    information, so the response is live=False. An exposure of 0 over a
                    catalog of 0 is a fabrication, not a finding.
          usage     the `/aws/bedrock/model-invocations` log group, over 720h. Without it
                    the catalog is still readable, so the deprecated-models-available list
                    is honest - but nothing can be said about exposure, and the response
                    degrades to UNKNOWN rather than reporting 0.

        THE USAGE PREDICATE CHANGED ON 2026-11-02 AND THE OLD ONE WAS THE DEFECT. This
        method used to feed `_invoked_model_dimensions()` (`cloudwatch:ListMetrics`) into
        the join. That API has a ~14-day horizon, so it reported 5 models in use and
        `at_risk_in_use: 0` while `anthropic.claude-sonnet-4-5-20250929-v1:0` - LEGACY
        since 2026-10-08, EOL 2027-04-08 - had been invoked 10 times in the preceding 30
        days. A deprecation control with a shorter memory than the deprecation cycle
        produces a FALSE ALL-CLEAR, and no denominator on the response would have revealed
        it: "0 of 5, catalog of 124" was self-consistent and wrong. The predicate actually
        used is now published (`usage_predicate`, `usage_window_hours`, `usage_source`).

        An EMPTY usage set is NOT a failure: it means nothing called Bedrock, and the
        exposure is then genuinely zero. The distinction between "measured empty" and
        "could not measure" is the whole reason these are separate.
        """
        from core.model_lifecycle import join_usage_to_lifecycle

        try:
            catalog = self._catalog_lifecycle_rows()
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("ListFoundationModels unavailable for lifecycle exposure: %s", e)
            return LifecycleExposureResponse(
                live=False, source="unavailable-fallback",
                note=(
                    "Model lifecycle NOT READ, so deprecated-model exposure is NOT "
                    "ASSESSED - not zero. Bedrock unreachable or "
                    "bedrock:ListFoundationModels not granted."
                ),
            )

        usage: Optional[_ModelUsage] = None
        usage_error = ""
        try:
            usage = self._invoked_models_from_log_group()
        except _UsageReadFailed as e:
            usage_error = str(e) or "unknown"
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            usage_error = type(e).__name__

        exposure = join_usage_to_lifecycle(
            catalog=catalog,
            invoked_metric_model_ids=sorted(usage.forms) if usage else [],
        )

        if usage is None:
            # The catalog half is real, so the available-deprecated list is published. The
            # exposure half is not, and must not read as 0. `live=False` is what stops the
            # frontend's LiveDataBadge and the EOL alarm planner from treating an
            # unmeasured exposure as an empty one.
            return LifecycleExposureResponse(
                at_risk_available=[
                    DeprecatedModelRow(
                        model_id=m.model_id, status=m.status,
                        end_of_life_date=m.end_of_life_date,
                    )
                    for m in exposure.at_risk_available
                ],
                catalog_total=exposure.catalog_total,
                usage_predicate=_EXPOSURE_USAGE_PREDICATE,
                usage_window_hours=_EXPOSURE_USAGE_WINDOW_HOURS,
                live=False,
                source="bedrock-list-foundation-models (usage read failed)",
                note=(
                    f"{len(exposure.at_risk_available)} deprecated model(s) exist in a "
                    f"catalog of {exposure.catalog_total}, but the invocation log-group "
                    f"read failed ({usage_error}) so USAGE IS UNKNOWN. Exposure is NOT "
                    f"ASSESSED - it is not zero."
                ),
            )

        def _rows(items):
            return [
                LifecycleExposureRow(
                    metric_model_id=r.metric_model_id,
                    catalog_model_id=r.catalog_model_id,
                    resolution=r.resolution,
                    status=(r.catalog.status if r.catalog else None),
                    end_of_life_date=(r.catalog.end_of_life_date if r.catalog else None),
                    # The verbatim call forms behind the canonical key. Carried onto every
                    # bucket, not just the exposure, because an `unresolved_in_use` row is
                    # exactly where somebody needs to see what string failed to resolve.
                    observed_forms=list(usage.forms.get(r.metric_model_id, [])),
                    invocations_in_window=usage.counts.get(r.metric_model_id),
                )
                for r in items
            ]

        note = exposure.note
        if usage.truncated:
            note = (
                f"{note} EVERY COUNT HERE IS A FLOOR: the per-model usage query hit its "
                f"row cap, so a deprecated model may sit in the rows that were dropped."
            )
        if usage.unattributed:
            note = (
                f"{note} {usage.unattributed} invocation(s) carried no usable modelId and "
                f"are in no bucket - their lifecycle is unknowable, not ACTIVE."
            )
        return LifecycleExposureResponse(
            at_risk_in_use=_rows(exposure.at_risk_in_use),
            at_risk_available=[
                DeprecatedModelRow(
                    model_id=m.model_id, status=m.status,
                    end_of_life_date=m.end_of_life_date,
                )
                for m in exposure.at_risk_available
            ],
            active_in_use=_rows(exposure.active_in_use),
            unresolved_in_use=_rows(exposure.unresolved_in_use),
            lifecycle_unreported_in_use=_rows(exposure.lifecycle_unreported_in_use),
            exposure_count=exposure.exposure_count,
            catalog_total=exposure.catalog_total,
            invoked_total=exposure.invoked_total,
            usage_predicate=_EXPOSURE_USAGE_PREDICATE,
            usage_window_hours=_EXPOSURE_USAGE_WINDOW_HOURS,
            usage_source=usage.source,
            usage_truncated=usage.truncated,
            unattributed_invocations=usage.unattributed,
            live=True,
            source=(
                "bedrock-list-foundation-models + "
                + (usage.source or "cloudwatch-logs-insights")
            ),
            note=note,
        )

    def plan_eol_model_alarms(
        self, *, apply: bool = False, sns_topic_arn: Optional[str] = None
    ) -> EolAlarmPlanResponse:
        """Plan - and only with `apply=True`, create - an alarm per deprecated model in use.

        DRY RUN BY DEFAULT, matching every other act in this codebase: with `apply=False`
        the only writes are none, and the only extra read is the `describe_alarms` needed
        to diff.

        THIS PLANNER NEEDS NO CONFIGURED THRESHOLD, and it is the only one here that does
        not. Its threshold is structurally zero because any invocation of a non-ACTIVE
        model is the finding, so there is no operator figure to hold for. Contrast
        `plan_ceiling_alarms`, which returns an empty plan plus the variable names when no
        ceiling is configured.

        AN EMPTY PLAN IS NO LONGER THE EXPECTED RESULT, and the old claim here ("Measured
        2026-10-31: 8 deprecated models in the catalog, 0 of them invoked") was the
        downstream symptom of the exposure defect, not a fact about the account. The
        subject set came from `cloudwatch:ListMetrics`, whose ~14-day horizon hid a LEGACY
        model that had been invoked 10 times in 30 days. `_fetch_lifecycle_exposure` now
        reads the log group and this planner is non-empty on this account.

        THE SUBJECT OF AN ALARM IS A RAW CALL FORM, NEVER THE CANONICAL ID. CloudWatch
        matches dimension values exactly, so `anthropic.claude-sonnet-4-5-20250929-v1:0`
        would watch nothing - the series live under `global.anthropic.…` and `us.anthropic.
        …`, which is why one deprecated model can need several alarms. A form the predicate
        only ever saw as an ARN arrives with its account id masked and cannot be alarmed at
        all; those models go to `unalarmable` rather than quietly vanishing between
        `exposure_count` and `len(specs)`.
        """
        from core.ceiling_alarms import (
            diff_against_existing,
            eol_model_invocation_alarm_specs,
            is_ava_govern_alarm,
        )

        exposure = self.get_lifecycle_exposure()
        if not exposure.live:
            return EolAlarmPlanResponse(
                dry_run=not apply, live=False, source=exposure.source,
                note=(
                    "No alarms planned: deprecated-model exposure could not be measured, "
                    "so the subject set is UNKNOWN rather than empty. "
                    + (exposure.note or "")
                ),
            )

        subjects: list[tuple[str, Optional[str]]] = []
        unalarmable: list[str] = []
        for r in exposure.at_risk_in_use:
            # `observed_forms` is the log-group predicate's output; fall back to the key
            # itself so a producer that reports no raw forms (the ListMetrics predicate,
            # where the key IS the dimension) still yields an alarm.
            forms = [f for f in (r.observed_forms or [r.metric_model_id]) if _is_alarmable_dimension(f)]
            if not forms:
                unalarmable.append(r.metric_model_id)
                continue
            subjects.extend((f, r.end_of_life_date) for f in forms)

        specs = eol_model_invocation_alarm_specs(subjects)

        existing: dict = {}
        read_ok = True
        read_error = ""
        try:
            paginator = self._cw_client().get_paginator("describe_alarms")
            for page in paginator.paginate(AlarmTypes=["MetricAlarm"]):
                for alarm in page.get("MetricAlarms", []) or []:
                    name = alarm.get("AlarmName")
                    if name:
                        existing[name] = alarm
        except Exception as err:  # noqa: BLE001 - reported, never swallowed
            read_ok = False
            read_error = type(err).__name__

        plan = diff_against_existing(specs, existing)
        # Only EOL alarms are this planner's to orphan. `diff_against_existing` names every
        # AVA-owned alarm absent from the plan, which would sweep in the ceiling and quota
        # alarms a different planner owns and report them as orphaned here.
        plan.orphaned = [n for n in plan.orphaned if "-eol-model-" in n]

        applied: list[str] = []
        apply_errors: list[str] = []
        if apply and read_ok:
            actions = [sns_topic_arn] if sns_topic_arn else None
            cw = self._cw_client()
            for spec in plan.to_create + plan.to_update:
                try:
                    cw.put_metric_alarm(**spec.to_put_metric_alarm_kwargs(actions=actions))
                    applied.append(spec.name)
                except Exception as err:  # noqa: BLE001
                    apply_errors.append(f"{spec.name}: {type(err).__name__}")

        if not read_ok:
            note = (
                f"Alarm diff NOT performed: describe_alarms failed ({read_error}), so "
                f"nothing was written and the create/update split is unknown. "
                f"{exposure.exposure_count} model(s) are exposed."
            )
        elif exposure.exposure_count == 0:
            note = (
                "No alarms needed: no deprecated model is being invoked. "
                + (exposure.note or "")
            )
        elif apply and not sns_topic_arn:
            note = (
                f"{len(applied)} alarm(s) written with ActionsEnabled=false - they record "
                f"state but notify NOBODY. Pass sns_topic_arn to make them tell someone."
            )
        else:
            note = (
                f"{exposure.exposure_count} deprecated model(s) in use, "
                f"{len(specs)} alarm(s) planned over their observed call forms. "
                + (exposure.note or "")
            )
        if unalarmable:
            note = (
                f"{note} {len(unalarmable)} exposed model(s) have NO alarmable CloudWatch "
                f"dimension - every call form observed for them was a masked ARN - so they "
                f"are REAL EXPOSURE THAT NO ALARM COVERS: {', '.join(sorted(unalarmable))}."
            )
        if specs:
            note = (
                f"{note} LIMITATION of these specs: the subject set comes from the "
                f"invocation LOG GROUP, not from cloudwatch:ListMetrics, so a planned "
                f"alarm's series may be outside ListMetrics' ~14-day horizon and the alarm "
                f"can sit in INSUFFICIENT_DATA after creation. That is the cost of "
                f"catching older traffic and is disclosed rather than designed away."
            )

        return EolAlarmPlanResponse(
            dry_run=not apply,
            applied=applied,
            apply_errors=apply_errors,
            to_create=[s.name for s in plan.to_create],
            to_update=[s.name for s in plan.to_update],
            unchanged=list(plan.unchanged),
            orphaned=list(plan.orphaned),
            specs=[
                {
                    "name": s.name, "namespace": s.namespace, "metric_name": s.metric_name,
                    "dimensions": s.dimensions, "statistic": s.statistic,
                    "period_seconds": s.period_seconds, "threshold": s.threshold,
                    "comparison": s.comparison, "description": s.description,
                    "limitation": s.limitation, "subject": s.subject,
                }
                for s in specs
            ],
            unalarmable=sorted(unalarmable),
            exposure_count=exposure.exposure_count,
            existing_ai_alarms=sum(1 for n in existing if is_ava_govern_alarm(n)),
            live=read_ok,
            source=(
                "cloudwatch-describe-alarms + bedrock-list-foundation-models + "
                + (exposure.usage_source or "usage-source-unstated")
            ),
            note=note,
        )


def continuity_evidence(
    serving: ServingContinuity,
    failover: FailoverContinuity,
    substitutability: SubstitutabilityContinuity,
) -> tuple[list[str], list[str]]:
    """What the measurement supports, and what a reader must not read into it.

    Written as explicit paired strings because the gap between "model serving can
    cross a region" and "continuity has been tested" is exactly where an attestable
    label gets over-claimed. The negative list is unconditional: nothing measurable
    here can ever establish a tested failover, an RTO/RPO, or the continuity of the
    agent application wrapped around the model.
    """
    establishes: list[str] = []
    if serving.measured:
        establishes.append(
            f"{serving.multi_region_profiles} of {serving.profiles_total} inference profiles route to "
            f"more than one region, so model SERVING for those profiles can continue if one region is "
            f"lost. {serving.single_region_profiles} are measured at a single region."
        )
    if failover.measured:
        establishes.append(
            f"{failover.routers_with_fallback} of {failover.routers_total} prompt routers declare a "
            f"fallback model, which is an AWS-configured automatic failover target "
            f"({failover.cross_vendor_fallback_routers} cross-vendor, "
            f"{failover.same_vendor_fallback_routers} same-vendor)."
        )
    if substitutability.measured:
        establishes.append(
            f"{substitutability.legacy} of {substitutability.models_total} catalog models are LEGACY and "
            f"{substitutability.with_end_of_life_date} carry an AWS-published end-of-life date, so "
            f"the shelf life of the alternatives is measured, not assumed."
        )

    does_not = [
        "NOT a tested failover. Nothing here shows a failover was ever exercised; "
        "a multi-region profile is a configuration, not a drill result.",
        "NOT an RTO or an RPO. No Bedrock API publishes a recovery time or recovery "
        "point objective, and none is computed here.",
        "NOT continuity of the agent application. These are model-serving facts only. "
        "The agent, its tools, its memory and its gateway are outside this read.",
        "NOT an exit strategy. Contractual exit and substitutability-in-practice are "
        "not expressed by any AWS API (see exit_strategy).",
    ]
    if serving.measured and serving.unmeasurable_profiles:
        does_not.append(
            f"NOT a complete fan-out picture: {serving.unmeasurable_profiles} `global.*` profile(s) "
            "have no API-expressible region set and are excluded from both counts rather than "
            "being reported as single-region."
        )
    return establishes, does_not

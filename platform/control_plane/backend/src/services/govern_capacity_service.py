"""Govern Capacity service — reads AWS Service Quotas for capacity management.

Read-through (no DynamoDB): AWS Service Quotas and CloudWatch are the sources
of truth. Follows the Govern service convention — constructed with a region,
creates its own boto3 clients, and degrades gracefully: if Service Quotas is
unreachable or access is denied, it returns a `live=False` fallback rather
than raising, so the FinOps capacity surface still renders and can badge the
data honestly.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import List, Optional, Tuple

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from core.aws_paging import paginate_bounded
from core.config import settings
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_capacity import (
    AlertsResponse,
    CapacityAlert,
    QuotaIncreaseRequest,
    QuotaIncreaseResponse,
    QuotasResponse,
    ServiceQuota,
    UsageDataPoint,
    UsageHistoryResponse,
)

logger = logging.getLogger(__name__)

# ── THE RATE LIMIT, AND WHY THIS ENDPOINT USED TO FAIL COMPLETELY ────────────────────
#
# Documented ceiling (Service Quotas User Guide, "Service quotas for Service Quotas",
# docs.aws.amazon.com/servicequotas/latest/userguide/reference_limits.html, read
# 2026-10-23): `ListServiceQuotas` 10 requests per second, plus 10 additional in one
# burst. Per account, PER REGION. It is listed as NOT adjustable. Siblings this file
# also calls: `GetServiceQuota` 5/s, `GetAWSDefaultServiceQuota` 5/s,
# `ListRequestedServiceQuotaChangeHistoryByQuota` 5/s, `RequestServiceQuotaIncrease` 3/s.
#
# A 10/s ceiling sounds like it could not possibly be a problem for a five-element loop,
# and that is exactly why this took so long to find. THE LOOP WAS NEVER FIVE CALLS.
# `paginate_bounded` / the raw paginator sends one HTTP request per PAGE, and nothing was
# setting a page size, so Service Quotas chose one — and it chooses a very small one.
# Measured against us-east-1 on 2026-10-23, one cold call to /govern/capacity/quotas:
#
#     service      quotas   pages @ default   pages @ PageSize=100
#     bedrock        1107        135                   27
#     sagemaker      2420        126                   26
#     lambda           74         11                    3
#     monitoring       57          6                    2
#     iam              23          3                    1
#     TOTAL          3681        281                   59      (+25 CloudWatch calls)
#
# 281 requests, 45.0s wall clock, inside ONE HTTP request at a concurrency of one. That
# averages 6.2/s with bursts well past 10/s, against a 10/s ceiling shared with every
# other consumer of this account — so it throttles whenever anything else is reading.
#
# ── AND THE RETRIES EVERYONE ASSUMED WERE RUNNING WERE NEVER RUNNING ─────────────────
#
# `aws_clients.default_config()` sets timeouts and a derived connection pool size (it was
# timeouts only until 2026-12-04) and leaves the retry mode at
# botocore's default, which is LEGACY. Legacy mode decides retryability from
# `botocore/data/_retry.json`, whose throttling rules match these and only these:
#
#     Throttling / ThrottlingException / ThrottledException / RequestThrottledException
#     ... each at HTTP 400, plus any HTTP 429 and any HTTP 509.
#
# Service Quotas does not return any of those. It returns `TooManyRequestsException`,
# and — measured, not inferred — at **HTTP 400**, which matches no legacy rule. So
# `ResponseMetadata.RetryAttempts` was **0** on every throttle: 40 logical calls produced
# exactly 40 HTTP attempts. The built-in retries were not "exhausted", they never fired.
#
# botocore's STANDARD mode decides from `botocore/retries/standard.py`, whose
# `_THROTTLED_ERROR_CODES` does include `TooManyRequestsException`. Same 40-call probe,
# only the mode changed:
#
#     mode                      logical   HTTP attempts   succeeded   throttled
#     legacy (the old default)     40           40            26         14
#     standard, max_attempts=5     40           60            40          0
#
# That is the whole fix for the error itself: exponential backoff with jitter, which also
# self-paces far better than a fixed `sleep()` because it costs nothing when the account
# is quiet and backs off hard exactly when it is not. PageSize=100 then removes 4.8x of
# the demand that provokes it in the first place.
#
# `max_attempts` IS RETRIES, NOT ATTEMPTS — verified on botocore 1.43.118, which resolves
# `{"mode": "standard", "max_attempts": 5}` to `total_max_attempts: 6`. This repo has
# already been burned by reading it the other way: `max_attempts: 1` means ONE retry and
# measurably broke a working read. Never set it to 1.
#
# NOT `adaptive` mode: it adds a client-side rate limiter on top of standard, and AWS
# documents it as suitable only when a client can tolerate being slowed down a lot. The
# measurement above shows standard is already sufficient at 0 of 40, so adaptive would be
# unmeasured extra latency. It is the escalation if the shared account gets busier.
#
# NO BULK OPERATION EXISTS to collapse the five services into fewer calls — checked
# against the service model: `ListServiceQuotas` and `ListAWSDefaultServiceQuotas` both
# take exactly one required `ServiceCode`, and `ListServices` enumerates service codes
# rather than their quotas. Five walks is the floor; the page count was the defect.
SERVICE_QUOTAS_PAGE_SIZE = 100   # the operation's documented maximum (MaxResults max=100)

#: Per-service wall-clock budget for one quota walk. Bedrock, the slowest, measured 9.5s
#: at PageSize=100 on a quiet account; this leaves room for standard-mode backoff without
#: letting five services compound into a multi-minute request. Reaching it marks that one
#: service UNMEASURED and excludes it — never a partial row set.
SERVICE_QUOTAS_BUDGET_S = 20.0

#: Item ceiling per service. SageMaker is the largest at 2420, so this is ~2x headroom;
#: exceeding it is disclosed as truncation (from the paginator's resume_token) and the
#: service is excluded rather than reported short.
SERVICE_QUOTAS_MAX_ITEMS = 6000


def service_quotas_config() -> Config:
    """botocore Config for a `service-quotas` client: the default timeouts, plus retries.

    Shared with `govern_service_quotas_service`, which reads the same API in the same
    region and therefore competes for the same 10/s budget. It is one constant rather
    than two copies on purpose — a retry profile this load-bearing, duplicated, drifts.

    See the block comment above for the measurement behind every value.
    """
    return Config(
        connect_timeout=settings.AVA_AWS_CONNECT_TIMEOUT_SECONDS,
        read_timeout=settings.AVA_AWS_READ_TIMEOUT_SECONDS,
        # mode MUST be set explicitly. The default is legacy, which has no rule matching
        # TooManyRequestsException at HTTP 400 and so retries Service Quotas throttles
        # ZERO times.
        retries={"mode": "standard", "max_attempts": 5},
    )


#: AWS answered definitively that this service has no quotas in this region. That is a
#: MEASURED fact contributing zero quotas, not a failed read — see QuotasResponse. Keeping
#: it out of the unmeasured bucket is what lets a region legitimately missing a service
#: still produce a cacheable `live=True` response.
_ABSENT_CODE = "NoSuchResourceException"

# Cache TTL for quota data. Raised from 300s after measuring the cold read at 13.6-45.0s:
# a five-minute TTL on a read that expensive means the surface is cold for a large share
# of its life. 900s is justified by what the data actually is, not by convenience:
#
#   * The LIMIT half moves only when AWS approves an increase, which is an AWS Support
#     case measured in hours to days.
#   * The USAGE half is read from CloudWatch at `Period=3600` (see _get_quota_usage), so
#     a 15-minute cache entry CANNOT be staler than the one-hour metric resolution the
#     number already has. This is the part that makes 900 honest rather than merely cheap.
#
# The age is disclosed either way: `_quota_cache_note` stamps "Cached Ns ago" on every hit
# past 2s, and `get_or_load` sets the expiry on a FRESH LOAD ONLY, so a hit does not
# extend it.
_QUOTA_TTL = 900

# AI-relevant services to monitor. `code` is a Service Quotas ServiceCode, which is
# NOT always the obvious name: CloudWatch is "monitoring". It was "cloudwatch" here,
# which Service Quotas rejects with NoSuchResourceException ("This service is not
# available in the current Region" - verified against us-east-1), and the per-service
# except block swallowed it, so CloudWatch quotas were never monitored at all and the
# only trace was a warning log. Confirm any new code with
# `aws service-quotas list-services` rather than guessing.
AI_SERVICES = [
    {"code": "bedrock", "name": "Amazon Bedrock"},
    {"code": "sagemaker", "name": "Amazon SageMaker"},
    {"code": "lambda", "name": "AWS Lambda"},
    {"code": "monitoring", "name": "Amazon CloudWatch"},
    {"code": "iam", "name": "AWS IAM"},
]

# Key quotas to monitor per service (quota codes vary - these are examples)
SERVICE_QUOTA_FOCUS = {
    "bedrock": [
        "Concurrent model invocations",
        "Provisioned throughput",
        "Custom model training jobs",
        "Knowledge bases",
        "Agents",
    ],
    "sagemaker": [
        "ml.p4d.24xlarge for endpoint usage",
        "ml.g5.xlarge for endpoint usage",
        "Training jobs",
        "Endpoints",
        "Models",
    ],
    "lambda": [
        "Concurrent executions",
        "Function and layer storage",
        "Elastic network interfaces per VPC",
    ],
    "monitoring": [
        "Custom metrics",
        "Alarms",
        "Metric streams",
        "Log groups",
    ],
    "iam": [
        "Roles",
        "Users",
        "Policies",
        "Instance profiles",
    ],
}

# RequestedServiceQuotaChange.Status, grouped by what it means for the operator.
# AWS's enum is PENDING | CASE_OPENED | APPROVED | DENIED | CASE_CLOSED | NOT_APPROVED |
# INVALID_REQUEST. Only APPROVED means the limit actually moved; PENDING and CASE_OPENED
# mean AWS accepted the request, which is not the same thing and must not be reported as
# capacity granted. CASE_CLOSED is terminal but does not say which way it went, so it is
# in no set and falls through to the raw status being surfaced.
_OPEN_REQUEST_STATUSES = {"PENDING", "CASE_OPENED"}
_APPROVED_REQUEST_STATUSES = {"APPROVED"}
_REJECTED_REQUEST_STATUSES = {"DENIED", "NOT_APPROVED", "INVALID_REQUEST"}

# Callers (and the /history/{service} path) still use the friendly name for CloudWatch.
# Accepting it keeps those URLs working instead of answering "Unknown service code".
_SERVICE_CODE_ALIASES = {"cloudwatch": "monitoring"}


def _normalize_service_code(service_code: str) -> str:
    code = (service_code or "").strip().lower()
    return _SERVICE_CODE_ALIASES.get(code, code)


# GetMetricStatistics only accepts these five names in Statistics. Service Quotas
# returns its recommendation in the same vocabulary, but an unrecognized value would
# make CloudWatch raise InvalidParameterValue and lose the usage number entirely, so
# anything outside the set falls back to Maximum.
_CW_STATISTICS = {"Average", "Maximum", "Minimum", "Sum", "SampleCount"}


def _usage_statistic(usage_metric: Optional[dict]) -> str:
    """Which CloudWatch statistic represents usage for this quota.

    Service Quotas publishes MetricStatisticRecommendation per quota (Maximum for
    point-in-time quotas like Lambda concurrent executions, Sum for rate quotas).
    Reading Sum with Maximum, or the reverse, returns a plausible wrong number
    without any error, so the recommendation is honored when AWS supplies one.
    """
    if not usage_metric:
        return "Maximum"
    recommended = (usage_metric.get("MetricStatisticRecommendation") or "").strip()
    return recommended if recommended in _CW_STATISTICS else "Maximum"


# Seconds per Service Quotas `QuotaPeriod.PeriodUnit`. The seven keys are the complete
# enum, read from botocore's own service model
# (`botocore/data/service-quotas/2019-06-24/service-2.json.gz`, shape `PeriodUnit`) rather
# than from memory, because a unit this code does not recognise must fall into the
# not-assessed arm and not silently become a comparable number.
_PERIOD_UNIT_SECONDS = {
    "MICROSECOND": 1e-6,
    "MILLISECOND": 1e-3,
    "SECOND": 1.0,
    "MINUTE": 60.0,
    "HOUR": 3600.0,
    "DAY": 86400.0,
    "WEEK": 604800.0,
}

# CloudWatch's finest usable resolution for the AWS/Usage metrics Service Quotas points
# at. MEASURED, not assumed, against us-east-1 on 2026-10-26: requesting
# `Period=1` for AWS/Usage CallCount over a 10-minute window returns datapoints stamped on
# exact MINUTE boundaries (:52:00, :55:00, :59:00) with values identical to the same window
# at `Period=60`. Three calls arriving in one bucket cannot be told apart from one call in
# each of three seconds, so the per-second peak these rate quotas are enforced on is simply
# not observable. (Over a one-hour window `Period=1` does not even return: 3599 datapoints
# exceeds GetMetricStatistics' 1440-datapoint cap.)
_CW_MIN_PERIOD_S = 60

# Default window for a point-in-time gauge. Unchanged: `Maximum` of a gauge over an hour is
# the peak extant count in that hour, which IS directly comparable to a resource limit.
_GAUGE_PERIOD_S = 3600


@dataclass(frozen=True)
class _UsageBasis:
    """Whether a quota's CloudWatch usage can be divided by its limit, and on what basis.

    Built from the two things AWS supplies on the SAME `ListServiceQuotas` page, so
    honouring them costs no additional API call:

      * `UsageMetric.MetricStatisticRecommendation` - the metric's SHAPE. `Sum` means it
        accumulates over the requested window; `Maximum` means it is a point-in-time
        gauge.
      * `Period` on the quota - the DENOMINATOR the limit is expressed in, e.g.
        `{PeriodValue: 1, PeriodUnit: SECOND}` for "9 DescribeAlarms requests per second".

    The rule the old code was missing: a `Sum` metric is comparable to its limit only when
    the CloudWatch period equals the quota's period. Ask for 3600s and divide by a
    per-second limit and you get an hour of traffic expressed as a share of one second -
    1180%, rendered red on a dashboard.
    """

    #: CloudWatch Statistic to request.
    statistic: str
    #: CloudWatch Period to request, in seconds. One call per quota either way.
    period_s: int
    #: May `usage` be divided by the limit?
    comparable: bool
    #: What the number IS, when it is comparable. Published as `usage_basis`.
    basis: Optional[str] = None
    #: Why it is not, when it is not. A `{bound}` placeholder, if present, is filled in by
    #: the caller once the measurement is in hand - the sound inference available for a
    #: rate quota depends on the value read.
    reason: Optional[str] = None


def _quota_period_seconds(quota_period: Optional[dict]) -> Optional[float]:
    """A quota's `Period` in seconds, or None if absent or not interpretable.

    None is returned rather than a guess. A rate quota with no declared period is NOT
    assumed to be per-second just because its name says "per second" - the name is prose
    and this comparison has to stand on a field.
    """
    if not quota_period:
        return None
    unit = _PERIOD_UNIT_SECONDS.get(str(quota_period.get("PeriodUnit") or "").strip().upper())
    value = quota_period.get("PeriodValue")
    if unit is None or not isinstance(value, (int, float)) or value <= 0:
        return None
    return float(value) * unit


def _usage_basis(usage_metric: Optional[dict], quota_period: Optional[dict]) -> _UsageBasis:
    """Classify one quota's usage metric into "comparable" or "not assessed", with a reason.

    Three arms, decided per quota on its OWN statistic and period rather than globally:

    1. `Sum` with a period CloudWatch can resolve (>= 60s) -> comparable, read at exactly
       that period. A "600 requests per minute" quota is read as the peak 60s Sum and
       divided by 600, which is a true utilisation.
    2. `Sum` with a sub-resolution or undeclared period -> NOT comparable. Still read, at
       the finest resolution available, so the row carries a true number and a stated
       window instead of a blank; just never divided.
    3. `Maximum` on a gauge -> comparable at the existing hourly window, unchanged.

    Anything else AWS might recommend (`Average`, `Minimum`, `SampleCount`) is treated as
    not comparable rather than guessed at. None are present in us-east-1 today, and the
    conservative arm is the one that cannot invent a percentage.
    """
    statistic = _usage_statistic(usage_metric)
    limit_period_s = _quota_period_seconds(quota_period)

    if statistic == "Sum":
        if limit_period_s is not None and limit_period_s >= _CW_MIN_PERIOD_S:
            period_s = int(limit_period_s)
            return _UsageBasis(
                statistic="Sum",
                period_s=period_s,
                comparable=True,
                basis=(
                    f"Peak Sum over a {period_s}s CloudWatch period, matching this "
                    f"quota's own declared period of {period_s}s, so the count and the "
                    "limit share a denominator."
                ),
            )
        declared = (
            f"a period of {limit_period_s:g}s"
            if limit_period_s is not None
            else "no Period field at all"
        )
        return _UsageBasis(
            statistic="Sum",
            period_s=_CW_MIN_PERIOD_S,
            comparable=False,
            reason=(
                f"AWS recommends the Sum statistic for this quota, which accumulates over "
                f"whatever CloudWatch period is requested, and the quota declares "
                f"{declared}. CloudWatch publishes this metric at "
                f"{_CW_MIN_PERIOD_S}s resolution, so the rate the limit is enforced on "
                f"cannot be derived from it. {{bound}} Dividing the "
                f"{_CW_MIN_PERIOD_S}s figure by the limit would not be a utilisation."
            ),
        )

    if statistic == "Maximum":
        return _UsageBasis(
            statistic="Maximum",
            period_s=_GAUGE_PERIOD_S,
            comparable=True,
            basis=(
                f"Maximum of a point-in-time gauge over a {_GAUGE_PERIOD_S}s window - the "
                "peak count extant in that window, which is the same quantity the limit "
                "caps. Window-independent, so no normalisation is needed."
            ),
        )

    return _UsageBasis(
        statistic=statistic,
        period_s=_GAUGE_PERIOD_S,
        comparable=False,
        reason=(
            f"AWS recommends the {statistic} statistic for this quota. That is neither a "
            "point-in-time gauge nor a count over the quota's own period, so what share "
            "of the limit it represents is not defined here rather than guessed at."
        ),
    )


def _quota_cache_note(result, cached_at: float):
    """Stamp an honest 'cached as of' age onto a live quota response."""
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


def _strip_cache_stamp(note: Optional[str]) -> Optional[str]:
    """Drop the "Cached Ns ago" segment _quota_cache_note appends.

    Alerts and history are derived from the cached quota response, so re-using its
    note verbatim would nest one surface's cache age inside another's and then stamp
    the result again. The caveats in the note (partial read failures, empty result)
    are still worth carrying; the age is not.
    """
    if not note:
        return None
    kept = [p.strip() for p in note.split(" · ") if not p.strip().startswith("Cached ")]
    return " · ".join(kept) or None


def _trend(values: List[float]) -> str:
    """Direction of a usage series: compare the mean of each half, 10% deadband.

    Two points are the minimum: a single datapoint has no direction, and calling it
    "stable" is the honest answer rather than implying a flat line was observed.
    """
    if len(values) < 2:
        return "stable"
    mid = len(values) // 2
    first = sum(values[:mid]) / mid
    second = sum(values[mid:]) / (len(values) - mid)
    if second > first * 1.1:
        return "increasing"
    if second < first * 0.9:
        return "decreasing"
    return "stable"


def _fmt_usage(usage: Optional[float]) -> str:
    """A usage figure for prose, or the words for its absence.

    `f"{None:g}"` is a TypeError, and `f"{usage or 0:g}"` would print a confident 0 for a
    quota nobody measured - which is the defect this whole change is about, reappearing in
    a sentence.
    """
    return "not measured" if usage is None else f"{usage:g}"


def _primary_choice_note(selected_by_usage: bool) -> str:
    """Disclose when the trended quota was NOT chosen on usage.

    The chart header says "highest-usage quota". When no quota in the service has a usage
    measurement to rank by, one is still chosen so the limit can be shown - and that has
    to be stated, or the header makes a claim the selection did not support.
    """
    if selected_by_usage:
        return ""
    return (
        " No quota in this service has a usage measurement comparable to its limit, so "
        "this quota was chosen by quota code, not because it is the highest-usage one."
    )


def _get_status(usage_pct: float) -> str:
    """Determine status based on usage percentage.

    Callers must never pass None. An undefined percentage maps to `not_assessed`, which is
    decided at the call site precisely so this function cannot be the place a missing
    measurement acquires a verdict - `None >= 90` is a TypeError but `(None or 0) >= 90`
    is a silent, reassuring False.
    """
    if usage_pct >= 90:
        return "critical"
    elif usage_pct >= 80:
        return "warning"
    elif usage_pct >= 70:
        return "attention"
    return "ok"


class GovernCapacityService:
    def __init__(self):
        """Reads the GOVERNED region's quotas (tier 2), resolved here, not by the caller.

        There is deliberately no `region` parameter. This service is only ever a
        governed-fleet reader, and the previous shape - accept a region, then override it
        with GOVERN_AWS_REGION - was two traps stacked: it let a caller pass the wrong
        tier, then ignored the argument without an error, so a future caller legitimately
        wanting another region would also have been silently overridden.

        The wrong tier is not a cosmetic mistake here. The only route that builds this
        service used to hand it settings.AWS_REGION - the CONTROL-PLANE region, us-east-2
        in the demo account - while the fleet whose capacity this surface governs runs in
        GOVERN_AWS_REGION (us-east-1). Service Quotas is per-region and does not error on
        the wrong region; it answers with that region's own inventory. Verified: us-east-1
        lists "(Managed Knowledge Bases) Knowledge bases per account" (L-5C7643AC) and
        us-east-2 does not, and the QuotaArn is region-scoped, so an increase submitted
        against the control-plane region raises a limit in a region nothing runs in while
        the UI reports success. See core/region_config.py, tier 2.

        This surface is declared SINGLE_REGION (see api/routes/govern_capacity.py), so it
        reads the primary governed region rather than fanning out over
        get_governed_regions(). If it ever needs fan-out, the extension point is
        core.multiregion.run_over_regions over that set - not a caller-supplied region.
        """
        governed = (settings.GOVERN_AWS_REGION or "").strip()
        self.region = governed or "us-east-1"
        self._sq_client = None
        self._cw_client = None

    def _sq(self):
        """Lazy Service Quotas client, built with the retry profile this API needs.

        `config=` is NOT optional here. Without it `aws_clients.client` applies
        `default_config()`, which sets timeouts and a derived connection pool size and
        leaves the retry mode at botocore's legacy default — and legacy mode does not retry
        `TooManyRequestsException` at all. (A caller's own config is used VERBATIM, so this
        one does not inherit that pool size either; derive it the same way if it ever
        matters here.)
        See the block comment at the top of this module for the measurement.
        """
        if self._sq_client is None:
            self._sq_client = aws_clients.client(
                "service-quotas", self.region, config=service_quotas_config()
            )
        return self._sq_client

    def _cw(self):
        """Lazy CloudWatch client."""
        if self._cw_client is None:
            self._cw_client = aws_clients.client("cloudwatch", self.region)
        return self._cw_client

    def get_quotas(self) -> QuotasResponse:
        """Get all AI-relevant service quotas with usage (cached 5 min)."""
        key = f"capacity:quotas:{self.region}"
        result, cached_at = get_or_load(
            key, _QUOTA_TTL, self._fetch_quotas,
            should_cache=lambda r: r.live,
        )
        return _quota_cache_note(result, cached_at)

    def _read_service_quotas(self, service_code: str):
        """One bounded walk of `ListServiceQuotas` for one service code.

        Returns the `PageResult` from `core.aws_paging`, which is what carries the three
        facts this surface needs and a hand-rolled paginator loop cannot supply:

          * `failed` + `error_code` — the AWS error CODE, so the note can say
            `TooManyRequestsException on servicequotas:ListServiceQuotas` instead of
            committing to none of three possible causes.
          * `truncated` from the paginator's own `resume_token`, never from comparing a
            length against the cap. A manual `break` leaves `resume_token` None, so a
            hand-bounded walk cannot tell "read everything" from "stopped early".
          * `timed_out` separately from `truncated` — a walk that ran out of budget cannot
            even say how much it missed.

        `page_size` is the load-bearing argument. Omitting it lets Service Quotas pick,
        and it picks ~8-19 items per page, which turned this five-service read into 281
        HTTP requests against a 10/s ceiling.
        """
        return paginate_bounded(
            self._sq(),
            "list_service_quotas",
            "Quotas",
            page_size=SERVICE_QUOTAS_PAGE_SIZE,
            max_items=SERVICE_QUOTAS_MAX_ITEMS,
            budget_s=SERVICE_QUOTAS_BUDGET_S,
            ServiceCode=service_code,
        )

    def _fetch_quotas(self) -> QuotasResponse:
        """Fetch quotas from AWS Service Quotas, one independent read per service.

        THE PARTITION IS THE POINT. Each of the five services is read on its own, and a
        service is either MEASURED (walked to completion, or reported absent from this
        region by AWS) or UNMEASURED (threw, timed out, or truncated). An unmeasured
        service is EXCLUDED: its rows are dropped, it is not zeroed, and it is not
        counted in `total_monitored`.

        Dropping the rows is deliberate and it is the correction that matters most here.
        The previous shape appended quotas page by page and only noticed the failure
        afterwards, so a walk that died partway through Bedrock kept the 14 quotas it had
        already collected out of Bedrock's 1107 — and then listed Bedrock as unreadable
        in the same note. Bedrock was in both buckets at once, `total_monitored` said 14,
        `at_risk_count` said 0, and `live` said true. A 0.4% sample of the estate rendered
        as a complete and healthy capacity posture. A fragment of a service is not a
        measurement of that service.
        """
        quotas: List[ServiceQuota] = []
        measured_services: List[str] = []
        unmeasured_services: List[str] = []
        # Services AWS reports as having no quotas in this region. MEASURED (AWS answered)
        # but contributing nothing, so they are named separately from a real failure.
        absent_services: List[str] = []
        # Quotas whose usage could not be compared to their limit. The COUNT drives the
        # response fields; the CAUSES drive the note, because four different situations
        # reach this state and an operator does something different about each.
        usage_unmeasured = 0
        not_assessed_causes: List[str] = []

        for svc in AI_SERVICES:
            code = svc["code"]
            read = self._read_service_quotas(code)

            if read.failed and read.error_code == _ABSENT_CODE:
                # AWS answered definitively: this service has no quotas here. Service
                # Quotas is per-region and this is the normal answer for a service that is
                # not offered in the region, so it is a measurement of zero, not a failure.
                logger.info(
                    "Service Quotas reports no %s quotas in %s (%s); counted as measured "
                    "with zero quotas.", code, self.region, _ABSENT_CODE,
                )
                measured_services.append(code)
                absent_services.append(code)
                continue

            if not read.complete:
                # failed, timed_out or truncated. Every one of these means the row set in
                # hand is a FRAGMENT, so it is discarded rather than mixed in. The reason
                # names the AWS error code where AWS gave one.
                reason = read.failure_reason or (
                    f"stopped at its {SERVICE_QUOTAS_BUDGET_S:.0f}s budget"
                    if read.timed_out
                    else f"exceeded the {SERVICE_QUOTAS_MAX_ITEMS}-quota bound"
                )
                logger.warning(
                    "Quotas for %s in %s are UNMEASURED (%s); %d partial row(s) "
                    "discarded rather than reported as a short list.",
                    code, self.region, reason, len(read.items),
                )
                unmeasured_services.append(f"{code} ({reason})")
                continue

            measured_services.append(code)
            for q in read.items:
                quota_name = q.get("QuotaName", "")
                # Filter to focus quotas if we have a list
                focus_list = SERVICE_QUOTA_FOCUS.get(code, [])
                if focus_list and not any(f.lower() in quota_name.lower() for f in focus_list):
                    continue

                value = q.get("Value", 0)
                usage_metric = q.get("UsageMetric")
                # AWS supplies the metric's SHAPE and the limit's DENOMINATOR on this same
                # page, so classifying the row costs nothing extra. See _usage_basis.
                basis = _usage_basis(usage_metric, q.get("Period"))
                # None means AWS publishes no usage metric for this quota (or
                # CloudWatch had nothing), which is not the same as zero usage.
                measured = self._get_quota_usage(
                    code, q.get("QuotaCode", ""), usage_metric, basis
                )

                # FOUR distinct ways a usage percentage can be undefined, each of which
                # used to arrive as a confident 0.0 and a status of "ok". They are kept
                # separate because an operator does something different about each one,
                # and because a dashboard that cannot tell them apart invites exactly the
                # wrong conclusion in every case.
                usage: Optional[float] = measured
                usage_window: Optional[int] = None
                usage_pct: Optional[float] = None
                usage_basis_text: Optional[str] = None
                reason: Optional[str] = None

                cause = ""
                if not usage_metric:
                    cause = "no CloudWatch usage metric published by AWS"
                    reason = (
                        "AWS publishes no CloudWatch usage metric for this quota, so its "
                        "utilisation is unknown - not zero."
                    )
                elif measured is None:
                    cause = "a usage metric that returned no CloudWatch datapoint"
                    reason = (
                        f"AWS names {usage_metric.get('MetricNamespace')}/"
                        f"{usage_metric.get('MetricName')} as this quota's usage metric, "
                        f"but CloudWatch returned no {basis.statistic} datapoint over the "
                        f"last {max(basis.period_s, _GAUGE_PERIOD_S)}s, so utilisation is "
                        "unknown - not zero."
                    )
                elif not basis.comparable:
                    cause = (
                        "a rate limit whose period is finer than CloudWatch's "
                        f"{_CW_MIN_PERIOD_S}s resolution"
                    )
                    usage_window = basis.period_s
                    # The sound inference available here depends on the number just read,
                    # so the reason is completed now rather than in the classifier. Note
                    # what this deliberately does NOT do: where the bound proves no breach
                    # it still does not mint an "ok" status, because a proof of
                    # non-breach is not a utilisation and the column it would colour is a
                    # percentage.
                    if value > 0 and measured <= value:
                        bound = (
                            f"The peak was {measured:g} call(s) in a {basis.period_s}s "
                            f"window, which is at or below the limit of {value:g}, so no "
                            "single period inside it can have breached - but that is a "
                            "proof of non-breach, not a utilisation."
                        )
                    elif value > 0:
                        bound = (
                            f"The peak was {measured:g} call(s) in a {basis.period_s}s "
                            f"window against a limit of {value:g}; whether any single "
                            "enforced period exceeded it cannot be determined at this "
                            "resolution."
                        )
                    else:
                        bound = (
                            f"The peak was {measured:g} call(s) in a {basis.period_s}s "
                            "window."
                        )
                    reason = (basis.reason or "").replace("{bound}", bound)
                elif value <= 0:
                    cause = "a published limit of 0, so a share of it is undefined"
                    usage_window = basis.period_s
                    reason = (
                        f"AWS publishes a limit of {value:g} for this quota, so a share of "
                        "it is undefined. The usage figure beside it is measured."
                    )
                else:
                    usage_window = basis.period_s
                    usage_pct = round(measured / value * 100, 1)
                    usage_basis_text = basis.basis

                if usage_pct is None:
                    usage_unmeasured += 1
                    not_assessed_causes.append(cause)

                quotas.append(ServiceQuota(
                    service_code=code,
                    service_name=svc["name"],
                    quota_code=q.get("QuotaCode", ""),
                    quota_name=quota_name,
                    value=value,
                    unit=q.get("Unit", "None"),
                    usage=usage,
                    usage_pct=usage_pct,
                    usage_window_seconds=usage_window,
                    usage_basis=usage_basis_text,
                    not_assessed_reason=reason,
                    adjustable=q.get("Adjustable", False),
                    global_quota=q.get("GlobalQuota", False),
                    # `not_assessed` for every undefined arm. NOT "ok" (which asserts
                    # headroom nobody measured) and NOT "critical" (which is the false red
                    # this whole change exists to remove).
                    status=_get_status(usage_pct) if usage_pct is not None else "not_assessed",
                ))

        attempted = len(AI_SERVICES)
        n_measured = len(measured_services)
        n_unmeasured = len(unmeasured_services)
        # The partition is an invariant, not an aspiration: every service takes exactly one
        # branch above. Asserting it here means a future branch that forgets to classify
        # one cannot silently shrink the denominator and make the surface read 100%.
        assert n_measured + n_unmeasured == attempted, (
            f"capacity quota buckets do not partition: {n_measured} measured + "
            f"{n_unmeasured} unmeasured != {attempted} attempted"
        )

        if n_measured == 0:
            # Nothing was measured at all. Not a short list - an absence of data.
            logger.warning(
                "Service Quotas measured 0 of %d services in %s: %s",
                attempted, self.region, "; ".join(unmeasured_services),
            )
            return self._unavailable_quotas_response(unmeasured_services, attempted)

        # Sort assessed rows first, worst-first within them; unassessed rows after, by
        # name. A single `key=usage_pct, reverse=True` cannot express this: with the old
        # fabricated 0.0 an unassessed quota sorted as the HEALTHIEST row on the page, and
        # a unit-mismatched 1180% sorted as the worst. Neither position was earned.
        quotas.sort(
            key=lambda q: (
                q.usage_pct is None,
                -q.usage_pct if q.usage_pct is not None else 0.0,
                q.quota_name,
            )
        )

        # Counted over ASSESSED rows only. An unassessed quota is in neither bucket - it is
        # not at risk, and it is not part of the healthy remainder either.
        assessed = [q for q in quotas if q.usage_pct is not None]
        not_assessed = len(quotas) - len(assessed)
        at_risk = sum(1 for q in assessed if q.usage_pct >= 80)
        critical = sum(1 for q in assessed if q.usage_pct >= 90)

        # The row-level partition, asserted for the same reason the service-level one is:
        # a future arm that forgets to classify a row must not be able to shrink the
        # denominator silently. `usage_unmeasured` is incremented once per undefined row in
        # the loop above, so it must agree with the partition computed here.
        assert usage_unmeasured == not_assessed, (
            f"not-assessed row count disagrees: loop counted {usage_unmeasured}, "
            f"partition counted {not_assessed}"
        )

        notes: List[str] = []
        if n_unmeasured:
            # FIRST, because it is the fact that reframes every number after it. Naming
            # the count AND the codes: a reader needs to know the denominator is short,
            # and an operator needs to know whether to grant a permission or wait out a
            # throttle.
            notes.append(
                f"{n_measured} of {attempted} monitored services measured. Quotas for "
                f"{', '.join(unmeasured_services)} could not be read in {self.region}, so "
                f"those services are EXCLUDED - not counted as zero. The "
                f"{len(quotas)} quota(s) below are a floor on the estate, not a total."
            )
        if absent_services:
            notes.append(
                f"AWS reports no quotas for {', '.join(sorted(absent_services))} in "
                f"{self.region} ({_ABSENT_CODE}); that is a measured zero, not a failed "
                "read."
            )
        if not quotas:
            notes.append(
                f"Service Quotas answered for {self.region} but no quota matched the "
                "monitored set (see SERVICE_QUOTA_FOCUS)."
            )
        if usage_unmeasured:
            # The old sentence here said all of these "show 0% because AWS publishes no
            # CloudWatch usage metric for them". That was one cause stated for four, and
            # wrong for most of them: measured in us-east-1, 67 of 88 had no usage metric,
            # 19 had one that returned no datapoint, and 5 are rate quotas CloudWatch
            # cannot resolve. They no longer show 0% at all, so the sentence has to say
            # what they DO show and why the counts beside them are short.
            by_cause: dict = {}
            for c in not_assessed_causes:
                by_cause[c] = by_cause.get(c, 0) + 1
            breakdown = "; ".join(
                f"{n} with {cause}"
                for cause, n in sorted(by_cause.items(), key=lambda kv: (-kv[1], kv[0]))
            )
            notes.append(
                f"{usage_unmeasured} of {len(quotas)} quotas are NOT ASSESSED - their "
                f"usage could not be compared to their limit ({breakdown}). They carry no "
                "percentage rather than 0%, and they are excluded from the at-risk and "
                "critical counts, which are therefore counted over "
                f"{len(assessed)} quota(s). Each row names its own cause."
            )

        return QuotasResponse(
            quotas=quotas,
            total_monitored=len(quotas),
            at_risk_count=at_risk,
            critical_count=critical,
            quotas_usage_assessed=len(assessed),
            quotas_usage_not_assessed=not_assessed,
            services_attempted=attempted,
            services_measured=n_measured,
            services_unmeasured=n_unmeasured,
            unmeasured_services=unmeasured_services,
            # A FLOOR, not "something answered". True only on a complete read, so a
            # partial one is badged as degraded and - via should_cache - is not pinned in
            # the shared cache for a full TTL.
            live=n_unmeasured == 0,
            source="service-quotas",
            note=" ".join(notes) or None,
        )

    def _get_quota_usage(
        self,
        service_code: str,
        quota_code: str,
        usage_metric: Optional[dict],
        basis: Optional[_UsageBasis] = None,
    ) -> Optional[float]:
        """Current usage for a quota from CloudWatch, or None if it cannot be measured.

        None and 0.0 are different answers and used to be conflated: every quota AWS
        publishes no UsageMetric for (most of Bedrock's) reported usage 0.0, which the
        UI drew as 0% of limit under a live badge - indistinguishable from a genuinely
        idle quota. The caller counts the Nones and says so in the response note.

        `basis` supplies the statistic AND the period, both decided from what AWS says
        about this specific quota (see `_usage_basis`). The period is the part that was
        wrong: it was hardcoded to 3600s for every quota, including rate quotas whose
        limit is per-second, which is how an hour of traffic came to be reported as 1180%
        of a one-second ceiling. It is still exactly ONE `get_metric_statistics` call per
        quota - the period changes, the call count does not.
        """
        if not usage_metric:
            return None

        resolved = basis if basis is not None else _usage_basis(usage_metric, None)

        try:
            namespace = usage_metric.get("MetricNamespace")
            metric_name = usage_metric.get("MetricName")
            dimensions = usage_metric.get("MetricDimensions", {})

            if not namespace or not metric_name:
                return None

            cw_dimensions = [{"Name": k, "Value": v} for k, v in dimensions.items()]

            statistic = resolved.statistic
            period_s = resolved.period_s
            # The window must hold at least one whole bucket, or CloudWatch has nothing to
            # aggregate; beyond that, a longer window only adds buckets to take the peak
            # over. max() keeps a DAY-period quota readable without a second call.
            end_time = datetime.now(timezone.utc)
            start_time = end_time - timedelta(seconds=max(period_s, _GAUGE_PERIOD_S))

            response = self._cw().get_metric_statistics(
                Namespace=namespace,
                MetricName=metric_name,
                Dimensions=cw_dimensions,
                StartTime=start_time,
                EndTime=end_time,
                Period=period_s,
                Statistics=[statistic],
            )

            datapoints = response.get("Datapoints", [])
            if datapoints:
                # The PEAK bucket, not the total across buckets. For a gauge that is the
                # high-water mark; for a Sum at the quota's own period it is the busiest
                # period, which is the one the limit would have bitten in.
                #
                # `or 0.0` is load-bearing and is NOT the defective kind: it covers a
                # datapoint dict that lacks the requested statistic key, which cannot
                # happen for a statistic CloudWatch was asked for. A datapoint that exists
                # and reads 0 IS a measurement of zero usage and is returned as 0.0.
                return float(max(dp.get(statistic) or 0.0 for dp in datapoints))

        except (BotoCoreError, ClientError) as e:
            logger.debug("Could not get usage for %s/%s: %s", service_code, quota_code, e)

        return None

    def get_alerts(self) -> AlertsResponse:
        """Get quotas approaching their limits (>70% used)."""
        key = f"capacity:alerts:{self.region}"
        result, cached_at = get_or_load(
            key, _QUOTA_TTL, self._fetch_alerts,
            should_cache=lambda r: r.live,
        )
        return _quota_cache_note(result, cached_at)

    def _fetch_alerts(self) -> AlertsResponse:
        """Fetch quotas that are approaching limits."""
        # get_quotas(), not _fetch_quotas(): alerts are a pure projection of the quota
        # list, so they must read through the same cache entry (_QUOTA_TTL). Calling the
        # fetcher directly re-ran the whole Service Quotas + CloudWatch fan-out on every
        # alerts request and could disagree with /quotas rendered on the same screen.
        quotas_resp = self.get_quotas()
        if not quotas_resp.live:
            # `live=False` on the quota read now means EITHER nothing was measured OR some
            # services were. Those need different sentences: "Service Quotas unavailable"
            # was the only wording here, and on a partial read it is false - four of five
            # services may have answered perfectly. What is true in both cases is that
            # at-risk cannot be DETERMINED, because a service nobody could read is exactly
            # where an unnoticed breach would be hiding.
            if quotas_resp.services_measured:
                note = (
                    f"Only {quotas_resp.services_measured} of "
                    f"{quotas_resp.services_attempted} monitored services could be read in "
                    f"{self.region} ({', '.join(quotas_resp.unmeasured_services)}), so "
                    "at-risk quotas cannot be determined. An empty alert list here would "
                    "assert an all-clear over services that were never measured."
                )
            else:
                note = (
                    f"Service Quotas could not be read for any of the "
                    f"{quotas_resp.services_attempted} monitored services in {self.region} "
                    f"({', '.join(quotas_resp.unmeasured_services)}), so at-risk quotas "
                    "cannot be determined. This is not an all-clear."
                )
            return AlertsResponse(
                alerts=[],
                warning_count=0,
                critical_count=0,
                # The split is carried as FIELDS, not just inside `note`. This is the
                # path where it matters most: `alerts: []` with a non-zero
                # services_unmeasured is an incomplete read, and a consumer has to be
                # able to compute that rather than parse a sentence for it.
                services_attempted=quotas_resp.services_attempted,
                services_measured=quotas_resp.services_measured,
                services_unmeasured=quotas_resp.services_unmeasured,
                unmeasured_services=list(quotas_resp.unmeasured_services),
                live=False,
                source="unavailable-fallback",
                note=note,
            )

        alerts = []
        for q in quotas_resp.quotas:
            # `usage_pct is None` must be skipped EXPLICITLY and before the threshold.
            # `None < 70` is a TypeError in Python 3, so this is the line that would have
            # turned the not-assessed arm into a 500 - but the reason it is written as an
            # explicit skip rather than a `(q.usage_pct or 0) < 70` guard is that the
            # falsy-coalescing form would silently file every unassessed quota under
            # "below 70%", which is the all-clear this surface exists to refuse.
            if q.usage_pct is None:
                continue
            if q.usage_pct < 70:
                continue

            severity = "critical" if q.usage_pct >= 90 else "warning"
            recommendation = self._get_recommendation(q, severity)

            alerts.append(CapacityAlert(
                service_code=q.service_code,
                service_name=q.service_name,
                quota_code=q.quota_code,
                quota_name=q.quota_name,
                value=q.value,
                usage=q.usage,
                usage_pct=q.usage_pct,
                severity=severity,
                recommendation=recommendation,
            ))

        warning_count = sum(1 for a in alerts if a.severity == "warning")
        critical_count = sum(1 for a in alerts if a.severity == "critical")

        notes: List[str] = []
        if not alerts:
            # The denominator here USED TO BE total_monitored, which asserted an all-clear
            # over every monitored quota including the ones whose usage was never compared
            # to anything. Measured in us-east-1 that was 92 claimed against 4 actually
            # evaluated. The assessed count is the only honest denominator for "below
            # 70%", and the remainder is named rather than absorbed.
            notes.append(
                f"All {quotas_resp.quotas_usage_assessed} ASSESSED quotas in "
                f"{self.region} are below 70% of their limit."
            )
            if quotas_resp.quotas_usage_not_assessed:
                notes.append(
                    f"The other {quotas_resp.quotas_usage_not_assessed} of "
                    f"{quotas_resp.total_monitored} monitored quotas could not be compared "
                    "to their limit at all, so no alert could be computed for them. That "
                    "is not an all-clear over them - see /capacity/quotas, where each row "
                    "names its own cause."
                )
        # Carry the quota response's own caveat (partial read failure, empty match) so
        # "no alerts" is not read as "nothing is at risk" when a service could not be read.
        inherited = _strip_cache_stamp(quotas_resp.note)
        if inherited:
            notes.append(inherited)

        return AlertsResponse(
            alerts=alerts,
            warning_count=warning_count,
            critical_count=critical_count,
            # Propagated from the quota response rather than hardcoded to
            # (attempted, attempted, 0). `live=True` upstream does currently imply
            # services_unmeasured == 0, so the honest values here happen to be complete -
            # but writing the implication out as a literal would make this surface lie the
            # moment that definition of `live` is loosened, and it would be lying in the
            # reassuring direction. Carrying the numbers means it cannot.
            services_attempted=quotas_resp.services_attempted,
            services_measured=quotas_resp.services_measured,
            services_unmeasured=quotas_resp.services_unmeasured,
            unmeasured_services=list(quotas_resp.unmeasured_services),
            live=True,
            source="service-quotas",
            note=" ".join(notes) or None,
        )

    def _get_recommendation(self, quota: ServiceQuota, severity: str) -> str:
        """Generate a recommendation for a quota at risk."""
        if not quota.adjustable:
            return f"This quota is not adjustable. Consider optimizing usage or contact AWS Support."

        if severity == "critical":
            return f"Request an immediate quota increase via Service Quotas console or submit a support ticket."

        return f"Consider requesting a quota increase before usage reaches critical levels."

    def get_history(self, service_code: str, days: int = 7) -> UsageHistoryResponse:
        """Get usage trend for a service from CloudWatch."""
        # Normalize before the cache key so /history/cloudwatch and /history/monitoring
        # share one entry instead of fetching the same series twice.
        code = _normalize_service_code(service_code)
        key = f"capacity:history:{self.region}:{code}:{days}"
        result, cached_at = get_or_load(
            key, _QUOTA_TTL, lambda: self._fetch_history(code, days),
            should_cache=lambda r: r.live,
        )
        return _quota_cache_note(result, cached_at)

    def _empty_history(
        self,
        service_code: str,
        service_name: str,
        source: str,
        note: str,
        current_usage: Optional[float] = None,
        current_limit: float = 0.0,
    ) -> UsageHistoryResponse:
        """A history response with no series, always live=False.

        Every caller of this helper failed to obtain datapoints. An empty chart under a
        Live badge reads as "usage was zero all week" rather than "there is no series",
        which is the specific confusion the honesty gating exists to prevent. Where the
        limit and current usage ARE measured they are still returned, and the note says so.
        """
        return UsageHistoryResponse(
            service_code=service_code,
            service_name=service_name,
            data_points=[],
            period_start="",
            period_end="",
            current_usage=current_usage,
            current_limit=current_limit,
            trend="stable",
            live=False,
            source=source,
            note=note,
        )

    def _fetch_history(self, service_code: str, days: int = 7) -> UsageHistoryResponse:
        """Fetch usage history from CloudWatch for a service.

        The series is real CloudWatch data: Service Quotas publishes a UsageMetric for
        the quotas it can measure (namespace, metric name, dimensions, and the statistic
        that represents usage), and this queries it at daily resolution.

        It previously returned primary_quota.usage multiplied by a per-index fudge factor
        ("variation = 1 + i * 0.01") under live=True / source="cloudwatch", so an idle
        fleet still drew a rising line and `trend` reported "increasing" from that
        arithmetic alone. Quotas AWS publishes no usage metric for - which is most of
        Bedrock's - now degrade honestly rather than inventing a shape.
        """
        code = _normalize_service_code(service_code)
        svc_info = next((s for s in AI_SERVICES if s["code"] == code), None)
        if not svc_info:
            return self._empty_history(
                service_code, service_code, "invalid-service",
                f"Unknown service code '{service_code}'. Monitored codes: "
                + ", ".join(s["code"] for s in AI_SERVICES) + ".",
            )

        # get_quotas(), not _fetch_quotas(): read through the shared cache entry so the
        # chart cannot contradict the quota table rendered beside it, and so one chart
        # per service does not re-run the whole quota fan-out.
        quotas_resp = self.get_quotas()
        # NOT gated on `quotas_resp.live`. `live` is a floor over all five services, so a
        # throttle on SageMaker used to blank the Bedrock chart as well - one service's
        # failure borrowed as a verdict on a different payload. What this chart actually
        # needs is whether THIS service was measured, which the per-service rows answer
        # directly: a measured service has rows, an unmeasured one has none (its partial
        # rows are discarded upstream).
        service_quotas = [q for q in quotas_resp.quotas if q.service_code == code]
        if not service_quotas and not quotas_resp.live:
            # No rows for this service AND the read was degraded: this specific service is
            # one of the unmeasured ones, so say that rather than "no quotas exist".
            unmeasured = next(
                (u for u in quotas_resp.unmeasured_services if u.startswith(f"{code} ")),
                None,
            )
            return self._empty_history(
                code, svc_info["name"], "unavailable-fallback",
                f"{svc_info['name']} quotas could not be read in {self.region}"
                + (f": {unmeasured[len(code) + 2:-1]}" if unmeasured else "")
                + f". {quotas_resp.services_measured} of "
                f"{quotas_resp.services_attempted} monitored services were measured, so "
                "the quota to trend cannot be identified - this is not a flat usage line.",
            )
        if not service_quotas:
            return self._empty_history(
                code, svc_info["name"], "no-quotas",
                f"No monitored {svc_info['name']} quota exists in {self.region}.",
            )

        # Highest-usage quota: the one whose trend actually matters for capacity planning.
        #
        # Selected among ASSESSED rows only. `max(..., key=lambda q: q.usage_pct)` over the
        # raw list raises TypeError the moment any row is not assessed, and in us-east-1
        # that is 88 of 92 rows - so the None-safety here is not defensive padding, it is
        # the common case. When nothing in the service is assessed there is no
        # "highest-usage" quota to speak of, so one is chosen DETERMINISTICALLY by quota
        # code and the note says the choice was not made on usage.
        assessed_quotas = [q for q in service_quotas if q.usage_pct is not None]
        if assessed_quotas:
            primary_quota = max(assessed_quotas, key=lambda q: q.usage_pct or 0.0)
            primary_selected_by_usage = True
        else:
            primary_quota = min(service_quotas, key=lambda q: q.quota_code)
            primary_selected_by_usage = False
        measured = {"current_usage": primary_quota.usage, "current_limit": primary_quota.value}

        quota, describe_error, _ = self._describe_quota(code, primary_quota.quota_code)
        usage_metric = (quota or {}).get("UsageMetric") or {}
        namespace = usage_metric.get("MetricNamespace")
        metric_name = usage_metric.get("MetricName")
        if not namespace or not metric_name:
            detail = f" Quota lookup: {describe_error}" if describe_error else ""
            return self._empty_history(
                code, svc_info["name"], "no-usage-metric",
                f"AWS publishes no CloudWatch usage metric for '{primary_quota.quota_name}' "
                f"({primary_quota.quota_code}), so no usage history exists to trend. The "
                f"limit ({primary_quota.value:g}) is live from Service Quotas in "
                f"{self.region}; current usage is {_fmt_usage(primary_quota.usage)}."
                f"{detail}{_primary_choice_note(primary_selected_by_usage)}",
                **measured,
            )

        statistic = _usage_statistic(usage_metric)
        dimensions = [
            {"Name": k, "Value": v}
            for k, v in (usage_metric.get("MetricDimensions") or {}).items()
        ]
        end_time = datetime.now(timezone.utc)
        start_time = end_time - timedelta(days=days)

        try:
            resp = self._cw().get_metric_statistics(
                Namespace=namespace,
                MetricName=metric_name,
                Dimensions=dimensions,
                StartTime=start_time,
                EndTime=end_time,
                Period=86400,  # one point per day; days is capped at 30 by the route
                Statistics=[statistic],
            )
        except (BotoCoreError, ClientError) as e:
            logger.warning(
                "Usage history for %s/%s unavailable in %s: %s",
                code, primary_quota.quota_code, self.region, e,
            )
            return self._empty_history(
                code, svc_info["name"], "unavailable-fallback",
                f"CloudWatch {namespace}/{metric_name} could not be read in {self.region} "
                f"({type(e).__name__}); the limit and current usage are still live from "
                "Service Quotas.",
                **measured,
            )

        raw = sorted(resp.get("Datapoints", []), key=lambda d: d["Timestamp"])
        if not raw:
            return self._empty_history(
                code, svc_info["name"], "no-datapoints",
                f"CloudWatch returned no {statistic} datapoints for {namespace}/"
                f"{metric_name} in {self.region} over the last {days}d, so there is no "
                f"trend to draw. The limit ({primary_quota.value:g}) is live from Service "
                "Quotas.",
                **measured,
            )

        # `limit` repeats the currently applied quota on every point. Service Quotas
        # exposes only the value in force now, not a history of applied values, so a
        # limit raised mid-window is drawn at its current height across the whole window.
        data_points = [
            UsageDataPoint(
                timestamp=dp["Timestamp"].isoformat(),
                value=round(float(dp.get(statistic) or 0.0), 2),
                limit=primary_quota.value,
            )
            for dp in raw
        ]

        notes = [
            f"Daily {statistic} of {namespace}/{metric_name}, the usage metric AWS "
            f"publishes for '{primary_quota.quota_name}' in {self.region}. The limit line "
            f"is the quota applied now ({primary_quota.value:g}); Service Quotas does not "
            "expose historical limits."
        ]
        choice = _primary_choice_note(primary_selected_by_usage)
        if choice:
            notes.append(choice.strip())
        history_period_s = _quota_period_seconds((quota or {}).get("Period"))
        if statistic == "Sum" and (
            history_period_s is None or history_period_s < _CW_MIN_PERIOD_S
        ):
            # The chart draws a DAILY Sum against a per-second limit line. The two are not
            # on the same scale and the limit line is therefore not a threshold this series
            # can cross meaningfully - said here rather than left for the reader to infer
            # from a series that sits far above or below a flat line.
            notes.append(
                f"AWS recommends the Sum statistic for this quota and its limit is a rate "
                f"over a period finer than CloudWatch's {_CW_MIN_PERIOD_S}s resolution "
                f"({'undeclared' if history_period_s is None else f'{history_period_s:g}s'}), "
                "so the limit line is NOT comparable to the daily totals plotted beside "
                "it; read the series for shape, not for proximity to the limit."
            )
        if len(data_points) < days:
            notes.append(
                f"{len(data_points)} of {days} days have datapoints - CloudWatch omits "
                "periods with no activity."
            )

        return UsageHistoryResponse(
            service_code=code,
            service_name=svc_info["name"],
            data_points=data_points,
            period_start=data_points[0].timestamp,
            period_end=data_points[-1].timestamp,
            current_usage=primary_quota.usage,
            current_limit=primary_quota.value,
            trend=_trend([dp.value for dp in data_points]),
            live=True,
            source="cloudwatch",
            note=" ".join(notes),
        )

    def _describe_quota(
        self, service_code: str, quota_code: str
    ) -> Tuple[Optional[dict], Optional[str], bool]:
        """Look up one quota: (quota dict, error message, whether AWS answered).

        GetServiceQuota returns the APPLIED value, which only exists once a quota has
        been adjusted; for a quota still sitting at its default it raises
        NoSuchResourceException. The old increase path called only GetServiceQuota and
        let that exception fall through to a generic failure, so requesting an increase
        on a never-adjusted quota - the overwhelmingly common case - reported a hard
        error. GetAWSDefaultServiceQuota is the documented companion and supplies the
        default value plus Adjustable.

        NoSuchResourceException also covers a genuinely wrong code or a quota absent
        from this region; both lookups then fail and that is reported as the error.
        """
        try:
            quota = self._sq().get_service_quota(
                ServiceCode=service_code, QuotaCode=quota_code
            ).get("Quota")
            if quota:
                return quota, None, True
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code != "NoSuchResourceException":
                return None, self._sq_error_message(e, service_code, quota_code), True
        except BotoCoreError as e:
            return None, f"Service Quotas unreachable in {self.region} ({type(e).__name__}).", False

        try:
            quota = self._sq().get_aws_default_service_quota(
                ServiceCode=service_code, QuotaCode=quota_code
            ).get("Quota")
            if quota:
                return quota, None, True
        except ClientError as e:
            return None, self._sq_error_message(e, service_code, quota_code), True
        except BotoCoreError as e:
            return None, f"Service Quotas unreachable in {self.region} ({type(e).__name__}).", False

        return (
            None,
            f"Service Quotas returned no quota '{quota_code}' for service "
            f"'{service_code}' in {self.region}.",
            True,
        )

    def _sq_error_message(self, e: ClientError, service_code: str, quota_code: str) -> str:
        """Turn a Service Quotas ClientError into something a FinOps operator can act on.

        Every branch names the region, because the most expensive failure mode on this
        surface is a call that succeeded against the wrong region (see __init__).
        """
        code = e.response.get("Error", {}).get("Code", "")
        detail = e.response.get("Error", {}).get("Message", "").strip()
        where = f"{service_code}/{quota_code} in {self.region}"
        if code == "NoSuchResourceException":
            return (
                f"No quota {where}. Service Quotas is per-region: the quota may exist in "
                "another region, or the service code may be wrong (CloudWatch is "
                "'monitoring')."
            )
        if code in ("AccessDeniedException", "DependencyAccessDeniedException"):
            missing = (
                "servicequotas:RequestServiceQuotaIncrease (and support:* for the case it "
                "opens)"
                if code == "DependencyAccessDeniedException"
                else "servicequotas:GetServiceQuota / RequestServiceQuotaIncrease"
            )
            return f"Access denied for {where}. The control plane role needs {missing}. {detail}".strip()
        if code == "InvalidResourceStateException":
            return f"Service Quotas rejected the state of {where}: {detail or code}"
        if code == "TooManyRequestsException":
            return f"Service Quotas throttled the request for {where}. Retry shortly."
        if code == "ServiceException":
            return f"Service Quotas returned a server error for {where}: {detail or code}"
        return f"Service Quotas error {code or type(e).__name__} for {where}: {detail}".strip()

    def _pending_change(self, service_code: str, quota_code: str) -> Optional[dict]:
        """The open increase request for this quota, if one exists.

        Called only after ResourceAlreadyExistsException, so the answer can name the
        existing case instead of telling the operator "already pending" with no way to
        find it. Filtering client-side rather than passing Status= keeps a future enum
        value from turning this diagnostic lookup into a validation error.
        """
        try:
            history = self._sq().list_requested_service_quota_change_history_by_quota(
                ServiceCode=service_code, QuotaCode=quota_code, MaxResults=20
            ).get("RequestedQuotas", [])
        except (BotoCoreError, ClientError) as e:
            logger.info(
                "Could not list pending quota changes for %s/%s in %s: %s",
                service_code, quota_code, self.region, e,
            )
            return None
        open_requests = [
            r for r in history if (r.get("Status") or "").upper() in _OPEN_REQUEST_STATUSES
        ]
        # botocore hands back timezone-aware datetimes; the sentinel has to be aware too
        # or a request missing Created makes the comparison raise TypeError.
        oldest = datetime.min.replace(tzinfo=timezone.utc)
        open_requests.sort(key=lambda r: r.get("Created") or oldest, reverse=True)
        return open_requests[0] if open_requests else None

    def request_increase(self, request: QuotaIncreaseRequest) -> QuotaIncreaseResponse:
        """Submit a real quota increase to AWS Service Quotas.

        This is a genuine write: RequestServiceQuotaIncrease opens a request (and, for
        most quotas, an AWS Support case) against `self.region`, the GOVERNED region.
        Three things the caller needs to know, all reflected in `message`:

          - The request's `reason` is NOT transmitted. RequestServiceQuotaIncrease takes
            only ServiceCode, QuotaCode and DesiredValue; there is no justification
            field. The reason is logged here so the decision is recoverable, but nobody
            at AWS reads it. Presenting the form as if AWS receives a justification is
            the kind of quiet lie this codebase is trying to remove.
          - The region is the governed one, named in every message, because a request
            filed against the wrong region succeeds and raises a limit nothing uses.
          - Status is AWS's, not ours: PENDING/CASE_OPENED means AWS accepted the
            request, not that capacity increased.
        """
        service_code = _normalize_service_code(request.service_code)
        quota_code = (request.quota_code or "").strip()

        quota, lookup_error, reached = self._describe_quota(service_code, quota_code)
        if quota is None:
            # A failed lookup is reported as an error, never as "denied": denied implies
            # AWS judged the request, and nothing was submitted here.
            return QuotaIncreaseResponse(
                case_id=None, request_id=None, status="error",
                message=lookup_error or f"Could not read quota {service_code}/{quota_code} in {self.region}.",
                live=reached,
                source="service-quotas" if reached else "unavailable-fallback",
            )

        current_value = quota.get("Value")
        quota_name = quota.get("QuotaName") or quota_code
        # Service Quotas reports an absent unit as the literal string "None".
        unit = quota.get("Unit") or ""
        unit = "" if unit == "None" else unit
        at_clause = (
            f", currently {current_value:g} {unit}".rstrip()
            if isinstance(current_value, (int, float))
            else ""
        )

        # The two pre-flight rejections below are "invalid", not "denied". Both used to
        # return "denied", which reads as AWS's verdict on a submitted request - but
        # nothing was submitted, and the route layer could not tell them apart from a real
        # AWS denial because all three carry live=true with case_id/request_id of None.
        # "error" would be wrong too: GetServiceQuota answered, so both numbers quoted
        # below are measured and there is nothing for the operator to retry or repair.
        # It is the request that cannot be filed. See models/govern_capacity.py.
        if not quota.get("Adjustable", False):
            return QuotaIncreaseResponse(
                case_id=None, request_id=None, status="invalid",
                message=(
                    f"'{quota_name}' in {self.region} is not adjustable through Service "
                    f"Quotas{at_clause}, so the requested {request.desired_value:g} cannot "
                    "be filed here. Open an AWS Support case, or reduce usage."
                ),
                live=True, source="service-quotas",
            )

        # Service Quotas rejects a decrease with IllegalArgumentException. Catching it
        # here lets the answer show both numbers instead of relaying an opaque error.
        if isinstance(current_value, (int, float)) and request.desired_value <= current_value:
            return QuotaIncreaseResponse(
                case_id=None, request_id=None, status="invalid",
                message=(
                    f"Requested {request.desired_value:g} is not above the current limit "
                    f"of {current_value:g} for '{quota_name}' in {self.region}. Service "
                    "Quotas only processes increases."
                ),
                live=True, source="service-quotas",
            )

        logger.info(
            "Requesting quota increase: %s/%s in %s from %s to %s. Reason (recorded here "
            "only, not sent to AWS): %s",
            service_code, quota_code, self.region, current_value,
            request.desired_value, request.reason,
        )

        try:
            response = self._sq().request_service_quota_increase(
                ServiceCode=service_code,
                QuotaCode=quota_code,
                DesiredValue=request.desired_value,
            )
        except ClientError as e:
            error_code = e.response.get("Error", {}).get("Code", "")
            if error_code == "ResourceAlreadyExistsException":
                pending = self._pending_change(service_code, quota_code) or {}
                asked = pending.get("DesiredValue")
                return QuotaIncreaseResponse(
                    case_id=pending.get("CaseId"),
                    request_id=pending.get("Id"),
                    status="pending",
                    message=(
                        f"An increase for '{quota_name}' in {self.region} is already open"
                        + (f" (requesting {asked:g})" if isinstance(asked, (int, float)) else "")
                        + (f", AWS Support case {pending['CaseId']}" if pending.get("CaseId") else "")
                        + ". AWS allows one open request per quota, so this one was not submitted."
                    ),
                    live=True, source="service-quotas",
                )
            if error_code in ("QuotaExceededException", "IllegalArgumentException"):
                # QuotaExceeded here is AWS's ceiling on the requested value, not the
                # quota itself; IllegalArgument is a malformed or non-increasing value.
                return QuotaIncreaseResponse(
                    case_id=None, request_id=None, status="denied",
                    message=(
                        f"Service Quotas rejected {request.desired_value:g} for "
                        f"'{quota_name}' in {self.region}: "
                        f"{e.response.get('Error', {}).get('Message', error_code)}"
                    ),
                    live=True, source="service-quotas",
                )
            # Permissions, throttling, wrong region, AWS-side faults: the request was
            # NOT judged, so it is an error the operator must fix, not a denial.
            logger.warning(
                "Quota increase for %s/%s in %s failed: %s",
                service_code, quota_code, self.region, e,
            )
            return QuotaIncreaseResponse(
                case_id=None, request_id=None, status="error",
                message=self._sq_error_message(e, service_code, quota_code),
                live=True, source="service-quotas",
            )
        except BotoCoreError as e:
            # No response from AWS at all: unknown whether anything was submitted, so
            # say that rather than implying a decision. live=False - nothing measured.
            logger.warning(
                "Service Quotas unreachable submitting an increase for %s/%s in %s: %s",
                service_code, quota_code, self.region, e,
            )
            return QuotaIncreaseResponse(
                case_id=None, request_id=None, status="error",
                message=(
                    f"Service Quotas in {self.region} did not respond "
                    f"({type(e).__name__}), so it is unconfirmed whether the request was "
                    "created. Check the Service Quotas console before retrying."
                ),
                live=False, source="unavailable-fallback",
            )

        requested = response.get("RequestedQuota", {}) or {}
        aws_status = (requested.get("Status") or "").upper()
        if aws_status in _APPROVED_REQUEST_STATUSES:
            status = "approved"
        elif aws_status in _REJECTED_REQUEST_STATUSES:
            status = "denied"
        elif aws_status in _OPEN_REQUEST_STATUSES or not aws_status:
            status = "submitted"
        else:
            # CASE_CLOSED and anything AWS adds later: report the raw status rather than
            # guessing which of our four buckets it belongs in.
            status = "submitted"

        case_id = requested.get("CaseId")
        from_clause = (
            f" (currently {current_value:g})" if isinstance(current_value, (int, float)) else ""
        )
        case_clause = f", Support case {case_id}" if case_id else ""
        message = (
            f"Requested {request.desired_value:g} for '{quota_name}' in {self.region}"
            f"{from_clause}. AWS status: {aws_status or 'PENDING'}{case_clause}. The limit "
            "does not change until AWS approves it, and the justification entered here is "
            "recorded in the control plane log only - Service Quotas has no field for it."
        )
        return QuotaIncreaseResponse(
            case_id=case_id,
            request_id=requested.get("Id"),
            status=status,
            message=message,
            live=True,
            source="service-quotas",
        )

    def _unavailable_quotas_response(
        self, unmeasured_services: List[str], attempted: int
    ) -> QuotasResponse:
        """Nothing was measured: an EMPTY response that says so, naming the AWS codes.

        ── THIS USED TO RETURN SIX FABRICATED QUOTAS ────────────────────────────────────

        `_mock_quotas_response` built an illustrative estate — "Concurrent model
        invocations 78/100", "Provisioned throughput units 9/10 (critical)" — and returned
        it with `at_risk_count=2, critical_count=1` and a note offering to "grant
        servicequotas:* permissions". The honesty gating meant the page drew a
        MockDataBadge, so the invented rows were disclosed as illustrative. The three KPI
        TILES were not: they rendered 6 / 2 / 1 as plain numbers, so a total read failure
        produced a specific, wrong, numeric claim about this account's capacity risk —
        including a quota at 90% that does not exist.

        It also made the failure unfalsifiable from the data: a reader cannot tell "AWS
        refused us" from "AWS answered and here is a 6-quota estate" by looking at the
        rows, because the rows look identical in shape to real ones. That is the exact
        defect class this codebase keeps removing, so the fabrication is gone rather than
        re-badged.

        What replaces it is absence: no rows, `total_monitored=0` because zero were
        MEASURED, `services_measured=0`, and every attempted service named with the AWS
        error code that stopped it. `live=False` keeps it out of the shared cache, so the
        next caller retries rather than inheriting a pinned failure.

        `at_risk_count` and `critical_count` are 0 here and that is honest only because
        `services_measured=0` sits beside them: they are counts over the measured set, and
        the measured set is empty. They are not a claim that nothing is at risk.
        """
        return QuotasResponse(
            quotas=[],
            total_monitored=0,
            at_risk_count=0,
            critical_count=0,
            # Stated rather than left to the field defaults, so the row-level partition
            # (assessed + not_assessed == total_monitored) is visibly satisfied on this
            # path too: 0 + 0 == 0. There are no rows to assess, which is different from
            # rows that were assessed and found healthy.
            quotas_usage_assessed=0,
            quotas_usage_not_assessed=0,
            services_attempted=attempted,
            services_measured=0,
            services_unmeasured=len(unmeasured_services),
            unmeasured_services=unmeasured_services,
            live=False,
            source="unavailable-fallback",
            note=(
                f"Service Quotas could not be read for any of the {attempted} monitored "
                f"services in {self.region}: {', '.join(unmeasured_services)}. No quota "
                "is reported rather than a zero or an illustrative estate - this is an "
                "absence of measurement, not a finding of no capacity risk. "
                f"{_ABSENT_CODE} would mean the service is absent from this region; "
                "TooManyRequestsException is the documented 10 req/s ListServiceQuotas "
                "rate quota and clears on retry; AccessDeniedException needs "
                "servicequotas:ListServiceQuotas granted."
            ),
        )

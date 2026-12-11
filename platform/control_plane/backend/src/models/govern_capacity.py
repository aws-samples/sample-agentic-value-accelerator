"""Govern Capacity — AWS Service Quotas models for capacity management.

Models for tracking AI-relevant service quotas, usage levels, and capacity
alerts. Used by the FinOps Capacity Management feature to help prevent
service limit surprises and plan capacity for AI workloads.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field


class ServiceQuota(BaseModel):
    """Individual service quota with current usage.

    ── WHY `usage_pct` IS OPTIONAL: A CEILING IS NOT A UTILISATION ───────────────────

    `usage` and `usage_pct` were both non-optional with a default of 0.0, and that default
    was reached by three completely different situations which the UI then drew
    identically, all three as a reassuring "0% of limit" under a Live badge:

      1. AWS publishes no CloudWatch UsageMetric for the quota at all (67 of the 92
         monitored quotas in us-east-1, measured 2026-10-26).
      2. AWS publishes a UsageMetric and CloudWatch returned no datapoint for it
         (19 of the 92).
      3. The quota's limit is itself 0, so a share of it is undefined (5 of the 92).

    None of those is a measurement of zero usage. A genuinely measured zero - a datapoint
    that exists and reads 0 - still arrives as `usage=0.0, usage_pct=0.0, status="ok"`,
    and that distinction is the whole point of the Optional.

    ── AND THE UNIT MISMATCH, WHICH WAS WORSE THAN A ZERO ────────────────────────────

    The same fields also carried a FALSE RED. `AWS/Usage` `CallCount` accumulates over
    whatever CloudWatch period you ask for, and the reader asked for 3600s and then
    divided the result by a PER-SECOND limit. `L-B83CA9E3` ("ListAgents requests per
    second", limit 10/s) reported `usage=118, usage_pct=1180%, status="critical"` off 118
    calls spread over an hour, and `L-21CB40A4` ("Rate of DescribeAlarms requests", limit
    9/s) reported 300%. Both were artefacts: an hour of traffic over a one-second ceiling
    is not a percentage of anything, and those two were the entire `critical_count` on
    the capacity dashboard.

    AWS supplies both halves of what is needed to get this right, and both arrive on the
    SAME `ListServiceQuotas` page at no extra call:

      * `UsageMetric.MetricStatisticRecommendation` - `Sum` means the metric accumulates
        over the window (a rate), `Maximum` means it is a point-in-time gauge.
      * `Period` on the quota itself - e.g. `{PeriodValue: 1, PeriodUnit: SECOND}` - which
        is the denominator the limit is expressed in.

    A `Sum` metric is comparable to its limit only when the CloudWatch period EQUALS the
    quota's period. CloudWatch publishes these metrics at 60s resolution (verified: a
    `Period=1` request returns minute-stamped buckets identical to `Period=60`), so a
    per-second ceiling cannot be derived from them at all. Those quotas are reported as
    `status="not_assessed"` with `usage_pct=None` and the mismatch named in
    `not_assessed_reason` - not divided, and not silently dropped either, which would
    convert a known problem into an invisible one.
    """

    service_code: str = Field(..., description="AWS service code, e.g. 'bedrock'")
    service_name: str = Field(..., description="Human-readable service name")
    quota_code: str = Field(..., description="Quota code, e.g. 'L-1234ABCD'")
    quota_name: str = Field(..., description="Quota name")
    value: float = Field(..., description="Current quota limit")
    unit: str = Field("None", description="Unit of measurement")
    usage: Optional[float] = Field(
        None,
        description=(
            "Current usage read from the CloudWatch metric AWS names for this quota. "
            "None means it was NOT measured - either AWS publishes no usage metric, or "
            "CloudWatch returned no datapoint. NEVER 0.0 as a stand-in: a datapoint that "
            "exists and reads 0 is a measurement and arrives as 0.0. Read it with "
            "`usage_window_seconds`, which states the window the figure covers."
        ),
    )
    usage_pct: Optional[float] = Field(
        None,
        description=(
            "Usage as a percentage of the limit. None whenever the share is UNDEFINED "
            "rather than zero: no usage measurement, a limit of 0, or a rate quota whose "
            "period CloudWatch cannot resolve (see not_assessed_reason). Consumers must "
            "null-check before comparing to a threshold - `null < 70` is true in "
            "JavaScript and `None` is falsy in Python, so both languages will silently "
            "treat an unassessed quota as healthy."
        ),
    )
    usage_window_seconds: Optional[int] = Field(
        None,
        description=(
            "The CloudWatch Period the `usage` figure was read over, in seconds. "
            "Load-bearing for a `Sum` metric, where the number IS the window: 118 calls "
            "means nothing until you know whether the window was a second or an hour."
        ),
    )
    usage_basis: Optional[str] = Field(
        None,
        description=(
            "The normalisation actually applied, stated on the wire so a reader never has "
            "to assume one. Set only when usage_pct is a defensible number; None "
            "otherwise."
        ),
    )
    not_assessed_reason: Optional[str] = Field(
        None,
        description=(
            "Why usage_pct is None, naming the specific cause (no usage metric / no "
            "datapoint / limit of 0 / period mismatch). Set if and only if "
            "status == 'not_assessed'."
        ),
    )
    adjustable: bool = Field(False, description="Whether this quota can be increased")
    global_quota: bool = Field(False, description="Whether this is a global (vs regional) quota")
    status: str = Field(
        "not_assessed",
        description=(
            "ok | attention | warning | critical | not_assessed. The default is "
            "not_assessed, NOT ok: a row that never went through the usage comparison "
            "must not arrive carrying an all-clear. `not_assessed` is deliberately "
            "neither reassuring nor alarming - a quota whose usage cannot be compared to "
            "its limit is not critical and is not healthy either."
        ),
    )


class QuotasResponse(BaseModel):
    """List of AI-relevant service quotas with usage.

    ── WHY THERE IS A MEASURED/UNMEASURED COUNT AND NOT JUST `live` ──────────────────

    This response is assembled from ONE INDEPENDENT READ PER AWS SERVICE (five, see
    `govern_capacity_service.AI_SERVICES`), and those reads fail independently. For a
    while the only thing distinguishing "all five answered" from "four of five threw
    TooManyRequestsException" was a sentence in `note`, while `live` was True and
    `total_monitored` was reported as a plain number. A reader — and the KPI tile that
    renders `total_monitored` — cannot tell a complete estate from a fragment of one.

    Measured 2026-10-23, that was not hypothetical. Under contention on the Service
    Quotas rate budget, a cold call had all five services throw
    `TooManyRequestsException` and still answered `live=true`,
    `source="service-quotas"`, `total_monitored=14`, `at_risk_count=0` — 14 quotas
    salvaged from the first pages of Bedrock's 1107 before its walk died, presented as
    a complete and entirely healthy capacity posture. Bedrock appeared in the returned
    rows AND in the "could not be read" note at the same time.

    So the three counts below are the response's own arithmetic, not commentary:

        services_measured + services_unmeasured == services_attempted

    `live` is therefore NOT "something answered". It is True only when
    `services_unmeasured == 0` — every service this surface claims to monitor was read
    to completion. A partial read returns the rows it genuinely measured with
    `live=False`, which also keeps it out of the shared TTL cache
    (`should_cache=lambda r: r.live`), so a throttled minute is not pinned for a full
    TTL and the next caller retries.

    A service that AWS says does not exist in this region (`NoSuchResourceException`)
    counts as MEASURED, not unmeasured: AWS answered definitively and the honest
    contribution is zero quotas. That distinction is what stops a region legitimately
    missing a service from making this endpoint permanently uncacheable.

    ── THE SECOND PARTITION, OVER ROWS RATHER THAN SERVICES ──────────────────────────

    `services_*` answers "did we read the quota LIST". It says nothing about whether any
    given row's USAGE could be compared to its limit, and those fail independently too.
    So there is a second three-bucket split, with the same arithmetic:

        quotas_usage_assessed + quotas_usage_not_assessed == total_monitored

    Measured in us-east-1 on 2026-10-26: of 92 monitored quotas only **6** carried a
    usage measurement at all, and only **4** of those were comparable to their limit.
    `at_risk_count` and `critical_count` are computed over the assessed rows ONLY. The
    other 88 are `status="not_assessed"` with `usage_pct=None`, each naming its own cause
    - they are not counted as 0% and they are not dropped from `quotas`.
    """

    quotas: List[ServiceQuota] = Field(default_factory=list)
    total_monitored: int = Field(
        0,
        description=(
            "Quotas returned here, which is a count of the MEASURED services only. Read "
            "it against services_measured/services_attempted - it is a floor on the "
            "estate whenever services_unmeasured > 0, never a total."
        ),
    )
    at_risk_count: int = Field(
        0,
        description=(
            "Quotas at >=80% usage, counted over the ASSESSED rows only "
            "(quotas_usage_assessed). A quota whose usage could not be compared to its "
            "limit is in neither this count nor the healthy remainder."
        ),
    )
    critical_count: int = Field(
        0,
        description=(
            "Quotas at >=90% usage, counted over the ASSESSED rows only. This was the "
            "field that rendered a false red: two rate quotas whose hour-long CallCount "
            "Sum was divided by a per-second limit made it 2. Rate quotas CloudWatch "
            "cannot resolve are now not_assessed and are excluded here."
        ),
    )
    quotas_usage_assessed: int = Field(
        0,
        description=(
            "Rows carrying a defensible usage_pct. These are the only rows at_risk_count "
            "and critical_count are computed over."
        ),
    )
    quotas_usage_not_assessed: int = Field(
        0,
        description=(
            "Rows with usage_pct=None, each naming its cause in not_assessed_reason. "
            "EXCLUDED from at_risk_count/critical_count rather than counted as 0%. "
            "Always quotas_usage_assessed + quotas_usage_not_assessed == total_monitored."
        ),
    )
    services_attempted: int = Field(
        0, description="AWS services this surface monitors (len(AI_SERVICES))."
    )
    services_measured: int = Field(
        0,
        description=(
            "Services read to completion, including a service AWS reports as absent from "
            "this region. Their quotas are the ones in `quotas`."
        ),
    )
    services_unmeasured: int = Field(
        0,
        description=(
            "Services whose read failed, timed out or truncated. EXCLUDED entirely - no "
            "zeroed or partial rows for them appear in `quotas`, and they are not in "
            "`total_monitored`. Always equal to services_attempted - services_measured."
        ),
    )
    unmeasured_services: List[str] = Field(
        default_factory=list,
        description=(
            "Service codes behind services_unmeasured, each with the AWS error code that "
            "stopped it, e.g. 'bedrock (TooManyRequestsException on "
            "servicequotas:ListServiceQuotas)'. Named so the degrade is attributable "
            "without opening the backend log."
        ),
    )
    live: bool = Field(
        ...,
        description=(
            "True only when services_unmeasured == 0, i.e. every monitored service was "
            "read to completion. Deliberately NOT 'at least one service answered' - with "
            "five independent reads that would badge a 1-of-5 fragment as live."
        ),
    )
    source: str = Field(..., description="'service-quotas' | 'unavailable-fallback'")
    note: Optional[str] = None


class CapacityAlert(BaseModel):
    """Quota approaching its limit."""

    service_code: str
    service_name: str
    quota_code: str
    quota_name: str
    value: float
    usage: float
    usage_pct: float
    severity: str = Field(..., description="warning | critical")
    recommendation: str = Field(..., description="Suggested action")


class AlertsResponse(BaseModel):
    """Quotas approaching limits (>70% used).

    AN EMPTY ALERT LIST IS NOT AN ALL-CLEAR, AND THE COUNTS SAY SO IN FIELDS NOW
    ===========================================================================

    This response is derived entirely from `QuotasResponse`: it filters that payload's
    rows. So it inherits that payload's completeness problem exactly - if two of the five
    monitored services could not be read, the alerts computed over the remaining three are
    a FLOOR, and `alerts: []` means "no at-risk quota among the services we could read",
    not "no at-risk quota".

    `QuotasResponse` publishes that as arithmetic (`services_measured +
    services_unmeasured == services_attempted`). This response used to publish it as
    PROSE ONLY - the split was flattened into the free-text `note` and the structured
    fields were dropped on the way across. A consumer could not compute the floor, could
    not badge it, and could not render the denominator; it could only print a paragraph.
    And the one consumer that mattered printed nothing at all, so the counts existed
    solely in an API response nobody displayed.

    The four fields below mirror `QuotasResponse` by NAME and by meaning, so the same
    reader logic works on both and a partial total reads as a floor on either. `note`
    stays, because the fields carry the counts and the note carries the REASON - naming
    which service failed with which AWS error code is not expressible as an integer - but
    it no longer has to carry the arithmetic as well.
    """

    alerts: List[CapacityAlert] = Field(default_factory=list)
    warning_count: int = 0
    critical_count: int = 0
    services_attempted: int = Field(
        0,
        description=(
            "AWS services the upstream quota read monitors. The denominator for "
            "'alerts were computed over N services'."
        ),
    )
    services_measured: int = Field(
        0,
        description=(
            "Services read to completion. ALERTS ARE A FLOOR OVER THESE, not over "
            "services_attempted: a quota that breached in an unread service cannot "
            "appear in `alerts`. Equal to services_attempted means the alert list is "
            "complete."
        ),
    )
    services_unmeasured: int = Field(
        0,
        description=(
            "Services whose quota read failed, so no alert could be computed for them. "
            "Non-zero means `alerts` is incomplete and an empty list is NOT an "
            "all-clear. Always services_attempted - services_measured."
        ),
    )
    unmeasured_services: List[str] = Field(
        default_factory=list,
        description=(
            "Service codes behind services_unmeasured, each with the AWS error code that "
            "stopped it. Carried through from QuotasResponse so a surface can attribute "
            "the gap without a second call."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None


class UsageDataPoint(BaseModel):
    """Single usage data point for trend chart."""

    timestamp: str = Field(..., description="ISO timestamp")
    value: float = Field(..., description="Usage value at this time")
    limit: float = Field(..., description="Quota limit at this time")


class UsageHistoryResponse(BaseModel):
    """Usage trend for a service over time."""

    service_code: str
    service_name: str
    data_points: List[UsageDataPoint] = Field(default_factory=list)
    period_start: str
    period_end: str
    current_usage: Optional[float] = Field(
        None,
        description=(
            "Current usage of the quota being trended, or None when that quota's usage "
            "was not measured. Optional for the same reason as ServiceQuota.usage: it "
            "defaulted to 0.0, and `_empty_history` is reached by six different failure "
            "paths that all then reported a confident '0 / limit' on the chart header."
        ),
    )
    current_limit: float
    trend: str = Field("stable", description="increasing | decreasing | stable")
    live: bool
    source: str
    note: Optional[str] = None


class QuotaIncreaseRequest(BaseModel):
    """Request to increase a service quota."""

    service_code: str = Field(..., description="AWS service code")
    quota_code: str = Field(..., description="Quota code to increase")
    desired_value: float = Field(..., description="Requested new limit")
    reason: str = Field(
        ...,
        description=(
            "Justification for the increase. Recorded in the control plane only: "
            "RequestServiceQuotaIncrease accepts ServiceCode, QuotaCode and DesiredValue "
            "and has no justification field, so AWS never receives this."
        ),
    )


class QuotaIncreaseResponse(BaseModel):
    """Response from a quota increase request."""

    case_id: Optional[str] = Field(None, description="AWS Support case ID if created")
    request_id: Optional[str] = Field(None, description="Service Quotas request ID")
    # Left as a plain str rather than a Literal on purpose. `error` was added after the
    # four original values, and a Literal would have failed validation - a 500 - at exactly
    # the moment AWS was already failing, turning a reportable degrade into an outage.
    status: str = Field(
        ...,
        description=(
            "submitted | pending | denied | approved | invalid | error. Only 'denied' "
            "means AWS judged the request. 'error' means the call to Service Quotas "
            "failed (permissions, throttling, an AWS-side fault, or no response). "
            "'invalid' means this control plane rejected the request before submitting "
            "it - the quota is not adjustable through Service Quotas, or the requested "
            "value is not above the current limit - so AWS never saw it; the values "
            "quoted in `message` are still measured (live=true). Neither 'invalid' nor "
            "'error' is ever reported as 'denied', which would imply AWS decided."
        ),
    )
    message: str = Field(..., description="User-facing status line, naming the quota and region")
    live: bool = Field(..., description="True when Service Quotas actually answered")
    source: str = Field(..., description="'service-quotas' | 'unavailable-fallback'")
    note: Optional[str] = Field(
        None,
        description=(
            "Degrade explanation: what this response does NOT establish. None when AWS "
            "answered and the status is its own verdict. Never a restatement of `message`."
        ),
    )

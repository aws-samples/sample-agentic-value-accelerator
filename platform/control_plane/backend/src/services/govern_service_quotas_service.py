"""Govern Service Quotas (AI capacity/throttle) — read-through live view.

Reads AWS Service Quotas (`ListServiceQuotas`) for the AI service codes that
gate agent capacity — Bedrock, SageMaker, and Bedrock AgentCore — and surfaces
only the *throttle* quotas that matter for capacity planning: tokens-per-minute
(TPM), requests-per-minute/second (RPM/RPS), concurrency, and provisioned
throughput. Resource-count quotas (agents, knowledge bases, custom models) are
intentionally left to the capacity module; this source is throughput-focused.

Follows the Govern service convention: constructed with a region, creates its
own boto3 client, caches through core.ttl_cache, and degrades honestly — if
Service Quotas is unreachable or not permitted for every service code, it
returns a `live=False` fallback with a clear note rather than raising or
fabricating data.

Shape notes (verified live, service-quotas ListServiceQuotas, us-east-1):
  Quotas[]{QuotaCode, QuotaName, Value, Unit, Adjustable, GlobalQuota,
           QuotaArn (carries the account id — never surfaced), UsageMetric{
           MetricNamespace, MetricName}}
  Counts observed: bedrock ~1000, sagemaker ~1000, bedrock-agentcore ~200.
"""

from __future__ import annotations

import logging
import time
from typing import List, Optional

import boto3
from botocore.exceptions import BotoCoreError, ClientError
from pydantic import BaseModel, Field

from core.config import settings
from core.security_utils import mask_account_id
from core.ttl_cache import get_or_load
from core import aws_clients
from services.govern_capacity_service import (
    SERVICE_QUOTAS_PAGE_SIZE,
    service_quotas_config,
)

logger = logging.getLogger(__name__)

# Quota data barely moves; a 5-minute TTL collapses repeat page loads.
_TTL = 300

# AI service codes whose throttle quotas gate agent capacity.
AI_SERVICE_CODES: List[dict] = [
    {"code": "bedrock", "name": "Amazon Bedrock"},
    {"code": "sagemaker", "name": "Amazon SageMaker"},
    {"code": "bedrock-agentcore", "name": "Amazon Bedrock AgentCore"},
]

# Cap the surfaced set so a fleet of per-model TPM/RPM quotas (Bedrock alone
# returns hundreds) never produces an unbounded payload. The most
# capacity-critical categories sort first, so a truncation keeps the useful head.
_MAX_QUOTAS = 400

# Category sort priority — fleet-level limits (concurrency, throughput) first.
_PRIORITY = {
    "concurrency": 0,
    "throughput": 1,
    "rpm": 2,
    "tpm": 3,
    "tps": 4,
    "rps": 5,
    "tpd": 6,
    "throttle": 7,
}


def _categorize(quota_name: str) -> Optional[str]:
    """Classify a quota by its throttle dimension, or None if not capacity-related.

    Returning None filters out resource-count quotas (e.g. "Agents per account",
    "Knowledge bases") — this source is throttle/throughput-focused.
    """
    n = quota_name.lower()
    if "concurren" in n:
        return "concurrency"
    if "provisioned throughput" in n or "model units" in n:
        return "throughput"
    if "tokens per minute" in n:
        return "tpm"
    if "tokens per day" in n:
        return "tpd"
    if "requests per minute" in n:
        return "rpm"
    if "requests per second" in n or "per second" in n or n.startswith("rate of"):
        return "rps"
    if "transactions per" in n:
        return "tps"
    if "throttl" in n:
        return "throttle"
    # General token/request throughput limits (e.g. "... tokens per day", "... requests").
    if "tokens" in n and "per " in n:
        return "throughput"
    if "requests" in n and "per " in n:
        return "rpm"
    return None


def _sort_key(q: "AiCapacityQuota"):
    """Most capacity-critical category first, adjustable first (actionable), then largest
    limit, then name — stable and deterministic.

    `q.value is None` is its own term ahead of the magnitude so an unmeasured limit sorts
    after every measured one instead of needing a numeric stand-in. The old key was
    `-q.value`, which only worked because `value` could not be None; it is Optional now
    because an absent AWS `Value` must not arrive as a zero (see the field docstring).
    """
    return (
        _PRIORITY.get(q.category, 99),
        0 if q.adjustable else 1,
        q.value is None,
        -q.value if q.value is not None else 0.0,
        q.quota_name.lower(),
    )


def _fair_truncate(sorted_quotas: List["AiCapacityQuota"], cap: int) -> List["AiCapacityQuota"]:
    """Cap the surfaced set without letting one large service delete the others.

    WHY THIS IS NOT `sorted_quotas[:cap]`
    -------------------------------------
    A flat head-slice ranks globally, and the global ranking on this account is almost
    entirely Bedrock: 811 throttle quotas matched (bedrock 578, bedrock-agentcore 147,
    sagemaker 86) and `[:400]` surfaced bedrock 385, sagemaker 9, bedrock-agentcore 6.
    Bedrock's several hundred per-model TPM/RPM rows outrank the other two services at
    every priority tier, so 96% of AgentCore's quotas and 90% of SageMaker's were dropped
    — on a product whose subject is AgentCore governance. "Top N by capacity priority" was
    a true description of the algorithm and a misleading description of the result.

    Round-robin over the per-service queues instead, each queue still in `_sort_key`
    order. A service whose matched count is under its fair share is satisfied in full; the
    remaining budget goes to the large services. Deterministic: queues are drawn in first
    -appearance order, which is `AI_SERVICE_CODES` order because the caller walks that list.

    The result is re-sorted by `_sort_key` so the returned list is still in priority order
    and the caller does not have to know this function interleaved it.
    """
    if cap <= 0:
        return []
    queues: dict = {}
    order: List[str] = []
    for q in sorted_quotas:
        if q.service_code not in queues:
            queues[q.service_code] = []
            order.append(q.service_code)
        queues[q.service_code].append(q)

    picked: List["AiCapacityQuota"] = []
    cursors = {code: 0 for code in order}
    # Each pass takes at most one row per service; a pass that takes nothing means every
    # queue is drained, which cannot happen while len(picked) < cap <= total.
    while len(picked) < cap:
        took_any = False
        for code in order:
            if len(picked) >= cap:
                break
            i = cursors[code]
            if i < len(queues[code]):
                picked.append(queues[code][i])
                cursors[code] = i + 1
                took_any = True
        if not took_any:
            break

    picked.sort(key=_sort_key)
    return picked


class AiCapacityQuota(BaseModel):
    """A single AI throttle/capacity service quota."""

    service_code: str = Field(..., description="AWS service code, e.g. 'bedrock'")
    service_name: str = Field(..., description="Human-readable service name")
    quota_code: str = Field(..., description="Quota code, e.g. 'L-8D02D72A'")
    quota_name: str = Field(..., description="Quota name (account-id masked defensively)")
    value: Optional[float] = Field(
        None,
        description=(
            "Current quota limit, or null when AWS returned no Value for this quota. "
            "Never 0 as a stand-in — 47 Bedrock provisioned-throughput rows on this "
            "account carry a MEASURED 0.0 (verified against "
            "`service-quotas get-service-quota L-FE44174A`, which returns Value: 0.0), "
            "so a defaulted zero would be indistinguishable from a real one."
        ),
    )
    unit: str = Field(
        "None",
        description=(
            "AWS's Unit string. Service Quotas returns the literal 'None' for every AI "
            "throttle quota measured on this account (400/400), so this field carries no "
            "information today and must not be rendered next to the value."
        ),
    )
    adjustable: bool = Field(False, description="Whether this quota can be increased")
    global_quota: bool = Field(False, description="True when global (vs regional)")
    category: str = Field(..., description="Throttle dimension: tpm|rpm|rps|tps|tpd|concurrency|throughput|throttle")
    usage_metric_namespace: Optional[str] = Field(None, description="CloudWatch namespace exposing live usage, if any")
    usage_metric_name: Optional[str] = Field(None, description="CloudWatch metric name exposing live usage, if any")
    has_usage_metric: bool = Field(False, description="True when AWS publishes a live usage metric for this quota")


class AiCapacityQuotasResponse(BaseModel):
    """AI throttle/capacity quotas across the governed AI service codes."""

    quotas: List[AiCapacityQuota] = Field(default_factory=list)
    total: int = Field(0, description="Number of throttle quotas surfaced (== len(quotas))")
    by_service: dict = Field(
        default_factory=dict,
        description=(
            "Count of SURFACED quotas per service code. Sums to `total` by construction. "
            "This used to hold the PRE-truncation counts while `quotas` held the "
            "post-truncation list, so on this account it reported bedrock=578 alongside a "
            "400-row list — a breakdown no renderer could draw. The pre-truncation figures "
            "are in `by_service_matched`."
        ),
    )
    by_service_matched: dict = Field(
        default_factory=dict,
        description=(
            "Count of quotas that MATCHED the throttle filter per service code, before the "
            "`_MAX_QUOTAS` cap. Sums to `total_matched`. Render as the denominator of "
            "`by_service`, never as the breakdown itself."
        ),
    )
    total_matched: int = Field(
        0,
        description=(
            "Throttle quotas matched across the measured services before truncation. "
            "`total` is what is in the payload; this is what exists."
        ),
    )
    adjustable_count: int = Field(0, description="How many surfaced quotas are adjustable via a quota increase")
    with_usage_metric_count: int = Field(0, description="How many surfaced quotas publish a live CloudWatch usage metric")
    services_available: List[str] = Field(default_factory=list, description="Service codes whose ListServiceQuotas succeeded")
    services_unavailable: List[str] = Field(default_factory=list, description="Service codes that errored / not permitted")
    truncated: bool = Field(False, description="True when the surfaced set was capped")
    region: str = Field("", description="Region the quotas were read from")
    live: bool = Field(..., description="True when sourced from real Service Quotas data")
    source: str = Field(..., description="'service-quotas' | 'unavailable-fallback'")
    note: Optional[str] = None


class GovernServiceQuotasService:
    """Read-through view of AI throttle/capacity Service Quotas."""

    def __init__(self, region: Optional[str] = None):
        # Service Quotas is a regional API; per the brief this source resolves
        # against the governed-resource region (NOT the Support/Health us-east-1
        # rule, which only applies to those two global clients).
        self.region = region or settings.GOVERN_AWS_REGION
        self._sq_client = None

    def _sq(self):
        """Service Quotas client, sharing the retry profile measured for this API.

        `config=` is load-bearing. Without it `aws_clients.client` applies
        `default_config()` — timeouts and a derived connection pool size since 2026-12-04,
        retry mode left at botocore's LEGACY default —
        and legacy mode has NO rule matching Service Quotas' `TooManyRequestsException`
        at HTTP 400, so throttles here were retried ZERO times. Imported rather than
        re-declared because this service reads the SAME API in the SAME region as
        `govern_capacity_service` and therefore competes for the same documented
        10 req/s `ListServiceQuotas` budget; two copies of a retry profile this
        load-bearing would drift. See that module's header for the measurement.
        """
        if self._sq_client is None:
            self._sq_client = aws_clients.client(
                "service-quotas", self.region, config=service_quotas_config()
            )
        return self._sq_client

    def get_ai_quotas(self) -> AiCapacityQuotasResponse:
        """AI throttle/TPM/RPM/concurrency quotas (cached ~5 min)."""
        key = f"service-quotas:ai:{self.region}"
        result, cached_at = get_or_load(
            key, _TTL, self._fetch_ai_quotas, should_cache=lambda r: r.live,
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

    def _fetch_ai_quotas(self) -> AiCapacityQuotasResponse:
        quotas: List[AiCapacityQuota] = []
        # Pre-truncation, per service. Named `matched_` because it is explicitly NOT the
        # breakdown of the surfaced list — conflating the two is the bug this response
        # shipped with.
        matched_by_service: dict = {}
        available: List[str] = []
        unavailable: List[str] = []

        for svc in AI_SERVICE_CODES:
            code = svc["code"]
            name = svc["name"]
            try:
                svc_count = 0
                # Collected per service, then committed to `quotas` only if the whole walk
                # succeeds. It used to append straight into `quotas`, so a throttle partway
                # through Bedrock's ~1000 quotas kept the pages already read AND put bedrock
                # in `services_unavailable` - the same service counted as both measured and
                # unmeasured, with a fragment of its quotas presented as its contribution.
                # A partial walk is not a measurement of a service.
                svc_quotas: List[AiCapacityQuota] = []
                paginator = self._sq().get_paginator("list_service_quotas")
                # PageSize is the whole rate-limit fix: botocore's default for this
                # operation returns only ~8 quotas per call, so this 3-service loop cost
                # ~290 HTTP requests against a documented 10 req/s ceiling. Measured
                # independently twice in this repo - govern_operations_service.py records
                # 135 pages/21.02s at the default vs 27 pages/4.88s at PageSize=100 for
                # bedrock, and govern_capacity_service.py records 281 -> 59 calls across
                # its five services.
                for page in paginator.paginate(
                    ServiceCode=code,
                    PaginationConfig={"PageSize": SERVICE_QUOTAS_PAGE_SIZE},
                ):
                    for q in page.get("Quotas", []):
                        quota_name = q.get("QuotaName", "") or ""
                        category = _categorize(quota_name)
                        if category is None:
                            continue  # not a throttle/capacity quota
                        usage_metric = q.get("UsageMetric") or {}
                        ns = usage_metric.get("MetricNamespace")
                        mn = usage_metric.get("MetricName")
                        # `float(q.get("Value", 0) or 0)` was here. Both halves of that
                        # expression turn an ABSENT Value into a measured-looking 0.0, and
                        # on this account 47 Bedrock provisioned-throughput rows report a
                        # genuine Value: 0.0 — so the defaulted zero was landing in the
                        # same bucket as 47 real ones with nothing to tell them apart.
                        # `is None` keeps the measured zeros and excludes the rest.
                        raw_value = q.get("Value")
                        svc_quotas.append(AiCapacityQuota(
                            service_code=code,
                            service_name=name,
                            quota_code=q.get("QuotaCode", ""),
                            # QuotaArn carries the account id and is deliberately
                            # never surfaced; mask the name defensively as well.
                            quota_name=mask_account_id(quota_name) or quota_name,
                            value=None if raw_value is None else float(raw_value),
                            unit=q.get("Unit", "None") or "None",
                            adjustable=bool(q.get("Adjustable", False)),
                            global_quota=bool(q.get("GlobalQuota", False)),
                            category=category,
                            usage_metric_namespace=ns,
                            usage_metric_name=mn,
                            has_usage_metric=bool(ns and mn),
                        ))
                        svc_count += 1
                # Committed only here, after the walk finished without raising.
                quotas.extend(svc_quotas)
                matched_by_service[code] = svc_count
                available.append(code)
            except (BotoCoreError, ClientError) as e:
                # `svc_quotas` is dropped on the floor with the exception, which is the
                # point: this service is UNAVAILABLE, so it contributes no rows at all
                # rather than however many pages happened to arrive first.
                logger.warning(
                    "ListServiceQuotas for %s in %s unavailable (%s); %d partial quota(s) "
                    "discarded rather than reported as this service's contribution.",
                    code, self.region,
                    (getattr(e, "response", {}) or {}).get("Error", {}).get("Code")
                    or type(e).__name__,
                    len(svc_quotas),
                )
                unavailable.append(code)
                continue

        total_matched = len(quotas)
        quotas.sort(key=_sort_key)
        truncated = total_matched > _MAX_QUOTAS
        if truncated:
            quotas = _fair_truncate(quotas, _MAX_QUOTAS)

        # Counted over the SURFACED rows, so every count in this response describes the
        # same list the caller receives. `matched_by_service` keeps the denominator.
        by_service: dict = {}
        for q in quotas:
            by_service[q.service_code] = by_service.get(q.service_code, 0) + 1
        adjustable_count = sum(1 for q in quotas if q.adjustable)
        with_usage = sum(1 for q in quotas if q.has_usage_metric)

        if not available:
            # Every service code errored — the source is unavailable/not permitted.
            return AiCapacityQuotasResponse(
                quotas=[], total=0, by_service={}, by_service_matched={}, total_matched=0,
                adjustable_count=0, with_usage_metric_count=0,
                services_available=[], services_unavailable=unavailable,
                truncated=False, region=self.region,
                live=False, source="unavailable-fallback",
                note=("Service Quotas unavailable or not permitted for "
                      f"{', '.join(unavailable)}. Grant servicequotas:ListServiceQuotas to view AI throttle quotas."),
            )

        if not quotas:
            # APIs answered but no throttle quotas matched — honest degrade.
            return AiCapacityQuotasResponse(
                quotas=[], total=0, by_service={},
                by_service_matched=matched_by_service, total_matched=total_matched,
                adjustable_count=0, with_usage_metric_count=0,
                services_available=available, services_unavailable=unavailable,
                truncated=False, region=self.region,
                live=False, source="service-quotas",
                note=("Service Quotas reachable but no AI throttle/TPM/RPM/concurrency "
                      f"quotas found in {self.region}."),
            )

        note_parts = [f"{len(quotas)} AI throttle quota(s) across {', '.join(available)} in {self.region}"]
        if truncated:
            note_parts.append(
                f"showing {len(quotas)} of {total_matched} matched, allocated evenly across "
                f"{len(available)} service(s) so none is dropped"
            )
        if unavailable:
            note_parts.append(f"{', '.join(unavailable)} unavailable")
        return AiCapacityQuotasResponse(
            quotas=quotas,
            total=len(quotas),
            by_service=by_service,
            by_service_matched=matched_by_service,
            total_matched=total_matched,
            adjustable_count=adjustable_count,
            with_usage_metric_count=with_usage,
            services_available=available,
            services_unavailable=unavailable,
            truncated=truncated,
            region=self.region,
            live=True,
            source="service-quotas",
            note=" · ".join(note_parts) + ".",
        )

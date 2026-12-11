"""Govern Invocation Safety — live runtime safety telemetry, read-through GET route.

Aggregates the account's Bedrock model-invocation logs (via CloudWatch Logs
Insights) into safety signals: guardrail-intervention rate, stop-reason mix,
token throughput, per-model breakdown, daily trend. Aggregates only — no raw
prompt/response content or caller identities.

Telemetry is aggregated across the governed-region set (core.region_config): each
region is queried independently and the per-region responses are summed into one
account-wide view. With a single governed region this is a pass-through.
"""

import logging
from typing import Dict, List, Tuple

from fastapi import APIRouter, Depends, Query

from core import aws_clients, region_scope
from core.multiregion import as_dict, live_region_count, merge_note, provenance, run_over_regions
from core.rbac import Role, require_role
from models.govern_invocation_safety import InvocationRecordsResponse, InvocationSafetyResponse
from services.govern_invocation_safety_service import GovernInvocationSafetyService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/invocation-safety", tags=["govern-invocation-safety"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_invocation_safety", region_scope.MULTI_REGION, prefix="/govern/invocation-safety")

# One service instance per region (preserves each region's internal TTL cache).


def _svc_for(region: str) -> GovernInvocationSafetyService:
    return aws_clients.process_cached(
        f"govern_invocation_safety:svc_for:{region}", lambda: GovernInvocationSafetyService(region=region)
    )


def _merge(results: List[Tuple[str, object]], days: int) -> InvocationSafetyResponse:
    total_calls = 0
    # Same treatment the token legs below already get, and for the same reason: these two
    # are the intervention numerator and denominator, and both are None in any region
    # whose log group does not carry `stopReason` (content delivery off). Summing them
    # from 0 would turn "no region could see interventions" into "no region had any".
    completion_calls: int | None = None
    guardrail_intervened: int | None = None
    intervention_regions = 0
    # Token sums stay None until a region actually reports one. `+= d.get(..., 0)`
    # was wrong in both directions: a region whose Logs Insights result omitted the
    # token column (an embedding-only log group) contributed a fabricated 0, and a
    # region that measured a genuine zero contributed the same value, so the merged
    # total could not say which it was. `tokens_regions` makes the merged number
    # readable as a FLOOR when only some regions answered.
    input_tokens: int | None = None
    output_tokens: int | None = None
    tokens_regions = 0
    stop_reasons: Dict[str, int] = {}
    by_model: Dict[str, dict] = {}
    trend: Dict[str, dict] = {}
    logging_enabled = False
    # ORed ACROSS REGIONS, exactly as `_merge_records` below does it. One region's
    # successful read makes the merged payload live; a region where the service is
    # disabled returns a well-formed `live=False` fallback and must not drag it down.
    any_region_live = False

    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        any_region_live = any_region_live or bool(d.get("live"))
        total_calls += d.get("total_calls", 0)
        r_cc, r_gi = d.get("completion_calls"), d.get("guardrail_intervened")
        if r_cc is not None or r_gi is not None:
            intervention_regions += 1
        if r_cc is not None:
            completion_calls = (completion_calls or 0) + r_cc
        if r_gi is not None:
            guardrail_intervened = (guardrail_intervened or 0) + r_gi
        r_in, r_out = d.get("input_tokens"), d.get("output_tokens")
        if r_in is not None or r_out is not None:
            tokens_regions += 1
        if r_in is not None:
            input_tokens = (input_tokens or 0) + r_in
        if r_out is not None:
            output_tokens = (output_tokens or 0) + r_out
        logging_enabled = logging_enabled or bool(d.get("logging_enabled"))

        for sr in d.get("stop_reasons") or []:
            reason = sr.get("reason")
            if not reason:
                continue
            stop_reasons[reason] = stop_reasons.get(reason, 0) + sr.get("count", 0)

        # `guardrail_intervened` stays None on a row until some region reports it, so a
        # per-model or per-day row merged only from content-free regions renders as
        # unmeasured rather than as a clean zero.
        for m in d.get("by_model") or []:
            mid = m.get("model_id")
            entry = by_model.setdefault(
                mid, {"model_id": mid, "calls": 0, "guardrail_intervened": None}
            )
            entry["calls"] += m.get("calls", 0)
            gi = m.get("guardrail_intervened")
            if gi is not None:
                entry["guardrail_intervened"] = (entry["guardrail_intervened"] or 0) + gi

        for p in d.get("trend") or []:
            date = p.get("date")
            entry = trend.setdefault(
                date, {"date": date, "calls": 0, "guardrail_intervened": None}
            )
            entry["calls"] += p.get("calls", 0)
            gi = p.get("guardrail_intervened")
            if gi is not None:
                entry["guardrail_intervened"] = (entry["guardrail_intervened"] or 0) + gi

    # Recompute the rate from summed numerator/denominator — never average per-region
    # rates. None when either leg is unmeasured or the denominator is zero: a 0.0% here
    # is an affirmative claim that no guardrail fired anywhere.
    if guardrail_intervened is None or not completion_calls:
        rate: float | None = None
    else:
        rate = round((guardrail_intervened / completion_calls * 100), 2)
    n_live = live_region_count(results)
    token_note = None
    if n_live and tokens_regions == 0:
        token_note = (
            f"No governed region reported a token count: the token totals are UNMEASURED, "
            f"not zero ({n_live} region(s) answered)."
        )
    elif tokens_regions < n_live:
        token_note = (
            f"Token totals cover {tokens_regions} of {n_live} answering region(s), so they "
            "are a FLOOR; the rest reported no token column at all."
        )

    # The same three-bucket disclosure for the intervention legs. Reported separately
    # from the token note because the two degrade for different reasons and a reader
    # needs to know which number is a floor and which is absent entirely.
    intervention_note = None
    if n_live and intervention_regions == 0:
        intervention_note = (
            f"No governed region could measure guardrail interventions: every answering "
            f"log group is missing `stopReason`, which lives in the invocation record's "
            f"output body and is absent when content delivery is off. The intervention "
            f"count and rate are UNMEASURED, not zero ({n_live} region(s) answered)."
        )
    elif intervention_regions < n_live:
        intervention_note = (
            f"Guardrail-intervention counts cover {intervention_regions} of {n_live} "
            "answering region(s), so they are a FLOOR; the rest log no `stopReason`."
        )

    # `content_bodies_logged` is only an unambiguous True/False when every answering
    # region agrees. A mixed estate is reported as None with the floor note above, since
    # one boolean cannot describe two regions configured differently.
    content_flags = {
        d.get("content_bodies_logged")
        for d in (as_dict(r) for _rg, r in results) if d
    }
    content_logged = content_flags.pop() if len(content_flags) == 1 else None

    return InvocationSafetyResponse(
        content_bodies_logged=content_logged,
        window_days=days,
        total_calls=total_calls,
        completion_calls=completion_calls,
        guardrail_intervened=guardrail_intervened,
        intervention_rate_pct=rate,
        stop_reasons=[{"reason": r, "count": c} for r, c in stop_reasons.items()],
        by_model=list(by_model.values()),
        trend=sorted(trend.values(), key=lambda x: x["date"]),
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        tokens_measured_regions=tokens_regions,
        log_group=None,  # Redacted: log group name can reveal internal naming
        logging_enabled=logging_enabled,
        # NOT `total_calls > 0`. A fan-out in which every region's query SUCCEEDED and
        # found no invocations published `live: False`, i.e. a measured zero reported as a
        # failed read -- and on this response that is indistinguishable from the real
        # failure arm, because `logging_enabled` is True and the regions read `reachable`
        # in both cases. `_merge_records` below has always ORed the per-region flag; the
        # two merges in one file disagreed.
        live=any_region_live,
        source=f"bedrock-invocation-logs ({n_live} region(s))",
        note=merge_note(
            results, " ".join(n for n in (token_note, intervention_note) if n) or None
        ),
        regions=provenance(results),
    )


def _merge_records(results: List[Tuple[str, object]], days: int, limit: int) -> InvocationRecordsResponse:
    """Combine per-region metadata rows into one timestamp-desc, limit-capped view.

    METADATA ONLY — the per-region records carry no prompt/response content, so the
    merge simply concatenates, sorts by time, and caps at the requested limit.
    """
    records: List[dict] = []
    logging_enabled = False
    truncated = False
    live = False

    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        logging_enabled = logging_enabled or bool(d.get("logging_enabled"))
        truncated = truncated or bool(d.get("truncated"))
        live = live or bool(d.get("live"))
        records.extend(d.get("records") or [])

    # Newest first across all regions, then cap at the requested limit.
    records.sort(key=lambda r: r.get("timestamp") or "", reverse=True)
    if len(records) > limit:
        records = records[:limit]
        truncated = True

    n_live = live_region_count(results)
    return InvocationRecordsResponse(
        window_days=days,
        records=records,
        count=len(records),
        truncated=truncated,
        log_group=None,  # Redacted: log group name can reveal internal naming
        logging_enabled=logging_enabled,
        live=live,
        # Not "mock" when nothing is live: the merged payload carries no records in that
        # case, so there is no illustrative data for the label to refer to. The specific
        # reason per region is already in `note` (merge_note) and `regions` (provenance).
        source=f"bedrock-invocation-logs ({n_live} region(s))" if live else "unavailable-fallback",
        note=merge_note(results),
        regions=provenance(results),
    )


@router.get("/telemetry", response_model=InvocationSafetyResponse)
def get_invocation_safety(days: int = Query(default=7, ge=1, le=30), _=Depends(require_role(Role.VIEWER))):
    """Live runtime safety telemetry from Bedrock invocation logs, aggregated across governed regions."""
    results = run_over_regions(lambda r: _svc_for(r).get_telemetry(days=days))
    return _merge(results, days)


@router.get("/invocations", response_model=InvocationRecordsResponse)
def get_invocation_records(
    days: int = Query(default=7, ge=1, le=30),
    limit: int = Query(default=100, ge=1, le=500),
    _=Depends(require_role(Role.VIEWER)),
):
    """Per-invocation METADATA rows (never prompt/response content) from Bedrock invocation logs.

    Aggregated across governed regions: each region is queried independently and the
    per-region rows are merged newest-first and capped at `limit`.
    """
    results = run_over_regions(lambda r: _svc_for(r).get_invocations(days=days, limit=limit))
    return _merge_records(results, days, limit)

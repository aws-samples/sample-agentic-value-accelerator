"""Govern Command Center aggregator — single endpoint for all dashboard data.

Reduces 15+ parallel API calls to 1 round-trip by batching all Command Center
data server-side. Each source is fetched in parallel with graceful fallback.
"""

import asyncio
import logging
from typing import Any, Dict

from fastapi import APIRouter, Depends

from core import aws_clients
from core import region_scope
from core import region_config
from core.config import settings
from core.rbac import Role, require_role
from core.ttl_cache import get_or_load

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/command-center", tags=["govern-command-center"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_command_center", region_scope.SINGLE_REGION, prefix="/govern/command-center")

# Built lazily, one per name, to avoid circular imports and import-time AWS work.
#
# Each builder is a separate function rather than an if/elif chain so the memo below can
# be keyed per name without re-deriving which branch to run.


def _build_security():
    from services.govern_security_service import GovernSecurityService
    return GovernSecurityService(region=settings.GOVERN_AWS_REGION)


def _build_models():
    from services.govern_models_service import GovernModelsService
    return GovernModelsService(region=settings.GOVERN_AWS_REGION)


def _build_posture():
    from services.govern_posture_service import GovernPostureService
    return GovernPostureService(region=settings.GOVERN_AWS_REGION)


def _build_risk_posture():
    from services.govern_risk_posture_service import GovernRiskPostureService
    return GovernRiskPostureService(region=settings.GOVERN_AWS_REGION)


def _build_trail():
    from services.govern_trail_service import GovernTrailService
    return GovernTrailService(region=settings.GOVERN_AWS_REGION)


def _build_evals():
    from services.govern_evals_service import GovernEvalsService
    return GovernEvalsService(region=settings.GOVERN_AWS_REGION)


def _build_invocation_safety():
    from services.govern_invocation_safety_service import GovernInvocationSafetyService
    return GovernInvocationSafetyService(region=settings.GOVERN_AWS_REGION)


def _build_cost():
    from services.govern_cost_service import GovernCostService
    # Cost Explorer and Budgets are single-endpoint services, so the
    # governed region is the wrong knob: it reads as a per-region cost view
    # that cannot exist. Pin it explicitly instead of relying on the fact
    # that GOVERN_AWS_REGION currently happens to be us-east-1.
    # spend_table_* is deliberately omitted: this instance never calls
    # get_by_use_case (only the /govern/cost route does). Do not add
    # spend_table_name here without also passing spend_table_region - it falls back
    # to `region`, i.e. the CE pin, which is the ResourceNotFoundException that
    # motivated splitting the field in the first place.
    return GovernCostService(
        region=region_config.resolve_service_region("ce", settings.GOVERN_AWS_REGION),
        govern_region=settings.GOVERN_AWS_REGION,
    )


def _build_agentcore():
    from services.govern_agentcore_service import GovernAgentCoreService
    return GovernAgentCoreService(region=settings.GOVERN_AWS_REGION)


def _build_developer_ai():
    from services.govern_developer_ai_service import GovernDeveloperAIService
    return GovernDeveloperAIService(region=settings.GOVERN_AWS_REGION)


_BUILDERS = {
    "security": _build_security,
    "models": _build_models,
    "posture": _build_posture,
    "risk_posture": _build_risk_posture,
    "trail": _build_trail,
    "evals": _build_evals,
    "invocation_safety": _build_invocation_safety,
    "cost": _build_cost,
    "agentcore": _build_agentcore,
    "developer_ai": _build_developer_ai,
}


def _get_service(name: str):
    """Lazy-load services to avoid import-time side effects.

    Memoised through `aws_clients.process_cached`, not a plain module-level dict. Eight
    of the ten services here RETAIN the boto3 client they build - `GovernCostService._client`,
    `GovernTrailService._ct`, `GovernEvalsService._bedrock` and so on - so a dict that
    outlives an assumed role keeps handing back a client holding the EXPIRED session, and
    the page starts failing with `ExpiredToken` about 50 minutes into a deployment that
    worked all along. `process_cached` keys the memo on the credential epoch, so a rotation
    is an ordinary cache miss. See `core.aws_clients.credential_epoch`.

    An unknown name still returns None rather than raising, unchanged: the aggregator
    treats a missing service as an unmeasured source, which is the honest answer, and
    making it an exception would take the whole dashboard down over one bad key.
    """
    build = _BUILDERS.get(name)
    if build is None:
        return None
    return aws_clients.process_cached(f"govern_command_center:service:{name}", build)


async def _fetch_with_fallback(name: str, fetcher, default: Any = None) -> Any:
    """Fetch data with graceful fallback on error."""
    try:
        return await asyncio.to_thread(fetcher)
    except Exception as e:
        logger.warning(f"Command center: {name} fetch failed: {e}")
        return default


def _get_aggregated_data() -> Dict[str, Any]:
    """Fetch all Command Center data in parallel, cache result."""
    import concurrent.futures

    results = {
        "security_posture": None,
        "runtime_metrics": None,
        "config_compliance": None,
        "risk_posture": None,
        "ai_callers": None,
        "eval_jobs": None,
        "invocation_safety": None,
        "cost_by_model": None,
        "budgets": None,
        "anomalies": None,
        "agent_metrics": None,
        "policy_eval": None,
        "live": False,
        "source": "aggregated",
    }

    def fetch_security():
        svc = _get_service("security")
        return svc.get_posture() if svc else None

    def fetch_runtime():
        svc = _get_service("models")
        return svc.get_runtime_metrics(days=7) if svc else None

    def fetch_config():
        svc = _get_service("posture")
        return svc.get_config_compliance() if svc else None

    def fetch_risk():
        # GovernRiskPostureService exposes get_posture(scan=...), not
        # get_security_hub_findings(). The old name raised AttributeError, which
        # _fetch_with_fallback swallowed, so risk_posture was permanently None and
        # never counted toward live_sources below despite Security Hub being live.
        svc = _get_service("risk_posture")
        return svc.get_posture(scan=200) if svc else None

    def fetch_callers():
        svc = _get_service("trail")
        return svc.get_ai_callers(hours=168) if svc else None

    def fetch_evals():
        svc = _get_service("evals")
        return svc.get_jobs(max_jobs=100) if svc else None

    def fetch_invocation_safety():
        svc = _get_service("invocation_safety")
        return svc.get_telemetry(days=7) if svc else None

    def fetch_cost():
        svc = _get_service("cost")
        return svc.get_by_model(months=3) if svc else None

    def fetch_budgets():
        svc = _get_service("cost")
        return svc.get_budgets() if svc else None

    def fetch_anomalies():
        svc = _get_service("cost")
        return svc.get_anomalies(days=60) if svc else None

    def fetch_agent_metrics():
        svc = _get_service("agentcore")
        return svc.get_agent_metrics(days=7) if svc else None

    def fetch_policy_eval():
        svc = _get_service("developer_ai")
        return svc.evaluate_policy("default", days=7) if svc else None

    # Run all fetches in parallel using ThreadPoolExecutor
    fetchers = {
        "security_posture": fetch_security,
        "runtime_metrics": fetch_runtime,
        "config_compliance": fetch_config,
        "risk_posture": fetch_risk,
        "ai_callers": fetch_callers,
        "eval_jobs": fetch_evals,
        "invocation_safety": fetch_invocation_safety,
        "cost_by_model": fetch_cost,
        "budgets": fetch_budgets,
        "anomalies": fetch_anomalies,
        "agent_metrics": fetch_agent_metrics,
        "policy_eval": fetch_policy_eval,
    }

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as executor:
        futures = {key: executor.submit(fn) for key, fn in fetchers.items()}
        for key, future in futures.items():
            try:
                result = future.result(timeout=30)
                if result is not None:
                    # Convert Pydantic models to dicts
                    if hasattr(result, "model_dump"):
                        results[key] = result.model_dump()
                    elif hasattr(result, "dict"):
                        results[key] = result.dict()
                    else:
                        results[key] = result
            except Exception as e:
                # Log the type, not just str(e): concurrent.futures.TimeoutError has an
                # empty message, so a cold-cache fetch exceeding the 30s budget used to
                # log "<key> failed: " with no cause, which is undiagnosable.
                logger.warning(
                    f"Command center aggregator: {key} failed: "
                    f"{type(e).__name__}: {e or '(no message)'}"
                )

    # ──────────── SOURCE CENSUS: a count OVER AN ATTEMPTED TOTAL ────────────
    #
    # `live_sources` used to be computed over a hardcoded FIVE of these twelve keys
    # (security_posture, runtime_metrics, risk_posture, ai_callers, invocation_safety),
    # with no denominator anywhere on the response and nothing in the field name or the
    # endpoint docstring to say which population it was over. Measured against the
    # governed region on 2026-10-23: all twelve sub-payloads reported `live: true` and
    # this field reported 5. The number was neither stale nor miscomputed - it was
    # counting a DIFFERENT POPULATION from the one a reader of "live_sources" on a
    # twelve-source envelope assumes, and "5" against an unstated denominator of 12 reads
    # as a two-thirds outage.
    #
    # There was no subset to defend. Each of the seven excluded sources
    # (config_compliance, eval_jobs, cost_by_model, budgets, anomalies, agent_metrics,
    # policy_eval) carries the same honest live/source/note triple as the five - verified
    # on the live response, where all twelve answered live.
    #
    # So the count now runs over `fetchers` itself rather than over a second,
    # hand-maintained key list. That list was its own hazard: it could fall out of step
    # with the fetchers, and did - see fetch_risk above, where risk_posture went
    # permanently uncounted for an unrelated reason and nobody noticed because the field
    # published no denominator to notice it against.
    #
    # `sources_total` is published alongside it because this codebase has twice settled
    # that a liveness figure over independent sources must be a COUNT OVER AN ATTEMPTED
    # TOTAL rather than a bare number: ConnectorCensus in
    # services/multicloud_connector_service.py ("1 of 6 connected" and "6 of 6 connected"
    # are the same boolean and very different facts) and
    # AgentCorePostureResponse.categories_measured / categories_total in
    # models/govern_agentcore.py. "5 live" and "5 of 12 live" are the same integer and
    # very different facts.
    #
    # `sources_unanswered` is NOT the complement of `live_sources`. A source that answered
    # `live: false` HAS been measured and reported no live data; a source whose fetch
    # raised or blew the 30s budget was never measured at all, and this aggregator swallows
    # that silently (results[key] is left at its initial None). Folding the two together
    # would turn "we did not look" into "there is nothing there", which is precisely the
    # distinction ConnectorCensus exists to preserve.
    sources_total = len(fetchers)
    sources_live = sum(
        1 for key in fetchers
        # `is True`, not truthiness: a payload missing the flag entirely makes no liveness
        # claim and must not be counted as one.
        if isinstance(results.get(key), dict) and results[key].get("live") is True
    )
    sources_unanswered = sum(1 for key in fetchers if results.get(key) is None)

    # A FLOOR, and the same floor as before: at least one source carries live data. It is
    # NOT a completeness claim - that is what the census above is for. Widening the
    # population can only make this True more often, and it fixes a real under-claim on
    # the way: a run in which only the cost and eval sources answered used to publish
    # live=False over seven live payloads, and `should_cache` then declined to cache a
    # perfectly good aggregate.
    results["live"] = sources_live > 0
    results["live_sources"] = sources_live
    results["sources_total"] = sources_total
    results["sources_unanswered"] = sources_unanswered

    # Stated in words on the response rather than left for a caller to derive from two
    # integers it may not read. Set by the LOADER, which is why the route below has to
    # merge its cache stamp onto this instead of assigning over it.
    if sources_live < sources_total:
        unread = f", and {sources_unanswered} never answered at all" if sources_unanswered else ""
        results["note"] = (
            f"{sources_live} of {sources_total} aggregated sources returned live data"
            f"{unread}. The envelope `live` flag is a floor; badge each panel on its own "
            f"sub-payload `live`."
        )

    return results


# SYNC ON PURPOSE - do NOT restore `async def` below.
#
# This handler awaits nothing. `_get_aggregated_data` is synchronous: it blocks on
# `future.result(timeout=30)` for each of twelve sources, so declared `async` it ran that
# wait ON the single event loop and starved every other request in the process. Same
# defect, same fix as /api/v1/agents/list (3abadea3) and /govern/controls/* in this module.
# Measured 2026-10-23 against the governed region: a warm aggregate blocks ~2.7s, and the
# worst case is the 30s per-source budget. `def` puts it in FastAPI's threadpool, where a
# slow boto3 walk blocks only its own worker.
@router.get("/data")
def get_command_center_data(
    _=Depends(require_role(Role.VIEWER)),
):
    """Get all Command Center dashboard data in a single call.

    Aggregates: security posture, runtime metrics, config compliance,
    risk posture, AI callers, eval jobs, invocation safety, cost data,
    budgets, anomalies, agent metrics, and policy evaluations.

    Each source is fetched in parallel with 30s timeout and graceful fallback.
    Result is cached for 60 seconds.

    Provenance fields, which are a CENSUS and not a bare count:
      - live: a FLOOR — at least one source returned live data. Never a completeness
        claim. Badge each panel on its own sub-payload `live` flag instead.
      - live_sources / sources_total: how many of the sources this aggregator ATTEMPTED
        returned live data, and how many it attempted. Always read as a pair:
        `live_sources` alone has no denominator, and until 2026-10-23 it was computed
        over a hardcoded five of the twelve and so reported 5 while all twelve were live.
      - sources_unanswered: sources that returned NOTHING (the fetch raised, or exceeded
        the 30s budget). Not the complement of `live_sources` — a source that answered
        `live: false` was measured and reported no data, which is a different fact from
        never having been asked.
      - note: the census in words, plus the cache-age stamp when served from cache.
    """
    data, cached_at = get_or_load(
        "command-center-data",
        ttl_seconds=60,
        loader=_get_aggregated_data,
        should_cache=lambda d: d.get("live", False),
    )

    # Cache metadata, MERGED onto a COPY rather than assigned onto the cached dict.
    #
    # Two bugs in the one line this replaces. `get_or_load` hands back the object the cache
    # still holds (see the immutability contract in core/ttl_cache.py), so
    # `data["note"] = ...` edited the cache entry in place — and it ASSIGNED, so it
    # overwrote whatever note the loader had set. With the source census above now
    # published in that field, assignment would have destroyed the only disclosure that
    # the envelope was partial, and destroyed it inside the cache, for the whole TTL.
    #
    # A shallow dict copy is enough: only this top-level scalar changes, and the twelve
    # sub-payloads are shared with the cache entry and are not touched here.
    if cached_at:
        import time
        age = int(time.time() - cached_at)
        if age > 2:
            stamp = f"Cached {age}s ago"
            note = data.get("note")
            data = {**data, "note": f"{note} · {stamp}" if note else stamp}

    return data

"""Govern Models — real Bedrock catalog + CloudWatch runtime metrics, and three writes.

**12 routes: 9 GET and 3 POST.** Counted by `grep -nE '^@router\\.(get|post|put|patch|
delete)'` over this file, 2026-11-12.

CORRECTED 2026-11-12. This docstring opened with "Read-through GET routes (no CRUD),
aggregated across the governed-region set", then described "these four routes" and said
"each one fans out with `run_over_regions`". All three clauses were false, and they were
false because the docstring described the file's four ORIGINAL merge routes and was never
widened as the file grew to twelve. Specifically: there are three POSTs, two of which write
to DynamoDB and one of which creates a CloudWatch alarm; there are twelve routes, not four;
and six of the twelve do not fan out at all.

THE THREE WRITES, none of which is a "read-through GET":

  POST /eol-alarms   :905   ADMIN      -> `cloudwatch:PutMetricAlarm`
                                          (`govern_models_service.py:1310`)
  POST /decommission :1085  OPERATOR   -> DynamoDB `put_item`
                                          (`govern_model_decommission_service.py:675`)
  POST /change       :1251  OPERATOR   -> DynamoDB `put_item`
                                          (`govern_model_change_service.py:1338`)

All three default to `apply=false` and return a PLAN in that arm; `/decommission` and
`/change` additionally require `confirm=true`. So each path is two capabilities, a free
plan and a state change, and a census that counts paths cannot tell them apart — see the
act-capability note below.

REGION HANDLING IS SPLIT 6/6, which is the clause most likely to mislead a reader, because
the original "each one" is still true of the six it was written about:

  fans out via `run_over_regions` (6)  catalog :602 · runtime-metrics :612 ·
                                       inference-profiles :619 · prompt-routers :626 ·
                                       continuity :652 · lifecycle-exposure :857
  single-region (6)                    onboarding (direct `settings.GOVERN_AWS_REGION`,
                                       :897-900) · eol-alarms :952 · decommissions :1075 ·
                                       decommission :1153 · changes :1246 · change :1337,
                                       the last five via `_primary_region()`

A write fans out to nothing on purpose: an alarm or a decommission record belongs in one
region, and performing it in every governed region would create N copies of one decision.

THE MERGE, which is correct as originally written and applies to the six fan-out routes
only. Every source behind them is a tier-2 governed read (per-region `bedrock:*` and
CloudWatch `AWS/Bedrock`). The merge is not a concatenation: Bedrock lists the same model
id, the same cross-region inference profile, and the same default prompt router in every
region that offers them, so a plain union would report one model several times and inflate
every total. Identity rules, one per route:

  catalog            -> dedupe by model_id, union capabilities, union regions
  runtime-metrics    -> sum counters by model_id, invocation-weight latency
  inference-profiles -> dedupe by profile id
  prompt-routers     -> dedupe by name (routers have no id)

Counters sum because each region's CloudWatch holds only the invocations made
through that region's endpoint. Catalog entries dedupe because availability is a
fact about a (model, region) pair, which the merged record keeps in
`available_regions` rather than discarding.

ONE KNOWN GAP IN THIS FILE, recorded rather than hidden: `GET /decommissions` (:1045) has
**no frontend caller**. Measured 2026-11-12 by grepping `platform/control_plane/frontend/
src/` for the path, for `ModelDecommissionRegister` and for `decommissionRegister` — zero
hits, and `api/client.ts` exposes only `plan` and `apply` against the singular
`/decommission`. The write is wired and the register that reports on it is not, which is
sharp because this route's own docstring calls it "THE REPORTING SURFACE".
"""

import logging
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request

from core import aws_clients, region_scope
from core.config import settings
from core.model_id import canonical_model_id
from services.govern_model_gate_policy_service import effective_gate_thresholds
from models.govern_model_change import (
    MANUALLY_RECORDABLE_CHANGE_TYPES,
    ModelChangeLog,
    ModelChangeRequest,
    ModelChangeResult,
    ModelChangeType,
)
from models.govern_model_decommission import (
    ModelDecommissionRegister,
    ModelDecommissionRequest,
    ModelDecommissionResult,
)
from models.govern_model_onboarding import ModelOnboardingResponse
from services.govern_model_change_service import (
    GovernModelChangeService,
    change_id_for,
    snapshot_from_spine,
)
from services.govern_model_decommission_service import (
    GovernModelDecommissionService,
    decision_id_for,
)
from services.govern_model_onboarding_service import GovernModelOnboardingService
from core.multiregion import as_dict, is_live, live_region_count, merge_note, provenance, run_over_regions
from core.rbac import Role, audit_actor, require_role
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
from services.govern_models_service import GovernModelsService, continuity_evidence

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/models", tags=["govern-models"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_models", region_scope.MULTI_REGION, prefix="/govern/models")

# One service instance per region (preserves each region's internal TTL cache).

Results = List[Tuple[str, object]]


def _svc_for(region: str) -> GovernModelsService:
    return aws_clients.process_cached(
        f"govern_models:svc_for:{region}", lambda: GovernModelsService(region=region)
    )


def _union(*lists) -> List[str]:
    """Sorted union of string lists, skipping empties."""
    out = set()
    for lst in lists:
        out.update(lst or [])
    return sorted(out)


def _any_live(results: Results) -> bool:
    """live=True when at least one governed region measured something.

    Paired with `regions` on the response: `live` says the aggregate rests on real
    data somewhere, `regions.degraded` says where it does not.
    """
    return any(is_live(resp) for _r, resp in results)


# --- catalog ---------------------------------------------------------------


def _lifecycle_severity(status: Optional[str]) -> int:
    """Rank a lifecycle status as a deprecation RISK, so the merge can take the worst.

    Three ranks, not two, and that is the point:

        0  ACTIVE          AWS measured it and said it is current
        1  None            AWS published no lifecycle block - UNKNOWN, not current
        2  anything else   LEGACY, or a future status this code has not seen

    The previous merge wrote `(m.get("lifecycle") or "ACTIVE") != "ACTIVE"`, which
    silently ranked None EQUAL to ACTIVE - so a region that said nothing could not
    displace a region that said ACTIVE, and the merged row read as a clean bill of
    health. That is the `or 0` failure mode CLAUDE.md records as wrong in both
    directions, applied to a string. An unseen future status ranks WORST rather than
    being ignored, because the alternative is treating a new deprecation state as fine.
    """
    if status is None:
        return 1
    return 0 if status.strip().upper() == "ACTIVE" else 2


def _merge_catalog(results: Results) -> FoundationModelCatalog:
    """One row per model id, with the regions it is actually available in.

    Capability fields (modalities, inference types, streaming) union across regions:
    the merged catalog answers "what can this model do somewhere in the governed
    set". `lifecycle` is the deliberate exception and takes the *worst* value seen -
    it is a deprecation risk signal, not a capability, and a model that is LEGACY in
    one governed region needs to surface as LEGACY rather than be masked by a region
    that still reports it ACTIVE.
    """
    by_id: Dict[str, dict] = {}
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        for m in d.get("models") or []:
            mid = m.get("model_id") or ""
            if not mid:
                continue
            entry = by_id.get(mid)
            if entry is None:
                # First sighting: copy verbatim so a single-region response keeps
                # AWS's own list ordering rather than being re-sorted for no reason.
                by_id[mid] = dict(m)
                continue
            for key in ("input_modalities", "output_modalities", "inference_types", "available_regions"):
                entry[key] = _union(entry.get(key), m.get(key))
            entry["streaming"] = bool(entry.get("streaming")) or bool(m.get("streaming"))
            if _lifecycle_severity(m.get("lifecycle")) > _lifecycle_severity(entry.get("lifecycle")):
                entry["lifecycle"] = m.get("lifecycle")

    models = [FoundationModel(**m) for m in by_id.values()]
    models.sort(key=lambda m: (m.provider.lower(), m.name.lower()))
    n_live = live_region_count(results)
    return FoundationModelCatalog(
        models=models,
        total=len(models),
        providers=sorted({m.provider for m in models if m.provider}),
        active=sum(1 for m in models if m.lifecycle == "ACTIVE"),
        lifecycle_unreported=sum(1 for m in models if m.lifecycle is None),
        live=_any_live(results),
        source=f"bedrock-list-foundation-models ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


# --- runtime metrics -------------------------------------------------------

_SUMMED_METRIC_FIELDS = (
    "input_tokens",
    "output_tokens",
)

# Summed like the fields above, but Optional: None means the metric was not published
# in that region, which must not collapse to 0. Summing `int(x or 0)` across regions
# would turn "no region measured this" into a measured zero and assert a 0% cache hit
# rate nobody observed. A model is cache-measured if ANY region measured it.
#
# `client_errors` and `server_errors` MOVED HERE 2026-11-02, and the reason is the whole
# point: the service was fixed to report them as None when no error series exists, and
# this merge then summed them back to 0 via `int(m.get(k) or 0)`. So the endpoint kept
# publishing a perfect 0.00% error rate for every model while the service underneath had
# stopped claiming it -- the fix was live only on /govern/command-center, which returns
# the raw service response. Measured in us-east-1: InvocationClientErrors,
# InvocationServerErrors and InvocationThrottles are absent from the AWS/Bedrock
# namespace ENTIRELY, so a 0% error rate here was never measured at all, and 0% is the
# most flattering value an error rate can take.
_OPTIONAL_SUMMED_METRIC_FIELDS = (
    "cache_read_tokens",
    "cache_write_tokens",
    "client_errors",
    "server_errors",
)


def _merge_runtime_metrics(results: Results, days: int) -> ModelMetricsResponse:
    """Sum per-model counters across regions; invocation-weight the latencies.

    Latency is the only field that cannot be added, and averaging the per-region
    averages would let a region that served 10 calls move the mean as much as one
    that served 10,000. Each region contributes `avg_latency_ms * invocations`, and
    only when it recorded both - a region with no traffic has no latency to report,
    so its 0.0 must not enter the denominator.
    """
    agg: Dict[str, dict] = {}
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        for m in d.get("by_model") or []:
            mid = m.get("model_id") or ""
            if not mid:
                continue
            b = agg.get(mid)
            if b is None:
                b = agg[mid] = {
                    "invocations": 0,
                    "lat_weighted": 0.0,
                    "lat_inv": 0,
                    "active_regions": [],
                    **{k: 0 for k in _SUMMED_METRIC_FIELDS},
                    # None until some region reports a real value.
                    **{k: None for k in _OPTIONAL_SUMMED_METRIC_FIELDS},
                }
            inv = int(m.get("invocations") or 0)
            b["invocations"] += inv
            for k in _SUMMED_METRIC_FIELDS:
                b[k] += int(m.get(k) or 0)
            for k in _OPTIONAL_SUMMED_METRIC_FIELDS:
                v = m.get(k)
                if v is None:
                    continue  # this region did not measure it; leave the running value alone
                b[k] = int(v) if b[k] is None else b[k] + int(v)
            lat = float(m.get("avg_latency_ms") or 0.0)
            if inv > 0 and lat > 0:
                b["lat_weighted"] += lat * inv
                b["lat_inv"] += inv
            b["active_regions"] = _union(b["active_regions"], m.get("active_regions"))

    by_model: List[ModelRuntimeMetrics] = []
    total_inv = 0
    # None until some region measures an error series. Starting at 0 would make the
    # fleet rate a measured zero in an account where the metric does not exist.
    total_err = None
    fleet_lat_weighted = 0.0
    fleet_lat_inv = 0
    for mid, b in agg.items():
        inv = b["invocations"]
        # `errs` is None when NEITHER error series was measured in any region, and a
        # FLOOR when only one was. `a + b` would raise on a None, and `(a or 0)+(b or 0)`
        # would reinstate the fabricated zero this fix exists to remove -- so sum only
        # the legs that answered, and keep None when none did.
        err_legs = [b["client_errors"], b["server_errors"]]
        measured_legs = [v for v in err_legs if v is not None]
        errs = sum(measured_legs) if measured_legs else None
        lat = round(b["lat_weighted"] / b["lat_inv"], 1) if b["lat_inv"] > 0 else 0.0
        by_model.append(ModelRuntimeMetrics(
            model_id=mid,
            invocations=inv,
            avg_latency_ms=lat,
            client_errors=b["client_errors"],
            server_errors=b["server_errors"],
            input_tokens=b["input_tokens"],
            output_tokens=b["output_tokens"],
            cache_read_tokens=b["cache_read_tokens"],
            cache_write_tokens=b["cache_write_tokens"],
            # None when the error series were never measured, and None when there is no
            # denominator -- a rate over zero invocations is undefined, not 0%. The old
            # `else 0.0` asserted a perfect error rate for every idle model.
            error_rate_pct=(
                round((errs / inv * 100), 2) if (errs is not None and inv > 0) else None
            ),
            active_regions=b["active_regions"],
        ))
        total_inv += inv
        if errs is not None:
            total_err = (total_err or 0) + errs
        fleet_lat_weighted += b["lat_weighted"]
        fleet_lat_inv += b["lat_inv"]

    by_model.sort(key=lambda m: m.invocations, reverse=True)
    n_live = live_region_count(results)
    return ModelMetricsResponse(
        by_model=by_model,
        total_invocations=total_inv,
        # Weighted over invocations that actually reported a latency, so models with
        # traffic but no latency datapoint cannot dilute the fleet mean toward zero.
        avg_latency_ms=round(fleet_lat_weighted / fleet_lat_inv, 1) if fleet_lat_inv > 0 else 0.0,
        fleet_error_rate_pct=(
            round(total_err / total_inv * 100, 2)
            if (total_err is not None and total_inv > 0) else None
        ),
        window_days=days,
        live=_any_live(results),
        source=f"cloudwatch-aws-bedrock ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


# --- inference profiles ----------------------------------------------------


def _merge_inference_profiles(results: Results) -> InferenceProfilesResponse:
    """Dedupe by profile id; keep both region senses distinct.

    `regions` is where a profile routes traffic to and comes straight from AWS;
    `available_regions` is which governed regions listed the profile. A system-defined
    `us.*` profile appears in every us-* region with an identical routing set, so
    unioning the two fields is right and summing `total` would not be.
    """
    by_id: Dict[str, dict] = {}
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        for p in d.get("profiles") or []:
            pid = p.get("id") or ""
            if not pid:
                continue
            entry = by_id.get(pid)
            if entry is None:
                by_id[pid] = dict(p)
                continue
            entry["regions"] = _union(entry.get("regions"), p.get("regions"))
            entry["available_regions"] = _union(entry.get("available_regions"), p.get("available_regions"))
            entry["model_count"] = max(entry.get("model_count") or 0, p.get("model_count") or 0)

    profiles = [InferenceProfile(**p) for p in by_id.values()]
    profiles.sort(key=lambda p: (p.type, p.name.lower()))
    n_live = live_region_count(results)
    return InferenceProfilesResponse(
        profiles=profiles,
        total=len(profiles),
        system_defined=sum(1 for p in profiles if p.type == "SYSTEM_DEFINED"),
        application_defined=sum(1 for p in profiles if p.type == "APPLICATION_DEFINED"),
        live=_any_live(results),
        source=f"bedrock-list-inference-profiles ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


# --- prompt routers --------------------------------------------------------


def _merge_prompt_routers(results: Results) -> PromptRoutersResponse:
    """Dedupe by router name — ListPromptRouters exposes no id, and AWS default
    routers carry the same name in every region that offers them."""
    by_name: Dict[str, dict] = {}
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        for r in d.get("routers") or []:
            name = r.get("name") or ""
            if not name:
                continue
            entry = by_name.get(name)
            if entry is None:
                by_name[name] = dict(r)
                continue
            entry["available_regions"] = _union(entry.get("available_regions"), r.get("available_regions"))
            entry["model_count"] = max(entry.get("model_count") or 0, r.get("model_count") or 0)
            # Unioned like the other list fields: a router's routed set is identical in
            # every region that offers it today, but keeping the first region's copy
            # would silently under-report if that ever stopped being true — and this
            # field decides whether a fallback counts as cross-vendor.
            entry["routed_vendors"] = _union(entry.get("routed_vendors"), r.get("routed_vendors"))

    routers = [PromptRouter(**r) for r in by_name.values()]
    routers.sort(key=lambda r: r.name.lower())
    n_live = live_region_count(results)
    return PromptRoutersResponse(
        routers=routers,
        total=len(routers),
        live=_any_live(results),
        source=f"bedrock-list-prompt-routers ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


# --- continuity (HKMA ART R.5.2) -------------------------------------------


def _merge_continuity(results: Results) -> ModelContinuityResponse:
    """Merge the three continuity limbs across governed regions.

    The identity rules match the sibling merges above, and for the same reason: a
    system-defined profile, a default router and a model id each appear in every
    region that offers them, so summing would inflate every total.

      serving          -> dedupe profiles by id, MAX region fan-out per id
      failover         -> dedupe routers by name
      substitutability -> dedupe models by model id, WORST lifecycle wins

    `max()` is the right merge for a profile's fan-out because the region set is a
    fact about the profile, not about the region that listed it; two regions
    reporting the same profile report the same targets.

    A limb is `measured` if ANY region measured it, and the counts are recomputed
    from the deduped rows rather than added — adding them is the bug this function
    exists to avoid.
    """
    # --- serving -----------------------------------------------------------
    serving_measured = False
    prof_by_id: Dict[str, dict] = {}
    serving_notes: List[str] = []
    # --- failover ----------------------------------------------------------
    failover_measured = False
    router_by_name: Dict[str, dict] = {}
    failover_notes: List[str] = []
    # --- substitutability --------------------------------------------------
    subst_measured = False
    risk_by_model: Dict[str, dict] = {}
    subst_notes: List[str] = []
    models_total = active = legacy = unreported = dated = None

    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue

        s = d.get("serving") or {}
        if s.get("measured"):
            serving_measured = True
            if s.get("note"):
                serving_notes.append(s["note"])
            for p in s.get("profiles") or []:
                pid = p.get("id") or ""
                if not pid:
                    continue
                prev = prof_by_id.get(pid)
                if prev is None:
                    prof_by_id[pid] = dict(p)
                    continue
                # An unmeasurable fan-out stays unmeasurable; it must not be
                # overwritten by another region's "1".
                if not p.get("fanout_measurable") or not prev.get("fanout_measurable"):
                    prev["fanout_measurable"] = False
                    prev["region_count"] = None
                    prev["regions"] = []
                    continue
                prev["regions"] = _union(prev.get("regions"), p.get("regions"))
                prev["region_count"] = len(prev["regions"])

        f = d.get("failover") or {}
        if f.get("measured"):
            failover_measured = True
            if f.get("note"):
                failover_notes.append(f["note"])
            for r in f.get("routers") or []:
                name = r.get("name") or ""
                if name and name not in router_by_name:
                    router_by_name[name] = dict(r)

        sub = d.get("substitutability") or {}
        if sub.get("measured"):
            subst_measured = True
            if sub.get("note"):
                subst_notes.append(sub["note"])
            # Scalars take the MAX across regions rather than a sum: the catalog is
            # deduped by id, so the largest regional catalog is the floor for the
            # merged one. Counted, never defaulted — None stays None.
            models_total = _max_opt(models_total, sub.get("models_total"))
            active = _max_opt(active, sub.get("active"))
            legacy = _max_opt(legacy, sub.get("legacy"))
            unreported = _max_opt(unreported, sub.get("lifecycle_unreported"))
            dated = _max_opt(dated, sub.get("with_end_of_life_date"))
            for m in sub.get("at_risk") or []:
                mid = m.get("model_id") or ""
                if not mid:
                    continue
                prev = risk_by_model.get(mid)
                # Worst lifecycle wins, mirroring _merge_catalog: a model LEGACY in one
                # governed region must not be masked by a region still calling it ACTIVE.
                if prev is None or (prev.get("status") == "ACTIVE" and m.get("status") != "ACTIVE"):
                    risk_by_model[mid] = dict(m)

    # Recompute serving counts from the deduped rows.
    prof_rows = [ProfileFanout(**p) for p in prof_by_id.values()]
    prof_rows.sort(key=lambda p: (p.type, p.id))
    # One implementation of the bucket arithmetic, shared with the single-region
    # service path. `(p.region_count or 0) <= 1` used to live here and counted an
    # UNMEASURED fan-out as single-region — publishing "no redundancy" from an
    # absence. See serving_fanout_buckets.
    multi, single, undetermined, max_fanout = serving_fanout_buckets(prof_rows)
    floor_note = serving_fanout_floor_note(multi, single, undetermined, len(prof_rows))
    if floor_note:
        serving_notes.append(floor_note)
    serving = ServingContinuity(
        measured=serving_measured,
        profiles_total=len(prof_rows) if serving_measured else None,
        multi_region_profiles=multi if serving_measured else None,
        single_region_profiles=single if serving_measured else None,
        unmeasurable_profiles=undetermined if serving_measured else None,
        max_region_fanout=max_fanout if serving_measured else None,
        profiles=prof_rows,
        note=" · ".join(dict.fromkeys(serving_notes)) or None,
    )

    router_rows = [RouterFallback(**r) for r in router_by_name.values()]
    router_rows.sort(key=lambda r: r.name.lower())
    classified = [r for r in router_rows if r.cross_vendor is not None]
    failover = FailoverContinuity(
        measured=failover_measured,
        routers_total=len(router_rows) if failover_measured else None,
        routers_with_fallback=sum(1 for r in router_rows if r.fallback_model) if failover_measured else None,
        cross_vendor_fallback_routers=sum(1 for r in classified if r.cross_vendor) if failover_measured else None,
        same_vendor_fallback_routers=sum(1 for r in classified if not r.cross_vendor) if failover_measured else None,
        routers=router_rows,
        note=" · ".join(dict.fromkeys(failover_notes)) or None,
    )

    risk_rows = [ModelLifecycleRisk(**m) for m in risk_by_model.values()]
    risk_rows.sort(key=lambda m: (m.end_of_life_at or "9999", m.model_id))
    soonest = next((m.end_of_life_at for m in risk_rows if m.end_of_life_at), None)
    substitutability = SubstitutabilityContinuity(
        measured=subst_measured,
        models_total=models_total,
        active=active,
        legacy=legacy,
        lifecycle_unreported=unreported,
        with_end_of_life_date=dated,
        soonest_end_of_life_at=soonest,
        at_risk=risk_rows,
        note=" · ".join(dict.fromkeys(subst_notes)) or None,
    )

    limbs = [serving, failover, substitutability]
    measured_count = sum(1 for limb in limbs if limb.measured)
    establishes, does_not = continuity_evidence(serving, failover, substitutability)
    n_live = live_region_count(results)
    return ModelContinuityResponse(
        limbs_measured=measured_count,
        serving=serving,
        failover=failover,
        substitutability=substitutability,
        exit_strategy=ExitContinuity(),
        establishes=establishes,
        does_not_establish=does_not,
        live=measured_count > 0,
        source=(
            "bedrock-list-inference-profiles + bedrock-list-prompt-routers + "
            f"bedrock-list-foundation-models ({n_live} region(s))"
        ),
        note=merge_note(results),
        regions=provenance(results),
    )


def _max_opt(current: Optional[int], incoming) -> Optional[int]:
    """max() that treats None as "not measured", never as 0.

    `max(None, 0)` raises and `max(0, None)` raises, but worse, coercing None to 0
    would let an unmeasured region publish a measured zero. None only ever loses to
    a real number; two Nones stay None.
    """
    if incoming is None:
        return current
    return int(incoming) if current is None else max(current, int(incoming))


# --- routes ----------------------------------------------------------------


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/catalog", response_model=FoundationModelCatalog)
def get_catalog(provider: Optional[str] = Query(default=None, description="Filter by provider name, e.g. 'Anthropic'"), _=Depends(require_role(Role.VIEWER))):
    """Real Bedrock foundation-model catalog (bedrock:ListFoundationModels).

    Aggregated across governed regions and deduped by model id; each model carries
    the regions whose catalog lists it, because on-demand availability differs per
    region and a merged row must not imply account-wide availability.
    """
    results = run_over_regions(lambda r: _svc_for(r).get_catalog(provider=provider))
    return _merge_catalog(results)


@router.get("/runtime-metrics", response_model=ModelMetricsResponse)
def get_runtime_metrics(days: int = Query(default=7, ge=1, le=30, description="Trailing window in days"), _=Depends(require_role(Role.VIEWER))):
    """Per-model runtime health from CloudWatch AWS/Bedrock (invocations, latency, errors, tokens).

    Counters sum across governed regions; latencies are invocation-weighted.
    """
    results = run_over_regions(lambda r: _svc_for(r).get_runtime_metrics(days=days))
    return _merge_runtime_metrics(results, days)


@router.get("/inference-profiles", response_model=InferenceProfilesResponse)
def get_inference_profiles(_=Depends(require_role(Role.VIEWER))):
    """Real Bedrock inference profiles (bedrock:ListInferenceProfiles) — cross-region + application-defined routing."""
    results = run_over_regions(lambda r: _svc_for(r).get_inference_profiles())
    return _merge_inference_profiles(results)


@router.get("/prompt-routers", response_model=PromptRoutersResponse)
def get_prompt_routers(_=Depends(require_role(Role.VIEWER))):
    """Real Bedrock intelligent prompt routers (bedrock:ListPromptRouters)."""
    results = run_over_regions(lambda r: _svc_for(r).get_prompt_routers())
    return _merge_prompt_routers(results)


# Sync `def`, not `async def`. The handler body is blocking boto3, and an `async def`
# doing sync boto3 occupies the single event loop for the whole call — a measured case
# on this backend took a 52.7s POST and pushed /ping to a timeout. FastAPI runs a sync
# handler in its threadpool instead. (The four routes above predate the rule.)
@router.get("/continuity", response_model=ModelContinuityResponse)
def get_model_continuity(_=Depends(require_role(Role.VIEWER))):
    """AI service continuity for HKMA ART R.5.2 — the three limbs AWS can measure.

    R.5.2 requires concentration, continuity, substitutability AND exit to be assessed.
    ConcentrationRiskCard answers the first. This answers the next two and a half:

      serving          bedrock:ListInferenceProfiles — multi-region model serving
      failover         bedrock:ListPromptRouters     — declared fallback models
      substitutability bedrock:ListFoundationModels  — LEGACY status + end-of-life dates
      exit             NOT MEASURABLE — contractual, no AWS API expresses it

    `limbs_measured` is the honest headline and is never 4. Every count is Optional and
    an unanswered read returns None, so a failed read can never be read as a measured
    zero. `establishes` / `does_not_establish` ship with the numbers because the gap
    between "a profile spans two regions" and "failover has been tested" is precisely
    where an attestable label gets over-claimed.
    """
    results = run_over_regions(lambda r: _svc_for(r).get_model_continuity())
    return _merge_continuity(results)


# --- deprecated-model exposure, and the one act this module owns ------------


def _primary_region() -> str:
    """Primary governed region, for the endpoints that must act in exactly one.

    An alarm lives in the region whose metrics it watches, so an alarm planner cannot be
    fanned out and merged the way a read can - the same logical plan in three regions is
    three different sets of alarms, and a merged response could not say which region each
    name belongs to. The exposure READ fans out; the alarm WRITE does not.
    """
    from core.region_config import get_governed_regions

    regions = get_governed_regions()
    return regions[0] if regions else "us-east-1"


def _merge_lifecycle_exposure(results: Results) -> LifecycleExposureResponse:
    """Merge deprecated-model exposure across governed regions.

    DEDUPE BY THE METRIC DIMENSION, and take the WORST lifecycle, for the same reasons as
    `_merge_catalog`: the same model is invoked in several regions and summing would
    inflate every count, while a model LEGACY in one region must not be masked by a region
    that still reports it ACTIVE.

    A row is promoted to the exposure bucket if ANY region found it at risk. The buckets
    are recomputed from the deduped rows rather than concatenated - concatenating is the
    bug this function exists to avoid, and it is the one `_merge_continuity` already warns
    about two hundred lines above.

    THE FIVE METHOD FIELDS MUST BE CARRIED, and until 2026-11-03 this function dropped all
    five. `govern_models_service.py:1209-1213` sets `usage_predicate`,
    `usage_window_hours`, `usage_source`, `usage_truncated` and
    `unattributed_invocations`; this merge rebuilt the response without them, so every one
    arrived on the wire as its default. Measured before the fix: all four Optionals null
    and `usage_truncated` False, on a response whose own `note` string read "1
    invocation(s) carried no usable modelId" - the value existed, was narrated in prose,
    and was absent from the field a consumer would read.

    That is not cosmetic. `models/govern_models.py:813` exists to say that
    `usage_predicate` is how a reader tells "exposure 0 means nothing deprecated was
    invoked" apart from "exposure 0 means we did not look". Null it, and
    `exposure_count: 0` becomes unreadable in exactly the flattering direction. And
    `usage_truncated` defaulting to False is worse than null: a truncated read published a
    confident "not truncated".

    Third instance of this shape in this file's module - `_merge_leaderboard` dropped
    `groups`/`unclassified_metrics` the same way. When adding a field to a per-region
    response, the merge is the second place it has to go.

    HOW EACH ONE MERGES, since they are not all the same:
      * predicate / window  - constants shared by every region, so first non-None wins and
                              a disagreement would be a bug elsewhere.
      * source              - per-region text; joined over the regions that answered so the
                              reader can see it is a multi-region claim.
      * truncated           - ANY region truncated => True. The conservative direction: a
                              partial read must not be published as complete.
      * unattributed        - SUMMED, because each region counts its own unattributed
                              invocations. Stays None when NO region measured it, so the
                              floor caveat is absent rather than fabricated as 0.
    """
    rows_by_dim: Dict[str, dict] = {}
    deprecated_by_id: Dict[str, dict] = {}
    catalog_total = 0
    any_live = False
    usage_predicate: Optional[str] = None
    usage_window_hours: Optional[int] = None
    usage_sources: List[str] = []
    usage_truncated = False
    unattributed: Optional[int] = None

    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        if d.get("live"):
            any_live = True

        if usage_predicate is None and d.get("usage_predicate"):
            usage_predicate = d["usage_predicate"]
        if usage_window_hours is None and d.get("usage_window_hours") is not None:
            usage_window_hours = int(d["usage_window_hours"])
        src = d.get("usage_source")
        if src and src not in usage_sources:
            usage_sources.append(src)
        if d.get("usage_truncated"):
            usage_truncated = True
        # `is not None` and not `or 0`: a region that measured zero unattributed
        # invocations is a different statement from a region that did not measure.
        if d.get("unattributed_invocations") is not None:
            unattributed = (unattributed or 0) + int(d["unattributed_invocations"])
        # MAX, not sum: the catalog is deduped by id, so the largest regional catalog is
        # the floor for the merged one.
        catalog_total = max(catalog_total, int(d.get("catalog_total") or 0))

        for bucket in (
            "at_risk_in_use", "active_in_use", "unresolved_in_use",
            "lifecycle_unreported_in_use",
        ):
            for r in d.get(bucket) or []:
                dim = r.get("metric_model_id") or ""
                if not dim:
                    continue
                prev = rows_by_dim.get(dim)
                if prev is None or _lifecycle_severity(r.get("status")) > _lifecycle_severity(
                    prev.get("status")
                ):
                    rows_by_dim[dim] = dict(r)

        for m in d.get("at_risk_available") or []:
            mid = m.get("model_id") or ""
            if mid and mid not in deprecated_by_id:
                deprecated_by_id[mid] = dict(m)

    def _bucket_of(row: dict) -> str:
        if row.get("resolution") == "unresolved":
            return "unresolved_in_use"
        if row.get("status") is None:
            return "lifecycle_unreported_in_use"
        return (
            "at_risk_in_use"
            if row["status"].strip().upper() != "ACTIVE"
            else "active_in_use"
        )

    buckets: Dict[str, List[LifecycleExposureRow]] = {
        "at_risk_in_use": [], "active_in_use": [],
        "unresolved_in_use": [], "lifecycle_unreported_in_use": [],
    }
    for dim in sorted(rows_by_dim):
        row = rows_by_dim[dim]
        buckets[_bucket_of(row)].append(LifecycleExposureRow(**row))

    in_use = set(rows_by_dim)
    available = [
        DeprecatedModelRow(**deprecated_by_id[mid])
        for mid in sorted(deprecated_by_id)
        # A model invoked in ANY region is not "available but unused" anywhere.
        if not any(
            r.get("catalog_model_id") == mid for r in rows_by_dim.values()
        ) and mid not in in_use
    ]

    n_live = live_region_count(results)
    exposed = len(buckets["at_risk_in_use"])
    return LifecycleExposureResponse(
        at_risk_in_use=buckets["at_risk_in_use"],
        at_risk_available=available,
        active_in_use=buckets["active_in_use"],
        unresolved_in_use=buckets["unresolved_in_use"],
        lifecycle_unreported_in_use=buckets["lifecycle_unreported_in_use"],
        exposure_count=exposed,
        catalog_total=catalog_total,
        invoked_total=len(rows_by_dim),
        usage_predicate=usage_predicate,
        usage_window_hours=usage_window_hours,
        usage_source=" + ".join(usage_sources) if usage_sources else None,
        usage_truncated=usage_truncated,
        unattributed_invocations=unattributed,
        live=any_live,
        # DERIVED from the usage source, not hardcoded. This string read
        # "cloudwatch-list-metrics" until 2026-11-03, while `usage_source` on the SAME
        # response read "cloudwatch-logs-insights:/aws/bedrock/model-invocations" -- the
        # response contradicted itself about which detector produced its own numbers.
        #
        # That contradiction is not trivia: the service moved off `cloudwatch:ListMetrics`
        # precisely BECAUSE its ~14-day horizon reported 5 invoked models and 0 exposed,
        # when the 720h log read sees 9 invoked and 1 exposed (`claude-sonnet-4-5`, LEGACY,
        # 161 invocations). `usage_predicate` says so in as many words. A `source` naming
        # the superseded detector is what let that stale all-clear keep looking current.
        source=(
            "bedrock-list-foundation-models + "
            + (usage_sources[0] if usage_sources else "usage-source-unstated")
            + f" ({n_live} region(s))"
        ),
        note=merge_note(results),
        regions=provenance(results),
    )


@router.get("/lifecycle-exposure", response_model=LifecycleExposureResponse)
def get_lifecycle_exposure(_=Depends(require_role(Role.VIEWER))):
    """Deprecated-model exposure: AWS's lifecycle field joined to what we actually invoke.

    WHY THIS IS NOT PART OF `/continuity`. `substitutability` there already counts the
    catalog's LEGACY models, and that is the right home for it - it answers "what has AWS
    deprecated". It cannot answer "does that matter to us", because it never reads usage.
    Eight deprecated models nobody calls and one the fleet depends on both show up as
    `legacy: 8`, and only the second is an outage with a date on it.

    THE FAILURE MODE THIS ADDRESSES HAS ALREADY HAPPENED HERE TWICE: thirteen AgentCore
    runtimes in this account were killed by an MMDSv2 deprecation, and the fleet once
    silently returned canned guidance instead of reasoning because it pointed at an
    end-of-life model. In both cases AWS had published the change and nothing joined that
    publication to what the fleet depended on.

    MEASURED 2026-10-31 in us-east-1: 0 of 5 invoked models are deprecated, against 8
    deprecated models available in a catalog of 124. Both denominators are published so
    `exposure_count: 0` reads as a finding and not as an unrun check - and a failed
    catalog read returns live=false rather than a zero.
    """
    results = run_over_regions(lambda r: _svc_for(r).get_lifecycle_exposure())
    return _merge_lifecycle_exposure(results)


@router.get("/onboarding", response_model=ModelOnboardingResponse)
def get_model_onboarding(_=Depends(require_role(Role.VIEWER))):
    """The onboarding spine: one canonical row per model, which every tab projects.

    WHY THIS EXISTS AND WHY IT IS NOT ANOTHER TAB. Measured 2026-11-02, this module held
    FOUR disjoint populations of "model" with no shared identity: the Registry read 0
    SageMaker packages, Deployment Gate read 5 models from a bundled static JSON, Model
    Evaluations read 22 from real eval jobs, and the catalog read 124. Four surfaces, four
    answers to "which models do we have". This endpoint is the single population, keyed by
    `core.model_id.canonical_model_id`.

    THE FUNNEL IS THE FINDING. candidate -> evaluated -> gated -> approved -> in_use, and
    the two INVERSIONS of that ladder are what the per-tab views could never show:
    measured on the reference account, 6 of 10 invoked models have NO completed
    evaluation (1,451 of 31,614 invocations over 30d), and 18 of 22 evaluated models were
    never invoked at all. An estate with more models in production than approved is
    exactly what four separately-counted populations hide.

    `in_use` COMES FROM THE LOG GROUP, NOT CLOUDWATCH METRICS, and the response publishes
    which predicate it used. The two disagree: `list_metrics` has a ~14-day horizon and
    sees 5 models, while `/aws/bedrock/model-invocations` (120-day retention) sees 9-10.
    The four it misses are precisely those last invoked more than 14 days ago, and that
    truncation produces a FALSE ALL-CLEAR -- it is what makes `at_risk_in_use` read 0
    while a LEGACY model is genuinely in production.

    EVERY READ DEGRADES INDEPENDENTLY AND A FAILED READ IS NEVER A NEGATIVE FINDING. If
    the invocation read dies, every `in_use` is null and the ungoverned-use counts are
    null, NOT zero -- otherwise the surface would publish "no ungoverned production use"
    at the exact moment it lost the ability to see any.

    Gate thresholds are POLICY, never measurement, and every verdict echoes the threshold
    it was judged against. THEY ARE NO LONGER ENV-ONLY: `effective_gate_thresholds()`
    prefers a policy an operator recorded through POST /govern/models/gate-thresholds and
    falls back to `GOVERN_ONBOARD_*` when none exists. `thresholds.provenance` on this
    response says which of the two it was -- a stored policy names the decision, an env
    default says nobody chose it.

    THIS RESPONSE IS CACHED FOR 600 SECONDS AND NOW SAYS HOW OLD IT IS. Read
    `cached_age_seconds` before concluding anything from a value that contradicts an action
    you have just taken: 0 means this request measured the estate, and a non-zero N means
    the answer predates your action by N seconds. The cold read is ~33s -- it pays for the
    catalog, the evaluation leaderboard and 30 days of the invocation log group -- so the
    cache is not optional, and `null` on that field means the age is UNKNOWN rather than 0.

    A MODEL DECISION WRITE DROPS THE CACHE, so an approval, a denial, a cancellation, a
    retirement or a gate-threshold change is visible to the very next read. That was a
    measured defect on 2026-11-12, not a theoretical one: a real approval for
    `amazon.nova-micro-v1:0` landed (HTTP 201 then 200, the request reading back
    `status: "approved"`) and this endpoint went on reporting `approved=False` and
    `in_use_unapproved=9`, which was read as a FAILED WRITE. Recreating the container
    returned `approved=True` and `in_use_unapproved=8` from the same code. The invalidation
    is PER PROCESS (`core/ttl_cache.py`), which holds because the Dockerfile runs one
    uvicorn worker; a multi-worker deployment would need a shared signal, and
    `cached_age_seconds` is what keeps that honest in the meantime. Gated by
    tests/test_govern_model_onboarding_cache.py.
    """
    svc = GovernModelOnboardingService(
        region=settings.GOVERN_AWS_REGION or settings.AWS_REGION,
        thresholds=effective_gate_thresholds(),
    )
    return svc.get_onboarding()


@router.post("/eol-alarms", response_model=EolAlarmPlanResponse)
def plan_eol_model_alarms(
    apply: bool = Query(
        default=False,
        description=(
            "DEFAULT FALSE. Leave it false to see what would be written without writing "
            "anything. Set true to create the alarms in the plan."
        ),
    ),
    sns_topic_arn: Optional[str] = Query(
        default=None,
        description=(
            "Destination for the alarms. Without it they are created with "
            "ActionsEnabled=false and will record state but notify nobody."
        ),
    ),
    _=Depends(require_role(Role.ADMIN)),
):
    """Plan - and only with `apply=true`, create - one alarm per deprecated model in use.

    DRY RUN BY DEFAULT. ADMIN rather than VIEWER because `apply=true` writes to the
    account.

    THE ONLY PLANNER IN THIS CODEBASE THAT NEEDS NO CONFIGURED NUMBER. The AI-spend
    budget, the token ceilings and the quota-pressure alarms all return an empty plan until
    an operator supplies a figure, because a control firing at an invented threshold
    teaches people to ignore the channel. Here the threshold is structurally zero - ANY
    invocation of a model AWS has marked non-ACTIVE is the finding - so nothing has to be
    held for and this is safe to apply as soon as the exposure is non-empty.

    SINGLE REGION, deliberately: an alarm lives in the region whose metrics it watches, so
    this acts in the primary governed region only rather than fanning out. The exposure
    read at `/lifecycle-exposure` does fan out.

    DO NOT EXPECT AN EMPTY PLAN. This docstring said "EXPECT AN EMPTY PLAN TODAY - 0 of 5
    invoked models are deprecated", which contradicted `EolAlarmPlanResponse`'s own
    docstring in the same codebase ("AN EMPTY PLAN IS NO LONGER THE EXPECTED RESULT") and
    was the older of the two. Re-measured 2026-11-05 by driving this endpoint:
    `exposure_count` is 1 and one alarm is planned, on
    `us.anthropic.claude-sonnet-4-5-20250929-v1:0`, which AWS marks non-ACTIVE with an
    end-of-life date of 2027-04-08. The 0 came from the old `cloudwatch:ListMetrics`
    exposure predicate, whose ~14-day horizon produced a false all-clear; the exposure now
    reads the invocation log group.

    `exposure_count` is still published for the case where it IS zero, so that reads as
    "nothing is exposed" rather than "the planner did nothing".
    """
    return _svc_for(_primary_region()).plan_eol_model_alarms(
        apply=apply, sns_topic_arn=sns_topic_arn,
    )


# ═══════════════════════════════════════════════════════════════════════════════════════
# DECOMMISSION / RETIREMENT -- OUR decision, recorded, retained and reportable
# ═══════════════════════════════════════════════════════════════════════════════════════
#
# The gap this closes, measured 2026-11-03 by driving `/onboarding` repeatedly on this
# host: the spine's population is `catalog | profile_only | evidence | usage`, four sets
# that each describe what currently EXISTS. A model that leaves all four vanishes from the
# population rather than changing state (row count observed moving 131 -> 133 -> 134 ->
# 132 across consecutive cold loads), so a lifecycle module could not answer "what did we
# retire, when, by whom and why".
#
# AND IT IS NOT ANY OF THE THREE STATES THAT ALREADY EXISTED. `lifecycle=LEGACY` with an
# `eol_date` is AWS's decision (8 models; `eol_date` is `endOfLifeTime`, `legacy_at` is
# `legacyTime`, and the eight measured gaps are {181,181,181,182,184,184,184,185} days --
# "183" and "six months" are both wrong). `evaluated_but_delisted` is an inference from
# absence (4 models). `approved` is a decision to allow. A retirement is a decision to
# stop, it coexists with all three, and all four combinations are legitimate.


def _onboarding_service() -> GovernModelOnboardingService:
    """The spine, configured exactly as `GET /onboarding` configures it.

    Shared so the live context a decommission plan shows is the same data the funnel shows
    -- a second construction with different thresholds would let the plan disagree with the
    surface the operator was looking at when they decided. That is also why it resolves
    through `effective_gate_thresholds()` rather than reading `GOVERN_ONBOARD_*` directly:
    an env-only construction here could never see a stored policy, so the moment an
    operator recorded one this plan would judge by a bar no surface was displaying.
    """
    return GovernModelOnboardingService(
        region=settings.GOVERN_AWS_REGION or settings.AWS_REGION,
        thresholds=effective_gate_thresholds(),
    )


def _spine_or_none() -> Optional[ModelOnboardingResponse]:
    """The spine, or None when it could not be read.

    `None` is NOT an empty spine, and the difference is the whole reason this helper
    exists: downstream, `context=None` makes a plan say "I cannot tell you whether this
    model is in production", while an empty-but-present context would make it say "this
    model is not in production". The second is the reassuring lie.
    """
    try:
        resp = _onboarding_service().get_onboarding()
    except Exception as e:  # noqa: BLE001 - a dead spine must not block a decision record
        logger.warning("Decommission: spine read failed: %s", type(e).__name__)
        return None
    return resp if getattr(resp, "live", False) else None


def _decommission_context(
    spine: Optional[ModelOnboardingResponse], cid: str
) -> Optional[Dict[str, object]]:
    """Live context for ONE model, or None when the spine did not answer.

    A model ABSENT from the population is not the same as an unread population. When the
    catalog read answered and the model is not in it, `in_catalog` is a measured False;
    when the catalog read failed, it is None. Same for usage. That is why each field is
    gated on its own `*_measured` flag rather than on the row's existence.
    """
    if spine is None:
        return None
    row = next((r for r in spine.rows if r.model_id == cid), None)
    return {
        "display_name": (row.display_name if row else None),
        # Read live, never copied onto the record.
        "lifecycle": (row.lifecycle if row else None),
        "eol_date": (row.eol_date if row else None),
        "in_catalog": (
            (row.in_catalog if row else False) if spine.catalog_measured else None
        ),
        "in_use": (
            (row.in_use if row else False) if spine.invocations_measured else None
        ),
        "invocations": (
            (row.invocations if row else 0) if spine.invocations_measured else None
        ),
        "invocations_measured": spine.invocations_measured,
        "invocation_window_hours": spine.invocation_window_hours,
        # Only for the successor typo check, and only when the catalog read answered --
        # otherwise "not in the population" would be an artefact of a failed read.
        "known_model_ids": (
            [r.model_id for r in spine.rows] if spine.catalog_measured else None
        ),
    }


@router.get("/decommissions", response_model=ModelDecommissionRegister)
def get_model_decommissions(_=Depends(require_role(Role.VIEWER))):
    """The retirement register: every model WE decided to stop using, and whether it stuck.

    THE REPORTING SURFACE. One row per retirement decision, joined at READ TIME to the live
    catalog and the invocation log -- never to a copy of them. `audit_backed` reconciles
    each decision against the examiner-facing audit log at `/govern/audit`, matching on
    `action == "model-decommission"` and the decision id carried in the event's `evidence`,
    so a record whose back-link write failed is still counted and a genuine shortfall is
    reported in the note.

    THE HEADLINE FINDING IS AN INVERSION, which is why every count here is Optional.
    `still_in_use` counts models we resolved to retire that the invocation log still shows
    traffic for -- a decision nobody enforced. A fabricated 0 there is the most flattering
    possible reading, so it is null unless BOTH the decision read and the invocation read
    answered. Likewise `total: null` means the store did not answer, while `total: 0` means
    it answered and holds nothing; those are different findings and must never render the
    same.

    EXPECT ZERO TODAY. `fsi-control-plane-approval-requests` had ItemCount 0 when measured
    by boto3 `describe_table` in us-east-2 on 2026-11-03, so a measured 0 is the correct
    answer and the note says so rather than leaving it to look like an unrun check.
    """
    spine = _spine_or_none()
    ctx_by_model: Dict[str, Dict[str, object]] = {}
    if spine is not None:
        ctx_by_model = {
            r.model_id: {"in_use": r.in_use, "in_catalog": r.in_catalog}
            for r in spine.rows
        }
    return GovernModelDecommissionService(region=_primary_region()).get_register(
        context_by_model=ctx_by_model,
        # Passed through from the spine rather than inferred from the dict: an empty
        # context from a FAILED read and an empty one from a model nobody invoked are the
        # same dict.
        usage_measured=bool(spine is not None and spine.invocations_measured),
        catalog_measured=bool(spine is not None and spine.catalog_measured),
    )


@router.post("/decommission", response_model=ModelDecommissionResult)
def decommission_model(
    body: ModelDecommissionRequest,
    request: Request,
    apply: bool = Query(
        default=False,
        description=(
            "DEFAULT FALSE. Leave it false to see the exact DynamoDB item that would be "
            "written, plus the live context for the decision, without writing anything."
        ),
    ),
    confirm: bool = Query(
        default=False,
        description=(
            "Required alongside apply=true. A second, independent flag so that no single "
            "mistyped query parameter can record a retirement."
        ),
    ),
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """PLAN by default. Record OUR retirement decision only on `apply=true&confirm=true`.

    PLAN -> CONFIRM -> APPLY, and the plan is the point. With `apply=false` this returns
    `plan.item`: the literal DynamoDB item an apply would put, not a description of it. The
    plan and the apply build that item through ONE function, so a reviewer who reads the
    dry run has read the write. It also returns the live context -- `in_catalog`,
    `lifecycle`, `eol_date`, `in_use`, `invocations` -- because the warning that matters
    most is "this model received N invocations in the last M hours", and `context_measured`
    says whether the plan could see that at all. A plan that cannot tell you says so; it
    never says "not in use" on a failed read.

    `apply=true` WITHOUT `confirm=true` IS A 400, not a silent no-op. A 200 that wrote
    nothing is indistinguishable from success to anything that only checks the status code.
    The error names the deterministic decision id so the caller knows exactly what it is
    confirming.

    IDEMPOTENT BY CONSTRUCTION. The DynamoDB key is `decision_id_for(model_id)`, a pure
    function of the canonical model id, and the put is conditional on
    `attribute_not_exists(request_id)`. A double submit therefore cannot create a second
    tombstone -- which matters more here than on most write paths, because a duplicate
    would inflate the retired-model count that is this register's headline number. A retry
    returns the record already on file with `applied=false`.

    OPERATOR, not ADMIN. A retirement records a decision; it does not stop traffic, change
    an AWS resource, or spend money. The response says so explicitly when the model is
    still being invoked, and `/onboarding` then carries a permanent
    "DECOMMISSIONED BUT STILL IN PRODUCTION USE" blocking reason on that row until the
    traffic stops -- which is the enforcement gap made visible rather than assumed away.

    REACHES THE AUDIT MODULE. An apply appends one event to `/govern/audit` with
    `action="model-decommission"`, the decision id in `evidence`, and the reason in
    `decision_context`. `audit_durable` reports whether that event reached DynamoDB or only
    the in-memory buffer, because a retirement whose audit row dies at the next restart is
    recorded in one place and absent from the examiner's.
    """
    cid = canonical_model_id(body.model_id)
    if apply and not confirm:
        raise HTTPException(
            status_code=400,
            detail=(
                "apply=true requires confirm=true. Nothing was written. This would record "
                f"decision '{decision_id_for(cid or body.model_id)}' retiring model "
                f"'{cid or body.model_id}'. Re-send with confirm=true, or call with "
                "apply=false to see the exact item first."
            ),
        )

    svc = GovernModelDecommissionService(region=_primary_region())
    spine = _spine_or_none()
    context = _decommission_context(spine, cid)

    if not apply:
        plan = svc.build_plan(body, context=context)
        notes = list(plan.warnings)
        notes.append(
            "DRY RUN: nothing was written. Re-send with apply=true&confirm=true to record "
            "this decision."
        )
        return ModelDecommissionResult(
            applied=False, dry_run=True, plan=plan, record=plan.existing,
            live=bool(context is not None),
            source="model-decommission-plan",
            note="; ".join(notes),
        )

    return svc.apply(
        body,
        actor=audit_actor(request, x_user_email),
        context=context,
        # For the auto-written CHANGE LOG entry. Passed down rather than re-read: the spine
        # is already loaded above, and a second read would double the latency of the
        # slowest endpoint in this module (33s cold) for data this frame is holding.
        spine=spine,
        before=(
            snapshot_from_spine(spine, cid, at=datetime.now(timezone.utc).isoformat())
            if (spine is not None and cid)
            else None
        ),
    )


# ═══════════════════════════════════════════════════════════════════════════════════════
# CHANGE LOG -- what MOVED, who decided, and the state it left behind
# ═══════════════════════════════════════════════════════════════════════════════════════
#
# THE GAP THIS CLOSES, measured on this host. `/onboarding` answers "what exists now" and
# `/decommissions` answers "what did we retire". Neither records a CHANGE, and in particular
# neither records a SWAP: "on date X we moved use case Y from model A to model B" had no
# home anywhere in this backend. That absence is why the surface which once claimed to show
# model migrations was pure fabrication -- 8 invented change records, 3 invented freeze
# windows and a hardcoded 2.3-day lead time -- and had to be deleted.
#
# A calendar, a freeze window and a lead-time metric are all DERIVABLE from a real change
# log; none is derivable without one. So the log comes first, and nothing here derives any
# of the three yet.


@router.get("/changes", response_model=ModelChangeLog)
def get_model_changes(
    model_id: Optional[str] = Query(
        default=None,
        description=(
            "Canonical, prefixed or ARN form -- all three reduce to the same key. Omit for "
            "the whole log. `total` is the FILTERED count and `stored_total` is the "
            "unfiltered one, so a filtered zero can never be read as the size of the log."
        ),
    ),
    change_type: Optional[ModelChangeType] = Query(
        default=None, description="Restrict to one change type. Omit for all six."
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """The model change log: one row per change, newest first, with WHO DECIDED on each.

    THE FIELD THAT MATTERS MOST IS `decided_by`. An AWS-forced end-of-life
    (`change_type='aws_end_of_life'`, `decided_by='aws'`) and an elective migration
    (`migrated`, `governance`) are not the same event and must never render identically.
    `decided_by` is COMPUTED from the change type, so no row can carry a type and a party
    that disagree.

    THREE THINGS THAT LOOK LIKE A CHANGE AND ARE NOT, none of which appears here:
    `lifecycle=LEGACY` + `eol_date` is AWS's decision read live (8 models; `eol_date` is
    `endOfLifeTime`, `legacy_at` is `legacyTime`, and the eight measured gaps are
    {181,181,181,182,184,184,184,185} days -- "183" and "six months" are both wrong);
    `evaluated_but_delisted` is an inference from absence (4 models); `approved` as a
    present-tense boolean is a state, not an event. Only a recorded DECISION lands in this
    log.

    EVERY COUNT CARRIES ITS DENOMINATOR, and the interesting ones are inverted.
    `successor_failed` counts changes that named a successor which was NOT ACTIVE, NOT
    evaluated, or NOT approved at the moment of recording -- the exact shape of the shipped
    defect where sonnet-4-5 was recommended as the target for sonnet-4-0 after AWS had
    marked sonnet-4-5 LEGACY. `successor_unknown` is a DIFFERENT finding: those were not
    shown to be unfit, they were not shown to be fit. A null count means the store did not
    answer; a 0 means it answered and holds none.

    `audit_backed` is reconciled from the AUDIT side, not from each record's own back-link,
    so a record whose back-link write failed is still counted. See the response note for the
    predicate.
    """
    return GovernModelChangeService(region=_primary_region()).get_log(
        model_id=model_id, change_type=change_type
    )


@router.post("/change", response_model=ModelChangeResult)
def record_model_change(
    body: ModelChangeRequest,
    request: Request,
    apply: bool = Query(
        default=False,
        description=(
            "DEFAULT FALSE. Leave it false to see the exact DynamoDB item that would be "
            "written, the pre-change snapshot, and the successor verification verdict, "
            "without writing anything."
        ),
    ),
    confirm: bool = Query(
        default=False,
        description=(
            "Required alongside apply=true. A second, independent flag so that no single "
            "mistyped query parameter can record a change."
        ),
    ),
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """PLAN by default. Record a model change only on `apply=true&confirm=true`.

    PLAN -> CONFIRM -> APPLY, and the plan is the point. With `apply=false` this returns
    `plan.item`: the literal DynamoDB item an apply would put, not a description of it. The
    plan and the apply build that item through ONE function, so a reviewer who reads the dry
    run has read the write. It also returns `plan.before` (the pre-change snapshot) and
    `plan.successor_verification` (the three-leg verdict), computed in the dry run too -- so
    an unfit successor is visible BEFORE confirming rather than after.

    `apply=true` WITHOUT `confirm=true` IS A 400, not a silent no-op. A 200 that wrote
    nothing is indistinguishable from success to anything that only checks the status code.
    The error names the deterministic change id so the caller knows exactly what it is
    confirming.

    TWO CHANGE TYPES ARE REFUSED HERE, with a 400 naming the endpoint that produces them.
    `approved` is auto-written when a `resource_kind="model"` row is approved in the
    approval queue; `decommissioned` is auto-written by `POST /govern/models/decommission`.
    A hand-written one would be a record of a decision nobody took -- the same reason
    `AuditEvent.control_action` is absent from `AuditEventCreate`.

    SUCCESSOR VERIFICATION IS THE SHARPEST PART. A named successor is checked ACTIVE +
    evaluated + approved at record time and the verdict is STORED with the record, because
    the verdict is not re-derivable later: AWS can move a lifecycle, and then a live read
    cannot tell whether the recommendation was wrong when it was made or whether the world
    moved. A successor that FAILS is RECORDABLE -- loudly, with the failure in
    `plan.warnings`, in the response `note`, in the record, and counted in
    `successor_failed` on `GET /changes`. It is neither silently accepted nor silently
    refused.

    IDEMPOTENT BY CONSTRUCTION. The key is a digest over the payload's load-bearing fields
    INCLUDING `occurred_at`, and the put is conditional on `attribute_not_exists`. An
    identical retry returns the record on file with `applied=false`; two genuinely different
    changes of the same model get two rows, which is why `occurred_at` is the field that
    separates them.

    OPERATOR, not ADMIN. Recording a change does not change an AWS resource, stop traffic or
    spend money. It is a statement about something that already happened.
    """
    if body.change_type not in MANUALLY_RECORDABLE_CHANGE_TYPES:
        allowed = ", ".join(sorted(t.value for t in MANUALLY_RECORDABLE_CHANGE_TYPES))
        raise HTTPException(
            status_code=400,
            detail=(
                f"change_type '{body.change_type.value}' is written only by the decision it "
                f"records, never by hand (accepted here: {allowed}). An 'approved' change is "
                "auto-written when a resource_kind='model' row is approved in the approval "
                "queue; a 'decommissioned' change is auto-written by "
                "POST /govern/models/decommission. Nothing was written."
            ),
        )

    cid = canonical_model_id(body.model_id)
    if apply and not confirm:
        raise HTTPException(
            status_code=400,
            detail=(
                "apply=true requires confirm=true. Nothing was written. This would record "
                f"change '{_planned_change_id(body, cid)}' against model "
                f"'{cid or body.model_id}'. Re-send with confirm=true, or call with "
                "apply=false to see the exact item, the pre-change snapshot and the "
                "successor verdict first."
            ),
        )

    svc = GovernModelChangeService(region=_primary_region())
    spine = _spine_or_none()

    if not apply:
        plan = svc.build_plan(body, spine=spine)
        notes = list(plan.warnings)
        notes.append(
            "DRY RUN: nothing was written. Re-send with apply=true&confirm=true to record "
            "this change."
        )
        return ModelChangeResult(
            applied=False, dry_run=True, plan=plan, record=plan.existing,
            live=bool(spine is not None),
            source="model-change-plan",
            note="; ".join(notes),
        )

    return svc.apply(body, actor=audit_actor(request, x_user_email), spine=spine)


def _planned_change_id(body: ModelChangeRequest, cid: str) -> str:
    """The change id the apply WOULD use, for the confirm-missing 400.

    Derived here rather than by building a plan, because the 400 must not perform a
    DynamoDB scan: a refused call should cost nothing. `change_id_for` is pure, so this is
    exactly the id the apply computes.
    """
    return change_id_for(
        cid or body.model_id,
        body.change_type,
        occurred_at=(body.occurred_at or "").strip() or None,
        reason=body.reason,
        successor_model_id=body.successor_model_id,
        rollback_to=body.rollback_to,
        justified_by_job=body.justified_by_job,
    )

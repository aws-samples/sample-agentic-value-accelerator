"""Govern Guardrails — real Bedrock Guardrails telemetry, aggregated across governed regions."""

import logging
from typing import Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException, Query, Response

from core import aws_clients, region_scope
from core.config import settings
from core.multiregion import as_dict, live_region_count, merge_note, provenance, run_over_regions
from core.rbac import Role, require_role
from core.region_config import get_governed_regions
from core.security_utils import mask_account_id, mask_arn_in_text
from models.govern_automated_reasoning import AutomatedReasoningCoverageResponse
from models.govern_guardrails import GuardrailTelemetryResponse
from models.govern_rai_posture import RaiPostureResponse
from models.guardrail import GuardrailTemplate
from services.govern_automated_reasoning_service import GovernAutomatedReasoningService
from services.govern_guardrails_service import GovernGuardrailsService
from services.govern_rai_posture_service import GovernRaiPostureService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/guardrails", tags=["govern-guardrails"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_guardrails", region_scope.MULTI_REGION, prefix="/govern/guardrails")

# The Automated Reasoning route under this same prefix is SINGLE_REGION, and gets its own
# declaration rather than inheriting the one above. region_scope keys on the surface name,
# not the prefix, precisely so a narrower route cannot be silently covered by a wider
# claim: `/govern/regions/scope` would otherwise report Automated Reasoning coverage as
# aggregated across the governed set, and a reader would take a one-region count for an
# estate-wide one. It reads one region because attachment is an N+1 over the guardrail
# list and fanning it out multiplies that per region; the region it read is on the
# response as `region`.
AUTOMATED_REASONING_REGION_SCOPE = region_scope.declare(
    "govern_guardrails_automated_reasoning",
    region_scope.SINGLE_REGION,
    prefix="/govern/guardrails/automated-reasoning",
)

# The RAI posture route is SINGLE_REGION for the same reason, and gets its own declaration
# for the same reason: its dominant cost is a `GetGuardrail` N+1 over the guardrail list,
# which fanning out would multiply per region. The region it read is on the response.
#
# WHY THIS ROUTE LIVES ON THE GUARDRAILS ROUTER
# ---------------------------------------------
# Its largest new read IS the guardrails read: one `GetGuardrail` walk over the six policy
# members, which four of the eight Responsible-AI dimensions are derived from. That walk is
# this router's existing N+1 (the Automated Reasoning route above pays the same one), it
# needs the same tier-2 region accessor (`_primary_governed_region`), and it needs the same
# single-region declaration and sync-handler treatment - all of which already exist here.
# `govern_posture` is AWS Config compliance and `govern_security` is Security Hub /
# GuardDuty; neither reads Bedrock, so putting it there would have put a guardrail N+1 on a
# router with no guardrail context. Registering on an existing router rather than editing
# `main.py` or `api/routes/__init__.py` also keeps two sibling agents out of contention
# there.
RAI_POSTURE_REGION_SCOPE = region_scope.declare(
    "govern_guardrails_rai_posture",
    region_scope.SINGLE_REGION,
    prefix="/govern/guardrails/rai-posture",
)

# One service instance per region (preserves each region's internal TTL cache).


def _svc_for(region: str) -> GovernGuardrailsService:
    return aws_clients.process_cached(
        f"govern_guardrails:svc_for:{region}", lambda: GovernGuardrailsService(region=region)
    )


def _primary_governed_region() -> str:
    """Tier 2 primary region — where the GOVERNED Bedrock estate lives.

    Not `settings.AWS_REGION`: that is tier 1, the control plane (us-east-2 in this
    deployment, against a governed estate in us-east-1). A Bedrock call against the
    wrong region does not raise — it answers 200 with that region's inventory — so the
    mistake would surface as an undercount under a Live badge rather than as a degrade.
    Same accessor the AgentCore single-region routes use.
    """
    regions = get_governed_regions()
    return regions[0] if regions else settings.GOVERN_AWS_REGION


def _ar_svc_for(region: str) -> GovernAutomatedReasoningService:
    return aws_clients.process_cached(
        f"govern_guardrails:ar_svc_for:{region}", lambda: GovernAutomatedReasoningService(region=region)
    )


def _rai_svc_for(region: str) -> GovernRaiPostureService:
    return aws_clients.process_cached(
        f"govern_guardrails:rai_svc_for:{region}", lambda: GovernRaiPostureService(region=region)
    )


def _merge(results: List[Tuple[str, object]], days: int) -> GuardrailTelemetryResponse:
    guardrails: list = []
    by_policy: Dict[str, dict] = {}
    total_guardrails = total_invocations = total_interventions = with_metrics = 0
    # None until a region reports a real InvocationsBlocked value. Starting at 0 and
    # adding would rebuild the fabricated zero: AWS publishes no InvocationsBlocked
    # series, so every region returns null and `0 + nothing` reads as "no refusals".
    total_blocked: Optional[int] = None
    live = False
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        guardrails.extend(d.get("guardrails", []))
        for p in d.get("by_policy") or []:
            pt = p.get("policy_type")
            entry = by_policy.get(pt)
            if entry is None:
                entry = by_policy[pt] = {
                    "policy_type": pt,
                    "label": p.get("label", ""),
                    "dimension": p.get("dimension", ""),
                    "interventions": 0,
                }
            entry["interventions"] += p.get("interventions", 0)
        total_guardrails += d.get("total_guardrails", 0)
        total_invocations += d.get("total_invocations", 0)
        total_interventions += d.get("total_interventions", 0)
        # Blocked is summed separately from interventions and never derived from it:
        # an intervention includes PII masking that still returned a response, so
        # reusing it as a block count overstates refusals.
        #
        # None-preserving: a region that did not measure it leaves the merged value
        # alone, and only a region reporting a real number can make it non-null. `+= …
        # or 0` here would turn "no region could measure refusals" into "zero refusals
        # across all regions", which is the defect this whole change removes.
        region_blocked = d.get("total_blocked")
        if region_blocked is not None:
            total_blocked = (total_blocked or 0) + region_blocked
        with_metrics += d.get("guardrails_with_metrics", 0)
        live = live or bool(d.get("live"))

    merged_policy = sorted(by_policy.values(), key=lambda p: p["interventions"], reverse=True)
    rate = round((total_interventions / total_invocations * 100), 2) if total_invocations > 0 else 0.0
    n_live = live_region_count(results)
    return GuardrailTelemetryResponse(
        guardrails=guardrails,
        by_policy=merged_policy,
        total_guardrails=total_guardrails,
        total_invocations=total_invocations,
        total_interventions=total_interventions,
        total_blocked=total_blocked,
        intervention_rate_pct=rate,
        guardrails_with_metrics=with_metrics,
        window_days=days,
        live=live,
        source=f"bedrock-guardrails+cloudwatch ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


@router.get("/telemetry", response_model=GuardrailTelemetryResponse)
def get_guardrail_telemetry(days: int = Query(default=30, ge=1, le=90), _=Depends(require_role(Role.VIEWER))):
    """Real Bedrock guardrail fleet + intervention telemetry, aggregated across governed regions.

    bedrock:ListGuardrails for the configured guardrails, plus CloudWatch
    AWS/Bedrock/Guardrails (Invocations / InvocationsIntervened) per-guardrail and
    per-policy-type (content, topics, words, PII, contextual grounding).
    """
    results = run_over_regions(lambda r: _svc_for(r).get_telemetry(days=days))
    return _merge(results, days)


@router.get("/list", response_model=List[GuardrailTemplate])
def list_guardrails(response: Response, _=Depends(require_role(Role.VIEWER))):
    """Live Bedrock guardrails as GuardrailTemplate records, aggregated across governed regions.

    bedrock:ListGuardrails + bedrock:GetGuardrail (DRAFT config) -> the same shape the
    Secure module serves (content filters / PII / denied topics / grounding), so the
    Prompt Governance panel renders them directly.

    THIS ROUTE NO LONGER FAILS OPEN. It used to be a bare array whose docstring said
    "empty when there are none OR the region is unreachable" — two facts in one value.
    The service caught `ClientError` and returned `[]`, so an AccessDenied, a throttle
    and an unreachable region all rendered as "read successfully and is empty" in the
    Prompt Governance panel, and `should_cache` pinned it for the TTL.

    The response SHAPE is unchanged, deliberately: the honest envelope this wants
    (`{guardrails, live, source, note, measured, unmeasured}`) is a breaking change for
    `api/client.ts` and four frontend consumers, which are outside this change. So the
    two facts are separated by STATUS CODE and HEADERS instead, both of which the
    existing clients already handle:

      - 503 when NO governed region's `ListGuardrails` answered. The frontend's
        `settle()` / `allSettled` paths already record a rejection as `transport:
        'rejected'` with the real error text, which is `measured: false` — the correct
        verdict. A 200 with `[]` was recorded as a measured empty estate.
      - `X-Guardrails-Regions-Measured: n/m` and `X-Guardrails-Dropped: k` on the
        success path, so a partial read and a per-row `GetGuardrail` failure are
        reported rather than silently shrinking the list. `k > 0` means the array is a
        FLOOR.
    """
    results = run_over_regions(lambda r: _svc_for(r).get_guardrails_listing())
    out: List[GuardrailTemplate] = []
    measured = 0
    dropped = 0
    for _region, listing in results:
        if listing is None or not listing.read_ok:
            continue
        measured += 1
        dropped += listing.dropped
        out.extend(listing.templates)

    if measured == 0:
        # Not an empty estate — an unread one. A measured zero reaches the 200 below.
        raise HTTPException(
            status_code=503,
            detail=(
                "bedrock:ListGuardrails did not answer in any governed region "
                f"({len(results)} attempted), so the guardrail list is NOT ASSESSED. "
                "This is not an empty guardrail estate."
            ),
        )

    response.headers["X-Guardrails-Regions-Measured"] = f"{measured}/{len(results)}"
    response.headers["X-Guardrails-Dropped"] = str(dropped)
    return out


# ─────────────────── Automated Reasoning coverage (single-region) ───────────────────


def _mask_ar_egress(resp: AutomatedReasoningCoverageResponse) -> AutomatedReasoningCoverageResponse:
    """Second line of defence on the free-text fields, applied on the way OUT.

    The service already masks every value it writes — policy ARNs with
    `mask_account_id`, every AWS error string through its `_safe` helper — so this is a
    backstop, not the mechanism. It exists because `note`, `evidence` and
    `unmeasured_reason` are the fields most likely to acquire a new unmasked AWS string
    later: an AccessDenied message quotes the caller's own role ARN, and an Automated
    Reasoning policy ARN structurally contains the account id.

    `model_copy`, not assignment, for the reason stated in core/ttl_cache.get_or_load:
    the service hands back THE CACHED OBJECT, so mutating it would mask-in-place and
    then re-mask on every hit for the whole TTL. Masking is idempotent (both patterns
    need a literal 12-digit run), but editing a cache entry from a response path is the
    bug that contract exists to prevent.

    Nested rows are rebuilt rather than mutated — `model_copy` is shallow, so the list
    is shared with the cache entry until it is replaced wholesale.
    """
    return resp.model_copy(update={
        "note": mask_account_id(mask_arn_in_text(resp.note)),
        "evidence": mask_account_id(mask_arn_in_text(resp.evidence)),
        "policy_inventory_note": mask_account_id(mask_arn_in_text(resp.policy_inventory_note)),
        "source": mask_account_id(mask_arn_in_text(resp.source)),
        "policies": [
            p.model_copy(update={"policy_arn": mask_account_id(p.policy_arn)})
            for p in resp.policies
        ],
        "attachments": [
            a.model_copy(update={
                "policy_arns": [mask_account_id(x) for x in a.policy_arns],
                "unmeasured_reason": mask_account_id(mask_arn_in_text(a.unmeasured_reason)),
            })
            for a in resp.attachments
        ],
    })


# SYNC ON PURPOSE - do NOT make this handler `async def`.
#
# It makes synchronous boto3 calls, and up to `_ATTACH_MAX_GUARDRAILS + 2` of them: the
# Automated Reasoning attachment read is an N+1 `GetGuardrail` over the guardrail list,
# because `ListGuardrails` summaries carry no `automatedReasoningPolicy` member. Declared
# `async`, every one of those calls would run ON the single event loop and block every
# other request in the process for the whole walk.
#
# This is the failure already measured on this backend via routes/agents.py (2026-10-22):
# one blocking sync call inside an `async def` took /ping from ~5ms to timing out and kept
# the whole backend down for 8+ minutes after the client gave up. See the long comment at
# api/routes/agents.py:145.
#
# Nothing here awaits anything, so `def` is the whole fix: FastAPI runs a sync handler in
# its threadpool, where a slow boto3 call blocks only its own worker. The service is
# separately bounded (connect 3s / read 5s / 2 attempts, plus a 10s walk deadline and a
# 200-call cap) - belt and braces, because a threadpool that fills up is its own outage.
@router.get("/automated-reasoning", response_model=AutomatedReasoningCoverageResponse)
def get_automated_reasoning_coverage(_=Depends(require_role(Role.VIEWER))):
    """Automated Reasoning: policies that EXIST, and guardrails that actually USE one.

    Two independent measurements, deliberately not merged:

      * `policies_total` — `bedrock:ListAutomatedReasoningPolicies`. How many Automated
        Reasoning policies exist in the governed region.
      * `guardrails_protected` / `guardrails_measured` — `bedrock:GetGuardrail` per
        guardrail, whose output carries `automatedReasoningPolicy`. How many guardrails
        with READABLE configuration reference one.

    A non-empty inventory is not coverage. Read `guardrails_protected` against
    `guardrails_measured`, never against `guardrails_total`: `guardrails_unmeasured`
    counts guardrails whose configuration could not be read, and those are excluded from
    both the numerator and the denominator rather than counted as unattached.

    Every unmeasurable count is `null`, not `0`. `0` means measured-and-zero, which on
    this surface is the likeliest true answer. `live` is a FLOOR over the two sources —
    render `sources_measured`/`sources_total` and `guardrails_measured`/`guardrails_total`
    beside any badge derived from it.

    Single-region by declaration (see AUTOMATED_REASONING_REGION_SCOPE): reads the primary
    GOVERNED region, which is on the response as `region`.
    """
    return _mask_ar_egress(_ar_svc_for(_primary_governed_region()).get_coverage())


# ─────────────────── Responsible-AI posture, 8 dimensions (single-region) ───────────────────


def _mask_rai_egress(resp: RaiPostureResponse) -> RaiPostureResponse:
    """Second line of defence on the free-text fields, applied on the way OUT.

    The service already masks every string it writes - each signal's `detail` and
    `unmeasured_reason` through `_signal_out`, every AWS error through its `_safe` helper,
    and the composed `note` - so this is a backstop, not the mechanism. It exists because
    `evidence` and `unmeasured_reason` are composed from per-signal prose and are the
    fields most likely to acquire a new unmasked AWS string later: an AccessDenied message
    quotes the caller's own role ARN, which embeds the account id.

    `model_copy`, not assignment, for the reason stated in core/ttl_cache.get_or_load: the
    service hands back THE CACHED OBJECT, so mutating it would mask-in-place and then
    re-mask on every hit for the whole TTL. Masking is idempotent (both patterns need a
    literal 12-digit run), but editing a cache entry from a response path is the bug that
    contract exists to prevent.

    Nested rows are rebuilt rather than mutated - `model_copy` is shallow, so the lists are
    shared with the cache entry until they are replaced wholesale.
    """
    return resp.model_copy(update={
        "note": mask_account_id(mask_arn_in_text(resp.note)),
        "source": mask_account_id(mask_arn_in_text(resp.source)),
        "dimensions": [
            d.model_copy(update={
                "evidence": mask_account_id(mask_arn_in_text(d.evidence)),
                "unmeasured_reason": mask_account_id(mask_arn_in_text(d.unmeasured_reason)),
                "signals": [
                    s.model_copy(update={
                        "detail": mask_account_id(mask_arn_in_text(s.detail)),
                        "unmeasured_reason": mask_account_id(
                            mask_arn_in_text(s.unmeasured_reason)
                        ),
                    })
                    for s in d.signals
                ],
            })
            for d in resp.dimensions
        ],
    })


# SYNC ON PURPOSE - do NOT make this handler `async def`.
#
# It makes synchronous boto3 calls, and a lot of them: a `GetGuardrail` N+1 over the
# guardrail list, a `GetEvaluationJob` N+1 over the completed evaluation jobs, seven
# SageMaker list calls, and five in-process joins that each make their own AWS calls.
# Declared `async`, every one of those would run ON the single event loop and block every
# other request in the process for the whole walk.
#
# This is the failure already measured on this backend via routes/agents.py (2026-10-22):
# one blocking sync call inside an `async def` took a POST to 52.7s, pushed a concurrent
# /ping from ~15ms to timing out, and kept the whole backend down for 8+ minutes after the
# client gave up. See the long comment at api/routes/agents.py:145.
#
# Nothing here awaits anything, so `def` is the whole fix: FastAPI runs a sync handler in
# its threadpool, where a slow boto3 call blocks only its own worker. The service is
# separately bounded (connect 3s / read 8s, per-walk deadlines of 8-12s, and caps of 200
# GetGuardrail / 150 GetEvaluationJob calls) and TTL-caches its whole result for 5 minutes.
@router.get("/rai-posture", response_model=RaiPostureResponse)
def get_rai_posture(_=Depends(require_role(Role.VIEWER))):
    """AWS Responsible-AI posture: each of the 8 dimensions graded, or explicitly excluded.

    Each dimension carries its own signals, and the signals are NOT interchangeable. Only a
    signal with `grading: true` moves the grade: its denominator is a population AVA
    independently enumerated AND a high numerator means the estate is actually protected
    rather than merely configured. Everything else is CONTEXT - published with its real
    numbers, never able to move a grade. Three consequences worth stating, because each is
    a defect this surface previously shipped:

      * A job DEFINITION is not a measurement. `ListModelBiasJobDefinitions` returning rows
        means bias monitoring is configured; only a monitoring EXECUTION means it ran. The
        definition count is a context signal, structurally.
      * Guardrail policy CONTENT is not coverage. All 7 guardrails can configure six
        harmful-content filters while 0 fleet agents have any guardrail attached.
      * Evaluation-metric coverage is not coverage. Its denominator is "models the customer
        chose to evaluate", which cannot go low because a model only enters it by being
        evaluated.

    A dimension with no measured grading signal is `measured: false` with an
    `unmeasured_reason`, and is excluded from the numerator AND the denominator of
    `score_pct`. Read `score_pct` only beside `basis.dimensions_measured` /
    `basis.dimensions_total`; `basis.fabricated` true means there is no number to render.

    Every unmeasurable count is `null`, not `0`. `0` means measured-and-zero, which on this
    surface is often the true answer: `ListModelCards`, `ListModelBiasJobDefinitions`,
    `ListModelExplainabilityJobDefinitions` and `ListEnforcedGuardrailsConfiguration` all
    answer with zero rows on the reference account, and each of those is a real finding.

    `live` is a FLOOR over several independent sources - render `sources_measured` /
    `sources_total` beside any badge derived from it.

    Single-region by declaration (see RAI_POSTURE_REGION_SCOPE): reads the primary GOVERNED
    region, which is on the response as `region`.
    """
    return _mask_rai_egress(_rai_svc_for(_primary_governed_region()).get_posture())

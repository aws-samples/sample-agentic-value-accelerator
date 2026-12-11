"""Govern Models — real Bedrock model catalog + CloudWatch runtime metrics.

Read-through (no DynamoDB): the source of truth is AWS itself —
`bedrock:ListFoundationModels` for the catalog and CloudWatch `AWS/Bedrock`
metrics for runtime health. Mirrors the govern_cost slice convention: honest
live/source/note flags, graceful live=False fallback that never raises.

Every source here is a tier-2 governed read (per-region Bedrock / CloudWatch),
so all four responses fan out over the governed-region set and carry a
`RegionProvenance` block. Model *availability* is genuinely per-region — the same
model id is on-demand in one region and absent in the next — so records carry the
regions they were observed in rather than being flattened into a single list that
implies account-wide availability.
"""

from __future__ import annotations

import logging
from typing import List, Optional, Sequence, Tuple

from pydantic import BaseModel, Field, model_validator

from models.govern_region_provenance import RegionProvenance

logger = logging.getLogger(__name__)

_REGIONS_FIELD_DESC = (
    "Which governed regions this aggregate covers. When `unreachable` is "
    "non-empty every total here is a floor, not a count."
)


class FoundationModel(BaseModel):
    """One Bedrock foundation model, from ListFoundationModels."""

    # `model_id` / `model_count` here and on the sibling models in this file name AI
    # models straight out of the Bedrock API - meaningful domain vocabulary, not
    # pydantic internals. Pydantic reserves the `model_` prefix, so the namespace
    # guard is disabled deliberately; renaming these fields would break the API
    # contract the frontend reads.
    model_config = {"protected_namespaces": ()}

    model_id: str = Field(..., description="Bedrock modelId, e.g. 'anthropic.claude-haiku-4-5-20251001-v1:0'")
    name: str = Field(..., description="Human model name, e.g. 'Claude Haiku 4.5'")
    provider: str = Field(..., description="providerName, e.g. 'Anthropic'")
    input_modalities: List[str] = Field(default_factory=list)
    output_modalities: List[str] = Field(default_factory=list)
    streaming: bool = False
    inference_types: List[str] = Field(default_factory=list, description="e.g. ['ON_DEMAND'] or ['INFERENCE_PROFILE']")
    lifecycle: Optional[str] = Field(
        None,
        description=(
            "modelLifecycle.status verbatim: ACTIVE | LEGACY, or null when AWS published "
            "no lifecycle block for this model. Null is NOT a synonym for ACTIVE - see "
            "`lifecycle_unreported` on the catalog."
        ),
    )
    available_regions: List[str] = Field(
        default_factory=list,
        description=(
            "Governed regions whose Bedrock catalog lists this model. A model is not "
            "callable in a region absent from this list, so a single-element list is a "
            "real constraint and not a rendering artifact."
        ),
    )


class FoundationModelCatalog(BaseModel):
    """The account's real Bedrock model catalog (bedrock:ListFoundationModels).

    Aggregated over the governed regions: one row per model id, not one row per
    (model, region). `total` is therefore a count of distinct models reachable from
    somewhere in the governed set — see each model's `available_regions` for where.
    """

    models: List[FoundationModel] = Field(default_factory=list)
    total: int = 0
    providers: List[str] = Field(default_factory=list, description="Distinct provider names present")
    active: int = Field(
        0,
        description=(
            "Count whose lifecycle status AWS reported as exactly ACTIVE. A model reported "
            "LEGACY in any governed region is counted as LEGACY here, so this is the count "
            "that is safe everywhere rather than the count that is ACTIVE somewhere. A "
            "model AWS said nothing about is NOT counted here - it is in "
            "`lifecycle_unreported`."
        ),
    )
    lifecycle_unreported: int = Field(
        0,
        description=(
            "Count for which AWS published no modelLifecycle.status at all. Kept as its "
            "own bucket so `active + legacy + lifecycle_unreported == total` holds and "
            "silence is never counted as health. Measured 0 in us-east-1 (124 models), "
            "us-east-2 (97) and us-west-2 (121) on 2026-10-31 - the bucket exists because "
            "the parse must not fabricate, not because it is currently populated."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(default=None, description=_REGIONS_FIELD_DESC)


class ModelRuntimeMetrics(BaseModel):
    """Trailing-window runtime metrics for one model, from CloudWatch AWS/Bedrock.

    Aggregates across both bare (`anthropic.…`) and cross-region (`us.anthropic.…`)
    ModelId dimensions for the same logical model.

    THE ERROR FIELDS ARE TRI-STATE, AND THAT IS NOT A STYLE CHOICE. Measured in us-east-1
    on 2026-11-02 by paginating `cloudwatch:ListMetrics(Namespace="AWS/Bedrock")`:
    `Invocations`, `InvocationLatency` and `InputTokenCount` each carry 5 ModelId series,
    while `InvocationClientErrors`, `InvocationServerErrors` and `InvocationThrottles`
    carry ZERO series and are absent from the namespace entirely. `get_metric_data` answers
    for them with an empty `Values` list, which the old parse coerced to 0.0 — so every
    model published a perfect `error_rate_pct: 0.00` that nothing had ever observed. An
    error rate is an INVERTED metric, so a fabricated 0 is the single most flattering value
    available; the reassuring answer and the never-measured answer were byte-identical.
    None means NOT MEASURED. A series that exists and genuinely sums to 0 still reports 0.
    """

    model_config = {"protected_namespaces": ()}

    model_id: str = Field(..., description="Canonical model id (prefix-normalized)")
    invocations: int = 0
    avg_latency_ms: float = 0.0
    client_errors: Optional[int] = Field(
        None,
        description=(
            "InvocationClientErrors (Sum). None = CloudWatch published no datapoint, i.e. "
            "NOT MEASURED — never a measured zero. 0 means the series exists and summed "
            "to zero."
        ),
    )
    server_errors: Optional[int] = Field(
        None,
        description=(
            "InvocationServerErrors (Sum). None = CloudWatch published no datapoint, i.e. "
            "NOT MEASURED — never a measured zero."
        ),
    )
    input_tokens: int = 0
    output_tokens: int = 0
    # None = CloudWatch published no datapoint for the metric in this window, i.e.
    # prompt caching was never exercised on this model. NOT the same as 0, which would
    # assert that a 0% cache hit rate was measured. Render as "not measured", never as 0.
    cache_read_tokens: Optional[int] = Field(
        None, description="CacheReadInputTokenCount — prompt-cache hits. None = not measured."
    )
    cache_write_tokens: Optional[int] = Field(
        None,
        description=(
            "CacheWriteInputTokenCount — prompt-cache writes, billed ABOVE the standard "
            "input rate. None = not measured."
        ),
    )
    error_rate_pct: Optional[float] = Field(
        None,
        description=(
            "(client+server errors) / invocations * 100. None = NOT MEASURED, which is the "
            "state in us-east-1 today: no AWS/Bedrock error metric publishes a ModelId "
            "series, so there is no numerator. None ALSO when invocations is 0 — a rate "
            "over a zero denominator is undefined, not 0% (same convention as "
            "InvocationOriginSplit.fleet_share_pct). A FLOOR, not a total, whenever "
            "error_reads_measured < error_reads_attempted: only the error metrics that "
            "answered are in the numerator."
        ),
    )
    error_reads_attempted: Optional[int] = Field(
        None,
        description=(
            "get_metric_data queries issued for this model's error metrics — one per "
            "(raw ModelId dimension x error metric name). The denominator for "
            "error_reads_measured. None = not published by this producer (the cross-region "
            "merge in api/routes/govern_models.py does not forward it)."
        ),
    )
    error_reads_measured: Optional[int] = Field(
        None,
        description=(
            "How many of error_reads_attempted came back with at least one datapoint. 0 "
            "with a non-zero attempted is the measured statement 'the error series do not "
            "exist', and is why error_rate_pct is None rather than 0."
        ),
    )
    active_regions: List[str] = Field(
        default_factory=list,
        description=(
            "Governed regions where this model recorded invocations in the window. "
            "Distinct from FoundationModel.available_regions: a model can be available "
            "in a region and never called there."
        ),
    )


class ModelMetricsResponse(BaseModel):
    """Per-model runtime metrics over the window + a fleet roll-up.

    Counters (invocations, tokens, errors) sum across governed regions; each region's
    CloudWatch holds only the invocations made through that region's endpoint, so no
    invocation is counted twice. Latencies are invocation-weighted, never averaged —
    a region serving 10 calls must not pull the mean as hard as one serving 10,000.

    `fleet_error_rate_pct` IS NULLABLE FOR THE REASON GIVEN ON ModelRuntimeMetrics: it used
    to default to 0.0 and no error metric in this account publishes a ModelId series, so
    the field asserted a flawless fleet that had never been examined.
    """

    by_model: List[ModelRuntimeMetrics] = Field(default_factory=list)
    total_invocations: int = 0
    avg_latency_ms: float = 0.0
    fleet_error_rate_pct: Optional[float] = Field(
        None,
        description=(
            "Fleet error rate over total_invocations. None = NOT MEASURED (no error metric "
            "answered for any model) or total_invocations is 0. Read it beside "
            "error_reads_measured / error_reads_attempted: a value computed while only "
            "some models reported errors is a FLOOR over the full invocation denominator."
        ),
    )
    error_reads_attempted: Optional[int] = Field(
        None,
        description=(
            "Fleet sum of the per-model error_reads_attempted. None = not published by "
            "this producer."
        ),
    )
    error_reads_measured: Optional[int] = Field(
        None,
        description=(
            "Fleet sum of the per-model error_reads_measured. 0 of N is the measured "
            "finding that AWS/Bedrock publishes no error series for this account."
        ),
    )
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(default=None, description=_REGIONS_FIELD_DESC)


class InferenceProfile(BaseModel):
    """One Bedrock inference profile, from bedrock:ListInferenceProfiles.

    Covers both cross-region system-defined profiles (e.g. `us.anthropic.…`)
    and customer application-defined profiles.
    """

    model_config = {"protected_namespaces": ()}

    id: str = Field(..., description="inferenceProfileId, e.g. 'us.anthropic.claude-3-sonnet-20240229-v1:0'")
    name: str = Field(..., description="inferenceProfileName")
    arn: Optional[str] = Field(None, description="inferenceProfileArn (may carry the account id)")
    description: Optional[str] = None
    type: str = Field("", description="SYSTEM_DEFINED | APPLICATION_DEFINED")
    status: str = Field("", description="e.g. ACTIVE")
    model_count: int = Field(0, description="Number of routed model targets")
    regions: List[str] = Field(
        default_factory=list,
        description=(
            "Regions the profile routes traffic TO, parsed from its routed model ARNs. "
            "This is the profile's routing fan-out, not where the profile itself is "
            "callable - see available_regions for that."
        ),
    )
    available_regions: List[str] = Field(
        default_factory=list,
        description="Governed regions whose ListInferenceProfiles returned this profile",
    )


class InferenceProfilesResponse(BaseModel):
    """The account's real Bedrock inference profiles + a type roll-up.

    Deduped by profile id across governed regions: a system-defined cross-region
    profile is listed by every region in its geo, so a union would report the same
    profile several times and inflate `total`.
    """

    profiles: List[InferenceProfile] = Field(default_factory=list)
    total: int = 0
    system_defined: int = Field(0, description="Count with type == SYSTEM_DEFINED")
    application_defined: int = Field(0, description="Count with type == APPLICATION_DEFINED")
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(default=None, description=_REGIONS_FIELD_DESC)


class PromptRouter(BaseModel):
    """One Bedrock intelligent prompt router, from bedrock:ListPromptRouters."""

    model_config = {"protected_namespaces": ()}

    name: str = Field(..., description="promptRouterName")
    arn: Optional[str] = Field(None, description="promptRouterArn (may carry the account id)")
    description: Optional[str] = None
    status: str = Field("", description="e.g. AVAILABLE")
    type: str = Field("", description="e.g. default | custom")
    model_count: int = Field(0, description="Number of candidate models the router routes among")
    fallback_model: Optional[str] = Field(None, description="Fallback model id (account-bearing ARN shortened away)")
    routed_vendors: List[str] = Field(
        default_factory=list,
        description=(
            "Distinct Bedrock vendor namespaces across the models this router routes among, "
            "parsed from `models[].modelArn`. Carried so that 'is the fallback a different "
            "vendor?' is a measurement against the routed set rather than a constant."
        ),
    )
    available_regions: List[str] = Field(
        default_factory=list,
        description="Governed regions whose ListPromptRouters returned this router",
    )


class PromptRoutersResponse(BaseModel):
    """The account's real Bedrock prompt routers.

    Deduped by router name across governed regions — AWS default routers carry the
    same name in every region that offers them.
    """

    routers: List[PromptRouter] = Field(default_factory=list)
    total: int = 0
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(default=None, description=_REGIONS_FIELD_DESC)


# ---------------------------------------------------------------------------
# AI service continuity — HKMA ART R.5.2
#
# R.5.2 requires FOUR limbs to be assessed: concentration, continuity,
# substitutability and exit. `ConcentrationRiskCard` answered the first. These
# models carry what AWS can actually measure for the other three, and — just as
# importantly — say which limb AWS cannot answer at all.
#
# Every count here is Optional. None means the read did not answer, and it is
# never collapsed to 0: "no multi-region profile exists" and "we could not list
# profiles" are opposite findings, and a 0 would publish the first while meaning
# the second.
# ---------------------------------------------------------------------------


class ProfileFanout(BaseModel):
    """One inference profile's measured region fan-out.

    `region_count` is None when the fan-out is NOT MEASURABLE rather than small.
    A `global.*` system-defined profile routes globally by definition, yet every
    `models[].modelArn` AWS returns for it points at the LOCAL region, so the
    ARN-derived region set is 1 for all of them. Verified against the live
    account 2026-10-23: all 31 `global.*` profiles report exactly one region,
    and `GetInferenceProfile` returns a byte-identical `models` list (checked on
    all 97 profiles in the governed region — 0 differed), so no available API
    expresses a global profile's true fan-out. Reporting those as "1 region"
    would be a measured claim of no redundancy on the profiles designed to have
    the most.
    """

    id: str = Field(..., description="inferenceProfileId")
    type: str = Field("", description="SYSTEM_DEFINED | APPLICATION")
    region_count: Optional[int] = Field(
        None,
        description=(
            "Distinct regions this profile's target model ARNs resolve to. None = the "
            "fan-out is not measurable from any Bedrock API (see fanout_measurable)."
        ),
    )
    regions: List[str] = Field(default_factory=list, description="The measured region set, empty when unmeasurable")
    fanout_measurable: bool = Field(
        True,
        description="False for `global.*` profiles, whose routing AWS does not express in the model ARNs",
    )

    @model_validator(mode="after")
    def _fanout_measurable_implies_a_count(self) -> "ProfileFanout":
        """Make `fanout_measurable <-> region_count is not None` true BY CONSTRUCTION.

        Every consumer of this model guards its arithmetic on `fanout_measurable`
        and then reads `region_count`. That guard was correct only because no
        producer happened to violate the pairing; nothing enforced it. A row that
        said "measurable" while carrying `region_count=None` would reach
        `(region_count or 0) <= 1` and be published as SINGLE-REGION — an
        asserted finding of no redundancy, derived from an absence.

        Both arms normalize toward UNMEASURED rather than raising: these rows are
        rebuilt from a cross-region fan-out of this same payload, and a malformed
        peer response must degrade the one profile, not 500 the continuity read.
        A measured zero is NOT touched here: `region_count=0` is a real answer
        (the model ARNs named no region) and survives as 0 on the row.
        """
        if self.fanout_measurable and self.region_count is None:
            logger.warning(
                "ProfileFanout %s claimed fanout_measurable with no region_count; "
                "demoted to UNMEASURABLE rather than counted as single-region",
                self.id or "(no id)",
            )
            object.__setattr__(self, "fanout_measurable", False)
            object.__setattr__(self, "regions", [])
        elif not self.fanout_measurable and self.region_count is not None:
            # A declared-unmeasurable fan-out must not also publish a number a
            # consumer could read as measured. `global.*` is exactly this case:
            # the ARN-derived count is 1 and it means nothing.
            object.__setattr__(self, "region_count", None)
            object.__setattr__(self, "regions", [])
        return self


def serving_fanout_buckets(
    rows: Sequence[ProfileFanout],
) -> Tuple[int, int, int, Optional[int]]:
    """Partition profile rows into (multi, single, undetermined, max_fanout).

    THE SINGLE IMPLEMENTATION of this arithmetic. It previously existed twice —
    once in the single-region service path and once in the cross-region merge —
    and the two spellings disagreed: one used `else`, the other `(x or 0) <= 1`.
    Both folded a profile with NO resolved region into "single region".

    Three things this deliberately does not do:

      * It never coerces `None` to 0. An unmeasured fan-out is EXCLUDED from both
        counts and from the max, and lands in `undetermined`.
      * It never calls `region_count == 0` single-region. An empty measured region
        set means the profile's model ARNs named no region, so the fan-out was not
        determined — the same epistemic state as `global.*`, reached differently.
        Calling it "1 region" would assert no redundancy from a failed parse.
      * It keeps the three buckets a partition: multi + single + undetermined ==
        len(rows), so `undetermined` is the floor disclosure for the other two.

    `max_fanout` is None only when nothing was counted at all. A counted 0 is
    returned as 0, not as None.
    """
    # Narrowed to a list[int] in one step, so there is no Optional left downstream
    # for an `or 0` to creep back onto. Writing it as a list of rows and then
    # reaching for `p.region_count` per arm is what invited the original bug.
    counted: List[int] = [
        p.region_count for p in rows
        if p.fanout_measurable and p.region_count is not None
    ]
    multi = sum(1 for n in counted if n > 1)
    single = sum(1 for n in counted if n == 1)
    undetermined = len(rows) - multi - single
    max_fanout = max(counted) if counted else None
    return multi, single, undetermined, max_fanout


def serving_fanout_floor_note(multi: int, single: int, undetermined: int, total: int) -> Optional[str]:
    """The sentence that stops `multi`/`single` reading as a complete census."""
    if not undetermined:
        return None
    return (
        f"{multi + single} of {total} profile(s) had a region set this surface can "
        f"count; the other {undetermined} are reported as fan-out UNDETERMINED and "
        f"are EXCLUDED from both the multi-region and single-region counts. They are "
        f"not counted as single-region, so those two counts are floors. Causes: a "
        f"`global.*` profile, whose routing AWS does not express in the model ARNs "
        f"(GetInferenceProfile returns an identical list), or a profile whose model "
        f"ARNs resolved to no region at all."
    )


class ServingContinuity(BaseModel):
    """Limb: can model serving continue if one region is lost?

    Measured from `bedrock:ListInferenceProfiles` — a profile whose target models
    span several regions can serve from more than one. That is the only continuity
    fact these APIs expose.
    """

    measured: bool = False
    profiles_total: Optional[int] = None
    multi_region_profiles: Optional[int] = Field(
        None, description="Profiles whose measured region set has more than one region"
    )
    single_region_profiles: Optional[int] = Field(
        None,
        description=(
            "Profiles measured at EXACTLY one region — a real single-region finding. "
            "Strictly `== 1`: a profile whose model ARNs resolved to no region is not "
            "a single-region profile, it is an undetermined one."
        ),
    )
    unmeasurable_profiles: Optional[int] = Field(
        None,
        description=(
            "Profiles whose fan-out this surface cannot state, EXCLUDED from both counts "
            "above so neither reads as a complete census. Two causes: a `global.*` profile, "
            "which no Bedrock API expresses (`region_count` is None), and a profile whose "
            "model ARNs resolved to an empty region set (`region_count` is a measured 0). "
            "Neither is counted as single-region."
        ),
    )
    max_region_fanout: Optional[int] = Field(
        None,
        description=(
            "Largest counted region set. None when nothing was counted; a counted 0 is "
            "returned as 0, which is a measurement, not a gap."
        ),
    )
    profiles: List[ProfileFanout] = Field(default_factory=list)
    note: Optional[str] = None


class RouterFallback(BaseModel):
    """One prompt router's fallback target, and whether it is a different vendor."""

    name: str
    fallback_model: Optional[str] = Field(None, description="Fallback model id, ARN/account stripped")
    routed_model_count: int = 0
    vendors: List[str] = Field(default_factory=list, description="Distinct vendor namespaces across routed + fallback models")
    cross_vendor: Optional[bool] = Field(
        None,
        description=(
            "True when the fallback is a DIFFERENT vendor from the routed models. "
            "None when no fallback is declared, so there is nothing to classify."
        ),
    )


class FailoverContinuity(BaseModel):
    """Limb: is there a declared automatic fallback when a model fails?

    Measured from `bedrock:ListPromptRouters`. A router's `fallbackModel` is a real,
    AWS-declared failover target — but see `cross_vendor_fallback_routers`: on the
    live account all three routers fall back WITHIN one vendor, so they are evidence
    of intra-vendor failover and NOT of vendor substitutability.
    """

    measured: bool = False
    routers_total: Optional[int] = None
    routers_with_fallback: Optional[int] = None
    cross_vendor_fallback_routers: Optional[int] = Field(
        None, description="Routers whose fallback is a different vendor from the routed models"
    )
    same_vendor_fallback_routers: Optional[int] = Field(
        None, description="Routers that fall back to the SAME vendor — not substitutability evidence"
    )
    routers: List[RouterFallback] = Field(default_factory=list)
    note: Optional[str] = None


class ModelLifecycleRisk(BaseModel):
    """A model carrying a deprecation signal from its own `modelLifecycle` block."""

    model_config = {"protected_namespaces": ()}

    model_id: str
    provider: str = ""
    status: Optional[str] = Field(None, description="ACTIVE | LEGACY. None = AWS reported no status; never defaulted.")
    legacy_at: Optional[str] = Field(None, description="modelLifecycle.legacyTime, ISO-8601")
    end_of_life_at: Optional[str] = Field(None, description="modelLifecycle.endOfLifeTime, ISO-8601")
    days_to_end_of_life: Optional[int] = Field(
        None, description="Whole days from the read to endOfLifeTime. None when AWS published no date."
    )


class SubstitutabilityContinuity(BaseModel):
    """Limb: are the models we could switch to still going to exist?

    Measured from `bedrock:ListFoundationModels` — whose `modelLifecycle` block
    already carries `status`, `legacyTime` and `endOfLifeTime`. AVA fetched all of
    it and kept only `status`, so the dated deprecation signal was being discarded
    at the parse. This limb reads the dates.

    `lifecycle_unreported` exists because the catalog parse defaults a missing
    status to "ACTIVE". A model AWS said nothing about is not a model AWS called
    healthy, so it is counted separately and never folded into `active`.
    """

    measured: bool = False
    models_total: Optional[int] = None
    active: Optional[int] = None
    legacy: Optional[int] = None
    lifecycle_unreported: Optional[int] = Field(
        None, description="Models AWS returned with no modelLifecycle.status. NOT counted as active."
    )
    with_end_of_life_date: Optional[int] = None
    soonest_end_of_life_at: Optional[str] = None
    at_risk: List[ModelLifecycleRisk] = Field(
        default_factory=list, description="Models that are LEGACY or carry a dated end-of-life"
    )
    note: Optional[str] = None


class ExitContinuity(BaseModel):
    """Limb: is there a contractual exit strategy? NOT MEASURABLE.

    `measured` is hard-wired False. An exit strategy is a contractual artefact held
    in a vendor-management system of record; a repo-wide search found no such system
    connected to AVA, and no `bedrock` or `marketplace-catalog` operation expresses
    one. This limb exists so the gap is reported rather than silently omitted — four
    limbs are required and only three can be answered.
    """

    measured: bool = False
    note: str = Field(
        "NOT MEASURABLE from AWS. An exit strategy is contractual, held in a vendor-management "
        "system of record. No such system is connected to AVA, and no Bedrock or Marketplace "
        "Catalog operation exposes one. The only exit-strategy data in this product is a "
        "front-end fixture, which is labelled as seeded and is excluded from every verdict."
    )


class ModelContinuityResponse(BaseModel):
    """The three measurable limbs of HKMA ART R.5.2 continuity, plus the one that is not.

    `live` is True when at least one limb measured something. `limbs_measured` is the
    honest headline: 3 of 4 is the best this account can do, and the renderer must show
    the fourth as NOT ASSESSED rather than passing a 3-limb read off as complete.
    """

    limbs_total: int = Field(4, description="concentration, continuity, substitutability, exit — per R.5.2")
    limbs_measured: int = Field(0, description="How many of the four this response actually measured")
    serving: ServingContinuity = Field(default_factory=ServingContinuity)
    failover: FailoverContinuity = Field(default_factory=FailoverContinuity)
    substitutability: SubstitutabilityContinuity = Field(default_factory=SubstitutabilityContinuity)
    exit_strategy: ExitContinuity = Field(default_factory=ExitContinuity)
    establishes: List[str] = Field(
        default_factory=list, description="What this measurement DOES support, in the operator's words"
    )
    does_not_establish: List[str] = Field(
        default_factory=list, description="What a reader must NOT conclude from it"
    )
    live: bool = False
    source: str = ""
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(default=None, description=_REGIONS_FIELD_DESC)


# --- deprecated-model exposure ---------------------------------------------
#
# The join between what AWS has deprecated and what this account actually invokes. The
# arithmetic lives in core/model_lifecycle.py; these are the wire shapes.
#
# WHY A SEPARATE RESPONSE FROM `/continuity`. `substitutability` above already reports the
# catalog's lifecycle counts, and that is the right home for them - it answers "what has
# AWS deprecated". It cannot answer "does that matter to us", because it never looks at
# usage. Eight LEGACY models nobody calls and one LEGACY model the fleet depends on
# produce the same `legacy: 8`-shaped answer, and only the second is an outage with a date
# on it.
#
# WHICH USAGE PREDICATE, AND WHY IT CHANGED ON 2026-11-02. This join used to be fed
# `cloudwatch:ListMetrics`, which has a ~14-day horizon: measured in us-east-1 on
# 2026-11-02 it returns 5 ModelId dimensions, while the `/aws/bedrock/model-invocations`
# log group (120-day retention) returns 16 raw rows over 720h, canonicalizing to 9 models
# plus 1 invocation with no modelId. `anthropic.claude-sonnet-4-5-20250929-v1:0`
# is LEGACY (legacyTime 2026-10-08, EOL 2027-04-08) and was invoked 10 times in the 30-day
# window - 8 via `global.`, 1 via `us.`, 1 via a profile ARN - and appears in NONE of the 5
# ListMetrics dimensions. So `at_risk_in_use: 0` was a FALSE ALL-CLEAR produced by applying
# a 14-day memory to a question about deprecation, which is inherently about older traffic.
# The predicate used is now published on the response (`usage_predicate`,
# `usage_window_hours`, `usage_source`) rather than left to be inferred, exactly as
# `/govern/models/onboarding` publishes `invocation_source`.


class LifecycleExposureRow(BaseModel):
    """One invoked model, with the lifecycle AWS published for it."""

    model_config = {"protected_namespaces": ()}

    metric_model_id: str = Field(
        ...,
        description=(
            "The key the usage predicate reported this model under. Under the log-group "
            "predicate it is the CANONICAL id (core.model_id.canonical_model_id), which "
            "rolls the `global.`/`us.`/profile-ARN call forms of one model into ONE row "
            "instead of three. It is therefore NOT necessarily a CloudWatch dimension "
            "value: read `observed_forms` for the verbatim strings, because CloudWatch "
            "matches dimension values exactly and an alarm must name one of those. The "
            "FIELD NAME is retained because api/routes/govern_models.py "
            "`_merge_lifecycle_exposure` dedupes the cross-region merge on it."
        ),
    )
    observed_forms: List[str] = Field(
        default_factory=list,
        description=(
            "Every raw model id the usage predicate saw for this row, VERBATIM and sorted "
            "- e.g. ['global.anthropic.claude-sonnet-4-5-20250929-v1:0', "
            "'us.anthropic.claude-sonnet-4-5-20250929-v1:0']. These are the forms an alarm "
            "can name. An ARN form arrives with its account id already masked by the "
            "invocations service, so it is NOT alarmable - see "
            "EolAlarmPlanResponse.unalarmable. Empty means the predicate exposed no raw "
            "form."
        ),
    )
    invocations_in_window: Optional[int] = Field(
        None,
        description=(
            "Invocations counted by the usage predicate over `usage_window_hours`. None = "
            "the predicate identifies models without counting calls (ListMetrics does "
            "not), so it is NOT a measured zero. PER-REGION: the cross-region merge in "
            "api/routes/govern_models.py keeps one region's row rather than summing, so on "
            "the fanned-out endpoint this is the count from whichever region reported the "
            "worst lifecycle."
        ),
    )
    catalog_model_id: Optional[str] = Field(
        None,
        description=(
            "The `bedrock:ListFoundationModels` id this dimension resolved to, or null "
            "when no candidate form hit the catalog. Differs from `metric_model_id` "
            "whenever the dimension is an ARN or carries a cross-region geo prefix."
        ),
    )
    resolution: str = Field(
        ...,
        description=(
            "Which rule resolved it: exact | arn-tail | geo-prefix-stripped | "
            "arn-tail+geo-prefix-stripped | unresolved. Published because a wrong "
            "resolution is otherwise invisible in the result."
        ),
    )
    status: Optional[str] = Field(
        None,
        description=(
            "modelLifecycle.status verbatim, or null when AWS published none or the "
            "dimension did not resolve. Null is NOT a synonym for ACTIVE."
        ),
    )
    end_of_life_date: Optional[str] = None


class DeprecatedModelRow(BaseModel):
    """One deprecated model that is NOT being invoked. Context, not exposure."""

    model_config = {"protected_namespaces": ()}

    model_id: str
    status: Optional[str] = None
    end_of_life_date: Optional[str] = None


class LifecycleExposureResponse(BaseModel):
    """Deprecated-model exposure: the catalog's lifecycle field joined to real usage.

    THE FIELD TO READ FIRST IS `exposure_count`, AND THE THIRD THING TO READ IS
    `usage_predicate`. The two denominators beside the count make a 0 readable as a finding
    rather than an unrun check - but a 0 was ALSO reachable by reading the wrong SOURCE, and
    no denominator would have revealed that. "0 of 5 invoked models, catalog of 124"
    (measured 2026-10-31) was self-consistent, published both populations, and was WRONG:
    the 5 came from `cloudwatch:ListMetrics`, whose ~14-day horizon excluded the one LEGACY
    model actually in production. MEASURED AGAIN 2026-11-02 against the log group over
    720h: 1 of 9 invoked models is non-ACTIVE
    (`anthropic.claude-sonnet-4-5-20250929-v1:0`, EOL 2027-04-08, 10 invocations), against
    7 further deprecated models available but not invoked, over a catalog of 124. The stale
    line is left visible above because it was confidently wrong in the reassuring direction
    for weeks.
    """

    at_risk_in_use: List[LifecycleExposureRow] = Field(
        default_factory=list,
        description="Invoked AND marked non-ACTIVE by AWS. THE exposure.",
    )
    at_risk_available: List[DeprecatedModelRow] = Field(
        default_factory=list,
        description=(
            "Deprecated but not observed being invoked. Context only - counting these as "
            "exposure is how an 8 becomes an alarm about nothing."
        ),
    )
    active_in_use: List[LifecycleExposureRow] = Field(default_factory=list)
    unresolved_in_use: List[LifecycleExposureRow] = Field(
        default_factory=list,
        description=(
            "Invoked, but no catalog row matched any candidate form - lifecycle UNKNOWN. "
            "Kept apart from `active_in_use` deliberately: unknown is a weaker position "
            "than known-LEGACY because you cannot act on it, and folding it into active "
            "would under-report the exposure."
        ),
    )
    lifecycle_unreported_in_use: List[LifecycleExposureRow] = Field(
        default_factory=list,
        description="Resolved, but AWS published no lifecycle block. Also unknown.",
    )
    exposure_count: int = 0
    catalog_total: int = Field(
        0,
        description=(
            "Distinct catalog model ids the lifecycle read returned. ZERO means the read "
            "failed, and `live` is then false - an exposure of 0 over a catalog of 0 is "
            "not a clean bill of health."
        ),
    )
    invoked_total: int = Field(
        0,
        description=(
            "Distinct models the usage predicate reported, deduplicated, and the "
            "denominator for `exposure_count`. Counted over the RESPONSE, never over the "
            "catalog: a catalog omission would otherwise delete a model from the numerator "
            "AND the denominator at once. Under the log-group predicate the raw ids are "
            "canonicalized first, so the 16 raw rows measured in us-east-1 (one model "
            "appears under `global.`, `us.` and a profile ARN) count as 9 models - with "
            "the 1 unattributed invocation excluded and reported separately."
        ),
    )
    usage_predicate: Optional[str] = Field(
        None,
        description=(
            "THE PREDICATE THAT DECIDED 'IN USE', stated so a reader never has to infer "
            "it. Two exist in this repo and they disagree by a factor of two; the one "
            "chosen here reads the log group because `cloudwatch:ListMetrics` has a "
            "~14-day horizon and deprecation is a question about older traffic. None = not "
            "published by this producer (the cross-region merge in "
            "api/routes/govern_models.py does not forward it) - NOT 'no predicate'."
        ),
    )
    usage_window_hours: Optional[int] = Field(
        None,
        description=(
            "The trailing window the usage predicate looked over. None = not published. "
            "Read it with `usage_predicate`: an exposure of 0 means nothing deprecated was "
            "called IN THIS WINDOW, and says nothing about traffic before it."
        ),
    )
    usage_source: Optional[str] = Field(
        None,
        description=(
            "The upstream `source` string of the usage read, verbatim (e.g. "
            "'cloudwatch-logs-insights:/aws/bedrock/model-invocations'). None = not "
            "published."
        ),
    )
    usage_truncated: bool = Field(
        False,
        description=(
            "True when the usage query hit its row cap, which makes `invoked_total` and "
            "every per-row count a FLOOR - and therefore makes `exposure_count` a floor "
            "too, because a deprecated model could sit in the rows that were dropped."
        ),
    )
    unattributed_invocations: Optional[int] = Field(
        None,
        description=(
            "Invocations whose log record carried no usable modelId. Disclosed rather than "
            "folded into a row called 'unknown', which would read as a model nobody can "
            "identify instead of a log record missing a field. None = not measured."
        ),
    )
    live: bool = False
    source: str = ""
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(default=None, description=_REGIONS_FIELD_DESC)


class EolAlarmPlanResponse(BaseModel):
    """What an EOL-alarm run would do, or did. DRY RUN unless `dry_run` is False.

    UNLIKE EVERY OTHER PLANNER IN THIS CODEBASE, THIS ONE NEEDS NO CONFIGURED NUMBER. The
    AI-spend budget, the token ceilings and the quota-pressure alarms all return nothing
    until an operator supplies a figure, because a control firing at an invented threshold
    teaches people to ignore the channel. Here the threshold is structurally zero - any
    invocation of a model AWS has marked non-ACTIVE is the finding - so there is nothing to
    hold for and the plan is safe to apply as soon as the exposure is non-empty.

    AN EMPTY PLAN IS NO LONGER THE EXPECTED RESULT, and that correction is the point of
    this docstring. The planner inherited its subject set from `/lifecycle-exposure`, which
    until 2026-11-02 asked `cloudwatch:ListMetrics` what was in use - a predicate with a
    ~14-day horizon, applied to a question about deprecation. It reported 0 exposed while
    `anthropic.claude-sonnet-4-5-20250929-v1:0` (LEGACY, EOL 2027-04-08) was invoked 10
    times in 30 days, so the planner correctly built an empty plan from a false all-clear.
    The exposure now reads the log group and the plan is non-empty on this account.

    THE ALARM NAMES A RAW CALL FORM, NOT THE CANONICAL ID. CloudWatch matches dimension
    values exactly, so one deprecated model can need several alarms (`global.` and `us.`
    are separate series). Forms the predicate saw only as a masked ARN cannot be alarmed at
    all and are listed in `unalarmable` rather than silently dropped.
    """

    dry_run: bool = Field(
        True,
        description=(
            "True when NOTHING was written to CloudWatch. `applied` is the only evidence "
            "that anything was."
        ),
    )
    applied: List[str] = Field(default_factory=list)
    apply_errors: List[str] = Field(
        default_factory=list,
        description=(
            "Per-alarm failures as `name: error_code`. A partial apply is reported rather "
            "than rolled back - a half-created alarm set is still better evidence than "
            "none, and discarding the successes would hide what the account now contains."
        ),
    )
    to_create: List[str] = Field(default_factory=list)
    to_update: List[str] = Field(default_factory=list)
    unchanged: List[str] = Field(default_factory=list)
    orphaned: List[str] = Field(
        default_factory=list,
        description=(
            "AVA-owned EOL alarms whose model is no longer exposed - usually because AWS "
            "moved it back to ACTIVE or it stopped being invoked. NAMED, never "
            "auto-deleted."
        ),
    )
    specs: List[dict] = Field(
        default_factory=list,
        description=(
            "Every proposed alarm in full, each carrying its own `limitation` string, so a "
            "reader sees what the alarm cannot tell them before approving it."
        ),
    )
    unalarmable: List[str] = Field(
        default_factory=list,
        description=(
            "Exposed models for which NO alarmable CloudWatch dimension value was "
            "observed - every call form the usage predicate saw was a masked ARN, and a "
            "masked account id can never match a real dimension exactly. These are REAL "
            "EXPOSURE WITH NO ALARM, so they are named here instead of being dropped into "
            "the gap between `exposure_count` and `len(specs)`."
        ),
    )
    exposure_count: int = Field(
        0,
        description=(
            "Models that are both invoked and deprecated. The subject set. Zero means an "
            "empty plan is CORRECT, not that the planner failed. NOTE it is a count of "
            "MODELS while `specs` counts ALARMS, and the two differ in both directions: "
            "one model invoked through `global.` and `us.` needs two alarms, while a model "
            "seen only as a masked ARN gets none (see `unalarmable`)."
        ),
    )
    existing_ai_alarms: int = 0
    live: bool = False
    source: str = ""
    note: Optional[str] = None

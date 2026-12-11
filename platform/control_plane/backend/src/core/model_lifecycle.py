"""model_lifecycle — the join between what AWS has deprecated and what we actually invoke.

WHY THIS EXISTS, and it is the one failure mode this repo has already been bitten by.
Thirteen AgentCore runtimes in this account were killed by an MMDSv2 deprecation, and the
whole fleet once silently returned guidance instead of reasoning because it pointed at an
end-of-life model and the exception was swallowed. In both cases AWS had published the
change and nothing here joined that publication to what the fleet depended on. A catalog
read alone does not do it: `models/continuity` already reports the lifecycle field, but a
LEGACY model nobody invokes is a non-event while a LEGACY model the fleet depends on is an
outage with a date on it. The join is the finding.

MEASURED STATE, 2026-10-31, us-east-1, by me, via `bedrock.list_foundation_models` and
`cloudwatch.list_metrics(Namespace="AWS/Bedrock")`:

    foundation models in catalog          124
    LEGACY in catalog                       8   (2 anthropic, 2 ai21, 2 twelvelabs,
                                                 2 writer - incl. claude-sonnet-4-5
                                                 and claude-opus-4-1)
    distinct ModelId dimensions invoked      5   (via cloudwatch:ListMetrics)
    LEGACY *and* invoked                     0   <- WRONG. See the correction below.

CORRECTED 2026-11-02, and the old line above is left visible on purpose because it was
confidently wrong in the reassuring direction for weeks.

"LEGACY and invoked 0 <- the honest answer today" was FALSE.
`anthropic.claude-sonnet-4-5-20250929-v1:0` is LEGACY (legacyTime 2026-10-08, EOL
2027-04-08) and was invoked 10 times in the preceding 30 days. Cross-validated two
independent ways, which is why this is not a parsing artefact:

    log group /aws/bedrock/model-invocations   8 via `global.`, 1 via `us.`, 1 via a
                                               profile ARN  = 10
    cloudwatch:GetMetricData (Sum, 30d)        `us.` 2 + `global.` 8               = 10

TWO separate causes, both now fixed or recorded:

  1. `global` was missing from GEO_PREFIXES, so 8 of those 10 invocations resolved as
     `unresolved` rather than as a LEGACY catalog hit. Fixed below.
  2. The caller fed `_invoked_model_dimensions()` (cloudwatch:ListMetrics) into the join.
     That API only surfaces RECENTLY-ACTIVE series: measured 5 dimensions where the log
     group shows 5 at 7d, 5 at 14d and 13-14 at 30d. The LEGACY model is in none of the
     5. So the zero was an artefact of a ~14-day horizon applied to a question about
     deprecation, which is inherently about older traffic.

The lesson generalises past this module: a deprecation control must not be built on a
usage predicate with a shorter memory than the deprecation cycle. `/govern/models/
onboarding` reads the log group (120-day retention) for exactly this reason.

Both denominators are still published so a 0 cannot be read as "not checked" - but note
that a 0 here was ALSO achievable by reading the wrong source, which no denominator
would have revealed.

BECAUSE THE LIVE SUBJECT SET IS EMPTY, THE TESTS CARRY THE BRANCH. CLAUDE.md records five
unfailable gates written in one night, every one of them a fixture that never crossed the
boundary the code branches on. A planner whose production input is `[]` is precisely that
trap, so `test_model_lifecycle.py` drives the non-empty arm with a fixture in which a
LEGACY model IS invoked, and asserts the plan is non-empty there. Measuring 0 in
production and proving N in test is the only combination that means anything.

WHAT IS MEASURED VS WHAT WOULD BE INFERRED — the line this module will not cross.

  MEASURED, and used:
    - `modelLifecycle.status` ("ACTIVE" / "LEGACY"), verbatim from AWS
    - the end-of-life date, when AWS supplies one
    - the set of ModelId dimensions carrying Bedrock metric series
    - the join of those two

  INFERRED, and deliberately NOT used:
    - "a newer generation of this model exists, so upgrade". The account invokes
      `anthropic.claude-opus-4-8` while `claude-opus-5` and `claude-opus-5-5` sit in the
      same catalog, and it is tempting to call that a finding. It is not a measurement:
      AWS publishes no ordering contract over model ids, so ranking them means writing a
      version comparator over strings and presenting its opinion as AWS's. The id
      `claude-opus-4-8` next to `claude-opus-5` does not even order consistently under the
      obvious rules. Model CURRENCY is a policy question with no measured answer, so it is
      not answered here - only lifecycle, which AWS states outright.

RESOLUTION IS BY CATALOG HIT, NEVER BY ASSUMPTION. A CloudWatch `ModelId` dimension is not
always a catalog model id: the account carries all three of the shapes below. Each
candidate form is tried against the catalog and the FIRST ONE THAT HITS wins; a value that
hits nothing is reported `unresolved`, never defaulted to ACTIVE.

    arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0   ARN
    us.anthropic.claude-sonnet-5                                               geo-prefixed
    amazon.nova-pro-v1:0                                                       bare

`unresolved` is NOT a synonym for safe. It means the lifecycle of something being invoked
could not be established, which is a weaker position than LEGACY-and-known - you cannot
act on it. It is surfaced as its own bucket for the same reason `unassessed` is kept apart
from `measured` in the compliance split.

NOTHING HERE TALKS TO AWS.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Sequence, Set, Tuple

#: The lifecycle status AWS uses for a model that is not deprecated. Compared
#: case-insensitively but stored verbatim, because the value is AWS's to change and a
#: normalised copy is a second source of truth.
ACTIVE = "ACTIVE"

#: Documented cross-region inference prefixes. A profile id is `<geo>.<model-id>`, so these
#: are stripped when - and only when - the remainder hits the catalog. Listed explicitly
#: rather than matched as `^[a-z-]+\.` so a genuine model id whose vendor segment happens
#: to look like a geo (there is no such vendor today) cannot be silently rewritten.
#:
#: `global` ADDED 2026-11-02 after measuring the account, and its absence was not
#: cosmetic. Census of `bedrock:ListInferenceProfiles` in us-east-1 (99 profiles,
#: paginated): first dot-segment is `us` on 67 and `global` on 32. So the one prefix that
#: was missing is in live use on a third of the estate, while THREE of the four that were
#: listed (`eu`, `apac`, `us-gov`) appear on nothing at all.
#:
#: The concrete failure: `resolve_invoked_model("global.anthropic.claude-sonnet-4-5-
#: 20250929-v1:0", catalog)` returned `unresolved` even though the stripped id sits in the
#: catalog as LEGACY. That model is invoked, so the miss demoted a real deprecation
#: exposure into the `unresolved_in_use` bucket where nothing acts on it. `core/model_id.py
#: canonical_model_id` already handled `global.` correctly, which is why the two modules
#: disagreed about the same string.
GEO_PREFIXES: Tuple[str, ...] = ("us", "eu", "apac", "us-gov", "global")

#: How a metric dimension was resolved to a catalog id. Carried on every row because the
#: resolution is a step where a wrong answer is invisible.
RESOLVED_EXACT = "exact"
RESOLVED_ARN_TAIL = "arn-tail"
RESOLVED_GEO_PREFIX = "geo-prefix-stripped"
RESOLVED_ARN_TAIL_GEO = "arn-tail+geo-prefix-stripped"
UNRESOLVED = "unresolved"


@dataclass(frozen=True)
class CatalogModel:
    """One row of `bedrock.list_foundation_models`, reduced to what the join needs."""

    model_id: str
    #: Verbatim from `modelLifecycle.status`. `None` when AWS omitted the block entirely,
    #: which is distinct from "ACTIVE" - see `is_at_risk`.
    status: Optional[str]
    end_of_life_date: Optional[str] = None

    @property
    def is_at_risk(self) -> bool:
        """Whether AWS has marked this model as no longer current.

        A MISSING status is not at risk and not safe either - it is unknown, and it is
        counted in `lifecycle_unreported` rather than being folded into either bucket. Only
        a status AWS actually supplied, and which is not ACTIVE, counts as at risk.
        """
        if self.status is None:
            return False
        return self.status.strip().upper() != ACTIVE


@dataclass(frozen=True)
class InvokedModel:
    """One `ModelId` dimension observed carrying Bedrock metric series."""

    #: The dimension value exactly as CloudWatch returned it.
    metric_model_id: str
    #: The catalog id it resolved to, or None.
    catalog_model_id: Optional[str]
    #: Which rule resolved it. One of the RESOLVED_* constants or UNRESOLVED.
    resolution: str
    #: The catalog row, when resolved.
    catalog: Optional[CatalogModel] = None

    @property
    def is_resolved(self) -> bool:
        return self.catalog_model_id is not None


def _candidate_forms(metric_model_id: str) -> List[Tuple[str, str]]:
    """Every form of `metric_model_id` worth trying, each with the rule that produced it.

    Order matters and is the honesty-relevant part: the unmodified value is tried FIRST, so
    a dimension that is already a catalog id is never rewritten by a later rule. The ARN
    tail is tried before the geo strip because an ARN may itself carry a geo-prefixed tail,
    and the combined form is tried last.
    """
    raw = (metric_model_id or "").strip()
    if not raw:
        return []

    forms: List[Tuple[str, str]] = [(raw, RESOLVED_EXACT)]

    tail = raw.rsplit("/", 1)[-1] if "/" in raw else None
    if tail and tail != raw:
        forms.append((tail, RESOLVED_ARN_TAIL))

    def _strip_geo(value: str) -> Optional[str]:
        for geo in GEO_PREFIXES:
            prefix = geo + "."
            if value.startswith(prefix) and len(value) > len(prefix):
                return value[len(prefix):]
        return None

    stripped = _strip_geo(raw)
    if stripped:
        forms.append((stripped, RESOLVED_GEO_PREFIX))
    if tail:
        stripped_tail = _strip_geo(tail)
        if stripped_tail:
            forms.append((stripped_tail, RESOLVED_ARN_TAIL_GEO))

    # NO DE-DUPLICATION, because the four forms are provably distinct and a dedupe pass
    # here would be a branch no input can reach - uncoverable code that reads like it is
    # guarding something. The proof, since "provably" deserves showing:
    #   exact vs arn-tail        `tail != raw` is required before appending
    #   exact vs either strip    stripping a non-empty prefix always shortens
    #   arn-tail vs its strip    same, shortening
    #   arn-tail vs raw's strip  equality needs raw == "<geo>." + tail, but `tail` is the
    #                            segment after the LAST "/", so that forces `tail` to
    #                            contain a "/" - a contradiction
    #   raw's strip vs tail's    both exist only when raw and tail both carry a geo
    #                            prefix, and then they differ by raw's leading path
    # If a prefix is ever added to GEO_PREFIXES that breaks this, the resolution-order
    # tests fail rather than a silent duplicate appearing.
    return forms


def resolve_invoked_model(
    metric_model_id: str, catalog_by_id: Dict[str, CatalogModel]
) -> InvokedModel:
    """Resolve one CloudWatch `ModelId` dimension against the catalog.

    Returns an `InvokedModel` whose `catalog_model_id` is None when no candidate form hit
    the catalog. It does NOT fall back to the raw value with an assumed status: an
    unresolvable dimension has unknown lifecycle, and saying so is the point.
    """
    for form, rule in _candidate_forms(metric_model_id):
        hit = catalog_by_id.get(form)
        if hit is not None:
            return InvokedModel(
                metric_model_id=metric_model_id,
                catalog_model_id=form,
                resolution=rule,
                catalog=hit,
            )
    return InvokedModel(
        metric_model_id=metric_model_id,
        catalog_model_id=None,
        resolution=UNRESOLVED,
        catalog=None,
    )


@dataclass
class LifecycleExposure:
    """The join. Every count is accompanied by the population it was taken over.

    `at_risk_in_use` is the finding. `at_risk_available` is context - a deprecated model
    nobody calls is not an exposure, and conflating the two is how an 8 becomes an alarm
    about nothing.
    """

    #: Invoked AND marked non-ACTIVE by AWS. The exposure.
    at_risk_in_use: List[InvokedModel] = field(default_factory=list)
    #: Marked non-ACTIVE but not observed being invoked. Context only.
    at_risk_available: List[CatalogModel] = field(default_factory=list)
    #: Invoked and resolved to an ACTIVE catalog row.
    active_in_use: List[InvokedModel] = field(default_factory=list)
    #: Invoked but not resolvable to any catalog row. Lifecycle UNKNOWN - not safe.
    unresolved_in_use: List[InvokedModel] = field(default_factory=list)
    #: Resolved, but AWS supplied no lifecycle block. Also unknown, for a different reason.
    lifecycle_unreported_in_use: List[InvokedModel] = field(default_factory=list)

    #: Denominators, so no count above can be read without its population.
    catalog_total: int = 0
    invoked_total: int = 0

    @property
    def exposure_count(self) -> int:
        return len(self.at_risk_in_use)

    @property
    def is_measured(self) -> bool:
        """Whether the join rests on anything.

        An empty catalog means the lifecycle read failed, and `0 exposed` would then be a
        fabrication rather than a finding - so this is False and the surface must degrade.
        An empty INVOKED set is different: it is a legitimate measurement (nothing called
        Bedrock in the window) and leaves the exposure genuinely 0.
        """
        return self.catalog_total > 0

    @property
    def note(self) -> str:
        """The honest one-line summary, denominators included."""
        if not self.is_measured:
            return (
                "Model lifecycle could not be established: the foundation-model catalog "
                "read returned nothing, so no exposure claim is made either way."
            )
        unknown = len(self.unresolved_in_use) + len(self.lifecycle_unreported_in_use)
        base = (
            f"{self.exposure_count} of {self.invoked_total} invoked model(s) are marked "
            f"non-ACTIVE by AWS, against {len(self.at_risk_available)} further deprecated "
            f"model(s) available but not invoked, over a catalog of {self.catalog_total}."
        )
        if unknown:
            base += (
                f" {unknown} invoked model(s) have UNKNOWN lifecycle (unresolvable "
                f"dimension or no lifecycle published) and are counted in neither bucket - "
                f"unknown is not a clean bill of health."
            )
        return base


def join_usage_to_lifecycle(
    *,
    catalog: Sequence[CatalogModel],
    invoked_metric_model_ids: Iterable[str],
) -> LifecycleExposure:
    """Join observed Bedrock usage against the catalog's lifecycle field.

    `invoked_metric_model_ids` is the set of `ModelId` dimension values that carry metric
    series - i.e. models the account has actually called, not models it is entitled to.
    Duplicates are collapsed: CloudWatch lists one metric per (MetricName, ModelId), so the
    same model arrives once per metric name and summing them would report six invoked
    models where one was called.
    """
    catalog_by_id = {m.model_id: m for m in catalog if m.model_id}
    exposure = LifecycleExposure(catalog_total=len(catalog_by_id))

    seen: Set[str] = set()
    for raw in invoked_metric_model_ids:
        value = (raw or "").strip()
        if not value or value in seen:
            continue
        seen.add(value)
        row = resolve_invoked_model(value, catalog_by_id)
        if not row.is_resolved:
            exposure.unresolved_in_use.append(row)
        elif row.catalog is not None and row.catalog.status is None:
            exposure.lifecycle_unreported_in_use.append(row)
        elif row.catalog is not None and row.catalog.is_at_risk:
            exposure.at_risk_in_use.append(row)
        else:
            exposure.active_in_use.append(row)

    exposure.invoked_total = len(seen)

    in_use_catalog_ids = {
        r.catalog_model_id
        for r in (
            exposure.at_risk_in_use
            + exposure.active_in_use
            + exposure.lifecycle_unreported_in_use
        )
        if r.catalog_model_id
    }
    exposure.at_risk_available = [
        m
        for m in catalog_by_id.values()
        if m.is_at_risk and m.model_id not in in_use_catalog_ids
    ]

    # Deterministic order, so a re-plan and a rendered table do not reshuffle between runs
    # on nothing but dict ordering.
    exposure.at_risk_in_use.sort(key=lambda r: r.metric_model_id)
    exposure.active_in_use.sort(key=lambda r: r.metric_model_id)
    exposure.unresolved_in_use.sort(key=lambda r: r.metric_model_id)
    exposure.lifecycle_unreported_in_use.sort(key=lambda r: r.metric_model_id)
    exposure.at_risk_available.sort(key=lambda m: m.model_id)
    return exposure

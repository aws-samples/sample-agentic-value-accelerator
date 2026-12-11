"""Use case prioritization data models — based on the AWS Enterprise AI
Scoring & Prioritization Model v1.0 (xlsx)."""

from datetime import datetime
from enum import Enum
from typing import Annotated, Dict, List, Optional

from pydantic import BaseModel, BeforeValidator, Field
import uuid

from core.use_case_declarations import (
    DataClassifications,
    DeploymentRegions,
    RegulatoryFrameworks,
    SelectedModelId,
)
from core.use_case_scope import FOUNDRY_SLUG_RE, normalize_foundry_slug


# ---------------------------------------------------------------------------
# Enums
# ---------------------------------------------------------------------------

class AIType(str, Enum):
    TRADITIONAL_ML = "Traditional ML"
    GENERATIVE_AI = "Generative AI"
    AGENTIC_AI = "Agentic AI"


class Complexity(str, Enum):
    LOW = "Low"
    MEDIUM = "Medium"
    HIGH = "High"


class AutomationScope(str, Enum):
    AUGMENTATION = "Augmentation"
    COPILOT = "Co-pilot"
    FULL_AUTONOMY = "Full Autonomy"


class IntegrationDepth(str, Enum):
    SINGLE_BATCH = "Single-system batch"
    API_REALTIME = "API-connected real-time"
    MULTI_SYSTEM = "Multi-system orchestration"


class UseCaseStatus(str, Enum):
    CONCEPT = "Concept"
    ACTIVE = "Active"
    PILOT = "Pilot"
    PRODUCTION = "Production"
    PAUSED = "Paused"
    ARCHIVED = "Archived"


class DeploymentEnvironment(str, Enum):
    """Where a use case's agents actually run.

    Deliberately NOT derived from UseCaseStatus. A status of "Production" describes where
    the use case sits in its own lifecycle, and one use case can have agents running in
    several environments at once, so collapsing the two would assert a deployment fact
    from a governance fact. Governance surfaces need the environment to assess blast
    radius (HKMA Principle R.4 materiality), and no AWS field or tag carries it on a
    Bedrock/AgentCore estate - surveyed across all 38 agents on the reference estate: the
    only tag keys present are finopsmanaged, role, project, team and the agentcore:*
    namespace. So it has to be declared.
    """

    PROD = "prod"
    PILOT = "pilot"
    DEV = "dev"


class AutonomyScopeLevel(int, Enum):
    """Autonomy scope on the AWS Agentic AI Security Scoping Matrix, L1-L4.

    SEPARATE FROM `AutomationScope` ABOVE, AND THAT IS NOT DUPLICATION.
    `AutomationScope` has three bands (Augmentation / Co-pilot / Full Autonomy) and is a
    prioritization SCORING input, weighted into the composite. This is the four-level
    governance ladder the Govern module renders (AGENT_SCOPE_META: L1 No Agency, L2
    Prescribed Agency, L3 Supervised, L4 Full Agency) and is what risk scoring and the
    scope distribution consume.

    No mapping between them is defined anywhere in the repo, and inventing a 3-to-4
    mapping would manufacture a level the operator never chose - the difference between
    L1 "No Agency" and L2 "Prescribed Agency" has no counterpart in the three-band scale.
    So this is declared independently, and remains None until it is.
    """

    L1_NO_AGENCY = 1
    L2_PRESCRIBED = 2
    L3_SUPERVISED = 3
    L4_FULL_AGENCY = 4


class GoNoGo(str, Enum):
    GO = "GO"
    CONDITIONAL_GO = "CONDITIONAL GO"
    NO_GO = "NO GO"


# ---------------------------------------------------------------------------
# Scoring schema
# ---------------------------------------------------------------------------
# Sub-criterion weights (within-dimension) — match the xlsx exactly.
# Dimension weights (top-level) are defaults; users can override per scoring.

DIMENSION_WEIGHTS_DEFAULT: Dict[str, float] = {
    "business_value": 0.30,
    "technical_feasibility": 0.20,
    "risk_governance": 0.15,
    "org_readiness": 0.15,
    "strategic_alignment": 0.10,
    "cost_efficiency": 0.10,
}

SUB_WEIGHTS: Dict[str, Dict[str, float]] = {
    "business_value": {
        "revenue_impact": 0.25,
        "cost_savings": 0.25,
        "productivity_gains": 0.20,
        "customer_experience": 0.15,
        "scalability_potential": 0.15,
    },
    "technical_feasibility": {
        "data_readiness": 0.25,
        "technical_complexity": 0.20,
        "integration_requirements": 0.20,
        "time_to_value": 0.20,
        "talent_availability": 0.15,
    },
    "risk_governance": {
        "regulatory_compliance": 0.25,
        "data_privacy_security": 0.20,
        "ethical_bias_risk": 0.20,
        "model_reliability": 0.20,
        "autonomous_decision_risk": 0.15,
    },
    "org_readiness": {
        "data_infrastructure": 0.25,
        "process_maturity": 0.20,
        "change_management": 0.20,
        "executive_sponsorship": 0.20,
        "cross_functional_collab": 0.15,
    },
    "strategic_alignment": {
        "mission_criticality": 0.35,
        "competitive_advantage": 0.35,
        "innovation_potential": 0.30,
    },
    "cost_efficiency": {
        "implementation_cost": 0.35,
        "ongoing_operational_cost": 0.35,
        "roi_timeline": 0.30,
    },
}


# A single 1-5 score per sub-criterion. Annotated int keeps Pydantic v2 happy.
Score = Annotated[int, Field(ge=1, le=5)]


class BusinessValueScores(BaseModel):
    revenue_impact: Score = 3
    cost_savings: Score = 3
    productivity_gains: Score = 3
    customer_experience: Score = 3
    scalability_potential: Score = 3


class TechnicalFeasibilityScores(BaseModel):
    data_readiness: Score = 3
    technical_complexity: Score = 3
    integration_requirements: Score = 3
    time_to_value: Score = 3
    talent_availability: Score = 3


class RiskGovernanceScores(BaseModel):
    # `model_reliability` scores the reliability of the AI model behind a use case -
    # meaningful domain vocabulary, not a pydantic internal. Pydantic reserves the
    # `model_` prefix, so the namespace guard is disabled deliberately; renaming the
    # field would break the API contract the frontend reads.
    model_config = {"protected_namespaces": ()}

    regulatory_compliance: Score = 3
    data_privacy_security: Score = 3
    ethical_bias_risk: Score = 3
    model_reliability: Score = 3
    autonomous_decision_risk: Score = 3


class OrgReadinessScores(BaseModel):
    data_infrastructure: Score = 3
    process_maturity: Score = 3
    change_management: Score = 3
    executive_sponsorship: Score = 3
    cross_functional_collab: Score = 3


class StrategicAlignmentScores(BaseModel):
    mission_criticality: Score = 3
    competitive_advantage: Score = 3
    innovation_potential: Score = 3


class CostEfficiencyScores(BaseModel):
    implementation_cost: Score = 3
    ongoing_operational_cost: Score = 3
    roi_timeline: Score = 3


class Scores(BaseModel):
    """Container for all 26 sub-criterion scores.

    THE COUNT WAS 25 HERE UNTIL 2026-11-30 AND IT WAS WRONG. The six dimension models
    above declare 5 + 5 + 5 + 5 + 3 + 3 fields, which is 26, confirmed by walking
    `Scores.model_fields` and summing each dimension's own `model_fields` rather than by
    reading the docstring. This is the AUTHORITATIVE declaration of the scoring model, so
    the wrong number here is the one every other artefact had to disagree with: four sites
    restated 25 (including `UseCaseDrawer`'s rendered "Score 25 sub-criteria" step label,
    which reached the screen) while nineteen restated 26, among them the gate requirement
    that acts on it (`_eval_risk_tier`, REQ-07).

    AND THE DISCREPANCY HAD ALREADY BEEN MEASURED. `frontend/src/components/govern/
    README.md` carried it in a parenthesis - *"`Scores`'s own docstring ... says 'all 25
    sub-criterion scores'; the six dimension models declare 5+5+5+5+3+3 fields, and 26 is
    the measured leaf count"* - so somebody did the arithmetic, wrote it down somewhere a
    reader of the README would see it, and left both the docstring and the rendered string
    saying 25. A correction parked in prose beside the code is not a fix; it is a second
    artefact to keep in sync. Fixed at the source, in the renderer, and in the two comments
    that restated it.

    Do NOT re-derive this count by hand. `sum(len(f.annotation.model_fields) for f in
    Scores.model_fields.values())` is the population, and adding a sub-criterion changes it
    without changing this sentence.
    """
    business_value: BusinessValueScores = Field(default_factory=BusinessValueScores)
    technical_feasibility: TechnicalFeasibilityScores = Field(default_factory=TechnicalFeasibilityScores)
    risk_governance: RiskGovernanceScores = Field(default_factory=RiskGovernanceScores)
    org_readiness: OrgReadinessScores = Field(default_factory=OrgReadinessScores)
    strategic_alignment: StrategicAlignmentScores = Field(default_factory=StrategicAlignmentScores)
    cost_efficiency: CostEfficiencyScores = Field(default_factory=CostEfficiencyScores)


class DimensionWeights(BaseModel):
    """Top-level dimension weights. Must sum to 1.0 (validated server-side)."""
    business_value: float = 0.30
    technical_feasibility: float = 0.20
    risk_governance: float = 0.15
    org_readiness: float = 0.15
    strategic_alignment: float = 0.10
    cost_efficiency: float = 0.10


class ComputedScore(BaseModel):
    """Computed dimension subtotals + composite + verdict."""
    dimension_subtotals: Dict[str, float]
    composite: float
    risk_score: int  # 0-25 = max(likelihood) x max(impact); approximated from sub-scores
    readiness_score: float
    go_no_go: GoNoGo


# ---------------------------------------------------------------------------
# Use case shape
# ---------------------------------------------------------------------------

def _coerce_foundry_slug(value: object) -> Optional[str]:
    """Normalise and validate a Foundry slug at the boundary.

    Three outcomes, deliberately distinct:
      - None / blank -> None. The use case simply has no Foundry deployment yet, and the
        attribute is then omitted from the stored item entirely (see
        ``PrioritizationService._to_item``). An empty string is never stored: a sentinel in
        a join key is a fabricated join.
      - a well-formed slug -> stripped, lowercased, with a leading ``foundry-`` removed, so
        a value copied off ``template_id="foundry-<slug>"`` and a value copied off a LiteLLM
        virtual key's ``metadata["use_case"]`` converge on the same token. That matches the
        derivation already in ``services/deployment_hooks.py``.
      - anything else -> ValueError. A typo must be rejected here rather than quietly
        collapsing to None, which downstream reads as "this use case has no Foundry
        deployment" and hides the broken reference.
    """
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("foundry_slug must be a string")
    if not value.strip():
        return None
    slug = normalize_foundry_slug(value)
    if slug is None:
        raise ValueError(
            "foundry_slug must be a Foundry slug matching "
            f"{FOUNDRY_SLUG_RE.pattern} (lowercase letters, digits, underscore, hyphen); "
            f"got {value!r}"
        )
    return slug


# The Foundry slug is the use case's outward join key. It is an identifier, normalised on
# the way in, so the coercion belongs to the type rather than to each declaration site -
# UseCaseUpdate re-declares every field instead of inheriting, and a second hand-written
# validator there is how the two would drift.
FoundrySlug = Annotated[Optional[str], BeforeValidator(_coerce_foundry_slug)]


class UseCaseBase(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    description: Optional[str] = Field(default="", max_length=2000)
    ai_type: AIType = AIType.GENERATIVE_AI
    business_domain: Optional[str] = Field(default="", max_length=80)
    complexity: Complexity = Complexity.MEDIUM
    automation_scope: AutomationScope = AutomationScope.COPILOT
    integration_depth: IntegrationDepth = IntegrationDepth.API_REALTIME
    business_owner: Optional[str] = Field(default="", max_length=120)
    technical_owner: Optional[str] = Field(default="", max_length=120)
    target_go_live: Optional[str] = Field(default="", max_length=40)
    status: UseCaseStatus = UseCaseStatus.CONCEPT
    # Link to the Reference Catalog use case this record was instantiated from
    # (the Catalog_Reference). Null for standalone free-form scoring records.
    # Holds a `catuc-<10hex>` id from the SQL `catalog_use_case` table - NOT a `uc-` id,
    # and never this record's own `use_case_id`. See the namespace note below.
    catalog_use_case_id: Optional[str] = Field(default=None, max_length=64)
    # Link to the Foundry slug (e.g. "kyc_banking"): the token that actually reaches
    # deployment records as template_id="foundry-<slug>" and reaches FinOps spend as a
    # LiteLLM virtual key's metadata["use_case"]. This is the outward join key that makes a
    # uc- use case addressable from spend and deployments.
    #
    # It is deliberately a SEPARATE field from catalog_use_case_id above, which points at a
    # design-time template in the Reference Catalog. Different namespace, different
    # cardinality: one catalog template per record, versus a deployment-and-spend token
    # that needs its own index. Reusing catalog_use_case_id for both would look free today
    # (all live records have it empty) and would silently overwrite the spend join key the
    # first time a use case is instantiated from the catalog.
    #
    # CORRECTED. "Different namespace" above was an aspiration stated as a fact, and it was
    # FALSE as written: the catalog's EntitySpec for "use-cases" carried id_prefix="uc", so
    # `transformation_value_model_service.create` and `seed_importer.import_document` both
    # minted catalog ids from the SAME `f"{prefix}-{uuid4().hex[:10]}"` expression as the
    # `use_case_id` default_factory in this file. One generator, one shape, ONE namespace -
    # and 68 catalog ids ship in seed.json that satisfy UC_ID_RE while no `USECASE#<id>`
    # item exists for any of them. Anything that validated an id with `is_valid_uc_id` and
    # then trusted it as a registered-use-case anchor would have accepted all 68.
    #
    # The namespaces ARE distinct now, and making the sentence true required changing the
    # DATA, not the comment: the catalog prefix is `catuc`, so a catalog id fails UC_ID_RE
    # on its first three characters. A collision was never detectable by inspection - both
    # sides were `uc-` plus 10 lowercase hex - which is exactly why the fix is a prefix and
    # not a validation rule. Existing rows are rewritten by
    # `migrations/002_catalog_use_case_id_prefix.py`; a re-seed alone cannot fix them
    # because the importer skips rows whose `source_ref` is already present.
    foundry_slug: FoundrySlug = Field(
        default=None,
        max_length=64,
        description="Foundry slug (concept C) linking this use case to its deployments and "
                    "LiteLLM spend. Omitted when the use case has no Foundry deployment.",
    )
    # ─────────────── Declared governance attributes ───────────────
    # Both are None until an operator declares them, and both stay None rather than taking
    # a plausible default, because every consumer treats them as MEASURED governance facts.
    # HKMA Principle A.3 requires an inventory recording a use case's risk classification,
    # lifecycle and approval status and key controls; `business_owner`, `status` and the
    # scoring already cover most of it, and these two close the gap AWS cannot.
    deployment_environment: Optional[DeploymentEnvironment] = Field(
        default=None,
        description=(
            "Where this use case's agents run. None until declared - no AWS tag or field "
            "carries it, so it is unmeasurable from the estate itself. Never inferred from "
            "`status`: that is the use case's lifecycle position, not a deployment fact, "
            "and one use case can span environments."
        ),
    )
    autonomy_scope_level: Optional[AutonomyScopeLevel] = Field(
        default=None,
        description=(
            "Autonomy scope L1-L4 on the AWS Agentic AI Security Scoping Matrix. None "
            "until declared. Distinct from `automation_scope`, which is a three-band "
            "scoring input - see AutonomyScopeLevel for why no mapping between them is "
            "defined."
        ),
    )
    # ─────────────── Four more declared governance attributes ───────────────
    #
    # ADDITIVE AND SPARSE. All four are Optional with a None default, nothing computes from
    # them, and `compute()` below is untouched - so an existing record written before they
    # existed keeps loading (`_from_item` rehydrates from the `data` blob alone and pydantic
    # fills the default), and an UNDECLARED field never acquires a value by arithmetic. That
    # last part is the standing hazard in this file: every one of the 26 sub-scores defaults
    # to 3, so an entirely unscored use case computes a mid-scale risk of 9 and a verdict of
    # 'CONDITIONAL GO' - which is why `scoring_is_default` exists to expose it. None of these
    # four feeds a score, a weight or a verdict, and none of them has a non-None default.
    #
    # The vocabularies, the regexes and the coercions live in
    # `core/use_case_declarations.py`, not here. This module is the shared PLAN record, so
    # the whole of this change to it is four field declarations below, four matching ones on
    # UseCaseUpdate, and the import above.
    #
    # WHY FOUR FIELDS AND NOT ONE NESTED OBJECT: they are read individually by four separate
    # approval-gate requirements (REQ-03, REQ-04, REQ-06, REQ-08 in
    # `models/govern_use_case_gates.py`), and `UseCaseScopeResolver._load_governance_map`
    # reads the stored blob key by key - a nested object would make a record written before
    # the nesting indistinguishable from one that declares nothing inside it.
    selected_model_id: SelectedModelId = Field(
        default=None,
        description=(
            "The model this use case selected - a Bedrock model id, a cross-region id, a "
            "LiteLLM provider-qualified id or an application inference profile id. None "
            "until declared. DISTINCT FROM `ai_type`, which is a category (Traditional ML "
            "/ Generative AI / Agentic AI) and not a model choice; the two are not "
            "derivable from one another in either direction. Never an ARN - that would "
            "carry an account id into every response built from this record."
        ),
    )
    deployment_regions: DeploymentRegions = Field(
        default=None,
        description=(
            "The AWS regions this use case is approved to run in, as region codes. None "
            "until declared, and never an empty list. DISTINCT FROM "
            "`deployment_environment` (prod / pilot / dev), which says WHICH TIER the "
            "agents run in and not WHERE; and distinct from the regions the fleet read "
            "discovers an agent in, because a region something was found in is not a "
            "region somebody specified - an undeclared region carrying a live agent is the "
            "finding, and it is only visible if the two facts stay separate."
        ),
    )
    data_classifications: DataClassifications = Field(
        default=None,
        description=(
            "The classes of data this use case was declared to handle, from the controlled "
            "vocabulary in core/use_case_declarations.DATA_CLASSIFICATIONS. None until "
            "declared; ['none-apply'] when assessed and none apply; never an empty list. "
            "This is a DECLARATION about the use case, not a runtime control: PII/PHI/PCI "
            "detection exists separately as a guardrail `sensitiveInformationPolicy`, which "
            "says what is filtered rather than what this use case handles - so a guardrail "
            "cannot answer this and this cannot be read as evidence of filtering."
        ),
    )
    regulatory_frameworks: RegulatoryFrameworks = Field(
        default=None,
        description=(
            "The frameworks this use case is in scope of, from the controlled vocabulary in "
            "core/use_case_declarations.REGULATORY_FRAMEWORKS - whose fifteen "
            "catalog-backed terms are DERIVED from the org-level compliance catalog's own "
            "framework ids, so the spelling is the catalog's. None until declared; "
            "['none-apply'] when assessed and none apply; never an empty list. The "
            "unset/none-apply distinction is load-bearing rather than tidy: a fair-lending "
            "applicability test that reads an absent mapping as an absent obligation passes "
            "every use case nobody has assessed."
        ),
    )


class UseCaseCreate(UseCaseBase):
    scores: Optional[Scores] = None
    weights: Optional[DimensionWeights] = None


class UseCaseUpdate(BaseModel):
    """Partial update — all fields optional."""
    name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    description: Optional[str] = Field(default=None, max_length=2000)
    ai_type: Optional[AIType] = None
    business_domain: Optional[str] = Field(default=None, max_length=80)
    complexity: Optional[Complexity] = None
    automation_scope: Optional[AutomationScope] = None
    integration_depth: Optional[IntegrationDepth] = None
    business_owner: Optional[str] = Field(default=None, max_length=120)
    technical_owner: Optional[str] = Field(default=None, max_length=120)
    target_go_live: Optional[str] = Field(default=None, max_length=40)
    status: Optional[UseCaseStatus] = None
    scores: Optional[Scores] = None
    weights: Optional[DimensionWeights] = None
    catalog_use_case_id: Optional[str] = Field(default=None, max_length=64)
    # Re-declared, not inherited: this model does not extend UseCaseBase. A partial update
    # applies only the fields it names (the service drops None), so a slug can be SET or
    # CHANGED through here but not cleared - clearing needs an explicit sentinel and is out
    # of scope for this change.
    foundry_slug: FoundrySlug = Field(default=None, max_length=64)
    # Same partial-update semantics as foundry_slug above: settable and changeable here,
    # not clearable. Both are governance declarations, so an accidental clear would quietly
    # return the fleet's scope and environment to "not determined".
    deployment_environment: Optional[DeploymentEnvironment] = None
    autonomy_scope_level: Optional[AutonomyScopeLevel] = None
    # Same partial-update semantics as the two above, and the same deliberate limit: these
    # four are SETTABLE and CHANGEABLE here, not CLEARABLE. `PrioritizationService.update`
    # drops None before applying, so omitting a field leaves the stored declaration alone -
    # which is what makes a partial update safe, and is also why `null` cannot mean "undo
    # this declaration". Clearing needs an explicit sentinel and is out of scope for this
    # change; for the two list fields, `['none-apply']` is a DIFFERENT operation (it records
    # an assessment) and must not be offered as a way to clear one.
    selected_model_id: SelectedModelId = None
    deployment_regions: DeploymentRegions = None
    data_classifications: DataClassifications = None
    regulatory_frameworks: RegulatoryFrameworks = None


class UseCase(UseCaseBase):
    use_case_id: str = Field(default_factory=lambda: f"uc-{uuid.uuid4().hex[:10]}")
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)
    created_by: Optional[str] = None
    scores: Scores = Field(default_factory=Scores)
    weights: DimensionWeights = Field(default_factory=DimensionWeights)
    computed: Optional[ComputedScore] = None


# ---------------------------------------------------------------------------
# Scoring helpers
# ---------------------------------------------------------------------------

# Risk & readiness sub-criteria are inverted in the xlsx (higher score = less
# risk / more readiness). For the Risk Score gate (0-25), we convert back to a
# 1-5 likelihood/impact view: lower scores mean MORE risk, so risk = 5 - score
# for the highest-risk sub-criterion times its inverse.
#
# Concretely we approximate the spreadsheet's risk score as:
#    likelihood = 6 - min(risk_governance scores)
#    impact     = 6 - min(autonomous_decision_risk, model_reliability)
#    risk_score = likelihood * impact   (capped at 25)
#
# Readiness composite is the weighted average of the org_readiness dimension
# scores (still 1-5).

def compute_dimension_subtotal(
    dim_scores: Dict[str, int],
    sub_weights: Dict[str, float],
) -> float:
    return sum(dim_scores[k] * sub_weights[k] for k in sub_weights)


def compute(use_case: UseCase) -> ComputedScore:
    """Compute weighted subtotals, composite, risk and readiness, and Go/No-Go."""
    s = use_case.scores
    w = use_case.weights

    bv = compute_dimension_subtotal(s.business_value.model_dump(), SUB_WEIGHTS["business_value"])
    tf = compute_dimension_subtotal(s.technical_feasibility.model_dump(), SUB_WEIGHTS["technical_feasibility"])
    rg = compute_dimension_subtotal(s.risk_governance.model_dump(), SUB_WEIGHTS["risk_governance"])
    orr = compute_dimension_subtotal(s.org_readiness.model_dump(), SUB_WEIGHTS["org_readiness"])
    sa = compute_dimension_subtotal(s.strategic_alignment.model_dump(), SUB_WEIGHTS["strategic_alignment"])
    ce = compute_dimension_subtotal(s.cost_efficiency.model_dump(), SUB_WEIGHTS["cost_efficiency"])

    subtotals = {
        "business_value": round(bv, 4),
        "technical_feasibility": round(tf, 4),
        "risk_governance": round(rg, 4),
        "org_readiness": round(orr, 4),
        "strategic_alignment": round(sa, 4),
        "cost_efficiency": round(ce, 4),
    }

    composite = (
        bv * w.business_value
        + tf * w.technical_feasibility
        + rg * w.risk_governance
        + orr * w.org_readiness
        + sa * w.strategic_alignment
        + ce * w.cost_efficiency
    )
    composite = round(composite, 4)

    rg_scores = s.risk_governance.model_dump()
    likelihood = 6 - min(rg_scores.values())
    impact = 6 - min(rg_scores["autonomous_decision_risk"], rg_scores["model_reliability"])
    risk_score = max(1, min(25, likelihood * impact))

    readiness_score = round(orr, 4)

    # Verdict matches the xlsx Go/No-Go thresholds (Scoring Criteria & Weights):
    #   GO            composite >= 3.5  AND  risk <= 15  AND  readiness >= 3.0
    #   NO GO         composite <  2.5  OR   risk >  20  OR   readiness <  2.0
    #   CONDITIONAL   everything in between
    if composite >= 3.5 and risk_score <= 15 and readiness_score >= 3.0:
        verdict = GoNoGo.GO
    elif composite < 2.5 and risk_score > 20 and readiness_score < 2.0:
        verdict = GoNoGo.NO_GO
    else:
        verdict = GoNoGo.CONDITIONAL_GO

    return ComputedScore(
        dimension_subtotals=subtotals,
        composite=composite,
        risk_score=int(risk_score),
        readiness_score=readiness_score,
        go_no_go=verdict,
    )

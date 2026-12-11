"""Govern Posture — real AWS security/compliance posture, read-through GET routes."""

import logging
from typing import Optional

from fastapi import APIRouter, Depends

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_ai_census import AiServiceCensusResponse
from models.govern_config_conformance_packs import ConformancePacksResponse
from models.govern_cspm_standards import CspmStandardsResponse
from models.govern_posture import ConfigCompliance, ConfigRuleDetail
from models.govern_resilience_assurance import ResilienceAssuranceResponse
from services.govern_ai_service_census_service import GovernAiServiceCensusService
from services.govern_config_conformance_packs_service import (
    GovernConfigConformancePacksService,
)
from services.govern_cspm_standards_service import GovernCspmStandardsService
from services.govern_posture_service import GovernPostureService
from services.govern_resilience_assurance_service import GovernResilienceAssuranceService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/posture", tags=["govern-posture"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_posture", region_scope.SINGLE_REGION, prefix="/govern/posture")

_resilience_svc: Optional[GovernResilienceAssuranceService] = None
_census_svc: Optional[GovernAiServiceCensusService] = None


def get_service() -> GovernPostureService:
    def _build() -> GovernPostureService:
        return GovernPostureService(region=settings.GOVERN_AWS_REGION)

    return aws_clients.process_cached("govern_posture:get_service", _build)


def get_resilience_service() -> GovernResilienceAssuranceService:
    """Lazily built. Takes its region from `region_config.get_governed_regions()[0]`
    rather than from `settings.GOVERN_AWS_REGION` directly, so a governed-region
    config change is picked up by the same accessor the rest of Govern uses."""
    global _resilience_svc
    if _resilience_svc is None:
        _resilience_svc = GovernResilienceAssuranceService()
    return _resilience_svc


def get_census_service() -> GovernAiServiceCensusService:
    global _census_svc
    if _census_svc is None:
        _census_svc = GovernAiServiceCensusService()
    return _census_svc


def get_conformance_packs_service() -> GovernConfigConformancePacksService:
    """AWS Config conformance packs. `process_cached`, matching `get_service` above.

    NOT ISO/IEC 42001 conformance - that is `govern_conformance_service`, a different
    meaning of the word, and nothing here reads it.
    """

    def _build() -> GovernConfigConformancePacksService:
        return GovernConfigConformancePacksService(region=settings.GOVERN_AWS_REGION)

    return aws_clients.process_cached("govern_posture:conformance_packs", _build)


def get_cspm_standards_service() -> GovernCspmStandardsService:
    def _build() -> GovernCspmStandardsService:
        return GovernCspmStandardsService(region=settings.GOVERN_AWS_REGION)

    return aws_clients.process_cached("govern_posture:cspm_standards", _build)


@router.get("/config-compliance", response_model=ConfigCompliance)
def get_config_compliance(_=Depends(require_role(Role.VIEWER))):
    """AWS Config rule compliance summary (config:DescribeComplianceByConfigRule)."""
    return get_service().get_config_compliance()


@router.get("/config-rule-detail", response_model=ConfigRuleDetail)
def get_config_rule_detail(_=Depends(require_role(Role.VIEWER))):
    """Which specific Config rules are non-compliant + a sample of failing resources."""
    return get_service().get_rule_detail()


# --------------------------------------------------------------------------
# Resilience / assurance, and the AI-service census
# --------------------------------------------------------------------------
#
# REGISTERED ON THIS EXISTING ROUTER ON PURPOSE. Both endpoints are read-through
# GETs over real AWS security/compliance posture, which is exactly what this
# module's docstring already scopes, and `govern_posture_router` is already wired
# in main.py (twice — once plain and once under ROOT_PATH) via
# api/routes/__init__.py. So neither main.py nor api/routes/__init__.py needs a
# line, and five sibling agents editing those two files cannot collide with this.
# This router carried only two routes, so it is also the lowest-contention host
# available.
#
# Both handlers are `def`, NOT `async def`. The services underneath them are
# synchronous boto3 fan-outs; an `async def` handler would run that fan-out on the
# single event loop and block every other request for its duration — measured in
# this codebase as a 52.7s POST that pushed a concurrent `/ping` to a timeout.
# FastAPI dispatches a `def` handler to a threadpool instead.


@router.get("/resilience-assurance", response_model=ResilienceAssuranceResponse)
def get_resilience_assurance(_=Depends(require_role(Role.VIEWER))):
    """Five independent resilience/assurance reads for HKMA ART's Resilience pillar.

    wellarchitected:ListWorkloads + ListLenses, resiliencehub:ListApps +
    ListAppAssessments + ListResiliencyPolicies (the RTO/RPO source),
    fis:ListExperimentTemplates + ListExperiments, wafv2:ListWebACLs at BOTH
    REGIONAL and CLOUDFRONT scope, and artifact:ListReports.

    `live` is a FLOOR, not a completeness claim — render `limbs_measured` /
    `limbs_total` beside any badge derived from it. Every count is Optional: None
    means the read did not happen, 0 means it happened and the answer is zero.
    """
    return get_resilience_service().get_resilience_assurance()


@router.get("/ai-service-census", response_model=AiServiceCensusResponse)
def get_ai_service_census(_=Depends(require_role(Role.VIEWER))):
    """A bounded census of managed AI resources OUTSIDE Bedrock, in one region.

    Thirteen list calls across ten AWS AI services (Comprehend, Rekognition,
    Textract, Transcribe, Translate, Polly, Kendra, Personalize, Forecast,
    Q Business). Needs no telemetry of any kind — it enumerates each service's
    control plane — which is what separates a zero here from the shadow-AI
    detector's zero over a CloudWatch metric stream that does not exist.

    Read `bedrock_only_supportable` rather than inferring from
    `resources_found == 0`: it is True only when EVERY service was measured and
    every one returned zero, because an unmeasured service cannot be called empty.
    """
    return get_census_service().get_ai_service_census()


# --------------------------------------------------------------------------
# AWS Config conformance packs, and Security Hub CSPM standards posture
# --------------------------------------------------------------------------
#
# REGISTERED ON THIS EXISTING ROUTER, for the reason already recorded above: both are
# read-through GETs over real AWS security/compliance posture, which is what this module's
# docstring scopes, and `govern_posture_router` is already wired in main.py via
# api/routes/__init__.py - so neither of those two files needs a line.
#
# Both handlers are `def`, NOT `async def`. The services underneath are synchronous boto3
# fan-outs and the CSPM one makes a paginated findings walk measured at 8.1s; on the event
# loop that would block every other request for its duration.
#
# ADDING THESE TWO MOVED THE ROUTE-HANDLER CENSUS, and the five sites that state it were
# updated in the same change - see tests/test_route_handler_census_is_current.py, which
# pins the pair in core/threadpool.py, main.py, api/routes/health.py,
# tests/test_threadpool_sizing.py and docker-compose.yaml.


@router.get("/config-conformance-packs", response_model=ConformancePacksResponse)
def get_config_conformance_packs(_=Depends(require_role(Role.VIEWER))):
    """AWS Config CONFORMANCE PACKS and their per-rule compliance, fully paginated.

    config:DescribeConformancePacks (the population, and the only call that sets `live`),
    DescribeConformancePackStatus (the CloudFormation deployment state - a pack can exist
    while its stack is CREATE_FAILED), GetConformancePackComplianceSummary (AWS's own
    per-pack roll-up, chunked at the service model's own 5-name maximum), and
    DescribeConformancePackCompliance per pack (the rule-level verdicts).

    NOT ISO/IEC 42001 conformance records - a different meaning of the word. See
    /govern/conformance for those.

    READ `measured_zero`, NOT `total == 0`. A successful read of an account with no
    conformance packs is `live=true, total=0, measured_zero=true`; a refused read is
    `live=false, total=0, measured_zero=false`. The two are indistinguishable from `total`
    alone, and zero packs is not a compliance verdict - it is zero pack-based assurance.

    `pct_packs_compliant` is null whenever no pack has a verdict, so an empty population
    cannot render as 100%.
    """
    return get_conformance_packs_service().get_conformance_packs()


@router.get("/cspm-standards", response_model=CspmStandardsResponse)
def get_cspm_standards(_=Depends(require_role(Role.VIEWER))):
    """Security Hub CSPM enabled STANDARDS and their control-level posture.

    securityhub:GetEnabledStandards (the population, and the only call that sets `live`),
    DescribeStandards (the catalog, for names and the available-standards denominator),
    DescribeStandardsControls per standard (the control population and each control's
    ENABLED/DISABLED state), and GetFindings narrowed by
    ComplianceAssociatedStandardsId (the only place a control's PASS/FAIL verdict exists).

    THE API LIMIT, published as `control_status_is_enablement_not_verdict`: no Security Hub
    CSPM API returns a control's compliance verdict. ControlStatus,
    SecurityControlStatus and AssociationStatus are all ENABLED/DISABLED. That is why
    enablement and verdict carry separate `*_measured` flags, and why
    `ListStandardsControlAssociations` / `BatchGetSecurityControls` were not used for the
    population - both require the control id as INPUT, which is the thing being looked up.

    READ `controls_unknown`. Measured on the demo account 2026-11-30: one enabled standard
    (PENDING), 366 enabled controls, 85 with a verdict - so 281 unknown.
    `pct_controls_passing` is null when the verdict population is empty, partial or
    truncated, so "0 of 0 failing" can never render as 100% compliant.
    """
    return get_cspm_standards_service().get_standards_posture()

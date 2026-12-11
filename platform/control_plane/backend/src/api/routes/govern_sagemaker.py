"""Govern SageMaker — live SageMaker control evaluation data.

Read-through GET routes (no CRUD). Follows the govern slice route pattern —
lazy service singleton reading settings, honest live/fallback responses.

Endpoints:
  - GET /govern/sagemaker/models        -> SageMaker deployed models
  - GET /govern/sagemaker/endpoints     -> Inference endpoints with status
  - GET /govern/sagemaker/model-registry -> Registered model packages
  - GET /govern/sagemaker/clarify-jobs  -> Clarify bias/explainability jobs
  - GET /govern/sagemaker/model-cards   -> Model Cards for governance/documentation
  - GET /govern/sagemaker/lineage       -> ML Lineage graph (artifacts/contexts/associations)
  - GET /govern/sagemaker/model-monitor -> Model Monitor data-quality drift (baseline vs capture)
"""

import logging

from typing import List

from fastapi import APIRouter, Depends, HTTPException, Query

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_sagemaker import (
    ClarifyJobsResponse,
    FeatureAttributionResponse,
    ModelCardsResponse,
    ModelLineageResponse,
    ModelMonitorResponse,
    ModelRegistryResponse,
    SageMakerEndpointsResponse,
    SageMakerModelsResponse,
)
from services.govern_model_attribution_service import (
    GovernModelAttributionService,
)
from services.govern_sagemaker_service import GovernSageMakerService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/sagemaker", tags=["govern-sagemaker"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_sagemaker", region_scope.SINGLE_REGION, prefix="/govern/sagemaker")


def get_service() -> GovernSageMakerService:
    def _build() -> GovernSageMakerService:
        return GovernSageMakerService(region=settings.GOVERN_AWS_REGION)

    return aws_clients.process_cached("govern_sagemaker:get_service", _build)


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/models", response_model=SageMakerModelsResponse)
def get_models(
    max_results: int = Query(default=100, ge=1, le=500, description="Maximum number of models to return"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Real SageMaker deployed models (sagemaker:ListModels)."""
    return get_service().get_models(max_results=max_results)


@router.get("/endpoints", response_model=SageMakerEndpointsResponse)
def get_endpoints(
    max_results: int = Query(default=100, ge=1, le=500, description="Maximum number of endpoints to return"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Real SageMaker inference endpoints with status (sagemaker:ListEndpoints)."""
    return get_service().get_endpoints(max_results=max_results)


@router.get("/model-registry", response_model=ModelRegistryResponse)
def get_model_registry(
    max_results: int = Query(default=100, ge=1, le=500, description="Maximum number of model packages to return"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Real SageMaker Model Registry packages (sagemaker:ListModelPackages)."""
    return get_service().get_model_registry(max_results=max_results)


@router.get("/clarify-jobs", response_model=ClarifyJobsResponse)
def get_clarify_jobs(
    max_results: int = Query(default=100, ge=1, le=500, description="Maximum number of Clarify jobs to return"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Real SageMaker Clarify bias/explainability processing jobs (sagemaker:ListProcessingJobs filtered)."""
    return get_service().get_clarify_jobs(max_results=max_results)


@router.get("/feature-attribution", response_model=FeatureAttributionResponse)
def get_feature_attribution(
    instance: str = Query(
        default="49,29,19,12",
        description=(
            "Comma-separated feature values to explain, in the endpoint's column order "
            "(f1,f2,f3,f4). The default is a real high-risk point the model scores at 0.978."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """EXACT Shapley feature attributions, from real invocations of a live endpoint.

    WHY THIS EXISTS RATHER THAN A CLARIFY JOB. SageMaker Clarify refuses to run here --
    `create_processing_job` returns `ValidationException: SageMaker Clarify processing is in
    maintenance mode and is not available to new customers`. A valid `analysis_config.json`
    has sat unused in S3 since 2026-09-01 with an empty results prefix beside it, because
    whoever prepared that job hit the same wall. This is AWS's own documented replacement
    (`clarify-availability-change`, "Replacing model explainability"), which says the SHAP
    library is the engine Clarify uses and to use it directly.

    COMPUTED EXACTLY, NOT SAMPLED. Four features is 2^4 = 16 coalitions, so the exact
    Shapley value is affordable and there is no approximation error to report. Above
    `MAX_EXACT_FEATURES` the service REFUSES rather than silently switching to sampling,
    because "exact" and "estimated" are different claims.

    READ THE `efficiency_gap` BEFORE THE NUMBERS. The Shapley efficiency axiom requires the
    attributions to sum to `f(x) - f(baseline)` exactly; the gap reports the deviation. A
    non-zero value means the computation is WRONG rather than imprecise. Measured 0.0 on
    this endpoint.

    AND READ `dataset_caveat`. The attributions are real, the endpoint is real, every
    prediction is a real `InvokeEndpoint` -- and the model's features are synthetic
    (`f1`-`f4` integer sequences from a seeded dataset). "SageMaker really computed this"
    and "this tells you about production" are different claims and the first is easy to
    present as the second.

    IT COSTS REAL INVOCATIONS. 2^n per explained instance, billed and CloudTrail-logged.
    VIEWER because it creates nothing and changes nothing, but it is not free -- which
    "read-only" alone does not convey.
    """
    vals: List[float] = []
    for part in (instance or "").split(","):
        part = part.strip()
        if not part:
            continue
        try:
            vals.append(float(part))
        except ValueError:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"instance value {part!r} is not a number. Expected comma-separated "
                    "numerics in the endpoint's column order (f1,f2,f3,f4)."
                ),
            )
    region = settings.GOVERN_AWS_REGION or settings.AWS_REGION
    return GovernModelAttributionService(region=region).explain(vals)


@router.get("/model-cards", response_model=ModelCardsResponse)
def get_model_cards(
    max_results: int = Query(default=100, ge=1, le=500, description="Maximum number of model cards to return"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Real SageMaker Model Cards for model governance and documentation (sagemaker:ListModelCards)."""
    return get_service().get_model_cards(max_results=max_results)


@router.get("/lineage", response_model=ModelLineageResponse)
def get_lineage(
    max_results: int = Query(default=100, ge=1, le=500, description="Maximum number of lineage entities per type to return"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Real SageMaker ML Lineage graph.

    Composed from sagemaker:ListArtifacts, sagemaker:ListContexts, and
    sagemaker:ListAssociations. Returns an empty (but live=True) graph when the
    account has no lineage entities — the honest outcome, not a fabricated graph.
    """
    return get_service().get_lineage(max_results=max_results)


@router.get("/model-monitor", response_model=ModelMonitorResponse)
def get_model_monitor(
    _=Depends(require_role(Role.VIEWER)),
):
    """Real SageMaker Model Monitor data-quality drift.

    Reads the seeded analyzer run's baseline constraints/statistics and the
    monitor-results constraint_violations.json + statistics.json from S3, plus
    DescribeProcessingJob for run status. Model Monitor scheduling is in AWS
    maintenance mode for this account, so drift comes from an on-demand analyzer
    processing job. live=True only when real drift data is present; otherwise an
    honest 'pending' or 'unavailable' fallback — violations are never fabricated.
    """
    return get_service().get_model_monitor()

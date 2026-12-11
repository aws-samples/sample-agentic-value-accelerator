"""Govern X-Ray - distributed tracing for agent observability."""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Query

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_xray import (
    FleetXRayCoverageResponse,
    ServiceGraphResponse,
    TraceDetail,
    TraceSummaryResponse,
)
from services.govern_xray_service import GovernXRayService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/xray", tags=["govern-xray"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_xray", region_scope.SINGLE_REGION, prefix="/govern/xray")

_svc: Optional[GovernXRayService] = None


def get_service() -> GovernXRayService:
    global _svc
    if _svc is None:
        _svc = GovernXRayService(region=settings.GOVERN_AWS_REGION)
    return _svc


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/traces", response_model=TraceSummaryResponse)
def get_trace_summaries(
    hours: int = Query(1, ge=1, le=24, description="Hours of trace history to fetch"),
    filter_expression: Optional[str] = Query(
        None, description="X-Ray filter expression"
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get recent trace summaries for agent invocations."""
    return get_service().get_trace_summaries(hours=hours, filter_expression=filter_expression)


@router.get("/service-graph", response_model=ServiceGraphResponse)
def get_service_graph(
    hours: int = Query(1, ge=1, le=24, description="Hours of data for service graph"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get the service graph showing agent dependencies."""
    return get_service().get_service_graph(hours=hours)


@router.get("/fleet-coverage", response_model=FleetXRayCoverageResponse)
def get_fleet_coverage(_=Depends(require_role(Role.VIEWER))):
    """How much of the agent fleet actually emits X-Ray segments, measured.

    The service-graph route above answers "what is instrumented in this region".
    It does NOT answer "is my agent fleet observable", and the two answers can
    differ completely: on this account the governed region's X-Ray estate is a
    sample application, not the AI fleet. This route measures the governance
    question so the surface can lead with a measured answer - including a
    measured zero, which is a legitimate and valuable result here - instead of
    presenting an unrelated topology as if it described the governed estate.

    `def`, not `async def`: the body is synchronous boto3 across five reads, and
    an `async def` handler doing sync I/O blocks the event loop (a measured
    52.7s request in this backend once pushed a concurrent /ping to timeout).
    """
    return get_service().get_fleet_coverage()


@router.get("/traces/detail", response_model=List[TraceDetail])
def get_trace_details(
    trace_ids: str = Query(..., description="Comma-separated trace IDs"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get detailed trace information for specific trace IDs."""
    ids = [tid.strip() for tid in trace_ids.split(",") if tid.strip()]
    return get_service().get_trace_details(ids)

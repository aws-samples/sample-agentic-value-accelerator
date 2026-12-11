"""Govern Fleet — Server-side aggregation endpoints for 10k+ agent fleet scaling.

Pre-aggregated rollups so the frontend never fetches raw agent lists at scale.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, Query

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_fleet import (
    AgentLineageResponse,
    FleetExceptionsResponse,
    FleetInventoryResponse,
    FleetSegmentsResponse,
    FleetSummaryResponse,
)
from services.govern_fleet_service import GovernFleetService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/fleet", tags=["govern-fleet"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_fleet", region_scope.MULTI_REGION, prefix="/govern/fleet")

_svc: Optional[GovernFleetService] = None


def get_service() -> GovernFleetService:
    global _svc
    if _svc is None:
        _svc = GovernFleetService(region=settings.GOVERN_AWS_REGION)
    return _svc


@router.get("/summary", response_model=FleetSummaryResponse)
def get_fleet_summary(_=Depends(require_role(Role.VIEWER))):
    """Pre-aggregated fleet summary (governance, risk, scope distributions).

    Returns counts and percentages only — never raw agent lists. Use this for
    the summary-first hero display at any fleet size.
    """
    return get_service().get_summary()


@router.get("/segments", response_model=FleetSegmentsResponse)
def get_fleet_segments(
    group_by: str = Query(
        default="businessUnit",
        regex="^(businessUnit|provider|environment)$",
        description="Grouping dimension for segment rollups",
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Segment rollups by business unit, provider, or environment.

    Used for the compliance heatmap (segment × scope level × % compliant).
    """
    return get_service().get_segments(group_by=group_by)


@router.get("/exceptions", response_model=FleetExceptionsResponse)
def get_fleet_exceptions(
    limit: int = Query(default=100, ge=1, le=500, description="Max agents to return"),
    filter_key: Optional[str] = Query(default=None, description="Filter by business unit"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Bounded exception queue — top N agents needing attention.

    Sorted by attention score (governance status + risk + scope + incidents).
    Even at 100k agents, this returns at most `limit` agents.
    """
    return get_service().get_exceptions(limit=limit, filter_key=filter_key)


@router.get("/inventory", response_model=FleetInventoryResponse)
def get_fleet_inventory(_=Depends(require_role(Role.VIEWER))):
    """Inventory breakdown by model and provider.

    Used for the registry-lens view (what's deployed, by count and percentage).
    """
    return get_service().get_inventory()


@router.get("/{agent_id}/lineage", response_model=AgentLineageResponse)
def get_agent_lineage(agent_id: str, _=Depends(require_role(Role.VIEWER))):
    """One agent's measured component lineage.

    HKMA Annex C(b) wants an inventory of material agents with "clear component lineage"
    across interconnected models, data, tools, infrastructure and third-party services,
    because interdependencies are what make an incident's root cause and impact hard to
    establish.

    Measured: execution role, memory store, code artifact, workload identity, network
    mode, platform version, gateways and their tool targets. NOT measured and reported in
    `unmeasured`: the model (it lives in the code artifact), which gateways this specific
    agent calls, and outbound third-party services. Read the `unmeasured` list before
    treating this as a dependency graph.

    Not cached: it is a single-agent read reached from a detail view, and during an
    incident a stale lineage is worse than a slow one.
    """
    return get_service().get_agent_lineage(agent_id)

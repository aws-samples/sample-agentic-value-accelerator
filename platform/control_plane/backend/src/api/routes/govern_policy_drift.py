"""Govern Policy Drift — API routes for policy-reality drift detection.

Provides endpoints to analyze and manage drift between harness policies
and actual CloudTrail activity.

All routes use RBAC: VIEWER for read operations, OPERATOR for mutations.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from core import aws_clients, region_scope
from core.rbac import Role, require_role
from models.govern_policy_drift import (
    DriftAnalysisResponse,
    DriftFindingsListResponse,
    DriftSeverity,
    DriftSummaryResponse,
    DriftType,
    PolicyDriftFinding,
    ResolveFindingRequest,
    WorstOffendersResponse,
)
from services.govern_policy_drift_service import GovernPolicyDriftService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/policy-drift", tags=["govern-policy-drift"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_policy_drift", region_scope.SINGLE_REGION, prefix="/govern/policy-drift")


def get_service() -> GovernPolicyDriftService:
    def _build() -> GovernPolicyDriftService:
        return GovernPolicyDriftService()

    return aws_clients.process_cached("govern_policy_drift:get_service", _build)


#: Default analysis window, in hours. ONE constant for every route here, because three
#: routes previously carried the literal `24` and a default that drifts between sibling
#: endpoints is how two surfaces come to disagree about the same question.
#:
#: WHY 6 AND NOT 24, measured against the live demo account 2026-11-19:
#:
#:     window   live   elapsed   events   outcome
#:        3h    True     13.3s     1688   fully measured
#:        6h    True     26.3s     2528   fully measured
#:       24h   False     61.5s        -   UNMEASURED, 6400 events DISCARDED
#:
#: At 24h, `bedrock.amazonaws.com` exhausts both the 120-page bound AND the 60s budget,
#: so the service correctly refuses to analyse a partial window and the whole surface
#: reports `live: false`. That is honest and useless: four routes return nothing.
#:
#: RAISING THE BOUND DOES NOT FIX IT. The complete walk runs at ~2.44 pages/s, so the
#: >120 pages this account needs would take over two minutes -- longer than any sync
#: handler should hold a threadpool token, and this account is 3x busier than the one the
#: bound was originally measured against (38 pages / 1859 events for 24h).
#:
#: So the choice is between a measured 6h window and an unmeasured 24h one, and a
#: completely-measured short window is worth more than a long window nobody can trust.
#: 24h remains REACHABLE -- `?hours=24` still works and still degrades honestly -- it is
#: simply no longer the default that decides whether the surface has anything to say.
_DEFAULT_WINDOW_H = 6

# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/analyze", response_model=DriftAnalysisResponse)
def analyze_drift(
    hours: int = Query(_DEFAULT_WINDOW_H, ge=1, le=168, description="Hours of activity to analyze"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Analyze policy-reality drift.

    Compares CloudTrail AI-service activity against configured harness policies
    to detect tier violations, path violations, approval bypasses, and unknown
    harness activity.

    Args:
        hours: Number of hours of CloudTrail activity to analyze (1-168, default 24)

    Returns:
        DriftAnalysisResponse with findings, summary, and analysis metadata
    """
    return get_service().analyze_drift(hours)


@router.get("/summary", response_model=DriftSummaryResponse)
def get_drift_summary(
    hours: int = Query(_DEFAULT_WINDOW_H, ge=1, le=168, description="Hours of activity to summarize"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get aggregated drift statistics.

    Returns summary counts by severity and type, compliance gap percentage,
    and worst offenders list.

    Args:
        hours: Number of hours of activity to summarize (1-168, default 24)

    Returns:
        DriftSummaryResponse with aggregated statistics
    """
    return get_service().get_drift_summary(hours)


@router.get("/findings", response_model=DriftFindingsListResponse)
def list_findings(
    drift_type: Optional[DriftType] = Query(None, description="Filter by drift type"),
    severity: Optional[DriftSeverity] = Query(None, description="Filter by severity"),
    resolved: Optional[bool] = Query(None, description="Filter by resolved status"),
    limit: int = Query(100, ge=1, le=500, description="Maximum findings to return"),
    _=Depends(require_role(Role.VIEWER)),
):
    """List drift findings with optional filters.

    Args:
        drift_type: Filter to specific drift type (tier_violation, path_violation, etc.)
        severity: Filter to specific severity level (critical, high, medium, low)
        resolved: Filter by resolved status (true/false/omit for all)
        limit: Maximum findings to return (1-500, default 100)

    Returns:
        DriftFindingsListResponse with filtered findings
    """
    return get_service().get_findings(drift_type, severity, resolved, limit)


@router.post("/findings/{finding_id}/resolve", response_model=PolicyDriftFinding)
def resolve_finding(
    finding_id: str,
    request: Optional[ResolveFindingRequest] = None,
    _=Depends(require_role(Role.OPERATOR)),
):
    """Mark a drift finding as resolved.

    Marks the finding as addressed, recording resolution timestamp and optional note.

    Args:
        finding_id: The finding ID to resolve
        request: Optional resolution details (note, resolved_by)

    Returns:
        Updated PolicyDriftFinding with resolution metadata
    """
    resolution_note = request.resolution_note if request else None
    result = get_service().resolve_finding(finding_id, resolution_note=resolution_note)

    if not result:
        raise HTTPException(status_code=404, detail=f"Finding not found: {finding_id}")

    return result


@router.get("/offenders", response_model=WorstOffendersResponse)
def get_worst_offenders(
    hours: int = Query(_DEFAULT_WINDOW_H, ge=1, le=168, description="Hours of activity to analyze"),
    limit: int = Query(10, ge=1, le=50, description="Maximum offenders to return"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get worst offenders list.

    Returns identities/harnesses with the most drift findings, sorted by
    severity (critical first) then count.

    Args:
        hours: Number of hours of activity to analyze (1-168, default 24)
        limit: Maximum offenders to return (1-50, default 10)

    Returns:
        WorstOffendersResponse with ranked offenders list
    """
    return get_service().get_worst_offenders(hours, limit)

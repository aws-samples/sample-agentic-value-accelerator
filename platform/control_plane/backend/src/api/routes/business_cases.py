"""Business Case CRUD API routes."""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request

from core.rbac import audit_actor, require_role, Role

from core import aws_clients, region_config
from core.config import settings
from models.business_case import (
    BusinessCase,
    BusinessCaseCreate,
    BusinessCaseStatus,
    BusinessCaseUpdate,
    RISK_LABELS,
    RISK_WEIGHTS_DEFAULT,
)
from services.business_case_service import BusinessCaseService, NameTakenError

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/business-cases", tags=["business-cases"])


def get_service() -> BusinessCaseService:
    def _build() -> BusinessCaseService:
        return BusinessCaseService(
            table_name=settings.BUSINESS_CASES_TABLE_NAME,
            # table_region("BUSINESS_CASES"), not settings.AWS_REGION - the key is the
            # settings prefix of BUSINESS_CASES_TABLE_NAME, underscore form, so the env
            # override is BUSINESS_CASES_TABLE_REGION. Identical to AWS_REGION with nothing
            # set; the point is that CONTROL_PLANE_TABLE_REGION now reaches this table at all.
            # (It still does not reach every control-plane table - see the coverage note in
            # core/region_config.table_region().) Being left behind is silent here:
            # BusinessCaseService.list() and get() catch ResourceNotFoundException and return
            # [] / None behind a logger.warning, so reading the wrong region renders as "no
            # business cases" in a 200 rather than as an error naming the region.
            #
            # The key spelling is pinned by an existing consumer, not chosen here:
            # govern_data_source_probes.py registers this table with
            # table_key="BUSINESS_CASES" and resolves it through table_region(), so the probe
            # already followed the override while this route did not.
            region=region_config.table_region("BUSINESS_CASES"),
        )

    return aws_clients.process_cached("business_cases:get_service", _build)


@router.get("/framework")
async def get_framework(_=Depends(require_role(Role.VIEWER))):
    return {
        "risk_categories": [
            {"key": k, "label": RISK_LABELS[k], "weight": RISK_WEIGHTS_DEFAULT[k]}
            for k in RISK_WEIGHTS_DEFAULT
        ],
        "industry_wacc": {
            "Retail Banking": 0.0498,
            "Insurance": 0.0634,
            "Capital Markets": 0.0608,
        },
        "hurdle_ranges": {
            "Retail Banking": "10-15%",
            "Insurance": "12-15%",
            "Capital Markets": "15-20%",
        },
    }


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.post("", response_model=BusinessCase, status_code=201)
def create_business_case(
    req: BusinessCaseCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    # created_by from the VERIFIED token's email, falling back to the x-user-email header
    # (which only carries an identity under the dev-auth bypass), then "unknown" -
    # require_role returns only a Role, never a principal. The literal "user" read like a
    # real principal, so a record with no captured author looked fully attributed.
    svc = get_service()
    try:
        return svc.create(req, created_by=audit_actor(request, x_user_email))
    except NameTakenError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("", response_model=List[BusinessCase])
def list_business_cases(status: Optional[str] = Query(default=None), _=Depends(require_role(Role.VIEWER))):
    svc = get_service()
    status_filter = BusinessCaseStatus(status) if status else None
    return svc.list(status=status_filter)


@router.get("/{business_case_id}", response_model=BusinessCase)
def get_business_case(business_case_id: str, _=Depends(require_role(Role.VIEWER))):
    svc = get_service()
    bc = svc.get(business_case_id)
    if not bc:
        raise HTTPException(status_code=404, detail="Business case not found")
    return bc


@router.put("/{business_case_id}", response_model=BusinessCase)
def update_business_case(business_case_id: str, req: BusinessCaseUpdate, _=Depends(require_role(Role.OPERATOR))):
    svc = get_service()
    try:
        bc = svc.update(business_case_id, req)
    except NameTakenError as e:
        raise HTTPException(status_code=409, detail=str(e))
    if not bc:
        raise HTTPException(status_code=404, detail="Business case not found")
    return bc


@router.delete("/{business_case_id}", response_model=BusinessCase)
def delete_business_case(business_case_id: str, _=Depends(require_role(Role.OPERATOR))):
    svc = get_service()
    bc = svc.delete(business_case_id)
    if not bc:
        raise HTTPException(status_code=404, detail="Business case not found")
    return bc

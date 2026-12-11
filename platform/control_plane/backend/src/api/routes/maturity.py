"""AI Maturity Assessment CRUD API routes."""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request

from core.rbac import audit_actor, require_role, Role

from core.config import settings
from models.maturity import (
    Assessment,
    AssessmentCreate,
    AssessmentStatus,
    AssessmentUpdate,
    DIMENSION_LABELS,
    DIMENSION_PARAM_COUNTS,
    DIMENSION_WEIGHTS_DEFAULT,
    MATURITY_LEVELS,
)
from services.maturity_service import MaturityService, NameTakenError
from core import aws_clients

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/maturity", tags=["maturity"])


def get_service() -> MaturityService:
    def _build() -> MaturityService:
        return MaturityService(
            table_name=settings.MATURITY_TABLE_NAME,
            region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("maturity:get_service", _build)


# --- Reference / framework metadata ---

@router.get("/framework")
async def get_framework(_=Depends(require_role(Role.VIEWER))):
    return {
        "dimensions": [
            {"key": k, "label": DIMENSION_LABELS[k], "weight": DIMENSION_WEIGHTS_DEFAULT[k], "param_count": DIMENSION_PARAM_COUNTS[k]}
            for k in DIMENSION_LABELS
        ],
        "maturity_levels": MATURITY_LEVELS,
    }


# --- CRUD ---

# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.post("", response_model=Assessment, status_code=201)
def create_assessment(
    req: AssessmentCreate,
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


@router.get("", response_model=List[Assessment])
def list_assessments(status: Optional[str] = Query(default=None), _=Depends(require_role(Role.VIEWER))):
    svc = get_service()
    status_filter = AssessmentStatus(status) if status else None
    return svc.list(status=status_filter)


@router.get("/{assessment_id}", response_model=Assessment)
def get_assessment(assessment_id: str, _=Depends(require_role(Role.VIEWER))):
    svc = get_service()
    a = svc.get(assessment_id)
    if not a:
        raise HTTPException(status_code=404, detail="Assessment not found")
    return a


@router.put("/{assessment_id}", response_model=Assessment)
def update_assessment(assessment_id: str, req: AssessmentUpdate, _=Depends(require_role(Role.OPERATOR))):
    svc = get_service()
    try:
        a = svc.update(assessment_id, req)
    except NameTakenError as e:
        raise HTTPException(status_code=409, detail=str(e))
    if not a:
        raise HTTPException(status_code=404, detail="Assessment not found")
    return a


@router.delete("/{assessment_id}", response_model=Assessment)
def delete_assessment(assessment_id: str, _=Depends(require_role(Role.OPERATOR))):
    svc = get_service()
    a = svc.delete(assessment_id)
    if not a:
        raise HTTPException(status_code=404, detail="Assessment not found")
    return a

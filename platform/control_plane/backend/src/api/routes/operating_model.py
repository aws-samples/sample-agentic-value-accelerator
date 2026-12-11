"""AI Operating Model CRUD API routes."""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request

from core.rbac import audit_actor, require_role, Role

from core.config import settings
from models.operating_model import (
    OperatingModel,
    OperatingModelCreate,
    OperatingModelStatus,
    OperatingModelUpdate,
    DIMENSION_LABELS,
    DIMENSION_PARAM_COUNTS,
    DIMENSION_WEIGHTS_DEFAULT,
    MATURITY_LEVELS,
    PATTERNS,
    GOVERNANCE_APPROACHES,
)
from services.operating_model_service import OperatingModelService, NameTakenError
from core import aws_clients

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/operating-models", tags=["operating-model"])


def get_service() -> OperatingModelService:
    def _build() -> OperatingModelService:
        return OperatingModelService(
            table_name=settings.OPERATING_MODEL_TABLE_NAME,
            region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("operating_model:get_service", _build)


# --- Reference / framework metadata ---

@router.get("/framework")
async def get_framework(_=Depends(require_role(Role.VIEWER))):
    return {
        "dimensions": [
            {
                "key": k,
                "label": DIMENSION_LABELS[k],
                "weight": DIMENSION_WEIGHTS_DEFAULT[k],
                "param_count": DIMENSION_PARAM_COUNTS[k],
            }
            for k in DIMENSION_LABELS
        ],
        "maturity_levels": MATURITY_LEVELS,
        "patterns": PATTERNS,
        "governance_approaches": GOVERNANCE_APPROACHES,
    }


# --- CRUD ---

# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.post("", response_model=OperatingModel, status_code=201)
def create_operating_model(
    req: OperatingModelCreate,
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


@router.get("", response_model=List[OperatingModel])
def list_operating_models(status: Optional[str] = Query(default=None), _=Depends(require_role(Role.VIEWER))):
    svc = get_service()
    status_filter = OperatingModelStatus(status) if status else None
    return svc.list(status=status_filter)


@router.get("/{operating_model_id}", response_model=OperatingModel)
def get_operating_model(operating_model_id: str, _=Depends(require_role(Role.VIEWER))):
    svc = get_service()
    m = svc.get(operating_model_id)
    if not m:
        raise HTTPException(status_code=404, detail="Operating model not found")
    return m


@router.put("/{operating_model_id}", response_model=OperatingModel)
def update_operating_model(operating_model_id: str, req: OperatingModelUpdate, _=Depends(require_role(Role.OPERATOR))):
    svc = get_service()
    try:
        m = svc.update(operating_model_id, req)
    except NameTakenError as e:
        raise HTTPException(status_code=409, detail=str(e))
    if not m:
        raise HTTPException(status_code=404, detail="Operating model not found")
    return m


@router.delete("/{operating_model_id}", response_model=OperatingModel)
def delete_operating_model(operating_model_id: str, _=Depends(require_role(Role.OPERATOR))):
    svc = get_service()
    m = svc.delete(operating_model_id)
    if not m:
        raise HTTPException(status_code=404, detail="Operating model not found")
    return m

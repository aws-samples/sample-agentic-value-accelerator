"""Govern SR 26-2 — agent-aware model-risk control mapping routes.

CRUD over SR 26-2 mappings (agent-reframed MRM controls) + the differentiator
POST /evaluate, which resolves each control against real audit-log signals and
returns conformance % + evidence_backed_pct.
"""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from models.govern_sr26 import SR26Mapping, SR26MappingCreate, SR26MappingUpdate
from services.govern_audit_service import GovernAuditService
from services.govern_sr26_service import GovernSr26Service

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/sr26", tags=["govern-sr26"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_sr26", region_scope.CONTROL_PLANE, prefix="/govern/sr26")


def get_service() -> GovernSr26Service:
    def _build() -> GovernSr26Service:
        audit = GovernAuditService(table_name=settings.GOVERN_AUDIT_TABLE_NAME, region=settings.AWS_REGION)
        return GovernSr26Service(
            table_name=settings.GOVERN_SR26_TABLE_NAME, audit_service=audit, region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("govern_sr26:get_service", _build)


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.post("/mappings", response_model=SR26Mapping, status_code=201)
def create_mapping(
    req: SR26MappingCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Create an SR 26-2 control mapping.

    `created_by` resolves the VERIFIED bearer token's `email` claim first, then the
    `x-user-email` header, then `"unknown"` - see `core.rbac.audit_actor`. The previous
    literal "user" read like a real principal on an MRM artifact, so the missing
    attribution went unnoticed; the header on its own was not a fix, because
    `_extract_role` only honours it under the dev-auth bypass, so in production it was
    an audit field the caller could set to any value.
    """
    return get_service().create(req, created_by=audit_actor(request, x_user_email))


@router.get("/mappings", response_model=List[SR26Mapping])
def list_mappings(_=Depends(require_role(Role.VIEWER))):
    return get_service().list()


@router.get("/mappings/{sr26_id}", response_model=SR26Mapping)
def get_mapping(sr26_id: str, _=Depends(require_role(Role.VIEWER))):
    m = get_service().get(sr26_id)
    if not m:
        raise HTTPException(status_code=404, detail="SR 26-2 mapping not found")
    return m


@router.put("/mappings/{sr26_id}", response_model=SR26Mapping)
def update_mapping(sr26_id: str, req: SR26MappingUpdate, _=Depends(require_role(Role.OPERATOR))):
    m = get_service().update(sr26_id, req)
    if not m:
        raise HTTPException(status_code=404, detail="SR 26-2 mapping not found")
    return m


@router.delete("/mappings/{sr26_id}", response_model=SR26Mapping)
def delete_mapping(sr26_id: str, _=Depends(require_role(Role.OPERATOR))):
    m = get_service().delete(sr26_id)
    if not m:
        raise HTTPException(status_code=404, detail="SR 26-2 mapping not found")
    return m


@router.post("/mappings/{sr26_id}/build-default-catalog", response_model=SR26Mapping)
def build_default_catalog(sr26_id: str, _=Depends(require_role(Role.OPERATOR))):
    m = get_service().build_default_catalog(sr26_id)
    if not m:
        raise HTTPException(status_code=404, detail="SR 26-2 mapping not found")
    return m


class EvaluateRequest(BaseModel):
    autonomy_level: Optional[int] = None
    graduation_ready: Optional[bool] = None


@router.post("/mappings/{sr26_id}/evaluate", response_model=SR26Mapping)
def evaluate_mapping(sr26_id: str, req: EvaluateRequest = EvaluateRequest(), _=Depends(require_role(Role.OPERATOR))):
    m = get_service().evaluate(sr26_id, autonomy_level=req.autonomy_level, graduation_ready=req.graduation_ready)
    if not m:
        raise HTTPException(status_code=404, detail="SR 26-2 mapping not found")
    return m

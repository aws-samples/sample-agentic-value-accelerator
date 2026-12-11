"""Govern Conformance — ISO/IEC 42001 AIMS conformance record CRUD routes.

The editable "AI management system" artifact regulated buyers / ISO auditors ask
for: clause controls with status, evidence, and owner. CRUD (control statuses get
updated as the AIMS matures). Follows the operating_model route pattern.
"""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from models.govern_conformance import (
    ConformanceRecord,
    ConformanceRecordCreate,
    ConformanceRecordUpdate,
)
from services.govern_conformance_service import GovernConformanceService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/conformance", tags=["govern-conformance"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_conformance", region_scope.CONTROL_PLANE, prefix="/govern/conformance")


def get_service() -> GovernConformanceService:
    def _build() -> GovernConformanceService:
        return GovernConformanceService(
            table_name=settings.GOVERN_CONFORMANCE_TABLE_NAME,
            region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("govern_conformance:get_service", _build)


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.post("/records", response_model=ConformanceRecord, status_code=201)
def create_record(
    req: ConformanceRecordCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Create an AIMS conformance record.

    `created_by` resolves the VERIFIED bearer token's `email` claim first, then the
    `x-user-email` header, then `"unknown"` - see `core.rbac.audit_actor`. The previous
    literal "user" read like a real principal to an ISO auditor, which is why the
    missing attribution went unnoticed; the header on its own was not a fix, because
    `_extract_role` only honours it under the dev-auth bypass, so in production it was
    an audit field the caller could set to any value.
    """
    return get_service().create(req, created_by=audit_actor(request, x_user_email))


@router.get("/records", response_model=List[ConformanceRecord])
def list_records(_=Depends(require_role(Role.VIEWER))):
    return get_service().list()


@router.get("/records/{conformance_id}", response_model=ConformanceRecord)
def get_record(conformance_id: str, _=Depends(require_role(Role.VIEWER))):
    r = get_service().get(conformance_id)
    if not r:
        raise HTTPException(status_code=404, detail="Conformance record not found")
    return r


@router.put("/records/{conformance_id}", response_model=ConformanceRecord)
def update_record(conformance_id: str, req: ConformanceRecordUpdate, _=Depends(require_role(Role.OPERATOR))):
    r = get_service().update(conformance_id, req)
    if not r:
        raise HTTPException(status_code=404, detail="Conformance record not found")
    return r


@router.delete("/records/{conformance_id}", response_model=ConformanceRecord)
def delete_record(conformance_id: str, _=Depends(require_role(Role.OPERATOR))):
    r = get_service().delete(conformance_id)
    if not r:
        raise HTTPException(status_code=404, detail="Conformance record not found")
    return r

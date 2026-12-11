"""Govern Security Lake — AWS Security Lake data lakes, subscribers, and log sources."""

import logging

from fastapi import APIRouter, Depends

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, require_role
from services.govern_security_lake_service import GovernSecurityLakeService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/security-lake", tags=["govern-security-lake"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_security_lake", region_scope.SINGLE_REGION, prefix="/govern/security-lake")


def get_service() -> GovernSecurityLakeService:
    def _build() -> GovernSecurityLakeService:
        return GovernSecurityLakeService(region=settings.GOVERN_AWS_REGION)

    return aws_clients.process_cached("govern_security_lake:get_service", _build)


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/summary")
def get_security_lake_summary(_=Depends(require_role(Role.VIEWER))):
    """Unified Security Lake summary — data lakes, subscribers, and log sources."""
    return get_service().get_summary()


@router.get("/data-lakes")
def list_data_lakes(_=Depends(require_role(Role.VIEWER))):
    """List Security Lake data lakes in the account."""
    return get_service().list_data_lakes()


@router.get("/subscribers")
def list_subscribers(_=Depends(require_role(Role.VIEWER))):
    """List Security Lake subscribers."""
    return get_service().list_subscribers()


@router.get("/log-sources")
def list_log_sources(_=Depends(require_role(Role.VIEWER))):
    """List Security Lake log sources (AWS and custom)."""
    return get_service().list_log_sources()

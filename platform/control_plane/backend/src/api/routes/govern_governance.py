"""Govern Governance Posture — live KMS encryption evidence + preventive SCPs.

Two live AWS governance-evidence endpoints, backed by GovernGovernanceService:
  - GET /govern/governance/kms → KMS key + alias inventory (encryption at rest)
  - GET /govern/governance/scp → Service Control Policies (preventive controls)

Follows the govern slice route pattern (cf. govern_iam): a lazy service singleton
scoped to settings.GOVERN_AWS_REGION, VIEWER role, honest live/fallback responses.
Organizations SCP enumeration degrades to an honest live=False note when the
backend account is not the Organizations management / delegated-admin account.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, Query

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_backup_recovery import BackupRecoveryEvidenceResponse
from models.govern_governance import (
    AwsKmsInventoryResponse,
    AwsResourceInventoryResponse,
    AwsScpResponse,
)
from services.govern_backup_recovery_service import GovernBackupRecoveryService
from services.govern_governance_service import GovernGovernanceService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/governance", tags=["govern-governance"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_governance", region_scope.SINGLE_REGION, prefix="/govern/governance")

# One service instance per GOVERN_AWS_REGION (preserves its internal TTL cache).
_backup_svc: Optional[GovernBackupRecoveryService] = None


def get_service() -> GovernGovernanceService:
    def _build() -> GovernGovernanceService:
        return GovernGovernanceService(region=settings.GOVERN_AWS_REGION)

    return aws_clients.process_cached("govern_governance:get_service", _build)


def get_backup_recovery_service() -> GovernBackupRecoveryService:
    """Lazy singleton for the AWS Backup recovery-evidence read.

    Constructed with no region on purpose: AWS Backup is a tier-2 (governed fleet) read
    and the service resolves its own region set from `get_governed_regions()`, fanning out
    over it. Passing GOVERN_AWS_REGION here would pin the first region and silently drop
    the rest of the governed set.
    """
    global _backup_svc
    if _backup_svc is None:
        _backup_svc = GovernBackupRecoveryService()
    return _backup_svc


@router.get("/kms", response_model=AwsKmsInventoryResponse)
def get_kms_inventory(
    max_keys: int = Query(default=100, ge=1, le=500),
    _=Depends(require_role(Role.VIEWER)),
):
    """KMS key + alias inventory as encryption-at-rest evidence.

    Reports customer- vs AWS-managed key counts, how many customer-managed keys
    have automatic rotation enabled, and the total alias count. Live on success
    (an empty inventory is a valid live result); graceful live=False fallback if
    KMS is unreachable or kms:ListKeys is not granted.
    """
    return get_service().get_kms_inventory(max_keys=max_keys)


@router.get("/scp", response_model=AwsScpResponse)
def get_scp_policies(
    max_policies: int = Query(default=100, ge=1, le=500),
    _=Depends(require_role(Role.VIEWER)),
):
    """Service Control Policies (preventive controls) for the AWS Organization.

    Live when the backend account can enumerate org policies; an org whose only
    SCP is the AWS-managed default FullAWSAccess is a valid live result (no custom
    restrictive SCPs). Returns an honest live=False note when Organizations access
    is denied (backend is not the management / delegated-admin account).
    """
    return get_service().get_scp_policies(max_policies=max_policies)


# SYNC ON PURPOSE - do NOT make the handler below `async def`.
#
# It calls synchronous boto3 `backup` clients across the governed-region fan-out plus a
# fleet read. Declared `async`, those sync calls would run ON the event loop and block
# every other request in the process - the failure api/routes/agents.py documents at
# length, where one such handler took a 52.7s POST and pushed a concurrent /ping to a
# timeout for 8+ minutes after the client gave up. Nothing here awaits anything, so `def`
# is the whole fix: FastAPI runs a sync handler in a threadpool, where a slow boto3 call
# blocks only its own worker. (The two handlers above are `async def` and predate this
# note; they are not mine to change.)
@router.get("/backup-recovery", response_model=BackupRecoveryEvidenceResponse)
def get_backup_recovery_evidence(_=Depends(require_role(Role.VIEWER))):
    """AWS Backup recovery evidence for the governed AI estate - HKMA ART R.4.3.

    Four independently-settling limbs that keep three different claims apart: a backup
    PLAN is configuration, a RECOVERY POINT is evidence something was actually backed up,
    and a COMPLETED RESTORE JOB is the only evidence that data comes back. The fourth
    limb cross-references the protected resources against the governed fleet, because a
    plan protecting unrelated infrastructure is not AI recovery evidence.

    Read-only: every call is a list/describe/get. Nothing here modifies a plan, selection,
    vault or lock configuration.

    REGION SCOPE CAVEAT: this module's `REGION_SCOPE` is declared SINGLE_REGION, which
    describes the three endpoints above and NOT this one - AWS Backup is regional and this
    read fans out over the governed-region set. The declaration is left alone deliberately:
    `region_scope.declare` is keyed by MODULE, so widening it here would silently restate
    the scope of three sibling endpoints. The response carries `configuration.regions_measured`
    / `regions_total` instead, which state the actual scope per request.
    """
    logger.info("Measuring AWS Backup recovery evidence for the governed estate")
    return get_backup_recovery_service().get_recovery_evidence()


@router.get("/inventory", response_model=AwsResourceInventoryResponse)
def get_resource_inventory(
    max_resources: int = Query(default=500, ge=1, le=1000),
    _=Depends(require_role(Role.VIEWER)),
):
    """AI-estate resource inventory via Resource Groups Tagging.

    Enumerates tagged AWS resources (resourcegroupstaggingapi:GetResources),
    grouping by service, counting AI-related resources (by service namespace or
    AI tag tokens), and listing the distinct tag keys observed. Account ids are
    masked in every ARN and tag value. An empty inventory in a reachable region
    is a valid live result; degrades to an honest live=False fallback when the
    API is unreachable or tag:GetResources is not granted.
    """
    return get_service().get_resource_inventory(max_resources=max_resources)

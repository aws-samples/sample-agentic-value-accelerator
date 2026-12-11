"""Govern IAM — vendor IAM access analysis routes.

Provides IAM access summaries for third-party AI vendors, showing what real AWS
permissions each vendor integration has. Backed by GovernIamService, which reads
live IAM (roles / trust policies / attached + inline policies) and IAM Access
Analyzer (external + unused access findings). Degrades gracefully to a clearly
labeled illustrative sample (live=False, source="mock") when AWS is unreachable.

Follows the govern slice route pattern — lazy service singleton reading settings,
honest live/fallback responses.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_accountability import AccountabilityAttributionResponse
from models.govern_iam import VendorIAMAccess
from services.govern_iam_service import GovernIamService
from services.govern_identity_center_service import GovernIdentityCenterService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/iam", tags=["govern-iam"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_iam", region_scope.SINGLE_REGION, prefix="/govern/iam")

_svc: Optional[GovernIamService] = None
_identity_center_svc: Optional[GovernIdentityCenterService] = None


def get_service() -> GovernIamService:
    global _svc
    if _svc is None:
        _svc = GovernIamService(region=settings.GOVERN_AWS_REGION)
    return _svc


def get_identity_center_service() -> GovernIdentityCenterService:
    """Lazy singleton for the Identity Center accountability read.

    The region passed here is a FALLBACK ONLY. IAM Identity Center is region-bound to
    wherever it was enabled, which is neither the governed region nor the control-plane
    region by construction, and asking the wrong region returns an empty instance list
    rather than an error — so the service DISCOVERS the region by probing. See
    `GovernIdentityCenterService._candidate_regions`.
    """
    global _identity_center_svc
    if _identity_center_svc is None:
        _identity_center_svc = GovernIdentityCenterService(region=settings.GOVERN_AWS_REGION)
    return _identity_center_svc


@router.get("/vendor-access/{vendor_id}", response_model=VendorIAMAccess)
def get_vendor_iam_access(
    vendor_id: str,
    _=Depends(require_role(Role.VIEWER)),
):
    """Get the real IAM access summary for a specific vendor.

    Resolves the vendor's IAM footprint from live IAM + IAM Access Analyzer:
    roles, trust policies, attached/inline policies, granted permissions, external
    and unused-access findings, and a derived risk level. For vendors with no
    matching IAM roles (e.g. external SaaS tools invoked purely by API key), returns
    a live response with has_aws_access=False and an honest note.
    """
    logger.info("Fetching IAM access for vendor: %s", vendor_id)
    return get_service().get_vendor_access(vendor_id)


# SYNC ON PURPOSE - do NOT make the handler below `async def`.
#
# It calls synchronous boto3 clients (sso-admin, identitystore, cloudtrail) plus a fleet
# read, and it probes up to three regions. Declared `async`, those sync calls would run ON
# the event loop and block every other request in the process - the failure
# api/routes/agents.py documents at length, where one such handler took a 52.7s POST and
# pushed a concurrent /ping to a timeout for 8+ minutes after the client gave up. Nothing
# here awaits anything, so `def` is the whole fix: FastAPI runs a sync handler in a
# threadpool, where a slow boto3 call blocks only its own worker. The clients are
# separately bounded with connect/read timeouts, and each walk with a deadline.
@router.get("/identity-center/accountability", response_model=AccountabilityAttributionResponse)
def get_identity_center_accountability(_=Depends(require_role(Role.VIEWER))):
    """Resolve each declared AI owner against the IAM Identity Center directory.

    Three independently-settling limbs, reported as a THREE-STATE measurement rather than
    a pass/fail: an owner is resolvable (measured yes), not resolvable (measured no, and a
    real finding) or unmeasurable (none declared, or the directory could not be read).
    `measured == resolvable + not_resolvable` and `measured + unmeasurable == fleet_total`.

    Publishes COUNTS only. No directory user name, display name, email address, user id or
    identity-store id appears in the response - see models/govern_accountability.py.

    REGION SCOPE CAVEAT: this module's `REGION_SCOPE` is declared SINGLE_REGION, which
    describes the vendor-access endpoint above and NOT this one. This endpoint discovers
    the Identity Center region by probing a candidate set, and it joins against a
    MULTI_REGION fleet read, so its honest scope is account-pinned-plus-fleet. The
    declaration is left alone deliberately: `region_scope.declare` is keyed by MODULE, so
    widening it here would silently restate the scope of the sibling endpoint too. The
    response carries `directory.instance_region` and `directory.regions_probed`, which
    state the actual scope per request rather than per module.
    """
    logger.info("Measuring IAM Identity Center ownership attribution")
    return get_identity_center_service().get_accountability()

"""Govern EUC — workforce agentic-tool inventory, and the collector ingest endpoint.

Governs agentic AI tooling in the hands of end users (Amazon Quick on desktop,
Copilot, ChatGPT desktop) as distinct from agentic *coding* tooling, which lives
under /govern/developer-ai. See models/govern_euc.py for why the record shape is
separate rather than shared.

The ingest endpoint is the integration seam: AVA ships no endpoint agent, so
whatever the customer already runs (AWS Systems Manager, Intune, Jamf, an EDR
feed) posts normalised records here. Until something does, the inventory reports
`live=false` with a note naming what to connect — never seeded example rows.
"""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Query

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_euc import EucAgentRecord, EucInventoryResponse
from services.govern_euc_service import GovernEucService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/euc", tags=["govern-euc"])

# Records describe end-user devices, not AWS resources in the governed fleet, so
# this is control-plane scoped: the store lives with AVA's own tables.
REGION_SCOPE = region_scope.declare("govern_euc", region_scope.CONTROL_PLANE, prefix="/govern/euc")

_svc: Optional[GovernEucService] = None


def get_service() -> GovernEucService:
    global _svc
    if _svc is None:
        _svc = GovernEucService(region=getattr(settings, "AWS_REGION", None))
    return _svc


@router.get("/inventory", response_model=EucInventoryResponse)
def get_inventory(
    days: int = Query(default=30, ge=1, le=365),
    known_devices: int = Query(
        default=0, ge=0,
        description=(
            "Total managed devices in the estate, from your MDM. Supplying it turns the "
            "endpoint coverage ratio into a real percentage; omitting it leaves `pct` null "
            "rather than implying full coverage of an unknown denominator."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Workforce agentic-tool inventory, risk-scored by capability.

    Read `coverage` before `records`: this reports what collectors have said, not
    the whole workforce. An empty result with `live=false` means no collector has
    reported, which is absence of collection rather than absence of risk.
    """
    return get_service().get_inventory(days=days, known_devices=known_devices)


@router.post("/ingest", response_model=dict)
def ingest_records(
    records: List[EucAgentRecord],
    _=Depends(require_role(Role.OPERATOR)),
):
    """Accept normalised agent records from an endpoint collector.

    Validates and risk-scores without persisting, so a collector can be verified
    end to end before the store is provisioned. Persistence is deliberately not
    implemented here: the DynamoDB table is customer-provisioned, and writing to
    a table this service may not own would fail opaquely mid-batch.
    """
    svc = get_service()
    scored = [svc.score_record(r) for r in records]
    return {
        "accepted": len(scored),
        "needs_attention": sum(1 for r in scored if r.needs_attention),
        "unscored": sum(1 for r in scored if r.risk_score is None),
        "persisted": False,
        "note": (
            f"Validated and scored {len(scored)} record(s). Persistence is not enabled: "
            f"provision the {svc.table_name} table and have your collector write to it "
            f"directly, then GET /govern/euc/inventory will report live. "
            f"{sum(1 for r in scored if r.risk_score is None)} record(s) could not be "
            f"scored because no capabilities were supplied."
        ),
    }

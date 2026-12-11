"""Govern Enforcement — runtime allow/pause/deny decision point routes.

POST /evaluate is the PDP (dry_run writes nothing). GET /gate exposes the
autonomy-ladder matrix (the hero artifact). Decisions are append-only; policies
are CRUD. Honest seam: advisory locally, blocking at a live agent intercept.
"""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_enforcement import (
    AUTONOMY_GATE,
    EnforcementDecision,
    EnforcementDecisionLog,
    EnforcementMode,
    EnforcementPolicy,
    EnforcementPolicyCreate,
    EnforcementRequest,
)
from services.govern_audit_service import GovernAuditService
from services.govern_enforcement_service import GovernEnforcementService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/enforcement", tags=["govern-enforcement"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_enforcement", region_scope.CONTROL_PLANE, prefix="/govern/enforcement")


def get_service() -> GovernEnforcementService:
    def _build() -> GovernEnforcementService:
        audit = GovernAuditService(table_name=settings.GOVERN_AUDIT_TABLE_NAME, region=settings.AWS_REGION)
        return GovernEnforcementService(
            table_name=settings.GOVERN_ENFORCEMENT_TABLE_NAME, audit_service=audit, region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("govern_enforcement:get_service", _build)


@router.get("/gate")
async def get_gate(_=Depends(require_role(Role.VIEWER))):
    """The autonomy-ladder gate matrix: scope_level x action_type x risk_tier ->
    default disposition. The standout artifact — nobody else ships this."""
    return {"gate": AUTONOMY_GATE, "legend": {"allow": "no human needed", "pause": "route to human handoff", "deny": "not permitted at this scope"}}


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.post("/evaluate", response_model=EnforcementDecision)
def evaluate(req: EnforcementRequest, dry_run: bool = Query(default=False), mode: str = Query(default="advisory"), _=Depends(require_role(Role.OPERATOR))):
    try:
        m = EnforcementMode(mode)
    except ValueError:
        raise HTTPException(status_code=422, detail="mode must be 'advisory' or 'blocking'")
    return get_service().evaluate(req, mode=m, dry_run=dry_run)


@router.get("/decisions", response_model=EnforcementDecisionLog)
def list_decisions(agent_id: Optional[str] = Query(default=None), limit: int = Query(default=200, ge=1, le=1000), _=Depends(require_role(Role.VIEWER))):
    """The enforcement decision history, and whether the store actually answered.

    RESPONSE SHAPE CHANGED 2026-11-12, from a bare `List[EnforcementDecision]` to
    `EnforcementDecisionLog`. The list form could not distinguish an empty decision log
    from a failed read, because the service caught every exception and returned `[]`. On an
    audit trail that ambiguity is the costly one: "nothing was denied" and "we cannot tell
    you what was denied" are opposite claims to a reviewer.

    **Read `decisions_measured` FIRST.** `records: []` with `decisions_measured: true` is a
    measured finding; with `false` it is UNKNOWN and must not be rendered as zero. Also
    check `truncated` -- a full page makes `total` a floor, and a floor can prove a
    decision happened but never that none did.

    Breaking a response shape is normally a cost; here it was free and that is itself worth
    recording. `grep -rn "enforcement/decisions|listDecisions" frontend/src` found **zero
    callers** on 2026-11-12 outside `api/client.ts`'s own `decisions` method, which is also
    uncalled. A route nobody consumes can be corrected without a migration -- and the fact
    that this one went uncorrected for so long is partly BECAUSE nothing consumed it, so
    nothing ever rendered the ambiguity and made it visible.

    Still VIEWER: this is a read, and it is the artifact a reviewer needs in order to
    judge what the control plane decided. As on the model-enforcement plan routes,
    `require_role(Role.VIEWER)` means **authenticated with no role distinction** rather
    than a VIEWER-level check -- `Role.VIEWER == 0` and `require_role` tests
    `user_role < min_role` -- so it authenticates and then draws no line between the three
    roles.
    """
    return get_service().list_decisions(agent_id=agent_id, limit=limit)


class LinkResolutionRequest(BaseModel):
    handoff_id: Optional[str] = None
    resolved_decision_id: Optional[str] = None


@router.post("/decisions/{decision_id}/link")
def link_resolution(decision_id: str, req: LinkResolutionRequest, _=Depends(require_role(Role.OPERATOR))):
    get_service().link_resolution(decision_id, req.handoff_id, req.resolved_decision_id)
    return {"linked": decision_id, "handoff_id": req.handoff_id, "resolved_decision_id": req.resolved_decision_id}


@router.post("/policies", response_model=EnforcementPolicy, status_code=201)
def create_policy(req: EnforcementPolicyCreate, _=Depends(require_role(Role.OPERATOR))):
    return get_service().create_policy(req)


@router.get("/policies", response_model=List[EnforcementPolicy])
def list_policies(_=Depends(require_role(Role.VIEWER))):
    return get_service().list_policies()


@router.get("/policies/{policy_id}", response_model=EnforcementPolicy)
def get_policy(policy_id: str, _=Depends(require_role(Role.VIEWER))):
    p = get_service().get_policy(policy_id)
    if not p:
        raise HTTPException(status_code=404, detail="Policy not found")
    return p


@router.delete("/policies/{policy_id}", response_model=EnforcementPolicy)
def delete_policy(policy_id: str, _=Depends(require_role(Role.OPERATOR))):
    p = get_service().delete_policy(policy_id)
    if not p:
        raise HTTPException(status_code=404, detail="Policy not found")
    return p

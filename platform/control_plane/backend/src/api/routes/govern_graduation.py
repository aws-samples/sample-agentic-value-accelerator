"""Govern Graduation — earned/progressive autonomy computed from real signals.

GET reads compute graduation live from the audit log; POST actions persist
human-grant intent and append an audit event (never auto-promote). A seed
endpoint backfills a demo roster with dated real approval events so the board
shows real movement in a fresh environment.
"""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from models.govern_audit import AuditCategory, AuditEventCreate, AuditSeverity
from models.govern_graduation import (
    AgentGraduation,
    GraduationRecord,
    GraduationRecordCreate,
    GraduationSummary,
)
from services.govern_audit_service import (
    DEMO_SEED_MARKER,
    DEMO_TITLE_PREFIX,
    GovernAuditService,
    seed_marker,
)
from services.govern_graduation_service import GovernGraduationService, StepDownGuardError

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/graduation", tags=["govern-graduation"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_graduation", region_scope.CONTROL_PLANE, prefix="/govern/graduation")


def get_service() -> GovernGraduationService:
    def _build() -> GovernGraduationService:
        audit = GovernAuditService(
            table_name=settings.GOVERN_AUDIT_TABLE_NAME, region=settings.AWS_REGION,
        )
        return GovernGraduationService(
            table_name=settings.GOVERN_GRADUATION_TABLE_NAME,
            audit_service=audit,
            region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("govern_graduation:get_service", _build)


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/records", response_model=List[GraduationRecord])
def list_records(_=Depends(require_role(Role.VIEWER))):
    return get_service().list_records()


@router.get("/summary", response_model=GraduationSummary)
def summary(_=Depends(require_role(Role.VIEWER))):
    return get_service().summarize()


@router.get("", response_model=List[AgentGraduation])
def list_graduations(_=Depends(require_role(Role.VIEWER))):
    return get_service().list_graduations()


@router.get("/{agent_id}", response_model=AgentGraduation)
def get_graduation(agent_id: str, _=Depends(require_role(Role.VIEWER))):
    g = get_service().get_graduation(agent_id)
    if not g:
        raise HTTPException(status_code=404, detail="No graduation record for agent")
    return g


@router.post("/records", response_model=GraduationRecord, status_code=201)
def upsert_record(
    req: GraduationRecordCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Create or update a graduation record.

    The actor on every write in this file resolves the VERIFIED bearer token's `email`
    claim first, then the `x-user-email` header, then `"unknown"` - see
    `core.rbac.audit_actor`. These rows record who granted an agent more autonomy, so
    the previous literal "user" was the worst case: it reads like a real principal, so
    nobody goes looking for the identity that was never captured. The header on its own
    was not enough: `_extract_role` in core/rbac.py honours `x-user-email` ONLY under
    the dev-auth bypass, so in production the role comes from the verified JWT and the
    header is ignored for authorization - leaving the grantor of an autonomy increase
    as a string any caller who reached the endpoint could set. The header is kept
    because it is still the identity in dev, which is where `_extract_role` reads it.
    Note the seed endpoint below deliberately keeps its own literals ("seed", a
    reserved example domain) - those are honest.
    """
    return get_service().upsert(req, created_by=audit_actor(request, x_user_email))


class PromoteRequest(BaseModel):
    probation_days: Optional[int] = None
    override_step_down: bool = False


@router.post("/{agent_id}/promote", response_model=AgentGraduation)
def promote(
    agent_id: str,
    # `request` precedes `req` because `req` is defaulted and Python forbids a
    # non-defaulted parameter after a defaulted one. FastAPI resolves `Request` by
    # annotation, not position, so the route signature is unchanged for callers.
    request: Request,
    req: PromoteRequest = PromoteRequest(),
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    try:
        g = get_service().promote(
            agent_id, promoted_by=audit_actor(request, x_user_email),
            probation_days=req.probation_days, override_step_down=req.override_step_down,
        )
    except StepDownGuardError as e:
        raise HTTPException(status_code=409, detail=str(e))
    if not g:
        raise HTTPException(status_code=409, detail="Cannot promote (missing record or already at L4)")
    return g


class StepDownRequest(BaseModel):
    reason: str
    triggered_by_event_id: Optional[str] = None


@router.post("/{agent_id}/step-down", response_model=AgentGraduation)
def step_down(
    agent_id: str,
    req: StepDownRequest,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    g = get_service().step_down(
        agent_id, reason=req.reason, triggered_by_event_id=req.triggered_by_event_id,
        actor=audit_actor(request, x_user_email),
    )
    if not g:
        raise HTTPException(status_code=404, detail="No graduation record for agent")
    return g


class IncidentRequest(BaseModel):
    severity: str = "high"
    detail: str = "Manually reported incident"


@router.post("/{agent_id}/report-incident", response_model=AgentGraduation)
def report_incident(agent_id: str, req: IncidentRequest = IncidentRequest(), _=Depends(require_role(Role.OPERATOR))):
    g = get_service().report_incident(agent_id, severity=req.severity, detail=req.detail)
    if not g:
        raise HTTPException(status_code=404, detail="No graduation record for agent")
    return g


# --- Demo seed: a fixed roster + dated real approval backfill ---


class SeedRequest(BaseModel):
    reset: bool = False


# 6 named demo agents that also appear in the Handoff Workspace roster. The
# decision counts / agreement rates are tuned against THRESHOLDS so the seeded
# board tells the full earned-autonomy story — some agents have EARNED promotion,
# some are conditional/insufficient, one should step down — rather than everyone
# failing the same gate. L2->L3 needs >=500 decisions & >=90% agreement over
# >=30d; L3->L4 needs >=5000 & >=95%.
_DEMO_ROSTER = [
    # READY: cleared L2->L3 — >=500 decisions, >=90% agreement, long tenure.
    {"agent_id": "agt-00001", "name": "Retail-Agent-1", "business_unit": "Retail Banking", "current_level": 2, "reviewer_hours_per_month": 42, "approvals": 690, "rejects": 18, "days": 65},
    # NOT-READY: solid agreement but not enough decisions logged yet (insufficient).
    {"agent_id": "agt-00002", "name": "Capital-Agent-2", "business_unit": "Capital Markets", "current_level": 2, "reviewer_hours_per_month": 55, "approvals": 95, "rejects": 22, "days": 20},
    # READY: cleared L2->L3 comfortably — high volume, very high agreement.
    {"agent_id": "agt-00003", "name": "Wealth-Agent-3", "business_unit": "Wealth Management", "current_level": 2, "reviewer_hours_per_month": 30, "approvals": 880, "rejects": 22, "days": 120},
    # READY: cleared L2->L3.
    {"agent_id": "agt-00004", "name": "Risk-Agent-4", "business_unit": "Risk & Fraud", "current_level": 2, "reviewer_hours_per_month": 68, "approvals": 610, "rejects": 26, "days": 48},
    # NOT-READY: low agreement — the human is still adding real safety (L3 target 90%).
    {"agent_id": "agt-00005", "name": "Ops-Agent-5", "business_unit": "Operations", "current_level": 2, "reviewer_hours_per_month": 25, "approvals": 380, "rejects": 300, "days": 40},
    # NOT-READY: insufficient evidence — barely any decisions logged.
    {"agent_id": "agt-00006", "name": "Service-Agent-6", "business_unit": "Customer Service", "current_level": 2, "reviewer_hours_per_month": 50, "approvals": 40, "rejects": 3, "days": 12},
]


@router.post("/seed")
def seed_demo(req: SeedRequest = SeedRequest(), _=Depends(require_role(Role.OPERATOR))):
    """Backfill the demo roster with graduation records + dated SEED-MARKED approval events.

    Every event is a real row in the audit table keyed by the canonical agent_id, so the
    board's numbers are real counts — just pre-populated so a fresh env isn't empty.
    Idempotent-ish: creates records and appends a backfill batch.

    MARKED, because "a real row" is not "a measurement". This endpoint writes thousands of
    dated APPROVAL events, and they used to come back from GET /govern/audit/events
    indistinguishable from recorded ones: an actor at a reserved example domain, no marker,
    and `live: true` from a reachable table over the top. Every surface computing off the
    audit log was presenting seeded decisions as the estate's own history.

    The marker is the AI Ops demo seeder's, not a new one (see the block above
    AuditEventFeed in services/govern_audit_service.py): `summary` carries the "[DEMO] "
    prefix and `decision_context` carries `[AVA-DEMO-SEED:<slug>]`, which is the same
    free-text arm changes (`notes`) and SLA targets (`description`) use. One grep finds
    all of it; `GET /govern/audit/events/feed` reports how many of the events it returns
    carry it, in its `seeded` count.
    """
    from datetime import datetime, timedelta
    svc = get_service()
    audit = svc.audit
    # reset clears the table-free in-memory buffers so re-seeding doesn't
    # double-count the backfilled decisions (no-op when backed by DynamoDB).
    if req.reset:
        try:
            type(svc)._mem.clear()
            type(audit)._mem.clear()
        except Exception:
            pass
    created = []
    appended = 0
    for a in _DEMO_ROSTER:
        svc.upsert(GraduationRecordCreate(
            agent_id=a["agent_id"], name=a["name"], business_unit=a["business_unit"],
            current_level=a["current_level"], reviewer_hours_per_month=a["reviewer_hours_per_month"],
        ), created_by="seed")
        # Per-agent slug, so a teardown can target one agent's backfill rather than the
        # whole batch. Alnum + hyphens only: that is what the seeder's slug parser reads.
        marker = seed_marker(f"graduation-backfill-{a['agent_id']}")
        # Dated backfill: spread approve/reject events across the agent's window.
        total = a["approvals"] + a["rejects"]
        span_days = a["days"]
        for i in range(total):
            is_reject = i < a["rejects"]
            # newest events are approvals so trend reads slightly rising for healthy agents
            days_ago = span_days - int((i / max(1, total - 1)) * span_days)
            event_ts = datetime.utcnow() - timedelta(days=days_ago)
            audit.append(AuditEventCreate(
                category=AuditCategory.APPROVAL,
                severity=AuditSeverity.LOW,
                actor="reviewer@bank.example",
                agent=a["agent_id"],
                # The prefix stays on the STORED summary rather than being cosmetic: it is
                # the human-visible half of the seeder's marker scheme, and it is what a
                # renderer too old to read the feed's `seeded` count can still fall back to.
                summary=f"{DEMO_TITLE_PREFIX}{a['name']}: backfilled decision",
                action="reject" if is_reject else "approve",
                decision_context=(
                    f"{marker} Seeded historical decision for the demo roster. A real audit "
                    "row - it really is in the table - but not a measurement of this estate."
                ),
            ), created_by="seed", ts=event_ts)
            appended += 1
        created.append(a["agent_id"])
    # `seed_marker` / `audit_events` are reported so a caller can find or reverse exactly
    # what this wrote without reading this file. Existing keys are unchanged.
    return {
        "seeded_agents": created,
        "roster": len(_DEMO_ROSTER),
        "audit_events": appended,
        "seed_marker": DEMO_SEED_MARKER,
    }

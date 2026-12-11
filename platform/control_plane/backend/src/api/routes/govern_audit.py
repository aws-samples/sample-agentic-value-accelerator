"""Govern Audit — append-only audit / decision log API routes.

Append-only by design (no PUT/DELETE): the log is an examiner-facing
system-of-record. Human decisions from the Govern module (e.g. handoff
approvals) POST here; the Audit & Incidents view GETs the merged stream.
"""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field

from core import aws_clients, region_scope
from core import region_config
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from models.govern_audit import AuditCategory, AuditEvent, AuditEventCreate
from services.govern_audit_service import (
    AuditEventFeed,
    AuditEventReadUnavailable,
    GovernAuditService,
)
from services.govern_guardrail_check_service import (
    GovernGuardrailCheckService,
    GuardrailNotReadyError,
)
from services.guardrail_service import GuardrailService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/audit", tags=["govern-audit"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_audit", region_scope.CONTROL_PLANE, prefix="/govern/audit")


def get_service() -> GovernAuditService:
    def _build() -> GovernAuditService:
        return GovernAuditService(
            # Control-plane table: one home region, resolved by tier-1 rules.
            table_name=settings.GOVERN_AUDIT_TABLE_NAME,
            region=region_config.table_region("GOVERN_AUDIT"),
        )

    return aws_clients.process_cached("govern_audit:get_service", _build)


def get_check_service() -> GovernGuardrailCheckService:
    def _build() -> GovernGuardrailCheckService:
        return GovernGuardrailCheckService(
            audit_service=get_service(),
            guardrail_service=GuardrailService(
                # Regions resolve per tier inside the service: the template table in
                # the control region, Bedrock/CloudWatch in the governed region.
                table_name=settings.GUARDRAILS_TABLE_NAME,
            ),
            # bedrock-runtime ApplyGuardrail is a governed-resource call, so it
            # belongs in the governed region, not the control-plane region.
            region=settings.GOVERN_AWS_REGION,
        )

    return aws_clients.process_cached("govern_audit:get_check_service", _build)


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.post("/events", response_model=AuditEvent, status_code=201)
def append_event(
    req: AuditEventCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Append an audit event. Attribution resolves the VERIFIED bearer token's `email`
    claim first, then the `x-user-email` header, then `"unknown"` - see
    `core.rbac.audit_actor`.

    created_by="user" was worse than no attribution on an examiner-facing
    system-of-record: it reads like a real principal, so nobody goes looking for the
    identity that was never captured. The header alone did not fix that. `_extract_role`
    in core/rbac.py honours `x-user-email` ONLY while the dev-auth bypass is allowed; in
    production the role comes from the verified JWT and the header is ignored for
    authorization, so an actor read from it was a value any caller who reached this
    endpoint could set to anything. Taking the token claim first means the stored actor
    is the authenticated caller wherever there is one, and the header still supplies the
    identity in dev - which is the only place `_extract_role` reads it.
    """
    svc = get_service()
    return svc.append(req, created_by=audit_actor(request, x_user_email))


def _parse_category(category: Optional[str]) -> Optional[AuditCategory]:
    """Shared by both read routes so they cannot disagree about a bad category."""
    try:
        return AuditCategory(category) if category else None
    except ValueError:
        raise HTTPException(
            status_code=422,
            detail=f"Invalid category '{category}'. Valid: {[c.value for c in AuditCategory]}",
        )


@router.get("/events", response_model=List[AuditEvent])
def list_events(
    category: Optional[str] = Query(default=None),
    limit: int = Query(default=200, ge=1, le=1000),
    _=Depends(require_role(Role.VIEWER)),
):
    """The events as a BARE LIST — no provenance. Use /events/feed to badge liveness.

    This shape is unchanged and still supported: callers on the wire parse a bare array.
    But it cannot answer the question a Live badge claims to answer. The service serves
    its in-memory buffer at HTTP 200 when the DynamoDB read fails, so "the call returned"
    is true in both the measured and the degraded case, and a frontend inferring liveness
    from a successful fetch badged the same data Demo, then Live, then Live across three
    reloads. GET /events/feed returns these same events plus `live` / `source` / `note`
    and the seeded/measured counts.
    """
    svc = get_service()
    return svc.list(category=_parse_category(category), limit=limit)


# DECLARED BEFORE /events/{event_id} ON PURPOSE. FastAPI resolves routes in declaration
# order, so the parameterized route would otherwise swallow "feed" as an event id and
# answer 404.
@router.get("/events/feed", response_model=AuditEventFeed)
def list_events_feed(
    category: Optional[str] = Query(default=None),
    limit: int = Query(default=200, ge=1, le=1000),
    _=Depends(require_role(Role.VIEWER)),
):
    """The same events as GET /events, plus the provenance of the read that produced them.

    `live` is True only when the DynamoDB query SUCCEEDED - it is a statement about the
    read, never about the row count. So:

      * a table that answered and is EMPTY  -> live=true, total=0, and a note saying the
        zero is measured. Not a degrade.
      * a read that FAILED                  -> live=false, source="memory", and a note
        naming it. A total of 0 there means "nothing buffered", not "the log is empty".

    `seeded` counts how many of the returned events carry the demo seed marker (the AI
    Ops seeder's vocabulary, written by POST /govern/graduation/seed). A surface badging
    this feed wants `live && seeded == 0`: a reachable table full of plants is not a
    measurement of the estate. `seeded + measured == total`, and `total` is a floor rather
    than a total whenever `truncated` is true.
    """
    svc = get_service()
    return svc.list_feed(category=_parse_category(category), limit=limit)


@router.get("/events/{event_id}", response_model=AuditEvent)
def get_event(event_id: str, ts: Optional[str] = Query(default=None), _=Depends(require_role(Role.VIEWER))):
    """One audit event. 404 ONLY when the store answered and does not hold it.

    THE 404 USED TO COVER BOTH CASES, and on an audit log that is the worst available
    conflation. `svc.get` returned None for a failed read as well as for a measured
    absence, so an unreadable table answered *"Audit event not found"* - a positive claim
    about the record - to a caller asking precisely because they needed to know whether it
    existed. An auditor told "no such event" by a broken read has been misinformed, not
    merely unserved.

    Now:
      * store answered, no such event -> **404**, a measured absence.
      * store could not be read       -> **503**, naming the id and the failure class, so
                                         the caller retries rather than concludes.

    503 rather than 500 because this is an upstream-dependency failure a caller can
    sensibly retry, and emphatically not 404, which is a statement about the resource
    rather than about the server. This is the direction document's §6 obligation 1 applied
    to a single-item read.
    """
    svc = get_service()
    try:
        e = svc.get(event_id, ts=ts)
    except AuditEventReadUnavailable as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "message": str(exc),
                "refused_by": "audit-store-unreadable",
                "event_id": exc.event_id,
                "note": (
                    "This is NOT 'event not found'. The audit store did not answer, so "
                    "whether this event exists is UNKNOWN. Retry; do not record this as "
                    "an absence."
                ),
            },
        ) from exc
    if not e:
        raise HTTPException(status_code=404, detail="Audit event not found")
    return e


# --- Live signal: real Bedrock guardrail check -> audit log ---


class GuardrailCheckRequest(BaseModel):
    template_id: str = Field(..., description="Guardrail template with a published Bedrock guardrail")
    text: str = Field(..., min_length=1, max_length=25000)
    source: str = Field(default="OUTPUT", pattern="^(INPUT|OUTPUT)$")
    agent: Optional[str] = None


@router.post("/check-guardrail")
def check_guardrail(
    req: GuardrailCheckRequest,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Run a REAL Bedrock guardrail check; on intervention, write an audit event.

    This is a live AWS signal — it calls bedrock-runtime ApplyGuardrail. Returns
    503 if the guardrail isn't published, 502 if the Bedrock call fails (e.g. no
    credentials locally), so failures are surfaced honestly rather than mocked.

    The audit event's `actor` resolves the verified bearer token's `email` claim first,
    then the `x-user-email` header, then `"unknown"` - see `core.rbac.audit_actor` and
    `append_event` above for why the header cannot be trusted on its own.
    """
    svc = get_check_service()
    try:
        return svc.check(
            template_id=req.template_id,
            text=req.text,
            source=req.source,
            agent=req.agent,
            actor=audit_actor(request, x_user_email),
        )
    except GuardrailNotReadyError as e:
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        # Log full error server-side; send generic message to frontend.
        logger.error(f"Guardrail check failed: {e}")
        raise HTTPException(status_code=502, detail="Bedrock guardrail check failed — check server logs for details.")

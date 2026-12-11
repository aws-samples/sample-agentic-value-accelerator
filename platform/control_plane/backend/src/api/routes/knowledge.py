"""Knowledge API routes — discovery and registration."""

import asyncio
import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor

from fastapi import APIRouter, HTTPException, Depends as RBACDepends

from core import aws_clients
from core.aws_paging import denial_note, paginate_bounded, paginate_bounded_manual
from core.config import settings
from core.rbac import Role, require_role
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from models.knowledge import (
    GlueDatabase,
    GlueDatabaseListResponse,
    GlueTable,
    AthenaWorkgroup,
    AthenaWorkgroupListResponse,
    KnowledgeRegistrationCreate,
    KnowledgeRegistration,
    KnowledgeRegistrationListResponse,
)
from services.knowledge_service import KnowledgeService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/knowledge", tags=["knowledge"])

# ── DISCOVERY PAGE SIZES AND CACHE TTL ───────────────────────────────────────────────
#
# Documented maxima, read off the botocore service model on 1.43.118 (which is generated
# from each service's own API spec):
#
#     glue:GetDatabases.MaxResults      min=1 max=100
#     glue:GetTables.MaxResults         min=1 max=100
#     athena:ListWorkGroups.MaxResults  min=1 max=50
#
# None of the three calls paginated at all before this change, let alone set a page size.
_GLUE_PAGE_SIZE = 100
_ATHENA_PAGE_SIZE = 50

# Item ceilings. Exceeding one is disclosed as truncation (from the paginator's own
# resume_token, never from comparing a length against the cap) and the read degrades to
# live=False rather than silently offering a short catalog.
_GLUE_MAX_DATABASES = 2000
_GLUE_MAX_TABLES = 5000
_ATHENA_MAX_WORKGROUPS = 1000

# Cache TTL for the discovery reads. These are DISCOVERY surfaces that populate a
# registration form: the operator picks a database and a workgroup, so the list only has
# to be as fresh as the rate at which someone creates one of those - a console or IaC
# action, measured in minutes at best. 300s is the same TTL the knowledge-base inventory
# next door uses for the same reason.
#
# `get_or_load` sets the expiry on a FRESH LOAD ONLY, so a cache hit does not extend it;
# and `should_cache=lambda r: r.live` keeps a partial catalog out of the shared cache
# entirely. Neither read is in core/cache_prewarm.py and neither is added: both are
# demand-path only (they are called when the registration form opens, not by any
# dashboard), and a row warming an endpoint nobody loads spends sweep budget to warm
# nothing - the trap recorded against posture-score in that module.
_GLUE_TTL = 300


# --- Service singleton ---


def _get_knowledge_svc() -> KnowledgeService:
    def _build() -> KnowledgeService:
        return KnowledgeService(
            table_name=settings.KNOWLEDGE_TABLE_NAME,
            region=settings.AWS_REGION,
        )

    return aws_clients.process_cached("knowledge:get_knowledge_svc", _build)


def _glue_client():
    return aws_clients.client("glue", settings.AWS_REGION)


def _athena_client():
    return aws_clients.client("athena", settings.AWS_REGION)


# --- Background provisioning ---
#
# Provisioning is fire-and-forget: register/retry/delete must answer immediately and let
# the KB or data-lake build run on. It used to be `asyncio.create_task`, which only works
# from a coroutine - and the handlers that called it were `async def` while doing
# synchronous DynamoDB and boto3 work, which is the event-loop starvation this module was
# fixed for. Both halves of that were wrong in the same way:
#
#   - the handler held the single event loop for its own DynamoDB round trip, and
#   - the task it scheduled is a coroutine whose body is blocking boto3 (KBProvisioner
#     creates an OpenSearch collection and polls it), so once the loop picked it up it
#     held the loop for the WHOLE provisioning run, not just the handler's duration.
#
# A worker thread fixes both. `asyncio.run` gives the coroutine its own loop inside that
# thread, so nothing it blocks on is the request loop. This is also the pattern already
# used for background test runs in routes/deployments.py.
#
# The future is retained deliberately: a bare `asyncio.create_task` keeps no strong
# reference and can be garbage-collected mid-flight, and a submitted future that nobody
# holds swallows the exception silently. `_log_provisioning_result` is the only place a
# provisioning crash becomes visible, because no caller is waiting on it.
_provision_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="kb-provision")
_provision_futures: set = set()


def _log_provisioning_result(future) -> None:
    """Drain a finished background provisioning future so its exception is not lost.

    MASKED, not logged raw. A provisioner failure is almost always a boto3 `ClientError`,
    and botocore copies the service's message verbatim - for an AccessDenied that is AWS's
    "User: <caller arn> is not authorized to perform: ... on resource: <target arn>",
    carrying the account id and the task role. `logger.exception` would put that, and the
    account id a TrailNotFound-style message repeats bare outside any ARN, straight into
    the backend log. The traceback is given up for that: the exception type plus the masked
    message still names the cause, and no stack frame here is news - the interesting frames
    are inside the provisioner, which logs its own.

    The ORDER is the same composition `_safe_err` uses in services/govern_controls_service.py
    and is not interchangeable: mask_arn_in_text first, so whole ARNs collapse to
    `[ARN:tail]` and the role path goes with them, THEN mask_account_id for the bare
    12-digit ids that sit outside any ARN. Inverted, the account id inside the ARN is
    rewritten first, the ARN regex no longer matches, and `assumed-role/<role>/<session>`
    survives in the log - measured, which is why this note exists.
    """
    _provision_futures.discard(future)
    try:
        future.result()
    except Exception as exc:
        reason = mask_account_id(mask_arn_in_text(f"{type(exc).__name__}: {exc}"))
        logger.error("Background knowledge provisioning failed: %s", reason)


def _provision_in_background(coro) -> None:
    """Run a provisioning coroutine on its own loop in a worker thread."""
    future = _provision_executor.submit(asyncio.run, coro)
    _provision_futures.add(future)
    future.add_done_callback(_log_provisioning_result)


# -----------------------------------------------------------------------------
# Discovery
# -----------------------------------------------------------------------------

# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/glue/databases", response_model=GlueDatabaseListResponse)
def list_glue_databases(_=RBACDepends(require_role(Role.VIEWER))):
    """List Glue databases with their tables — paged, bounded, cached and disclosed.

    Three defects, all fixed here:

    **No pagination at all.** `get_databases()` and `get_tables()` were each called once
    and their first page reported as the whole set. Neither errors when there is more:
    they return a `NextToken` nobody read. An account with 150 Glue databases rendered
    whatever Glue chose to put on page one, under no caveat, and the data-lake
    registration form downstream offers the user exactly this list - so a missing database
    is not cosmetic, it is a database the operator cannot select.

    **An N+1 with no page size.** `get_tables` runs once PER DATABASE, and
    `glue:GetTables.MaxResults` caps at 100 (botocore service model, 1.43.118, generated
    from the service's own API spec). Nothing passed a page size, so Glue chose for every
    one of those walks. Same for `GetDatabases`, also max 100.

    **No cache.** Every request re-walked the whole catalog.
    """
    result, _cached_at = get_or_load(
        f"knowledge:glue:databases:{settings.AWS_REGION}",
        _GLUE_TTL,
        _load_glue_databases,
        # A read that could not measure every database is not pinned for the whole TTL;
        # the next caller retries rather than inheriting a partial catalog.
        should_cache=lambda r: r.live,
    )
    return result


def _load_glue_databases() -> GlueDatabaseListResponse:
    """Live loader. Per-database table walks are partitioned measured / unmeasured."""
    glue = _glue_client()

    db_read = paginate_bounded(
        glue, "get_databases", "DatabaseList",
        page_size=_GLUE_PAGE_SIZE, max_items=_GLUE_MAX_DATABASES,
    )
    if not db_read.complete:
        # The database list itself is a fragment. There is no honest partial answer here:
        # a caller cannot select from a list that silently omits rows, so the rows are
        # discarded rather than offered. `failure_reason` names the AWS error code.
        logger.warning(
            "Glue database list is UNMEASURED (%s); %d partial row(s) discarded.",
            db_read.failure_reason or "the walk did not complete", len(db_read.items),
        )
        return GlueDatabaseListResponse(
            databases=[],
            live=False,
            source="unavailable-fallback",
            note=denial_note("The Glue database catalog", db_read),
        )

    databases: list[GlueDatabase] = []
    unmeasured: list[str] = []
    # Counted INDEPENDENTLY of the two buckets, as each database is consumed. Deriving it
    # as `len(databases) + len(unmeasured)` would make the partition assert below
    # tautological - it would restate its own inputs and could never fail, which is worse
    # than no assert because it reads like a guard.
    attempted = 0

    for db in db_read.items:
        name = db.get("Name") or ""
        if not name:
            continue
        attempted += 1
        t_read = paginate_bounded(
            glue, "get_tables", "TableList",
            page_size=_GLUE_PAGE_SIZE, max_items=_GLUE_MAX_TABLES,
            DatabaseName=name,
        )
        if not t_read.complete:
            # Its table list is a FRAGMENT, so the database is EXCLUDED rather than
            # rendered with a short (or empty) table list. Showing it with the tables we
            # happened to get is the shape that let the sibling Service Quotas defect
            # publish a 0.4% sample as a complete posture: the database would appear in
            # the list AND in the "could not be read" note at the same time.
            reason = t_read.failure_reason or "the table walk did not complete"
            logger.warning(
                "Glue tables for database %s are UNMEASURED (%s); %d partial table(s) "
                "discarded rather than shown as a short list.",
                name, reason, len(t_read.items),
            )
            unmeasured.append(f"{name} ({reason})")
            continue
        databases.append(GlueDatabase(
            name=name,
            description=db.get("Description", "") or "",
            tables=[
                GlueTable(name=t["Name"], table_type=t.get("TableType", "") or "")
                for t in t_read.items if t.get("Name")
            ],
        ))

    # Three buckets, never two. `attempted` was counted independently above, so this
    # genuinely tests the partition: a future branch that `continue`s without classifying
    # a database would fail here rather than silently shrinking the denominator.
    assert len(databases) + len(unmeasured) == attempted, (
        f"glue database buckets do not partition: {len(databases)} measured + "
        f"{len(unmeasured)} unmeasured != {attempted} attempted"
    )

    notes: list[str] = []
    if unmeasured:
        notes.append(
            f"{len(databases)} of {attempted} Glue databases measured. Tables could not be "
            f"listed for {', '.join(unmeasured)}, so those databases are EXCLUDED from this "
            f"list - not shown with an empty table set. The list is a floor, not the "
            f"catalog."
        )
    if not databases and not unmeasured:
        notes.append(
            f"Glue answered for {settings.AWS_REGION} but the account holds no databases; "
            "that is a measured zero, not a failed read."
        )

    return GlueDatabaseListResponse(
        databases=databases,
        # A FLOOR: True only when every database AND its tables were walked to the end.
        live=not unmeasured,
        source="glue:GetDatabases + GetTables",
        note=" ".join(notes) or None,
        databases_attempted=attempted,
        databases_measured=len(databases),
        databases_unmeasured=len(unmeasured),
    )


@router.get("/athena/workgroups", response_model=AthenaWorkgroupListResponse)
def list_athena_workgroups(_=RBACDepends(require_role(Role.VIEWER))):
    """List Athena workgroups — paged, bounded, cached and disclosed.

    `list_work_groups()` was a single unpaginated call whose first page was reported as
    the whole set, with no cache. `athena:ListWorkGroups.MaxResults` caps at 50 (botocore
    service model, 1.43.118), which is also now the page size.
    """
    result, _cached_at = get_or_load(
        f"knowledge:athena:workgroups:{settings.AWS_REGION}",
        _GLUE_TTL,
        _load_athena_workgroups,
        should_cache=lambda r: r.live,
    )
    return result


def _load_athena_workgroups() -> AthenaWorkgroupListResponse:
    athena = _athena_client()
    # `paginate_bounded_manual`, NOT `paginate_bounded`. Verified on botocore 1.43.118:
    # `athena.can_paginate("list_work_groups")` is False - Athena returns a `NextToken`
    # but has no entry in botocore's paginator model - so `paginate_bounded` would
    # (correctly) refuse it with a ValueError. The manual variant threads the token itself
    # and detects truncation directly off the response, which is actually MORE reliable
    # than the paginator path's resume_token.
    #
    # The page size goes in op_kwargs under its REAL name, because without a paginator
    # model there is nothing that knows what this operation calls it.
    read = paginate_bounded_manual(
        athena, "list_work_groups", "WorkGroups",
        max_items=_ATHENA_MAX_WORKGROUPS,
        MaxResults=_ATHENA_PAGE_SIZE,
    )
    if not read.complete:
        logger.warning(
            "Athena workgroup list is UNMEASURED (%s); %d partial row(s) discarded.",
            read.failure_reason or "the walk did not complete", len(read.items),
        )
        return AthenaWorkgroupListResponse(
            workgroups=[],
            live=False,
            source="unavailable-fallback",
            note=denial_note("The Athena workgroup list", read),
        )
    return AthenaWorkgroupListResponse(
        workgroups=[
            AthenaWorkgroup(name=wg["Name"], state=wg.get("State", "UNKNOWN"))
            for wg in read.items if wg.get("Name")
        ],
        live=True,
        source="athena:ListWorkGroups",
        note=(
            None if read.items else
            f"Athena answered for {settings.AWS_REGION} but the account has no "
            "workgroups; that is a measured zero, not a failed read."
        ),
    )


@router.get("/bedrock/knowledge-bases")
def list_bedrock_knowledge_bases(_=RBACDepends(require_role(Role.VIEWER))):
    """List existing Bedrock Knowledge Bases in the account."""
    try:
        client = aws_clients.client("bedrock-agent", settings.AWS_REGION)
        knowledge_bases = []
        paginator = client.get_paginator("list_knowledge_bases")
        for page in paginator.paginate():
            for kb in page.get("knowledgeBaseSummaries", []):
                if kb.get("status") == "ACTIVE":
                    knowledge_bases.append({
                        "id": kb["knowledgeBaseId"],
                        "name": kb["name"],
                        "description": kb.get("description", ""),
                        "status": kb["status"],
                        "updated_at": str(kb.get("updatedAt", "")),
                    })
        return {"knowledge_bases": knowledge_bases}
    except Exception as e:
        logger.error(f"Failed to list Bedrock knowledge bases: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# -----------------------------------------------------------------------------
# Registration
# -----------------------------------------------------------------------------

@router.post("/register", response_model=KnowledgeRegistration, status_code=201)
def register_knowledge(req: KnowledgeRegistrationCreate, _=RBACDepends(require_role(Role.OPERATOR))):
    """Register a new knowledge source. Returns immediately; provisioning runs in background."""
    svc = _get_knowledge_svc()
    try:
        reg = svc.create(req)

        # Kick off background provisioning based on type
        if req.type == "knowledge_base":
            from services.provisioners.kb_provisioner import KBProvisioner
            provisioner = KBProvisioner(svc)
        elif req.type == "context":
            from services.provisioners.context_provisioner import ContextProvisioner
            provisioner = ContextProvisioner(svc)
        else:
            from services.provisioners.datalake_provisioner import DataLakeProvisioner
            provisioner = DataLakeProvisioner(svc)

        _provision_in_background(provisioner.provision(reg.registration_id, reg.config))

        return reg
    except Exception as e:
        logger.error(f"Failed to register knowledge: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("", response_model=KnowledgeRegistrationListResponse)
def list_knowledge(_=RBACDepends(require_role(Role.VIEWER))):
    """List all knowledge registrations."""
    svc = _get_knowledge_svc()
    try:
        registrations = svc.list_all()
        return KnowledgeRegistrationListResponse(registrations=registrations, total=len(registrations))
    except Exception as e:
        logger.error(f"Failed to list knowledge: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/{registration_id}", response_model=KnowledgeRegistration)
def get_knowledge(registration_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Get a single knowledge registration."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg:
        raise HTTPException(status_code=404, detail="Registration not found")
    return reg


@router.post("/{registration_id}/retry", response_model=KnowledgeRegistration)
def retry_knowledge(registration_id: str, _=RBACDepends(require_role(Role.OPERATOR))):
    """Retry provisioning for a FAILED registration."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg:
        raise HTTPException(status_code=404, detail="Registration not found")
    if reg.status != "FAILED":
        raise HTTPException(status_code=409, detail=f"Can only retry FAILED registrations, current status: {reg.status}")

    svc.update_status(registration_id, "PROVISIONING", error_message="")

    if reg.type == "knowledge_base":
        from services.provisioners.kb_provisioner import KBProvisioner
        provisioner = KBProvisioner(svc)
    elif reg.type == "context":
        from services.provisioners.context_provisioner import ContextProvisioner
        provisioner = ContextProvisioner(svc)
    else:
        from services.provisioners.datalake_provisioner import DataLakeProvisioner
        provisioner = DataLakeProvisioner(svc)

    _provision_in_background(provisioner.provision(registration_id, reg.config))

    reg.status = "PROVISIONING"
    reg.error_message = ""
    return reg


@router.delete("/{registration_id}", status_code=202)
def delete_knowledge(registration_id: str, _=RBACDepends(require_role(Role.OPERATOR))):
    """Delete a knowledge registration. Tears down resources in background."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg:
        raise HTTPException(status_code=404, detail="Registration not found")

    # Guard: Context graphs with pending curation change sets are not deleted
    # by accident. Force-delete goes through PATCH /settings with
    # force_delete=true or a dedicated admin path (V3). Keeping the guard
    # here avoids the "I'll just hit Delete to retry" accident.
    if reg.type == "context" and reg.status == "ACTIVE":
        try:
            pending = _context_change_sets(reg, status_filter="PENDING_REVIEW")
            if pending:
                raise HTTPException(
                    status_code=409,
                    detail=f"{len(pending)} pending change set(s). Approve or reject them from the Curation tab before delete.",
                )
        except HTTPException:
            raise
        except Exception:
            # Change-set listing failure should not block delete — user
            # intention is clear and the graph might already be broken.
            pass

    if reg.type == "knowledge_base":
        from services.provisioners.kb_provisioner import KBProvisioner
        provisioner = KBProvisioner(svc)
    elif reg.type == "context":
        from services.provisioners.context_provisioner import ContextProvisioner
        provisioner = ContextProvisioner(svc)
    else:
        from services.provisioners.datalake_provisioner import DataLakeProvisioner
        provisioner = DataLakeProvisioner(svc)

    _provision_in_background(provisioner.teardown(registration_id, reg.dict()))

    return {"status": "deleting", "registration_id": registration_id}


# =============================================================================
# Context-specific routes
# =============================================================================
#
# These sit under /knowledge for discoverability from a single API client, but
# only apply to registrations of type="context". They also expose cross-type
# reads used by the "attach sources" step of the Context wizard.

from pydantic import BaseModel


def _context_client():
    """Return a SigV4 client for ``context.<region>.api.aws``.

    AWS Context has no public boto3 service model during preview, so every
    call goes over REST signed with SigV4 (console wire shapes derived from
    HAR capture). Reusing the provisioner's helper keeps all Context HTTP
    calls going through one place.
    """
    from services.provisioners.context_sigv4 import ContextSigV4Client
    return ContextSigV4Client(region=settings.AWS_REGION)


def _console_url(path: str) -> str:
    """Deep-link into the AWS Context console in the configured region.

    AWS Context uses the hash-router shape ``/context/home?region=<r>#<path>``.
    A bare ``/context<path>`` returns 404 at the CloudFront edge.
    """
    return f"https://{settings.AWS_REGION}.console.aws.amazon.com/context/home?region={settings.AWS_REGION}#{path}"


def _context_change_sets(reg, status_filter: str | None = None) -> list[dict]:
    """List curation proposals for a Context registration.

    The per-graph nested path ``/agent-contexts/{id}/curation-proposals``
    returns ``UnknownOperationException`` (HAR capture 2026-11-19). The
    working console path is the top-level ``/curation-proposals`` filtered
    by ``agentContextId`` + status + ``accessControl=NO_ACL``.
    """
    from services.provisioners.context_sigv4 import ContextApiError
    graph_id = reg.runtime_id
    if not graph_id:
        return []
    # The console paginates separately over ``NO_ACL`` and ``ACL_RESTRICTED``
    # scopes and merges client-side. Mirror that so we do not silently hide
    # ACL'd proposals.
    client = _context_client()
    merged: list[dict] = []
    for access in ("NO_ACL", "ACL_RESTRICTED"):
        params: list[str] = [
            f"agentContextId={graph_id}",
            f"accessControl={access}",
            "maxResults=100",
        ]
        if status_filter:
            params.append(f"status={status_filter}")
        qs = "&".join(params)
        try:
            resp = client.get(f"/api/v1/curation-proposals?{qs}")
        except ContextApiError as e:
            logger.warning("curation-proposals %s (%s): HTTP %s %s", graph_id, access, e.status, e.body[:200])
            continue
        merged.extend(resp.get("items", resp.get("curationProposals", [])) or [])
    return merged


class ContextSettingsUpdate(BaseModel):
    name: str | None = None
    description: str | None = None
    agentic_retrieval_feedback: bool | None = None


class ContextInvoke(BaseModel):
    tool: str  # SearchContextGraph | TraverseContextGraph | AgenticRetrieve
    query: str = ""
    # Node id for Traverse; additional free-form params accepted
    extra_params: dict = {}


@router.get("/context/ontologies")
def list_context_ontologies(_=RBACDepends(require_role(Role.VIEWER))):
    """List built-in Context ontologies (Data / Enterprise / Business Process)."""
    from services.provisioners.context_sigv4 import ContextApiError
    try:
        resp = _context_client().get("/api/v1/controlplane/ontologies")
    except ContextApiError as e:
        logger.warning("ontologies list: %s", e)
        return {"ontologies": [], "note": f"Could not list ontologies: HTTP {e.status}"}
    return {"ontologies": resp.get("items", resp.get("ontologies", [])) or []}


@router.get("/context/ontologies/{ontology_id}")
def get_context_ontology(ontology_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Get detail for one built-in ontology (``data`` / ``enterprise`` / ``business-process``)."""
    from services.provisioners.context_sigv4 import ContextApiError
    # Guard: ontology_id must be one of the known built-ins.
    allowed = {"data", "enterprise", "business-process"}
    if ontology_id.lower() not in allowed:
        raise HTTPException(status_code=404, detail=f"Unknown built-in ontology: {ontology_id}")
    try:
        resp = _context_client().get(f"/api/v1/controlplane/ontologies/{ontology_id.lower()}")
    except ContextApiError as e:
        logger.warning("ontology detail %s: %s", ontology_id, e)
        raise HTTPException(status_code=e.status, detail=f"Ontology not available: HTTP {e.status}")
    return resp


@router.get("/context/eligible-sources")
def list_context_eligible_sources(_=RBACDepends(require_role(Role.VIEWER))):
    """Sources a Context registration can attach to.

    Called by step 3 of the Register Knowledge wizard. Filters:
      * Only ACTIVE registrations.
      * Only types ``data_lake`` and ``knowledge_base`` (self-attach to another
        Context is not supported in V1).
    """
    svc = _get_knowledge_svc()
    out = []
    for r in svc.list_all():
        if r.status != "ACTIVE":
            continue
        if r.type not in ("data_lake", "knowledge_base"):
            continue
        out.append({
            "registration_id": r.registration_id,
            "name": r.name,
            "type": r.type,
            "description": r.description,
            "config": r.config,
        })
    return {"sources": out}


@router.get("/{registration_id}/change-sets")
def list_change_sets(registration_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Pending curation proposals on a Context graph."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    try:
        return {"change_sets": _context_change_sets(reg)}
    except Exception as e:  # noqa: BLE001
        logger.warning("list_change_sets failed: %s", e)
        return {"change_sets": [], "note": "Change sets could not be read right now"}


@router.post("/{registration_id}/change-sets/{change_set_id}/approve")
def approve_change_set(
    registration_id: str,
    change_set_id: str,
    _=RBACDepends(require_role(Role.OPERATOR)),
):
    """V1 limitation — the change-set approve HTTP shape is not yet captured.

    Returns 501 with a console deep-link so the operator can approve there.
    The listing endpoint remains live via :func:`list_change_sets`.
    """
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    raise HTTPException(
        status_code=501,
        detail={
            "message": "Approve via the AWS Context console in V1 — API shape not yet captured.",
            "console_url": _console_url(f"/agent-contexts/{reg.runtime_id}/curation-proposals"),
        },
    )


@router.post("/{registration_id}/change-sets/{change_set_id}/reject")
def reject_change_set(
    registration_id: str,
    change_set_id: str,
    _=RBACDepends(require_role(Role.OPERATOR)),
):
    """V1 limitation — see :func:`approve_change_set`."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    raise HTTPException(
        status_code=501,
        detail={
            "message": "Reject via the AWS Context console in V1 — API shape not yet captured.",
            "console_url": _console_url(f"/agent-contexts/{reg.runtime_id}/curation-proposals"),
        },
    )


@router.post("/{registration_id}/invoke")
def invoke_context(
    registration_id: str,
    req: ContextInvoke,
    _=RBACDepends(require_role(Role.OPERATOR)),
):
    """Proxy a Context tool call through the native MCP endpoint.

    Signs a JSON-RPC ``tools/call`` to ``context-mcp.<region>.api.aws/mcp``
    with SigV4 (service ``context-mcp``) using the ECS task role, then returns
    the raw tool result. The caller's Cognito identity is logged on the AVA
    side but is NOT forwarded as an IAM principal into Context — a V1
    governance debt noted on the registration.

    OPERATOR, RAISED FROM VIEWER ON 2026-11-25, and the reason is the clause above
    rather than the verb. This handler executes a tool named by the CALLER
    (``req.tool``) against Context under the ECS TASK ROLE's identity, and the task
    role is strictly more privileged than any human caller. A VIEWER could therefore
    reach writes through this proxy that they could not perform directly - a confused
    deputy, where the deputy holds the stronger credential. `tools/call` is not
    read-only by construction: which tools exist is Context's business, and an
    allowlist here would go stale as Context adds them.

    `test_govern_rbac_write_coverage.py` found this: it was VIEWER-gated and absent
    from every one of the three accounting sets. The level was DECIDED rather than
    excused, deliberately - adding it to `VIEWER_MUTATING_WRITES_OUTSIDE_GOVERN`
    would have turned the finding off, and that set's cardinality pin exists to stop
    exactly that ("a new VIEWER-gated mutating create must be argued for, not
    excused"). Consequence accepted: a VIEWER can no longer run Context tools from
    the Context detail page, which becomes read-only for them.
    """
    from services.provisioners.context_sigv4 import ContextApiError, ContextMcpClient
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")

    graph_id = reg.runtime_id
    tool = req.tool
    # Context's MCP tool argument contract uses ``agentContextId`` as the
    # resource key for every graph-scoped tool. The Agent Integration docs
    # tab (and the AWS console) name the tools as AgentContext variants —
    # keep both old/new labels accepted so a stale bundle doesn't fail here.
    arguments: dict[str, object] = {"agentContextId": graph_id}
    tnorm = tool.lower().replace("-", "").replace("_", "")
    if tnorm in ("searchagentcontext", "searchcontextgraph"):
        # Post-GA schema requires ``query`` AND ``searchType`` (enum KEYWORD |
        # SEMANTIC | AUTO). Default to AUTO so the UI's current call shape
        # ``{tool, query}`` keeps working; callers can override via
        # ``extra_params.searchType``.
        if req.query:
            arguments["query"] = req.query
        arguments["searchType"] = req.extra_params.get("searchType", "AUTO")
    elif tnorm in ("traverseagentcontext", "traversecontextgraph"):
        # Post-GA schema requires ``nodeId`` (not ``startNodeId``) and
        # ``traversalStrategy`` (object with edge-type / direction / depth).
        # These must come from the UI — a bad default could silently return
        # the whole graph.
        node_id = req.extra_params.get("nodeId", "")
        if not node_id:
            raise HTTPException(status_code=400, detail="Traverse requires 'nodeId' in extra_params")
        arguments["nodeId"] = node_id
        traversal = req.extra_params.get("traversalStrategy")
        if not traversal:
            raise HTTPException(
                status_code=400,
                detail="Traverse requires 'traversalStrategy' in extra_params (edge types, direction, max depth)",
            )
        arguments["traversalStrategy"] = traversal
    elif tnorm in ("agenticretrieve", "agenticretrievestream"):
        # Post-GA schema requires ``messages`` (not ``query``). Wrap the UI's
        # single-question text into the one-user-turn shape the server
        # expects; callers can override via ``extra_params.messages``.
        existing = req.extra_params.get("messages")
        if existing:
            arguments["messages"] = existing
        elif req.query:
            # Post-GA schema: role is the enum USER / ASSISTANT (uppercase)
            # and content is a plain string, not an array of content blocks.
            arguments["messages"] = [{"role": "USER", "content": req.query}]
        else:
            raise HTTPException(status_code=400, detail="AgenticRetrieve requires 'query' or 'messages'")
    elif tnorm in ("createchangeset", "listchangesets", "getchangeset", "puttrace"):
        pass
    else:
        raise HTTPException(status_code=400, detail=f"Unsupported tool: {tool}")
    # Carry any remaining caller-supplied params through, but don't let them
    # overwrite the keys we just computed from the GA contract.
    arguments.update({k: v for k, v in req.extra_params.items() if k not in arguments})

    mcp = ContextMcpClient(region=settings.AWS_REGION)
    # Resolve the UI tool label against the names the MCP server actually
    # advertises — Context names tools differently from the IAM actions
    # (e.g. ``AgenticRetrieve`` the IAM action vs whatever the MCP server
    # chose). Fall back to the raw name if ``tools/list`` is unavailable.
    try:
        catalog = mcp.list_tools().get("tools", [])
        # Normalise both sides so UI labels resolve to the server's canonical
        # tool name. Post-GA the server prefixes every tool with
        # ``context___`` (e.g. ``context___SearchAgentContext``) and dropped
        # the legacy ``SearchContextGraph`` / ``TraverseContextGraph``
        # aliases, so we both strip the prefix and accept ``*ContextGraph``
        # UI labels as the ``*AgentContext`` server names.
        want = tool.lower().replace("-", "").replace("_", "")
        want_variants = {want, want.replace("contextgraph", "agentcontext")}
        for entry in catalog:
            cname = str(entry.get("name", ""))
            norm = cname.lower().replace("-", "").replace("_", "")
            norm_no_prefix = norm[len("context"):] if norm.startswith("context") and norm != "context" else norm
            if norm in want_variants or norm_no_prefix in want_variants:
                tool = cname
                break
    except Exception as list_err:  # noqa: BLE001
        logger.info("MCP tools/list skipped: %s", list_err)
    try:
        return mcp.call_tool(tool, arguments)
    except ContextApiError as e:
        logger.warning("MCP tool %s failed: %s", tool, e)
        raise HTTPException(
            status_code=502,
            detail={
                "message": f"Context MCP {tool} failed: {e.body[:400]}",
                "console_url": _console_url(f"/agent-contexts/{graph_id}"),
            },
        )
    except Exception as e:  # noqa: BLE001
        logger.warning("MCP tool %s unexpected failure: %s", tool, e)
        raise HTTPException(
            status_code=502,
            detail={
                "message": f"Context MCP {tool} unexpected error: {type(e).__name__}: {e}",
                "console_url": _console_url(f"/agent-contexts/{graph_id}"),
            },
        )


# V2 — mutate attached sources after the Context graph has been created.

class ContextSourceAdd(BaseModel):
    registration_id: str
    extraction_depth: str = "STANDARD"


@router.post("/{registration_id}/sources", status_code=202)
def add_context_source(
    registration_id: str,
    req: ContextSourceAdd,
    _=RBACDepends(require_role(Role.OPERATOR)),
):
    """Attach another registered source to an existing Context graph."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    from services.provisioners.context_provisioner import ContextProvisioner
    provisioner = ContextProvisioner(svc)
    _provision_in_background(provisioner.attach_source(registration_id, req.dict()))
    return {"status": "attaching", "source_registration_id": req.registration_id}


@router.delete("/{registration_id}/sources/{source_registration_id}", status_code=202)
def remove_context_source(
    registration_id: str,
    source_registration_id: str,
    _=RBACDepends(require_role(Role.OPERATOR)),
):
    """Detach a source from an existing Context graph."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    from services.provisioners.context_provisioner import ContextProvisioner
    provisioner = ContextProvisioner(svc)
    _provision_in_background(provisioner.detach_source(registration_id, source_registration_id))
    return {"status": "detaching", "source_registration_id": source_registration_id}


@router.patch("/{registration_id}/settings")
def update_context_settings(
    registration_id: str,
    req: ContextSettingsUpdate,
    _=RBACDepends(require_role(Role.OPERATOR)),
):
    """Rename, re-describe, or toggle agentic-retrieval feedback on a Context graph."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    updates: dict[str, object] = {}
    if req.name is not None:
        updates["name"] = req.name
    if req.description is not None:
        updates["description"] = req.description
    if req.agentic_retrieval_feedback is not None:
        new_config = dict(reg.config)
        new_config["agentic_retrieval_feedback"] = req.agentic_retrieval_feedback
        updates["config"] = new_config
    if updates:
        svc.update_status(registration_id, reg.status, **updates)
    return {"status": "ok"}


# =============================================================================
# V3: Graph Explorer, Policies, Ontology, Trace Feed
# =============================================================================
#
# These routes read or mutate day-2 surfaces of an already-ACTIVE Context graph.
# None of them re-provision resources, so they do not go through the
# background executor — they call the AWS Context API directly and return
# their response to the UI. Each handler degrades to an empty-but-noted
# response when the preview SDK isn't loaded, matching the honest-degrade
# pattern the discovery routes use.


class ContextPolicyCreate(BaseModel):
    name: str
    origins: list[str] = ["INGESTION"]          # INGESTION | AUDIT | FEEDBACK
    change_types: list[str] = ["ADD", "EDIT"]   # ADD | EDIT | DELETE | DEDUPE
    action: str = "HOLD_FOR_REVIEW"             # HOLD_FOR_REVIEW | AUTO_APPROVE | AUTO_REJECT


@router.get("/{registration_id}/mcp-tools")
def context_mcp_tools(registration_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """List the tool catalog the MCP endpoint actually exposes.

    The IAM action names (``context:SearchContextGraph`` …) are not the same
    as the MCP tool names the server advertises. This route runs the MCP
    ``tools/list`` handshake once so the operator can see the real names
    and the UI can keep its tool selector in sync without guessing.
    """
    from services.provisioners.context_sigv4 import ContextApiError, ContextMcpClient
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    mcp = ContextMcpClient(region=settings.AWS_REGION)
    try:
        return mcp.list_tools()
    except ContextApiError as e:
        raise HTTPException(status_code=502, detail=f"MCP tools/list failed: {e}")


@router.get("/{registration_id}/ingestion-status")
def context_ingestion_status(registration_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Per-connection ingestion snapshot for a Context graph.

    Pulls each connection's ``GET /api/v1/connections/{arn}`` payload — that
    is the only place Context surfaces ``status`` / ``subStatus`` / ``failure``
    / ``syncSchedule`` for an attached source. Returns a flat summary the
    UI can render directly.
    """
    from services.provisioners.context_sigv4 import ContextApiError
    import urllib.parse as _u
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    conn_arns = (reg.config or {}).get("connection_arns") or []
    client = _context_client()
    rows: list[dict] = []
    for arn in conn_arns:
        try:
            resp = client.get(f"/api/v1/connections/{_u.quote(arn, safe='')}")
            rows.append({
                "arn": arn,
                "id": resp.get("id", ""),
                "name": resp.get("name", ""),
                "status": resp.get("status", ""),
                "subStatus": resp.get("subStatus"),
                "failure": resp.get("failure"),
                "syncSchedule": resp.get("syncSchedule"),
                "createdAt": str(resp.get("createdAt", "")),
                "updatedAt": str(resp.get("updatedAt", "")),
                "dataSourceType": (resp.get("dataSource", {}) or {}).get("type", ""),
            })
        except ContextApiError as e:
            rows.append({"arn": arn, "error": f"HTTP {e.status}: {e.body[:200]}"})
    return {"connections": rows, "graph_id": reg.runtime_id}


@router.get("/{registration_id}/graph-stats")
def context_graph_stats(registration_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """Node/edge counts for the Graph Explorer tab.

    Uses ``GET /api/v1/agent-contexts/{id}/statistics`` — the public REST
    path that replaced the console-derived ``POST /get-agent-context-statistics``
    RPC at Context GA (2026-12). The old RPC now returns
    ``UnknownOperationException``. ``topNodeTypes`` is not exposed by the
    statistics endpoint, so we fall back to ``get-agent-context-data`` with
    a small sample for a type-count approximation only if stats come back
    cleanly.
    """
    from services.provisioners.context_sigv4 import ContextApiError
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    ctx = _context_client()
    try:
        resp = ctx.get(f"/api/v1/agent-contexts/{reg.runtime_id}/statistics")
    except ContextApiError as e:
        logger.warning("get-agent-context-statistics %s: %s", reg.runtime_id, e)
        return {
            "live": False,
            "note": f"Graph statistics unavailable: HTTP {e.status}",
            "node_count": 0, "edge_count": 0, "top_types": [],
        }
    stats = resp.get("statistics", {}) or {}
    top_types: list[dict] = []
    try:
        data = ctx.post(
            "/api/v1/get-agent-context-data",
            {"agentContextId": reg.runtime_id, "maxResults": 200},
        )
        for row in (data.get("nodeTypeCounts") or [])[:10]:
            top_types.append({
                "type": row.get("type", row.get("nodeType", "")),
                "count": int(row.get("count", row.get("nodeCount", 0)) or 0),
            })
    except ContextApiError:
        # Non-fatal — stats block still returned.
        pass
    return {
        "live": True,
        "node_count": int(stats.get("nodeCount", 0) or 0),
        "edge_count": int(stats.get("edgeCount", 0) or 0),
        "curation_proposals": int(stats.get("curationProposalCount", 0) or 0),
        "top_types": top_types,
    }


@router.get("/{registration_id}/graph-data")
def context_graph_data(
    registration_id: str,
    max_nodes: int = 80,
    _=RBACDepends(require_role(Role.VIEWER)),
):
    """Nodes + edges sample for the Graph Explorer visualization.

    Shapes the raw ``POST /api/v1/get-agent-context-data`` response into the
    flat ``{nodes, edges}`` the SVG renderer needs: each node carries an id,
    type, display label pulled from ``properties.name`` / description when
    present, and its rank. Edges are projected to ``{from, to, type}``.
    """
    from services.provisioners.context_sigv4 import ContextApiError
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")

    capped = max(1, min(int(max_nodes or 80), 200))
    try:
        data = _context_client().post(
            "/api/v1/get-agent-context-data",
            {"agentContextId": reg.runtime_id, "maxResults": capped},
        )
    except ContextApiError as e:
        logger.warning("get-agent-context-data %s: %s", reg.runtime_id, e)
        return {
            "live": False,
            "note": f"Graph data unavailable: HTTP {e.status}",
            "nodes": [], "edges": [], "node_type_counts": [],
            "total_nodes": 0, "total_edges": 0, "truncated": False,
        }

    def _flatten_props(p: dict | None) -> dict[str, str]:
        if not isinstance(p, dict): return {}
        out: dict[str, str] = {}
        for k, v in p.items():
            if isinstance(v, dict):
                # Context returns typed values like {"stringValue": "..."}
                for kind in ("stringValue", "numberValue", "booleanValue"):
                    if kind in v:
                        out[k] = str(v[kind])
                        break
            else:
                out[k] = str(v)
        return out

    nodes_out: list[dict] = []
    for n in (data.get("nodes") or [])[:capped]:
        props = _flatten_props(n.get("properties"))
        # Short, human-ish label: prefer name > description > tail of nodeId.
        raw_id = n.get("nodeId", "")
        label = props.get("name") or props.get("description") or raw_id.rsplit(":", 1)[-1]
        nodes_out.append({
            "id": raw_id,
            "type": n.get("nodeType") or props.get("nodeType") or "",
            "label": label[:80],
            "rank": float(n.get("rank") or 0.0),
            "properties": props,
        })

    edges_out: list[dict] = []
    for e in data.get("edges") or []:
        eid = e.get("edgeId") or {}
        eprops = _flatten_props(e.get("properties"))
        edges_out.append({
            "from": eid.get("from", ""),
            "to": eid.get("to", ""),
            "type": eprops.get("edgeType", ""),
        })

    type_counts = [
        {"type": r.get("type", r.get("nodeType", "")),
         "count": int(r.get("count", r.get("nodeCount", 0)) or 0)}
        for r in (data.get("nodeTypeCounts") or [])
    ]
    return {
        "live": True,
        "nodes": nodes_out,
        "edges": edges_out,
        "node_type_counts": type_counts,
        "total_nodes": int(data.get("totalNodeCount") or 0),
        "total_edges": int(data.get("totalEdgeCount") or 0),
        "truncated": bool(data.get("truncated") or data.get("edgesTruncated") or False),
    }


@router.get("/{registration_id}/policies")
def list_context_policies(registration_id: str, _=RBACDepends(require_role(Role.VIEWER))):
    """List curation policies.

    The HAR shows curation policies are account-global (``GET /api/v1/curation-policies``),
    not per-graph. We return every policy here — the UI labels them with their
    scope so operators can tell which apply to this graph.
    """
    from services.provisioners.context_sigv4 import ContextApiError
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    qs = f"agentContextId={reg.runtime_id}&maxResults=100"
    try:
        resp = _context_client().get(f"/api/v1/curation-policies?{qs}")
    except ContextApiError as e:
        logger.warning("curation-policies list: %s", e)
        return {"policies": [], "note": f"Could not list policies: HTTP {e.status}"}
    # HAR response key is ``items``; legacy guesses kept as fallbacks.
    return {
        "policies": resp.get("items", resp.get("curationPolicies", resp.get("policies", []))) or [],
        "console_url": _console_url("/curation-policies"),
    }


@router.post("/{registration_id}/policies", status_code=201)
def create_context_policy(
    registration_id: str,
    req: ContextPolicyCreate,
    _=RBACDepends(require_role(Role.ADMIN)),
):
    """V1 limitation — create-policy HTTP shape is not yet captured."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    raise HTTPException(
        status_code=501,
        detail={
            "message": "Create curation policies in the AWS Context console for V1 — API shape not yet captured.",
            "console_url": _console_url("/curation-policies/create"),
        },
    )


@router.delete("/{registration_id}/policies/{policy_id}", status_code=202)
def delete_context_policy(
    registration_id: str,
    policy_id: str,
    _=RBACDepends(require_role(Role.ADMIN)),
):
    """V1 limitation — delete-policy HTTP shape is not yet captured."""
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    raise HTTPException(
        status_code=501,
        detail={
            "message": "Delete curation policies in the AWS Context console for V1 — API shape not yet captured.",
            "console_url": _console_url(f"/curation-policies/{policy_id}"),
        },
    )


class ContextOntologyUpload(BaseModel):
    ttl_content: str   # inline TTL — Context accepts either an S3 pointer or inline body
    name: str = "custom"
    replace: bool = False


@router.post("/{registration_id}/ontology", status_code=202)
def upload_context_ontology(
    registration_id: str,
    req: ContextOntologyUpload,
    _=RBACDepends(require_role(Role.ADMIN)),
):
    """V1 limitation — custom ontology upload HTTP shape is not yet captured.

    Built-in ontologies (Data / Enterprise / Business Process) are set during
    registration via ``connectionMappings.ontologyMappings``. Custom TTL
    uploads happen in the AWS Context console for V1.
    """
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    # Validate payload shape even on the 501 path so a malformed body is
    # rejected locally rather than leading the operator to a broken upload.
    if not re.search(r"^\s*(?:@prefix|@base|prefix|base)\b", req.ttl_content[:8000], re.IGNORECASE | re.MULTILINE):
        raise HTTPException(
            status_code=400,
            detail="Payload does not look like Turtle (TTL): no @prefix / @base (or PREFIX / BASE) directive found.",
        )
    raise HTTPException(
        status_code=501,
        detail={
            "message": "Upload custom ontologies in the AWS Context console for V1 — API shape not yet captured.",
            "console_url": _console_url("/ontologies/create"),
        },
    )


@router.get("/{registration_id}/traces")
def list_context_traces(
    registration_id: str,
    kind: str | None = None,         # INGESTION | QUERY | CURATION | AUDIT
    max_items: int = 50,
    _=RBACDepends(require_role(Role.VIEWER)),
):
    """V1 limitation — the trace/event-feed HTTP shape is not yet captured.

    AgentCore feedback traces flow through ``context-mcp`` and
    ``put-trace``; the console surfaces them inline. For V1 we return an
    empty result plus a console deep-link so the UI can degrade gracefully
    rather than rendering a hard error.
    """
    svc = _get_knowledge_svc()
    reg = svc.get(registration_id)
    if not reg or reg.type != "context":
        raise HTTPException(status_code=404, detail="Context registration not found")
    return {
        "traces": [],
        "live": False,
        "note": (
            "Agent trace feed is read-through the AWS Context console in V1. "
            "Open the console link to review PutTrace submissions (OTEL / "
            "ANTHROPIC / BEDROCK_CONVERSE / KIRO) captured for this graph."
        ),
        "console_url": _console_url(f"/agent-contexts/{reg.runtime_id}/traces"),
        "kind": kind,
        "max_items": max_items,
    }

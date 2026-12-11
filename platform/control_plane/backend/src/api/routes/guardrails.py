"""Guardrail template CRUD API routes"""

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from typing import Optional, List
import logging

from models.guardrail import (
    GuardrailTemplate,
    GuardrailTemplateCreate,
    GuardrailTemplateUpdate,
    GuardrailStatus,
    GuardrailPreset,
    GuardrailMetrics,
)
from services.guardrail_service import GuardrailService
from core.aws_paging import paginate_bounded
from core.config import settings
from core.security_utils import mask_account_id, mask_arn_in_text
from core.rbac import Role, audit_actor, require_role
from core import aws_clients

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/guardrails", tags=["guardrails"])

# bedrock:ListGuardrails maxResults maximum, per the botocore service model. Named rather
# than inlined so the value is stated once and a test can pin it; the original 50 was a round
# number that read like a performance knob and became a ceiling on a reported total.
_GUARDRAIL_PAGE = 1000
_GUARDRAIL_MAX_ITEMS = 2000


def get_service() -> GuardrailService:
    def _build() -> GuardrailService:
        # No region argument: GuardrailService resolves two regions per tier - the
        # template table in the control-plane region, Bedrock and its CloudWatch
        # metrics in the governed region. Passing settings.AWS_REGION here (as this
        # site used to) sent the DynamoDB lookup and the Bedrock calls to the same
        # region, so a split deployment returned an empty 200 from both.
        return GuardrailService(table_name=settings.GUARDRAILS_TABLE_NAME)

    return aws_clients.process_cached("guardrails:get_service", _build)


# --- Presets ---

# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/presets", response_model=List[GuardrailPreset])
def list_presets(_=Depends(require_role(Role.VIEWER))):
    """Get pre-built guardrail configuration presets"""
    svc = get_service()
    return svc.get_presets()


# --- Discovery (must be before parameterized routes) ---

@router.post("/discover")
def discover_guardrails(_=Depends(require_role(Role.OPERATOR))):
    """Discover and sync Bedrock Guardrails from AWS account.

    Lists all guardrails in the connected AWS account and imports any that
    aren't already tracked in the inventory. Returns a summary of what was
    discovered and synced.
    """
    svc = get_service()
    return svc.discover_aws_guardrails()


@router.get("/aws-summary")
def get_aws_guardrails_summary(_=Depends(require_role(Role.VIEWER))):
    """Get a summary of guardrails in the AWS account vs tracked inventory.

    NOTE: Guardrails are automatically synced from AWS:
    - On backend startup
    - Every 5 minutes when the guardrails list is queried
    - Manually via POST /discover

    This endpoint shows the current sync status without triggering a sync.
    """
    svc = get_service()
    try:
        # Get tracked guardrails (skip auto_sync to show current state).
        #
        # Exclude DELETED rows from the drift comparison, matching reconcile_orphans.
        # Without this the drift never clears: reconciliation closes an orphan row by
        # setting status=deleted, but a closed row still carries its guardrail_id, so
        # counting it as tracked kept reporting the same orphan forever and made the
        # reconcile endpoint look ineffective.
        all_rows = svc.list_templates(auto_sync=False)
        # AN ABSENT TABLE AND AN EMPTY ONE BOTH ARRIVE HERE AS `[]`.
        #
        # That is deliberate in the service - `list_templates` is typed `List[...]` and
        # callers depend on it - and the reason is kept on the service instead
        # (services/guardrail_service.py:248, served as `reachable`/`note` by
        # GET /guardrails/store-status). This handler is where that list becomes
        # PUBLISHED NUMBERS and an `in_sync` VERDICT, so it is the handler that has to
        # ask. Measured 2026-12-07: `fsi-control-plane-guardrails` exists in none of the
        # 12 probed regions, and without this read the response said `tracked_total: 0`,
        # `untracked_in_aws: <every guardrail in the account>`, `orphaned_templates: 0`,
        # `in_sync: false`, and a drift_note stating that N guardrails "exist in AWS with
        # no template row" - every one of those a measured-looking claim about a control
        # plane store that nothing could read. Same treatment as a failed Bedrock
        # listing below: null, not 0, and no verdict.
        store_error = svc.store_failure()
        store_reachable = store_error is None
        tracked = [t for t in all_rows if str(getattr(t.status, "value", t.status)) != "deleted"]
        tracked_ids = {t.guardrail_id for t in tracked if t.guardrail_id}
        closed_rows = len(all_rows) - len(tracked)

        # List AWS guardrails.
        #
        # This was `list_guardrails(maxResults=50)` with no paging, against an API maximum
        # of 1000. Every number below is derived from the result and every one is rendered
        # as a measurement: `aws_total`, and worse, `orphaned = tracked_ids - aws_ids`. A
        # truncated read does not just undercount `aws_total`, it FABRICATES orphans - the
        # 51st guardrail onward is missing from `aws_ids`, so a live guardrail's row is
        # reported as pointing at nothing, `in_sync` flips to False, and `drift_note`
        # explains at length that enforcement is over-reported. It is now paged.
        read = paginate_bounded(
            svc.bedrock_client, "list_guardrails", "guardrails",
            page_size=_GUARDRAIL_PAGE, max_items=_GUARDRAIL_MAX_ITEMS,
        )
        aws_guardrails = read.items

        aws_ids = {g.get("id") for g in aws_guardrails}

        # A bounded or failed walk cannot support a set difference in either direction, so
        # the drift verdict is withheld rather than guessed. `read.note` is None when the
        # walk was complete, which is what keeps this from being a reflexive caveat.
        listing_note = read.note

        # Drift runs in BOTH directions and this endpoint only looked one way.
        #
        # `untracked` is an AWS guardrail with no template row - something created outside
        # the platform. `orphaned` is the opposite: a template row whose guardrail no longer
        # exists in AWS, because it was deleted there or never finished creating. Only the
        # first was computed, so `in_sync` reported True while rows pointed at nothing.
        #
        # Measured on the reference account: 7 guardrails in AWS, 11 tracked rows all marked
        # active, untracked_in_aws 0, in_sync True. The 7 and the 11 sat in the same payload
        # contradicting the flag. Four rows were stale. Their ids are deliberately not
        # quoted here: they name live guardrails in the reference account, and this repo is
        # published. `GET /guardrails/aws-summary` returns them as `orphaned_ids` at runtime,
        # which is where an id belongs - a comment cannot go stale safely.
        #
        # BOTH directions need a readable STORE as well as a complete LISTING. `untracked`
        # survives a truncated listing (see below) but it does NOT survive an unreadable
        # store: with no rows to compare against, every guardrail in the account reads as
        # "created outside the platform", which is the fabrication rather than a floor.
        untracked = (aws_ids - tracked_ids) if store_reachable else set()
        # `orphaned` is only computable from a COMPLETE listing. On a truncated read the
        # unread tail is indistinguishable from absent, so every guardrail past the bound
        # would be reported as an orphaned row. `untracked` survives truncation: an id that
        # did come back from AWS with no template row is untracked whether or not more ids
        # exist beyond the bound, so it is a floor rather than a fabrication.
        orphaned = (tracked_ids - aws_ids) if (read.complete and store_reachable) else set()

        import time
        from services.guardrail_service import GuardrailService
        last_sync = GuardrailService._last_sync_time
        seconds_since_sync = int(time.time() - last_sync) if last_sync > 0 else None

        return {
            "auto_sync_enabled": True,
            "sync_interval_seconds": GuardrailService._SYNC_INTERVAL_SECONDS,
            "last_sync_seconds_ago": seconds_since_sync,
            # null, not 0, when the listing failed. A 0 there is an artifact of the failure
            # and says nothing about the account, and nothing downstream could tell it apart
            # from an account with no guardrails.
            "aws_total": len(aws_guardrails) if not read.failed else None,
            # True means aws_total is a FLOOR, not a total: read it with listing_note.
            "aws_total_is_floor": read.truncated or read.timed_out,
            "listing_note": listing_note,
            # The template store's own provenance, carried on the same payload as the
            # numbers derived from it. `reachable: false` means every store-derived field
            # below is null because the table could not be read - not because it is empty.
            "store_reachable": store_reachable,
            "store_note": store_error,
            # null, not 0, when the store could not be read: a 0 here is an artifact of
            # the failure and nothing downstream could tell it apart from an account with
            # no template rows. Exactly the treatment `aws_total` already gets above.
            "tracked_total": len(tracked) if store_reachable else None,
            # Rows closed by reconciliation - reported so the count difference between
            # tracked_total and the raw row count is explained rather than puzzling.
            "closed_rows": closed_rows if store_reachable else None,
            "tracked_with_bedrock_id": len(tracked_ids) if store_reachable else None,
            "untracked_in_aws": len(untracked) if store_reachable else None,
            # A template row pointing at a guardrail that is not in AWS. The row typically
            # still says status=active, so anything counting rows over-reports enforcement.
            # null, not 0, on an incomplete listing: 0 would assert there are none.
            "orphaned_templates": (
                len(orphaned) if (read.complete and store_reachable) else None
            ),
            "orphaned_ids": sorted(orphaned),
            # Requires BOTH directions clean. Previously `len(untracked) == 0` alone, which
            # is why 11 rows against 7 guardrails still reported in_sync. null when the
            # listing did not complete or the store could not be read, because neither
            # True nor False is knowable then - and `false` would be the worse guess here,
            # since it names drift as the finding when the finding is an unreadable store.
            "in_sync": (
                (len(untracked) == 0 and len(orphaned) == 0)
                if (read.complete and store_reachable) else None
            ),
            "untracked_ids": list(untracked),
            "drift_note": (
                "; ".join(
                    filter(None, [
                        listing_note,
                        # FIRST, because it invalidates every store-derived clause after
                        # it - a reader who sees only "0 template rows" draws the wrong
                        # conclusion, and the right one is actionable (apply the
                        # control-plane Terraform, or point the backend at the region
                        # that holds the table).
                        f"Template-row comparison is withheld: {store_error}"
                        if store_error else None,
                        f"{len(untracked)} guardrail(s) exist in AWS with no template row"
                        if untracked else None,
                        f"{len(orphaned)} template row(s) reference a guardrail that no longer "
                        f"exists in AWS - they are still marked active, so guardrail counts "
                        f"derived from template rows over-report enforcement by {len(orphaned)}"
                        if orphaned else None,
                        "Orphan detection is withheld: it needs a complete guardrail listing, "
                        "and an unread tail is indistinguishable from a deleted guardrail"
                        if not read.complete else None,
                    ])
                )
                or None
            ),
            "aws_guardrails": [
                {
                    "id": g.get("id"),
                    "name": g.get("name"),
                    "status": g.get("status"),
                    # null, not false, when the store could not be read. `false` on every
                    # row is how an unreadable table renders as "nothing is governed by
                    # the platform" per guardrail, which is the same invention as the
                    # counts above, one row at a time.
                    "tracked": (g.get("id") in tracked_ids) if store_reachable else None,
                }
                for g in aws_guardrails
            ],
        }
    except Exception as e:
        logger.error(f"Failed to get AWS guardrails summary: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/reconcile-orphans")
def reconcile_orphans(
    dry_run: bool = Query(default=True, description="Report what would change without changing it"),
    _=Depends(require_role(Role.ADMIN)),
):
    """Close template rows whose Bedrock guardrail no longer exists.

    Deliberately NOT the DELETE route: delete_template calls _delete_bedrock_guardrail
    first, which for an orphan throws and leaves the row FAILED instead of DELETED - and
    would delete a live guardrail if a row ever carried the wrong id. This endpoint makes
    no AWS mutation. It reads list_guardrails, diffs, and writes only control-plane rows.

    An orphan keeps status=active, so anything counting rows over-reports guardrail
    enforcement. See GET /guardrails/aws-summary for the drift this resolves.

    dry_run defaults TRUE. Pass dry_run=false to apply.
    """
    svc = get_service()
    try:
        return svc.reconcile_orphans(dry_run=dry_run)
    except Exception as e:
        logger.error(f"Orphan reconciliation failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/store-status")
def get_store_status(_=Depends(require_role(Role.VIEWER))):
    """Provenance for the guardrail template store: which table, which region, reachable.

    `GET /guardrails` returns a bare list, and a list cannot distinguish "this account
    has no guardrail templates" from "the table is in a region this backend is not
    looking at". Both render as zero. Read this alongside the list before showing a
    count, and degrade honestly when `reachable` is false: the `note` names the table
    and the region that was searched.
    """
    svc = get_service()
    # Touch the store so the status reflects a real call rather than the last one,
    # which may have been minutes ago or may never have happened.
    svc.list_templates(auto_sync=False)
    return svc.store_status()


# --- CRUD ---

@router.post("", response_model=GuardrailTemplate, status_code=201)
def create_guardrail(
    req: GuardrailTemplateCreate,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Create a new guardrail template and provision it in Bedrock

    `created_by` comes from the VERIFIED token's `email` claim, falling back to the
    `x-user-email` header (which only carries an identity under the dev-auth bypass),
    then `"unknown"` - `require_role` returns only a Role, never a principal.
    """
    # Bedrock requires at least one policy — fail fast with a clear message
    # instead of a 502 from the CreateGuardrail call (and avoid orphan records).
    has_word_filter = bool(
        req.word_filter and (req.word_filter.enable_profanity or req.word_filter.blocked_words)
    )
    has_grounding = bool(req.contextual_grounding and req.contextual_grounding.enabled)
    if not any([
        req.content_filters, req.denied_topics, req.pii_entities,
        req.sensitive_regexes, has_word_filter, has_grounding,
    ]):
        raise HTTPException(
            status_code=400,
            detail="A guardrail must include at least one policy — add a content filter, "
                   "denied topic, PII entity, word filter, or contextual grounding.",
        )

    # Denied topics require a definition (Bedrock rejects otherwise)
    for i, topic in enumerate(req.denied_topics or []):
        if not (topic.definition and topic.definition.strip()):
            raise HTTPException(
                status_code=400,
                detail=f"Denied topic '{topic.name or f'#{i+1}'}' needs a definition "
                       f"(a short description of what to block).",
            )

    svc = get_service()
    # Not the literal "user": created_by="user" reads like a real principal, so a
    # guardrail template with no captured author looked fully attributed.
    template = svc.create_template(req, created_by=audit_actor(request, x_user_email))
    if template.status == GuardrailStatus.FAILED:
        raise HTTPException(
            status_code=502,
            detail=f"Guardrail creation failed: {template.status_history[-1].message if template.status_history else 'Unknown error'}"
        )
    return _mask_egress(template)


def _mask_egress(template: GuardrailTemplate) -> GuardrailTemplate:
    """Mask the account id out of `guardrail_arn` on the way OUT.

    Masking belongs here and NOT at the two assignment sites in
    services/guardrail_service.py (`:292` on create, `:761` on AWS discovery): that ARN
    is persisted and handed to Bedrock, so masking it at rest would break every call
    that uses it. Store real, mask on egress.

    Measured 2026-10-22: GET /api/v1/guardrails returned the account id in the clear in
    11 places via `guardrail_arn`, while the sibling service
    (govern_guardrails_service.py:438) already masked the same field - so this was a
    consistency gap between two readers of one table, not an oversight about whether
    masking was wanted.

    model_copy, so the cached/stored object keeps the usable ARN.
    """
    if not template.guardrail_arn:
        return template
    return template.model_copy(update={
        "guardrail_arn": mask_account_id(mask_arn_in_text(template.guardrail_arn)),
    })


def _store_unreadable_detail(svc: GuardrailService) -> Optional[str]:
    """The reason the LAST store call failed, or None if the store answered.

    Call immediately after the store call it describes - `GuardrailService.store_failure`
    carries the outcome of the most recent one.

    Exists because `get_template()` returns `None` for BOTH "no such row" and "no such
    table", and the handlers below published the first over both: a 404 reading
    "Guardrail template not found" is a measured claim that the row is absent, and an
    absent TABLE makes every id in the account 404 identically. A failed read and a
    measured absence are different answers, so the unreadable case is a 503 naming the
    table and region instead.
    """
    return svc.store_failure()


@router.get("", response_model=List[GuardrailTemplate])
def list_guardrails(status: Optional[str] = Query(default=None), _=Depends(require_role(Role.VIEWER))):
    """List all guardrail templates, optionally filtered by status"""
    svc = get_service()
    status_filter = GuardrailStatus(status) if status else None
    return [_mask_egress(t) for t in svc.list_templates(status=status_filter)]


@router.get("/{template_id}", response_model=GuardrailTemplate)
def get_guardrail(template_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get a single guardrail template by ID.

    503, not 404, when the template store itself could not be read - see
    `_store_unreadable_detail`.
    """
    svc = get_service()
    template = svc.get_template(template_id)
    if not template:
        unreadable = _store_unreadable_detail(svc)
        if unreadable:
            raise HTTPException(status_code=503, detail=unreadable)
        raise HTTPException(status_code=404, detail="Guardrail template not found")
    return _mask_egress(template)


@router.put("/{template_id}", response_model=GuardrailTemplate)
def update_guardrail(template_id: str, req: GuardrailTemplateUpdate, _=Depends(require_role(Role.OPERATOR))):
    """Update a guardrail template configuration.

    A FAILED Bedrock update is a 502, matching `create_guardrail`. It used to be a 200
    carrying `status: "failed"` in the body, which mattered more than it sounds: until
    `_update_bedrock_guardrail` was fixed, EVERY call down this path raised
    ParamValidationError, and this route reported each one as success. A caller had to
    read `status_history[-1].message` to discover the update had not happened.
    """
    svc = get_service()
    template = svc.update_template(template_id, req)
    if not template:
        raise HTTPException(status_code=404, detail="Guardrail template not found")
    if template.status == GuardrailStatus.FAILED:
        raise HTTPException(
            status_code=502,
            detail=(
                "Guardrail update failed: "
                f"{template.status_history[-1].message if template.status_history else 'Unknown error'}"
            ),
        )
    return _mask_egress(template)


@router.delete("/{template_id}", response_model=GuardrailTemplate)
def delete_guardrail(template_id: str, _=Depends(require_role(Role.OPERATOR))):
    """Delete a guardrail template and its Bedrock resource.

    Deliberately NOT given the FAILED -> 502 treatment that create and update have: a
    failed Bedrock delete still closes the control-plane row, so the response is the
    operator's only record of the orphan that is now in AWS. Turning it into a 502 would
    discard the body that names it. Recorded as a known asymmetry; `publish_guardrail`
    below has the same shape.
    """
    svc = get_service()
    template = svc.delete_template(template_id)
    if not template:
        raise HTTPException(status_code=404, detail="Guardrail template not found")
    return _mask_egress(template)


@router.post("/{template_id}/publish", response_model=GuardrailTemplate)
def publish_guardrail(template_id: str, _=Depends(require_role(Role.OPERATOR))):
    """Publish a new version of the guardrail in Bedrock"""
    svc = get_service()
    template = svc.publish_version(template_id)
    if not template:
        raise HTTPException(status_code=404, detail="Guardrail template not found or has no Bedrock resource")
    return _mask_egress(template)


# --- Observability ---

@router.get("/{template_id}/metrics", response_model=GuardrailMetrics)
def get_guardrail_metrics(template_id: str, hours: int = Query(default=24, ge=1, le=168), _=Depends(require_role(Role.VIEWER))):
    """Get observability metrics for a guardrail.

    503, not 404, when the template store itself could not be read - see
    `_store_unreadable_detail`.
    """
    svc = get_service()
    template = svc.get_template(template_id)
    if not template:
        unreadable = _store_unreadable_detail(svc)
        if unreadable:
            raise HTTPException(status_code=503, detail=unreadable)
        raise HTTPException(status_code=404, detail="Guardrail template not found")
    if not template.guardrail_id:
        raise HTTPException(status_code=400, detail="Guardrail has no Bedrock resource (still in draft)")

    return svc.get_metrics(template.guardrail_id, hours=hours)

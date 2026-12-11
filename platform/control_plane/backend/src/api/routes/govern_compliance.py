"""API routes for Compliance Attestation management."""

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request

from core import aws_clients, compliance_catalog
from core import region_scope
from core import region_config
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from core.security_utils import mask_account_id, mask_arn_in_text
from models.govern_audit import AuditCategory, AuditEventCreate, AuditSeverity
from models.govern_compliance import (
    CompliancePosture,
    ControlAttestation,
    ControlAttestationUpdate,
    Evidence,
    EvidenceCreate,
    FrameworkSummary,
    AutoDetectionResult,
)
from services.govern_audit_service import GovernAuditService
from services.govern_compliance_service import GovernComplianceService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/govern/compliance", tags=["govern-compliance"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_compliance", region_scope.SINGLE_REGION, prefix="/govern/compliance")

# Lazy singleton


def _get_service() -> GovernComplianceService:
    def _build() -> GovernComplianceService:
        # Both of these used to be hardcoded here ("ava-govern-compliance" / "us-east-1"),
        # bypassing settings entirely. That table exists in neither region, so _check_table()
        # failed once, cached False on the CLASS, and every attestation went to a class-level
        # dict instead - writes returned 200 and were lost on the next restart. The name is
        # now a setting and the region resolves through the same table_region() convention as
        # every other control-plane table, so relocating it needs no code change.
        # Two regions, deliberately: the attestation table is control-plane infrastructure in
        # AWS_REGION, while auto-detect probes the GOVERNED fleet (Bedrock guardrails,
        # AgentCore agents, CloudWatch alarms) which lives in GOVERN_AWS_REGION.
        return GovernComplianceService(
            table_name=settings.GOVERN_COMPLIANCE_TABLE_NAME,
            region=region_config.table_region("GOVERN_COMPLIANCE"),
            govern_region=settings.GOVERN_AWS_REGION,
        )

    return aws_clients.process_cached("govern_compliance:get_service", _build)


# ─────────────────── Audit trail for attestation writes ───────────────────
#
# An attestation is the compliance record of record - the row a regulator asks for - and
# until this block existed, changing one left NO trace anywhere. The PUT below did a
# DynamoDB put_item (with an in-memory fallback on ClientError) and returned 200; the
# evidence POST did the same; /bulk-update rewrote any number of rows the same way. The
# only attribution that survived was the row's own `updated_by`, which the row overwrites
# on the next edit - so the previous value, the previous status and who changed it were
# all unrecoverable.
#
# WHY HERE AND NOT INSIDE GovernComplianceService: the evidence POST calls
# upsert_attestation() itself when no attestation exists yet, so emitting from the service
# would write two events for one request. One request, one event. The route is also the
# only layer holding the `Request`, which is where the only non-spoofable identity lives
# (core.rbac.audit_actor reads the verified bearer token's `email` claim first).

# AuditEventBase caps `summary` at 500 and `action`/`control_id`/`framework_id` at the
# lengths below. control_id and framework_id arrive as path parameters, so they are
# caller-controlled and unbounded; an over-long one would raise ValidationError inside the
# audit call and - without clipping - turn a successful attestation into a 500.
_SUMMARY_MAX = 500
_SUBJECT_MAX = 240


def _get_audit() -> GovernAuditService:
    def _build() -> GovernAuditService:
        # Control-plane table in its own home region, same tier-1 resolution as
        # api/routes/govern_audit.py. NOT GOVERN_AWS_REGION: the audit log is AVA's own
        # record, not a read of the governed fleet.
        return GovernAuditService(
            table_name=settings.GOVERN_AUDIT_TABLE_NAME,
            region=region_config.table_region("GOVERN_AUDIT"),
        )

    return aws_clients.process_cached("govern_compliance:get_audit", _build)


def _clean(text: Optional[str], limit: int) -> Optional[str]:
    """Mask account ids / ARNs, collapse newlines, and clip to the model's bound.

    Everything passed through here is caller-supplied: control ids and framework ids are
    path parameters, evidence names and URLs are request bodies. An evidence URL is the
    realistic leak - `s3://my-logs-123456789012/...` or a full ARN - and this string is
    about to be written to a durable store and a log line. mask_s3_bucket is deliberately
    NOT used: it rewrites only `s3://` URIs and would leave an account id embedded in a
    bare bucket name untouched, so mask_account_id runs over the whole string instead.
    """
    if text is None:
        return None
    flat = " ".join(str(text).split())
    masked = mask_account_id(mask_arn_in_text(flat)) or ""
    return masked[:limit]


def _emit_compliance_audit(
    *,
    actor: str,
    summary: str,
    action: str,
    framework_id: Optional[str],
    control_id: Optional[str],
    severity: AuditSeverity,
    decision_context: Optional[str] = None,
    evidence: Optional[str] = None,
) -> None:
    """Append exactly one audit event for a compliance write. Never raises.

    HONEST-DEGRADE, AND WHAT IT DELIBERATELY DOES NOT DO. The caller has already written
    the attestation by the time this runs, so raising here would report a failure for a
    change that did happen - the worst of the three outcomes. Instead the event is
    best-effort and a failure is logged at WARNING, matching how
    GovernAuditService.append() already describes a buffered event: the write succeeded,
    the record of who made it may not have.

    That is not silent. `append()` itself logs a WARNING and buffers in memory when the
    DynamoDB put fails, so the only paths that reach this handler are service construction
    (an unusable region) and model validation. Both are logged with the subject, so the
    gap is bounded and attributable rather than invisible.

    The actor is never invented. `audit_actor` resolves verified token claim -> header ->
    "unknown", and "unknown" is stored as-is: a falsifiable blank is worth more on an
    examiner-facing record than a plausible name nobody can check.
    """
    try:
        _get_audit().append(
            AuditEventCreate(
                category=AuditCategory.CONFIG,
                severity=severity,
                actor=_clean(actor, _SUBJECT_MAX) or "unknown",
                summary=_clean(summary, _SUMMARY_MAX) or action,
                action=action,
                framework_id=_clean(framework_id, _SUBJECT_MAX),
                control_id=_clean(control_id, _SUBJECT_MAX),
                evidence=_clean(evidence, _SUMMARY_MAX),
                decision_context=_clean(decision_context, 4000),
            ),
            created_by=_clean(actor, _SUBJECT_MAX) or "unknown",
        )
    except Exception as e:  # noqa: BLE001 - the write already landed; see docstring
        # %r on the caller-supplied ids: a raw value could forge extra log lines.
        logger.warning(
            "Compliance write %s has NO audit entry (framework=%r control=%r): %s: %s",
            action, framework_id, control_id, type(e).__name__, e,
        )


# Framework registry: the framework ids this API accepts, plus the control count per
# framework.
#
# DERIVED, NOT AUTHORED - and that is the whole point of this block.
#
# Until this change these were integer literals, and they were a SECOND hand-maintained
# control catalog that disagreed with the first one. Measured 2026-10-22: 301 controls here
# against the 826 in COMPLIANCE_CENTER_FRAMEWORKS
# (frontend/src/components/govern/mockData.ts), with nist-ai-rmf declared as 15 against 62
# and cri-fs-ai-rmf as 45 against 274. The disagreement was not a scale factor that could be
# reconciled arithmetically, because the two sides also disagreed on the control IDS: an
# attestation written against a checklist control id was absent from the denominator here,
# and a control counted here could resolve to no row on screen.
#
# `total_controls` is the denominator of coverage_pct / assessed_pct, so the Govern module
# reported two different estate sizes for one estate and the number a given card showed
# moved with PROVENANCE rather than with the estate - /posture's 301 when posture was live,
# a rollup of the 826-row checklist when it was not.
#
# The frontend catalog is now the single SOURCE OF TRUTH and this side derives from it
# through a generated artifact. core/compliance_catalog.py holds the full rationale, the
# path of the generator, what the artifact deliberately omits (every seeded status), and the
# two drift tests - one per side - that stop the catalogs separating again. Editing these
# integers to make the denominators agree was explicitly the wrong fix and is now also
# impossible: there are no integers here to edit.
#
# WHAT MOVED IN THE NUMBERS, because a dashboard reader should not have to discover it:
# every total_controls is now the checklist's own count. That is LARGER for 10 frameworks
# (sr26-2 16->36, nist-ai-rmf 15->62, eu-ai-act 19->65, cri-fs-ai-rmf 45->274, osfi-e23
# 15->26, iso-42001 16->61, mitre-atlas 14->74, naic-ai 16->74, finos-air 34->46) and
# SMALLER for two, where the old literals over-counted (data-sensitivity 14->13,
# owasp-llm-top10 24->22). Three are unchanged. Nothing about the attestation store changed,
# so assessed_pct FALLS wherever the denominator grew: nist-ai-rmf's 3 stored attestations
# are 3 of 62, not 3 of 15. The lower number is the honest one and it is the one the
# checklist a user reads always implied.
#
# `name` is the catalog's SHORT name ('OSFI E-23', 'HKMA ART'), because framework_name is
# rendered as a label - GovernanceCommandCenter's compliance bars, the Reports rollup - so
# the API now agrees with the tab the UI already shows instead of diverging from it. The
# unambiguous instrument name ('Colorado AI Act (SB 26-189)', 'NAIC AI Systems Evaluation
# Tool' - both fact-checked against leg.colorado.gov and content.naic.org, and both carried
# verbatim in the catalog) is served as `full_name` by GET /catalog below, so the citation
# is still reachable over the API rather than forced into a chart axis.
FRAMEWORK_META = {
    fw_id: {"name": meta["name"], "total_controls": meta["total_controls"]}
    for fw_id, meta in compliance_catalog.CATALOG_FRAMEWORK_META.items()
}

# Three frameworks are additionally registered under a SECOND spelling of their id. These
# are the spellings the frontend never calls; its authoritative list uses the canonical side
# ('osfi-e23', 'naic-ai', 'colorado-ai-act').
#
# They stay in FRAMEWORK_META because /summary, /attestations and the attestation PUT all
# gate on membership here, so removing them would 404 those ids again. They are excluded
# from AGGREGATION only, so /posture reports the distinct estate (15 frameworks /
# 826 controls) instead of double-counting.
#
# The excluded side is deliberately the one the UI does not use: attestations are
# partitioned per framework id (pk = COMPLIANCE#{framework_id}), so aggregating the
# unused spelling would read an empty partition and report a real framework as
# entirely unassessed. Verified against the live endpoint before landing this: all six
# partitions held 0 attestations, so no stored row changes bucket either way.
#
# Both spellings of a pair MUST keep the SAME `name`: useReportsLiveData.ts dedupes posture
# rows by lowercased framework_name precisely because the ids are what diverge, so renaming
# one side and not the other would resurrect the double-count this exclusion list prevents,
# should an alias ever re-enter /posture. That used to be an instruction in a comment that a
# future edit could ignore. It is now structural - each alias copies its canonical entry, so
# the two cannot be given different names.
FRAMEWORK_ALIAS_TO_CANONICAL = {
    "osfi-e-23": "osfi-e23",
    "naic-model-bulletin": "naic-ai",
    "colorado-sb-205": "colorado-ai-act",
}
FRAMEWORK_ALIAS_IDS = frozenset(FRAMEWORK_ALIAS_TO_CANONICAL)

for _alias_id, _canonical_id in FRAMEWORK_ALIAS_TO_CANONICAL.items():
    # KeyError here is the correct outcome, not a crash to guard: an alias pointing at a
    # framework the catalog no longer contains is a broken registry, and failing at import
    # is how it gets noticed instead of 404ing one id at a time in production.
    FRAMEWORK_META[_alias_id] = dict(FRAMEWORK_META[_canonical_id])
del _alias_id, _canonical_id


# ───────────────── Honesty envelopes for the two counting routes ─────────────────
#
# WHY THESE EXIST, AND WHY THEY ARE DEFINED HERE RATHER THAN ON THE MODELS.
#
# `CompliancePosture` and `FrameworkSummary` had NO live/source/note triple, and both
# routes FAIL OPEN into a shape indistinguishable from a healthy measurement: when
# `_check_table()` is false, `list_attestations` falls back to a CLASS-LEVEL in-memory
# dict, which on a fresh process is empty. Every count then computes to 0 and the
# executive dashboard renders "0 of 826 controls assessed, 0%" under a "Compliance
# posture" Live badge. That is a MEASURED CLAIM THAT NOTHING IS ASSESSED made when
# nothing was read — the exact inversion the house rule forbids: a failed read returns
# live=false and says NOT ASSESSED, never a zero.
#
# The fact needed to tell the two apart already existed and was already public:
# `attestation_store_is_persistent()`. It was wired to exactly one route
# (`/catalog/reconciliation`) that no frontend calls.
#
# Subclassed in the ROUTE module on purpose. `models/govern_compliance.py` is shared with
# the service layer, whose methods return the bare model and must stay free of transport
# concerns; the triple is a statement about THIS READ, which is the route's to make. The
# response_model is the subclass, so the field appears in the OpenAPI schema and the
# additive change breaks no existing client.
class CompliancePostureResponse(CompliancePosture):
    """`CompliancePosture` plus the honesty triple for the attestation read behind it."""

    live: bool
    source: str
    note: Optional[str] = None


class FrameworkSummaryResponse(FrameworkSummary):
    """`FrameworkSummary` plus the honesty triple for the attestation read behind it."""

    live: bool
    source: str
    note: Optional[str] = None


#: Said in ONE place so the two routes cannot drift into describing the same outage
#: differently, and so a test can assert the exact words reach the wire.
_STORE_UNREACHABLE_NOTE = (
    "The attestation table is unreachable; these counts are NOT ASSESSED, not zero. "
    "They come from this process's in-memory fallback, which is empty on a fresh "
    "process, so a 0 here is the absence of a read and not the absence of an "
    "attestation. Do not render any percentage derived from these counts."
)
_STORE_PERSISTENT_NOTE = "Stored attestations joined against the generated control catalog."


def _attestation_read_triple(service: GovernComplianceService) -> dict:
    """live/source/note for a read served out of the attestation store."""
    persistent = service.attestation_store_is_persistent()
    return {
        "live": persistent,
        "source": "dynamodb" if persistent else "in-memory-fallback",
        "note": _STORE_PERSISTENT_NOTE if persistent else _STORE_UNREACHABLE_NOTE,
    }


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/posture", response_model=CompliancePostureResponse)
def get_compliance_posture(_=Depends(require_role(Role.VIEWER))):
    """Get overall compliance posture across all distinct frameworks.

    Carries live/source/note: `live=False` means the attestation store could not be read,
    so every count below is NOT ASSESSED rather than a measured zero. See
    `CompliancePostureResponse`.
    """
    service = _get_service()
    frameworks = [
        {"id": k, "name": v["name"], "total_controls": v["total_controls"]}
        for k, v in FRAMEWORK_META.items()
        if k not in FRAMEWORK_ALIAS_IDS
    ]
    posture = service.get_compliance_posture(frameworks)
    # The triple is read AFTER the counts, so it reflects the state of the store that
    # actually served them rather than a probe taken before the work.
    return CompliancePostureResponse(
        **posture.model_dump(), **_attestation_read_triple(service)
    )


@router.get("/catalog")
def get_control_catalog(
    include_controls: bool = Query(
        default=True,
        description="Set false for framework headers only (ids, names, totals, category names)",
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """The authoritative compliance control catalog this API gates and counts against.

    This endpoint exists so there is ONE place to ask "which controls does AVA track?".
    Before it, the only complete answer lived in a TypeScript literal inside the frontend
    bundle, and the API's own answer was a different, smaller, hand-written one - so an
    API-only caller (a report generator, an examiner's script) could not see the list its
    coverage percentages were computed against.

    The payload is the generated artifact described in core/compliance_catalog.py, served
    verbatim. It carries ids, labels and section citations.

    IT CARRIES NO STATUSES, deliberately. Every control status in the source catalog is a
    seeded literal authored to show the shape of an obligation; returning them from a server
    would dress reference data as an assessment. Assessed status comes only from
    /frameworks/{id}/attestations, which reads the attestation store.

    `provenance` is returned rather than a live/source/note triple because nothing here was
    measured: this is configuration, not a read of the estate, and marking it `live` would
    be the same category error the basis work exists to prevent.
    """
    frameworks = [
        compliance_catalog.framework_payload(fw["id"], include_controls=include_controls)
        for fw in compliance_catalog.FRAMEWORKS
    ]
    return {
        "provenance": {
            "kind": "generated-catalog",
            "schema_version": compliance_catalog.SCHEMA_VERSION,
            "generated_from": compliance_catalog.GENERATED_FROM,
            "regenerate_with": compliance_catalog.REGEN_COMMAND,
            "note": (
                "Structural facts only - ids, labels and section citations. No control "
                "statuses: the source catalog's statuses are seeded literals and are not "
                "served from here. Assessed status comes from the attestations endpoints."
            ),
        },
        "framework_count": compliance_catalog.FRAMEWORK_COUNT,
        "control_count": compliance_catalog.CONTROL_COUNT,
        "alias_framework_ids": sorted(FRAMEWORK_ALIAS_IDS),
        "frameworks": frameworks,
    }


@router.get("/catalog/reconciliation")
def get_catalog_reconciliation(_=Depends(require_role(Role.VIEWER))):
    """Join every STORED attestation against the catalog and name the ones that miss.

    WHY THIS IS WORTH AN ENDPOINT. An attestation whose `control_id` is not a catalog
    control id is not an error anywhere: the PUT that created it returned 200 (the write
    gate checks `framework_id` only), it is counted by this API's pass_count, and the
    frontend's `attestations.get(...)` simply misses so the control keeps its seeded status.
    A miss is therefore indistinguishable from "not assessed" while the page has already
    flipped to LIVE because the other attestations did arrive - a seeded pass rendering
    under a Live badge, with nothing logged. Measured on the live backend 2026-10-22: 24
    stored, 14 resolved, 10 orphaned.

    This endpoint makes that gap a reported number instead of a comment. It does NOT close
    it by rewriting keys. `matches_section_of` names the control whose `section` citation
    equals the orphan's stored id - three nist-ai-rmf rows hold "GOVERN 1.6" where the id is
    "NIST-GV-1.6" - which is enough for a human or a migration to fix the data. Resolving
    them here instead would move a coverage number without anyone deciding to, and the other
    seven orphans (finos-air AIR-D-### / AIR-P-###) have no correct target at all: those
    prefixes are absent from the FINOS taxonomy, so there is nothing to point them at that
    would not be invented.
    """
    service = _get_service()
    persistent = service.attestation_store_is_persistent()

    per_framework = []
    stored_total = 0
    resolved_total = 0
    for fw in compliance_catalog.FRAMEWORKS:
        fw_id = fw["id"]
        attestations = service.list_attestations(fw_id)
        orphans = []
        resolved = 0
        for att in attestations:
            if compliance_catalog.is_known_control(fw_id, att.control_id):
                resolved += 1
                continue
            orphans.append(
                {
                    "control_id": att.control_id,
                    "status": att.status.value,
                    "auto_detection_source": att.auto_detection_source,
                    "matches_section_of": list(
                        compliance_catalog.controls_matching_section(fw_id, att.control_id)
                    ),
                }
            )
        stored_total += len(attestations)
        resolved_total += resolved
        per_framework.append(
            {
                "framework_id": fw_id,
                "framework_name": FRAMEWORK_META[fw_id]["name"],
                "total_controls": FRAMEWORK_META[fw_id]["total_controls"],
                "stored_attestations": len(attestations),
                "resolved": resolved,
                "orphaned": len(orphans),
                "orphans": orphans,
            }
        )

    return {
        # The attestation COUNTS are a real read of a real store, so they carry the
        # honest-degrade triple. `live` is False on the in-memory fallback because those
        # rows are this process's own scratch space, not the record of record.
        "live": persistent,
        "source": "dynamodb" if persistent else "in-memory-fallback",
        "note": (
            "Stored attestations joined against the generated control catalog."
            if persistent
            else (
                "The attestation table is unreachable; these counts come from this "
                "process's in-memory fallback and will be lost on restart."
            )
        ),
        "catalog_control_count": compliance_catalog.CONTROL_COUNT,
        "stored_attestations": stored_total,
        "resolved": resolved_total,
        "orphaned": stored_total - resolved_total,
        "frameworks": per_framework,
    }


@router.get("/frameworks/{framework_id}/summary", response_model=FrameworkSummaryResponse)
def get_framework_summary(framework_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get summary stats for a specific framework.

    Carries live/source/note for the same reason `/posture` does: an unreachable
    attestation store produced `pass_count: 0, assessed_count: 0, assessed_pct: 0.0` with
    nothing on the payload to distinguish that from a framework nobody has attested.
    """
    if framework_id not in FRAMEWORK_META:
        raise HTTPException(status_code=404, detail=f"Framework {framework_id} not found")

    service = _get_service()
    meta = FRAMEWORK_META[framework_id]
    summary = service.get_framework_summary(
        framework_id=framework_id,
        framework_name=meta["name"],
        total_controls=meta["total_controls"],
    )
    return FrameworkSummaryResponse(
        **summary.model_dump(), **_attestation_read_triple(service)
    )


@router.get("/frameworks/{framework_id}/attestations", response_model=List[ControlAttestation])
def list_attestations(framework_id: str, _=Depends(require_role(Role.VIEWER))):
    """List all attestations for a framework.

    Logs - at WARNING - any row whose `control_id` is not in the catalog. "Nothing logs a
    miss" is how the id divergence survived for so long: the write gate checks framework_id
    only, so an attestation under an unknown control id is stored, returned here, and
    counted into pass_count, while the UI's merge silently finds no row for it. The response
    body is unchanged - this is a diagnostic, not a filter. Dropping an orphan from the
    response would lose a real measurement, and silently re-pointing it would move a
    coverage number nobody asked to move. GET /catalog/reconciliation reports the same
    thing as data.
    """
    if framework_id not in FRAMEWORK_META:
        raise HTTPException(status_code=404, detail=f"Framework {framework_id} not found")

    service = _get_service()
    attestations = service.list_attestations(framework_id)

    # Alias ids address the same DynamoDB partition key as their canonical spelling only
    # by coincidence of never being written to; they have no catalog entry of their own, so
    # every row would look orphaned. Resolve to the canonical id before judging.
    catalog_id = FRAMEWORK_ALIAS_TO_CANONICAL.get(framework_id, framework_id)
    orphans = [
        a.control_id
        for a in attestations
        if not compliance_catalog.is_known_control(catalog_id, a.control_id)
    ]
    if orphans:
        logger.warning(
            "%d of %d stored attestations for framework %r use a control_id absent from the "
            "catalog and will resolve to no control in the UI: %s",
            len(orphans), len(attestations), framework_id, ", ".join(sorted(orphans)),
        )

    return attestations


@router.get("/frameworks/{framework_id}/controls/{control_id}", response_model=ControlAttestation)
def get_attestation(framework_id: str, control_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get a single control attestation."""
    service = _get_service()
    attestation = service.get_attestation(framework_id, control_id)
    if not attestation:
        raise HTTPException(
            status_code=404,
            detail=f"No attestation for control {control_id} in framework {framework_id}",
        )
    return attestation


@router.put("/frameworks/{framework_id}/controls/{control_id}", response_model=ControlAttestation)
def update_attestation(
    framework_id: str,
    control_id: str,
    update: ControlAttestationUpdate,
    request: Request,
    updated_by: Optional[str] = Query(
        default=None, description="Overrides the x-user-email header as the attribution"
    ),
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Create or update a control attestation.

    Attribution resolves verified bearer token `email` claim -> `x-user-email` header ->
    query param -> `"unknown"` (see `core.rbac.audit_actor`). The query
    param used to default to the literal `"user"`, and the frontend never passed it
    (`complianceApi.updateAttestation` takes `updatedBy` but every call site omits it),
    so the default *was* the value: every hand-entered attestation in the compliance
    table was stamped `updated_by="user"`, naming nobody.

    That matters more here than on most writes. This table is the attestation of record -
    the thing a regulator asks for - and an attestation whose attribution is a fabricated
    constant is not signed by anyone, while still looking signed. `"unknown"` is worse
    to read and better to trust: it is falsifiable, so a missing header surfaces as a
    gap instead of as a plausible name.

    The verified token claim wins over both, and the header wins over the query param.
    That ordering is deliberate. The token `email` is the only one of the three the
    caller cannot choose, so it is the only one worth putting on an attestation of
    record. The header was NOT that identity, despite an earlier comment here saying
    it was: `core/rbac.py::_extract_role` honours `x-user-email` only while the dev-auth
    bypass is allowed, and in production the role comes from the verified JWT with the
    header ignored for authorization - so a header-sourced `updated_by` was a signature
    any caller who reached this endpoint could write in any name. The header is still
    read, second, because in dev it IS the identity `_extract_role` acted on. The query
    param stays last, and is kept rather than removed only so a header-less
    server-to-server caller can still attribute its write.

    Emits one audit event (category=config, action=attestation-update). The prior status
    is read BEFORE the write so the event records a real before/after: the row itself only
    ever holds the current value, so without this the previous status and the person who
    changed it are unrecoverable the moment the next edit lands.
    """
    if framework_id not in FRAMEWORK_META:
        raise HTTPException(status_code=404, detail=f"Framework {framework_id} not found")

    service = _get_service()
    actor = audit_actor(request, x_user_email or updated_by)

    existing = service.get_attestation(framework_id, control_id)
    previous_status = existing.status.value if existing else None

    attestation = service.upsert_attestation(
        framework_id=framework_id,
        control_id=control_id,
        update=update,
        updated_by=actor,
    )

    new_status = attestation.status.value
    status_changed = previous_status != new_status
    transition = f"{previous_status or 'none'} -> {new_status}"
    _emit_compliance_audit(
        actor=actor,
        action="attestation-update",
        framework_id=framework_id,
        control_id=control_id,
        # MEDIUM only when the assessed status actually moved. An owner or notes edit is a
        # real change worth logging and is not the same event as flipping a control to
        # `pass`, and a severity that does not distinguish them makes the filter useless.
        severity=AuditSeverity.MEDIUM if status_changed else AuditSeverity.LOW,
        summary=(
            f"Attestation {'created' if existing is None else 'updated'} for control "
            f"{control_id} in {FRAMEWORK_META[framework_id]['name']}: status {transition}"
        ),
        evidence=f"attestation:{framework_id}#{control_id}",
        decision_context=(
            f"Status {transition}. "
            f"owner={attestation.owner or 'unset'}, reviewed_by={attestation.reviewed_by or 'unset'}, "
            f"auto_detected={attestation.auto_detected}, "
            f"source={attestation.auto_detection_source or 'manual'}. "
            f"Notes: {attestation.notes or '(none)'}"
        ),
    )
    return attestation


@router.post("/frameworks/{framework_id}/controls/{control_id}/evidence", response_model=Evidence)
def add_evidence(
    framework_id: str,
    control_id: str,
    evidence: EvidenceCreate,
    request: Request,
    uploaded_by: Optional[str] = Query(
        default=None, description="Overrides the x-user-email header as the attribution"
    ),
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Add evidence to a control attestation.

    Attribution resolves verified bearer token `email` claim -> `x-user-email` header ->
    query param -> `"unknown"`, as in `update_attestation` above. Uploader identity is
    the point of an evidence record: the file itself proves nothing about who vouched
    for it, so a fabricated OR caller-chosen `uploaded_by` hollows out the only part of
    the row that carries accountability.

    Emits ONE audit event (action=evidence-add), even when this request also had to create
    the attestation it attaches to - that implicit creation is recorded in the same event's
    decision_context rather than as a second event, because it is not a separate decision
    anyone made.
    """
    service = _get_service()
    actor = audit_actor(request, x_user_email or uploaded_by)

    # Ensure attestation exists
    att = service.get_attestation(framework_id, control_id)
    if not att:
        # Create a new attestation in not-started state
        service.upsert_attestation(
            framework_id=framework_id,
            control_id=control_id,
            update=ControlAttestationUpdate(),
            updated_by=actor,
        )

    ev = service.add_evidence(
        framework_id=framework_id,
        control_id=control_id,
        evidence=evidence,
        uploaded_by=actor,
    )

    _emit_compliance_audit(
        actor=actor,
        action="evidence-add",
        framework_id=framework_id,
        control_id=control_id,
        # Attaching evidence is additive and changes no assessed status, so LOW. The
        # status change it may later justify is audited by update_attestation.
        severity=AuditSeverity.LOW,
        summary=(
            f"Evidence '{ev.name}' ({ev.type.value}) attached to control {control_id} "
            f"in {FRAMEWORK_META.get(framework_id, {}).get('name', framework_id)}"
        ),
        # The evidence id, not its URL: the id is what locates the row, and the URL is
        # caller-supplied and reproduced in decision_context where it is masked.
        evidence=f"evidence:{framework_id}#{control_id}#{ev.id}",
        decision_context=(
            f"Evidence id {ev.id}, type {ev.type.value}, url {ev.url or '(none)'}. "
            f"Description: {ev.description or '(none)'}. "
            + (
                "The attestation did not exist and was created in not-started state by "
                "this same request."
                if att is None
                else f"Attached to an existing attestation in status {att.status.value}."
            )
        ),
    )
    return ev


@router.get("/frameworks/{framework_id}/controls/{control_id}/evidence", response_model=List[Evidence])
def list_evidence(framework_id: str, control_id: str, _=Depends(require_role(Role.VIEWER))):
    """List all evidence for a control."""
    service = _get_service()
    return service.list_evidence(framework_id, control_id)


@router.post("/auto-detect", response_model=List[AutoDetectionResult])
async def run_auto_detection(_=Depends(require_role(Role.OPERATOR))):
    """Run auto-detection to update attestations from AWS services."""
    service = _get_service()
    return await service.run_auto_detection()


@router.post("/bulk-update")
def bulk_update_attestations(
    attestations: List[dict],
    request: Request,
    updated_by: str = Query(default="bulk-import", description="Source of bulk update"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Bulk update attestations (for imports or migrations).

    Emits ONE audit event for the call (action=attestation-bulk-update), not one per row.
    A 281-row import writing 281 near-identical events would bury the feed an examiner
    reads without adding a decision to it - the decision was "run this import". The
    event names the row count and the frameworks touched; `control_id` stays None because
    the event has many subjects, and `framework_id` is set only when every row named the
    same framework, so a populated value always means exactly one framework was affected.

    The stored `updated_by` on each row is deliberately left as the caller passes it
    (default "bulk-import", which describes a source rather than naming a person). The
    AUDIT actor resolves through `audit_actor`, so the verified bearer token's identity is
    recorded when there is one and falls back to the same source string otherwise.
    """
    service = _get_service()
    actor = audit_actor(request, updated_by)
    count = service.bulk_upsert(attestations, updated_by=updated_by)

    frameworks = sorted({
        str(a.get("framework_id")) for a in attestations if a.get("framework_id")
    })
    _emit_compliance_audit(
        actor=actor,
        action="attestation-bulk-update",
        framework_id=frameworks[0] if len(frameworks) == 1 else None,
        control_id=None,
        severity=AuditSeverity.MEDIUM,
        summary=(
            f"Bulk attestation update: {count} of {len(attestations)} rows written "
            f"across {len(frameworks)} framework(s)"
        ),
        evidence=f"bulk-update:{count}-rows",
        decision_context=(
            f"Requested {len(attestations)} rows, wrote {count}. "
            f"Frameworks: {', '.join(frameworks) if frameworks else '(none named)'}. "
            f"Row attribution stored as updated_by={updated_by!r}."
        ),
    )
    return {"updated": count}

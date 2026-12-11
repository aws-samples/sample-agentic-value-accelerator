"""API routes for Compliance Evidence Chain — mapping AVA controls to compliance frameworks.

Provides endpoints to:
- List supported compliance frameworks
- Get coverage metrics for each framework
- View control mappings and evidence requirements
- Collect and view evidence for specific controls
- Generate compliance reports
- Export auditor-ready evidence packages

NOTHING ON THESE ROUTES IS PERSISTED, AND NOTHING HERE IS CHAINED. Every endpoint in this
file is ACCOUNT-SCOPED, and every account-scoped evidence payload is served from a
process-memory dict that is re-collected on demand and differs per worker, with no hash
chain behind the "Chain" in the name. Each coverage, evidence, report and export response
carries `persisted: false` plus
`models.govern_compliance_evidence.STORAGE_NOT_PERSISTED_NOTE` saying exactly that. See
the class docstring of GovernComplianceEvidenceService before building on these.

THE QUALIFIER "ON THESE ROUTES" IS NEW AND IS LOAD-BEARING. Since 2026-11-30 the service
ALSO holds a durable per-use-case partition (`PK_USE_CASE_EVIDENCE` on the compliance
table), read by `use_case_evidence()`. NO ROUTE IN THIS FILE EXPOSES IT - it is a
service-level accessor for the approval-gate engine - so every statement above remains
exactly true of every endpoint here. Do not relax the disclosures on these responses on
the strength of the durable partition: it is a different store with a different scope, and
the dict behind these seven endpoints is unchanged.

Coverage is 0.0% on every framework today, and that is the HONEST number: coverage counts
only `provenance="measured"` evidence and 11 of the 12 collectors return worked examples.
Do not raise it by relabelling a collector.
"""

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from core import aws_clients, region_config, region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_compliance_evidence import (
    ComplianceFramework,
    ComplianceReport,
    ControlMappingsResponse,
    EvidenceExport,
    EvidenceResponse,
    FrameworkCoverageResponse,
    FrameworkListResponse,
)
from services.govern_compliance_evidence_service import (
    UNMAPPED_FRAMEWORKS,
    GovernComplianceEvidenceService,
)

router = APIRouter(
    prefix="/govern/compliance-evidence",
    tags=["govern-compliance-evidence"],
)

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_compliance_evidence", region_scope.SINGLE_REGION, prefix="/govern/compliance-evidence")

# TEST/OVERRIDE SLOT ONLY - no longer the cache. `_get_service` consults this FIRST and
# never writes it; the real memo is `aws_clients.process_cached`, which rebuilds on
# credential rotation. Kept rather than deleted because test fixtures patch this name, and a
# patched name the source has stopped consulting is a no-op that reads as a precaution.
_service: Optional[GovernComplianceEvidenceService] = None


def _get_service() -> GovernComplianceEvidenceService:
    """The service, memoised for the process but REBUILT WHEN CREDENTIALS ROTATE.

    THROUGH `aws_clients.process_cached`, NOT A MODULE GLOBAL, AND THAT CHANGED ON
    2026-11-30 BECAUSE THIS FUNCTION BECAME A LATENT PRODUCTION FAILURE. A plain
    `global _service` memo was correct while the service built no AWS client at all - which
    this module's own comment recorded. Once the per-use-case evidence rows became durable,
    the service retains `self._dynamodb`, and a boto3 resource built from an assumed session
    holds those credentials STATICALLY. A process-lifetime memo therefore keeps presenting
    an expired session and starts raising `ExpiredToken` about 50 minutes into a scoped-role
    deployment that worked perfectly for the first 50.

    IT WOULD HAVE PASSED EVERY TEST AND EVERY DEMO, because the ambient credential path has
    no such boundary. It was caught by
    `tests/test_credential_lifetime_boundaries.py::
    test_no_process_wide_cache_of_a_client_holder_omits_the_credential_epoch`, a static gate
    that follows retention one level down - exactly the indirection a direct "does this
    function build a client" check cannot see. That gate measured 70 such caches on
    2026-10-23 with 0 of them keyed; this was the 71st, introduced an hour after the author
    read the rule.

    `_service` IS KEPT as an override slot rather than deleted, because several test fixtures
    patch it and a name the source no longer consults is a patch that silently does nothing -
    the same no-op-that-reads-as-a-precaution this repo keeps paying for. It is consulted
    FIRST and is never populated by this function.
    """
    if _service is not None:
        return _service

    def _build() -> GovernComplianceEvidenceService:
        # TWO REGIONS, AND THE COMMENT THAT USED TO SIT HERE IS NOW HALF FALSE, so it is
        # corrected rather than left to be read. It said "the value is inert today ...
        # __init__ stores self.region and nothing else ever reads it, the class builds no
        # boto3 client". That was accurate when written and the second half stopped being
        # true on 2026-11-30, when the per-use-case evidence rows became durable: the class
        # now builds a DynamoDB resource. The FIRST half still holds for `region` itself -
        # it remains the GOVERNED fleet's region, waiting on
        # `_collect_cloudtrail_evidence()`, the one AWS-shaped collector, and CloudTrail
        # evidence for AI activity is the customer's estate, which is tier 2 by definition.
        #
        # `table_region` IS NOT `region` AND MUST NOT BE DEFAULTED TO IT. The compliance
        # table is CONTROL-PLANE infrastructure in AWS_REGION; the governed fleet is in
        # GOVERN_AWS_REGION. Local compose sets those to us-east-2 and us-east-1
        # respectively, so passing the governed region would read a different region's table
        # of the same name - and a wrong-region DynamoDB read does not come back empty, it
        # comes back with a plausible wrong answer. This repo has already lost a pass to
        # exactly that on this table family, where two regions held byte-identical item ids.
        # `api/routes/govern_compliance.py` resolves the same table the same way for the
        # attestation partition, and says "Two regions, deliberately" for the same reason.
        return GovernComplianceEvidenceService(
            region=settings.GOVERN_AWS_REGION,
            table_name=settings.GOVERN_COMPLIANCE_TABLE_NAME,
            table_region=region_config.table_region("GOVERN_COMPLIANCE"),
        )

    return aws_clients.process_cached("govern_compliance_evidence:get_service", _build)


# ─────────────────────────────────────────────────────────────────────────────
# Framework Listing
# ─────────────────────────────────────────────────────────────────────────────


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/frameworks", response_model=FrameworkListResponse)
def list_frameworks(_=Depends(require_role(Role.VIEWER))):
    """List all supported compliance frameworks.

    Returns information about each framework including:
    - Framework ID and display name
    - Number of controls defined
    - Framework description
    """
    service = _get_service()
    return service.list_frameworks()


# ─────────────────────────────────────────────────────────────────────────────
# Framework Coverage
# ─────────────────────────────────────────────────────────────────────────────


@router.get("/frameworks/{framework}/coverage", response_model=FrameworkCoverageResponse)
def get_framework_coverage(
    framework: str,
    _=Depends(require_role(Role.VIEWER)),
):
    """Get coverage metrics for a specific framework.

    Returns:
    - Total number of controls
    - Number of controls with collected evidence
    - Number of controls pending evidence
    - Number of gaps (controls without AVA mapping)
    - Coverage percentage
    """
    try:
        fw = ComplianceFramework(framework)
    except ValueError:
        raise HTTPException(
            status_code=404,
            detail=f"Framework '{framework}' not found. Valid frameworks: {[f.value for f in ComplianceFramework]}",
        )

    service = _get_service()
    return service.get_framework_coverage(fw)


# ─────────────────────────────────────────────────────────────────────────────
# Control Mappings
# ─────────────────────────────────────────────────────────────────────────────


@router.get("/frameworks/{framework}/controls", response_model=ControlMappingsResponse)
def get_control_mappings(
    framework: str,
    _=Depends(require_role(Role.VIEWER)),
):
    """Get all control mappings for a framework.

    Returns detailed mapping information:
    - Control ID and name
    - Description of the requirement
    - AVA controls that satisfy the requirement
    - Types of evidence that prove compliance
    - Priority level
    """
    try:
        fw = ComplianceFramework(framework)
    except ValueError:
        raise HTTPException(
            status_code=404,
            detail=f"Framework '{framework}' not found. Valid frameworks: {[f.value for f in ComplianceFramework]}",
        )

    service = _get_service()
    return service.get_control_mappings(fw)


# ─────────────────────────────────────────────────────────────────────────────
# Evidence Collection
# ─────────────────────────────────────────────────────────────────────────────


@router.get(
    "/frameworks/{framework}/evidence/{control_id}",
    response_model=EvidenceResponse,
)
def get_control_evidence(
    framework: str,
    control_id: str,
    _=Depends(require_role(Role.VIEWER)),
):
    """Get or collect evidence for a specific control.

    If evidence has not been collected, this endpoint will trigger
    evidence collection from the relevant AVA controls.

    Returns:
    - List of evidence items
    - Evidence status (collected/pending/gap)
    - Evidence metadata (source, validity, etc.)
    """
    try:
        fw = ComplianceFramework(framework)
    except ValueError:
        raise HTTPException(
            status_code=404,
            detail=f"Framework '{framework}' not found. Valid frameworks: {[f.value for f in ComplianceFramework]}",
        )

    service = _get_service()
    return service.collect_evidence(fw, control_id)


@router.post(
    "/frameworks/{framework}/evidence/{control_id}/refresh",
    response_model=EvidenceResponse,
)
def refresh_control_evidence(
    framework: str,
    control_id: str,
    _=Depends(require_role(Role.OPERATOR)),
):
    """Force refresh evidence collection for a specific control.

    This will re-collect evidence from all mapped AVA controls,
    even if valid evidence already exists.

    Nothing is retained by the discard: the evidence store is process memory, so there is
    no superseded version to keep and no deletion to audit. The response carries
    `persisted: false` and a note saying so.
    """
    try:
        fw = ComplianceFramework(framework)
    except ValueError:
        raise HTTPException(
            status_code=404,
            detail=f"Framework '{framework}' not found. Valid frameworks: {[f.value for f in ComplianceFramework]}",
        )

    service = _get_service()
    # Discard any existing evidence, then re-collect. This used to `del` straight out of
    # the service's private store dict, against a key format rebuilt here by hand - the
    # route owning the storage shape of the service it calls, so the shape had two owners
    # and this line would have broken silently the moment the store moved. The service
    # owns both halves now; see GovernComplianceEvidenceService.discard_collected_evidence.
    service.discard_collected_evidence(fw, control_id)

    return service.collect_evidence(fw, control_id)


# ─────────────────────────────────────────────────────────────────────────────
# Report Generation
# ─────────────────────────────────────────────────────────────────────────────


@router.get("/frameworks/{framework}/report", response_model=ComplianceReport)
def generate_report(
    framework: str,
    _=Depends(require_role(Role.OPERATOR)),
):
    """Generate a full compliance report for a framework.

    This will:
    1. Collect evidence for all controls (if not already collected)
    2. Calculate coverage metrics
    3. Identify gaps
    4. Return a comprehensive report

    Requires OPERATOR role due to evidence collection overhead.
    """
    try:
        fw = ComplianceFramework(framework)
    except ValueError:
        raise HTTPException(
            status_code=404,
            detail=f"Framework '{framework}' not found. Valid frameworks: {[f.value for f in ComplianceFramework]}",
        )

    service = _get_service()
    return service.generate_report(fw)


# ─────────────────────────────────────────────────────────────────────────────
# Export
# ─────────────────────────────────────────────────────────────────────────────


@router.get("/frameworks/{framework}/export", response_model=EvidenceExport)
def export_evidence(
    framework: str,
    format: str = Query(default="json", description="Export format (json/csv)"),
    _=Depends(require_role(Role.OPERATOR)),
):
    """Export an auditor-ready evidence package for a framework.

    Returns a comprehensive package including:
    - Full compliance report
    - All collected evidence items
    - Evidence summary by type
    - Attestation statement
    - Reporting period metadata

    Requires OPERATOR role.
    """
    try:
        fw = ComplianceFramework(framework)
    except ValueError:
        raise HTTPException(
            status_code=404,
            detail=f"Framework '{framework}' not found. Valid frameworks: {[f.value for f in ComplianceFramework]}",
        )

    if format not in ("json", "csv"):
        raise HTTPException(
            status_code=400,
            detail=f"Invalid format '{format}'. Valid formats: json, csv",
        )

    service = _get_service()
    return service.export_evidence(fw, export_format=format)


# ─────────────────────────────────────────────────────────────────────────────
# Bulk Operations
# ─────────────────────────────────────────────────────────────────────────────


@router.post("/frameworks/{framework}/collect-all")
def collect_all_evidence(
    framework: str,
    _=Depends(require_role(Role.OPERATOR)),
):
    """Collect evidence for all controls in a framework.

    This is a bulk operation that triggers evidence collection
    for every control mapping in the specified framework.

    Requires OPERATOR role due to resource intensity.
    """
    try:
        fw = ComplianceFramework(framework)
    except ValueError:
        raise HTTPException(
            status_code=404,
            detail=f"Framework '{framework}' not found. Valid frameworks: {[f.value for f in ComplianceFramework]}",
        )

    service = _get_service()
    mappings = service.get_control_mappings(fw)

    collected = 0
    errors = []

    for mapping in mappings.mappings:
        try:
            service.collect_evidence(fw, mapping.control_id)
            collected += 1
        except Exception as e:
            errors.append({"control_id": mapping.control_id, "error": str(e)})

    # `success: true` on a framework with NO mappings reports a no-op as an accomplished
    # collection - the loop ran zero times, hit zero errors, and the old shape could not
    # tell that apart from a clean sweep of a real control set. `mapped` says which
    # happened, and it is the same flag the coverage endpoint carries so the two agree.
    return {
        "framework": fw.value,
        "controls_processed": collected,
        "errors": errors,
        "success": len(errors) == 0,
        "mapped": bool(mappings.mappings),
        "unmapped_reason": UNMAPPED_FRAMEWORKS.get(fw),
    }

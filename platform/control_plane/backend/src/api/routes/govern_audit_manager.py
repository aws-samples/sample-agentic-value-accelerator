"""Govern Audit Manager — AWS Audit Manager assessments and evidence.

Provides visibility into compliance assessments, control sets, and collected
evidence from AWS Audit Manager. Cached with 15-minute TTL since assessment
data changes infrequently.

API Reference, CORRECTED 2026-11-02 against the boto3 shapes:
  - list_assessments -> assessmentMetadata[]{id, name, status, complianceType, roles,
    delegations, creationTime, lastUpdated}.
    IT CARRIES NO FRAMEWORK FIELD AT ALL. The previous line here advertised
    `frameworkId` / `frameworkName` on this operation, and that fabrication is what the
    code did: `framework_id` was assigned `delegations[0].roleArn`, a DELEGATION ROLE
    ARN, published under `live: true`. There is no correct value for it on this path, so
    the field is gone from `AssessmentSummary` rather than filled with an approximation.
    `roles` comes from the item's own `roles` field; `delegations` is a separate concept
    (who a control set is delegated TO for review) and is reported separately.
  - get_assessment -> assessment{metadata{...}, framework{id, metadata{name}}, controlSets}.
    Framework IS available here, which is why `AssessmentDetail` keeps the two fields.
  - get_assessment_report_url → presignedUrl{link, expiration}
  - list_control_domain_insights_by_assessment → controlDomainInsights[]
  - get_evidence_folders_by_assessment → evidenceFolders[]
"""

import logging
from typing import List, Optional

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from core import aws_clients
from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from core.region_config import get_governed_regions
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/audit-manager", tags=["govern-audit-manager"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_audit_manager", region_scope.SINGLE_REGION, prefix="/govern/audit-manager")

_TTL = 900  # 15 min


# ─── Response Models ───


class AssessmentSummary(BaseModel):
    """One row of `list_assessments`.

    NO `framework_id` / `framework_name`. `list_assessments` carries no framework field
    (see the corrected API Reference at the top of this module), and `framework_id` was
    being assigned `delegations[0].roleArn` — a delegation role ARN rendered as a
    framework identifier, under `live: true`. There is no correct value available on this
    path, and an approximate one is worse than its absence: a caller that sees the field
    will join on it. Fetch `/assessments/{id}` for the framework; that path reads it
    correctly from `assessment.framework`.
    """

    id: str
    name: str
    status: str = ""
    compliance_type: Optional[str] = None
    created_at: Optional[str] = None
    last_updated: Optional[str] = None
    roles: List[str] = Field(
        default_factory=list,
        description=(
            "The assessment's OWN `roles` — who owns/audits it. Previously sourced from "
            "`delegations`, which is a different fact (who a control set is delegated to "
            "for review) and is reported in `delegated_roles`."
        ),
    )
    delegated_roles: List[str] = Field(
        default_factory=list,
        description="Role ARNs from `delegations`. Empty when nothing is delegated.",
    )


class AssessmentDetail(BaseModel):
    """One assessment, from `get_assessment`.

    CARRIES THE HONESTY TRIPLE, because the route used to collapse no-credentials, a
    network failure and an unparseable response into `404 Assessment not found` — a
    POSITIVE CLAIM ABOUT THE ESTATE ("this assessment does not exist") made from a failed
    read, while `ResourceNotFoundException`, the one error that DOES justify a 404, was
    already distinguished three lines above and handled identically. `live: False` plus a
    note is what a failed read looks like; the 404 is now reserved for the one case that
    earns it.
    """

    id: str
    name: str
    description: Optional[str] = None
    status: str = ""
    framework_id: Optional[str] = None
    framework_name: Optional[str] = None
    compliance_type: Optional[str] = None
    scope: Optional[dict] = None
    roles: List[str] = Field(default_factory=list)
    delegated_roles: List[str] = Field(default_factory=list)
    created_at: Optional[str] = None
    last_updated: Optional[str] = None
    assessment_reports_destination: Optional[dict] = None
    live: bool = Field(
        default=True,
        description="False when the read failed. Every field above is then unpopulated.",
    )
    source: str = "AWS Audit Manager"
    note: Optional[str] = None


class ControlSetSummary(BaseModel):
    id: str
    name: str
    status: str = ""
    roles: List[str] = Field(default_factory=list)
    total_evidence_count: int = 0
    controls_metadata_count: int = 0


class EvidenceFolderSummary(BaseModel):
    id: str
    name: str
    date: Optional[str] = None
    assessment_id: str
    control_set_id: str
    control_id: Optional[str] = None
    control_name: Optional[str] = None
    total_evidence: int = 0
    assessment_report_selection_count: int = 0
    author: Optional[str] = None


class EvidenceItem(BaseModel):
    id: str
    data_source: str = ""
    evidence_aws_account_id: Optional[str] = None
    time: Optional[str] = None
    event_source: Optional[str] = None
    event_name: Optional[str] = None
    evidence_by_type: Optional[str] = None
    compliance_check: Optional[str] = None
    iam_id: Optional[str] = None
    attributes: Optional[dict] = None


class AssessmentsResponse(BaseModel):
    assessments: List[AssessmentSummary]
    count: int
    live: bool = False
    source: str = "mock"
    note: Optional[str] = None


class ControlSetsResponse(BaseModel):
    control_sets: List[ControlSetSummary]
    assessment_id: str
    count: int
    live: bool = False
    source: str = "mock"
    note: Optional[str] = None


class EvidenceFoldersResponse(BaseModel):
    evidence_folders: List[EvidenceFolderSummary]
    assessment_id: str
    count: int
    live: bool = False
    source: str = "mock"
    note: Optional[str] = None


class EvidenceResponse(BaseModel):
    evidence: List[EvidenceItem]
    folder_id: str
    count: int
    live: bool = False
    source: str = "mock"
    note: Optional[str] = None


# ─── Service ───


def _iso(v) -> Optional[str]:
    return v.isoformat() if hasattr(v, "isoformat") else (str(v) if v else None)


def _am_client():
    """Audit Manager client, pinned to the GOVERNED region.

    This used settings.AWS_REGION - the CONTROL-PLANE region - which is the documented
    region trap in this codebase. Measured 2026-10-22: Audit Manager is set up in
    us-east-1 (GOVERN_AWS_REGION) and returns an empty-but-successful ListAssessments
    there, while us-east-2 (AWS_REGION) raises. An assessment is a statement about the
    governed estate, so it belongs in the governed region like every sibling govern
    service.
    """
    return aws_clients.client("auditmanager", get_governed_regions()[0])


def _fetch_assessments() -> AssessmentsResponse:
    """List all AWS Audit Manager assessments."""
    try:
        am = _am_client()
        assessments = []
        next_token = None
        while True:
            params = {"maxResults": 100}
            if next_token:
                params["nextToken"] = next_token
            resp = am.list_assessments(**params)
            for a in resp.get("assessmentMetadata", []):
                # MASKED ON THE SUCCESS PATH TOO. `mask_account_id` /
                # `mask_arn_in_text` were applied only inside the AccessDenied branch,
                # so every role ARN here crossed the API boundary raw — an unmasked
                # account id in a response body, which is a hard rule in this repo. A
                # mask applied only on the error path protects the one response that
                # carries no data.
                assessments.append(AssessmentSummary(
                    id=a.get("id", ""),
                    name=a.get("name", "Unknown"),
                    status=a.get("status", ""),
                    compliance_type=a.get("complianceType"),
                    created_at=_iso(a.get("creationTime")),
                    last_updated=_iso(a.get("lastUpdated")),
                    roles=_masked_role_arns(a.get("roles")),
                    delegated_roles=_masked_role_arns(a.get("delegations")),
                ))
            next_token = resp.get("nextToken")
            if not next_token:
                break
        return AssessmentsResponse(
            assessments=assessments,
            count=len(assessments),
            live=True,
            source="AWS Audit Manager",
        )
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code == "AccessDeniedException":
            # Do NOT assume this is a missing IAM permission. Audit Manager returns
            # AccessDeniedException for a SERVICE-NOT-ENABLED account with the message
            # "Please complete AWS Audit Manager setup from home page to enable this
            # action in this account" - a different finding with a different fix.
            # Measured: iam:SimulatePrincipalPolicy says auditmanager:ListAssessments is
            # `allowed` for this principal, and the call still raised, so the old note
            # sent an operator to grant a permission they already had. AWS's own message
            # is the actionable detail, so surface it rather than guessing.
            aws_msg = (e.response.get("Error", {}) or {}).get("Message", "").strip()
            not_enabled = "complete aws audit manager setup" in aws_msg.lower()
            return AssessmentsResponse(
                assessments=[],
                count=0,
                live=False,
                source="not-enabled" if not_enabled else "access-denied",
                note=mask_account_id(mask_arn_in_text(
                    (
                        "Audit Manager is not set up in this region "
                        f"({get_governed_regions()[0]}). AWS says: {aws_msg}"
                        if not_enabled else
                        "Audit Manager refused the read. AWS says: "
                        f"{aws_msg or code}. If IAM already allows "
                        "auditmanager:ListAssessments, check that the service is "
                        "enabled in this region."
                    )
                )),
            )
        elif code in ("ValidationException", "ServiceQuotaExceededException"):
            return AssessmentsResponse(
                assessments=[],
                count=0,
                live=False,
                source="service-error",
                note=f"Audit Manager error: {code}",
            )
        logger.warning(f"Audit Manager ListAssessments failed: {e}")
        raise
    except (BotoCoreError, Exception) as e:
        if "not subscribed" in str(e).lower() or "not enabled" in str(e).lower():
            return AssessmentsResponse(
                assessments=[],
                count=0,
                live=False,
                source="not-enabled",
                note="AWS Audit Manager is not enabled in this account.",
            )
        logger.warning(f"Audit Manager error: {e}")
        return AssessmentsResponse(
            assessments=[],
            count=0,
            live=False,
            source="error",
            note=str(e)[:100],
        )


def _masked_role_arns(items) -> List[str]:
    """Role ARNs out of a `roles` / `delegations` list, account id masked.

    One helper so the mask cannot be applied to one list and forgotten on the other,
    which is how the success path ended up unmasked while the error path was careful.
    """
    out: List[str] = []
    for item in items or []:
        arn = (item or {}).get("roleArn") or ""
        if arn:
            out.append(mask_account_id(mask_arn_in_text(arn)))
    return out


def _mask_scope(scope) -> Optional[dict]:
    """Mask account ids inside the free-form `scope` dict.

    `scope` is `{awsAccounts: [{id, name, emailAddress}], awsServices: [...]}` — it is
    LITERALLY a list of account ids, and it was returned verbatim. Walked generically
    rather than by key name because the shape is AWS's to change.
    """
    if scope is None:
        return None

    def walk(v):
        if isinstance(v, dict):
            return {k: walk(x) for k, x in v.items()}
        if isinstance(v, list):
            return [walk(x) for x in v]
        if isinstance(v, str):
            return mask_account_id(mask_arn_in_text(v))
        return v

    masked = walk(scope)
    return masked if isinstance(masked, dict) else None


def _detail_read_failed(note: str) -> AssessmentDetail:
    """A failed detail read: live=False and a note, NEVER a 404.

    A 404 is a positive claim about the estate. No credentials, a network failure and an
    unparseable response are all claims about THIS PROCESS, and collapsing them onto
    "Assessment not found" tells an auditor their assessment is gone.
    """
    return AssessmentDetail(
        id="", name="", live=False, source="error",
        note=mask_account_id(mask_arn_in_text(note))[:300],
    )


def _fetch_assessment_detail(assessment_id: str) -> Optional[AssessmentDetail]:
    """One assessment's detail.

    Returns `None` ONLY for ResourceNotFoundException — the one error that justifies the
    route's 404. Every other failure returns a live=False AssessmentDetail.
    """
    try:
        am = _am_client()
        resp = am.get_assessment(assessmentId=assessment_id)
        a = resp.get("assessment", {})
        meta = a.get("metadata", {})
        return AssessmentDetail(
            id=meta.get("id", assessment_id),
            name=meta.get("name", "Unknown"),
            description=meta.get("description"),
            status=meta.get("status", ""),
            framework_id=a.get("framework", {}).get("id"),
            framework_name=a.get("framework", {}).get("metadata", {}).get("name"),
            compliance_type=meta.get("complianceType"),
            scope=_mask_scope(meta.get("scope")),
            # The assessment's OWN roles. This read `delegations` — a different fact.
            roles=_masked_role_arns(meta.get("roles")),
            delegated_roles=_masked_role_arns(meta.get("delegations")),
            created_at=_iso(meta.get("creationTime")),
            last_updated=_iso(meta.get("lastUpdated")),
            assessment_reports_destination=_mask_scope(
                meta.get("assessmentReportsDestination")
            ),
            live=True,
            source="AWS Audit Manager",
        )
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code == "ResourceNotFoundException":
            # The ONLY path to the route's 404.
            return None
        logger.warning(f"Audit Manager GetAssessment failed: {e}")
        aws_msg = (e.response.get("Error", {}) or {}).get("Message", "").strip()
        return _detail_read_failed(
            f"Audit Manager refused or could not serve GetAssessment ({code}). "
            f"AWS says: {aws_msg or code}. This is NOT evidence that the assessment "
            "does not exist."
        )
    except (BotoCoreError, Exception) as e:
        logger.warning(f"Audit Manager error: {e}")
        return _detail_read_failed(
            f"GetAssessment could not be completed: {e}. This is NOT evidence that the "
            "assessment does not exist."
        )


def _fetch_control_sets(assessment_id: str) -> ControlSetsResponse:
    """Get control sets for an assessment."""
    try:
        am = _am_client()
        resp = am.get_assessment(assessmentId=assessment_id)
        control_sets = []
        for cs in resp.get("assessment", {}).get("controlSets", []):
            control_sets.append(ControlSetSummary(
                id=cs.get("id", ""),
                name=cs.get("description", cs.get("id", "Unknown")),
                status=cs.get("status", ""),
                roles=[r.get("roleArn", "") for r in cs.get("roles", []) if r.get("roleArn")],
                total_evidence_count=cs.get("evidenceFolderCount", 0),
                controls_metadata_count=len(cs.get("controls", [])),
            ))
        return ControlSetsResponse(
            control_sets=control_sets,
            assessment_id=assessment_id,
            count=len(control_sets),
            live=True,
            source="AWS Audit Manager",
        )
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code == "ResourceNotFoundException":
            return ControlSetsResponse(
                control_sets=[],
                assessment_id=assessment_id,
                count=0,
                live=False,
                source="not-found",
                note="Assessment not found",
            )
        logger.warning(f"Audit Manager GetAssessment (control sets) failed: {e}")
        return ControlSetsResponse(
            control_sets=[],
            assessment_id=assessment_id,
            count=0,
            live=False,
            source="error",
            note=str(e)[:100],
        )
    except (BotoCoreError, Exception) as e:
        logger.warning(f"Audit Manager error: {e}")
        return ControlSetsResponse(
            control_sets=[],
            assessment_id=assessment_id,
            count=0,
            live=False,
            source="error",
            note=str(e)[:100],
        )


def _fetch_evidence_folders(assessment_id: str) -> EvidenceFoldersResponse:
    """Get evidence folders for an assessment."""
    try:
        am = _am_client()
        folders = []
        paginator = am.get_paginator("get_evidence_folders_by_assessment")
        for page in paginator.paginate(assessmentId=assessment_id):
            for f in page.get("evidenceFolders", []):
                folders.append(EvidenceFolderSummary(
                    id=f.get("id", ""),
                    name=f.get("name", ""),
                    date=f.get("date"),
                    assessment_id=f.get("assessmentId", assessment_id),
                    control_set_id=f.get("controlSetId", ""),
                    control_id=f.get("controlId"),
                    control_name=f.get("controlName"),
                    total_evidence=f.get("totalEvidence", 0),
                    assessment_report_selection_count=f.get("assessmentReportSelectionCount", 0),
                    author=f.get("author"),
                ))
        return EvidenceFoldersResponse(
            evidence_folders=folders,
            assessment_id=assessment_id,
            count=len(folders),
            live=True,
            source="AWS Audit Manager",
        )
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code == "ResourceNotFoundException":
            return EvidenceFoldersResponse(
                evidence_folders=[],
                assessment_id=assessment_id,
                count=0,
                live=False,
                source="not-found",
                note="Assessment not found",
            )
        logger.warning(f"Audit Manager GetEvidenceFoldersByAssessment failed: {e}")
        return EvidenceFoldersResponse(
            evidence_folders=[],
            assessment_id=assessment_id,
            count=0,
            live=False,
            source="error",
            note=str(e)[:100],
        )
    except (BotoCoreError, Exception) as e:
        logger.warning(f"Audit Manager error: {e}")
        return EvidenceFoldersResponse(
            evidence_folders=[],
            assessment_id=assessment_id,
            count=0,
            live=False,
            source="error",
            note=str(e)[:100],
        )


def _fetch_evidence(assessment_id: str, control_set_id: str, folder_id: str, limit: int = 100) -> EvidenceResponse:
    """Get evidence items from a folder."""
    try:
        am = _am_client()
        resp = am.get_evidence_by_evidence_folder(
            assessmentId=assessment_id,
            controlSetId=control_set_id,
            evidenceFolderId=folder_id,
            maxResults=min(limit, 100),
        )
        evidence = []
        for e in resp.get("evidence", []):
            evidence.append(EvidenceItem(
                id=e.get("id", ""),
                data_source=e.get("dataSource", ""),
                evidence_aws_account_id=e.get("evidenceAwsAccountId"),
                time=_iso(e.get("time")),
                event_source=e.get("eventSource"),
                event_name=e.get("eventName"),
                evidence_by_type=e.get("evidenceByType"),
                compliance_check=e.get("complianceCheck"),
                iam_id=e.get("iamId"),
                attributes=e.get("attributes"),
            ))
        return EvidenceResponse(
            evidence=evidence,
            folder_id=folder_id,
            count=len(evidence),
            live=True,
            source="AWS Audit Manager",
        )
    except ClientError as e:
        logger.warning(f"Audit Manager GetEvidenceByEvidenceFolder failed: {e}")
        return EvidenceResponse(
            evidence=[],
            folder_id=folder_id,
            count=0,
            live=False,
            source="error",
            note=str(e)[:100],
        )
    except (BotoCoreError, Exception) as e:
        logger.warning(f"Audit Manager error: {e}")
        return EvidenceResponse(
            evidence=[],
            folder_id=folder_id,
            count=0,
            live=False,
            source="error",
            note=str(e)[:100],
        )


def _am_cache_key(kind: str, *parts: str) -> str:
    """Cache key for an Audit Manager read, stamped with the region it was READ IN.

    All three keys embedded `settings.AWS_REGION` while `_am_client()` deliberately
    builds in `get_governed_regions()[0]` and the response note names the governed
    region. Moving the CLIENT off `settings.AWS_REGION` WAS the fix; the keys were not
    moved with it, so they identified the cached value by a region it did not come from.

    That is not merely untidy. The governed set is MUTABLE AT RUNTIME — `POST
    /govern/regions/govern` with `mode="replace"`, or an edit to the bind-mounted
    `governed_regions.json`, whose mtime is re-stat'd on every call — so element [0] can
    flip with no restart while the key stays byte-identical. The cache then serves the
    OLD region's assessment list for the remaining 900s under `live: true`, and
    `should_cache=lambda r: r.live` means the pinned entry is precisely the one that
    renders.

    BOTH regions go in, the way the posture service in this same module does it: the
    governed region (what the client actually used) and `settings.AWS_REGION` (which can
    also change under a container that re-reads its environment). Either one moving
    invalidates the entry, which is the behaviour a region change should have.
    """
    governed = get_governed_regions()
    read_in = governed[0] if governed else "unset"
    return ":".join(
        ["audit-manager", kind, read_in, settings.AWS_REGION, *parts]
    )


# ─── Routes ───


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/assessments", response_model=AssessmentsResponse)
def list_assessments(_=Depends(require_role(Role.VIEWER))):
    """List all AWS Audit Manager assessments."""
    result, _ = get_or_load(
        _am_cache_key("assessments"),
        _TTL,
        _fetch_assessments,
        should_cache=lambda r: r.live,
    )
    return result


@router.get("/assessments/{assessment_id}", response_model=AssessmentDetail)
def get_assessment(assessment_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get details for a specific assessment.

    404 means AWS said ResourceNotFoundException. Any other failure returns 200 with
    `live: false` and a note — because "I could not read it" is not "it is not there",
    and `if not result` used to turn every one of them into the second claim. Note that
    `if not result` was ALSO wrong for a reason unrelated to provenance: an
    `AssessmentDetail` is a pydantic model and always truthy, so the guard only ever
    fired on the `None` the error paths returned.
    """
    result = _fetch_assessment_detail(assessment_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Assessment not found")
    return result


@router.get("/assessments/{assessment_id}/control-sets", response_model=ControlSetsResponse)
def list_control_sets(assessment_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get control sets for an assessment."""
    result, _ = get_or_load(
        _am_cache_key("control-sets", assessment_id),
        _TTL,
        lambda: _fetch_control_sets(assessment_id),
        should_cache=lambda r: r.live,
    )
    return result


@router.get("/assessments/{assessment_id}/evidence-folders", response_model=EvidenceFoldersResponse)
def list_evidence_folders(assessment_id: str, _=Depends(require_role(Role.VIEWER))):
    """Get evidence folders for an assessment."""
    result, _ = get_or_load(
        _am_cache_key("evidence-folders", assessment_id),
        _TTL,
        lambda: _fetch_evidence_folders(assessment_id),
        should_cache=lambda r: r.live,
    )
    return result


@router.get(
    "/assessments/{assessment_id}/control-sets/{control_set_id}/evidence-folders/{folder_id}/evidence",
    response_model=EvidenceResponse,
)
def list_evidence(
    assessment_id: str,
    control_set_id: str,
    folder_id: str,
    limit: int = Query(default=100, ge=1, le=200),
    _=Depends(require_role(Role.VIEWER)),
):
    """Get evidence items from a specific folder."""
    return _fetch_evidence(assessment_id, control_set_id, folder_id, limit)

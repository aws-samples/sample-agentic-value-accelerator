"""Govern Audit Posture — the auditor-facing non-repudiation surface.

Two read-through GET routes (no CRUD): live AWS configuration is the source of truth,
so there is no table and nothing to write. Follows the govern slice route pattern —
lazy service singleton reading settings, VIEWER role, and a service that degrades to a
`live=False` response rather than raising, so the surface can badge itself honestly.

Both routes are shaped from ONE cached measurement in the service, which is why they
can never contradict each other: `/posture` publishes the measured controls and
`/conformance` scores AGENTSEC05 against those same controls.

Region tiers come from core.region_config, not literals (see that module's docstring):

  * the governed estate (Bedrock invocation logging, the S3 artifact bucket, CloudWatch
    log groups, CloudTrail, X-Ray) is tier 2, read in GOVERN_AWS_REGION;
  * AVA's own audit tables are tier 1, read in the control-plane table region — a
    DynamoDB table has one home region and is never a union;
  * `organizations` is tier 3 and account-pinned, resolved by the service.

Declared SINGLE_REGION rather than MULTI_REGION because it does not fan out with
run_over_regions. The two deliberate exceptions — the CloudWatch Logs account-level data
protection policy and the X-Ray trace destination, both of which are read in the
governed AND the control-plane region — are per-region settings where reading one region
and publishing an account-wide verdict would be a claim about a region nobody looked at.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends

from core import region_config, region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_audit_posture import (
    AgentSec05ConformanceResponse,
    NonRepudiationPostureResponse,
)
from services.govern_audit_posture_service import (
    GovernAuditPostureService,
    audit_evidence_table_names,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/audit", tags=["govern-audit-posture"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare(
    "govern_audit_posture", region_scope.SINGLE_REGION, prefix="/govern/audit"
)

_svc: Optional[GovernAuditPostureService] = None


def get_service() -> GovernAuditPostureService:
    global _svc
    if _svc is None:
        _svc = GovernAuditPostureService(
            # Tier 2: the governed AI estate and the CloudWatch/S3/CloudTrail/X-Ray
            # configuration it emits into.
            govern_region=settings.GOVERN_AWS_REGION,
            # Tier 1: AVA's own audit tables. GOVERN_AUDIT is the representative key —
            # every table in `audit_evidence_table_names()` resolves the same way unless
            # it carries its own <TABLE>_TABLE_REGION override.
            control_region=region_config.table_region("GOVERN_AUDIT"),
            # Shared with govern_compliance_service's HKMA-R-4.4 arm, which must construct
            # this service with the SAME table set or the two surfaces publish two
            # different audit-posture summaries for one account. See that function.
            audit_table_names=audit_evidence_table_names(),
        )
    return _svc


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/posture", response_model=NonRepudiationPostureResponse)
def get_non_repudiation_posture(_=Depends(require_role(Role.VIEWER))):
    """Live read of the non-repudiation controls actually in place.

    Every control is MEASURED by a real AWS configuration read, and each one publishes
    the exact API call that produced its evidence so an auditor can re-run the
    measurement independently rather than taking AVA's word for it. Covers Bedrock model
    invocation logging and its destinations, CloudWatch Logs data protection (per-group
    and account-level, in both relevant regions), the S3 artifact bucket's versioning /
    bucket policy / Object Lock / encryption / lifecycle, CloudTrail log file validation,
    log group retention, X-Ray destination and indexing rate, the Athena/Glue artifact
    index, evaluation drift alarms, and PITR / deletion protection / TTL on AVA's own
    audit tables.

    Three statuses are kept strictly apart, and the distinction is the point of the
    endpoint: `met` and `partial` are observations of presence, `not_met` is an
    observation of ABSENCE, and `cannot_determine` means the call did not answer. A
    permission denial can only ever produce `cannot_determine` — "we looked and it is
    absent" and "we were not allowed to look" are different facts, and conflating them
    on an audit surface manufactures findings out of IAM gaps.

    Returns a `live=False` response (never 500s) when nothing could be measured, rather
    than a wall of `not_met` findings.
    """
    return get_service().get_posture()


@router.get("/conformance", response_model=AgentSec05ConformanceResponse)
def get_agentsec05_conformance(_=Depends(require_role(Role.VIEWER))):
    """AVA's conformance against AWS Well-Architected Agentic AI Lens AGENTSEC05.

    AGENTSEC05 is "Agent observability and non-repudiation". All five capability-intent
    clauses, all 12 AGENTSEC05-BP01 implementation steps and all 6 BP02 steps are
    published — none is dropped for being inconvenient to measure.

    Statuses and the maturity level are DERIVED from the same measured posture controls
    `/posture` returns, not hardcoded. The step vocabulary adds one token the control
    vocabulary does not have: `not_measurable`, for a step no AWS API can answer (is
    there a separate Log Archive account is measurable, via `organizations
    list-accounts`; whether every artifact records its initiating trigger, or whether a
    correlation ID survives an SQS hop, is not). Those steps say why in `source`.
    Marking them `cannot_determine` would wrongly imply a transient failure that wider
    IAM could fix.

    `maturity_note` names the specific measured gaps blocking the next level and the
    criteria at that level that nothing can measure, so a reader can see how much of the
    verdict rests on evidence.

    Lens references:
      https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05.html
      https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05-bp01.html
      https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05-bp02.html
    """
    return get_service().get_conformance()

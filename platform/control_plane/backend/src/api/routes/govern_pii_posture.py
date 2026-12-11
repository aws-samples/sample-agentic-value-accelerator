"""Govern PII posture — what is CONFIGURED to detect or redact personal data.

Single region (the primary governed region, tier 2 in core/region_config.py).
Reads only configuration: bedrock:ListGuardrails + bedrock:GetGuardrail,
bedrock:GetModelInvocationLoggingConfiguration, and
logs:GetDataProtectionPolicy. No prompt, completion, log event body or S3 object
is read, so no customer content can reach this response — see the service module
docstring for why a Comprehend content scan was assessed and rejected.
"""

import logging

from fastapi import APIRouter, Depends

from core import aws_clients, region_scope
from core.rbac import Role, require_role
from models.govern_pii_posture import PiiControlPostureResponse
from services.govern_pii_posture_service import GovernPiiPostureService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/pii", tags=["govern-pii"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
# Keyed on the MODULE name, not "govern_pii". region_scope keys on the module precisely
# because prefixes are not unique, and a key that matches neither the module nor any other
# module's name is invisible to a completeness check - this surface read as undeclared
# while looking declared at the call site.
REGION_SCOPE = region_scope.declare(
    "govern_pii_posture", region_scope.SINGLE_REGION, prefix="/govern/pii"
)

# One cached service instance (preserves its internal TTL cache across requests).


def _service() -> GovernPiiPostureService:
    def _build() -> GovernPiiPostureService:
        # Region resolved inside the service from region_config.get_governed_regions(),
        # so the governed-region rule lives in exactly one place.
        return GovernPiiPostureService()

    return aws_clients.process_cached("govern_pii_posture:service", _build)


# SYNC ON PURPOSE - do NOT change this handler to `async def`. The service below
# makes blocking boto3 calls (ListGuardrails plus a GetGuardrail fan-out), and
# under `async def` that sync work runs ON the event loop and blocks every other
# request in the process for its duration. As a plain `def`, FastAPI runs it in a
# threadpool. Same reasoning as api/routes/agents.py.
@router.get("/posture", response_model=PiiControlPostureResponse)
def get_pii_posture(_=Depends(require_role(Role.VIEWER))):
    """AVA's configured PII-control posture across three independent surfaces.

    1. Guardrail PII configuration — how many Bedrock guardrails configure a
       `sensitiveInformationPolicy`, over which entity types, and with what action.
       BLOCK and ANONYMIZE are counted separately because they are materially
       different claims, and guardrails whose config could not be read are
       UNMEASURED rather than counted as having no policy.
    2. Content capture — whether prompt/response text is retained at all, which is
       the scope of any logged-content redaction claim.
    3. Logged-content redaction — whether the CloudWatch Logs destination carries a
       data protection policy, and whether that policy DEIDENTIFIES or only AUDITS.

    `live` is a floor (at least one surface answered); render `surfaces_measured`
    / `surfaces_total` beside any badge derived from it. This reports CONFIGURATION
    only and never asserts that a guardrail is attached to or enforcing on an agent.
    """
    return _service().get_posture()

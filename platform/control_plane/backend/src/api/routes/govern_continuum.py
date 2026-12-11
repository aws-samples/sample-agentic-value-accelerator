"""Govern AWS Continuum / AWS Security Agent — exposure-validation posture, read-through GET.

AWS Continuum is AWS's exposure-management service and AWS Security Agent is now part of
it. This surface answers the question the rest of the Govern module cannot: not "do we
have an exposure-management tool" but "has anyone actually run it". Those are different
measurements and this route keeps them apart - see
`services/govern_continuum_service.py` for why, and for the reference-account measurement
that makes the distinction load-bearing (adopted, enablement precondition satisfied, zero
validations ever performed).

Single region by declaration: Security Agent resources are per-region and belong to the
GOVERNED fleet (tier 2), not to AVA's own control plane. The region actually read is on
the response as `region`, because a tier-2 region mistake does not raise - AWS answers the
wrong region with that region's empty inventory, which would render as a measured zero
under a Live badge.
"""

import logging

from fastapi import APIRouter, Depends

from core import aws_clients, region_scope
from core.config import settings
from core.rbac import Role, require_role
from core.region_config import get_governed_regions
from models.govern_continuum import ContinuumExposureResponse
from services.govern_continuum_service import GovernContinuumService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/continuum", tags=["govern-continuum"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
#
# SINGLE_REGION and not MULTI_REGION, stated rather than defaulted: the dominant cost here
# is a per-agent-space fan-out of three list calls with no bulk alternative (ListPentests,
# ListThreatModels and ListCodeReviews each require an agentSpaceId), and fanning that out
# multiplies it per region. Resources of the same kind in other governed regions are NOT
# counted - measured 2026-10-23, us-east-1 holds the only application and us-east-2 and
# us-west-2 hold zero.
REGION_SCOPE = region_scope.declare(
    "govern_continuum", region_scope.SINGLE_REGION, prefix="/govern/continuum"
)

# One service instance per region, so each region keeps its own internal TTL cache.


def _primary_governed_region() -> str:
    """Tier 2 primary region — where the GOVERNED Security Agent estate lives.

    Not `settings.AWS_REGION`: that is tier 1, the control plane (us-east-2 in this
    deployment, against a governed estate in us-east-1). Same accessor the AgentCore and
    Automated Reasoning single-region routes use.
    """
    regions = get_governed_regions()
    return regions[0] if regions else settings.GOVERN_AWS_REGION


def _svc() -> GovernContinuumService:
    region = _primary_governed_region()
    return aws_clients.process_cached(
        f"govern_continuum:svc:{region}", lambda: GovernContinuumService(region=region)
    )


# DELIBERATELY `def`, NOT `async def`.
#
# This handler makes blocking boto3 calls - up to `3 * 25 + 4` of them. A blocking call
# inside an `async def` runs ON the single event loop and starves every other request in
# the process. That is the measured cause of a 16-way Govern fan-out failing 13 of 16
# reads, and separately of /ping going from ~5ms to timing out for 8+ minutes
# (api/routes/agents.py:145 records it).
#
# Nothing here awaits anything, so plain `def` is the whole fix: FastAPI runs a sync
# handler in its threadpool, where a slow boto3 call blocks only its own worker. The
# service is separately bounded (connect 3s / read 8s / 2 retries, a 12s fan-out deadline
# and a 25-space cap) - belt and braces, because a threadpool that fills up is its own
# outage.
@router.get("/exposure", response_model=ContinuumExposureResponse)
def get_continuum_exposure(_=Depends(require_role(Role.VIEWER))):
    """AWS Continuum / Security Agent: adopted, and is exposure validation actually RUNNING?

    Eight independent reads, deliberately not merged:

      * `applications_total` / `agent_spaces_total` — ADOPTION.
        `securityagent:ListApplications` + `securityagent:ListAgentSpaces`.
      * `validation[]` — ACTIVITY, one row per artifact type, fanned out per agent space.
        `securityagent:ListPentests` / `ListThreatModels` / `ListCodeReviews`.
      * `target_domains_verified` — the PRECONDITION. AWS requires proven domain ownership
        (a DNS TXT record or an uploaded verification file) before a penetration test may
        run, so `pentest_precondition` states whether that explains the pentest count or
        rules it out as the explanation.
      * `continuum_environments_total` / `continuum_collectors_total` — whether Continuum's
        own API is reachable at all. `continuum_client_available: false` means the installed
        boto3 has no `continuum` client, which makes both counts UNMEASURED for a
        client-library reason rather than an AWS one; `continuum_client_note` names the
        boto3 version that adds it.

    **Adoption is not coverage.** An agent space existing with zero artifacts is a FAILING
    control, not a passing one - `verdict: enabled-but-never-validated`, `outcome: fail`.
    Read `spaces_validated` against `spaces_measured`, never against `agent_spaces_total`:
    `spaces_unmeasured` counts spaces whose three artifact reads did not all answer, and
    those are excluded from both the numerator and the denominator rather than counted as
    never validated.

    **Every unmeasurable count is `null`, not `0`.** On this surface that distinction is
    the whole finding: `0` means "this validation has never been performed", which is a
    real exposure-governance gap, while `null` means "AVA could not ask". `live` is a FLOOR
    over the eight sources — render `sources_measured`/`sources_total` beside any badge
    derived from it.

    Read-only. Nothing on this route can start a penetration test, a threat model or a
    code remediation; those are write actions and are deliberately not granted to the
    Govern role.
    """
    return _svc().get_exposure()

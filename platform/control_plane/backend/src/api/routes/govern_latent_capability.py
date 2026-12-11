"""Latent invoke capability — ONE read, which SUBTRACTS instead of unioning.

THE SURFACE, AND WHY IT IS A SEPARATE MODULE AT A NEW PREFIX
------------------------------------------------------------
`/govern/enforcement` owns "what is allowed to happen and what is not", and the
model-enforcement plan there already discovers principals -- by UNIONING an invocation-log
read with a fleet-role read. This surface answers a different question with a different
operator: `permitted \\ actual`, the roles that hold an Allow covering
`bedrock:InvokeModel` and did not exercise it inside a stated window.

It is NOT mounted under `/govern/enforcement` because the two surfaces carry OPPOSITE
BOUNDS. The enforcement union is a FLOOR (`principal_completeness: "floor"`); this
difference is a CEILING. Two numbers about IAM principals, at one prefix, erring in
opposite directions is how a reader comes to compare them -- and the comparison is
meaningless. A separate prefix makes the surfaces separable in a client, in a cache key,
and in a reader's head.

NO WRITE ARM, AND THE ABSENCE IS A DECISION RATHER THAN A GAP
-------------------------------------------------------------
There is no POST here and no `apply` parameter to leave false. The remedy for a latent
grant is revoking a permission, the evidence for it is a CEILING, and a ceiling must never
be wired to an act that removes access: `revoke everything on this list` would break a
working agent that last invoked the day before the window opened. The act this surface
supports is a HUMAN REVIEW, and the response is shaped to be reviewable (every row carries
its window and what it does not establish) rather than to be applied.

SINGLE_REGION, THOUGH THE PERMITTED HALF IS ACCOUNT-GLOBAL
----------------------------------------------------------
The two halves have different coverage: IAM has no region, the invocation log is read in
GOVERN_AWS_REGION only. `core/region_scope.py` has no "mixed" member and its stated rule is
that a surface takes the NARROWEST claim rather than the widest, so this is SINGLE_REGION.
The asymmetry is not hidden by that choice -- it is the FIRST permanent entry in
`coverage_limits` on every response, because a role that invoked in another region appears
here as latent and that is the single largest reason a row can be wrong.

RBAC: VIEWER, like the enforcement plan beside it. Note what `require_role(Role.VIEWER)`
actually means in this codebase -- it draws no line between roles, it requires
authentication -- and that is the right gate for an artefact a reviewer needs BEFORE
deciding whether any act should exist. The response publishes role names and policy NAMES
and never an ARN, so no account id crosses the wire.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, Query

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_latent_capability import LatentCapabilityResponse
from services.govern_latent_capability_service import (
    DEFAULT_WINDOW_HOURS,
    LATENT_WINDOW_MAX_HOURS,
    GovernLatentCapabilityService,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/latent-capability", tags=["govern-latent-capability"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py and this
# module's docstring for why SINGLE_REGION is the honest claim over a half-global read.
REGION_SCOPE = region_scope.declare(
    "govern_latent_capability",
    region_scope.SINGLE_REGION,
    prefix="/govern/latent-capability",
)

_svc: Optional[GovernLatentCapabilityService] = None


def get_service() -> GovernLatentCapabilityService:
    global _svc
    if _svc is None:
        _svc = GovernLatentCapabilityService(region=settings.GOVERN_AWS_REGION)
    return _svc


# SYNC ON PURPOSE — this handler is `def`, not `async def`. It does blocking boto3 I/O: a
# paginated `iam:GetAccountAuthorizationDetails` (budget 45s) and a Logs Insights poll that
# sleeps between rounds for up to 30s. Declared `async`, both the socket waits AND those
# sleeps would run ON the single uvicorn event loop and starve every other request in the
# process — measured elsewhere in this app as one handler pushing a concurrent GET /ping
# from 15ms to timeout. This handler awaits nothing, so `def` is the whole fix: FastAPI runs
# a sync handler in its worker threadpool, where a slow poll blocks only its own worker.
# The regression gate is tests/test_api_route_handlers_are_sync.py.
@router.get("/invoke-model", response_model=LatentCapabilityResponse)
def get_latent_invoke_capability(
    hours: int = Query(
        default=DEFAULT_WINDOW_HOURS,
        ge=1,
        le=LATENT_WINDOW_MAX_HOURS,
        description=(
            "The trailing window the word 'latent' is defined against. A WIDER window "
            "produces a TIGHTER ceiling, because more roles are seen invoking; the default "
            "matches the cap on GET /govern/models/invocations so a figure here and a "
            "figure there can be compared without conversion. The maximum is shared by "
            "value with the model-enforcement plan's read over the same log group."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Which principals hold `bedrock:InvokeModel` and have not exercised it in the window.

    A CEILING, NOT A MEASUREMENT, AND THE RESPONSE SAYS SO IN A TYPED FIELD. `bound` is
    `ceiling` whenever both halves answered: the permitted half is a statement about now,
    the actual half can only ever be a subset of what a principal has ever done, and
    subtracting a subset leaves a superset. So an EMPTY list proves no role holds an
    unexercised grant, while a NON-EMPTY list is a review queue — a member may have invoked
    the day before the window opened. Revoking a grant purely because it appears here is how
    a working agent gets broken.

    THE WINDOW TRAVELS WITH EVERY FIGURE. `window` carries the requested hours, the ISO
    bounds, AND the invocation log group's measured `creationTime` — so when the window is
    wider than the group's own lifetime, `window_exceeds_data` is true and
    `effective_hours` is the shorter number. Every row repeats its window in
    `absent_from_window_hours`, because a row is the unit that gets pasted into a ticket and
    "this role has not invoked" with no window attached is the claim this surface exists to
    avoid making.

    IF EITHER HALF FAILS TO READ, THE DIFFERENCE IS UNMEASURABLE — NOT EMPTY. `live` is
    about the READ, not the rows: a measured zero is `live=true, latent_count=0`, an
    unreadable store is `live=false, latent_count=null`, and they never render the same. The
    arm that matters most is an unreadable ACTUAL set, because `permitted \\ {}` is the whole
    permitted set — a surface that fell through would publish every role in the account as
    latent, which is a large, specific, confident, false finding and is indistinguishable
    from a real one by inspection. That arm is checked first.

    A PARTIAL PERMITTED READ WITHHOLDS A PASS RATHER THAN PUBLISHING A SMALLER DIFFERENCE.
    If `iam:GetAccountAuthorizationDetails` pagination does not finish, or a role's grant
    cannot be decided (a conditional Allow, a permissions boundary, an unreadable document),
    an EMPTY difference is reported as `unmeasurable / partial-coverage`. A non-empty
    difference is still `unmet`, because truncation and undecided roles can only ADD members
    and so cannot make that observation wrong.

    Expect `live=false` on this account today: the model-enforcement plan already publishes
    that `iam:GetAccountAuthorizationDetails` is absent from the IAM read grant AVA runs
    with. A denied read is the honest answer here, not a degradation to work around.
    """
    return get_service().get_latent_capability(hours=hours)

"""Stage 4 of the model pipeline — the gate thresholds, now WRITABLE.

WHAT WAS MISSING. The gate's three numbers came from environment config only
(`GOVERN_ONBOARD_QUALITY_FLOOR`, `GOVERN_ONBOARD_SAFETY_CEILING`,
`GOVERN_ONBOARD_MIN_RECORDS`). Measured by enumerating `app.routes` on 2026-11-10: no
endpoint wrote a threshold, so moving the bar the whole estate is judged against required
a redeploy with different env vars. That is a policy decision an operator should be able
to take, record, and be held to.

WHY IT IS A SEPARATE MODULE AT A SHARED PREFIX. The prefix is `/govern/models`, the same
`api/routes/govern_models.py` owns, because a reader asking what the gate requires should
not have to know it lives somewhere else from the models it judges. It is a separate FILE
for the reason `api/routes/govern_model_enforcement.py` already documents at the same kind
of seam: REGION SCOPE. `govern_models.py` declares MULTI_REGION, which is true of it -- it
fans the catalog and lifecycle reads across governed regions. This surface does not. Its
read is AVA's OWN control-plane DynamoDB table plus, when a preview is asked for, the
single-region onboarding spine. `region_scope`'s own rule is that a surface takes the
NARROWEST claim rather than the widest, so this declares SINGLE_REGION and does not make
its neighbour's MULTI_REGION declaration false by moving in with it. The registry is keyed
on the route MODULE name, not the prefix, and `govern_models.py` / `govern_invocations.py`
already share one.

THE PROPERTY THIS SURFACE EXISTS TO PRESERVE. Thresholds are POLICY, never measurement.
Changing one RE-JUDGES EVERY MODEL IN THE ESTATE: a model that passed yesterday can fail
today with no change to the model, no new evaluation and no AWS event. So the read
publishes `source` (`env` = a deployment default nobody chose; `stored` = a human chose
this) and null provenance for the env case, and the write refuses unless it can first
state how many models it would flip.

Gated by tests/test_govern_model_gate_policy.py and
tests/test_govern_model_gate_policy_service.py.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, Header, Query, Request

from core import region_scope
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from models.govern_model_gate_policy import (
    GateThresholdsResponse,
    GateThresholdsWriteRequest,
    GateThresholdsWriteResponse,
)
from services.govern_model_gate_policy_service import (
    GovernModelGatePolicyService,
    effective_gate_thresholds,
)
from services.govern_model_onboarding_service import GovernModelOnboardingService

logger = logging.getLogger(__name__)

#: SAME PREFIX as govern_models.py, on purpose. See the module docstring.
router = APIRouter(prefix="/govern/models", tags=["govern-models"])

# SINGLE_REGION and not MULTI_REGION: the threshold store is AVA's own control-plane table
# and the optional re-judge preview reads the single-region onboarding spine. The narrowest
# true claim, per core/region_scope.py.
REGION_SCOPE = region_scope.declare(
    "govern_model_gate_policy", region_scope.SINGLE_REGION, prefix="/govern/models"
)


def _service() -> GovernModelGatePolicyService:
    """The service, with the spine configured EXACTLY as `GET /onboarding` configures it.

    The loader is lazy, so constructing the service costs nothing: the GET does not read
    the spine unless `preview=true`, and that is the difference between an endpoint a
    reviewer can open freely and one that pays for the catalog, the evaluation leaderboard
    and the invocation log on arrival.

    The spine is built with `effective_gate_thresholds()` -- the SAME resolver every other
    gate site uses -- so the preview re-judges the population the operator was actually
    looking at rather than a second opinion about what the gate requires.
    """
    region = settings.GOVERN_AWS_REGION or settings.AWS_REGION

    def _spine():
        return GovernModelOnboardingService(
            region=region, thresholds=effective_gate_thresholds(),
        ).get_onboarding()

    return GovernModelGatePolicyService(spine_loader=_spine)


# SYNC ON PURPOSE — `def`, not `async def`. This handler does blocking AWS I/O (a DynamoDB
# Query, and with preview=true the whole onboarding spine), which on the single uvicorn
# event loop would starve every other request in the process. FastAPI runs a plain `def`
# handler in its threadpool. The regression gate is tests/test_api_route_handlers_are_sync.py.
@router.get("/gate-thresholds", response_model=GateThresholdsResponse)
def get_gate_thresholds(
    preview: bool = Query(
        default=False,
        description=(
            "DEFAULT FALSE. True re-judges the whole estate against the CURRENT values, "
            "which costs the full onboarding spine read (catalog + evaluation leaderboard "
            "+ invocation log). Left false, every `affected_preview` count is null -- "
            "which means NOT MEASURED, never 0."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """The gate thresholds in force, WHO CHOSE THEM, and the decisions behind them.

    VIEWER, not OPERATOR -- DELIBERATELY OPEN TO EVERY AUTHENTICATED CALLER, which is what
    `Role.VIEWER` actually means here. This is a read, and it is the artifact a reviewer
    needs in order to judge a verdict at all: a gate outcome is only auditable if the bar it
    was measured against, and the decision that set that bar, are both legible. Gating it
    behind OPERATOR would mean the people who have to defend a verdict cannot see its basis.

    PRECISION ADDED 2026-11-12, because the paragraph above used to imply a check that does
    not run. `Role` is an `IntEnum` with `VIEWER = 0` and `require_role` tests
    `user_role < min_role` (`core/rbac.py`), so `require_role(Role.VIEWER)` can never
    refuse on role -- it draws NO line between VIEWER, OPERATOR and ADMIN. It is not a
    no-op, though: `_extract_role` runs first and raises 401 on a missing `Bearer` header or
    a failed JWT decode. So the accurate description is **authenticated, with no role
    distinction**, never "gated at the VIEWER level" and never "open to anyone".

    `source` IS THE FIELD TO READ FIRST. `env` means these are the `GOVERN_ONBOARD_*`
    deployment defaults and NOBODY CHOSE THEM, which is why `set_by`, `set_at` and
    `previous` are null in that case rather than carrying an invented actor. `stored` means
    an operator recorded this policy, and `set_by` / `set_at` / `previous` name the
    decision. `source_measured` separates a store that answered and holds nothing from a
    store that did not answer -- in the second case `source: "env"` is still a true
    statement about what the gate is using, because the resolver fell back, but it is NOT
    evidence that no stored policy exists.

    AN EMPTY `history` IS A MEASUREMENT, NOT A FAILURE, and `history_measured` is how to
    tell. `[]` with `history_measured: true` means the store answered and holds no
    decisions. `[]` with `history_measured: false` means the read failed, and rendering
    that as "nobody has ever changed this policy" would be a reassuring statement about
    governance drawn from a dead read.
    """
    return _service().get_thresholds(preview=preview)


# SYNC ON PURPOSE — see the note on the GET. This one always reads the spine.
@router.post("/gate-thresholds", response_model=GateThresholdsWriteResponse)
def post_gate_thresholds(
    body: GateThresholdsWriteRequest,
    request: Request,
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.ADMIN)),
):
    """Record a new gate policy, or REFUSE. `dry_run` defaults TRUE; writing requires ADMIN.

    ADMIN, NOT OPERATOR, for the same reason `/govern/enforcement/model-deny-apply` is:
    this is the only act in the module that changes a verdict with no change to the thing
    being judged. One call re-judges the whole estate -- it can clear a model that was
    failing, or fail a model that was passing, and both happen with no new evaluation and
    no AWS event behind them. An OPERATOR arming a kill switch suppresses something
    visible; this rewrites the standard everything is measured against.

    IT IS A POST WITH A BODY, NOT A GET WITH A FLAG, so no URL can carry a write and no
    link can be clicked into a policy change.

    WHAT IT REFUSES, and these REFUSE rather than warn -- all of them returned AT ONCE, so
    fixing one and resubmitting never reveals the next on another round trip:

      * a quality floor or safety ceiling outside [0, 1], or non-finite. NaN is called out
        because every comparison against it is False, which would pass every model;
      * `min_records` below 1, i.e. a job that scored nothing being powered enough to
        clear a model for production;
      * the two bounds transposed or contradictory (`quality_floor <= safety_ceiling`):
        each number individually valid and plausible, the pair gating nothing;
      * a trivial reason -- reusing the enforcement module's own bar, not a second one;
      * values IDENTICAL to the current ones. A no-op write would append a provenance
        entry asserting a decision was taken, which is a lie about the record rather than a
        harmless duplicate;
      * a current policy that could not be READ, so there is no honest `previous` to record
        and no way to tell a real change from a no-op;
      * THE RE-JUDGE PREVIEW BEING UNCOMPUTABLE. Changing a gate without knowing how many
        models it flips is the defect the preview exists to prevent, so an unmeasured
        preview blocks the write instead of being reported beside it;
      * `dry_run` left at its default TRUE.

    `state` IS THE ONE SCALAR TO READ. `would_write` means every condition except `dry_run`
    is clear. `refused` means something else holds. `written` means the store call returned.
    `failed` means it raised and the gate is still judging by the previous policy. `after`
    is null on everything but `written`, so a consumer reading `after` instead of `state`
    cannot mistake a dry run for a completed write.

    THE RECORD IS APPEND-ONLY. Nothing updates a stored decision, so the policy in force at
    any past instant stays readable, and `previous` is snapshotted at write time rather
    than inferred later from the neighbouring row.
    """
    return _service().write_thresholds(body, actor=audit_actor(request, x_user_email))

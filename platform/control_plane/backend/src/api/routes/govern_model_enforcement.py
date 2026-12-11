"""Model-governance enforcement — two plan reads and one ADMIN write that attaches IAM.

SUMMARY LINE CORRECTED 2026-11-12. It read "the PLAN-ONLY read. Attaches nothing, ever."
That was false from 2026-11-10, when the apply arm landed in this file, and the paragraph
at "THE APPLY ARM NOW EXISTS" below had already said so — so the correction reached the
body and not the first line. **The first line is the one that matters most for a false
claim**: it is what `help()`, an IDE hover, and most tooling surface, and a reader who
stops there is told the opposite of the truth by a docstring that corrects itself 28 lines
later. `POST /model-deny-apply` (:213) reaches `iam:PutRolePolicy` at
`services/govern_model_enforcement_service.py:1329`, and it has been run against this
account: nine roles written and reverted on 2026-11-11.

WHY THIS EXTENDS `/govern/enforcement` RATHER THAN OPENING A NEW SURFACE, AND WHY IT IS
STILL A SEPARATE MODULE
-----------------------------------------------------------------------------------------
It is the SAME surface. `/govern/enforcement` already owns "what is allowed to happen and
what is not", and a reader who wants to know whether a model may be invoked should not
have to know that models live somewhere else from agents. So the prefix is identical and
no new surface appears in the API.

It is a separate FILE for one measured reason: region scope. `govern_enforcement.py`
declares `CONTROL_PLANE`, which is TRUE of it -- the autonomy gate is in-process and the
decision store is AVA's own DynamoDB table. This read is not: it reads the governed
account's invocation log group, the fleet's execution roles, and the onboarding spine.
Adding those to a module declaring `CONTROL_PLANE` would make that declaration false, and
`core/region_scope.py` exists precisely so that a surface's claim about what its numbers
cover is a fact the API can state. The registry is keyed on the route MODULE name, not the
prefix, and the module's own docstring names this exact arrangement as supported
("prefixes are not unique - govern_models.py and govern_invocations.py both mount under
/govern/models ... Two modules sharing a prefix can have different scopes"). So two
modules, one prefix, two honest scopes.

SINGLE_REGION AND NOT ACCOUNT_PINNED, THOUGH IAM IS ACCOUNT-WIDE. The two halves of this
read have different coverage: IAM role names are account-wide, the model and invocation
evidence is one region. `region_scope` has no member for "mixed", and its own rule is that
a surface takes the NARROWEST claim rather than the widest, so this is SINGLE_REGION and
`scope_note` in the response states the asymmetry instead of hiding it.

THE APPLY ARM NOW EXISTS, AND THIS DOCSTRING USED TO DENY IT. Corrected 2026-11-10. The
superseded paragraph read: "NO APPLY, AND THAT IS NOT A DEFAULT -- IT IS AN ABSENCE. There
is no `apply` query parameter to leave false and no write path behind one.
`models.govern_model_enforcement.apply_plan` raises `NotImplementedError`." Both halves
were false by the time they were read: `POST /model-deny-apply` is declared in this file,
and `apply_plan` does not exist in `models/govern_model_enforcement.py` at all any more --
a grep for `def apply_plan` returns nothing. It is quoted here rather than deleted because
a correction that cannot be compared to what it replaced is how the same claim comes back.

WHAT IS TRUE INSTEAD. The write path is a POST with a body, it requires ADMIN, `dry_run`
defaults TRUE, and every refusal is returned at once -- see `post_model_deny_apply` below
and `models.govern_model_enforcement.apply_refusals`. There is still no `apply` QUERY
PARAMETER, and that part was and remains deliberate: a write must not be reachable by
editing a URL.
"""

import logging

from fastapi import APIRouter, Depends, HTTPException, Query

from core import region_scope
from core.config import settings
from core.rbac import Role, require_role
from models.govern_model_enforcement import (
    SCP_NOT_ATTACHED_STATEMENT,
    ApplyEstimateResponse,
    ApplyResponse,
    DenyPolicyRule,
    ModelDenyApplyRequest,
    ModelDenyPlanResponse,
    ModelScpApplyRequest,
    ModelScpPlanResponse,
    ScpApplyResponse,
    allowlist_exposure,
    scp_plan_idempotency_key,
)
from services.govern_model_enforcement_service import GovernModelEnforcementService
from services.govern_model_gate_policy_service import effective_gate_thresholds
from services.govern_model_onboarding_service import GovernModelOnboardingService

logger = logging.getLogger(__name__)

#: SAME PREFIX as govern_enforcement.py, on purpose. See the module docstring.
router = APIRouter(prefix="/govern/enforcement", tags=["govern-enforcement"])

# Region scope, declared for GET /govern/regions/scope. SINGLE_REGION and not
# CONTROL_PLANE: this module reads the governed account, unlike its sibling at the same
# prefix. See core/region_scope.py and this module's docstring.
REGION_SCOPE = region_scope.declare(
    "govern_model_enforcement", region_scope.SINGLE_REGION, prefix="/govern/enforcement"
)


# SYNC ON PURPOSE — `def`, not `async def`. This handler does blocking AWS I/O (Logs
# Insights polling, fleet enumeration, STS), which on the single uvicorn event loop would
# starve every other request in the process. FastAPI runs a plain `def` handler in its
# threadpool. The regression gate is tests/test_api_route_handlers_are_sync.py.
@router.get("/model-deny-plan", response_model=ModelDenyPlanResponse)
def get_model_deny_plan(
    rule: str = Query(
        default=DenyPolicyRule.GATE_VERDICT_FAIL.value,
        description=(
            "Which stated rule to plan against. Defaults to the NARROWEST "
            "(`gate_verdict_fail`): a default that selected every unapproved model would "
            "render a document denying most of the catalog, and a rendered document is "
            "something a reader can copy."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """What a model-governance IAM Deny WOULD do. NOTHING IS CURRENTLY ATTACHED OR ENFORCED.

    "CURRENTLY" ADDED 2026-11-12, and the word is load-bearing. This line read "NOTHING IS
    ATTACHED AND NOTHING IS ENFORCED", which is a true statement about right now that reads
    as a claim about capability. The act has run: nine roles were written and reverted on
    2026-11-11, so nothing is attached because the write was UNDONE, not because this module
    cannot attach. The response's `attached`/`enforced` booleans are still literal `false`
    constants on THIS route, which is correct -- a plan read must not imply a write -- but
    the docstring must not be read as "no write path exists". See `post_model_deny_apply`.

    VIEWER, not OPERATOR -- DELIBERATELY OPEN TO EVERY AUTHENTICATED CALLER. This is a read:
    it creates nothing, costs nothing beyond the reads it makes, and is the artifact a
    reviewer needs BEFORE deciding whether the act should exist. Gating it behind OPERATOR
    would mean the people who most need to see the blast radius cannot.

    PRECISION ADDED 2026-11-12: `Role.VIEWER == 0` and `require_role` tests
    `user_role < min_role` (`core/rbac.py`), so `require_role(Role.VIEWER)` draws NO line
    between the three roles and can never refuse on role. It still authenticates --
    `_extract_role` raises 401 on a missing `Bearer` header or a failed JWT decode. Read it
    as **authenticated, no role distinction**, not as a VIEWER-level gate.

    WHAT IT ANSWERS. Under a stated rule: which models would be denied, which principals
    would be affected, the exact policy document that would be attached, and -- stated
    first and as a literal constant rather than a computed value -- that none of it has
    happened.

    THE THREE WAYS THIS SURFACE COULD LIE, AND WHAT IT DOES INSTEAD
    ---------------------------------------------------------------
    An EMPTY `affected_principals` reads as "safe to apply", so a failed discovery read
    makes it `null` (UNKNOWN) and never `[]`. A ZERO denial count reads as "nothing to
    enforce", so a model whose evidence was not measured lands in `models_undecidable`
    rather than being silently cleared. And a principal list that LOOKS complete reads as
    a blast radius, so `principal_completeness` is always `floor` -- `iam:PassRole` is not
    issued as an API call by any SDK, which makes a principal that merely passes an
    invoking role to a service undiscoverable by any read here.

    `plan_complete` aggregates all three, and `idempotency_key` is withheld entirely
    whenever it is false: the key is the handle an apply path would key on, and an
    incomplete plan must not hand out one that looks ready to use.

    EXPECT A SMALL DEFAULT PLAN AND A LARGE ONE UNDER `no_recorded_approval`. Measured via
    this spine 2026-11-03: 134 models, 25 evaluated, 1 failing gate verdict, 0 ever
    approved with `approvals_measured: true` -- so the default rule selects the single
    measured failure while `no_recorded_approval` selects everything the store has no
    approval for. Both denominators are published so the small number reads as a finding
    rather than as an unrun check.
    """
    rule = _validated_rule(rule)
    region = settings.GOVERN_AWS_REGION or settings.AWS_REGION
    # Identical to `_onboarding_spine` below, which is what this call now is. It used to
    # build its own `GateThresholds` from `GOVERN_ONBOARD_*`; that was a second opinion
    # about what the gate requires AND it could never see a policy an operator recorded,
    # so a stored threshold would have been invisible to the one surface that denies models
    # for failing it. Thresholds are POLICY, never measurement.
    onboarding = _onboarding_spine(region)

    return GovernModelEnforcementService(region=region).build_plan(rule, onboarding)


def _onboarding_spine(region: str):
    """The spine, built in ONE place for all three handlers.

    It was inline in the plan handler. Two copies would be two opinions about what the
    gate requires, and the thresholds are POLICY, never measurement -- so a second copy
    that drifted would make one of these surfaces quietly judge models by a different bar
    than the other.

    `effective_gate_thresholds()` is the resolver every gate site in the repo now shares:
    a policy an operator recorded through POST /govern/models/gate-thresholds if there is
    one, else the `GOVERN_ONBOARD_*` deployment defaults. A hand-built `GateThresholds`
    here would be blind to a stored policy, which would let this surface plan a DENY
    against a bar no operator had chosen and no surface was displaying.
    """
    return GovernModelOnboardingService(
        region=region, thresholds=effective_gate_thresholds(),
    ).get_onboarding()


def _validated_rule(rule: str) -> str:
    """422 on an unknown rule, shared by all three handlers."""
    try:
        DenyPolicyRule(rule)
    except ValueError:
        raise HTTPException(
            status_code=422,
            detail=(
                "rule must be one of: "
                + ", ".join(r.value for r in DenyPolicyRule)
                + ". There is deliberately no 'all models' rule."
            ),
        )
    return rule


# SYNC ON PURPOSE — see the note on the plan handler. This one fans out further: one
# `iam:SimulatePrincipalPolicy` plus up to several policy reads PER ROLE.
@router.get("/model-deny-estimate", response_model=ApplyEstimateResponse)
def get_model_deny_estimate(
    rule: str = Query(
        default=DenyPolicyRule.GATE_VERDICT_FAIL.value,
        description="Which stated rule to estimate against. Same vocabulary as the plan.",
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Could the plan be WRITTEN, and to which roles? READ-ONLY. Attaches nothing.

    VIEWER, like the plan, and for the same reason: this is the blast-radius artifact a
    reviewer needs BEFORE deciding whether the act should exist. It creates nothing.
    As on the plan route, `require_role(Role.VIEWER)` means **authenticated with no role
    distinction** (`Role.VIEWER == 0`, and `require_role` tests `user_role < min_role`), not
    a VIEWER-level check -- see the plan route's docstring for the full reasoning.
    Worth stating on THIS route specifically: the estimate fires
    `iam:SimulatePrincipalPolicy` (`_simulate_put_role_policy`,
    `services/govern_model_enforcement_service.py:1055`). Simulate is a read API and
    attaches nothing, so the gate level is right -- but it is an AWS call with a cost and a
    CloudTrail entry, which "it creates nothing" alone does not convey.

    A SEPARATE ENDPOINT FROM THE PLAN, deliberately. The plan answers "what would be
    denied" and must stay cheap enough to open freely. This answers "could it be written",
    and it fires one `iam:SimulatePrincipalPolicy` plus up to several policy reads per
    affected role. Putting that on the plan's path would have made the artifact a reviewer
    opens first the slowest one.

    WHAT IT ADDS OVER THE PLAN. Per role: a three-state armability verdict from the
    simulation, where `undetermined` explicitly does NOT mean "not armable" -- it is
    commonly this backend's own missing simulate grant, which is a different finding from
    a missing write grant. And a three-state eval-capability verdict read from the role's
    actual POLICIES rather than its name, because a Deny on a role that can create
    evaluation jobs is self-sealing: a model denied for having no passing verdict could
    never acquire one.

    `ready_to_confirm` is the one scalar to read. An empty `refusals` list does not mean
    ready -- an incomplete plan issues no idempotency key, and there is nothing to confirm
    against.
    """
    region = settings.GOVERN_AWS_REGION or settings.AWS_REGION
    return GovernModelEnforcementService(region=region).estimate_apply(
        _validated_rule(rule), _onboarding_spine(region)
    )


# SYNC ON PURPOSE — see the note on the plan handler.
@router.post("/model-deny-apply", response_model=ApplyResponse)
def post_model_deny_apply(
    body: ModelDenyApplyRequest,
    _=Depends(require_role(Role.ADMIN)),
):
    """Attach the Deny, or REFUSE. `dry_run` defaults TRUE and writing requires ADMIN.

    ADMIN, NOT OPERATOR, and that is the one place this module departs from the repo's
    usual ladder. `iam:PutRolePolicy` on a governed account's roles is
    privilege-escalation adjacent in both directions: it writes the identity layer, and
    what it denies is what AVA's own evaluation probe uses to do its job. OPERATOR gates
    the kill switch, which suppresses; this grants nothing and denies something, and the
    undo requires the same credential.

    IT IS A POST, NOT A GET WITH A FLAG. The plan and the estimate are GETs because they
    are reads. This one changes the account, so it cannot be reachable by editing a URL --
    which was the design's stated objection to an `apply` query parameter.

    WHAT IT REFUSES, and these refuse rather than warn: an incomplete plan, an idempotency
    key that does not match a freshly recomputed plan, no target roles, a role whose
    `iam:PutRolePolicy` simulation is anything but `allowed`, a role that can create an
    evaluation job, a role whose policies could not be READ, the backend's own role, a
    trivial reason, and `dry_run` left at its default. All of them are returned at once:
    fixing one and resubmitting should not reveal the next on another round trip against a
    live identity layer.

    PARTIAL RESULTS ARE REPORTED, NEVER ROLLED BACK. An automatic un-write would issue more
    writes into an identity layer whose state is already uncertain, in response to a failed
    write. Each failed outcome carries the `iam:DeleteRolePolicy` instruction instead.
    """
    region = settings.GOVERN_AWS_REGION or settings.AWS_REGION
    return GovernModelEnforcementService(region=region).apply(
        _validated_rule(body.rule),
        _onboarding_spine(region),
        idempotency_key=body.idempotency_key,
        reason=body.reason,
        dry_run=body.dry_run,
        only_roles=body.only_roles,
    )


@router.get("/model-scp-plan", response_model=ModelScpPlanResponse)
def get_model_scp_plan(_=Depends(require_role(Role.VIEWER))):
    """What an Organizations SCP WOULD enforce: deny-by-default, allow-on-approval.

    THE SCALING ARM, and a second mechanism rather than a replacement. The IAM Deny beside
    it is proven to PREVENT (`scripts/prove-deny-prevents.sh`) and its three limits are all
    per-principal in origin: a role created tomorrow is uncovered, a holder of
    `iam:DeleteRolePolicy` can remove its own Deny, and non-role callers are unreachable. An
    SCP answers all three at once because it is account-wide, covers principals that do not
    exist yet, and cannot be removed from inside the account.

    DENY-BY-DEFAULT IS THE ONLY WRITABLE SHAPE, measured rather than preferred. This
    account's catalog holds 126 foundation models at ~69 JSON-encoded bytes per ARN, so a
    DENYLIST is 8,632 bytes against AWS's hard 5,120-byte SCP limit. An allowlist
    (`Effect: Deny` + `NotResource`) fits, which makes approval the thing that grants access.
    The ceiling -- near 68 approved models -- is published in `budget` rather than discovered
    at write time, because a control that becomes unwritable as approvals accumulate fails
    at the exact moment it is working.

    IT CANNOT TAKE EFFECT IN THIS DEPLOYMENT AND SAYS SO. Measured 2026-11-13: the operator
    enabled SERVICE_CONTROL_POLICY on the root, so the CAPABILITY is present -- but the
    organization holds one account, it is the MANAGEMENT account, and SCPs never apply to
    the management account. `can_take_effect` is therefore `false` with both reasons named.
    It is `null`, never `false`, when the topology could not be read: a failed Organizations
    call must render as UNKNOWN rather than as a finding about this account.

    VIEWER for the same reason as the deny plan: this is a free read that creates nothing,
    and it is the artifact a reviewer needs BEFORE deciding whether the write should exist.
    Note `Role.VIEWER == 0` and `require_role` tests `user_role < min_role`, so this
    authenticates without drawing a line between the three roles.

    THE DEPLOYED ROLE CANNOT DO THIS YET, and `grants_missing` names what is absent rather
    than letting a deployment discover it through a denial that reads like a bug. The IAM
    template grants `organizations:ListPolicies`, `ListTargetsForPolicy`,
    `DescribeOrganization` and `ListTagsForResource`; it grants none of `ListRoots`,
    `DescribePolicy`, `CreatePolicy`, `UpdatePolicy` or `AttachPolicy`. The field is named
    for the TEMPLATE, not the account -- a declared grant is not a deployed one, and that
    conflation has already produced one wrong conclusion in this repo.

    AN APPLY ARM EXISTS AS OF 2026-11-14: `POST /model-scp-apply`, declared in this file,
    ADMIN-gated, which refuses on this account's measured topology and reports every blocking
    condition at once. `write_proven` on this response is False and stays False -- the arm's
    write has never been executed anywhere, which is a different statement from "no arm
    exists" and the field carries it so a surface cannot imply otherwise.

    THIS PARAGRAPH USED TO READ: "NO APPLY ARM EXISTS YET. That is an absence, stated
    plainly: there is no `organizations:UpdatePolicy` call anywhere in `backend/src`.
    Building one before a member account exists would ship a write that cannot be exercised,
    which is the pattern this module spent 2026-11-13 correcting prose about." Quoted rather
    than deleted, because a correction that cannot be compared with what it replaced is how
    the same claim comes back -- this module lost a day to a false "no apply path" claim that
    had reached eighteen sites with seven gates pinning it.

    AND ITS ARGUMENT WAS SOUND, so it is kept rather than dismissed: shipping an
    unexercisable write IS the hazard it named. What resolves it is that the REFUSAL is the
    half that can be exercised, and it is the half an operator actually meets -- without the
    arm, clicking apply does nothing and explains nothing; with it, the response names the
    three independent reasons an SCP cannot govern a single-account management-only
    organization. The user asked for exactly this shape: build it, refuse on topology.
    """
    from pathlib import Path

    from services.govern_model_scp_service import (
        SCP_POLICY_NAME,
        GovernModelScpService,
    )

    region = settings.GOVERN_AWS_REGION or settings.AWS_REGION
    svc = GovernModelScpService(region=region)

    topo = svc.read_topology()

    # The allowlist is the spine's APPROVED set. `approved` is `bool | None` and the backend
    # sets None -- never False -- when the approval store cannot be read, so an unreadable
    # store must NOT collapse into "nothing is approved": that would publish a document
    # denying the entire catalog on the strength of a failed read.
    spine = _onboarding_spine(region)
    approvals_measured = bool(getattr(spine, "approvals_measured", False))
    # `model_id` IS the canonical id -- its own Field description reads "Canonical id via
    # canonical_model_id; the join key". This read `r.canonical_model_id` on the first pass
    # and 500'd with `'ModelOnboardingRow' object has no attribute 'canonical_model_id'`,
    # because the HELPER that produces the id is named that and the FIELD is not. The
    # service's 17 unit tests were green throughout: they exercise the document builder and
    # the topology, and never touch the spine, so nothing covered this line until the route
    # was driven. Hence `test_the_route_reads_fields_that_exist_on_the_spine` below.
    approved_ids = (
        sorted(
            r.model_id
            for r in spine.rows
            if getattr(r, "approved", None) is True
        )
        if approvals_measured
        else []
    )

    document, size = svc.build_document(approved_ids)
    budget = svc.budget(size, len(approved_ids))

    # NO TEMPLATE READ AT REQUEST TIME. The IAM template is NOT IN THE CONTAINER -- measured
    # 2026-11-13, `find / -name ava-govern-role.yaml` inside the backend image returns
    # nothing, because the image ships `/app/src` and the template lives in the repo beside
    # it. Two earlier versions of this line computed a path (`parents[3]`, then `parents[4]`)
    # and both read nothing, so `grants_missing` returned EVERY verb as absent -- including
    # two the template actually grants.
    #
    # The unit test could not catch either attempt: it resolves the template from `tests/`
    # and runs on the HOST, where the file exists. So it asserted correctly on a
    # correctly-loaded file while this route read nothing at all.
    #
    # `grants_missing()` now returns a CONSTANT, and `test_the_constant_matches_the_template`
    # reads the real file on the host and fails if the two drift apart. The independent
    # population still governs the answer; the check just moved to the only place that can
    # see it.

    note = None
    if not approvals_measured:
        note = (
            "The approval store did not answer, so the allowlist is UNKNOWN rather than "
            "empty. The document below is what an EMPTY allowlist would produce -- it denies "
            "every model -- and must not be read as the policy this deployment would write."
        )

    return ModelScpPlanResponse(
        can_take_effect=topo.can_take_effect,
        cannot_reasons=topo.reasons(),
        topology={
            "policy_type_enabled": topo.policy_type_enabled,
            "account_count": topo.account_count,
            "is_management_account": topo.is_management_account,
            "ou_count": topo.ou_count,
            "measured": topo.measured,
            "read_errors": topo.read_errors,
        },
        policy_name=SCP_POLICY_NAME,
        policy_document=document,
        approved_models=approved_ids,
        approvals_measured=approvals_measured,
        budget=budget,
        grants_missing=svc.grants_missing(),
        attached=False,
        enforced=False,
        statement=SCP_NOT_ATTACHED_STATEMENT,
        live=topo.measured and approvals_measured,
        source="organizations:DescribeOrganization+ListRoots+ListAccounts, onboarding spine",
        note=note,
        # WITHHELD unless BOTH reads answered. A plan built on a floor has nothing
        # legitimate to confirm against, so the absence of a key is the first refusal
        # rather than a missing convenience.
        idempotency_key=(
            scp_plan_idempotency_key(SCP_POLICY_NAME, approved_ids, document)
            if (topo.measured and approvals_measured)
            else None
        ),
        # CARRIED ON THE PLAN, not only on the apply, because on this account the topology
        # blocker MASKS it: `can_take_effect` is false, so an operator reading the refusal
        # list alone would never learn that this document denies models serving live
        # traffic. The exposure is the finding that outlives the topology.
        exposure=allowlist_exposure(
            [
                {
                    "model_id": r.model_id,
                    "approved": getattr(r, "approved", None),
                    "in_use": getattr(r, "in_use", None),
                }
                for r in spine.rows
            ]
        )
        if approvals_measured
        else None,
        write_proven=False,
        method=(
            "Topology from organizations:DescribeOrganization (management-account test "
            "against sts:GetCallerIdentity), ListRoots (SERVICE_CONTROL_POLICY status) and "
            "a paginated ListAccounts. The allowlist is the onboarding spine's approved set, "
            "and is withheld as UNKNOWN when the approval store does not answer. The policy "
            "document is deny-by-default: Effect Deny over the four Bedrock invocation "
            "actions with NotResource carrying the approved ARNs, region-wildcarded because "
            "the governed region set is wider than the region the evidence came from. Size "
            "is measured against AWS's 5120-byte SCP limit; a denylist of this 126-model "
            "catalog would be 8632 bytes and is therefore unwritable. NOTHING IS ATTACHED. "
            "An apply arm EXISTS (POST /model-scp-apply) and refuses on this account's "
            "measured topology; its write has never been executed anywhere, which "
            "write_proven states rather than implies."
        ),
    )


# SYNC ON PURPOSE — see the note on the deny plan handler.
@router.post("/model-scp-apply", response_model=ScpApplyResponse)
def post_model_scp_apply(
    body: ModelScpApplyRequest,
    _=Depends(require_role(Role.ADMIN)),
):
    """Create-or-update and attach the allowlist SCP, or REFUSE. Refuses on this account.

    ADMIN, matching the IAM arm and for a stronger version of the same reason. An SCP is
    organization-wide, covers principals that do not exist yet, and cannot be removed from
    inside a governed account -- so a mistake here is both wider and harder to undo than an
    inline role policy. If anything, this is the route that justifies the module's one
    departure from the repo's OPERATOR ladder.

    IT IS A POST WITH A BODY, so no URL can carry this write. `dry_run` defaults TRUE.

    WHAT IT REFUSES, all at once rather than one per round trip: a topology on which an SCP
    cannot take effect, a topology that could not be READ (a separate code -- "unknown" is
    not "impossible"), an approval store that did not answer (which would render as an EMPTY
    allowlist and therefore deny the whole catalog), Organizations write verbs the IAM
    template does not declare, a document over AWS's 5,120-byte limit, an allowlist that
    would deny models currently in use, an unmeasured blast radius, a stale or absent
    idempotency key, a trivial reason, and `dry_run` left at its default.

    ON THIS ACCOUNT EVERY CALL REFUSES, and that is measured rather than expected. Driven
    2026-11-14: `can_take_effect: false`, `is_management_account: true`, `account_count: 1`,
    `ou_count: 0`, `measured: true`, `read_errors: []`. Three independent blockers, each
    sufficient on its own, so `organizations:AttachPolicy` cannot fire here at all.

    SO `write_proven` IS FALSE AND STAYS FALSE. The IAM sibling earned a True --
    `iam:PutRolePolicy` reached nine roles on 2026-11-13, was read back on all nine with
    `iam:GetRolePolicy`, and was reverted. This arm has never written anything anywhere.
    Publishing the two as equivalent capabilities is precisely the "built equals proven"
    conflation this module spent 2026-11-12 removing from eighteen sites, and the field
    exists so a surface cannot imply parity by omission.

    WHY BUILD A WRITE THAT CANNOT RUN -- the objection is in this module's own plan-route
    docstring, which argued that shipping an unexercisable write repeats a pattern already
    corrected here. It is a fair objection and the answer is that the REFUSAL is the half
    that can be exercised, and it is the half an operator meets: without this arm, clicking
    apply does nothing and explains nothing; with it, the response names the three reasons an
    SCP cannot govern a single-account management-only organization. The write branch is
    reviewable, small, and unreachable until the refusals clear.
    """
    from services.govern_model_scp_service import GovernModelScpService

    region = settings.GOVERN_AWS_REGION or settings.AWS_REGION
    svc = GovernModelScpService(region=region)

    topo = svc.read_topology()
    spine = _onboarding_spine(region)
    approvals_measured = bool(getattr(spine, "approvals_measured", False))
    approved_ids = (
        sorted(r.model_id for r in spine.rows if getattr(r, "approved", None) is True)
        if approvals_measured
        else []
    )
    # `exposure` is None when the approval store did not answer -- NOT an empty exposure.
    # An absent measurement and a clear one must not reach the same refusal outcome, and on
    # this fail-closed shape the absent case is the dangerous one.
    exposure = (
        allowlist_exposure(
            [
                {
                    "model_id": r.model_id,
                    "approved": getattr(r, "approved", None),
                    "in_use": getattr(r, "in_use", None),
                }
                for r in spine.rows
            ]
        )
        if approvals_measured
        else None
    )

    return ScpApplyResponse(
        **svc.apply(
            topology=topo,
            approved_model_ids=approved_ids,
            approvals_measured=approvals_measured,
            exposure=exposure,
            idempotency_key=body.idempotency_key,
            reason=body.reason,
            dry_run=body.dry_run,
        )
    )

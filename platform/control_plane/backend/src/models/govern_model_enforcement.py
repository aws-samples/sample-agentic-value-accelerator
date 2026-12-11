"""Model-governance ENFORCEMENT — the PLAN half only. Nothing here can enforce.

WHAT THIS MODULE IS. The seventh stage of the model-governance loop is `enforce`, and
until now it did not exist in any form. Six stages observe; none prevents. This module
builds the PLAN for the preventive control and renders the exact IAM policy document that
WOULD be attached, for human review. It attaches nothing, and there is deliberately no
code path in this file or its service that can.

WHY A PLAN AND NOT AN APPLY. The design is under human review (see
`docs/ava-govern-model-enforcement-design.md`). An IAM Deny on `bedrock:InvokeModel` is
privilege-escalation adjacent in both directions: it is a write into a governed account's
identity layer, and the thing it denies is the thing AVA itself, and AVA's evaluation
probe, use to do their jobs. A plan that a human reads before anything is attached is the
whole point, so `apply` is not implemented rather than implemented-and-defaulted-off.

THE THREE NUMBERS THAT CAN LIE HERE, AND THE SHAPE THAT STOPS EACH
------------------------------------------------------------------
1. An EMPTY AFFECTED-PRINCIPAL LIST reads as "safe to apply". It is the single most
   dangerous fabrication this surface could produce, so `affected_principals` is
   `Optional[List[...]]` and a failed discovery read makes it `None` (UNKNOWN), never
   `[]`. `[]` is reachable only from a discovery read that ANSWERED and found nothing.
2. A ZERO DENIED-MODEL COUNT reads as "nothing to enforce". It is produced both by an
   estate with nothing wrong and by an approval read that did not answer, and those are
   opposite findings. So an unmeasured row lands in `models_undecidable` and never in
   `models_denied`, and a non-empty undecidable bucket sets `plan_complete=False`.
3. A COMPLETE-LOOKING PRINCIPAL LIST reads as a blast radius. It is a FLOOR and cannot be
   anything else: `iam:PassRole` is invisible to this repo's IAM inventory gate (see
   `infrastructure/iam/ava-govern-role.yaml:1557-1561` -- boto3 never issues it as an API
   call, so no call-site census can find it), which means a principal that merely PASSES
   an invoking role to a service is not discoverable by any read here. So the field is
   named a floor, `principal_completeness` states it, and nothing in this module ever
   describes the list as complete.

`plan_complete` is the one scalar that aggregates those three. It is False whenever any
input was unmeasured, and `idempotency_key` is `None` whenever it is False -- because the
key is the handle an apply path would key on, and an incomplete plan must not hand out a
stable key that looks ready to use.

WHY FOUNDATION-MODEL ARNs CARRY NO ACCOUNT ID. Verified against AWS documentation
2026-11-03: a foundation-model ARN is `arn:aws:bedrock:<region>::foundation-model/<id>` --
the account segment is EMPTY (see `custom-model-job-access-security.html` and
`functions-prerequisites-access-role.html`, both of which render it that way). So the
rendered Deny document contains no account id by construction, and can be shown to a
reviewer verbatim rather than masked into something un-reviewable. An inference-profile
ARN does carry one, which is why this module never puts an inference profile in the
document; see `foundation_model_arn`.
"""

from __future__ import annotations

import hashlib
import json
import re
from enum import Enum
# `Any` IS LOAD-BEARING AND WAS MISSING, which 500'd one route on every request.
#
# `ModelScpPlanResponse.policy_document` is `Dict[str, Any]`. With
# `from __future__ import annotations` every annotation is a STRING, so pydantic resolves
# it lazily -- at first model construction, inside the request -- rather than at import.
# The module therefore imported cleanly, the app started, the route was registered and
# `openapi.json` rendered; the only symptom was
# `PydanticUserError: ModelScpPlanResponse is not fully defined` as a 500 from
# GET /govern/enforcement/model-scp-plan.
#
# That deferral is why no existing gate caught it: `test_the_app_actually_starts` imports
# main and passes, because importing is exactly what still works. Only CALLING the route
# fails. Found by driving all 249 Govern GET routes against the live account -- it was the
# single 5xx among them.
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from pydantic import BaseModel, Field

# ═══════════════════════════════════ THE POLICY ═══════════════════════════════════

#: The inline policy name a Deny WOULD be written under. Fixed and AVA-prefixed for the
#: same two reasons the kill switch's name is (`KILLSWITCH_POLICY_NAME`): it is greppable
#: in the console as AVA's, and `PutRolePolicy` on a fixed name OVERWRITES rather than
#: accumulating, so a re-apply is idempotent at the AWS level.
#:
#: Deliberately NOT the kill switch's name. The two controls answer different questions
#: and have different rollback owners -- the kill switch stops an AGENT during an incident,
#: this stops a MODEL that failed governance -- and sharing one policy name would make
#: disarming either one silently disarm the other.
MODEL_DENY_POLICY_NAME = "AvaModelGovernanceDeny"

#: The actions a model Deny WOULD cover.
#:
#: Deny beats every Allow in IAM evaluation, so this does not need to find and remove the
#: role's existing grants -- it overrides them.
#:
#: SCOPED TO MODEL INVOCATION ONLY, and the omissions are the design. `bedrock:InvokeAgent`
#: and `bedrock-agentcore:*` are in the KILL SWITCH's list and are deliberately absent
#: here: they stop the agent, not the model, and folding them in would make a
#: model-governance finding silently take an agent offline. `iam:*` and `sts:*` are absent
#: for the reason the kill switch records -- denying those can strand the role in ways that
#: break recovery.
MODEL_DENY_ACTIONS: Tuple[str, ...] = (
    "bedrock:InvokeModel",
    "bedrock:InvokeModelWithResponseStream",
    "bedrock:Converse",
    "bedrock:ConverseStream",
)

#: The partition rendered into the document. A GovCloud or China deployment must change
#: this; it is a constant rather than a read because nothing here is allowed to call AWS
#: to render a document, and a wrong partition fails closed (the Deny matches nothing)
#: rather than denying something unintended.
MODEL_DENY_PARTITION = "aws"

#: Region segment of the rendered foundation-model ARN. A WILDCARD, ON PURPOSE, and this
#: is the one place the document is deliberately WIDER than the evidence behind it.
#:
#: Two measured reasons. (1) AVA's governed region set is more than one region, while this
#: surface's model evidence is SINGLE_REGION -- so a Deny pinned to the region the evidence
#: came from would leave the same model invocable in the next region over, which is an
#: enforcement gap that looks like enforcement. (2) Verified against AWS documentation
#: 2026-11-03: a cross-Region inference profile requires `bedrock:InvokeModel` on the
#: foundation-model ARN in EVERY Region the profile can route to, not just the source
#: Region ("grant both the inference-profile ARN and the foundation-model ARNs in each of
#: the Regions that the profile spans. This is an Amazon Bedrock requirement").
#:
#: The direction of the mismatch is the safe one -- the Deny reaches further than the
#: measurement -- but it is still a mismatch, so `ModelDenyPlanResponse.scope_note` states
#: it rather than leaving a reviewer to assume the document is scoped to what was measured.
MODEL_DENY_REGION = "*"


class DenyPolicyRule(str, Enum):
    """The stated rule a plan applies. There is no "all models" member, deliberately.

    Each member names a MEASURED property of a spine row. A rule that fired on an
    unmeasured property would deny a model for evidence nobody has, which is the inversion
    this whole module is built to prevent -- so every rule below tests for an explicit
    measured value and an unmeasured row is routed to `models_undecidable` instead.
    """

    #: `gate_verdict == "fail"`. The NARROWEST rule and the DEFAULT, because a failing
    #: gate verdict is an affirmative measured judgement about a model that was actually
    #: evaluated. `undecidable` and `not_evaluated` are NOT failures -- see the four-state
    #: rule in `core.model_onboarding`.
    GATE_VERDICT_FAIL = "gate_verdict_fail"

    #: `approved is False` -- the approval store ANSWERED and holds no approval for this
    #: model. Much wider than the above on this estate. `approved is None` means the
    #: approval read did not answer and is never a denial.
    NO_RECORDED_APPROVAL = "no_recorded_approval"

    #: The union. Widest.
    NO_APPROVAL_OR_GATE_FAIL = "no_approval_or_gate_fail"


# ═══════════════════════════ RETIRED MODELS (TOMBSTONES) ═══════════════════════════
#
# A DECOMMISSIONED row is a model WE deliberately retired, recorded in the decision store
# with an actor and a date. The spine RETAINS it as a row so the population does not
# silently shrink when the model leaves the catalog, and it is deliberately OUT of
# `funnel.total` (`population_rows == total + decommissioned`, asserted by the spine).
#
# WHY THIS NEEDS ITS OWN AXIS AND NOT A `continue`. A tombstone carries
# `gate_verdict="not_evaluated"` and `approved` False-or-None, so any rule in
# `DenyPolicyRule` selects it -- and would attribute the denial to "no recorded approval"
# when the truth is "we retired it on purpose, months ago". That conflates two populations
# with opposite meanings inside one `models_denied` count, and it inflates the apparent
# blast radius, which is the one number a reviewer anchors on.
#
# BUT DROPPING THEM ALL IS ALSO WRONG, and this is the part that decides the design. The
# spine's new top-arm `blocking_reason` is "DECOMMISSIONED BUT STILL IN PRODUCTION USE" --
# a retirement nobody enforced. That intersection is the single strongest enforcement case
# available: a recorded human decision to retire, measured live traffic contradicting it,
# and no control in between. Excluding it to keep the deny set small would delete the best
# argument for the whole stage.
#
# So tombstones are PARTITIONED, not filtered, and the partition is driven by TWO
# tri-state fields. Both are read independently and either can be null, so there are five
# outcomes and three of them are not "deny" or "don't deny" but "we cannot tell".


class RetirementDisposition(str, Enum):
    """What a row's retirement state means for the plan. Five outcomes, three tri-state."""

    #: `decommissioned is True` AND `in_use is True`. DENIED, under its own reason. The
    #: strongest enforcement case on the surface.
    DENY_STILL_IN_USE = "deny_still_in_use"

    #: `decommissioned is True` AND `in_use is False`. Retired and nobody calls it, so
    #: there is nothing to prevent. Excluded from the deny set and COUNTED.
    EXCLUDED_NOT_IN_USE = "excluded_not_in_use"

    #: `decommissioned is True` AND `in_use is None`. Retired, and whether anyone still
    #: calls it is UNKNOWN. Excluded -- but this is the one exclusion that could be hiding
    #: a live breach, so it is counted separately and marks the plan incomplete.
    EXCLUDED_USE_UNKNOWN = "excluded_use_unknown"

    #: `decommissioned is None`. The decision store did not answer, so whether this row is
    #: a tombstone at all is UNKNOWN. The stated rule still applies on its own measured
    #: evidence, but the ATTRIBUTION may be wrong, so the row is flagged and the plan is
    #: incomplete.
    RETIREMENT_UNKNOWN = "retirement_unknown"

    #: `decommissioned is False`. A live candidate. The stated rule applies normally.
    NOT_RETIRED = "not_retired"


def retirement_disposition(
    decommissioned: Optional[bool], in_use: Optional[bool]
) -> RetirementDisposition:
    """Two tri-state reads -> one disposition. `is True` / `is False`, never truthiness.

    THE TRUTHINESS BUG THIS EXISTS TO PREVENT, in both directions. `decommissioned` is
    tri-state and `None` means the decision store did not answer. Treating `None` as False
    would quietly put un-checked models in the deny set; treating it as True would quietly
    remove them. Either is a fabrication, and the second is worse because it is invisible --
    a model vanishes from the blast radius with no row to notice.

    `in_use` is tri-state for the same reason, and the same rule applies: a tombstone whose
    usage could not be read is NOT "retired and quiet". It is the one case that might be a
    live, unenforced breach, so it gets its own member rather than being folded into either
    neighbour.
    """
    if decommissioned is None:
        return RetirementDisposition.RETIREMENT_UNKNOWN
    if decommissioned is False:
        return RetirementDisposition.NOT_RETIRED
    # decommissioned is True from here.
    if in_use is True:
        return RetirementDisposition.DENY_STILL_IN_USE
    if in_use is False:
        return RetirementDisposition.EXCLUDED_NOT_IN_USE
    return RetirementDisposition.EXCLUDED_USE_UNKNOWN


class SelectedBy(str, Enum):
    """Which arm selected a denied model. Kept at ROW level so the two never conflate."""

    #: The `rule` query parameter's criterion.
    RULE = "rule"

    #: `decommissioned is True` and `in_use is True`. UNCONDITIONAL -- it fires under every
    #: rule, including the narrow default.
    #:
    #: WHY IT OVERRIDES THE RULE RATHER THAN OBEYING IT. A retirement is a recorded
    #: governance DECISION, with an actor and a date, in the decision store. That is
    #: strictly stronger evidence than any evaluation verdict, so a rule about evaluation
    #: evidence has no business suppressing it. And it fires only when BOTH limbs are
    #: measured True, so it can never deny on an unread field. The consequence for
    #: reviewability -- that the deny set is a UNION and `rule` alone does not describe it
    #: -- is published in `selection_describe`, not left to be discovered.
    ENFORCED_RETIREMENT = "enforced_retirement"


RULE_DESCRIBE: Dict[str, str] = {
    DenyPolicyRule.GATE_VERDICT_FAIL.value: (
        "Deny a model whose evaluation gate verdict is an explicit 'fail'. A model that is "
        "'undecidable' or 'not_evaluated' is NOT denied by this rule: those are absences "
        "of evidence, not adverse findings, and denying on them would make the rule fire "
        "hardest where least is known."
    ),
    DenyPolicyRule.NO_RECORDED_APPROVAL.value: (
        "Deny a model for which the approval store answered and holds no approval. A model "
        "whose approval state could not be read is NOT denied -- it is reported as "
        "undecidable, because 'we could not check' and 'nobody approved it' are opposite "
        "findings that would otherwise produce the same denial."
    ),
    DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value: (
        "Deny a model that has no recorded approval OR an explicit failing gate verdict. "
        "The union of the other two rules, and the widest blast radius of the three."
    ),
}


# ═══════════════════════════════ FOUNDATION-MODEL ARN ═══════════════════════════════

#: Characters a Bedrock foundation-model id may contain. Used to REJECT, not to match:
#: anything outside this set means the value is not a model id this module is willing to
#: render into a Deny. The fail-safe branch is rejection, so a permissive pattern is the
#: dangerous mistake here, not a strict one.
#:
#: A WILDCARD IS BLOCKED TWICE, BY TWO INDEPENDENT GUARDS, AND EACH IS SUFFICIENT ALONE.
#: Stated here because the measurement is counter-intuitive and was got wrong once in this
#: file. Mutation-proven 2026-11-03, three runs:
#:
#:   remove the explicit `"*" in mid` check   -> gate stays GREEN (this class catches it)
#:   widen this class to admit `*`            -> gate stays GREEN (the check catches it)
#:   remove BOTH                              -> gate goes RED
#:
#: So neither mutation alone can be used to argue the gate works, and an earlier comment
#: here claiming this class was "the line that stops a wildcard" was half the truth. The
#: redundancy is deliberate and load-bearing: this is the one rejection in
#: `foundation_model_arn` that fails OPEN if it is missed, so it gets two locks. Do not
#: delete either on the grounds that the other covers it -- that is exactly the reasoning
#: that would remove both over two commits.
_FM_ID_CHARS = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")


def foundation_model_arn(canonical_model_id: Optional[str]) -> Optional[str]:
    """A canonical model id -> the foundation-model ARN a Deny would name, or None.

    `None` means THIS MODEL CANNOT BE EXPRESSED AS A FOUNDATION-MODEL ARN, and the caller
    must surface it as not-covered rather than dropping it. Silently dropping an
    unrenderable id is how a plan comes to claim it denies a model it does not deny.

    The rejections, each of which is a real shape seen on this estate's invocation records
    or a real hazard:

      *  A value containing `*`. A wildcard in the resource would make the Deny cover every
         model matching the pattern instead of the one measured -- the only rejection here
         that would fail OPEN and wide rather than closed and narrow, which is why it is
         guarded TWICE (here and by `_FM_ID_CHARS`, each sufficient alone; see that
         constant's comment for the mutation evidence).
      *  A value containing `/`. A custom-model or provisioned-throughput ARN tail keeps a
         path segment, and those are not foundation models -- a different resource type
         needing a different ARN form.
      *  A value with no `.` separator. A foundation-model id is `<provider>.<model>`;
         something with no provider is a placeholder (`unknown`), a masked value
         (`************`) or a display name, none of which IAM would match.
      *  Anything outside `_FM_ID_CHARS`, including whitespace -- which would also forge a
         second line if the value ever reached a log.

    The `:version` suffix is PRESERVED. `amazon.titan-embed-text-v2:0` is the real id and
    the ARN carries it; truncating at the last `:` would leave `0` and the Deny would
    match nothing (the same bug `core.model_id` records having found in four copies of the
    id reduction).
    """
    if not canonical_model_id:
        return None
    mid = canonical_model_id.strip()
    if not mid:
        return None
    if "*" in mid or "/" in mid:
        return None
    if "." not in mid:
        return None
    if not _FM_ID_CHARS.match(mid):
        return None
    return f"arn:{MODEL_DENY_PARTITION}:bedrock:{MODEL_DENY_REGION}::foundation-model/{mid}"


#: IAM's limit on the TOTAL inline policy size for a ROLE, in characters.
#:
#: VERIFIED AGAINST THE AWS DOCS 2026-11-13, not recalled: "Role policy size can't exceed
#: 10,240 characters" (IAM and AWS STS quotas, `reference_iam-quotas.html`). Two details
#: from that page change how this is measured:
#:   · **IAM does not count white space.** So the size that matters is the MINIFIED
#:     document, which is what `deny_policy_budget` measures. Measuring the pretty-printed
#:     form would over-report and refuse writes that would have succeeded.
#:   · The limit is the SUM of all inline policies on the role, not this one document. So
#:     this budget is a CEILING, never a guarantee: a role already carrying other inline
#:     policies has less room than this reports. Stated in the note rather than silently
#:     assumed away.
#: Separate and smaller limits exist for other shapes -- 6,144 for a customer-managed
#: policy, 5,120 for an SCP (see `ScpBudget`) -- so this constant must not be reused for
#: them.
IAM_ROLE_INLINE_POLICY_LIMIT_CHARS = 10_240


class DenyPolicyBudget(BaseModel):
    """How close the rendered deny document is to IAM's role-policy size limit.

    PUBLISHED RATHER THAN CHECKED AT WRITE TIME, for the reason `ScpBudget` already gives
    about the SCP path: a control that fails at the moment it is succeeding is the worst
    failure mode available. This path had NO budget at all until 2026-11-13 while the SCP
    path had one, which is the inversion worth noting -- **the IAM path is the one that has
    actually run**, writing `AvaModelGovernanceDeny` to nine roles.

    MEASURED ON THE LIVE CATALOG 2026-11-13, by driving both rules:
      · `gate_verdict_fail`          1 of 133 denied -> **304** chars, 9,936 spare
      · `no_approval_or_gate_fail` 131 of 133 denied -> **8,872** chars, **1,368 spare**
    So the widest rule already consumes **86.6%** of the limit, and at ~66 chars per
    JSON-encoded model ARN the ceiling is roughly **20 more models**. The catalog moved
    between 133 and 136 within one day, so this is a live risk rather than a theoretical
    one -- and the failure lands on `iam:PutRolePolicy` AFTER an operator confirms.

    `would_exceed` is the field to read before confirming. It is a measured boolean rather
    than a nullable one because the document is in hand: if `policy_document` rendered, its
    size is known exactly, so there is no unmeasured state to represent here. That is the
    opposite of `ScpBudget`'s sibling `can_take_effect`, which IS three-state because it
    depends on an Organizations read that can fail.
    """

    size_chars: int = Field(
        ..., description="Minified length, which is what IAM counts (it ignores whitespace)."
    )
    size_limit_chars: int = Field(default=IAM_ROLE_INLINE_POLICY_LIMIT_CHARS)
    would_exceed: bool = Field(
        ...,
        description=(
            "True if this document alone exceeds the limit. READ THIS BEFORE AN APPLY: a "
            "true here means `iam:PutRolePolicy` will fail, and it will fail after the "
            "operator has confirmed."
        ),
    )
    headroom_chars: int = Field(..., description="limit - size. Negative when exceeded.")
    entries: int = Field(..., description="Model ARNs in the Resource list.")
    chars_per_entry_measured: Optional[int] = Field(
        default=None,
        description=(
            "Measured cost of one ARN, from this document. null when `entries` is 0 or 1, "
            "because a per-entry cost cannot be derived from a single sample without "
            "attributing the JSON scaffolding to it."
        ),
    )
    entries_max_estimate: Optional[int] = Field(
        default=None,
        description=(
            "How many ARNs would fit, estimated from `chars_per_entry_measured`. An "
            "ESTIMATE and labelled as one: ARN lengths differ per model id, so the true "
            "ceiling depends on which models are selected, not just how many. null "
            "whenever the per-entry cost is null."
        ),
    )
    note: str


def deny_policy_document(canonical_model_ids: Sequence[str]) -> Optional[dict]:
    """The exact IAM policy document a Deny WOULD attach, or None when there is nothing.

    `None` for an empty resource list, rather than a document with `Resource: []` or
    `Resource: "*"`. Both of those are hazards worth naming: an empty `Resource` array is
    rejected by IAM, and `"*"` would deny EVERY model -- the single worst document this
    function could emit, and the one a careless "default to wildcard" would produce.

    Ids that cannot be rendered are EXCLUDED here and reported by the caller via
    `undenyable_models`. This function does not report them because it returns a document,
    and a document is the wrong place to record what it could not cover.

    The output is sorted and deduplicated so the same estate renders the same bytes, which
    is what makes `plan_idempotency_key` deterministic.
    """
    arns = sorted({a for a in (foundation_model_arn(m) for m in canonical_model_ids) if a})
    if not arns:
        return None
    return {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "AvaModelGovernanceDenyUnapprovedModelInvocation",
                "Effect": "Deny",
                "Action": list(MODEL_DENY_ACTIONS),
                "Resource": arns,
            }
        ],
    }


# ══════════════════════════════════════════════════════════════════════════════════════════
# PROVENANCE AND STATUS NOTE, added 2026-11-13 — READ THIS BEFORE WIRING ANY OF THE THREE
# ALLOWLIST SYMBOLS BELOW (`AllowlistExposure`, `allowlist_exposure`,
# `allowlist_policy_document`).
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# THEY ARE PLAN-ONLY AND CURRENTLY UNGATED. Verified by grep at the time of writing: nothing
# under `src/` calls any of them — no route, no service. They render a document; no refusal
# stands between that document and an operator.
#
# THE TWO REFUSALS THAT BELONG HERE ARE NOT YET IN THE TREE:
# `ALLOWLIST_WOULD_DENY_MODELS_IN_USE` and `ALLOWLIST_EXPOSURE_UNMEASURED`. Do not wire a
# caller until they land.
#
# WHY THAT MATTERS MORE THAN IT SOUNDS. An allowlist is `Deny` + `NotResource:[approved]` —
# it denies everything unnamed. Measured on this account 2026-11-13: **136 models, 2
# approved, 11 in use, and 9 IN USE AND NOT APPROVED.** Attaching an allowlist today would
# deny nine models currently serving production traffic.
#
# **THE RISK INVERTS BETWEEN THE TWO SHAPES, SO THEY MUST NOT SHARE A REFUSAL SET.** The
# denylist (`build_deny_policy_document` above, and the SCP arm) fails OPEN — a bad read
# under-enforces. The allowlist fails CLOSED — a bad read causes an outage. A refusal set
# tuned for one is wrong for the other, which is why `safe_to_attach` is three-state and
# `None` means do-not-attach rather than probably-fine.
#
# HOW THIS CODE CAME TO BE IN `e97c6bbf`, recorded because the mechanism is a trap and not a
# one-off. That commit is mine and its message describes a canary subset and a measured
# `attached` flag; it says nothing about an allowlist. These ~180 lines were a peer session's
# UNCOMMITTED work in this same file, and my `git add <explicit path>` staged the file —
# every hunk in it, not the hunks I wrote. My pre-commit fingerprint compared
# `git status --short | md5sum` before and after, which detects a file CHANGING and cannot
# detect a file containing someone else's edits. **Path-based staging cannot separate two
# authors' work in one file; only `git add -p` or a staged-content diff can.**
#
# Three guards in the code below are load-bearing and were nearly reviewed as mine:
#   1. `allowlist_policy_document([])` returns None, never a document — an empty allowlist
#      is `NotResource: []`, which denies every model on the account, so "we have approved
#      nothing yet" and "deny everything" must not be the same bytes;
#   2. `safe_to_attach` is three-state and one unmeasured row yields None;
#   3. `approved is True`, never truthiness — the spine uses None for an unanswered read,
#      and `if row.get("approved")` treats that as unapproved, which on an allowlist means
#      DENY IT.


class AllowlistExposure(BaseModel):
    """Who an allowlist WOULD deny, and whether it is safe to attach at all.

    THE HEADLINE IS `in_use_unapproved`, not the counts above it. An allowlist denies
    everything outside the approved set, so any model that is BOTH in use and unapproved is
    a production call this policy would break. Measured on this account 2026-11-13: **9**.

    `safe_to_attach` is THREE-STATE and the null is the point, for exactly the reason the
    sibling SCP panel's `can_take_effect` is three-state: an approval read that did not
    answer must not render as "safe". A boolean here would make an unmeasured estate
    indistinguishable from a clear one -- and because this shape fails CLOSED, that
    particular confusion ends in an outage rather than in under-enforcement.
    """

    approved: Optional[int] = Field(
        default=None, description="Models with a recorded approval. null if the read failed."
    )
    in_use: Optional[int] = Field(
        default=None, description="Models with measured invocations. null if the read failed."
    )
    in_use_unapproved: Optional[int] = Field(
        default=None,
        description=(
            "THE BLOCKER. In use AND not approved -- production calls this policy would "
            "deny. null unless BOTH reads answered, because it is a conjunction."
        ),
    )
    in_use_unapproved_models: List[str] = Field(
        default_factory=list,
        description="The ids, so the operator can approve them rather than guess which.",
    )
    unmeasured: int = Field(
        default=0,
        description=(
            "Rows whose approval state is unknown. Each is a model this policy might deny "
            "without anyone having decided to, so they block as surely as a known one."
        ),
    )
    safe_to_attach: Optional[bool] = Field(
        default=None,
        description=(
            "True only when every in-use model is approved AND nothing is unmeasured. "
            "null when a read did not answer -- NEVER collapse null to False or True."
        ),
    )
    note: str = ""


def allowlist_exposure(
    rows: Sequence[Mapping[str, object]],
) -> AllowlistExposure:
    """What an allowlist would break, from the onboarding spine's rows. Pure.

    Takes the spine rows rather than pre-counted totals so the model IDS can be named: an
    operator told "9 models would be denied" has to go and find them, and a surface that
    makes someone reconstruct its own finding is most of the way to being ignored.

    `approved`/`in_use` are read as explicit `True`, never truthiness, because this spine
    uses `None` for "the read did not answer" and `if row.get('approved')` would silently
    treat that as unapproved -- which on an allowlist means "deny it".
    """
    approved = sum(1 for r in rows if r.get("approved") is True)
    in_use = sum(1 for r in rows if r.get("in_use") is True)
    unmeasured = sum(
        1 for r in rows if r.get("approved") is None or r.get("in_use") is None
    )
    blockers = sorted(
        str(r.get("model_id"))
        for r in rows
        if r.get("in_use") is True and r.get("approved") is not True
    )
    if unmeasured:
        # A single unmeasured row is enough to withhold the verdict. On a fail-closed
        # shape, "we could not tell" and "it is fine" must never render the same.
        return AllowlistExposure(
            approved=approved,
            in_use=in_use,
            in_use_unapproved=None,
            in_use_unapproved_models=blockers,
            unmeasured=unmeasured,
            safe_to_attach=None,
            note=(
                f"{unmeasured} row(s) have an unmeasured approval or usage state, so "
                "whether an allowlist is safe is UNKNOWN rather than false. An allowlist "
                "denies everything it does not name, so an unmeasured row is a model this "
                "policy might deny without anyone deciding to."
            ),
        )
    safe = len(blockers) == 0
    return AllowlistExposure(
        approved=approved,
        in_use=in_use,
        in_use_unapproved=len(blockers),
        in_use_unapproved_models=blockers,
        unmeasured=0,
        safe_to_attach=safe,
        note=(
            f"{approved} of {len(rows)} model(s) approved. An allowlist denies the other "
            f"{len(rows) - approved}. "
            + (
                "Every model in use is approved, so attaching this would deny no "
                "production traffic."
                if safe
                else f"{len(blockers)} model(s) are IN USE and NOT approved, so attaching "
                "this would deny live production calls. Approve them, or stop using them, "
                "before this control can be applied."
            )
        ),
    )


def allowlist_policy_document(approved_model_ids: Sequence[str]) -> Optional[dict]:
    """The ALLOWLIST shape: deny every model EXCEPT the approved ones, via `NotResource`.

    ── WHY THIS SHAPE EXISTS, AND WHY IT IS NOT A DROP-IN REPLACEMENT ──────────────────
    The denylist (`deny_policy_document`) grows with the CATALOG, which AWS controls. This
    grows with APPROVALS, which we control. Measured 2026-11-13: the denylist stands at
    9,110 of IAM's 10,240 characters (89%), ~17 models from unwritable, on a catalog that
    moved 133 -> 136 within an hour. So the denylist has a known expiry and this does not.

    **BUT THE RISK INVERTS WITH THE SHAPE, AND THAT IS THE WHOLE REASON THIS IS PLAN-ONLY.**
      · A denylist built from an INCOMPLETE read fails OPEN -- it denies fewer models than
        intended. Wrong, but not an outage.
      · An allowlist built from an incomplete read fails CLOSED -- it denies MORE than
        intended, and an approval read that returns nothing denies EVERYTHING.
    The denylist's failure mode is under-enforcement; this one's is an outage. They are not
    interchangeable and must not share a refusal set.

    MEASURED ON THIS ACCOUNT, which is why nothing here is applicable yet: 136 models, **2
    approved**, 11 in use, and **9 IN USE AND NOT APPROVED**. Attaching this today would
    deny nine models that are currently serving production traffic. Size was never the
    obstacle -- 2 approved ARNs is ~140 characters against 10,240, i.e. 1% -- so the
    denylist is near its limit and safe, while this is nowhere near its limit and dangerous.
    The byte budget was pointing at the wrong risk.

    `None` for an empty approved list, and that default is load-bearing: an allowlist with
    nothing approved is `Deny` + `NotResource: []`, which denies every model on the
    account. Returning a document there would make "we have not approved anything yet" and
    "deny everything" the same bytes. `allowlist_exposure` is the function that says who
    would be hit; this one only renders, and renders nothing rather than renders a total
    outage.
    """
    arns = sorted({a for a in (foundation_model_arn(m) for m in approved_model_ids) if a})
    if not arns:
        return None
    return {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "AvaModelGovernanceAllowOnlyApprovedModelInvocation",
                "Effect": "Deny",
                "Action": list(MODEL_DENY_ACTIONS),
                # NotResource, not Resource. Everything outside this list is denied.
                "NotResource": arns,
            }
        ],
    }


def deny_policy_budget(document: Optional[dict]) -> Optional[DenyPolicyBudget]:
    """Size the rendered deny document against IAM's role-policy limit.

    Pure, so it can be graded directly rather than only through the route. `None` in gives
    `None` out: an unrendered document has no size, and reporting `0` would read as "tiny,
    plenty of room" for the case where there is no document at all.

    MINIFIED on purpose. IAM does not count whitespace (verified against
    `reference_iam-quotas.html`, 2026-11-13), so the pretty-printed length would
    over-report and could refuse an apply that would in fact have succeeded.
    """
    if document is None:
        return None
    size = len(json.dumps(document, separators=(",", ":")))
    entries = len(document.get("Statement", [{}])[0].get("Resource", []) or [])
    # SCAFFOLDING FIRST, so the per-entry cost is the marginal cost of one ARN rather than
    # the average including fixed overhead. With 0 or 1 entries there is no second sample
    # to subtract against, so both derived fields stay null instead of being invented from
    # one data point -- the same rule this module applies to every other measurement.
    per_entry: Optional[int] = None
    max_entries: Optional[int] = None
    if entries > 1:
        empty = dict(document)
        stmt = dict(empty["Statement"][0])
        stmt["Resource"] = []
        empty["Statement"] = [stmt]
        scaffold = len(json.dumps(empty, separators=(",", ":")))
        per_entry = max(1, round((size - scaffold) / entries))
        max_entries = max(0, (IAM_ROLE_INLINE_POLICY_LIMIT_CHARS - scaffold) // per_entry)
    would_exceed = size > IAM_ROLE_INLINE_POLICY_LIMIT_CHARS
    headroom = IAM_ROLE_INLINE_POLICY_LIMIT_CHARS - size
    if would_exceed:
        note = (
            f"This document is {size} characters against IAM's "
            f"{IAM_ROLE_INLINE_POLICY_LIMIT_CHARS}-character role-policy limit, so "
            "iam:PutRolePolicy WILL FAIL. Narrow the rule or split the policy; do not "
            "confirm an apply against this plan."
        )
    else:
        note = (
            f"{size} of {IAM_ROLE_INLINE_POLICY_LIMIT_CHARS} characters "
            f"({round(100 * size / IAM_ROLE_INLINE_POLICY_LIMIT_CHARS)}%), "
            f"{headroom} spare"
            + (
                f" -- about {max_entries - entries} more model(s) at the measured "
                f"{per_entry} characters each."
                if max_entries is not None
                else "."
            )
            + " THIS IS A CEILING, NOT A GUARANTEE: the 10,240 limit is the SUM of all"
            " inline policies on the role, so a role already carrying others has less"
            " room than this reports. IAM ignores whitespace, so this is the minified"
            " length, which is what it counts."
        )
    return DenyPolicyBudget(
        size_chars=size,
        would_exceed=would_exceed,
        headroom_chars=headroom,
        entries=entries,
        chars_per_entry_measured=per_entry,
        entries_max_estimate=max_entries,
        note=note,
    )


def undenyable_models(canonical_model_ids: Sequence[str]) -> List[str]:
    """The ids `deny_policy_document` could NOT render, sorted and deduplicated.

    The counterpart to the document: everything the plan selected for denial that the
    document does not actually cover. A plan that reported only the document would be
    overstating itself by exactly this list.
    """
    return sorted({m for m in canonical_model_ids if m and not foundation_model_arn(m)})


# ═══════════════════════════ WHO MUST NEVER BE DENIED ═══════════════════════════

#: Role-NAME prefixes that must never receive a model Deny, mapped to why.
#:
#: These are not a style preference. Each one, if denied, breaks the control plane's
#: ability to observe or to undo -- and the eval-bearing entries are worse than that: they
#: make the control SELF-SEALING.
#:
#: NAME MATCHING IS A FLOOR AND THIS SET IS KNOWN INCOMPLETE. See
#: `INVOKE_CAPABILITY_CENSUS` below for the measurement -- deliberately NOT restated here,
#: because a gate on that number was already made unfailable once by a second copy of it.
#: Whether a role can run an evaluation is a property of its POLICY DOCUMENT
#: (`bedrock:CreateEvaluationJob`), not of its name, and two of the three biggest
#: eval-bearing roles on this account carry no marker any prefix rule could match. They are
#: listed below BY MEASURED NAME, with provenance, because a wrong exclusion is cheap and a
#: missed one deadlocks the loop -- but the durable fix is to read each candidate role's
#: policies before targeting it, recorded as an open item in
#: `docs/ava-govern-model-enforcement-design.md`.
NEVER_DENY_ROLE_PREFIXES: Dict[str, str] = {
    # AVA's own role family.
    #
    # CORRECTED 2026-11-03. This entry used to say it protected `AVAGovernTaskRole`, named
    # in `docs/ava-govern-iam-permissions.md`. That role DOES NOT EXIST in the live
    # account: a paginated `list_roles` over 360 roles returns only
    # AVABedrockInvocationLoggingRole, AVAGovernEvalAutomationRole,
    # AVAGovernEvalSchedulerRole, AVAGovernModelEvalRole and 12 AvaAgentRuntime-*. So this
    # prefix currently protects the three AVAGovern* roles that do exist, and the
    # control-plane identity it was WRITTEN for is not a role at all -- see
    # `GovernModelEnforcementService._own_role_name`.
    "AVAGovern": (
        "AVA's own role family. Denying bedrock:InvokeModel here blinds the control plane "
        "-- including the surface an operator would use to see and undo the Deny. A "
        "rollback that needs the credential you just denied is not a rollback."
    ),
    # The evaluation probe role, provisioned by scripts/create-model-eval-role.py and
    # named at infrastructure/iam/ava-govern-role.yaml:1572. Measured 2026-11-03: 4,559
    # invocations in 30 days across 7 distinct models, which is the eval fan-out.
    "AVAGovernModelEval": (
        "The evaluation probe role. Denying it makes the control SELF-SEALING: a model "
        "denied for having no passing gate verdict could never acquire one, because the "
        "only path to a verdict is an evaluation this role runs. The deadlock is "
        "permanent and is not visible from the Deny itself."
    ),
    # MEASURED 2026-11-03, read-only IAM, and the reason this dict is not just the AVA
    # prefixes. 9,563 invocations in 30 days (47% of all traffic, the largest single
    # consumer). Carries `AmazonBedrockFullAccess` plus INLINE `model-eval-automation` and
    # `hallucination-eval-permissions`: it is eval-bearing, and nothing in its name says
    # so. Its trust policy is an UNCONDITIONED `lambda.amazonaws.com`, so any Lambda in
    # the account can assume it -- which also makes it the widest blast radius here.
    "ai-trust-platform-api-lambda-role": (
        "MEASURED eval-bearing: holds AmazonBedrockFullAccess plus inline "
        "model-eval-automation and hallucination-eval-permissions, and was the largest "
        "single invoker over 30 days (9,563 invocations, 47% of traffic). Denying it is "
        "SELF-SEALING for the same reason the probe role is, and its name carries no "
        "marker that would have revealed it."
    ),
    # MEASURED 2026-11-03. 5,368 invocations (26%). Role description reads verbatim
    # "Bedrock IAM role created for Model Evaluation", trust conditioned to
    # `bedrock:...:evaluation-job/*`. It is the SOLE source of the bare-id modelId shape
    # on this account.
    "Amazon-Bedrock-IAM-Role-": (
        "MEASURED eval-bearing: its own IAM description is 'Bedrock IAM role created for "
        "Model Evaluation' and its trust policy is scoped to evaluation-job/*. 5,368 "
        "invocations over 30 days (26% of traffic). Same SELF-SEALING hazard as the probe "
        "role."
    ),
}

#: THE INVOKE-CAPABILITY CENSUS, STATED ONCE. Two separate claims on this surface depend
#: on it -- the never-deny set's incompleteness and the principal floor's ceiling -- and
#: until 2026-11-03 each carried its own hand-typed copy of the numbers.
#:
#: That duplication was caught by a MUTATION, not by review, and the way it failed is the
#: reason this constant exists: the gate asserting the ceiling was published did a
#: substring match for "124", and changing the ceiling text's own "124" left the gate GREEN
#: because the SIBLING string still contained it. A restated fact makes its own gate
#: unfailable. So: import this, never retype it.
INVOKE_CAPABILITY_CENSUS = (
    "Measured 2026-11-03 against the live account via paginated "
    "iam:GetAccountAuthorizationDetails: 124 of 360 roles hold an Allow covering "
    "bedrock:InvokeModel, and only 17 of them invoked anything in the 30-day window - so "
    "roughly 107 roles carry LATENT invoke capability that no traffic-derived or "
    "fleet-derived list can reach."
)

#: What the name-based set above cannot see, published so the gap is not inferred from its
#: absence.
#:
#: DELIBERATELY DOES NOT EMBED `INVOKE_CAPABILITY_CENSUS`. An earlier version did, and
#: because the principal-discovery method string appends BOTH, the census ended up in the
#: rendered response TWICE -- which kept the gate on it green even after the direct copy
#: was deleted. One fact, one source, and ALSO one occurrence in any given output: each
#: consumer appends the census itself, exactly once. `test_the_census_appears_exactly_once
#: _in_the_published_method` enforces the second half.
NEVER_DENY_COMPLETENESS_NOTE = (
    "The never-deny set matches on role NAME, and eval-bearing is a property of a role's "
    "POLICY (bedrock:CreateEvaluationJob), not its name, so treat that set as a floor too."
)


class PrincipalExclusionReason(str, Enum):
    """Why a DISCOVERED principal is not in the plan. Every member is a positive finding.

    A principal excluded for any of these reasons is still REPORTED. Dropping it would
    make the affected list look smaller than the discovery actually was, and the
    difference between "we found nothing there" and "we found something and left it out"
    is the whole value of this partition.
    """

    #: Protected by `NEVER_DENY_ROLE_PREFIXES`.
    NEVER_DENY = "never_deny"

    #: An AWS default service role or service-linked role. Same reasoning the kill switch
    #: records for `ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE`: AWS hands the same role to any
    #: future resource of that kind, so a Deny on it is a trap for a later deployment
    #: rather than a contained action.
    DEFAULT_SERVICE_ROLE = "default_service_role"

    #: The role matches none of the resource patterns in the `FleetKillSwitchRolePolicy`
    #: grant AS DECLARED in the CloudFormation template, so AVA could not write an inline
    #: policy to it even if a human approved doing so. A CAPABILITY measurement, not a
    #: choice -- and the most useful of the three, because it is the set enforcement cannot
    #: reach. Note that the grant is not currently deployed at all (see
    #: `WRITE_GRANT_ROLE_PATTERNS`), so today this is a floor on reach, not a ceiling.
    OUTSIDE_WRITE_GRANT = "outside_write_grant"


def never_deny_reason(role_name: Optional[str]) -> Optional[str]:
    """Why this role must never be denied, or None.

    Longest prefix wins, so `AVAGovernModelEvalRole` gets the SELF-SEALING explanation
    rather than the generic control-plane one. An unreadable role name returns the
    control-plane reason, not None: an unidentifiable principal is excluded, because
    including one we cannot name is how the wrong role gets denied.
    """
    if not role_name or not role_name.strip():
        return NEVER_DENY_ROLE_PREFIXES["AVAGovern"]
    name = role_name.strip()
    hits = [(p, why) for p, why in NEVER_DENY_ROLE_PREFIXES.items() if name.lower().startswith(p.lower())]
    if not hits:
        return None
    return max(hits, key=lambda h: len(h[0]))[1]


# ══════════════════════════ THE DEPLOYED WRITE GRANT ══════════════════════════

#: Role-name patterns `iam:PutRolePolicy` WOULD be granted on, mirrored from the
#: `FleetKillSwitchRolePolicy` statement in
#: `infrastructure/iam/ava-govern-role.yaml:1630-1640`.
#:
#: "WOULD BE", NOT "IS", AND THE CORRECTION MATTERS. That statement lives in
#: `AVAGovernWriteActions`, a managed policy gated on `EnableWriteActions`, which defaults
#: to `false` -- and measured 2026-11-03 against the live account, a paginated
#: `iam:ListPolicies(Scope='Local')` over 143 customer-managed policies found ZERO matching
#: /ava|govern|write|control/i. So the policy is not deployed and `iam:PutRolePolicy` is
#: not granted to anything today. The practical consequence: `OUTSIDE_WRITE_GRANT` is a
#: statement about the grant AS DECLARED, and on this account EVERY role is outside the
#: grant because the grant does not exist. The plan says so rather than implying reach it
#: does not have.
#:
#: MIRRORED, NOT RE-DECIDED. The template is the canonical source; this tuple exists
#: because a backend container does not ship the CloudFormation template and must not
#: parse infrastructure at request time. The two are asserted EQUAL by
#: `tests/test_govern_model_enforcement_plan.py::test_the_write_grant_patterns_match_the_deployed_template`,
#: which renders the statement out of the YAML -- the same backend/frontend parity
#: arrangement `core.model_id.MODEL_ID_REGION_PREFIXES` uses. Change one, change both; the
#: gate fails if you do not.
#:
#: WHAT THIS SET MEANS FOR THE DESIGN. `AVAGovernTaskRole` and `AVAGovernModelEvalRole`
#: match NONE of these patterns, so the deployed grant physically cannot write a Deny onto
#: AVA's own role or its evaluation role. That resource scoping -- not any check in this
#: file -- is the load-bearing self-lockout defence. The check in this file is the second
#: layer, and it exists because the template carries ZERO `Effect: Deny` statements
#: (verified 2026-11-03: `grep -c 'Effect: Deny'` over the template returns 0), so the
#: first layer is an allow-list with no backstop: widening this Resource list to `role/*`
#: to clear some future finding would silently remove it.
WRITE_GRANT_ROLE_PATTERNS: Tuple[str, ...] = (
    "AmazonBedrockAgentCoreSDKRuntime-*",
    "AmazonBedrockAgentCoreHarness*",
    "AmazonBedrockExecutionRoleForAgents_*",
    "service-role/AmazonBedrockAgentCore*",
    "soc-agent-bedrock-role",
)


def _pattern_matches(pattern: str, role_name: str) -> bool:
    """IAM resource-ARN matching for the role segment: `*` is the only metacharacter.

    `fnmatch` is NOT used: it also treats `?`, `[` and `]` as metacharacters, which IAM
    does not, so a role name containing a literal `[` would match a pattern it does not
    actually match in IAM. Over-reporting reach is the unsafe direction here -- it would
    put a principal in the plan that the grant cannot touch.
    """
    # `[\s\S]*` rather than `.*`: without re.DOTALL a `.` does not match a newline, and a
    # value carrying one would silently fail to match a pattern IAM would match.
    body = "[\\s\\S]*".join(re.escape(part) for part in pattern.split("*"))
    return re.fullmatch(body, role_name) is not None


def within_write_grant(role_name: Optional[str]) -> bool:
    """True when the deployed grant could write an inline policy to this role.

    Compares against the role NAME, including a `path/Name` form, because that is what the
    patterns are written against. Case-SENSITIVE, unlike `_normalised_role_name` in the
    kill switch: an IAM *resource ARN* pattern match is case-sensitive even though IAM
    entity NAMES are unique without regard to case, so lower-casing here would claim reach
    the grant does not have.

    An empty or unreadable name is False -- outside the grant -- because a principal we
    cannot name is one we cannot prove is writable.
    """
    if not role_name or not role_name.strip():
        return False
    name = role_name.strip()
    tail = name.rsplit("/", 1)[-1]
    for pattern in WRITE_GRANT_ROLE_PATTERNS:
        if _pattern_matches(pattern, name) or _pattern_matches(pattern, tail):
            return True
    return False


# ═══════════════════════════════ RESPONSE MODELS ═══════════════════════════════


class DeniedModel(BaseModel):
    """One model the stated rule selects, with the evidence that selected it."""

    model_id: str = Field(..., description="Canonical id via core.model_id.canonical_model_id")
    reason: str = Field(..., description="Which measured property fired, in words")
    selected_by: str = Field(
        default=SelectedBy.RULE.value,
        description=(
            "SelectedBy value. Carried at ROW level so 'never approved' and 'retired by us "
            "and still invoked' can never be conflated inside one count."
        ),
    )
    retirement_status_unknown: bool = Field(
        default=False,
        description=(
            "True when the decision store did not answer, so whether this row is a "
            "tombstone is UNKNOWN. The denial still rests on its own measured evidence, "
            "but the REASON attributed to it may be the wrong one."
        ),
    )
    decommissioned_at: Optional[str] = None
    gate_verdict: Optional[str] = None
    approved: Optional[bool] = Field(
        default=None, description="null = the approval read did not answer. NOT False."
    )
    in_use: Optional[bool] = Field(
        default=None, description="null = the invocation read did not answer. NOT False."
    )
    invocations: Optional[int] = Field(
        default=None, description="Invocations in the spine's window; null when unread, never 0 for unread"
    )
    stage: Optional[str] = None
    resource_arn: Optional[str] = Field(
        default=None,
        description=(
            "The foundation-model ARN the Deny would name. null means this model CANNOT be "
            "expressed as one and the document does NOT cover it -- it is also listed in "
            "`undenyable`."
        ),
    )
    denied_in_production: bool = Field(
        default=False,
        description=(
            "True when this model is BOTH selected for denial and measured in use. The "
            "blast-radius row that matters: applying the plan stops live traffic."
        ),
    )


class RetiredModel(BaseModel):
    """A tombstone that is NOT in the deny set, with the evidence for leaving it out.

    Reported rather than filtered. A count of retired-and-excluded models is what lets a
    reviewer see that the deny set is the SMALLEST CORRECT one instead of wondering what
    was dropped -- and `EXCLUDED_USE_UNKNOWN` rows are the ones they most need to see,
    because an unreadable usage field is the only thing standing between them and a live
    unenforced retirement.
    """

    model_id: str
    disposition: str = Field(..., description="RetirementDisposition value")
    reason: str
    decommissioned_at: Optional[str] = None
    decommission_actor: Optional[str] = None
    decommission_reason: Optional[str] = None
    successor_model_id: Optional[str] = Field(
        default=None, description="The replacement, if one was named. null = none named."
    )


class UndecidableModel(BaseModel):
    """A model the rule could NOT judge, because the evidence it needs was not measured.

    This bucket is why a zero denial count is readable. Without it, an approval read that
    did not answer and an estate where everything is approved both render as
    `models_denied: []`.
    """

    model_id: str
    reason: str


# ═════════════════════ STOPPED-TRAFFIC DERIVATION: how many invocations ═════════════════
#
# BUILT 2026-11-09. The design's estimate row (§5) calls for the measured live-traffic cost
# of a Deny: how many invocations it WOULD have stopped, per role, over the plan's window.
#
# IT COSTS NO NEW AWS CALL. `_PRINCIPAL_QUERY` is already
# `stats count(*) as cnt by modelId, identity.arn as caller` -- the count was always in the
# response and was discarded in the row loop. These functions are the retention, and they
# are pure so the honesty rules below are testable without AWS.
#
# THE FOUR RULES, each one a measured hazard rather than a preference:
#
#   1. null MEANS NOT MEASURED AND MUST NEVER MEAN 0. A role measured at zero invocations is
#      the SAFEST role to apply to; a role whose log read failed is UNKNOWN. Collapsing them
#      inverts the meaning of the safest case, which is the single worst direction to be
#      wrong in on a blast-radius estimate.
#   2. `cnt` ARRIVES AS A STRING. Measured 2026-11-09 driving the live query in us-east-1:
#      659 rows, every `cnt` a `str` (`'8938'`). `govern_invocations_service._to_int` returns
#      **0** for None and for a non-numeric value, which is correct for a throughput total
#      and is exactly wrong here -- so this module parses its own, and an unparseable value
#      is UNKNOWN.
#   3. ONLY DENIED MODELS COUNT. A role that invoked a denied model 100 times and a cleared
#      model 5,000 times has 100 invocations stopped, not 5,100. The sum runs over the same
#      filtered set `AffectedPrincipal.models` is built from.
#   4. A FLOOR IS DISCLOSED, NOT ROUNDED OFF. Two independent causes make the true count
#      higher than the measured one, and both mean "the real number is >= this": grouped-row
#      truncation at `_START_QUERY_LIMIT`, and a row whose `modelId` cannot be canonicalised
#      (it may be one of the denied models -- measured live on 2026-11-09 as 1 of 659 rows).


def parse_invocation_count(raw: object) -> Optional[int]:
    """One `cnt` cell from a Logs Insights row -> a count, or None for NOT MEASURED.

    THE CONTRAST WITH `govern_invocations_service._to_int` IS THE POINT, and it is why this
    is not a reuse. That helper returns 0 for an absent or non-numeric value because it
    feeds a throughput total where a missing term is fairly treated as nothing. Here a 0
    means MEASURED AND IDLE -- the safest role to apply a Deny to -- so coalescing an
    unreadable cell to 0 would publish the safest possible verdict from no evidence.

    Rejected as UNKNOWN rather than coerced: None, a bool (`True` would read as 1), a
    non-numeric string, a negative value, a fractional value, NaN and the infinities. An
    invocation count is a non-negative whole number and anything else is a cell this
    function does not understand, which is a different finding from a cell that says zero.
    """
    if raw is None:
        return None
    # `bool` is a subclass of `int`, so this must precede the int arm or True becomes 1.
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw if raw >= 0 else None
    try:
        val = float(str(raw).strip())
    except (TypeError, ValueError):
        return None
    # NaN fails every comparison, so it is caught by its own inequality rather than by a
    # range check that it would silently pass.
    if val != val or val in (float("inf"), float("-inf")):
        return None
    if val < 0:
        return None
    whole = int(val)
    return whole if float(whole) == val else None


def stopped_invocations(
    per_model_counts: Optional[Mapping[str, Optional[int]]],
    denied_model_ids: Sequence[str],
    *,
    log_read_answered: bool,
    truncated: bool,
    has_unidentified_model: bool = False,
) -> Tuple[Optional[int], bool]:
    """`(invocations_stopped, is_floor)` for ONE role. `None` is UNKNOWN, never 0.

    `per_model_counts` is this role's canonical-model-id -> count mapping from the log read,
    or None when the read found no row for this role at all (which is the normal case for a
    role discovered only by the fleet enumeration).

    THE THREE-WAY SPLIT ON AN ABSENT ROLE IS THE SUBTLE PART:

      read did not answer        -> (None, False).  Nothing is known about any role.
      role absent, NOT truncated -> (0, False).     MEASURED IDLE. The read covered the whole
                                                    window and this role is not in it, so it
                                                    invoked nothing. This is a real finding
                                                    and the safest target there is.
      role absent, TRUNCATED     -> (None, False).  Absence is not evidence when rows were
                                                    dropped: the role may be in the dropped
                                                    ones. A 0 here would promote a truncated
                                                    read into the safest possible verdict.
    """
    if not log_read_answered:
        return None, False
    if per_model_counts is None:
        return (None, False) if truncated else (0, False)

    total = 0
    for model_id in set(denied_model_ids):
        if model_id not in per_model_counts:
            continue
        count = per_model_counts[model_id]
        # An unparseable cell for a model that IS in the deny set makes the role's own sum
        # unknown. Publishing the remaining terms as a floor was considered and rejected:
        # `is_floor` would then carry two unrelated meanings and a reader could not tell
        # which caveat applied.
        if count is None:
            return None, False
        total += count
    return total, bool(truncated or has_unidentified_model)


def stopped_invocations_total(
    per_role: Sequence[Tuple[Optional[int], bool]],
) -> Tuple[Optional[int], bool]:
    """`(total, is_floor)` over every target. **None if ANY target is UNKNOWN.**

    A SUM OVER A PARTIAL READ IS A FABRICATED NUMBER, and this is a blast-radius estimate --
    the worst place in the product for one. If one of five roles could not be measured, the
    honest total is not "the other four added up": that under-reports by an unknown amount
    while looking complete, and an operator sizing a Deny would read it as the whole cost.

    An empty target list totals 0, not None: a plan with no targets stops no traffic, and
    that is measured rather than unknown.
    """
    if any(value is None for value, _ in per_role):
        return None, False
    return sum(value for value, _ in per_role if value is not None), any(
        floor for _, floor in per_role
    )


class AffectedPrincipal(BaseModel):
    """One principal the plan would attach to, or deliberately would not.

    `role` is a MASKED tail (the role name), never an ARN -- the repo's masking rule covers
    API responses and log lines, not only committed files.
    """

    role: str
    role_class: str = Field(..., description="dedicated | default_service_role, via killswitch classify_execution_role")
    in_plan: bool = Field(
        ..., description="True = the Deny would be attached here. False = discovered and EXCLUDED."
    )
    exclusion_reason: Optional[str] = Field(
        default=None, description="PrincipalExclusionReason value. Set iff in_plan is False."
    )
    exclusion_detail: Optional[str] = None
    within_write_grant: bool = Field(
        ...,
        description=(
            "Whether the DEPLOYED iam:PutRolePolicy grant could reach this role at all. "
            "False means enforcement cannot reach this principal today regardless of "
            "approval."
        ),
    )
    discovered_via: str = Field(..., description="The read that found it, so the floor is auditable")
    models: List[str] = Field(
        default_factory=list,
        description="Canonical model ids this principal was observed invoking, if measured",
    )
    invocations: Optional[int] = Field(
        default=None,
        description=(
            "Measured invocations over the plan's window against the models in `models` -- "
            "i.e. the live traffic a Deny here WOULD stop. Summed from the `cnt` the "
            "principal query already returns, so it costs no extra AWS call. "
            "null means NOT MEASURED, never 0: a 0 here is MEASURED AND IDLE, which is the "
            "safest role to apply to and the opposite of unknown."
        ),
    )
    invocations_floor: bool = Field(
        default=False,
        description=(
            "True means `invocations` is a FLOOR -- the real number is >= it. Two causes: "
            "the grouped principal query truncated at the start_query cap, or this role has "
            "a row whose modelId could not be canonicalised and so may be a denied model."
        ),
    )


class ModelDenyPlanResponse(BaseModel):
    """What a model-governance Deny WOULD do. NOTHING IS ATTACHED AND NOTHING IS ENFORCED.

    The first three fields are the headline and are literal constants, not computed: there
    is no input to this surface that can make `enforced` or `attached` True, because there
    is no code that attaches. A computed False would be a field that could one day flip
    without anyone deciding it should.
    """

    # ── the headline ──────────────────────────────────────────────────────────────
    enforced: bool = Field(
        default=False,
        description="ALWAYS False. No preventive control exists; this is a plan.",
    )
    attached: Optional[bool] = Field(
        default=None,
        description=(
            "MEASURED, not assumed. True when the Deny policy is present on at least one "
            "in-plan role, False when it is definitively absent from all of them, and "
            "NULL when the IAM read failed or was partial.\n\n"
            "THIS WAS A HARDCODED `False` DESCRIBED AS 'ALWAYS False' UNTIL 2026-11-13, "
            "and it became a lie the moment a canary attach landed: `iam:GetRolePolicy` "
            "showed the Deny on `soc-agent-bedrock-role` while this surface rendered "
            "'NOTHING IS ATTACHED'. The field was never describing the account -- it was "
            "describing an assumption about the account that happened to hold.\n\n"
            "NULL RATHER THAN FALSE ON A FAILED READ. `False` means 'definitively not "
            "attached'; publishing that from a dead read tells an operator they are "
            "unprotected when they may not be, and invites a second attach."
        ),
    )
    attached_roles: List[str] = Field(
        default_factory=list,
        description=(
            "Which in-plan roles carry the policy right now. Empty when none do AND when "
            "the read failed -- read `attached` to tell those apart, and `attachment_note` "
            "for why a read was incomplete."
        ),
    )
    attachment_note: Optional[str] = Field(
        default=None,
        description="Why the attachment read is incomplete, when it is. Null when clean.",
    )
    statement: str = Field(
        ...,
        description=(
            "The prominent plain-language statement about what is and is not enforced. "
            "Selected from the measured attachment state, NOT a constant -- a fixed "
            "'nothing is attached' headline is exactly what went false on 2026-11-13."
        ),
    )

    # ── the rule ──────────────────────────────────────────────────────────────────
    rule: str = Field(..., description="DenyPolicyRule value actually applied")
    rule_describe: str
    selection_describe: str = Field(
        ...,
        description=(
            "The deny set is a UNION of the stated rule and the unconditional "
            "enforced-retirement arm, so `rule` alone does not describe it. Stated here "
            "rather than left to be discovered from the rows."
        ),
    )

    # ── the model side ────────────────────────────────────────────────────────────
    models_denied: List[DeniedModel] = Field(default_factory=list)
    models_undecidable: List[UndecidableModel] = Field(default_factory=list)
    models_denied_by_rule: Optional[int] = Field(
        default=None,
        description="Of `models_denied`, how many the stated rule selected. null when unmeasured.",
    )
    models_denied_retired_in_use: Optional[int] = Field(
        default=None,
        description=(
            "Of `models_denied`, how many are RETIRED BY US AND STILL INVOKED - a "
            "retirement nobody enforced, and the strongest enforcement case here. null "
            "when either the retirement or the invocation read did not answer, never 0."
        ),
    )
    models_retired_excluded: List[RetiredModel] = Field(
        default_factory=list,
        description=(
            "Tombstones deliberately LEFT OUT of the deny set, each with why. Reported "
            "rather than filtered, so the deny set can be seen to be the smallest correct "
            "one instead of an unexplained subset."
        ),
    )
    retirements_measured: bool = Field(
        ...,
        description=(
            "False means the decision store did not answer and EVERY row's tombstone "
            "status is UNKNOWN - so retired models may be sitting in the deny set "
            "attributed to the wrong reason."
        ),
    )
    models_total: Optional[int] = Field(
        default=None,
        description=(
            "DENOMINATOR: spine rows considered, which is the WHOLE population including "
            "tombstones - NOT the spine's `funnel.total`, which excludes them. The two "
            "differ by exactly the retired count and the response publishes both sides. "
            "null when the spine did not answer, never 0."
        ),
    )
    models_in_use_denied: Optional[int] = Field(
        default=None,
        description=(
            "How many denied models are measured IN USE -- the live-traffic blast radius. "
            "null when the invocation read did not answer, because a 0 there would read as "
            "'this plan stops no traffic' at the moment it lost the ability to tell."
        ),
    )
    models_measured: bool = Field(
        ..., description="False means the spine read failed and every model number is UNKNOWN"
    )
    undenyable: List[str] = Field(
        default_factory=list,
        description=(
            "Selected for denial but NOT expressible as a foundation-model ARN, so the "
            "document does not cover them. Listed rather than dropped."
        ),
    )

    # ── the principal side ────────────────────────────────────────────────────────
    affected_principals: Optional[List[AffectedPrincipal]] = Field(
        default=None,
        description=(
            "null means UNKNOWN -- discovery did not answer. NEVER an empty list for a "
            "failed read: `[]` would read as 'nothing would be affected', i.e. safe to "
            "apply. `[]` is reachable only from a read that answered and found nothing."
        ),
    )
    principals_measured: bool = Field(
        ..., description="False means affected_principals is null and the blast radius is UNKNOWN"
    )
    principals_unknown_reason: Optional[str] = Field(
        default=None, description="Why discovery could not answer. Set iff principals_measured is False."
    )
    principals_in_plan: Optional[int] = Field(
        default=None, description="How many discovered principals the Deny would attach to. null when UNKNOWN."
    )
    principals_excluded: Optional[int] = Field(
        default=None, description="Discovered and deliberately excluded. null when UNKNOWN."
    )
    principal_completeness: str = Field(
        ...,
        description=(
            "ALWAYS 'floor'. iam:PassRole is invisible to any call-site census, so a "
            "principal that passes an invoking role to a service is undiscoverable here."
        ),
    )
    principal_discovery_method: str = Field(
        ..., description="The exact reads behind the list, so the floor is auditable"
    )

    # ── the document ──────────────────────────────────────────────────────────────
    policy_name: str = Field(default=MODEL_DENY_POLICY_NAME)
    policy_document: Optional[dict] = Field(
        default=None,
        description=(
            "The exact document that WOULD be attached, rendered for review. null when "
            "nothing is selected. Carries no account id: foundation-model ARNs have an "
            "empty account segment."
        ),
    )
    policy_document_note: str
    budget: Optional["DenyPolicyBudget"] = Field(
        default=None,
        description=(
            "Size of the rendered document against the IAM role-policy limit. null only "
            "when `policy_document` is null, because an unrendered document has no size. "
            "READ `would_exceed` BEFORE CONFIRMING AN APPLY."
        ),
    )
    scope_note: str = Field(
        ...,
        description=(
            "Where the document's reach and the evidence's reach differ. Load-bearing: the "
            "document is region-wildcarded while the evidence is one region."
        ),
    )

    # ── apply readiness ───────────────────────────────────────────────────────────
    plan_complete: bool = Field(
        ...,
        description=(
            "False when ANY input was unmeasured -- the spine, the approval read, the "
            "invocation read, or principal discovery. An incomplete plan is not reviewable "
            "as a blast radius.\n\n"
            "MEASURED COVERAGE LIMITS DO NOT SET THIS FALSE; they go to `coverage_gaps`. "
            "The distinction is the whole point: 'I could not read it' means acting blind, "
            "while 'I read it and my reach is partial' is a known, bounded, disclosed "
            "state that `principal_completeness: floor` already publishes. Until "
            "2026-11-11 both fed this flag, which made the apply arm permanently "
            "unreachable."
        ),
    )
    plan_incomplete_reasons: List[str] = Field(default_factory=list)
    coverage_gaps: List[str] = Field(
        default_factory=list,
        description=(
            "MEASURED LIMITS ON THIS CONTROL'S REACH -- not missing inputs, and therefore "
            "NOT a reason to refuse an apply. Each entry is something fully known about "
            "the estate's shape that a role-targeted Deny cannot reach: a caller that is "
            "not an IAM role, or a control plane that runs as a non-role principal. The "
            "deny set stays CORRECT FOR WHAT IT COVERS; it simply does not cover "
            "everything, which is what `principal_completeness: floor` already says.\n\n"
            "SPLIT OUT OF `plan_incomplete_reasons` 2026-11-11, because conflating the two "
            "made this control PERMANENTLY UNAPPLIABLE. `plan_complete` is documented as "
            "False 'whenever any input was unmeasured' -- a read-failure contract -- but "
            "two branches appended measured COVERAGE facts to the same list, and one of "
            "them carried the comment 'Not an incompleteness: a measured finding, reported "
            "in the note rather than as a missing input' directly above the line that "
            "appended it. Measured live: every input answered (`models_measured` and "
            "`principals_measured` both true, zero read failures) and `plan_complete` was "
            "still False on two coverage gaps alone. A service principal invoking Bedrock "
            "is normal and permanent in a real account, so the guard could never be "
            "satisfied -- a control that can never run is not a control.\n\n"
            "These MUST still reach the reader. They are the honest limit on the blast "
            "radius, and moving them out of the blocking list would have traded a "
            "permanently-refusing control for a silently over-claiming one."
        ),
    )
    idempotency_key: Optional[str] = Field(
        default=None,
        description=(
            "Deterministic over (rule, denied ids, target roles, document). null whenever "
            "plan_complete is False -- the key is the handle an apply would key on, and an "
            "incomplete plan must not hand out one that looks ready."
        ),
    )
    never_block: List[str] = Field(
        default_factory=list,
        description="What enforcement must never block, each with the reason it is protected.",
    )

    # ── the honest-degrade triple ─────────────────────────────────────────────────
    live: bool
    source: str
    note: Optional[str] = None
    method: str


# ═══════════════════════════════ PURE DERIVATION ═══════════════════════════════

#: The statement rendered at the top of every plan. A constant, so no code path can
#: produce a plan whose headline is softer than this one.
#:
#: CORRECTED 2026-11-11, ONE CLAUSE ONLY. The superseded text read: "NOTHING IS ATTACHED AND
#: NOTHING IS ENFORCED. This is a plan: no IAM policy, role policy, or SCP was created,
#: attached, or modified, and this deployment has no code path that can attach one. Every
#: model listed below is invocable right now." Three of its four clauses were true at every
#: call site and are carried forward verbatim. The clause "and this deployment has no code
#: path that can attach one" was false from the moment `POST /model-deny-apply` shipped
#: (`ebae48c3`) -- `apply` in the service calls `iam:PutRolePolicy` -- and it was reaching
#: the screen on three surfaces, including one that mounted the apply arm beneath it.
#: Deliberately narrowed rather than rewritten, so all five call sites stay correct.
#: CORRECTED AGAIN 2026-11-13, AND AGAIN ONE CLAUSE ONLY. The removed clause was "Every
#: model listed below is invocable right now."
#:
#: IT WAS NEVER MEASURED. The docblock above says the other clauses "were true at every call
#: site and are carried forward verbatim" -- and this one was carried with them, as an
#: assumption nobody had tested. Measured 2026-11-12/13 by attempting a real Converse call
#: per model:
#:
#:     anthropic.claude-opus-5                      ValidationException - needs an inference
#:                                                  profile, and none exists in this account
#:     anthropic.claude-3-5-sonnet-20240620-v1:0    ResourceNotFoundException
#:
#: Those were the only two models the narrow rule selected, so the sentence was false for
#: 100% of the plan it headlined. It is ALSO the most consequential clause in the constant:
#: it is the one that tells an operator the Deny would have a real effect, and it was the
#: one thing here nothing had checked.
#:
#: WHY IT IS DELETED RATHER THAN MADE CONDITIONAL. Invocability cannot be read; it can only
#: be established by ATTEMPTING an invocation, which bills and is itself a write. A plan is a
#: free read and must stay one, so this surface cannot honestly assert invocability at all.
#: What it CAN say -- and now does -- is the weaker, checkable thing: these models are in the
#: catalog and not retired. "In the catalog" and "callable" are different claims, and
#: conflating them is what produced a headline that was wrong about every row beneath it.
#:
#: The three surviving clauses are unchanged and still verbatim across all five call sites.
NOT_ENFORCED_STATEMENT = (
    "NOTHING IS ATTACHED AND NOTHING IS ENFORCED. This is a plan: no IAM policy, role "
    "policy, or SCP was created, attached, or modified. Attaching one is a separate "
    "ADMIN-only POST that refuses unless every condition is clear. Every model listed "
    "below is present in the catalog and not retired, which is NOT the same as callable: "
    "whether a Deny would stop anything depends on invocability, and that cannot be read "
    "without attempting an invocation."
)

#: The statement when the Deny IS attached to at least one in-plan role.
#:
#: ADDED 2026-11-13 because `NOT_ENFORCED_STATEMENT` was being published unconditionally and
#: went false the moment a canary attach landed. A headline that cannot describe the attached
#: state is not a headline, it is an assumption -- and this is the sentence an operator reads
#: to decide whether the control is on.
#:
#: IT DOES NOT CLAIM THE LOOP IS CLOSED. Attachment is necessary and not sufficient: the
#: reach is still a floor (per-principal, so a role created tomorrow is uncovered), and on
#: this account the denied models are not invocable, so the policy intercepts no traffic it
#: could have stopped. Both of those are stated rather than left for the reader to discover,
#: because "attached" reads as "protected" unless something says otherwise.
ATTACHED_STATEMENT = (
    "THE DENY IS ATTACHED to {n} of {total} in-plan role(s): {roles}. This is a real "
    "inline IAM policy on a real role, written through POST "
    "/govern/enforcement/model-deny-apply and verifiable with iam:GetRolePolicy. "
    "ATTACHED IS NOT THE SAME AS COMPLETE: the reach is per-principal, so a role created "
    "after this write is not covered, and a principal holding iam:DeleteRolePolicy can "
    "remove its own copy. Whether it PREVENTS anything additionally depends on the denied "
    "models being invocable at all."
)

#: The statement when the attachment read did not answer.
#:
#: A SEPARATE CONSTANT rather than a hedge appended to one of the others, because the
#: difference between "not attached" and "we could not tell" is the difference between a
#: finding and an absence of one, and a single sentence carrying both with a qualifier is
#: how the two get conflated by a reader in a hurry.
ATTACHMENT_UNKNOWN_STATEMENT = (
    "WHETHER THE DENY IS ATTACHED IS UNKNOWN. The IAM read that answers it did not "
    "complete, so this plan cannot say whether the policy is on any role. This is an "
    "absence of evidence, NOT a measurement that nothing is attached -- do not read it as "
    "'unprotected', and do not apply again on the strength of it, because a second write "
    "over an existing policy is how an idempotent control becomes two."
)

#: The statement for the arm where every `iam:PutRolePolicy` call FAILED.
#:
#: A SECOND CONSTANT RATHER THAN A REUSE, added 2026-11-11. That arm was publishing
#: `NOT_ENFORCED_STATEMENT`, whose second clause is "This is a plan" -- and a response
#: produced after the write was attempted and errored on every role is not a plan. It is the
#: one outcome where an operator most needs to know that the code path RAN, because earlier
#: roles in a partial run can already carry the policy. The shared constant could not say
#: that without becoming false on the four sites that really are plans.
#:
#: Still opens with the same unsoftened headline, which is the property that matters: when
#: `written == 0` nothing is attached by this run, whatever happened on the way there.
#: The same invocability clause was corrected here 2026-11-13 for the same reason: it was
#: never measured, and it was false for both models the narrow rule selected. Kept in step
#: with `NOT_ENFORCED_STATEMENT` deliberately -- these two constants exist to stop any code
#: path publishing a softer headline than the other, so a claim corrected in one and left in
#: the other would reintroduce the defect on the arm an operator reads AFTER a failed write.
WRITE_ATTEMPTED_NONE_WRITTEN_STATEMENT = (
    "NOTHING IS ATTACHED AND NOTHING IS ENFORCED. This is NOT a plan and NOT a refusal: "
    "iam:PutRolePolicy was attempted and every call failed, so no role carries the Deny "
    "from this run. See each outcome for its error code. Every model in this plan is "
    "present in the catalog and not retired, which is NOT the same as callable."
)


def rule_selects(
    rule: str,
    gate_verdict: Optional[str],
    approved: Optional[bool],
) -> Tuple[bool, Optional[str], Optional[str]]:
    """`(selected, reason, undecidable_reason)` for ONE model under ONE rule.

    Exactly one of `reason` / `undecidable_reason` is non-None. The three-way return is
    the point: a model is selected, or it is cleared, or THE RULE COULD NOT JUDGE IT -- and
    collapsing the third case into either of the first two is the fabrication this function
    exists to prevent. A rule that returned a bare bool would have to pick, and both
    choices are wrong: False publishes "this model is fine", True denies on no evidence.
    """
    gate_fails = gate_verdict == "fail"
    # `approved is None` is the unmeasured case. `is False` is a MEASURED absence of
    # approval -- the spine sets False only when the approval store answered
    # (govern_model_onboarding_service: `approvals.get(cid, False) if approvals_measured
    # else None`), which is what makes a denial on False defensible.
    approval_unmeasured = approved is None

    if rule == DenyPolicyRule.GATE_VERDICT_FAIL.value:
        if gate_fails:
            return True, f"gate verdict is {gate_verdict!r}", None
        return False, None, None

    if rule == DenyPolicyRule.NO_RECORDED_APPROVAL.value:
        if approval_unmeasured:
            return False, None, (
                "the approval read did not answer, so whether this model has a recorded "
                "approval is UNKNOWN -- not absent"
            )
        if approved is False:
            return True, "the approval store answered and holds no approval for this model", None
        return False, None, None

    if rule == DenyPolicyRule.NO_APPROVAL_OR_GATE_FAIL.value:
        if gate_fails:
            return True, f"gate verdict is {gate_verdict!r}", None
        if approval_unmeasured:
            return False, None, (
                "the gate verdict is not a failure and the approval read did not answer, "
                "so this model cannot be judged under this rule"
            )
        if approved is False:
            return True, "the approval store answered and holds no approval for this model", None
        return False, None, None

    raise ValueError(f"Unknown deny rule {rule!r}")


def plan_idempotency_key(
    rule: str,
    denied_model_ids: Sequence[str],
    target_roles: Sequence[str],
    policy_document: Optional[dict],
) -> str:
    """A deterministic key over everything an apply would act on.

    Same estate, same rule -> same key, so a confirm step can prove it is confirming the
    plan it was shown and a retry cannot double-apply. The inputs are SORTED before
    hashing, because the discovery reads run in a thread pool and arrive in whatever order
    they finish -- hashing them unsorted would mint a new key for an identical plan and
    defeat the purpose.

    The POLICY NAME is in the hash as well: two plans that deny the same models under the
    same rule but would write different inline policy names are different acts.
    """
    payload = json.dumps(
        {
            "v": 1,
            "rule": rule,
            "policy_name": MODEL_DENY_POLICY_NAME,
            "models": sorted(set(denied_model_ids)),
            "roles": sorted(set(target_roles)),
            "document": policy_document,
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return "mdp-" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


def exclusion_reason_for(role: str, cap: "EvalCapability") -> Optional[str]:
    """Why the write will SKIP this role, or None if it will be written.

    A PURE FUNCTION ON PURPOSE. This decision lived inline in
    `_estimate_from_plan`, where the only thing a test could reach was the source text --
    and a mutation that disabled the condition (`if cap == CAN_CREATE` -> `if False`)
    SURVIVED two source-presence gates, because the machinery was all still there and
    merely never fired. Extracted so the decision itself can be graded across all three
    capability values.

    ONLY `can_create` IS EXCLUDED. `unknown` is deliberately NOT, and that asymmetry is
    the whole judgement:

    * `can_create` is a KNOWN hazard on a KNOWN role. Denying `bedrock:InvokeModel` there
      is self-sealing -- a model denied for having no passing verdict could never acquire
      one -- so skipping it is a bounded decision that can be named in the response.
    * `unknown` means a policy read did not answer. Skipping on that would narrow the
      write on a guess while reporting success, so it keeps REFUSING the whole apply via
      `apply_refusals`. Unknown is not 'cannot'.
    """
    if cap is EvalCapability.CAN_CREATE:
        return (
            f"SKIPPED, not written: {role} can create a Bedrock evaluation job, so "
            "denying bedrock:InvokeModel here would be self-sealing — a model denied for "
            "having no passing verdict could never acquire one. It stays listed so the "
            "gap in coverage is visible rather than silent."
        )
    return None


def never_block_statements() -> List[str]:
    """What enforcement must never block, rendered for the response.

    Sourced from `NEVER_DENY_ROLE_PREFIXES` rather than re-typed, so the rendered list and
    the code that actually excludes principals cannot drift. The third entry has no role
    prefix because it is not a principal -- it is a property any future apply path must
    hold, and it belongs in the same list a reviewer reads.
    """
    out = [f"{prefix}*: {why}" for prefix, why in sorted(NEVER_DENY_ROLE_PREFIXES.items())]
    out.append(
        "The undo path: removing a Deny must never require a credential the Deny could "
        "have affected. Rollback is iam:DeleteRolePolicy, which is granted alongside "
        "iam:PutRolePolicy in the same statement and is not a bedrock action, so it "
        "survives any model Deny this plan would write."
    )
    return out

# ══════════════════════════════════════════════════════════════════════════════════════════
# THE APPLY PATH — estimate, confirm, apply. Pure logic only; the AWS calls are in the
# service. `dry_run` defaults TRUE at every layer that can write.
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# BUILT 2026-11-09, at the operator's explicit direction, against
# `docs/ava-govern-model-enforcement-design.md` §5 and §6.4 rather than from scratch — the
# whole point of `apply_plan` having existed as a raising stub is that the next author
# extends a reviewed design instead of inventing a second one.
#
# WHAT HAS NOT CHANGED. The design's §5.2 argument against a defaulted-off `apply` still
# stands and is why this is shaped the way it is: a parameter that defaults to false is a
# working write path one query-string edit away. So the write is not reachable by flipping
# one flag. It requires, in order: a plan whose `plan_complete` is true, the exact
# `idempotency_key` from a plan the caller was SHOWN, a non-trivial reason, a per-role
# `iam:PutRolePolicy` simulation that came back `allowed`, a per-role policy read proving
# the role cannot create an evaluation job, and `dry_run=False` passed explicitly. Any one
# of those missing is a REFUSAL, not a warning — §6.4.
#
# AND THE ONE THING THIS STILL DOES NOT DO: nothing here has been executed against the
# live account. The code exists and is gated; attaching a real Deny is a separate decision.


class EvalCapability(str, Enum):
    """Whether a role could create a Bedrock evaluation job.

    THE SELF-SEALING DEADLOCK THIS CLOSES — design §4.3, and it is the sharpest finding in
    that document. A model denied for "no passing gate verdict" can only acquire a verdict
    by being evaluated. If the Deny lands on a role that RUNS evaluations, the model can
    never become approved and the deny is permanent — and the deadlock is invisible from
    the Deny itself.

    `NEVER_DENY_ROLE_PREFIXES` was the floor: a NAME list. Measured, two of the three
    eval-bearing principals on the reference account carry no marker any prefix rule could
    match (`ai-trust-platform-api-lambda-role` holds inline `model-eval-automation`; the
    other's own IAM description says it was created for Model Evaluation), and together
    they were 73.6% of 30-day traffic. A name list that happens to cover today's account is
    not a control.

    Eval-bearing is a property of a role's POLICY, so this reads the policy. The three
    states are kept apart because an unreadable policy is not a safe one:

      CAN_CREATE   a statement grants bedrock:CreateEvaluationJob (or a wildcard over it).
                   REFUSE — denying here can deadlock the model permanently.
      CANNOT       every attached and inline document was read and none grants it.
      UNKNOWN      a policy read did not answer. NOT "cannot" — the whole point.
    """

    CAN_CREATE = "can_create"
    CANNOT = "cannot"
    UNKNOWN = "unknown"


#: Actions that let a principal create an evaluation job, and therefore clear a gate verdict.
#: `bedrock:*` and `*` are included because a wildcard grants it as surely as the literal.
EVAL_CREATING_ACTIONS = ("bedrock:createevaluationjob", "bedrock:*", "*")


def _statement_actions(statement: object) -> List[str]:
    """Every action string in one statement, lowercased. Tolerates both shapes.

    IAM accepts `Action` as a string OR a list, and the same for `NotAction`. A reader that
    handles only the list shape silently sees no actions on a single-action statement --
    which, for a function whose whole job is to find one specific action, means answering
    "cannot" from having not looked.
    """
    if not isinstance(statement, dict):
        return []
    raw = statement.get("Action")
    if raw is None:
        raw = statement.get("action")
    if isinstance(raw, str):
        items = [raw]
    elif isinstance(raw, (list, tuple)):
        items = [a for a in raw if isinstance(a, str)]
    else:
        items = []
    return [a.strip().lower() for a in items]


def role_eval_capability(
    policy_documents: Optional[Sequence[Optional[dict]]],
) -> EvalCapability:
    """Can this role create an evaluation job? Pure, over already-fetched documents.

    `None` for the whole sequence, or `None` for ANY single document, means a read did not
    answer and the verdict is UNKNOWN. That asymmetry is deliberate: a role with nine
    readable policies and one unreadable one could be eval-bearing through the tenth, so
    "nine said no" is not an answer.

    Only `Allow` statements are considered. A `Deny` on CreateEvaluationJob does not make a
    role eval-bearing -- it makes it less so -- and treating a Deny as a grant would refuse
    an apply for the opposite of the stated reason.
    """
    if policy_documents is None:
        return EvalCapability.UNKNOWN
    saw_unreadable = False
    for doc in policy_documents:
        if doc is None:
            saw_unreadable = True
            continue
        if not isinstance(doc, dict):
            saw_unreadable = True
            continue
        statements = doc.get("Statement") or doc.get("statement") or []
        if isinstance(statements, dict):
            statements = [statements]
        if not isinstance(statements, (list, tuple)):
            saw_unreadable = True
            continue
        for st in statements:
            if not isinstance(st, dict):
                continue
            effect = str(st.get("Effect") or st.get("effect") or "").strip().lower()
            if effect != "allow":
                continue
            for action in _statement_actions(st):
                if action in EVAL_CREATING_ACTIONS:
                    return EvalCapability.CAN_CREATE
    return EvalCapability.UNKNOWN if saw_unreadable else EvalCapability.CANNOT


class ApplyRefusal(str, Enum):
    """Why an apply was refused. Design §6.4 — these REFUSE, they do not warn.

    Every one of these is a condition under which the act could be wrong in a way the
    caller cannot see from the plan they were shown.
    """

    PLAN_INCOMPLETE = "plan_incomplete"
    IDEMPOTENCY_MISMATCH = "idempotency_mismatch"
    NO_TARGET_ROLES = "no_target_roles"
    SIMULATION_NOT_ALLOWED = "simulation_not_allowed"
    ROLE_CAN_CREATE_EVALUATION_JOB = "role_can_create_evaluation_job"
    ROLE_EVAL_CAPABILITY_UNKNOWN = "role_eval_capability_unknown"
    TARGET_IS_CALLER = "target_is_caller"
    REASON_MISSING_OR_TRIVIAL = "reason_missing_or_trivial"
    DRY_RUN_NOT_DISABLED = "dry_run_not_disabled"
    #: `only_roles` named a role that is not in the plan's writable target set. A REFUSAL
    #: rather than a skip: writing the subset that matched and dropping the rest is the
    #: partial-apply-reads-as-complete failure, and an unknown name most often means the
    #: caller is working from a stale plan.
    CANARY_ROLES_NOT_IN_PLAN = "canary_roles_not_in_plan"
    #: ADDED 2026-11-13. The rendered document exceeds IAM's 10,240-character role-policy
    #: limit, so `iam:PutRolePolicy` would fail -- and it would fail AFTER the operator
    #: confirmed, on an unknown number of roles, leaving the fleet half-denied. The plan
    #: already PUBLISHES `budget.would_exceed`; this makes it REFUSE, because "the plan
    #: told you" is weaker than "the control declined". Measured the day it was added:
    #: the widest rule stood at 9,110 of 10,240 characters (89%), ~17 models from the edge,
    #: on a catalog that grew 133 -> 136 within the hour.
    POLICY_EXCEEDS_SIZE_LIMIT = "policy_exceeds_size_limit"
    #: ADDED 2026-11-13 with the allowlist shape. An allowlist denies everything it does
    #: not name, so attaching one while any model is BOTH in use and unapproved denies
    #: live production calls. Measured on this account the day it was added: 136 models, 2
    #: approved, 11 in use, **9 in use and unapproved**. This refusal is why the allowlist
    #: ships as a plan rather than as a capability -- and it is a SEPARATE refusal from
    #: `POLICY_EXCEEDS_SIZE_LIMIT` because the two shapes fail in opposite directions: a
    #: denylist from a bad read under-enforces, an allowlist from a bad read causes an
    #: outage. A shared refusal would let one shape's safety argument cover the other's.
    ALLOWLIST_WOULD_DENY_MODELS_IN_USE = "allowlist_would_deny_models_in_use"
    #: The approval or usage read did not answer, so the allowlist's blast radius is
    #: UNKNOWN. Refused rather than treated as clear, because this shape fails CLOSED:
    #: "we could not tell" and "nothing is at risk" must never reach the same outcome.
    ALLOWLIST_EXPOSURE_UNMEASURED = "allowlist_exposure_unmeasured"


#: A reason must be a sentence a reviewer could act on, not a keystroke. The kill switch
#: already enforces a reason on arm (`govern_agent_killswitch.py`), and this matches it
#: rather than inventing a second threshold.
MIN_REASON_CHARS = 20


def reason_is_trivial(reason: Optional[str]) -> bool:
    """True when `reason` is absent, blank, too short, or a single repeated token.

    The single-token check exists because "aaaaaaaaaaaaaaaaaaaaaa" clears a length floor
    while carrying no information. Two distinct words is the bar.
    """
    if reason is None:
        return True
    text = reason.strip()
    if len(text) < MIN_REASON_CHARS:
        return True
    words = [w for w in text.split() if w.strip()]
    return len(set(w.lower() for w in words)) < 2


class ModelDenyApplyRequest(BaseModel):
    """The confirm payload. A BODY, not query parameters, so no URL can carry a write.

    `dry_run` DEFAULTS TRUE, and that default is the reason this type exists rather than
    three loose parameters: a model with a default is one place the default lives, and
    `apply_refusals` reports `dry_run_not_disabled` when it is left alone, so an omitted
    field produces a refusal with a sentence rather than a silent no-op.

    `reason` is REQUIRED by the type, not merely checked at runtime. The runtime check
    stays - it rejects a trivial reason, which a type cannot - but a missing field should
    fail at the schema boundary with a 422 rather than reaching the refusal list.
    """

    rule: str = Field(..., description="Which stated rule to apply. Same vocabulary as the plan.")
    idempotency_key: Optional[str] = Field(
        default=None,
        description=(
            "The `idempotency_key` from a plan or estimate you were SHOWN. The server "
            "recomputes the plan and refuses if it no longer matches, which is the whole "
            "purpose of the key - accepting a caller-supplied plan would make it "
            "decorative. Optional in the schema so that omitting it produces the named "
            "refusal rather than a 422 that does not explain itself."
        ),
    )
    reason: str = Field(
        ...,
        description=(
            "Why this write is being taken. At least 20 characters and two distinct "
            "words, enforced at runtime: it is the only durable record of why an "
            "identity-layer write happened."
        ),
    )
    dry_run: bool = Field(
        default=True,
        description=(
            "TRUE by default and nothing is written. Must be passed FALSE explicitly to "
            "attach, and only once every other refusal is clear."
        ),
    )
    only_roles: Optional[List[str]] = Field(
        default=None,
        description=(
            "CANARY SUBSET. When set, the write targets only these roles -- which must "
            "already be IN THE PLAN. None (the default) means every in-plan role, which "
            "is the previous and still-normal behaviour.\n\n"
            "WHY THIS EXISTS: without it, the only available action was all-or-nothing "
            "across every in-plan role. A control plane whose first use of a new "
            "identity-layer write is 'apply to all ten roles' has no staged rollout, and "
            "the safest first act -- one role, observe, widen -- was unreachable through "
            "the product. Raw AWS CLI could do it, but then the act bypasses the "
            "idempotency check, the refusal list and the audit record, which is most of "
            "what makes it a control rather than a command.\n\n"
            "A NAME NOT IN THE PLAN IS A REFUSAL, never a silent skip: it means the "
            "caller is working from a stale plan or has mistyped a role, and quietly "
            "writing to nine of the ten they named is the partial-apply-reads-as-complete "
            "failure this module already guards elsewhere."
        ),
    )


class ApplyTargetEstimate(BaseModel):
    """What applying WOULD do to one role, and whether it is allowed to.

    Both verdicts are three-state and neither collapses to a boolean. `armable` reuses the
    kill switch's vocabulary deliberately: `undetermined` explicitly does NOT mean "not
    armable", and that distinction was a measured defect there before it was a rule here.
    """

    role: str = Field(..., description="MASKED role tail, never an ARN")
    role_class: str
    armable: str = Field(
        ...,
        description=(
            "allowed | denied | undetermined -- from iam:SimulatePrincipalPolicy for "
            "iam:PutRolePolicy on this role. `undetermined` is commonly the probe's own "
            "missing simulate grant, which is a different finding from a missing write "
            "grant, so it is never reported as `denied`."
        ),
    )
    eval_capability: str = Field(
        ...,
        description=(
            "EvalCapability value. `can_create` EXCLUDES this role from the write (see "
            "`excluded_reason`); `unknown` still REFUSES the whole apply, because an "
            "unreadable policy is not evidence of safety."
        ),
    )
    excluded_reason: Optional[str] = Field(
        default=None,
        description=(
            "Non-null when this role is a target the write will SKIP, with the reason. The "
            "role stays in `targets` so a reviewer still sees it; it just is not written.\n\n"
            "ADDED 2026-11-11, converting `can_create` from a plan-level VETO into a "
            "per-role exclusion. One role that must not be denied was refusing the apply "
            "for all ten, which left the control unusable on this account — every rule hit "
            "the same single refusal on the same single role. Excluding-and-naming is this "
            "module's established device for a role that must never be denied: "
            "`NEVER_DENY_ROLE_PREFIXES` already does exactly this for AVA's own role "
            "family, and `never_block_statements` renders it from the same constant so the "
            "rendered list and the exclusion cannot drift.\n\n"
            "The SAFETY PROPERTY IS UNCHANGED: a role that can create an evaluation job is "
            "still never denied `bedrock:InvokeModel`, because denying it is self-sealing — "
            "a model denied for having no passing verdict could never acquire one. What "
            "changed is that its hazard no longer vetoes the nine roles that carry no such "
            "hazard."
        ),
    )
    eval_capability_detail: str
    invocations_stopped: Optional[int] = Field(
        default=None,
        description=(
            "Measured invocations over the plan's window that this Deny WOULD have "
            "stopped for this role. null when the log read did not answer, never 0 -- a 0 "
            "here means measured-and-idle, which is the safest role to apply to and the "
            "opposite of unknown."
        ),
    )
    invocations_stopped_is_floor: bool = Field(
        default=False,
        description=(
            "True means `invocations_stopped` is a FLOOR -- the real number is >= it, "
            "because the principal query truncated or this role invoked a model whose id "
            "could not be canonicalised. Carried beside the number rather than left in "
            "prose, so a consumer can branch on it."
        ),
    )
    models: List[str] = Field(default_factory=list)
    would_write_policy_name: str = Field(default=MODEL_DENY_POLICY_NAME)


class ApplyEstimateResponse(BaseModel):
    """The estimate phase. READ-ONLY: simulations and policy reads, no writes.

    This is the artifact the confirm step is taken against, and it is deliberately a
    separate call from the plan: the plan answers "what would be denied", the estimate
    answers "could it be written, and what would it cost in stopped traffic". Merging them
    would have put a per-role IAM simulation on the arrival path of a read a reviewer is
    meant to be able to open freely.
    """

    enforced: bool = Field(default=False, description="ALWAYS False. Nothing was attached.")
    attached: bool = Field(default=False, description="ALWAYS False.")
    statement: str
    rule: str
    idempotency_key: Optional[str] = Field(
        default=None,
        description="Echoed from the plan. null when the plan was incomplete.",
    )
    targets: List[ApplyTargetEstimate] = Field(default_factory=list)
    refusals: List[str] = Field(
        default_factory=list,
        description=(
            "ApplyRefusal values that ALREADY hold, so a reviewer sees the act is blocked "
            "before composing a confirm. Empty does not mean ready -- `ready_to_confirm` "
            "is the scalar for that."
        ),
    )
    refusal_detail: List[str] = Field(default_factory=list)
    ready_to_confirm: bool = Field(
        default=False,
        description="True only when every §6.4 condition this phase can check is clear.",
    )
    invocations_stopped_total: Optional[int] = Field(
        default=None,
        description=(
            "Sum over targets, or null when ANY target's log read did not answer. The "
            "all-or-nothing rule is deliberate: a sum over a partial read under-reports by "
            "an unknown amount while looking complete, and an operator sizing this act "
            "would read it as the whole cost."
        ),
    )
    invocations_stopped_total_is_floor: bool = Field(
        default=False,
        description=(
            "True when ANY target's count is a floor, so the total is a floor too -- the "
            "real stopped traffic is >= `invocations_stopped_total`."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None


class ApplyOutcome(BaseModel):
    """What happened to ONE role. Partial results are reported, never rolled back.

    Design §5: "best-effort per limb, partial results reported rather than rolled back".
    Rolling back automatically would mean issuing MORE writes in response to a failed
    write, against an identity layer whose state is now uncertain. The rollback sequence is
    §6.3 and it is a human one.
    """

    role: str
    written: bool = Field(..., description="False in dry-run AND on failure. Read `state`.")
    state: str = Field(
        ...,
        description=(
            "would_write | written | failed | refused | skipped.\n\n"
            "`skipped` added 2026-11-11: a target the write deliberately did not touch, "
            "because denying it would be self-sealing. It is reported as an outcome rather "
            "than omitted, so the count of roles in the plan and the count of outcomes "
            "still reconcile — a role that silently vanished between plan and result is "
            "how a partial apply reads as a complete one."
        ),
    )
    error_code: Optional[str] = None
    detail: str


class ApplyResponse(BaseModel):
    """The apply phase. `dry_run` TRUE means nothing was written and `written` is all False.

    `enforced` is COMPUTED here, unlike every other response in this module where it is a
    literal False -- this is the one surface where it can legitimately become True, and a
    hard-coded False would be a lie the moment the write succeeds.
    """

    dry_run: bool
    enforced: bool = Field(
        ...,
        description=(
            "True only when dry_run is False AND at least one policy was actually "
            "written. Computed, not defaulted -- this is the only response in this module "
            "where that is so."
        ),
    )
    rule: str
    idempotency_key: Optional[str] = None
    reason: Optional[str] = Field(
        default=None, description="Echoed so the audit record and the response agree."
    )
    outcomes: List[ApplyOutcome] = Field(default_factory=list)
    refusals: List[str] = Field(default_factory=list)
    refusal_detail: List[str] = Field(default_factory=list)
    roles_written: int = Field(default=0)
    roles_failed: int = Field(default=0)
    statement: str
    live: bool
    source: str
    note: Optional[str] = None


def apply_refusals(
    *,
    plan_complete: bool,
    plan_key: Optional[str],
    submitted_key: Optional[str],
    target_roles: Sequence[str],
    reason: Optional[str],
    dry_run: bool,
    armability: Mapping[str, str],
    eval_capability: Mapping[str, str],
    caller_role_name: Optional[str],
    budget: Optional["DenyPolicyBudget"] = None,
    allowlist_shaped: bool = False,
    exposure: Optional["AllowlistExposure"] = None,
) -> List[Tuple[str, str]]:
    """Every §6.4 condition that holds, as `(ApplyRefusal, detail)`. Pure.

    RETURNS ALL OF THEM, not the first. A caller that fixes one refusal and resubmits
    should not discover the next one on the following round trip; and a reviewer reading
    the estimate needs the whole list to judge whether the act is reachable at all.

    `dry_run=True` is itself a refusal of the WRITE -- reported rather than silently
    skipped, so a caller who forgot the flag sees why nothing happened instead of reading
    an all-`would_write` result as a completed apply.
    """
    out: List[Tuple[str, str]] = []

    if not plan_complete:
        out.append((
            ApplyRefusal.PLAN_INCOMPLETE.value,
            "plan_complete is False: at least one input read did not answer, so the deny "
            "set is a floor. Applying a floor attaches a Deny chosen from partial "
            "evidence.",
        ))

    # Checked even when the plan is incomplete, because a mismatch and an incomplete plan
    # are different problems and a caller should see both at once.
    if plan_key is None or submitted_key is None or plan_key != submitted_key:
        out.append((
            ApplyRefusal.IDEMPOTENCY_MISMATCH.value,
            "The submitted idempotency_key does not match a freshly recomputed plan. "
            "Either the estate changed under the plan you were shown, or the plan was "
            "incomplete and never issued a key. Re-read the plan and resubmit its key.",
        ))

    # SIZE IS CHECKED EVEN WHEN OTHER REFUSALS HOLD, for the same reason the idempotency
    # check is: an over-size document and an incomplete plan are different problems, and a
    # caller fixing one should not then discover the other. `budget is None` does NOT
    # refuse -- a null budget means no document was rendered, which the NO_TARGET_ROLES and
    # plan checks already cover, and refusing on an absent measurement here would turn
    # "nothing selected" into a size failure.
    # ── THE ALLOWLIST REFUSALS ──────────────────────────────────────────────────────────
    #
    # GATED ON `allowlist_shaped`, so they cannot fire on a denylist apply. The two shapes
    # fail in OPPOSITE directions and must not share a refusal set: a denylist built from a
    # bad read UNDER-ENFORCES, an allowlist built from a bad read is an OUTAGE. Letting one
    # shape's safety argument cover the other is the specific mistake this flag prevents.
    #
    # WHY THESE EXIST AT ALL. `allowlist_policy_document` landed in `e97c6bbf` ungated --
    # a renderer for a fail-closed policy with nothing stopping an apply. Measured on this
    # account 2026-11-13 and RE-MEASURED after `501b2b56` changed `in_use` to count
    # SUCCEEDED invocations rather than attempts (which moved in_use 15 -> 11): **136
    # models, 2 approved, 11 in use, 9 IN USE AND NOT APPROVED**. Both readings agreed at
    # 9. So attaching an allowlist today denies nine models serving production traffic.
    if allowlist_shaped:
        if exposure is None or exposure.safe_to_attach is None:
            # ABSENT AND UNMEASURED COLLAPSE TO THE SAME REFUSAL on purpose. On a
            # fail-closed shape, "no exposure was supplied" and "the read did not answer"
            # are the same epistemic state -- nobody knows the blast radius -- and the
            # denylist's opposite convention (`budget is None` does NOT refuse) would be
            # exactly wrong here. That asymmetry between the two shapes is deliberate.
            out.append((
                ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value,
                "An allowlist denies every model it does not name, so it may not be "
                "attached while its blast radius is unknown. "
                + (
                    "No exposure measurement was supplied."
                    if exposure is None
                    else f"{exposure.unmeasured} row(s) have an unmeasured approval or "
                    "usage state, so whether this would deny production traffic is "
                    "UNKNOWN rather than false."
                ),
            ))
        elif exposure.safe_to_attach is False:
            named = ", ".join(exposure.in_use_unapproved_models[:5])
            more = len(exposure.in_use_unapproved_models) - 5
            out.append((
                ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value,
                f"{exposure.in_use_unapproved} model(s) are IN USE and NOT approved, so "
                "this allowlist would deny live production calls the moment it attached: "
                f"{named}{f' and {more} more' if more > 0 else ''}. Approve them, or stop "
                "using them, before applying. This is not a size or completeness problem "
                "-- the document is well within the policy limit; it is simply broader "
                "than the approvals that justify it.",
            ))

    if budget is not None and budget.would_exceed:
        out.append((
            ApplyRefusal.POLICY_EXCEEDS_SIZE_LIMIT.value,
            f"The rendered policy is {budget.size_chars} characters against IAM's "
            f"{budget.size_limit_chars}-character role-policy limit, so "
            "iam:PutRolePolicy would fail -- and it would fail AFTER this apply was "
            "confirmed, on an unknown number of roles, leaving the fleet partially "
            "denied. Narrow the rule or split the policy. Note the real ceiling may be "
            "lower still: that limit is the SUM of all inline policies on the role.",
        ))

    if not target_roles:
        out.append((
            ApplyRefusal.NO_TARGET_ROLES.value,
            "The plan names no target role. An empty target list is the most dangerous "
            "shape this surface can produce -- it reads as 'safe to apply' -- so it "
            "refuses rather than writing nothing and reporting success.",
        ))

    if reason_is_trivial(reason):
        out.append((
            ApplyRefusal.REASON_MISSING_OR_TRIVIAL.value,
            f"A reason of at least {MIN_REASON_CHARS} characters and two distinct words "
            "is required. It is the only durable record of why an identity-layer write "
            "was taken.",
        ))

    for role in sorted(set(target_roles)):
        verdict = armability.get(role)
        if verdict != "allowed":
            out.append((
                ApplyRefusal.SIMULATION_NOT_ALLOWED.value,
                f"{role}: iam:PutRolePolicy simulated as {verdict or 'undetermined'!r}. "
                "An apply would fail on this role. `undetermined` is commonly this "
                "backend's own missing simulate grant, which is a different finding from "
                "a missing write grant -- neither is a basis for writing.",
            ))

        cap = eval_capability.get(role)
        if cap == EvalCapability.CAN_CREATE.value:
            out.append((
                ApplyRefusal.ROLE_CAN_CREATE_EVALUATION_JOB.value,
                f"{role} can create a Bedrock evaluation job. Denying bedrock:InvokeModel "
                "here is self-sealing: a model denied for having no passing verdict could "
                "never acquire one, so the deny would be permanent and invisible from the "
                "policy itself.",
            ))
        elif cap != EvalCapability.CANNOT.value:
            out.append((
                ApplyRefusal.ROLE_EVAL_CAPABILITY_UNKNOWN.value,
                f"{role}: a policy read did not answer, so whether this role can create "
                "an evaluation job is UNKNOWN. Unknown is not 'cannot' -- the deadlock "
                "above is permanent and silent, so an unreadable policy refuses.",
            ))

        if caller_role_name is not None and role == caller_role_name:
            out.append((
                ApplyRefusal.TARGET_IS_CALLER.value,
                f"{role} is the principal this backend is running as. Writing a "
                "bedrock:InvokeModel Deny onto it would lock the control plane out of the "
                "estate it governs, including out of the reads needed to undo it.",
            ))

    if dry_run:
        out.append((
            ApplyRefusal.DRY_RUN_NOT_DISABLED.value,
            "dry_run is TRUE, which is the default. Nothing was written. Pass "
            "dry_run=false explicitly to attach, once every refusal above is clear.",
        ))

    return out


# ══════════════════════════════════════════════════════════════════════════════════════════
# THE SCP ARM: deny-by-default, allow-on-approval
# ══════════════════════════════════════════════════════════════════════════════════════════


class ScpTopologyModel(BaseModel):
    """Whether an SCP could take effect, measured rather than assumed.

    EVERY FIELD IS OPTIONAL AND THE DEFAULT IS None. A failed Organizations read must render
    as UNKNOWN, never as "SCPs cannot govern this account" -- the latter is a finding, and
    publishing a finding from an absent measurement is the defect this module exists to stop.
    """

    policy_type_enabled: Optional[bool] = None
    account_count: Optional[int] = None
    is_management_account: Optional[bool] = None
    ou_count: Optional[int] = None
    measured: bool = False
    read_errors: List[str] = Field(default_factory=list)


class ScpBudget(BaseModel):
    """The size position of the policy document against AWS's hard 5,120-byte SCP limit.

    PUBLISHED RATHER THAN CHECKED AT WRITE TIME, because this control becomes UNWRITABLE as
    approvals accumulate: measured 2026-11-13, ~69 bytes per JSON-encoded model ARN gives a
    ceiling near 68 approved models. A control that fails at the moment it is succeeding is
    the worst failure mode available, so the ceiling is a response field and not a surprise.
    """

    size_bytes: int
    size_limit_bytes: int
    would_exceed: bool
    entries: int
    entries_max_estimate: int
    bytes_per_entry_measured: int
    note: str


class ModelScpPlanResponse(BaseModel):
    """What an Organizations SCP WOULD enforce. Attaches nothing.

    THE SHAPE IS AN ALLOWLIST BECAUSE A DENYLIST DOES NOT FIT. Measured against this
    account's catalog: 126 foundation models, 8,632 bytes as a denylist, against a 5,120-byte
    limit. So "deny everything except what is approved" -- an `Effect: Deny` statement whose
    `NotResource` carries the approved ARNs -- is the only writable shape, and it happens to
    be the correct posture, which is a coincidence rather than a design triumph.

    NOTE ON HOW THIS DOCSTRING WAS DAMAGED AND REPAIRED, because the mechanism is a trap
    this repo has not recorded yet. The block was appended by a `python -c` invocation inside
    a DOUBLE-QUOTED bash string, and bash performed command substitution on the backticks
    before Python ever saw them -- so `Effect: Deny` was executed as a command, printed
    "command not found" to stderr, and left `( + )` in the file. The append otherwise
    succeeded and the module still imported, which is what made it survivable and easy to
    miss. Use the Write/Edit tools for file content; the repo's rule about heredocs mangling
    Python is the same hazard wearing a different shell construct.
    """

    can_take_effect: Optional[bool] = Field(
        default=None,
        description=(
            "None when the topology was not measured. False only on a MEASURED blocker. "
            "Never False because a read failed."
        ),
    )
    cannot_reasons: List[str] = Field(default_factory=list)
    topology: ScpTopologyModel
    policy_name: str
    policy_document: Dict[str, Any]
    approved_models: List[str]
    approvals_measured: bool = Field(
        description=("False when the approval store did not answer. The allowlist is then "
                     "UNKNOWN rather than empty, and an empty allowlist denies everything.")
    )
    budget: ScpBudget
    grants_missing: List[str] = Field(
        default_factory=list,
        description=("Organizations verbs this needs that the IAM TEMPLATE does not grant. "
                     "Named for the template, not the account: a declared grant is not a "
                     "deployed one."),
    )
    attached: bool
    enforced: bool
    statement: str
    live: bool
    source: str
    note: Optional[str] = None
    method: str
    #: The key a confirm step must echo. `None` whenever the plan is a FLOOR -- an
    #: unmeasured topology or an unreadable approval store -- so an incomplete plan cannot
    #: be confirmed at all. Same device as the deny plan's: the absence of a key is the
    #: first refusal, not a missing convenience.
    idempotency_key: Optional[str] = None
    #: Who this allowlist would deny if it DID take effect. Carried on the PLAN, not only on
    #: the apply, because the topology blocker masks it here: `can_take_effect` is False on
    #: this account, so an operator reading only the refusal list would never learn that the
    #: document in front of them denies nine models currently serving traffic. The day a
    #: member account appears, this becomes the only thing standing in the way.
    exposure: Optional[AllowlistExposure] = None
    #: Has this mechanism's write EVER been executed? Always False, and not a placeholder.
    #: The IAM sibling can say True -- `iam:PutRolePolicy` reached nine real roles on
    #: 2026-11-13 and was read back and reverted. This arm cannot be exercised on this
    #: account at all, so claiming parity between the two would be the exact
    #: "built equals proven" conflation this module has corrected twice.
    write_proven: bool = False


#: The headline for the SCP plan. A constant, so no code path can publish a softer one.
SCP_NOT_ATTACHED_STATEMENT = (
    "NOTHING IS ATTACHED AND NOTHING IS ENFORCED. This is a plan: no Organizations policy "
    "was created, updated or attached. This is the SCALING arm of model enforcement -- an "
    "SCP covers every principal in an account including ones that do not exist yet, and "
    "cannot be removed from inside the account -- and it is DENY-BY-DEFAULT: every "
    "foundation model is denied except those on the approved allowlist."
)


# ══════════════════════════════════════════════════════════════════════════════════════════
# THE SCP APPLY ARM
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# WHY A SEPARATE REFUSAL SET FROM `apply_refusals`, which is the obvious thing to reuse.
# `apply_refusals` is the IAM arm's, and its signature is IAM-shaped: `target_roles`,
# `armability`, `eval_capability`, `caller_role_name`. An SCP has no roles -- it governs
# every principal in an account, present and future, which is the entire reason it exists --
# so calling it from this path would mean inventing values for four parameters and would
# publish `no_target_roles` against a mechanism for which "no roles" is correct by design.
#
# WHAT IS SHARED, DELIBERATELY: the two ALLOWLIST refusal CODES
# (`ALLOWLIST_WOULD_DENY_MODELS_IN_USE`, `ALLOWLIST_EXPOSURE_UNMEASURED`) and the
# `AllowlistExposure` derive behind them. Both mechanisms render the same fail-closed shape,
# so the same condition must report the same code; forking that would let one surface call
# it safe while the other refused. The ASYMMETRY those codes encode is preserved here
# unchanged: an absent `exposure` REFUSES (unlike an absent `budget`, which does not),
# because on a fail-closed shape "nobody measured the blast radius" and "it is fine" must
# never reach the same outcome.
#
# WHY THIS ARM IS WORTH BUILDING WHEN IT CANNOT WRITE HERE. Measured 2026-11-14 by driving
# `GET /govern/enforcement/model-scp-plan` (HTTP 200, 1.85s): `can_take_effect: false`,
# `is_management_account: true`, `account_count: 1`, `ou_count: 0`, `measured: true`,
# `read_errors: []`. Three independent blockers, so a refusal is the ONLY reachable outcome
# on this account and `organizations:AttachPolicy` will never fire. The route's own docstring
# argued against building it for exactly that reason. What changes the balance is that the
# refusal is the half that CAN be exercised, and it is the half that matters: an operator who
# clicks apply today must be told why an SCP cannot govern a single-account management-only
# org, rather than getting a 200 from a write that succeeded and prevented nothing.


class ScpApplyRefusal(str, Enum):
    """Why an SCP apply was refused. These REFUSE; none of them warns.

    Two separate codes for "cannot take effect" and "topology unmeasured", where one would
    have been shorter. They are different findings: the first is a fact about this
    organization that an operator must act on by creating a member account, the second is a
    failed Organizations read that says nothing about the account at all. Collapsing them is
    the null-becomes-false defect this module exists to stop, and it would be at its worst
    here -- "SCPs cannot govern this account" is a believable conclusion to draw from an
    `AccessDeniedException`.
    """

    #: `can_take_effect is False` -- a MEASURED blocker. Reasons are named individually.
    SCP_CANNOT_TAKE_EFFECT = "scp_cannot_take_effect"
    #: `can_take_effect is None` -- the topology read did not answer. Refuses just as hard,
    #: for the reason `exposure is None` does: an unknown blast radius on a fail-closed
    #: shape is not a clear one.
    SCP_TOPOLOGY_UNMEASURED = "scp_topology_unmeasured"
    #: The IAM template does not declare the Organizations write verbs this needs. Named for
    #: the TEMPLATE, never the account -- a declared grant is not a deployed one, and this
    #: repo has already drawn one wrong conclusion from conflating them. It refuses rather
    #: than letting the call fail, because the backend currently runs with far wider
    #: credentials than the template describes, so "it would be denied anyway" is false.
    SCP_WRITE_GRANTS_NOT_DEPLOYED = "scp_write_grants_not_deployed"
    #: The approval store did not answer, so the allowlist is UNKNOWN. This is the sharpest
    #: refusal in the set: an unreadable approval store yields an EMPTY allowlist, and an
    #: empty allowlist under this shape denies the entire catalog. A read failure must not be
    #: one confirm click away from a total outage.
    SCP_APPROVALS_UNMEASURED = "scp_approvals_unmeasured"
    #: The rendered document is over AWS's hard 5,120-byte SCP limit, so the write would fail
    #: at AWS. Refused here instead, because a failure at AWS arrives after the operator has
    #: already confirmed.
    SCP_POLICY_EXCEEDS_SIZE_LIMIT = "scp_policy_exceeds_size_limit"
    #: No key, or a key that does not match a freshly recomputed plan.
    SCP_IDEMPOTENCY_MISMATCH = "scp_idempotency_mismatch"
    #: Missing or trivial reason. Shares `reason_is_trivial` with the IAM arm.
    SCP_REASON_MISSING_OR_TRIVIAL = "scp_reason_missing_or_trivial"
    #: `dry_run` left at its default True. Reported rather than silently skipped, so a caller
    #: who forgot the flag reads why nothing happened instead of reading an estimate as a
    #: completed apply.
    SCP_DRY_RUN_NOT_DISABLED = "scp_dry_run_not_disabled"


def scp_plan_idempotency_key(
    policy_name: str,
    approved_model_ids: Sequence[str],
    policy_document: Optional[dict],
) -> str:
    """A deterministic key over everything an SCP apply would act on.

    NO ROLES AND NO RULE IN THE HASH, unlike the IAM arm's key, because neither exists for
    this mechanism: an SCP has no target principals and the allowlist is not selected by a
    rule, it IS the approval set. The policy NAME is in the hash for the same reason it is
    in the IAM arm's -- two plans over an identical approval set that would write different
    policy names are different acts.

    Inputs are SORTED before hashing. The approval set arrives from a spine whose reads run
    concurrently, so hashing in arrival order would mint a new key for an identical plan and
    make the key decorative.
    """
    payload = json.dumps(
        {
            "v": 1,
            "policy_name": policy_name,
            "models": sorted(set(approved_model_ids)),
            "document": policy_document,
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return "scp-" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


def scp_apply_refusals(
    *,
    can_take_effect: Optional[bool],
    cannot_reasons: Sequence[str],
    approvals_measured: bool,
    write_grants_missing: Sequence[str],
    would_exceed_size: bool,
    size_bytes: Optional[int],
    size_limit_bytes: int,
    plan_key: Optional[str],
    submitted_key: Optional[str],
    reason: Optional[str],
    dry_run: bool,
    exposure: Optional["AllowlistExposure"] = None,
) -> List[Tuple[str, str]]:
    """Every condition that blocks an SCP apply, as `(ScpApplyRefusal, detail)`. Pure.

    RETURNS ALL OF THEM, never the first, and on this mechanism that property is doing more
    work than it does on the IAM arm. The topology blocker fires on every call here, so a
    short-circuiting implementation would report it and stop -- and the operator would never
    learn that the document also denies nine models in production. The day someone creates a
    member account, the topology refusal lifts and the exposure refusal becomes the only
    guard; discovering it then, one click from an org-wide outage, is the failure this
    ordering-independence prevents.
    """
    out: List[Tuple[str, str]] = []

    if can_take_effect is None:
        out.append((
            ScpApplyRefusal.SCP_TOPOLOGY_UNMEASURED.value,
            "The Organizations topology could not be read, so whether an SCP can take "
            "effect here is UNKNOWN. That is not the same as 'it cannot', and this arm will "
            "not write a policy on the strength of a failed read.",
        ))
    elif can_take_effect is False:
        out.append((
            ScpApplyRefusal.SCP_CANNOT_TAKE_EFFECT.value,
            "This organization's measured topology means an attached SCP would govern "
            "nothing: " + (" ".join(cannot_reasons) if cannot_reasons else
                           "can_take_effect is false and no reason was supplied, which is "
                           "itself a defect in the plan.")
            + " An Organizations write would return 200 and prevent nothing, which is worse "
              "than refusing because it reads as a working control.",
        ))

    if not approvals_measured:
        out.append((
            ScpApplyRefusal.SCP_APPROVALS_UNMEASURED.value,
            "The approval store did not answer. Under an allowlist shape an unreadable "
            "approval set renders as an EMPTY allowlist, which denies the ENTIRE catalog -- "
            "so a failed read is one confirm click away from a total outage.",
        ))

    missing_writes = sorted(set(write_grants_missing))
    if missing_writes:
        out.append((
            ScpApplyRefusal.SCP_WRITE_GRANTS_NOT_DEPLOYED.value,
            "The IAM template does not declare the Organizations verbs this write needs: "
            + ", ".join(missing_writes)
            + ". Named for the TEMPLATE, not the account: a declared grant is not a deployed "
              "one. This refuses rather than letting the call fail, because this backend runs "
              "with wider credentials than the template describes, so the write might well "
              "SUCCEED while being ungoverned by the role that is supposed to bound it.",
        ))

    if would_exceed_size:
        out.append((
            ScpApplyRefusal.SCP_POLICY_EXCEEDS_SIZE_LIMIT.value,
            f"The rendered document is {size_bytes} bytes against AWS's hard "
            f"{size_limit_bytes}-byte SCP limit, so the write would be rejected at AWS -- "
            "after the operator confirmed.",
        ))

    # ── THE SHARED ALLOWLIST REFUSALS ──────────────────────────────────────────────────
    #
    # Same CODES as the IAM allowlist path, on purpose: one condition, one code, so the two
    # surfaces cannot disagree about whether attaching is safe. And the asymmetry those
    # codes carry is preserved exactly -- `exposure is None` REFUSES here, where an absent
    # size budget would not, because on a fail-closed shape an unmeasured blast radius and a
    # clear one must never render the same.
    if exposure is None or exposure.safe_to_attach is None:
        out.append((
            ApplyRefusal.ALLOWLIST_EXPOSURE_UNMEASURED.value,
            "An SCP allowlist denies every model it does not name, across every principal "
            "in the account, so it may not be attached while its blast radius is unknown. "
            + (
                "No exposure measurement was supplied."
                if exposure is None
                else f"{exposure.unmeasured} row(s) have an unmeasured approval or usage "
                "state, so whether this would deny production traffic is UNKNOWN rather "
                "than false."
            ),
        ))
    elif exposure.safe_to_attach is False:
        named = ", ".join(exposure.in_use_unapproved_models[:10])
        more = (
            f" (+{len(exposure.in_use_unapproved_models) - 10} more)"
            if len(exposure.in_use_unapproved_models) > 10
            else ""
        )
        out.append((
            ApplyRefusal.ALLOWLIST_WOULD_DENY_MODELS_IN_USE.value,
            f"{exposure.in_use_unapproved} model(s) are BOTH in use and unapproved, so this "
            f"allowlist would deny calls that are succeeding right now: {named}{more}. "
            "An SCP reaches every principal in the account, so the blast radius is wider "
            "than the IAM arm's -- approve them or narrow the scope first.",
        ))

    if plan_key is None or submitted_key is None or plan_key != submitted_key:
        out.append((
            ScpApplyRefusal.SCP_IDEMPOTENCY_MISMATCH.value,
            "The submitted idempotency_key does not match a freshly recomputed plan. Either "
            "the approval set changed under the plan you were shown, or the plan was a floor "
            "and never issued a key. Re-read the plan and resubmit its key.",
        ))

    if reason_is_trivial(reason):
        out.append((
            ScpApplyRefusal.SCP_REASON_MISSING_OR_TRIVIAL.value,
            "A reason of at least 20 characters and two distinct words is required. It is "
            "the only durable record of why an organization-wide policy was written.",
        ))

    if dry_run:
        out.append((
            ScpApplyRefusal.SCP_DRY_RUN_NOT_DISABLED.value,
            "dry_run is True, which is its default, so nothing was written. Reported as a "
            "refusal rather than silently skipped: a caller who forgot the flag should not "
            "read this response as a completed apply.",
        ))

    return out


class ModelScpApplyRequest(BaseModel):
    """The confirm payload for the SCP arm. A BODY, so no URL can carry this write.

    Same reasoning as `ModelDenyApplyRequest`, and `dry_run` defaults TRUE here too. No
    `rule` field: an SCP allowlist is not selected by a rule, it is the approval set, so
    there is nothing for a caller to choose and offering a choice would imply otherwise.
    """

    idempotency_key: Optional[str] = Field(
        default=None,
        description=(
            "The `idempotency_key` from a plan you were SHOWN. The server recomputes the "
            "plan and refuses if it no longer matches. Optional in the schema so omitting "
            "it produces the named refusal rather than a 422 that does not explain itself."
        ),
    )
    reason: str = Field(
        ...,
        description=(
            "Why this organization-wide write is being taken. At least 20 characters and "
            "two distinct words, enforced at runtime."
        ),
    )
    dry_run: bool = Field(
        default=True,
        description=(
            "TRUE by default. Leaving it alone produces the `scp_dry_run_not_disabled` "
            "refusal, so the default is a sentence rather than a silent no-op."
        ),
    )


class ScpApplyResponse(BaseModel):
    """The SCP apply phase. On this account every call returns refusals and writes nothing.

    `enforced` is COMPUTED, matching the IAM arm, because a hardcoded False becomes a lie the
    moment a write succeeds -- and this module has already shipped exactly that lie once, as
    a hardcoded `attached: false` that survived a real attach.
    """

    dry_run: bool
    enforced: bool = Field(
        ...,
        description=(
            "True only when dry_run is False AND the policy was created-or-updated AND "
            "attached. Computed, never defaulted."
        ),
    )
    policy_name: str
    policy_id: Optional[str] = Field(
        default=None,
        description="The Organizations policy id, when one was created or found. Else null.",
    )
    attached_targets: List[str] = Field(
        default_factory=list,
        description="Target ids the policy was attached to. Empty on any refusal.",
    )
    idempotency_key: Optional[str] = None
    reason: Optional[str] = None
    refusals: List[str] = Field(default_factory=list)
    refusal_detail: List[str] = Field(default_factory=list)
    #: Always False until an SCP write has actually run somewhere. See
    #: `ModelScpPlanResponse.write_proven` -- the IAM sibling can say True and this cannot,
    #: and flattening that difference would be the "built equals proven" conflation again.
    write_proven: bool = False
    statement: str
    live: bool
    source: str
    note: Optional[str] = None


#: The headline when an SCP apply refuses. A CONSTANT so no path can soften it, and worded to
#: survive the day the topology blocker lifts: it says nothing was written and why, rather
#: than asserting anything about whether a write is possible in general.
SCP_APPLY_REFUSED_STATEMENT = (
    "NOTHING WAS WRITTEN. This apply was REFUSED, and every condition that blocked it is "
    "listed rather than only the first -- fixing one and resubmitting must not reveal the "
    "next against a live organization. No Organizations policy was created, updated or "
    "attached."
)

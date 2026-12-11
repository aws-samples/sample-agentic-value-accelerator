"""Latent invoke capability — the DIFFERENCE between what is permitted and what is used.

WHAT THIS ANSWERS, AND WHY NOTHING ELSE IN AVA ANSWERS IT
---------------------------------------------------------
The authority question an auditor asks is "do agents act only within their permissions?".
Answering it needs three things: the PERMITTED set, the ACTUAL set, and containment of the
second in the first. AVA reads the actual set well -- `govern_invocations_service` turns
`identity.arn` in the Bedrock model-invocation log into who really called -- and
`govern_model_enforcement_service` reads a second actual-ish set (the fleet's execution
roles). It then UNIONS them, because for ENFORCEMENT TARGETING a union is the right
operator: every principal either read finds is a principal a Deny must consider.

This surface SUBTRACTS instead. `permitted \\ actual` is latent capability: principals that
hold a grant covering `bedrock:InvokeModel` and did not exercise it inside a stated window.

THE TWO SURFACES THEREFORE CARRY OPPOSITE BOUNDS AND MUST NEVER BE COMPARED WITHOUT THEM.
The enforcement union is a FLOOR (its own `principal_completeness` says so: a role passed
to a service by another principal is undiscoverable, so the real affected set is at least
that big). This difference is a CEILING -- see `SetBound` and `CEILING_ARGUMENT`. A floor
and a ceiling look like the same kind of number on a screen and are not.

THE HONESTY TRAP, WHICH IS THE WHOLE DIFFICULTY
-----------------------------------------------
A role that invoked OUTSIDE the window looks latent and is not. So:

  * "latent" is defined against a STATED WINDOW, and the window travels with every figure
    (`LatentWindow`, embedded in the response AND on every row) rather than sitting in a
    caption a reader may not have read.
  * The window is not the only bound on the evidence. The LOG GROUP's own start date is,
    and it can be more recent than the window -- so `LatentWindow` carries
    `data_available_from`, measured from the group's `creationTime`, and
    `effective_window_hours`, which is the SHORTER of the two. CLAUDE.md records a
    whole-group deletion that every Govern surface missed because "no field carries the
    data's start date". This is that field.
  * The set is published as a CEILING, explicitly, in a typed field. Not in prose.
  * If EITHER half fails to read, the difference is UNMEASURABLE -- not empty, and
    emphatically not "all of them". An unreadable actual set would make every permitted
    role look latent, which manufactures a large, frightening, entirely false finding out
    of a failed read. That is the worst failure mode available here and
    `assess_latent_capability` checks for it FIRST, before anything else.

THE VERDICT IS ABOUT THE MEASURABLE CLAIM, NOT THE INTERESTING ONE, AND THAT IS DELIBERATE
------------------------------------------------------------------------------------------
The interesting claim is "this principal holds authority it does not need". No windowed
read can establish it: absence from a 168h window is consistent with an invocation on day
8. So the requirement this surface renders a verdict on is the one its evidence actually
supports -- `LATENT_REQUIREMENT`, "exercised it inside the stated window" -- and the step
from there to "latent" is published as an INFERENCE with its direction stated
(`CEILING_ARGUMENT`), never as a verdict.

The asymmetry is worth knowing because it is where the value is: an EMPTY ceiling is a
strong result (nobody holds an unexercised grant, full stop), while a NON-EMPTY ceiling is
a review queue rather than a finding. Both are published; only the first is a pass.

Vocabulary is REUSED, not invented: `RequirementVerdict` and `UnmeasurableKind` come from
`models.govern_use_case_gates`, which already drew the met / unmet / unmeasurable
distinction and already enumerates WHY something is unmeasurable. A second vocabulary for
the same three states is how two surfaces come to disagree about what "unknown" means.
"""

from __future__ import annotations

import fnmatch
from dataclasses import dataclass
from enum import Enum
from typing import Dict, List, Optional, Sequence

from pydantic import BaseModel, Field

# `mask_arn` on a BARE NAME is `mask_account_id` on that name -- see its docstring, which
# records two shapes measured live on this account where an account id rode through inside
# a resource NAME (`AmazonSageMakerProvisioning-<account>` among them). Composing
# `mask_account_id(mask_arn(x))`, as the sibling enforcement service does, is redundant by
# that same docstring ("length-preserving and idempotent"), so this is one call rather than
# two mechanisms for one rule.
from core.security_utils import mask_arn

# The census is IMPORTED, never retyped. It states, once, how many roles hold the grant
# against how many exercised it -- which is exactly this surface's subject, so this is the
# module most tempted to restate it. `tests/test_govern_model_enforcement_plan.py
# ::test_the_invoke_capability_census_is_stated_in_exactly_one_place` fails on a second copy.
from models.govern_model_enforcement import INVOKE_CAPABILITY_CENSUS, never_deny_reason
from models.govern_use_case_gates import RequirementVerdict, UnmeasurableKind

#: The action this surface is about. One string, because it appears in the matcher, in the
#: published method and in the requirement text, and a typo in one of three copies produces
#: a surface that measures a different action than it claims to.
INVOKE_ACTION = "bedrock:InvokeModel"

#: The requirement a verdict is rendered against. STATED IN FULL, because the gap between
#: this sentence and the sentence a reader wants ("holds authority it does not need") is the
#: entire honesty contract of this surface. See the module docstring.
LATENT_REQUIREMENT = (
    f"Every IAM role holding an Allow that covers `{INVOKE_ACTION}` exercised it inside "
    "the stated window."
)

#: WHY THE DIFFERENCE IS A CEILING. Written as an argument rather than a label, because the
#: direction is not guessable and reading it the wrong way round inverts the remedy: a
#: reader who thinks this is a floor will revoke a grant that is in use.
CEILING_ARGUMENT = (
    "This set is a CEILING on latent capability, not a floor and not a measurement. The "
    "permitted half is read from IAM, which is a statement about now; the actual half is "
    "read from a WINDOW of invocation records, which can only ever be a SUBSET of what a "
    "principal has ever done. Subtracting a subset leaves a SUPERSET: every truly latent "
    "principal is in this list, and some members of this list invoked before the window "
    "opened. So an EMPTY list is a strong result -- it proves no role holds an unexercised "
    "grant -- while a NON-EMPTY list is a review queue, and revoking a grant purely "
    "because it appears here is how a working agent gets broken."
)

#: What no read on this surface can see, published so it is not inferred from absence.
#: DELIBERATELY DOES NOT EMBED `INVOKE_CAPABILITY_CENSUS`: consumers append that themselves,
#: exactly once, for the reason `NEVER_DENY_COMPLETENESS_NOTE` records next door -- a fact
#: that reaches one output twice keeps its own gate green after one copy is deleted.
PERMITTED_READ_LIMITS = (
    "The permitted half is a STATIC read of identity-based policy. It does not evaluate "
    "service control policies, resource-based policies, session policies, or the effect of "
    "a permissions boundary, and a role whose only Allow is CONDITIONAL is reported as "
    "undecided rather than permitted -- a condition can withhold at runtime what the "
    "document appears to grant. It also covers ROLES only: an IAM user or a root principal "
    "holding the same grant is outside this population."
)


class SetBound(str, Enum):
    """Which direction the published set errs in. A number without this is not a result.

    TWO MEMBERS, AND THE MISSING ONE IS THE POINT. There is no `FLOOR` and no `EXACT`,
    because neither is reachable from these two reads: the actual half is windowed, so the
    difference can only be a superset of the truth. The sibling enforcement surface's union
    IS a floor, and a shared enum with both members would let a copy-paste publish this
    difference as a floor with nothing erroring.
    """

    #: Both halves answered. Every truly latent principal is in the set; some members are
    #: not latent. See `CEILING_ARGUMENT`.
    CEILING = "ceiling"

    #: A half did not answer, so the difference has no bound at all. NOT "empty", and NOT
    #: "everything": an unreadable actual set would make the whole permitted set look
    #: latent, and that is a fabricated finding, not a conservative one.
    UNMEASURABLE = "unmeasurable"


class GrantDecision(str, Enum):
    """Does one policy statement, or one role, grant `bedrock:InvokeModel`?

    `UNDECIDABLE` is not a soft no. A role here may or may not hold the grant, so it is
    neither added to the permitted set (which would invent a grant) nor silently dropped
    (which would shrink the difference without saying so). It is COUNTED and NAMED, and a
    non-zero count is what stops a clean `MET` from being published off a partial read.
    """

    ALLOWS = "allows"
    DOES_NOT_ALLOW = "does-not-allow"
    UNDECIDABLE = "undecidable"


def action_covers_invoke_model(action: Optional[str]) -> bool:
    """Does one IAM action string cover `bedrock:InvokeModel`?

    Matched by IAM's own wildcard grammar (`*` any run, `?` one character) against the
    FULL action name, case-insensitively -- IAM action matching is case-insensitive and a
    policy written `bedrock:invokemodel` grants the same thing.

    THE ADJACENT-ACTION TRAP, AND IT IS WHY THIS IS A FULL MATCH RATHER THAN A PREFIX ONE.
    `bedrock:InvokeModelWithResponseStream` is a DIFFERENT action. A prefix or substring
    test counts a role holding only the streaming action as holding this one, which quietly
    widens the permitted set and therefore the published difference. Conversely
    `bedrock:Invoke*` DOES cover it and must not be missed, so the match has to understand
    wildcards rather than compare literals. Both directions are gated.
    """
    if not action:
        return False
    pattern = action.strip().lower()
    if not pattern:
        return False
    return fnmatch.fnmatchcase(INVOKE_ACTION.lower(), pattern)


def _as_list(value: object) -> List[str]:
    """IAM renders a single-element list as a bare string. Normalise, dropping non-strings.

    A non-string element (a number, a nested object from a malformed document) is DROPPED
    rather than coerced: `str(None)` is `"None"`, which is not an action and would quietly
    become one more thing that fails to match.
    """
    if isinstance(value, str):
        return [value]
    if isinstance(value, (list, tuple)):
        return [v for v in value if isinstance(v, str)]
    return []


def statement_grants_invoke(statement: object) -> GrantDecision:
    """One statement -> does it ALLOW `bedrock:InvokeModel`, refuse to, or not decide?

    `NotAction` IS DECIDED, not punted. An `Allow` with `NotAction: ["s3:*"]` grants
    everything except S3, which includes this action; the test is simply inverted. Punting
    it would be the flattering direction here, because it would drop a role out of the
    permitted set and shrink the difference.

    A `Condition` makes an otherwise-matching Allow `UNDECIDABLE`. The document appears to
    grant; whether it grants at call time depends on request context this read does not
    have. Treating a conditional Allow as a grant would put roles into the latent set that
    may never have been able to invoke at all.

    Deny statements are NOT evaluated here -- see `role_grant_decision`, which needs the
    whole role to tell a blanket Deny from a narrowing one.
    """
    if not isinstance(statement, dict):
        return GrantDecision.DOES_NOT_ALLOW
    effect = statement.get("Effect")
    if not isinstance(effect, str) or effect.strip().lower() != "allow":
        return GrantDecision.DOES_NOT_ALLOW

    if "NotAction" in statement:
        excluded = _as_list(statement.get("NotAction"))
        # Covered unless some exclusion pattern names this action.
        if any(action_covers_invoke_model(a) for a in excluded):
            return GrantDecision.DOES_NOT_ALLOW
        covered = True
    else:
        covered = any(action_covers_invoke_model(a) for a in _as_list(statement.get("Action")))

    if not covered:
        return GrantDecision.DOES_NOT_ALLOW
    if statement.get("Condition"):
        return GrantDecision.UNDECIDABLE
    return GrantDecision.ALLOWS


def _statement_denies_everything(statement: object) -> bool:
    """An UNCONDITIONAL `Deny` over this action on ALL resources, i.e. a definite kill.

    NARROW DENIES ARE DELIBERATELY NOT HONOURED, and that is the sound direction. A Deny
    scoped to two model ARNs removes two models from a grant; the role still holds
    `bedrock:InvokeModel` on everything else, so it belongs in the permitted set. Treating
    a narrow Deny as a kill would drop a genuinely permitted role and shrink the published
    difference -- exactly what this surface must not do silently.
    """
    if not isinstance(statement, dict):
        return False
    effect = statement.get("Effect")
    if not isinstance(effect, str) or effect.strip().lower() != "deny":
        return False
    if statement.get("Condition"):
        return False
    if "NotAction" in statement:
        # A Deny over NotAction denies everything EXCEPT the listed actions. It kills this
        # action only when no exclusion covers it.
        if any(action_covers_invoke_model(a) for a in _as_list(statement.get("NotAction"))):
            return False
    elif not any(action_covers_invoke_model(a) for a in _as_list(statement.get("Action"))):
        return False
    resources = _as_list(statement.get("Resource"))
    return any(r.strip() == "*" for r in resources)


def statements_of(document: object) -> List[object]:
    """The `Statement` list of a policy document, tolerant of both shapes IAM produces.

    A document may arrive as a dict (botocore decodes `policyDocumentType`) and its
    `Statement` may be a single dict rather than a list. An unparseable document yields no
    statements, and the CALLER must treat "no statements" as undecided rather than as a
    role with no grant -- a document we could not read is not a document that grants
    nothing. `role_grant_decision` does exactly that.
    """
    if not isinstance(document, dict):
        return []
    stmt = document.get("Statement")
    if isinstance(stmt, dict):
        return [stmt]
    if isinstance(stmt, list):
        return list(stmt)
    return []


@dataclass(frozen=True)
class RoleGrant:
    """Per-role outcome of the permitted read, with the evidence that produced it."""

    decision: GrantDecision
    #: Policy NAMES that carried the matching Allow. Names, never ARNs: a customer-managed
    #: policy ARN embeds the account id, and this list reaches the wire.
    sources: Sequence[str] = ()
    #: Why the role could not be decided. None unless `decision` is UNDECIDABLE.
    undecided_reason: Optional[str] = None


def role_grant_decision(
    policies: Sequence[tuple],
    *,
    has_permissions_boundary: bool = False,
    unreadable_policies: Sequence[str] = (),
) -> RoleGrant:
    """`[(policy_name, document), ...]` for one role -> whether it holds the grant.

    Precedence, and the order is the content of the function:

      1. An unconditional blanket `Deny` wins over everything. IAM evaluates an explicit
         Deny last and it cannot be overridden, so a role carrying one does NOT hold the
         grant however many Allows sit beside it.
      2. A readable, unconditional, matching Allow makes the role PERMITTED.
      3. A permissions boundary over an otherwise-permitted role makes it UNDECIDABLE: the
         boundary can subtract the grant and this read does not resolve it.
      4. A conditional Allow, or a policy document that could not be read, makes it
         UNDECIDABLE.
      5. Otherwise the role does not hold the grant -- and this is a MEASURED negative,
         which is why it is distinguishable from (4).
    """
    allow_sources: List[str] = []
    conditional_sources: List[str] = []
    for name, document in policies:
        stmts = statements_of(document)
        if any(_statement_denies_everything(s) for s in stmts):
            return RoleGrant(
                decision=GrantDecision.DOES_NOT_ALLOW,
                sources=(),
                undecided_reason=None,
            )
        for s in stmts:
            d = statement_grants_invoke(s)
            if d is GrantDecision.ALLOWS and name not in allow_sources:
                allow_sources.append(name)
            elif d is GrantDecision.UNDECIDABLE and name not in conditional_sources:
                conditional_sources.append(name)

    if allow_sources:
        if has_permissions_boundary:
            return RoleGrant(
                decision=GrantDecision.UNDECIDABLE,
                sources=tuple(allow_sources),
                undecided_reason=(
                    "An unconditional Allow covering the action is present, but the role "
                    "carries a PERMISSIONS BOUNDARY, which can subtract it. This read does "
                    "not evaluate the boundary, so whether the grant is effective is "
                    "unknown."
                ),
            )
        return RoleGrant(decision=GrantDecision.ALLOWS, sources=tuple(allow_sources))

    if conditional_sources:
        return RoleGrant(
            decision=GrantDecision.UNDECIDABLE,
            sources=tuple(conditional_sources),
            undecided_reason=(
                "The only statements covering the action are CONDITIONAL "
                f"({', '.join(conditional_sources)}), so whether this role can invoke "
                "depends on request context no static read has."
            ),
        )
    if unreadable_policies:
        return RoleGrant(
            decision=GrantDecision.UNDECIDABLE,
            sources=(),
            undecided_reason=(
                "One or more attached policy documents could not be read "
                f"({', '.join(sorted(set(unreadable_policies))[:5])}), and a document we "
                "could not read is not a document that grants nothing."
            ),
        )
    return RoleGrant(decision=GrantDecision.DOES_NOT_ALLOW)


# ════════════════════════════ the published shapes ════════════════════════════


class LatentWindow(BaseModel):
    """The window every figure on this surface is relative to. Travels WITH the figures.

    `effective_hours` IS THE ONE TO READ, and it is not always `hours`. The request asks for
    a window; the EVIDENCE is bounded by whichever is shorter, the window or the log group's
    own lifetime. A group created four days ago cannot answer a 168h question, and a surface
    that published the requested 168 would describe evidence it does not have.
    """

    hours: int = Field(..., description="The REQUESTED trailing window, in hours.")
    start: str = Field(..., description="ISO-8601 UTC start of the requested window.")
    end: str = Field(..., description="ISO-8601 UTC end of the window (the read's clock).")
    max_hours: int = Field(
        ...,
        description=(
            "The widest window this route serves. Shared by value with the model-"
            "enforcement plan's log read so two reads over the same group cannot claim "
            "different maxima."
        ),
    )
    data_available_from: Optional[str] = Field(
        default=None,
        description=(
            "ISO-8601 UTC creation time of the invocation log group, MEASURED. Null when "
            "the describe read did not answer -- which means the window could be wider "
            "than the data and nobody can tell."
        ),
    )
    effective_hours: Optional[int] = Field(
        default=None,
        description=(
            "The shorter of `hours` and the hours since `data_available_from`. This is the "
            "window the evidence actually covers. Null when the group's start is unknown."
        ),
    )
    window_exceeds_data: Optional[bool] = Field(
        default=None,
        description=(
            "True when the requested window starts BEFORE the log group existed, so part "
            "of it is answered by no data at all rather than by an absence of invocations. "
            "Null when the group's start is unknown."
        ),
    )
    note: str = Field(
        ...,
        description="The window stated in one sentence, for rendering beside any figure.",
    )


class LatentPrincipal(BaseModel):
    """One role holding the grant and not seen exercising it inside the window.

    EVERY ROW CARRIES THE WINDOW. `absent_from_window_hours` duplicates a number that is
    also on the response, on purpose: a row is the unit that gets copied into a ticket, and
    "this role has not invoked" with no window attached is the exact claim this surface
    exists to avoid making.
    """

    role_name: str = Field(
        ...,
        description=(
            "The IAM role name, MASKED (`core.security_utils.mask_arn`). Never an ARN -- but "
            "the mask is not redundant with that, because AWS bakes an account id into "
            "generated role NAMES routinely and dropping an ARN segment does nothing about "
            "one sitting inside the name. The sibling enforcement surface masks its own role "
            "names for exactly this reason. The mask is length-preserving, so the row stays "
            "identifiable by its prefix."
        ),
    )
    grant_sources: List[str] = Field(
        default_factory=list,
        description=(
            "Policy NAMES carrying the Allow that covers the action, MASKED on the same "
            "path. Names only -- a customer-managed policy ARN embeds the account id, and a "
            "generated policy name can too (`cdk-assets-<account>-...`)."
        ),
    )
    absent_from_window_hours: int = Field(
        ...,
        description=(
            "The window this row's absence is relative to. NOT 'never invoked': see "
            "`inference_note`."
        ),
    )
    inference_note: str = Field(
        ...,
        description=(
            "What this row does and does not establish, on the row itself rather than in a "
            "caption above the table."
        ),
    )
    never_deny_reason: Optional[str] = Field(
        default=None,
        description=(
            "Non-null when this is one of AVA's own or an eval-bearing role, reusing the "
            "model-enforcement never-deny set. Such a role's grant must NOT be revoked for "
            "being unexercised -- the enforcement surface records why that is self-sealing."
        ),
    )


class UndecidedPrincipal(BaseModel):
    """A role the permitted read could not decide. Reported, never dropped."""

    role_name: str = Field(
        ..., description="MASKED on the same path as `LatentPrincipal.role_name`."
    )
    reason: str


class LatentCapabilityResponse(BaseModel):
    """`permitted \\ actual` for `bedrock:InvokeModel`, with its bound and its window.

    FIELD ORDER IS THE READING ORDER: the bound and the verdict come before the count, so a
    reader cannot reach the number without having passed what it means.
    """

    # ── what kind of number this is, before the number ────────────────────────────
    bound: SetBound = Field(
        ...,
        description="CEILING when both halves answered, UNMEASURABLE when either did not.",
    )
    verdict: RequirementVerdict = Field(
        ..., description=f"Against the stated requirement: {LATENT_REQUIREMENT}"
    )
    unmeasurable_kind: Optional[UnmeasurableKind] = Field(
        default=None,
        description="WHY the verdict is unmeasurable. Null unless it is.",
    )
    verdict_reason: str = Field(..., description="The verdict argued, not asserted.")
    requirement: str = Field(default=LATENT_REQUIREMENT)
    ceiling_argument: str = Field(default=CEILING_ARGUMENT)
    window: LatentWindow

    # ── the populations ───────────────────────────────────────────────────────────
    latent_count: Optional[int] = Field(
        default=None,
        description=(
            "Size of the difference. NULL, never 0, when either half did not answer: a 0 "
            "there would publish 'nobody holds an unexercised grant' off a dead read, and "
            "the whole permitted set would be the alternative fabrication."
        ),
    )
    latent_principals: List[LatentPrincipal] = Field(
        default_factory=list,
        description=(
            "The ceiling set. EMPTY both when the difference is empty and when it is "
            "unmeasurable -- read `bound` and `latent_count` to tell those apart."
        ),
    )
    permitted_count: Optional[int] = Field(
        default=None, description="Roles positively decided to hold the grant. Null on a failed read."
    )
    exercised_count: Optional[int] = Field(
        default=None,
        description=(
            "Permitted roles seen invoking inside the window. Null on a failed read. The "
            "intersection, so `permitted_count - exercised_count == latent_count`."
        ),
    )
    roles_read: Optional[int] = Field(
        default=None, description="Denominator: roles the IAM read enumerated. Null on a failed read."
    )
    callers_in_window: Optional[int] = Field(
        default=None,
        description=(
            "Distinct roles seen invoking in the window, INCLUDING ones outside the "
            "permitted set. A caller not in the permitted set is its own finding: it "
            "invoked, so something grants it, and this read did not find what."
        ),
    )
    invoking_roles_not_permitted: List[str] = Field(
        default_factory=list,
        description=(
            "Roles that DID invoke and that the permitted read did not decide as holding "
            "the grant. Published because it is the containment question read the other "
            "way round, and a non-empty list means the permitted read is incomplete."
        ),
    )
    undecided_principals: List[UndecidedPrincipal] = Field(
        default_factory=list,
        description="Roles the permitted read could not decide, each with its reason.",
    )

    # ── what bounds the answer ────────────────────────────────────────────────────
    permitted_truncated: bool = Field(
        default=False,
        description=(
            "True when `iam:GetAccountAuthorizationDetails` pagination did not finish. The "
            "permitted set is then a subset, so the difference is SMALLER than the truth -- "
            "which is why a clean MET is withheld rather than a smaller difference being "
            "published."
        ),
    )
    actual_truncated: bool = Field(
        default=False,
        description=(
            "True when the Logs Insights grouped read hit its row cap. The actual set is "
            "then a subset, which INFLATES the difference. The ceiling property survives; "
            "its usefulness degrades."
        ),
    )
    coverage_limits: List[str] = Field(
        default_factory=list,
        description="Every stated limit on this answer's reach, as sentences a reader can act on.",
    )

    # ── the honest-degrade triple. `live` is about the READ, not the rows ─────────
    live: bool = Field(
        ...,
        description=(
            "True only when BOTH halves answered. A measured zero difference is "
            "`live=True, latent_count=0`; an unreadable store is `live=False, "
            "latent_count=null`. Those must never render the same."
        ),
    )
    source: str
    note: Optional[str] = None
    method: str


@dataclass(frozen=True)
class LatentAssessment:
    """The verdict, its kind, and the bound -- decided together because they constrain each other."""

    verdict: RequirementVerdict
    unmeasurable_kind: Optional[UnmeasurableKind]
    bound: SetBound
    reason: str


def assess_latent_capability(
    *,
    actual_live: bool,
    permitted_live: bool,
    roles_read: Optional[int],
    latent_count: Optional[int],
    permitted_truncated: bool = False,
    undecided_count: int = 0,
) -> LatentAssessment:
    """Verdict + bound from the two reads. THE ORDER OF THESE ARMS IS THE SAFETY PROPERTY.

    `actual_live` is checked FIRST and alone, ahead of every other condition, because that
    is the catastrophic arm: with no actual set, `permitted \\ actual` equals the whole
    permitted set, and a surface that fell through to the counting arms would publish every
    permitted role in the account as latent. A large, specific, confident, false finding is
    worse than no surface at all, and it is indistinguishable from a real one by inspection.

    The MET and UNMET arms are deliberately ASYMMETRIC in what they demand:

      * UNMET needs only one positively-decided role absent from the window. Truncation and
        undecided roles can only ADD members, so neither can make that observation wrong.
      * MET needs the difference to be empty AND the permitted read to be COMPLETE. A role
        pagination never reached, or a role whose grant could not be decided, could be the
        one that breaks the claim -- so an empty difference over a partial population is
        `UNMEASURABLE / PARTIAL_COVERAGE`, not a pass. `all([])` being True in Python is
        exactly how this kind of claim gets reported as a pass by accident.
    """
    if not actual_live:
        return LatentAssessment(
            verdict=RequirementVerdict.UNMEASURABLE,
            unmeasurable_kind=UnmeasurableKind.READ_FAILED,
            bound=SetBound.UNMEASURABLE,
            reason=(
                "The invocation-log read did not answer, so WHICH principals exercised the "
                "grant is unknown and the difference is UNMEASURABLE rather than empty. "
                "Note what the alternative would have been: subtracting an empty actual "
                "set would have published EVERY permitted role as latent, a fabricated "
                "finding the size of the account."
            ),
        )
    if not permitted_live:
        return LatentAssessment(
            verdict=RequirementVerdict.UNMEASURABLE,
            unmeasurable_kind=UnmeasurableKind.READ_FAILED,
            bound=SetBound.UNMEASURABLE,
            reason=(
                "The IAM authorization-details read did not answer, so WHICH principals "
                "hold the grant is unknown. The invocation half alone cannot answer this "
                "question: it says who invoked, never who could have."
            ),
        )
    if not roles_read:
        return LatentAssessment(
            verdict=RequirementVerdict.UNMEASURABLE,
            unmeasurable_kind=UnmeasurableKind.NO_POPULATION,
            bound=SetBound.UNMEASURABLE,
            reason=(
                "The IAM read answered and enumerated no roles, so there is no population "
                "for the requirement to be true or false of. Not a pass: an account with "
                "no roles has not constrained its agents, it has no roles."
            ),
        )
    if latent_count is None:
        # Not reachable through the service, which always computes the difference once both
        # halves are live. Kept because a None arriving here must not become a 0 by
        # falling through to the arithmetic arms below.
        return LatentAssessment(
            verdict=RequirementVerdict.UNMEASURABLE,
            unmeasurable_kind=UnmeasurableKind.READ_FAILED,
            bound=SetBound.UNMEASURABLE,
            reason=(
                "Both halves reported live but the difference is absent, which is a "
                "contradiction. Reported as unmeasurable rather than as zero."
            ),
        )
    if latent_count > 0:
        return LatentAssessment(
            verdict=RequirementVerdict.UNMET,
            unmeasurable_kind=None,
            bound=SetBound.CEILING,
            reason=(
                f"{latent_count} role(s) hold an Allow covering {INVOKE_ACTION} and no "
                "invocation by them appears in the window. That is a measured failure of "
                "the stated requirement and neither truncation nor an undecided role can "
                "make it wrong -- both can only add members. It is NOT proof that any one "
                "of them never invoked; see `ceiling_argument`."
            ),
        )
    if permitted_truncated or undecided_count:
        bits = []
        if permitted_truncated:
            bits.append("the IAM pagination did not finish")
        if undecided_count:
            bits.append(f"{undecided_count} role(s) could not be decided")
        return LatentAssessment(
            verdict=RequirementVerdict.UNMEASURABLE,
            unmeasurable_kind=UnmeasurableKind.PARTIAL_COVERAGE,
            bound=SetBound.CEILING,
            reason=(
                "Every role this read DECIDED was seen invoking inside the window, so the "
                f"difference over the decided population is empty -- but {' and '.join(bits)}, "
                "so the population is partial and a role nobody read could be the one that "
                "breaks the claim. An empty difference over a partial population is not a "
                "pass."
            ),
        )
    return LatentAssessment(
        verdict=RequirementVerdict.MET,
        unmeasurable_kind=None,
        bound=SetBound.CEILING,
        reason=(
            "Every role holding an Allow covering the action was seen invoking inside the "
            "window, over a COMPLETE role enumeration with no undecided roles. This is the "
            "strong direction of the ceiling: an empty ceiling proves the set is empty."
        ),
    )


def window_sentence(
    *,
    hours: int,
    effective_hours: Optional[int],
    data_available_from: Optional[str],
    window_exceeds_data: Optional[bool],
) -> str:
    """The one sentence that must accompany any figure from this surface.

    Three cases, each a different claim, and collapsing them is how "no invocations" comes
    to mean "no data": the window fits inside the data, the window is WIDER than the data,
    or the data's start is unknown.
    """
    if data_available_from is None:
        return (
            f"Figures are relative to a {hours}h trailing window. The invocation log "
            "group's start date could not be read, so whether the window is wider than "
            "the data it queries is UNKNOWN -- and if it is, part of the window is "
            "answered by no records rather than by an absence of invocations."
        )
    if window_exceeds_data:
        return (
            f"Figures are relative to a {hours}h trailing window, but the invocation log "
            f"group only exists from {data_available_from}, so the evidence covers "
            f"{effective_hours}h. The remainder of the window contains no records at all, "
            "which is not the same as containing no invocations."
        )
    return (
        f"Figures are relative to a {hours}h trailing window, which sits inside the "
        f"invocation log group's lifetime (records exist from {data_available_from})."
    )


def published_method(
    *,
    region: str,
    log_group: str,
    actual_query: str,
    hours: int,
) -> str:
    """The method, assembled once, with the census appended exactly once.

    The census is the measurement of this surface's own subject, so it belongs here -- and
    `PERMITTED_READ_LIMITS` deliberately does not contain it, so appending it here cannot
    produce a second occurrence in one response.
    """
    return (
        "DIFFERENCE of two reads, not a union. PERMITTED: paginated "
        f"`iam:GetAccountAuthorizationDetails(Filter=['Role'])`, matching every inline and "
        f"attached-managed policy statement against `{INVOKE_ACTION}` with IAM's own "
        "wildcard grammar. ACTUAL: "
        f"`{actual_query}` over {log_group} in {region} across a {hours}h window, with "
        "`identity.arn` reduced to the underlying role name. The published set is "
        f"PERMITTED minus ACTUAL.\n"
        + CEILING_ARGUMENT
        + "\n"
        + PERMITTED_READ_LIMITS
        + "\n"
        + INVOKE_CAPABILITY_CENSUS
    )


def latent_rows(
    *,
    permitted: Dict[str, RoleGrant],
    exercised: Sequence[str],
    hours: int,
) -> List[LatentPrincipal]:
    """The ceiling set as rows, each carrying its own window and its own caveat.

    Sorted by name so two reads of an unchanged account produce an identical list -- a
    surface whose row order moves between reads cannot be diffed, and diffing it is how an
    operator notices a NEW latent grant rather than re-reading the whole table.

    THE SET ARITHMETIC RUNS ON RAW NAMES AND THE MASK IS APPLIED LAST. That order is not
    stylistic: `mask_account_id` is LENGTH-PRESERVING, so `collide-111111111111` and
    `collide-222222222222` mask to the SAME string. Subtracting masked names would let one
    role's invocation cancel a different role's latency, and the row would vanish with no
    symptom -- the flattering direction. The `never_deny_reason` prefix match is on the raw
    name for the same reason.
    """
    seen = set(exercised)
    rows: List[LatentPrincipal] = []
    for name in sorted(permitted):
        grant = permitted[name]
        if grant.decision is not GrantDecision.ALLOWS or name in seen:
            continue
        rows.append(
            LatentPrincipal(
                role_name=mask_arn(name) or "<unnamed>",
                grant_sources=[mask_arn(s) or "<unnamed>" for s in grant.sources],
                absent_from_window_hours=hours,
                inference_note=(
                    f"Holds the grant and does not appear in the {hours}h invocation "
                    "window. This establishes that it did not invoke INSIDE that window; "
                    "it does not establish that it never has."
                ),
                never_deny_reason=never_deny_reason(name),
            )
        )
    return rows

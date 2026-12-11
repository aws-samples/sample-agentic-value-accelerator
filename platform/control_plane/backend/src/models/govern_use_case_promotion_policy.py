"""Promotion readiness policy — ADVISORY today, blockable later by POLICY, not by code.

THE OPERATOR DECISION THIS IMPLEMENTS (2026-12-01): build the mechanism now, ship it
blocking nothing, and make turning it on a policy edit rather than a code change.

Honest seam, stated the way `govern_enforcement` states its own: the DECISION ENGINE and the
decision RECORD are real and complete. What is deliberately not switched on is the REFUSAL.
Every decision is stamped `enforcement_mode`, so an advisory decision is distinguishable in
the audit trail from an enforced one, and the counterfactual ("what would this policy have
blocked?") is answerable from recorded history before anybody flips a dial.

WHY A BOOLEAN `enforce` FLAG CANNOT EXPRESS THIS, which is the whole reason this module is
shaped the way it is. A requirement verdict is three-valued - met / unmet / unmeasurable -
and `unmeasurable` carries ELEVEN kinds that are NOT policy-equivalent, giving THIRTEEN
verdict classes in total. (This said "SIX kinds" until 2026-12-02 and was stale by three;
re-derived the same day it was 9 and 11, and it is now 11 and 13 because `NOT_DECLARED` and
`NOT_DURABLE` were added. Counting `UnmeasurableKind` and `verdict_classes()` is the method.
The numbers are derived and the totality gate keeps the policy total over them, so the prose
is the only thing that can drift - which is exactly where a stale count hides, and this one
drifted twice in a day.)

  * `no-signal` is PERMANENT. 2 of 31 requirements are unmeasurable this way (REQ-15 and
    REQ-31), across 2 of the 8 gate-source stages (Evaluated and Deployed). This said
    "4 of 31 ... 4 of the 8" until 2026-12-02 and went stale BECAUSE REQ-07 and REQ-09 were
    wired - the fix made its own justification obsolete. Re-derived two ways that agree:
    requirements whose `signal is SIGNAL_NONE`, and requirements carrying an
    `unmeasurable_reason`; both return exactly {REQ-15, REQ-31}. Blocking on it makes those four gates impassable forever,
    and an override used every time is not a control.
  * `read-failed` is TRANSIENT. Blocking on it means an AWS throttle halts governance;
    allowing it means an outage SILENTLY OPENS the gate. That is the fail-open shape, so the
    disposition is declared explicitly below rather than inherited.
  * `not-requested` is a CONFIGURATION state - the live-signal fan-out is off by default
    because it is 38-66s cold - and is fixable by asking rather than by waiting.
  * `unscored-defaults`, `partial-coverage` and `no-population` each need their own call.

So the policy's unit is `(stage, verdict_class) -> Disposition`, never a flag.

VOCABULARY IS REUSED, NOT REINVENTED. `Disposition` (allow/pause/deny) and `EnforcementMode`
(advisory/blocking) are imported from `govern_enforcement`, which already proved this pattern
for agent actions. A reviewer should read one set of words across agent actions and use-case
promotions; a second parallel vocabulary would be the "do not build a second act path"
mistake this repo records.
"""

from __future__ import annotations

from typing import Dict, Iterable, List, Optional, Sequence, Tuple

from pydantic import BaseModel, Field, field_validator

from models.govern_enforcement import Disposition, EnforcementMode
from models.govern_use_case_gates import (
    GATE_REQUIREMENTS,
    RequirementResult,
    RequirementVerdict,
    STAGES_WITHOUT_A_GATE,
    UnmeasurableKind,
)
from models.govern_use_case_lifecycle import LifecycleStage

#: Prefix for the unmeasurable verdict classes. The KIND is what policy turns on, so the
#: class string carries it rather than collapsing six problems into one token.
_UNMEASURABLE = "unmeasurable"


def verdict_classes() -> Tuple[str, ...]:
    """Every verdict class policy can be written against. DERIVED, never hand-typed.

    A seventh `UnmeasurableKind` member must not be able to appear and silently inherit
    whatever the default happens to be - it has to force a decision. Deriving the axis here
    and asserting totality in the gate is what makes that happen: the new member appears in
    this tuple immediately, `DEFAULT_DISPOSITIONS` does not contain it, and the totality test
    goes red naming it.
    """
    classes = [RequirementVerdict.MET.value, RequirementVerdict.UNMET.value]
    classes.extend(f"{_UNMEASURABLE}:{kind.value}" for kind in UnmeasurableKind)
    return tuple(classes)


def verdict_class_of(result: RequirementResult) -> str:
    """Which policy class a single evaluated requirement falls into.

    AN `unmeasurable` VERDICT WITH NO KIND IS NOT TREATED AS A GENERIC UNMEASURABLE. The
    model requires `unmeasurable_kind` to be set exactly when the verdict is `unmeasurable`,
    so a missing kind means the producer is broken - and the safe reading of a broken
    producer is the one the operator declared for an unreadable signal, not a quiet pass.
    `read-failed` is that class.
    """
    if result.verdict is RequirementVerdict.MET:
        return RequirementVerdict.MET.value
    if result.verdict is RequirementVerdict.UNMET:
        return RequirementVerdict.UNMET.value
    kind = result.unmeasurable_kind
    if kind is None:
        return f"{_UNMEASURABLE}:{UnmeasurableKind.READ_FAILED.value}"
    return f"{_UNMEASURABLE}:{kind.value}"


#: WHAT EACH VERDICT CLASS DOES AT A GATE, when a stage declares nothing more specific.
#:
#: SHIPPED ALL-ALLOW BY OPERATOR DECISION (2026-12-01): nothing blocks today. This dict IS
#: the dial - flipping `unmet` to DENY is the whole of "turn enforcement on", and it is a
#: policy edit, not a code change.
#:
#: Each line carries WHY, because a disposition without a reason is the thing that rots.
DEFAULT_DISPOSITIONS: Dict[str, Disposition] = {
    "met": Disposition.ALLOW,
    # THE MAIN DIAL. A genuine failure, measured. This is what an operator would eventually
    # block on, and it is the only class where DENY needs no further argument.
    "unmet": Disposition.ALLOW,
    # PERMANENT. REQ-09/15/19/31 are unmeasurable this way and three of them are MEANT to
    # stay so. DENY here makes 4 of 8 gates impassable; it must never be set without the
    # operator being shown that consequence.
    f"{_UNMEASURABLE}:{UnmeasurableKind.NO_SIGNAL.value}": Disposition.ALLOW,
    # FAIL OPEN, LOUDLY - operator decision 2026-12-01. An unreadable signal allows the
    # promotion so an AWS outage cannot halt governance, and the decision record marks it so
    # the opening is COUNTED rather than silent. The counting is the half that makes this
    # defensible; without it this is just fail-open.
    f"{_UNMEASURABLE}:{UnmeasurableKind.READ_FAILED.value}": Disposition.ALLOW,
    # CONFIGURATION, not a failure: the live-signal fan-out is off by default because it is
    # 38-66s cold. Blocking on it would make a performance default look like a control.
    f"{_UNMEASURABLE}:{UnmeasurableKind.NOT_REQUESTED.value}": Disposition.ALLOW,
    # A score exists but nothing graded it. Closer to `unmet` than to a read failure.
    f"{_UNMEASURABLE}:{UnmeasurableKind.UNSCORED_DEFAULTS.value}": Disposition.ALLOW,
    # Part of the population was readable. Blocking is arguable; the floor is disclosed.
    f"{_UNMEASURABLE}:{UnmeasurableKind.PARTIAL_COVERAGE.value}": Disposition.ALLOW,
    # Nothing to evaluate. "Reachable but empty" is not a pass and not a failure, which is
    # exactly why it is its own class rather than being folded into `met`.
    f"{_UNMEASURABLE}:{UnmeasurableKind.NO_POPULATION.value}": Disposition.ALLOW,
    # THE OBLIGATION DOES NOT ATTACH - the only class here that is not a gap. Added
    # 2026-12-01 with `UnmeasurableKind.NOT_APPLICABLE`, and the addition is the derived
    # axis working as designed: a seventh kind appeared in `verdict_classes()` immediately,
    # this table did not contain it, and the totality gate went red naming it rather than
    # letting it inherit a disposition silently.
    #
    # ALLOW, and it must stay ALLOW: refusing a promotion because a requirement does not
    # apply to the use case would be the mirror image of the source platform's defect. That
    # one PASSED an inapplicable requirement; denying it would be equally wrong in the
    # opposite direction. The honest treatment is to permit the promotion and render the
    # state distinctly from a pass, which is what the separate kind is for.
    f"{_UNMEASURABLE}:{UnmeasurableKind.NOT_APPLICABLE.value}": Disposition.ALLOW,
    # NOBODY HAS TIERED THE USE CASE. Added 2026-12-01 with REQ-07's rewiring, and this is
    # the class most likely to be the first one an operator sets to DENY - a use case whose
    # risk tier nobody has assessed is the clearest candidate for "not ready to promote",
    # and unlike `unmet` it cannot be satisfied by arithmetic on untouched defaults.
    #
    # ALLOW TODAY, and deliberately so: the standing instruction is that enforcement ships
    # blocking nothing and that turning it on is a POLICY edit (`STAGE_OVERRIDES`) rather
    # than a code change. Setting this to DENY now would also be retroactive - every use case
    # in the estate is currently untiered, because until this change there was no surface in
    # the Plan workflow that could score the ten factors. Block on it after the backlog of
    # untiered use cases has somewhere to go, not before.
    f"{_UNMEASURABLE}:{UnmeasurableKind.NOT_TIERED.value}": Disposition.ALLOW,
    # A COMPLETE PROPOSAL AWAITING SIGNATURE. Closer to a pass than `NOT_TIERED` is - the ten
    # factors are scored and the derived tier is known - but it is still not an assignment,
    # so it must not be ALLOW for the reason that it looks nearly done.
    #
    # Worth separating from `NOT_TIERED` in policy as well as in vocabulary: an operator may
    # reasonably want PAUSE here (route it to the approver named in the tier ladder) while
    # wanting DENY for an entirely unscored use case. One dial each is what makes that
    # expressible.
    f"{_UNMEASURABLE}:{UnmeasurableKind.TIER_UNSIGNED.value}": Disposition.ALLOW,
    # NOBODY DECLARED THE INPUT. Added 2026-12-02 with the kind itself, and the totality gate
    # below is what demanded this line - it went red naming `unmeasurable:not-declared` the
    # moment the enum grew, which is the derived axis refusing to let a new kind inherit a
    # disposition silently.
    #
    # ALLOW TODAY, for the standing reason enforcement ships blocking nothing. But this is the
    # second-strongest candidate for a future DENY after `NOT_TIERED`, and for the same
    # reason: it is an OMISSION with an unambiguous remedy ("declare the frameworks on the
    # use-case record"), not a gap in what AVA can see. Unlike `unmet` it cannot be satisfied
    # by arithmetic on untouched defaults, and unlike `no-signal` it is not permanent - the
    # operator can always close it by answering the question.
    f"{_UNMEASURABLE}:{UnmeasurableKind.NOT_DECLARED.value}": Disposition.ALLOW,
    # SATISFIED, BUT RECORDED WHERE NOBODY CAN RE-READ IT. Added 2026-12-02.
    #
    # ALLOW, and this one should arguably STAY allow permanently rather than awaiting an
    # appetite decision: the fault is the PLATFORM's storage configuration, not the use
    # case's. Denying a promotion here would block an owner who has done everything asked of
    # them because AVA is running on a process-memory fallback - punishing the wrong person
    # for a defect they cannot fix. The honest treatment is to permit the promotion and
    # render the state distinctly, which is what the separate kind is for.
    f"{_UNMEASURABLE}:{UnmeasurableKind.NOT_DURABLE.value}": Disposition.ALLOW,
}


#: Per-stage overrides, consulted before `DEFAULT_DISPOSITIONS`.
#:
#: ENFORCEMENT IS ON FOR EXACTLY ONE GATE, by operator decision 2026-12-01. Seven gates remain
#: advisory. `enforcement_mode_for` derives BLOCKING from this table, so this dict alone is
#: the dial - there is no second switch to forget.
#:
#: WHY `SUBMITTED` AND NOT `RISK_ASSESSED`, because the decision was nearly recorded against
#: the wrong one. Entering a stage evaluates THAT STAGE'S gate, so the transition
#: `Submitted -> Risk Assessed` is graded against Risk Assessed's three requirements - one of
#: which, REQ-09, is unwired. The gate the operator's reasoning actually described is
#: `-> Submitted`:
#:
#:   * **6 of 6 requirements wired**, so `unmet: DENY` is satisfiable and NO override path is
#:     needed. An override used every time is not a control.
#:   * It is the **funnel-to-governance crossing** - reached only from Ideation, Prototype and
#:     Prove Value, which is precisely where an unscored, unowned idea becomes something the
#:     platform claims to govern. CLAUDE.md records that an idea could reach it "in three
#:     clicks" with nothing checked.
#:
#: `no-signal` IS DELIBERATELY LEFT AT ALLOW and must stay there. It is the permanent class -
#: 2 of 31 requirements can never be measured (REQ-15, REQ-31) - and denying it would make
#: two gates impassable rather than strict. Re-derived 2026-12-02; was "4 of 31 ... four
#: gates" before REQ-07 and REQ-09 were wired. Only `unmet`, a MEASURED failure, refuses.
class StageOverride(BaseModel):
    """One stage's dispositions, WITH the provenance §4 of the direction document requires.

    CLOSES §10.2 DIVERGENCES 1 AND 2. `STAGE_OVERRIDES` was a bare
    `Dict[LifecycleStage, Dict[str, Disposition]]`, so the promotion dial was real and its
    authorship was not: who chose it and why lived in git history and in a module comment,
    which is genuine provenance but is NOT ON THE OBJECT and reaches no surface. An operator
    reading the policy could see that `Submitted` refuses and not who decided that.

    THE FIELDS ARE MANDATORY, AND THAT IS THE MECHANISM. There are no defaults, so a new
    override CANNOT BE CONSTRUCTED without an author and a reason - the next person to turn a
    gate on has to say who they are and why in order to make the code run at all. A default of
    `"unknown"` would have made this decorative.

    WHY THE AUTHORED POLICY STAYS IN CODE, which is a deliberate choice and not the small
    version of a bigger plan. A runtime-editable policy without §4's `status` / `version` /
    `supersedes` lifecycle (divergence 3) would be LESS accountable than this, not more:
    anyone holding the credential could flip a gate with no draft state, no approval path and
    no way to ask what the policy was when a past decision was recorded. Provenance on the
    object is the half that can be closed without inventing a change-control process; the
    persistence half belongs with divergence 3, after it. Until then the review that gates a
    commit IS the approval path, and `authored_at` records when it happened.

    `reason` IS NOT A COMMENT. Comments do not travel to an operator reading a response, and
    this repo's recorded experience is that a comment is where a stale claim goes to survive -
    twice this week a comment asserted something its own code could not do.
    """

    model_config = {"frozen": True}

    dispositions: Dict[str, Disposition]
    authored_by: str
    reason: str
    authored_at: str

    @field_validator("authored_by", "reason", "authored_at")
    @classmethod
    def _is_not_blank(cls, value: str) -> str:
        """Blank provenance is worse than none: it reads as answered.

        `min_length=1` would accept `"  "`, which is the same defect one layer down - a field
        that looks populated in a response and names nobody.
        """
        if not value.strip():
            raise ValueError(
                "authored_by, reason and authored_at must be non-blank. A stage override is a "
                "control; an unattributed control is the thing §2.4 of the direction document "
                "names as the defect."
            )
        return value.strip()

    @field_validator("dispositions")
    @classmethod
    def _is_not_empty(cls, value: Dict[str, Disposition]) -> Dict[str, Disposition]:
        """An override with no dispositions overrides nothing while reading as a control."""
        if not value:
            raise ValueError(
                "a stage override with no dispositions changes nothing but appears in the "
                "policy as though it does. Omit the stage instead."
            )
        return value


STAGE_OVERRIDES: Dict[LifecycleStage, StageOverride] = {
    LifecycleStage.SUBMITTED: StageOverride(
        dispositions={"unmet": Disposition.DENY},
        authored_by="gsorrels@amazon.com",
        authored_at="2026-12-01",
        reason=(
            "Submitted is the funnel-to-governance crossing and the only gate with 6 of 6 "
            "requirements wired, so `unmet: DENY` is satisfiable and needs no override path - "
            "an override used every time is not a control. Only `unmet`, a MEASURED failure, "
            "refuses here; `no-signal` stays ALLOW because 2 of 31 requirements can never be "
            "measured and denying that class would make four gates impassable rather than "
            "strict. Risk Assessed was the near-miss: entering a stage grades THAT stage's "
            "gate, and Risk Assessed's REQ-09 was unwired at the time."
        ),
    ),
}


def override_dispositions(entry) -> Dict[str, Disposition]:
    """The disposition map from a shipped `StageOverride` OR a bare candidate mapping.

    TWO SHAPES ON PURPOSE, and the asymmetry is the point. The SHIPPED table is typed
    `Dict[LifecycleStage, StageOverride]`, so a policy in force cannot be unattributed. A
    CANDIDATE policy passed to `replay_decisions` is a bare mapping, because nobody authored
    a hypothesis - demanding an author for a question the operator is only asking would make
    the counterfactual harder to use and would attach a name to something never adopted.

    So this normalises rather than validates: authorship is enforced by the type of the
    shipped table and by `test_every_shipped_override_is_attributed`, not here.
    """
    if entry is None:
        return {}
    if isinstance(entry, StageOverride):
        return dict(entry.dispositions)
    return dict(entry)


def override_provenance(stage: LifecycleStage) -> Optional[StageOverride]:
    """The shipped override for a stage, including who authored it and why, or None.

    Published by `GET /govern/use-case-portfolio/stages` so the authorship reaches a surface -
    which is the half of §10.2 divergence 1 that putting a field on the object does not close
    on its own. A provenance field nothing renders is still invisible.
    """
    return STAGE_OVERRIDES.get(stage)


#: Stages the readiness policy does NOT gate, each with the reason. TOTAL with
#: `GATE_REQUIREMENTS` over `LifecycleStage` - asserted as an accounting identity, because a
#: hand-kept list of exclusions is the shape this repo has been burned by 29 times.
STAGES_NOT_POLICY_GATED: Dict[LifecycleStage, str] = {
    LifecycleStage.IDEATION: (
        "Pre-governance. An idea has no entry requirements to attest - that is what makes it "
        "an idea. Gating here would govern the funnel rather than the portfolio."
    ),
    LifecycleStage.PROTOTYPE: (
        "Pre-governance. A prototype exists precisely to find out whether the idea is worth "
        "governing, so requiring governance evidence to reach it inverts the order of work."
    ),
    LifecycleStage.PROVE_VALUE: (
        "Pre-governance. Value is proven BEFORE the governance obligations attach - that is "
        "what `Submitted` is the crossing for, and Submitted does carry a gate."
    ),
    LifecycleStage.REVALIDATED: (
        "Has no gate of its own: see STAGES_WITHOUT_A_GATE, which records that Revalidated "
        "is a CYCLE whose only forward transition is back to Deployed. Note that the move "
        "OUT of it (Revalidated -> Deployed) IS in scope, because the Deployed gate is where "
        "REQ-28 to REQ-31 live and is what re-governs a revalidated use case."
    ),
    LifecycleStage.SUSPENDED: (
        "Terminal, and blocking it would be perverse: refusing to suspend a use case because "
        "it is not READY would trap exactly the use cases most in need of suspension."
    ),
    LifecycleStage.DECOMMISSIONED: (
        "Terminal, as Suspended. Withdrawal must never be gated on readiness."
    ),
}


#: Why a transition was or was not in policy scope. These land in the decision record's
#: `matched_by`, so every outcome can be attributed to a NAMED branch rather than to an
#: absence - "nothing happened" and "the policy decided not to act" are different facts.
SCOPE_IN = "in-scope"
SCOPE_ENTRY_EXEMPT = "entry-exempt"
SCOPE_TARGET_HAS_NO_GATE = "target-has-no-gate"


def policy_scope(
    from_stage: Optional[LifecycleStage], to_stage: LifecycleStage
) -> Tuple[bool, str]:
    """Is this transition in scope for the readiness policy, and by which named branch?

    SCOPE IS "A FORWARD MOVE INTO A GATED STAGE", and it needs NO lifecycle-ordering logic -
    which was measured rather than assumed. Enumerating `LIFECYCLE_TRANSITIONS` shows that
    every legal transition whose TARGET carries a gate is forward, with exactly one
    exception: `Revalidated -> Deployed`, the revalidation cycle, which is deliberately in
    scope. There are no legal demotions into a gated stage at all, so a demotion-exemption
    branch would have been dead code defending against an edge the graph forbids.

    `test_no_legal_transition_into_a_gated_stage_is_a_demotion` pins that, because the
    simplicity above is only safe while it stays true: the day someone adds a backward edge
    into a gated stage, this function would start gating a correction, and nothing else here
    would notice.

    ENTRY IS EXEMPT, and that is not a loophole. The lifecycle service deliberately allows
    ANY stage as an entry point so that a system which is ALREADY deployed can be recorded at
    Deployed rather than walked through eleven transitions that never happened. Gating entry
    would make onboarding an existing estate impossible, which is the opposite of governing
    it.
    """
    if from_stage is None:
        return False, SCOPE_ENTRY_EXEMPT
    if to_stage not in GATE_REQUIREMENTS:
        return False, SCOPE_TARGET_HAS_NO_GATE
    return True, SCOPE_IN


def disposition_for(
    stage: LifecycleStage,
    verdict_class: str,
    *,
    defaults: Optional[Dict[str, Disposition]] = None,
    overrides: Optional[Dict[LifecycleStage, Dict[str, Disposition]]] = None,
) -> Tuple[Disposition, str]:
    """The disposition for one verdict class at one gate, and WHERE it came from.

    Returns the provenance alongside the value - `stage-override:<stage>` or `default` -
    matching `EnforcementDecision.matched_by`. An audit trail that records WHAT was decided
    but not WHICH RULE decided it cannot answer the only question a reviewer asks.

    `defaults` / `overrides` EXIST SO THE COUNTERFACTUAL USES THIS EXACT LOOKUP. Replaying
    recorded history against a CANDIDATE policy must not reimplement the resolution order;
    a second copy of "override beats default, unknown pauses" would be free to drift from
    this one, and the answer it produced would look identical either way. Omit both to
    resolve against the shipped policy.
    """
    overrides = STAGE_OVERRIDES if overrides is None else overrides
    defaults = DEFAULT_DISPOSITIONS if defaults is None else defaults
    # `override_dispositions` because the shipped table holds `StageOverride` objects while a
    # candidate policy is a bare mapping. Resolution order is identical for both - that
    # equivalence is the whole reason the counterfactual calls THIS function.
    override = override_dispositions(overrides.get(stage))
    if verdict_class in override:
        return override[verdict_class], f"stage-override:{stage.value}"
    if verdict_class in defaults:
        return defaults[verdict_class], "default"
    # An unknown class means `verdict_classes()` grew and the policy did not. Refusing to
    # guess: PAUSE routes to a human rather than inventing either answer.
    return Disposition.PAUSE, f"unknown-verdict-class:{verdict_class}"


def enforcement_mode_for(stage: LifecycleStage) -> EnforcementMode:
    """Is this gate ENFORCING? Derived from the policy, so there is ONE dial and not two.

    THIS FUNCTION EXISTS BECAUSE THE FIRST DESIGN HAD THE WORST POSSIBLE FAILURE MODE FOR A
    CONTROL. The call site hardcoded `mode=EnforcementMode.ADVISORY`, so setting
    `STAGE_OVERRIDES[stage]['unmet'] = DENY` would compute `would_block=True`, render
    "would block" on the surface, record it in the audit trail - and refuse nothing. An
    operator would set the dial, see the evidence that it was working, and be wrong. A
    control that reports itself as enforcing while permitting everything is worse than no
    control, because it ends the search for one.

    So the dial is singular now: a non-ALLOW disposition anywhere in a gate's effective
    policy IS enforcement for that gate. Flipping the table flips the behaviour.

    WHY THE LIVE TABLES CAN MEAN "ENFORCED" WITHOUT COSTING THE COUNTERFACTUAL. Scoring a
    candidate policy does NOT touch these tables - `replay_decisions` takes its candidate
    `defaults`/`overrides` as arguments. So a DENY here is never "a hypothesis being
    scored"; it is the policy in force, and reading it as enforcement is unambiguous.
    """
    override = override_dispositions(STAGE_OVERRIDES.get(stage))
    if any(d is not Disposition.ALLOW for d in override.values()):
        return EnforcementMode.BLOCKING
    # A non-ALLOW DEFAULT enforces on every gate, which is the global switch. Checked after
    # the override so a stage cannot be read as advisory while the default refuses.
    if any(d is not Disposition.ALLOW for d in DEFAULT_DISPOSITIONS.values()):
        return EnforcementMode.BLOCKING
    return EnforcementMode.ADVISORY


def enforcing_stages() -> Tuple[LifecycleStage, ...]:
    """Every gate currently enforcing, for a surface that must say which ones refuse.

    Derived, never listed: a hand-kept copy would be free to disagree with the table that
    actually decides, and the disagreement would favour whichever one a reader happened to
    look at.
    """
    return tuple(
        stage
        for stage in GATE_REQUIREMENTS
        if enforcement_mode_for(stage) is EnforcementMode.BLOCKING
    )


def aggregate_dispositions(
    items: Sequence[Tuple[str, Disposition, str]]
) -> Tuple[Disposition, str]:
    """(requirement_id, disposition, matched_by) triples -> the gate's outcome and its source.

    SHARED BY THE LIVE DECISION AND THE REPLAY, deliberately. Worst-wins is the kind of rule
    that gets reimplemented slightly differently in a second place - and a counterfactual that
    aggregates differently from the live engine answers a question nobody asked while looking
    exactly like the right answer.

    Returns the SOURCE of the aggregate too, naming the binding requirement. A refusal that
    cannot say which requirement bound it is one an operator can only obey, not satisfy.
    """
    worst = Disposition.ALLOW
    matched_by = SCOPE_IN
    for req_id, disposition, item_matched in items:
        if _SEVERITY[disposition] > _SEVERITY[worst]:
            worst = disposition
            matched_by = f"{item_matched} via {req_id}"
    return worst, matched_by


#: Severity order for aggregating many requirement dispositions into one gate outcome.
_SEVERITY: Dict[Disposition, int] = {
    Disposition.ALLOW: 0,
    Disposition.PAUSE: 1,
    Disposition.DENY: 2,
}


class RequirementDisposition(BaseModel):
    """What the policy decided about ONE requirement, and why."""

    requirement_id: str
    requirement_name: str
    verdict_class: str
    disposition: Disposition
    matched_by: str
    #: Carried through so a decision is readable without re-running the gate engine.
    reason: Optional[str] = None


class PromotionPolicyDecision(BaseModel):
    """The whole decision for one attempted transition. Append-only once recorded."""

    from_stage: Optional[LifecycleStage]
    to_stage: LifecycleStage
    in_scope: bool
    scope_reason: str
    #: The aggregate: the most severe requirement disposition, or ALLOW when none applied.
    disposition: Disposition
    #: Which rule produced the AGGREGATE, so the binding requirement is identifiable.
    matched_by: str
    enforcement_mode: EnforcementMode = EnforcementMode.ADVISORY
    requirements: List[RequirementDisposition] = Field(default_factory=list)
    #: TRUE when the aggregate would have refused had the mode been BLOCKING. This is the
    #: field the counterfactual counts, and it is computed in advisory mode precisely so the
    #: question "what would enforcement have cost us?" is answerable before anyone enables it.
    would_block: bool = False
    #: Set when a read-failed class was allowed, so fail-open is COUNTED not silent.
    allowed_on_unreadable_signal: bool = False
    #: Requirements the gate DECLARES that the readiness read did not return. Non-empty means
    #: the decision rests on an incomplete evaluation - reported as a list rather than a
    #: count, because "which ones" is the actionable part and a bare number is not.
    requirements_not_evaluated: List[str] = Field(default_factory=list)


def promotion_dispositions(
    stage: LifecycleStage, results: Iterable[RequirementResult]
) -> List[RequirementDisposition]:
    """Disposition every requirement. RETURNS ALL OF THEM, never the first.

    Matches `threshold_write_refusals` in `govern_model_gate_policy`, for the same reason it
    does: a caller shown one blocker fixes it, re-runs, and is shown the next. Returning the
    full set makes a gate's distance from passable visible in one read.
    """
    out: List[RequirementDisposition] = []
    for result in results:
        verdict_class = verdict_class_of(result)
        disposition, matched_by = disposition_for(stage, verdict_class)
        out.append(
            RequirementDisposition(
                requirement_id=result.id,
                requirement_name=result.name,
                verdict_class=verdict_class,
                disposition=disposition,
                matched_by=matched_by,
                reason=result.reason,
            )
        )
    return out


def decide_promotion(
    from_stage: Optional[LifecycleStage],
    to_stage: LifecycleStage,
    results: Sequence[RequirementResult],
    mode: EnforcementMode = EnforcementMode.ADVISORY,
) -> PromotionPolicyDecision:
    """THE DECISION. Pure: no store, no clock, no AWS - so it is fully testable.

    `would_block` is computed in EVERY mode, including advisory. That is the point of the
    advisory phase: the counterfactual is accumulated from real traffic, so enforcement is
    enabled against a measured cost rather than a guess.
    """
    in_scope, scope_reason = policy_scope(from_stage, to_stage)
    if not in_scope:
        return PromotionPolicyDecision(
            from_stage=from_stage,
            to_stage=to_stage,
            in_scope=False,
            scope_reason=scope_reason,
            disposition=Disposition.ALLOW,
            matched_by=scope_reason,
            enforcement_mode=mode,
            requirements=[],
            would_block=False,
        )

    dispositions = promotion_dispositions(to_stage, results)

    # A REQUIREMENT THE GATE DECLARES BUT THE READ DID NOT RETURN MUST BE DISPOSITIONED, NOT
    # OMITTED. Iterating only what arrived made `results=[]` return a clean ALLOW - an empty
    # population reported as a pass, which is one of the three defect shapes this branch has
    # been fixing all week, reproduced in the policy written to catch the others.
    #
    # An absence is not evidence of compliance. Each missing requirement is classed as an
    # UNREADABLE signal, so it takes the operator's declared fail-open-but-LOUDLY path and is
    # COUNTED, instead of vanishing from both the decision and the audit trail.
    declared = GATE_REQUIREMENTS[to_stage].requirements
    received = {item.requirement_id for item in dispositions}
    not_evaluated = [spec.id for spec in declared if spec.id not in received]
    unreadable_class = f"{_UNMEASURABLE}:{UnmeasurableKind.READ_FAILED.value}"
    for spec in declared:
        if spec.id in received:
            continue
        disposition, matched_by_spec = disposition_for(to_stage, unreadable_class)
        dispositions.append(
            RequirementDisposition(
                requirement_id=spec.id,
                requirement_name=spec.name,
                verdict_class=unreadable_class,
                disposition=disposition,
                matched_by=f"{matched_by_spec} via not-evaluated",
                reason=(
                    "This requirement was NOT RETURNED by the readiness read, so nothing is "
                    "known about it. Classed as an unreadable signal rather than skipped: an "
                    "absent requirement must not read as a satisfied one."
                ),
            )
        )

    # The SHARED aggregation, not a local loop - see `aggregate_dispositions`.
    worst, matched_by = aggregate_dispositions(
        [(d.requirement_id, d.disposition, d.matched_by) for d in dispositions]
    )

    unreadable_allowed = any(
        item.disposition is Disposition.ALLOW
        and item.verdict_class.endswith(UnmeasurableKind.READ_FAILED.value)
        for item in dispositions
    )

    return PromotionPolicyDecision(
        from_stage=from_stage,
        to_stage=to_stage,
        in_scope=True,
        scope_reason=scope_reason,
        disposition=worst,
        matched_by=matched_by,
        enforcement_mode=mode,
        requirements=dispositions,
        would_block=worst is Disposition.DENY,
        allowed_on_unreadable_signal=unreadable_allowed,
        requirements_not_evaluated=not_evaluated,
    )


def policy_blocks_anything() -> bool:
    """Does the SHIPPED policy refuse any transition at all?

    Exists so the "nothing blocks today" promise is a checked property rather than a claim in
    a docstring. `test_the_shipped_policy_blocks_nothing` asserts this is False; a future
    operator turning enforcement on will see that test go red, which is the correct moment to
    make them read the consequence recorded against `no-signal` above.
    """
    tables: List[Dict[str, Disposition]] = [DEFAULT_DISPOSITIONS]
    tables.extend(override_dispositions(o) for o in STAGE_OVERRIDES.values())
    return any(d is not Disposition.ALLOW for table in tables for d in table.values())

"""Use-case portfolio lifecycle: the stage axis, its transition table, and its history.

WHY THIS IS A SEPARATE AXIS FROM `UseCaseStatus`
------------------------------------------------
`models/prioritization.py` already carries `UseCaseStatus` - a flat six-value enum
(Concept / Active / Pilot / Production / Paused / Archived) with no transition table, no
history, no required reason and no audit event. Its update path is a blind `setattr` loop
(`services/prioritization_service.py:169-179`), so Concept -> Archived -> Production in a
single PUT is accepted today.

That enum is NOT extended here, and this file does not import it. It is written by the Plan
module's own UI and read by `Prioritization.tsx`; redefining it would change a surface this
module does not own. The models module set the precedent for carrying two deliberate axes
over one entity - `LOOP_STAGES` (the control loop) beside `SPINE_STAGES` (the population a
model moves through), with a comment stating they are different axes on purpose.

So `UseCaseStatus` stays the Plan module's **declared disposition**, and `LifecycleStage`
below is the **governed lifecycle position**. The portfolio surface must say which one it
is showing; publishing them as one number is how two axes become one wrong number.

WHY FOURTEEN STAGES AND NOT NINE
--------------------------------
Ported from the AI Trust platform, whose canonical axis is 14 values in three bands. An
earlier reading of that platform's BACKEND found only the middle nine and took them for the
whole lifecycle; they are the governance band alone. The three pre-governance stages are
where Plan-module work lives (an idea being shaped, a prototype, a value test) and the two
terminal stages are where a retired use case goes. A portfolio that tracks only the
governance band cannot show intake or retirement, which is most of a portfolio's life.

Two defects in the source are deliberately NOT ported:

1. **Its terminal stages are unreachable.** `Suspended` and `Decommissioned` are in its
   enum and counted in its stats, but no code path transitions into them, and it has no
   retirement date field. Here they are reachable from every live stage, because
   suspension is not a step in a pipeline - it is something that happens TO a use case at
   whatever stage it had reached.
2. **Its stage list is redeclared in six files at three different lengths**, and that is
   already a live bug there: a detail view computes `stageIdx` against the nine-item list,
   so a pre-governance use case yields `-1` and every checklist item reads as not-done.
   Here the axis is declared once and the band membership is derived from it, asserted by
   an accounting identity in the gates.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Dict, FrozenSet, List, Optional, Tuple

from pydantic import BaseModel, Field

# IMPORTED, NOT REDECLARED. `ScopeUseCaseId` is not in `core.use_case_scope` - it is an
# Annotated alias declared independently in `models/govern_operations.py` and
# `models/business_case.py`, with a third normaliser variant in `models/deployment.py`.
# Three copies of one boundary coercion is already two too many; this module takes the
# Govern one rather than minting a fourth that could drift from the others. All of them
# share the same three-outcome contract: blank -> None, valid -> lowercased, anything
# else -> ValueError -> HTTP 422, so a malformed anchor is refused rather than nulled.
from models.govern_operations import ScopeUseCaseId


class LifecycleStage(str, Enum):
    """The 14-stage governed lifecycle of a use case.

    Values are the human labels rather than slugs, matching the source platform so a
    ported fixture or a migrated record does not need a translation table.
    """

    # Pre-governance: an idea being shaped. No governance artefact is expected yet.
    IDEATION = "Ideation"
    PROTOTYPE = "Prototype"
    PROVE_VALUE = "Prove Value"
    # Governance: the band the requirement gates apply to.
    SUBMITTED = "Submitted"
    RISK_ASSESSED = "Risk Assessed"
    THREAT_MODELED = "Threat Modeled"
    EVALUATED = "Evaluated"
    REVIEWED = "Reviewed"
    APPROVED = "Approved"
    ONBOARDING = "Onboarding"
    DEPLOYED = "Deployed"
    REVALIDATED = "Revalidated"
    # Terminal.
    SUSPENDED = "Suspended"
    DECOMMISSIONED = "Decommissioned"


# The axis, in order. Every other grouping in this file is DERIVED from this tuple, so a
# new stage cannot be added to one list and forgotten in another - the failure mode the
# source platform has in six files.
LIFECYCLE_STAGES: Tuple[LifecycleStage, ...] = (
    LifecycleStage.IDEATION,
    LifecycleStage.PROTOTYPE,
    LifecycleStage.PROVE_VALUE,
    LifecycleStage.SUBMITTED,
    LifecycleStage.RISK_ASSESSED,
    LifecycleStage.THREAT_MODELED,
    LifecycleStage.EVALUATED,
    LifecycleStage.REVIEWED,
    LifecycleStage.APPROVED,
    LifecycleStage.ONBOARDING,
    LifecycleStage.DEPLOYED,
    LifecycleStage.REVALIDATED,
    LifecycleStage.SUSPENDED,
    LifecycleStage.DECOMMISSIONED,
)

# Band membership. Terminal stages are named explicitly because they are NOT a position on
# the pipeline - they are an outcome - and the ordered band is everything before them.
TERMINAL_STAGES: FrozenSet[LifecycleStage] = frozenset(
    {LifecycleStage.SUSPENDED, LifecycleStage.DECOMMISSIONED}
)
PRE_GOVERNANCE_STAGES: FrozenSet[LifecycleStage] = frozenset(
    {LifecycleStage.IDEATION, LifecycleStage.PROTOTYPE, LifecycleStage.PROVE_VALUE}
)
# Derived, not retyped: the governance band is the ordered axis minus the other two bands.
GOVERNANCE_STAGES: FrozenSet[LifecycleStage] = frozenset(
    s for s in LIFECYCLE_STAGES if s not in TERMINAL_STAGES and s not in PRE_GOVERNANCE_STAGES
)
# The pipeline order a funnel is drawn along: everything that is a position, not an outcome.
PIPELINE_STAGES: Tuple[LifecycleStage, ...] = tuple(
    s for s in LIFECYCLE_STAGES if s not in TERMINAL_STAGES
)


# The stage an idea is promoted INTO. Promotion is the one stage change that is a jump
# rather than a step, and it is the band boundary: before it a card is an idea and moves
# freely, after it the card is a governance record and moves one gate at a time.
#
# Ported from the source platform, which has the same concept (`promoteToUseCase` sets the
# stage straight to Submitted and records `promotedFrom` / `promotedDate`). Keeping the
# recorded origin matters: "promoted from Ideation" and "walked through Prototype and Prove
# Value" are different histories, and only one of them happened.
PROMOTION_TARGET: LifecycleStage = LifecycleStage.SUBMITTED


# The stage an idea is promoted INTO. Promotion is the one stage change that is a jump
# rather than a step, and it is the band boundary: before it a card is an idea and moves
# freely, after it the card is a governance record and moves one gate at a time.
#
# Ported from the source platform, which has the same concept (`promoteToUseCase` sets the
# stage straight to Submitted and records `promotedFrom` / `promotedDate`). Keeping the
# recorded origin matters: "promoted from Ideation" and "walked through Prototype and Prove
# Value" are different histories, and only one of them happened.



def _forward_transitions() -> Dict[LifecycleStage, FrozenSet[LifecycleStage]]:
    """Each pipeline stage -> {the next stage} | {both terminal stages}.

    DERIVED FROM `PIPELINE_STAGES` RATHER THAN TYPED OUT, because a hand-written table of
    fourteen rows is a list that can disagree with the axis beside it. The rules it encodes:

    * **One step forward only.** No skipping. The source platform enforces the same thing
      (`STAGES[idx + 1]`), and the reason is that each step is the thing a requirement gate
      attaches to - a two-stage jump would skip a gate without recording that it did.
    * **Suspension and decommissioning are reachable from ANY live stage.** They are not
      steps in the pipeline; they are things that happen to a use case wherever it had got
      to. The source platform put them in its enum and left them unreachable, which made
      "how many use cases did we abandon" permanently unanswerable.
    * **NO BACKWARD TRANSITIONS WITHIN THE GOVERNANCE BAND.** A gate that has been passed
      is an attestation, and an attestation must not be undoable by dragging a card. A use
      case that needs to go back is suspended at the stage it failed; walking it forward
      again from an earlier stage would erase that it had ever got further. Revalidated ->
      Deployed is an apparent exception and is not one: see `REVALIDATION_CYCLE`.

    THE PRE-GOVERNANCE BAND IS DIFFERENT, AND THIS FILE ORIGINALLY GOT IT WRONG.
    It applied the no-backward rule to all twelve pipeline stages, which made the board
    read-only in practice for the three stages where moving things around is the entire
    point. Ideation / Prototype / Prove Value describe an idea being shaped - nothing has
    been attested, no gate has been passed, no approver has signed anything - so there is
    no attestation to protect and an operator reclassifying an idea is normal work, not a
    governance event being reversed. Those three move FREELY in both directions.

    The boundary is `Prove Value -> Submitted`, and it is the only place the two rule sets
    meet: crossing it is PROMOTION (see `PROMOTION_TARGET`), after which the strict rules
    apply and the card stops being freely draggable. That asymmetry is the design, not an
    inconsistency: an idea is cheap to move and a governance record is not.
    """
    out: Dict[LifecycleStage, FrozenSet[LifecycleStage]] = {}
    for i, stage in enumerate(PIPELINE_STAGES):
        nxt = {PIPELINE_STAGES[i + 1]} if i + 1 < len(PIPELINE_STAGES) else set()
        if stage in PRE_GOVERNANCE_STAGES:
            # Free movement inside the band, plus the promotion jump out of it. Every
            # pre-governance stage can reach every other one AND can promote straight to
            # Submitted - so an idea captured at Ideation can be promoted without being
            # walked through two stages it never actually occupied.
            nxt = set(PRE_GOVERNANCE_STAGES) | {PROMOTION_TARGET}
            nxt.discard(stage)  # a no-op is still not a transition
        out[stage] = frozenset(nxt | TERMINAL_STAGES)
    return out


# Revalidated is a CYCLE, not an end. A revalidated use case is still deployed and will be
# revalidated again next period, so it must be able to return to Deployed - otherwise the
# final stage of the pipeline is a trap and every live use case eventually parks there,
# making "how many are in production" read as zero.
REVALIDATION_CYCLE: Dict[LifecycleStage, FrozenSet[LifecycleStage]] = {
    LifecycleStage.REVALIDATED: frozenset({LifecycleStage.DEPLOYED})
}

LIFECYCLE_TRANSITIONS: Dict[LifecycleStage, FrozenSet[LifecycleStage]] = {
    **_forward_transitions(),
    # Terminal stages have NO outgoing transitions. A decommissioned use case is not
    # restarted; a new one is raised. Same reasoning as CHANGE_STATUS_TRANSITIONS, where a
    # rolled-back change stays in the change-failure denominator forever: a suspended use
    # case must stay in the abandonment count, and letting it walk back out would make that
    # count a measure of what is currently broken rather than of what ever broke.
    LifecycleStage.SUSPENDED: frozenset(),
    LifecycleStage.DECOMMISSIONED: frozenset(),
}
# Applied after the forward table so the cycle is unioned onto Revalidated's terminal set
# rather than replacing it - a revalidated use case can still be decommissioned.
LIFECYCLE_TRANSITIONS[LifecycleStage.REVALIDATED] = frozenset(
    LIFECYCLE_TRANSITIONS[LifecycleStage.REVALIDATED] | REVALIDATION_CYCLE[LifecycleStage.REVALIDATED]
)

# Transitions that must carry a reason. Every one is an adverse or unexplainable outcome
# that lands in an audit trail, and an unexplained row here is a number nobody can defend
# in a review - the same rule CHANGE_STATUSES_REQUIRING_REASON applies to rejected and
# rolled-back changes.
STAGES_REQUIRING_REASON: FrozenSet[LifecycleStage] = frozenset(
    {LifecycleStage.SUSPENDED, LifecycleStage.DECOMMISSIONED}
)


def is_lifecycle_transition_legal(
    current: LifecycleStage, attempted: LifecycleStage
) -> bool:
    """True when `current -> attempted` is permitted.

    A no-op (`current == attempted`) is NOT legal, for the reason
    `is_change_transition_legal` gives: it would append a history entry claiming a stage
    change that did not happen, and time-in-stage is computed from those entries - so a
    no-op would reset the clock on a stage the use case never left.
    """
    return attempted in LIFECYCLE_TRANSITIONS.get(current, frozenset())


class LifecycleTransitionError(ValueError):
    """An illegal stage transition was requested.

    Subclasses ValueError so a service can raise it from a plain validation path. Carries
    both stages as attributes AND in the message, because the route turns it into a 400
    whose body is the only thing the operator sees.
    """

    def __init__(self, current: LifecycleStage, attempted: LifecycleStage) -> None:
        self.current = current
        self.attempted = attempted
        legal = sorted(s.value for s in LIFECYCLE_TRANSITIONS.get(current, frozenset()))
        super().__init__(
            f"Cannot move a use case from {current.value!r} to {attempted.value!r}. "
            + (
                f"Legal transitions from {current.value!r}: {', '.join(legal)}."
                if legal
                else f"{current.value!r} is terminal and has no outgoing transitions - "
                "raise a new use case rather than restarting this one, so the "
                "abandonment stays in the portfolio's denominator."
            )
        )


class StageHistoryEntry(BaseModel):
    """One recorded stage change. The ONLY source of time-in-stage.

    Modelled on `models/deployment.py` StatusHistoryEntry. `actor` is required and has no
    default: an unattributed governance transition is the defect the Operations module
    already fixed once (a table full of incidents authored by "unknown"), and a default of
    "system" here would quietly reproduce it for a stage gate.
    """

    stage: LifecycleStage
    at: datetime = Field(default_factory=datetime.utcnow)
    actor: str = Field(min_length=1, max_length=160)
    reason: Optional[str] = Field(
        None,
        max_length=2000,
        description=(
            "Why the transition happened. REQUIRED for the stages in "
            "STAGES_REQUIRING_REASON and optional elsewhere."
        ),
    )
    # The stage left behind, so a history entry is self-describing and a reader does not
    # have to diff against the previous row to know what moved. None only on the first
    # entry, where there is genuinely no prior stage.
    from_stage: Optional[LifecycleStage] = None
    # True when this entry crossed the pre-governance boundary into Submitted - i.e. an
    # idea became a governed use case. DERIVED at write time from (from_stage, stage)
    # rather than passed in, so a caller cannot label an ordinary step as a promotion.
    #
    # Published because "promoted from Ideation" and "walked through Prototype and Prove
    # Value" are different histories and only one of them happened. The source platform
    # records the same thing as `promotedFrom` / `promotedDate`; here the from_stage and
    # the timestamp are already on the entry, so this flag is the only thing missing.
    promoted: bool = False


class UseCaseLifecycle(BaseModel):
    """The governed lifecycle position of ONE use case, owned by Govern.

    Keyed by the `uc-<10hex>` anchor from `models/prioritization.py`, which this module
    reads and never writes. A record here is created lazily on the first transition, so the
    absence of a record means "never governed", not "stage Ideation" - and those are
    different claims. `lifecycle_of()` below is the only place that distinction is resolved.
    """

    use_case_id: ScopeUseCaseId = Field(
        description="The `uc-<10hex>` anchor this lifecycle belongs to. Validated, not coerced."
    )
    stage: LifecycleStage
    history: List[StageHistoryEntry] = Field(default_factory=list)
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)

    @property
    def entered_stage_at(self) -> Optional[datetime]:
        """When the current stage was entered, or None when no history records it.

        None rather than `created_at`: a record migrated or seeded without history has no
        measured entry time, and substituting the record's own creation would publish a
        time-in-stage that was never observed. The portfolio renders that as not-measured.
        """
        for entry in reversed(self.history):
            if entry.stage == self.stage:
                return entry.at
        return None

    @property
    def days_in_stage(self) -> Optional[float]:
        """Days since the current stage was entered, or None when unmeasurable.

        THE PORTFOLIO'S CYCLE-TIME NUMBERS ALL BOTTOM OUT HERE, and this returning None is
        why they must be nullable all the way up. Before this store existed there was no
        status history on a use case anywhere in AVA, so `useGovernanceAggregator.ts`
        carried `avgTimeToProduction: 18` - a hardcoded literal in an aggregate that no
        component rendered. A real null is the honest predecessor to a real number;
        a plausible 18 is not.
        """
        entered = self.entered_stage_at
        if entered is None:
            return None
        return max(0.0, (datetime.utcnow() - entered).total_seconds() / 86400.0)


class LifecycleTransitionRequest(BaseModel):
    """Payload to move a use case to a new stage."""

    to_stage: LifecycleStage
    actor: str = Field(min_length=1, max_length=160)
    reason: Optional[str] = Field(None, max_length=2000)
    # The stage the caller BELIEVES the use case is in. Optional, but when supplied it is
    # enforced as an idempotency key: two operators acting on a stale board would otherwise
    # both succeed, and the second would advance a stage the first had already moved.
    expected_current_stage: Optional[LifecycleStage] = Field(
        None,
        description=(
            "Optimistic-concurrency guard. When set and it does not match the stored "
            "stage, the transition is refused as a conflict rather than applied."
        ),
    )


class LifecycleStageCount(BaseModel):
    """One stage's population in the portfolio funnel."""

    stage: LifecycleStage
    band: str = Field(description="pre-governance | governance | terminal")
    position: Optional[int] = Field(
        None,
        description=(
            "1-based position along the pipeline, or null for a terminal stage - which is "
            "an outcome rather than a position and must not be drawn as a funnel step."
        ),
    )
    count: int = Field(
        description=(
            "Use cases whose GOVERNED stage is this one. A measured zero: every use case "
            "in the portfolio is classified into exactly one stage or counted as "
            "ungoverned, and that identity is asserted in the gates."
        )
    )


class UseCaseLifecycleResponse(BaseModel):
    """A single use case's lifecycle, with the honest-degrade triple."""

    use_case_id: str
    stage: Optional[LifecycleStage] = Field(
        None,
        description=(
            "Null when no lifecycle record exists - the use case has never been governed. "
            "Deliberately NOT defaulted to Ideation: 'never entered the lifecycle' and "
            "'at the first stage of it' are different facts, and the second is a claim "
            "nobody made."
        ),
    )
    governed: bool = Field(
        description="Whether a lifecycle record exists at all. False means stage is null."
    )
    history: List[StageHistoryEntry] = Field(default_factory=list)
    days_in_stage: Optional[float] = None
    legal_next_stages: List[LifecycleStage] = Field(
        default_factory=list,
        description=(
            "Transitions the store would accept right now, read from "
            "LIFECYCLE_TRANSITIONS. Published so a UI cannot offer a move the store will "
            "refuse - the API and the board read one table."
        ),
    )
    live: bool = True
    source: str = "dynamodb"
    note: Optional[str] = None


def is_promotion(
    from_stage: Optional[LifecycleStage], to_stage: LifecycleStage
) -> bool:
    """True when this move is an idea being promoted into the governed band.

    Requires a pre-governance origin: entering the lifecycle DIRECTLY at Submitted is not a
    promotion, because there was no idea to promote - it is a use case being governed from
    the start. Conflating them would make "how many of our governed use cases started as
    ideas we triaged" unanswerable, which is the question the flag exists for.
    """
    return (
        from_stage is not None
        and from_stage in PRE_GOVERNANCE_STAGES
        and to_stage == PROMOTION_TARGET
    )


def band_of(stage: LifecycleStage) -> str:
    """Which band a stage belongs to. Derived from the frozensets, never a second table."""
    if stage in TERMINAL_STAGES:
        return "terminal"
    if stage in PRE_GOVERNANCE_STAGES:
        return "pre-governance"
    return "governance"


def position_of(stage: LifecycleStage) -> Optional[int]:
    """1-based pipeline position, or None for a terminal stage.

    None rather than an index past the end: a terminal stage is not the 13th step of a
    13-step funnel, and giving it a position would draw it as one.
    """
    if stage in TERMINAL_STAGES:
        return None
    return PIPELINE_STAGES.index(stage) + 1


def new_lifecycle(
    use_case_id: str, stage: LifecycleStage, actor: str, reason: Optional[str] = None
) -> UseCaseLifecycle:
    """Create a lifecycle record with its first history entry already present.

    The first entry has `from_stage=None` because there genuinely was no prior stage -
    distinct from a transition whose origin was not recorded.
    """
    now = datetime.utcnow()
    return UseCaseLifecycle(
        use_case_id=use_case_id,
        stage=stage,
        created_at=now,
        updated_at=now,
        history=[
            StageHistoryEntry(
                stage=stage, at=now, actor=actor, reason=reason, from_stage=None
            )
        ],
    )

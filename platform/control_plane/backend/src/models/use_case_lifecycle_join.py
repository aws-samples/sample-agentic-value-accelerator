"""The Plan-side join: where is each use case in the governed lifecycle, and is a business
case attached where one is needed.

WHY THIS IS A SEPARATE RESPONSE AND NOT EXTRA FIELDS ON `UseCase`
-----------------------------------------------------------------
`models/prioritization.py::UseCase` is the Plan module's own record and is read by every
Plan consumer. Hanging the governed stage and the business-case verdict off it would mean:

* every consumer of `GET /prioritization` carries Govern fields it did not ask for, and
* Plan's list stops working - or starts lying - whenever a Govern store is unreadable,
  because those fields would have to be populated with SOMETHING on a failed read, and
  the only available somethings are null and zero. Both read as "no stage" / "no business
  case", which is the exact conflation this module exists to refuse.

A separate join response lets the frontend fetch it ALONGSIDE the list and degrade that
column to "not read" while every other column keeps working. The two are joined by
`use_case_id`, which is the anchor both stores already key on.

THE THREE-VALUED DISCIPLINE, STATED ONCE HERE
---------------------------------------------
Every verdict on this response has three or more values and one of them is always "could
not be read". `registered at stage X`, `no lifecycle record exists` and `the lifecycle
store could not be read` are THREE different facts about a use case, and the second is the
normal state for anything created before the entry-stage path existed. Collapsing the third
into the second manufactures a governance finding out of a DynamoDB error; collapsing it
into the first invents a stage nobody recorded.

WHY REQ-05 IS THE GATE THIS FILE KNOWS ABOUT
--------------------------------------------
`models/govern_use_case_gates.py` puts `REQ-05 "Business justification documented"` on the
Submitted -> Risk Assessed gate. So, read off the stage axis alone:

* the three pre-governance stages (Ideation, Prototype, Prove Value) need no business case,
* Submitted needs one to ADVANCE,
* anything PAST Submitted with no business case is a real finding, because promotion is not
  readiness-enforced - `GovernUseCaseLifecycleService.transition` checks the transition
  TABLE, never the requirement gate, so a use case can and does reach Deployed with REQ-05
  unmet.

That last state is published as its own value rather than folded into "needed", because the
two call for different actions: one is work in flight, the other is a control that was
skipped.
"""

from __future__ import annotations

from enum import Enum
from typing import Dict, List, Optional, Tuple

from pydantic import BaseModel, Field

from models.govern_use_case_lifecycle import (
    PRE_GOVERNANCE_STAGES,
    TERMINAL_STAGES,
    LifecycleStage,
    band_of,
    position_of,
)

# The stage REQ-05 gates the exit FROM. Named rather than inlined because three branches
# below and one rendered sentence all depend on it, and because the gate table is the
# authority: if REQ-05 ever moves to a different gate, this constant is the single place
# that has to move with it.
REQ_05_GATED_STAGE: LifecycleStage = LifecycleStage.SUBMITTED


class StageState(str, Enum):
    """Why a row has, or has not, a governed stage. THREE facts, never two.

    `NOT_REGISTERED` is the normal state for a use case created before
    `PrioritizationService._establish_entry_stage` existed - it is an absence somebody can
    close by registering the use case. `UNREADABLE` is an outage and nobody closes it by
    doing governance work. A renderer that draws them the same way reports the second as
    the first.
    """

    REGISTERED = "registered"
    NOT_REGISTERED = "not-registered"
    UNREADABLE = "unreadable"


class BusinessCaseState(str, Enum):
    """Whether a business case is attributed to this use case, with the same third value.

    Attribution is `BusinessCase.scope_use_case_id`, which is SPARSE: an unattributed
    business case carries no key at all. So `NOT_ATTACHED` means "no business case in the
    store names this use case", which is NOT the same as "no business case exists for this
    work" - see the store-level note on the response, which carries the attribution rate
    that qualifies every one of these.
    """

    ATTACHED = "attached"
    NOT_ATTACHED = "not-attached"
    UNREADABLE = "unreadable"


class BusinessCaseRequirement(str, Enum):
    """The REQ-05 verdict for one use case, derived from its stage.

    SIX VALUES, and `MISSING_PAST_GATE` is the one that matters. The obvious design has
    four - needed / not needed / attached / unknown - and folds "past the gate with
    nothing attached" into "needed". That hides the only state on this axis that is a
    control finding rather than a status.

    `NOT_APPLICABLE` is the sixth and is deliberately distinct from `NOT_NEEDED_YET`:
    "not yet" says the requirement is ahead of this use case, which is false for a
    Suspended or Decommissioned one. A use case that is not advancing has no gate for a
    business case to be needed for, and reporting its absent business case as a finding
    would fill the list with retired work nobody is going to act on.
    """

    NOT_NEEDED_YET = "not-needed-yet"
    NEEDED_TO_ADVANCE = "needed-to-advance"
    ATTACHED = "attached"
    MISSING_PAST_GATE = "missing-past-gate"
    NOT_APPLICABLE = "not-applicable"
    UNKNOWN = "unknown"


def business_case_requirement_of(
    stage_state: StageState,
    stage: Optional[LifecycleStage],
    business_case: BusinessCaseState,
) -> Tuple[BusinessCaseRequirement, str]:
    """(verdict, the sentence that explains it). PURE - no store, no I/O, no clock.

    THE ORDER OF THESE BRANCHES IS THE DESIGN, so read it as an order and not as a set:

    1. An UNREADABLE lifecycle store yields UNKNOWN and nothing else. Every verdict below
       is derived from a stage, so with no stage there is no verdict - and guessing one
       from the business case alone would publish an attached case at an unknown stage as
       a satisfied gate.
    2. A KNOWN stage that is pre-governance, terminal, or absent decides the verdict BY
       ITSELF, whether or not the business-case store could be read. "No business case is
       needed at Ideation" is a true statement about the requirement even when the
       attachment is unknown, and downgrading it to UNKNOWN would report an outage in a
       store this row does not depend on. The row's `business_case` field still says
       `unreadable`, so the two facts stay separable.
    3. `ATTACHED` WINS AT EVERY STAGE, including the pre-governance ones. A business case
       attributed to an idea is a fact worth stating, and "not needed yet" rendered over a
       use case that HAS one reads as though none exists.
    4. Only then does the governance band split on the gate: at Submitted the requirement
       is needed to advance; past Submitted its absence is a finding; and only here does an
       unreadable business-case store produce UNKNOWN, because only here does the verdict
       depend on it.
    """
    if stage_state is StageState.UNREADABLE:
        return (
            BusinessCaseRequirement.UNKNOWN,
            "The lifecycle store could not be read, so this use case's governed stage is "
            "unknown and no business-case requirement can be derived from it. This is NOT "
            "'no business case needed' and NOT 'not registered' - nobody can currently see "
            "where this use case is.",
        )

    if business_case is BusinessCaseState.ATTACHED:
        return (
            BusinessCaseRequirement.ATTACHED,
            "A business case is attributed to this use case by `scope_use_case_id`. That "
            "the case EXISTS is what is measured here; whether its justification is "
            "adequate is a human judgement nothing in AVA makes.",
        )

    if stage_state is StageState.NOT_REGISTERED or stage is None:
        return (
            BusinessCaseRequirement.NOT_NEEDED_YET,
            "This use case has no governed lifecycle record, so no stage gate applies to "
            "it yet. REQ-05 becomes relevant once it is registered and reaches Submitted. "
            "Reported as not-needed rather than as a gap: a use case nobody has entered "
            "into the lifecycle has not failed a gate, it has not reached one.",
        )

    if stage in TERMINAL_STAGES:
        return (
            BusinessCaseRequirement.NOT_APPLICABLE,
            f"This use case is {stage.value}, a terminal stage, so it is not advancing "
            "through any gate and REQ-05 has nothing to gate. A missing business case here "
            "is not a finding - deliberately not reported as one, because a list of "
            "retired work is a list nobody acts on.",
        )

    if stage in PRE_GOVERNANCE_STAGES:
        return (
            BusinessCaseRequirement.NOT_NEEDED_YET,
            f"This use case is at {stage.value}, one of the three pre-governance stages. "
            "No governance artefact is expected yet: REQ-05 gates "
            f"{REQ_05_GATED_STAGE.value} -> Risk Assessed, which is two band boundaries "
            "away. An idea without a business case is an idea, not a gap.",
        )

    # The governance band. From here the verdict genuinely depends on the business-case
    # store, so an unreadable one is UNKNOWN rather than a guess in either direction.
    if business_case is BusinessCaseState.UNREADABLE:
        return (
            BusinessCaseRequirement.UNKNOWN,
            f"This use case is at {stage.value}, where REQ-05 applies, but the "
            "business-case store could not be read - so whether one is attached is "
            "unknown. Deliberately NOT reported as missing: an unreadable store would "
            "otherwise manufacture a control finding out of a DynamoDB error.",
        )

    if stage is REQ_05_GATED_STAGE:
        return (
            BusinessCaseRequirement.NEEDED_TO_ADVANCE,
            f"This use case is at {REQ_05_GATED_STAGE.value} and no business case names "
            "it. REQ-05 'Business justification documented' gates "
            f"{REQ_05_GATED_STAGE.value} -> Risk Assessed, so this is the requirement "
            "standing between it and the next stage - work in flight, not a skipped "
            "control.",
        )

    return (
        BusinessCaseRequirement.MISSING_PAST_GATE,
        f"This use case is at {stage.value}, PAST the gate REQ-05 sits on "
        f"({REQ_05_GATED_STAGE.value} -> Risk Assessed), and no business case names it. "
        "It advanced without the justification that gate asks for. This is possible "
        "because a transition is checked against the transition TABLE and never against "
        "the requirement gate, so promotion is not readiness-enforced.",
    )


class JoinStoreRead(BaseModel):
    """One store's read, reported separately so one outage cannot poison the other.

    `rows_read` IS NULL ON A FAILED READ AND NEVER ZERO. A zero here would assert that the
    store answered and held nothing, which is the single most load-bearing distinction on
    this response: an unreadable lifecycle store and an empty one produce identical nulls
    in every row, and only this field tells them apart.
    """

    store: str = Field(description="`plan` | `lifecycle` | `business-cases`.")
    live: bool = Field(
        description=(
            "Whether the READ succeeded, not whether it returned rows. A successful read of "
            "an empty store is live=true with rows_read=0."
        )
    )
    source: str = Field(
        description=(
            "Where the answer came from: `prioritization`, `dynamodb`, `memory`, "
            "`business-cases`, `unavailable`, or `not-wired`."
        )
    )
    rows_read: Optional[int] = Field(
        None,
        description=(
            "Rows the store returned. NULL when the read failed or the store is not wired - "
            "never 0, which would claim a measured empty store."
        ),
    )
    unparseable_rows: Optional[int] = Field(
        None,
        description=(
            "Rows the store returned and this code could not parse. Published rather than "
            "swallowed: a corrupt row is a gap in the counts beside it. Null when the store "
            "does not report one (only the lifecycle store does)."
        ),
    )
    attributed_rows: Optional[int] = Field(
        None,
        description=(
            "Business-case store only: how many of `rows_read` carry a `scope_use_case_id`. "
            "The floor under every `not-attached` verdict on this response."
        ),
    )
    note: Optional[str] = Field(
        None, description="Mandatory whenever `live` is false or a count needs qualifying."
    )


class UseCaseLifecycleJoinRow(BaseModel):
    """One Plan use case, its governed position, and its REQ-05 verdict."""

    use_case_id: str
    name: str = Field(
        description=(
            "Carried so a row is identifiable without a second lookup. The frontend joins "
            "this response to Plan's list by `use_case_id`, but a consumer that renders "
            "only this response must not have to."
        )
    )
    governed_stage: Optional[LifecycleStage] = Field(
        None,
        description=(
            "The governed `LifecycleStage`, or null. NULL IS AMBIGUOUS ON ITS OWN - read "
            "`stage_state` to learn whether it means 'never registered' or 'could not be "
            "read'."
        ),
    )
    governed_band: Optional[str] = Field(
        None,
        description=(
            "`pre-governance` | `governance` | `terminal`, DERIVED from the stage so no "
            "consumer has to restate the band table. The source platform redeclares its "
            "stage list in six files at three different lengths; publishing the band is how "
            "that does not happen here."
        ),
    )
    governed_position: Optional[int] = Field(
        None,
        description=(
            "1-based pipeline position. Null for a terminal stage (an outcome is not a step) "
            "and null when there is no stage."
        ),
    )
    stage_state: StageState
    business_case: BusinessCaseState
    business_case_ids: List[str] = Field(
        default_factory=list,
        description=(
            "Every business case whose `scope_use_case_id` is this use case. A LIST, not a "
            "boolean and not one id: nothing enforces one-to-one, and reporting the first of "
            "two would publish an undercount as a complete read. Empty when none is "
            "attributed AND when the store could not be read - `business_case` tells those "
            "apart."
        ),
    )
    business_case_requirement: BusinessCaseRequirement
    requirement_note: str = Field(
        description=(
            "Why the verdict is what it is, in a sentence. MANDATORY, so no verdict can "
            "reach a screen without its reason - a bare `missing-past-gate` chip is an "
            "accusation a reader cannot check."
        )
    )


class UseCaseLifecycleJoinResponse(BaseModel):
    """Plan's whole use-case population, joined to the governed lifecycle and REQ-05.

    ONE READ OF EACH STORE FOR THE WHOLE RESPONSE. Not one per use case - see
    `PrioritizationService.lifecycle_join`, which is the only producer.
    """

    rows: List[UseCaseLifecycleJoinRow]
    total: int = Field(
        description="Rows published, which is Plan's own population for this read."
    )
    by_stage_state: Dict[str, int] = Field(
        description=(
            "Every `StageState` value as a key, including the zeros, so a renderer cannot "
            "have to guess which keys exist and a state that drops to zero does not vanish "
            "from the response. Sums to `total`."
        )
    )
    by_requirement: Dict[str, int] = Field(
        description=(
            "Every `BusinessCaseRequirement` value as a key, on the same terms. Sums to "
            "`total`."
        )
    )
    plan: JoinStoreRead
    lifecycle: JoinStoreRead
    business_cases: JoinStoreRead
    live: bool = Field(
        description=(
            "True only when ALL THREE reads above succeeded. A joined response has three "
            "ways to be partly blind, so this is the conjunction and the per-store blocks "
            "are where a reader finds out which one failed."
        )
    )
    source: str = Field(
        description="The three store sources, in order, joined by `+`."
    )
    note: Optional[str] = Field(
        None,
        description=(
            "States which stores answered and which did not, plus the caveats that qualify "
            "the counts. Always populated."
        ),
    )


def _zeroed(enum_cls) -> Dict[str, int]:
    """Every value of a str Enum mapped to 0. The total-bucket starting point."""
    return {member.value: 0 for member in enum_cls}


def stage_state_buckets() -> Dict[str, int]:
    """A zero bucket per `StageState`. Exported so the producer cannot hand-type the keys."""
    return _zeroed(StageState)


def requirement_buckets() -> Dict[str, int]:
    """A zero bucket per `BusinessCaseRequirement`, on the same terms."""
    return _zeroed(BusinessCaseRequirement)


def describe_stage(stage: Optional[LifecycleStage]) -> Tuple[Optional[str], Optional[int]]:
    """(band, 1-based pipeline position) for a stage, or (None, None) for no stage.

    DERIVED from `band_of` / `position_of` rather than restated, which is the whole reason
    those two helpers exist in the lifecycle model.
    """
    if stage is None:
        return None, None
    return band_of(stage), position_of(stage)

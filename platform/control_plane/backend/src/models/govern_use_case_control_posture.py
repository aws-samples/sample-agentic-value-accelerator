"""Whether the controls a use case's TIER REQUIRES are actually in place.

THE PROBLEM THIS SOLVES
-----------------------
`models/govern_use_case_tiering.py` answers "what controls does this tier require" -
`effective_controls(tier)` returns 11 policies, 5 testing items, an approver, an oversight
model and a revalidation cadence for a Tier 4 use case. It says nothing about whether any of
them is in place, and nothing in the platform did.

So this module asks the other half: for each control the tier requires, IS IT THERE?

WHY THE ARITHMETIC IS THE DELIVERABLE, NOT THE SIGNALS
------------------------------------------------------
The AI Trust platform this methodology came from computed a `securityPct` that **reached
300%**. The mechanism is worth stating because it is easy to reproduce: it summed a
CUMULATIVE set against a REPLACE set and divided by a denominator belonging to neither.

This methodology has two kinds of dimension and they are not commensurable:

* POLICIES and TESTING **accumulate**. A Tier 4 use case owes 11 + 5 = 16 items, every one
  of which is a separate obligation you can point at.
* APPROVER, OVERSIGHT and REVALIDATION **replace**. A Tier 4 use case owes exactly ONE
  approver, ONE oversight model and ONE cadence - not four of each accumulated up the
  ladder.

Add 16 and 3 and divide by anything and the number means nothing. So:

1. **The two kinds are counted SEPARATELY and never summed into one denominator.**
   `ControlPosture` publishes `cumulative` and `replace` as distinct blocks.
2. **Every percentage states its denominator and that denominator is the OBSERVED subset.**
   A control AVA cannot observe is excluded from both numerator and denominator, exactly as
   `readiness_pct` excludes unmeasurable requirements - because folding unknowns into a
   denominator reports a platform gap as a control failure.
3. **The partition is asserted, not assumed.** `in_place + not_in_place + not_observable ==
   total` per block, checked in the model rather than trusted.

THREE STATES, AND THE THIRD IS MOST OF THEM TODAY
-------------------------------------------------
Same three-valued shape the gate engine and the evidence engine already use, for the same
reason: a boolean cannot say "nobody can measure this".

* `IN_PLACE` - observed present, by a NAMED signal.
* `NOT_IN_PLACE` - observed absent. Actionable: somebody can go and do it.
* `NOT_OBSERVABLE` - AVA holds no signal for this control. NOT a failure, and never rendered
  as one: no amount of work on the use case turns it green, because the gap is in the
  platform. Each one carries the reason.

MOST OF THE SET IS NOT OBSERVABLE AND THE MODULE SAYS SO LOUDLY. "Staffed hours", "Screens",
"Red team", "Rehearsed containment" and "One approval per action" are organisational facts
with no AWS-side signal. Publishing a posture percentage that quietly treated those as
failures would tell an operator their Tier 4 system is 25% controlled when the truth is that
AVA can see 4 of its 19 obligations. That difference is the whole point of the module.
"""

from __future__ import annotations

from enum import Enum
from typing import Dict, List, Optional, Tuple

from pydantic import BaseModel, Field, model_validator


class ControlState(str, Enum):
    """Whether one required control is in place. Three-valued, deliberately."""

    IN_PLACE = "in-place"
    NOT_IN_PLACE = "not-in-place"
    #: AVA holds no signal for this control. A PLATFORM gap, not a use-case failure.
    NOT_OBSERVABLE = "not-observable"


class ControlKind(str, Enum):
    """Which arithmetic a dimension obeys. The distinction the 300% defect ignored."""

    #: POLICIES and TESTING: every item from Tier 1 up to this tier is owed.
    CUMULATIVE = "cumulative"
    #: APPROVER, OVERSIGHT, REVALIDATION: exactly one, taken from this tier alone.
    REPLACE = "replace"


class ControlObservation(BaseModel):
    """One required control, and whether it was found."""

    dimension: str = Field(
        description="approver | oversight | policies | testing | revalidation."
    )
    kind: ControlKind
    item: str = Field(description="The control as the methodology words it.")
    introduced_at_tier: Optional[int] = Field(
        None,
        description=(
            "For a CUMULATIVE item, the tier that introduced it - so a reader can see which "
            "obligations are inherited from below rather than added by this tier. Null for "
            "a REPLACE dimension, which has no ladder."
        ),
    )
    state: ControlState
    signal: Optional[str] = Field(
        None,
        description=(
            "The named signal that decided an IN_PLACE or NOT_IN_PLACE state - an API, a "
            "store, a tag. MANDATORY on both of those states and null on NOT_OBSERVABLE: a "
            "verdict with no signal behind it is an assertion, and this module exists "
            "because the platform it was ported from made exactly those."
        ),
    )
    reason: str = Field(
        description=(
            "Why this state. On NOT_OBSERVABLE it must say what AVA would need, so the gap "
            "is a decision an operator can price rather than a blank."
        )
    )

    @model_validator(mode="after")
    def _signal_accompanies_an_observation(self) -> "ControlObservation":
        """An observed state owes a signal; an unobservable one must not claim any.

        Checked in the MODEL rather than in each observer, because this is the invariant the
        whole surface rests on: an `IN_PLACE` with no signal is indistinguishable from an
        assumption, and that is precisely the defect in the ported table where nine checks
        returned true with nothing behind them.
        """
        if self.state is ControlState.NOT_OBSERVABLE:
            if self.signal is not None:
                raise ValueError(
                    f"{self.item!r} is NOT_OBSERVABLE but names signal {self.signal!r}. "
                    "If a signal exists the state is in-place or not-in-place."
                )
        elif not (self.signal or "").strip():
            raise ValueError(
                f"{self.item!r} is {self.state.value} with no signal. An observed verdict "
                "owes the thing that observed it."
            )
        if not (self.reason or "").strip():
            raise ValueError(f"{self.item!r} carries no reason")
        return self


class ControlBlock(BaseModel):
    """One ARITHMETIC CLASS of controls: cumulative, or replace. Never both.

    The two blocks are published separately and their counts are never added, because the
    sets are not commensurable - 16 accumulated policy and testing obligations and 3
    single-slot dimensions do not share a denominator. Summing them is how the source
    platform's posture percentage reached 300%.
    """

    kind: ControlKind
    observations: List[ControlObservation] = Field(default_factory=list)
    in_place: int = 0
    not_in_place: int = 0
    not_observable: int = 0
    total: int = 0
    observed_denominator: int = Field(
        description=(
            "in_place + not_in_place. The only defensible denominator for this block: a "
            "control AVA cannot observe is excluded from BOTH sides rather than counted as "
            "a failure, exactly as `readiness_pct` excludes unmeasurable requirements."
        )
    )
    pct_of_observed: Optional[float] = Field(
        None,
        description=(
            "in_place / (in_place + not_in_place), as a percentage - so the denominator is "
            "the OBSERVED subset and nothing unmeasurable is folded in. NULL when nothing "
            "in this block could be observed, because 0 of 0 is not 0% and rendering it as "
            "0% would report a platform gap as total control failure.\n\n"
            "NEVER RENDER THIS WITHOUT `coverage_pct` BESIDE IT. On a Tier 4 use case this "
            "field reads 100.0 off a denominator of ONE out of sixteen obligations - which "
            "is an honest number and a catastrophic chip. The pair is the answer; either "
            "one alone is a misreading waiting to happen."
        ),
    )
    coverage_pct: float = Field(
        description=(
            "observed_denominator / total, as a percentage: how much of this block's "
            "obligation AVA can see at all. THE COMPANION TO `pct_of_observed` AND NOT "
            "OPTIONAL, because that field is a share of this one. 'Every control we can see "
            "is in place, and we can see 6% of them' is the honest sentence; '100%' is not."
        )
    )
    basis: str = Field(
        description="What the percentage was computed over, in words. Published beside it "
        "because the number alone cannot say which denominator it used."
    )

    @model_validator(mode="after")
    def _counts_partition_the_observations(self) -> "ControlBlock":
        """THE ACCOUNTING IDENTITY. Every observation is in exactly one state.

        Asserted rather than trusted. A posture surface that loses a control between its
        list and its counts is how an obligation disappears from a dashboard while every
        test stays green - and the three filters that produce these counts are exactly the
        sort of code where an `elif` chain silently drops a case.
        """
        states = [o.state for o in self.observations]
        expected = (
            sum(1 for s in states if s is ControlState.IN_PLACE),
            sum(1 for s in states if s is ControlState.NOT_IN_PLACE),
            sum(1 for s in states if s is ControlState.NOT_OBSERVABLE),
        )
        actual = (self.in_place, self.not_in_place, self.not_observable)
        if actual != expected:
            raise ValueError(
                f"{self.kind.value} counts {actual} do not match the observations "
                f"{expected}"
            )
        if self.total != len(self.observations):
            raise ValueError(
                f"{self.kind.value} total {self.total} != {len(self.observations)} observations"
            )
        if sum(actual) != self.total:
            raise ValueError(
                f"{self.kind.value} states sum to {sum(actual)} but total is {self.total}"
            )
        if self.observed_denominator != self.in_place + self.not_in_place:
            raise ValueError(
                f"{self.kind.value} observed denominator {self.observed_denominator} != "
                f"in_place + not_in_place ({self.in_place + self.not_in_place})"
            )
        # And the percentage must be null exactly when there is nothing to divide by.
        if self.observed_denominator == 0 and self.pct_of_observed is not None:
            raise ValueError(
                f"{self.kind.value} published {self.pct_of_observed}% over an empty "
                "denominator. 0 of 0 is not 0%."
            )
        if self.observed_denominator > 0 and self.pct_of_observed is None:
            raise ValueError(
                f"{self.kind.value} observed {self.observed_denominator} control(s) and "
                "published no percentage"
            )
        # Coverage must agree with the counts it is derived from, or the pair that makes
        # `pct_of_observed` readable is itself wrong.
        expected_coverage = (
            round(self.observed_denominator / self.total * 100, 1) if self.total else 0.0
        )
        if abs(self.coverage_pct - expected_coverage) > 0.05:
            raise ValueError(
                f"{self.kind.value} coverage {self.coverage_pct}% does not match "
                f"{self.observed_denominator}/{self.total} ({expected_coverage}%)"
            )
        return self


def build_block(kind: ControlKind, observations: List[ControlObservation]) -> ControlBlock:
    """Count one block. The ONLY place these counts are computed."""
    in_place = sum(1 for o in observations if o.state is ControlState.IN_PLACE)
    not_in_place = sum(1 for o in observations if o.state is ControlState.NOT_IN_PLACE)
    not_observable = sum(
        1 for o in observations if o.state is ControlState.NOT_OBSERVABLE
    )
    total = len(observations)
    denominator = in_place + not_in_place
    pct = round(in_place / denominator * 100, 1) if denominator else None
    coverage = round(denominator / total * 100, 1) if total else 0.0
    # THE BASIS LEADS WITH COVERAGE, NOT WITH THE SCORE, and that ordering is deliberate: a
    # Tier 4 use case reports `pct_of_observed = 100.0` off a denominator of one out of
    # sixteen, so a sentence that opens "100% in place" is read and believed before the
    # qualifier arrives. Say how much is visible first.
    if denominator == 0:
        basis = (
            f"AVA can observe NONE of the {total} {kind.value} control(s) this tier "
            "requires, so there is no denominator and no percentage. This is NOT 0% in "
            "place - nothing was measured."
        )
    elif not_observable:
        basis = (
            f"AVA can observe {denominator} of the {total} {kind.value} control(s) this "
            f"tier requires ({coverage}% coverage); of those, {in_place} "
            f"{'is' if in_place == 1 else 'are'} in place. The other {not_observable} "
            f"{'is' if not_observable == 1 else 'are'} excluded from both sides of that "
            "fraction rather than counted as failures - see each one's reason."
        )
    else:
        basis = (
            f"{in_place} of {total} {kind.value} control(s) in place. Every control this "
            "tier requires in this class is observable, so the denominator is the whole "
            "obligation."
        )
    return ControlBlock(
        kind=kind,
        observations=observations,
        in_place=in_place,
        not_in_place=not_in_place,
        not_observable=not_observable,
        total=total,
        observed_denominator=denominator,
        pct_of_observed=pct,
        coverage_pct=coverage,
        basis=basis,
    )


class ControlPosture(BaseModel):
    """Whether a use case's tier-required controls are in place. Two blocks, never summed."""

    use_case_id: str
    tier: Optional[int] = Field(
        None,
        description=(
            "The RECORDED tier whose control set this is. Null means no tier is recorded, "
            "and then there is no control set to check against - deliberately NOT Tier 1's, "
            "because publishing the lightest control set for an unassessed use case would "
            "hand it a posture it is not entitled to."
        ),
    )
    tier_label: Optional[str] = None
    tier_is_signed: Optional[bool] = None
    cumulative: Optional[ControlBlock] = Field(
        None, description="POLICIES and TESTING: every item from Tier 1 up to this tier."
    )
    replace: Optional[ControlBlock] = Field(
        None, description="APPROVER, OVERSIGHT, REVALIDATION: one slot each, this tier only."
    )
    applies: bool = Field(
        description=(
            "False when no tier is recorded or the tier store was unreadable. The two "
            "blocks are then NULL rather than empty, and `reason` says which - an empty "
            "block reads as 'no controls required', which is the most dangerous shape here."
        )
    )
    reason: str = Field(
        description="Why this answer. Mandatory, and the only thing that makes it disputable."
    )

    @model_validator(mode="after")
    def _blocks_are_present_exactly_when_they_apply(self) -> "ControlPosture":
        """No empty block may stand in for an absent one.

        An empty `ControlBlock` would publish `total: 0` and read as "this tier requires no
        controls", which is false for every tier - Tier 1 already owes a read-only allow-list
        and evaluations with thresholds. So when nothing applies the blocks are null.
        """
        if self.applies:
            if self.cumulative is None or self.replace is None:
                raise ValueError(
                    "posture applies but a block is missing; an absent block cannot be "
                    "distinguished from one with no controls"
                )
            if self.cumulative.kind is not ControlKind.CUMULATIVE:
                raise ValueError("the cumulative block does not carry the cumulative kind")
            if self.replace.kind is not ControlKind.REPLACE:
                raise ValueError("the replace block does not carry the replace kind")
            # THE DEFECT THIS WHOLE MODULE IS ORGANISED AROUND: the two blocks must not be
            # the same object or share observations, or a sum over "both" double-counts.
            cum_items = {(o.dimension, o.item) for o in self.cumulative.observations}
            rep_items = {(o.dimension, o.item) for o in self.replace.observations}
            overlap = cum_items & rep_items
            if overlap:
                raise ValueError(
                    f"{sorted(overlap)} appears in BOTH the cumulative and replace blocks. "
                    "The two arithmetics are disjoint by construction; an item in both "
                    "would be counted twice by any reader that adds them."
                )
        else:
            if self.cumulative is not None or self.replace is not None:
                raise ValueError(
                    "posture does not apply but a block was published; publish null, not an "
                    "empty block, which reads as 'no controls required'"
                )
        if not (self.reason or "").strip():
            raise ValueError("every posture owes a reason")
        return self


#: THE COMBINED FIGURE IS DELIBERATELY ABSENT, and this constant is the explanation a reader
#: will come looking for. There is no `posture_pct` on `ControlPosture` because any single
#: number over both blocks has to pick a denominator, and no denominator is defensible: 16
#: accumulated policy/testing obligations and 3 single-slot dimensions are different kinds of
#: thing. The source platform's `securityPct` did pick one and reached 300%.
#:
#: If a consumer wants one headline, the honest one is a PAIR - "7 of 9 observable policy and
#: testing controls, 2 of 3 oversight dimensions" - which is what `basis` gives on each block.
NO_COMBINED_PERCENTAGE = (
    "There is deliberately no single posture percentage. POLICIES and TESTING accumulate "
    "(a Tier 4 use case owes sixteen separate items) while APPROVER, OVERSIGHT and "
    "REVALIDATION replace (it owes exactly one of each), so the two sets share no "
    "denominator. The platform this methodology came from summed them anyway and reached "
    "300%. Read the two blocks' own figures instead."
)

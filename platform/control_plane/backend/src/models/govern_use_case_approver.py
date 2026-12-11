"""Who must sign a stage transition, when the stage and the tier each name an approver.

THE PROBLEM THIS SOLVES
-----------------------
Two approver maps exist in this module and they are indexed on DIFFERENT AXES:

* `models/govern_use_case_gates.py` names an approver per TRANSITION - CRO at
  Risk Assessed, Security Team at Threat Modeled, MRM Committee at Reviewed and again at
  Deployed, AI Governance Committee at Approved, Platform Engineering at Onboarding. This
  came from the AI Trust platform's `ADVANCE_REQUIREMENTS` table and says *which gate* is
  being passed.
* `models/govern_use_case_tiering.py` names an approver per TIER - Business owner at
  Tier 1, AI risk (2nd line) at Tier 2, AI governance committee at Tier 3, "Committee, CRO
  signs off" at Tier 4. This is the operator's own methodology and says *how senior the
  sign-off has to be* for a system of this consequence.

Neither is wrong and they are not duplicates. The operator's statement is explicit - "the
tier sets the approver, oversight, policies, testing and revalidation" - so the tier is
authoritative about seniority. But a stage gate also encodes WHO holds the specific
competence: Security Team signs a threat model because they are the people who can read
one, not because the system is of some consequence.

SO THE EFFECTIVE APPROVER IS THE MORE SENIOR OF THE TWO, AND BOTH ARE PUBLISHED.
Silently replacing the stage approver with the tier's would lose the competence signal, and
silently keeping the stage's would let a Tier 4 payment agent be signed off by Platform
Engineering at Onboarding. Taking the max over a stated seniority ladder keeps both facts
and makes the choice auditable - the response says which map won and why.

WHAT THIS DELIBERATELY DOES NOT DO
----------------------------------
It does not invent an approver when neither map names one. Four of the eight transitions
carry `approver=None` (auto-advancing steps), and when the tier is unknown there is nothing
to escalate to - so the answer is None with a reason, never a default to the most senior
name available. An approver fabricated to fill a field is a signature nobody gave.

It also does not resolve anything from an UNSIGNED tier. A computed tier is a prediction;
a recorded tier is a decision somebody put their name to. Escalating a sign-off requirement
on the strength of a prediction would let the platform invent an obligation, so a computed
tier raises the requirement only as ADVISORY and says so.
"""

from __future__ import annotations

from enum import Enum
from typing import Dict, List, Optional, Tuple

from pydantic import BaseModel, Field


class ApproverSource(str, Enum):
    """Which map produced the effective approver."""

    TIER = "tier"
    STAGE = "stage"
    #: Both named the same body, so the question of which won does not arise.
    BOTH_AGREE = "both-agree"
    #: Neither names one. An auto-advancing transition at an untiered use case.
    NEITHER = "neither"


#: The seniority ladder, lowest first. The ONLY ordering in this file, and it is data so it
#: can be calibrated - the operator's own note says "calibrate factors, tiers and controls
#: to your risk appetite and policy", and the same applies to who outranks whom.
#:
#: A body absent from this ladder is UNRANKED, which is treated as "cannot be compared"
#: rather than "lowest" - see `_rank`. Defaulting an unknown body to the bottom would let a
#: renamed committee be quietly outranked by a business owner.
APPROVER_SENIORITY: Tuple[str, ...] = (
    "Business owner",
    "Platform Engineering",
    "Security Team",
    "AI risk (2nd line)",
    "MRM Committee",
    "AI governance committee",
    # CRO sits ABOVE the committees and BELOW "Committee, CRO signs off", and the placement
    # is the Tier 4 row's own reading: that tier requires the committee AND the CRO, so a
    # stage naming the CRO alone is still escalated by a Tier 4 use case rather than
    # satisfying it. Above the committees because the gate table puts the CRO on Risk
    # Assessed, the earliest human gate, which only makes sense as an individual
    # accountable officer rather than a standing body.
    #
    # ADDED 2026-11-25 because the accounting identity gate caught its absence: the gate
    # table names "CRO" and the ladder did not rank it, so every transition out of Risk
    # Assessed would have resolved as AMBIGUOUS with no approver chosen. That is the gate
    # working - an unranked body is deliberately not treated as a junior one, so the
    # omission surfaced as a refusal to choose rather than as a silent demotion.
    "CRO",
    "Committee, CRO signs off",
)

#: Bodies the two maps spell differently for what is arguably the same function. Mapped
#: rather than merged, because "AI governance committee" (the tier's Tier 3 body) and
#: "AI Governance Committee" (the gate table's Approved-stage body) differ only in case and
#: almost certainly are the same people - whereas "MRM Committee" is a distinct body that
#: happens to sit at a similar level, and collapsing those two would be a real error.
_CANONICAL: Dict[str, str] = {
    "ai governance committee": "AI governance committee",
}


def canonicalise(name: Optional[str]) -> Optional[str]:
    """Normalise an approver name for comparison. Returns None unchanged.

    Case-folding ONLY through the explicit `_CANONICAL` map, not blanket `.lower()`
    matching: two bodies whose names differ by more than case are different bodies, and a
    fuzzy match here would silently merge them. This is the same reasoning the model
    enforcement module applies to inference profiles, where a prefix match would change
    which model served a request.
    """
    if name is None:
        return None
    stripped = name.strip()
    if not stripped:
        return None
    return _CANONICAL.get(stripped.lower(), stripped)


def _rank(name: Optional[str]) -> Optional[int]:
    """Position on the seniority ladder, or None when the body is not on it.

    None is NOT zero. An unranked body cannot be compared, and the caller must say so
    rather than pick a winner - which is why `resolve_approver` has an `ambiguous` arm.
    """
    canon = canonicalise(name)
    if canon is None:
        return None
    try:
        return APPROVER_SENIORITY.index(canon)
    except ValueError:
        return None


class EffectiveApprover(BaseModel):
    """Who must sign, which map said so, and what the other map said."""

    approver: Optional[str] = Field(
        None,
        description=(
            "The body that must sign this transition. Null when NEITHER map names one - "
            "an auto-advancing step at an untiered use case - and never defaulted to a "
            "name, because an approver invented to fill a field is a signature nobody gave."
        ),
    )
    source: ApproverSource
    stage_approver: Optional[str] = Field(
        None, description="What the transition's own gate named. Published even when it lost."
    )
    tier_approver: Optional[str] = Field(
        None, description="What the tier's control set named. Published even when it lost."
    )
    tier: Optional[int] = Field(
        None, description="The tier the tier-side approver came from. Null when untiered."
    )
    tier_is_signed: bool = Field(
        description=(
            "Whether the tier used here was RECORDED by a named approver on a date, or "
            "merely computed. A computed tier is a prediction and raises the requirement "
            "only as advisory - see `advisory`."
        )
    )
    advisory: bool = Field(
        description=(
            "True when the escalation rests on an UNSIGNED tier. The platform may suggest "
            "a more senior sign-off from a computed tier but must not manufacture the "
            "obligation, so a consumer should render this as a recommendation."
        )
    )
    ambiguous: bool = Field(
        default=False,
        description=(
            "True when the two maps named bodies that cannot be ranked against each other "
            "- at least one is absent from APPROVER_SENIORITY. Both are then published and "
            "neither is chosen, because picking one would be arbitrary."
        ),
    )
    reason: str = Field(
        description="Why this answer, in a sentence an operator can act on or dispute."
    )
    candidates: List[str] = Field(
        default_factory=list,
        description=(
            "Every body named by either map, for the ambiguous case where no single "
            "effective approver can be stated."
        ),
    )


def resolve_approver(
    stage_approver: Optional[str],
    tier_approver: Optional[str],
    *,
    tier: Optional[int] = None,
    tier_is_signed: bool = False,
) -> EffectiveApprover:
    """Reconcile the transition's approver with the tier's.

    The rules, in order:

    1. **Neither names one** -> None, with a reason. Not an error: four of the eight
       transitions auto-advance and name no approver at all.
    2. **Only one names one** -> that one. No comparison to make.
    3. **Both name the same body** (after canonicalisation) -> that body, `BOTH_AGREE`.
    4. **Both name different, rankable bodies** -> the MORE SENIOR, and the loser is still
       published. This is the case the operator's methodology decides: the tier sets how
       senior the sign-off must be, so a Tier 4 system cannot be signed off by whoever the
       stage table happened to name.
    5. **Both name bodies that cannot be ranked** -> `ambiguous`, both published, neither
       chosen. An unranked body is not a junior one.

    `advisory` is set whenever the TIER's approver won and the tier was not signed - the
    escalation is then a recommendation rather than a requirement.
    """
    stage_c = canonicalise(stage_approver)
    tier_c = canonicalise(tier_approver)

    if stage_c is None and tier_c is None:
        return EffectiveApprover(
            approver=None,
            source=ApproverSource.NEITHER,
            stage_approver=None,
            tier_approver=None,
            tier=tier,
            tier_is_signed=tier_is_signed,
            advisory=False,
            reason=(
                "Neither this transition nor the use case's tier names an approver. "
                "Four of the eight governance transitions advance automatically and name "
                "none, and an untiered use case has no tier-side approver to escalate to. "
                "Deliberately not defaulted to a name."
            ),
        )

    if tier_c is None:
        return EffectiveApprover(
            approver=stage_c,
            source=ApproverSource.STAGE,
            stage_approver=stage_c,
            tier_approver=None,
            tier=tier,
            tier_is_signed=tier_is_signed,
            advisory=False,
            reason=(
                f"{stage_c} signs this transition, from the gate table. The use case has "
                "no tier, so there is no seniority floor to apply - record a tier to get "
                "one."
            ),
        )

    if stage_c is None:
        return EffectiveApprover(
            approver=tier_c,
            source=ApproverSource.TIER,
            stage_approver=None,
            tier_approver=tier_c,
            tier=tier,
            tier_is_signed=tier_is_signed,
            advisory=not tier_is_signed,
            reason=(
                f"{tier_c} signs this transition, set by the use case's tier. The "
                "transition itself names no approver"
                + (
                    " - and because the tier is computed rather than recorded, treat this "
                    "as a recommendation until somebody signs the tier."
                    if not tier_is_signed
                    else "."
                )
            ),
        )

    if stage_c == tier_c:
        return EffectiveApprover(
            approver=stage_c,
            source=ApproverSource.BOTH_AGREE,
            stage_approver=stage_c,
            tier_approver=tier_c,
            tier=tier,
            tier_is_signed=tier_is_signed,
            advisory=False,
            reason=(
                f"{stage_c} signs this transition. The gate table and the tier's control "
                "set name the same body, so which one governs does not arise."
            ),
        )

    stage_rank, tier_rank = _rank(stage_c), _rank(tier_c)
    if stage_rank is None or tier_rank is None:
        unranked = [n for n, r in ((stage_c, stage_rank), (tier_c, tier_rank)) if r is None]
        return EffectiveApprover(
            approver=None,
            source=ApproverSource.NEITHER,
            stage_approver=stage_c,
            tier_approver=tier_c,
            tier=tier,
            tier_is_signed=tier_is_signed,
            advisory=False,
            ambiguous=True,
            candidates=[stage_c, tier_c],
            reason=(
                f"The gate table names {stage_c} and the tier names {tier_c}, and "
                f"{' and '.join(unranked)} {'is' if len(unranked) == 1 else 'are'} not on "
                "the seniority ladder - so neither can be said to outrank the other and "
                "neither is chosen. Both must sign, or add the missing body to "
                "APPROVER_SENIORITY. An unranked body is not a junior one."
            ),
        )

    if tier_rank > stage_rank:
        return EffectiveApprover(
            approver=tier_c,
            source=ApproverSource.TIER,
            stage_approver=stage_c,
            tier_approver=tier_c,
            tier=tier,
            tier_is_signed=tier_is_signed,
            advisory=not tier_is_signed,
            reason=(
                f"{tier_c} signs this transition rather than {stage_c}: the tier sets how "
                "senior the sign-off must be, and for a use case of this consequence the "
                "gate table's approver is not senior enough"
                + (
                    ". The tier is computed rather than recorded, so treat the escalation "
                    "as a recommendation until somebody signs the tier."
                    if not tier_is_signed
                    else "."
                )
            ),
        )

    return EffectiveApprover(
        approver=stage_c,
        source=ApproverSource.STAGE,
        stage_approver=stage_c,
        tier_approver=tier_c,
        tier=tier,
        tier_is_signed=tier_is_signed,
        advisory=False,
        reason=(
            f"{stage_c} signs this transition. The gate table's approver already outranks "
            f"the tier's floor of {tier_c}, which is normal on the stages that need a "
            "specific competence rather than a particular seniority - a threat model is "
            "read by the people who can read one."
        ),
    )

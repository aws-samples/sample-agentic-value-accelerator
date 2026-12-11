"""Gates for approver resolution: the tier sets seniority, the stage sets competence.

WHY THIS NEEDED ITS OWN MODULE AND ITS OWN GATES. Two approver maps existed on different
axes - one per transition (from the ported gate table), one per tier (the operator's
methodology) - and the two obvious resolutions are both wrong:

* Replace the stage's with the tier's, and Security Team stops signing threat models.
* Keep the stage's, and a Tier 4 payment agent is signed off by Platform Engineering at
  Onboarding because that is what the ported table happened to say.

The tests below pin the third answer: take the more senior, publish both, and say which won.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from models.govern_use_case_approver import (  # noqa: E402
    APPROVER_SENIORITY,
    ApproverSource,
    EffectiveApprover,
    canonicalise,
    resolve_approver,
)
from models.govern_use_case_gates import GATE_REQUIREMENTS  # noqa: E402
from models.govern_use_case_tiering import RiskTier, effective_controls  # noqa: E402


# ───────────────────────── the ladder itself ─────────────────────────


def test_the_ladder_is_data_so_it_can_be_calibrated():
    """The operator's own note asks for calibration, so the ordering must not be code.

    `APPROVER_SENIORITY` is a module-level tuple precisely so a GRC team can reorder it
    without touching the resolution logic - the source methodology says "calibrate factors,
    tiers and controls to your risk appetite and policy", and who outranks whom is part of
    that.
    """
    assert isinstance(APPROVER_SENIORITY, tuple)
    assert len(APPROVER_SENIORITY) >= 4
    # No duplicates: a body appearing twice would make `.index()` return the first and
    # silently ignore the second position.
    assert len(set(APPROVER_SENIORITY)) == len(APPROVER_SENIORITY)


def test_every_body_either_map_names_is_on_the_ladder():
    """THE ACCOUNTING IDENTITY. An unrankable body produces `ambiguous`, which is honest but
    useless to an operator - so neither map should be able to name one in practice. This
    test is what turns "we handle the ambiguous case" into "the ambiguous case does not
    arise with the shipped data", and it fails the moment either map gains a body the
    ladder does not rank.
    """
    from_gates = {
        canonicalise(g.approver)
        for g in GATE_REQUIREMENTS.values()
        if getattr(g, "approver", None) is not None
    }
    from_tiers = set()
    for tier in RiskTier:
        controls = effective_controls(tier)
        name = canonicalise(getattr(controls, "approver", None))
        if name:
            from_tiers.add(name)

    ladder = set(APPROVER_SENIORITY)
    missing_gate = sorted(from_gates - ladder)
    missing_tier = sorted(from_tiers - ladder)
    assert not missing_gate, (
        f"the gate table names {missing_gate}, which APPROVER_SENIORITY does not rank - "
        "every transition at those stages would resolve as ambiguous"
    )
    assert not missing_tier, (
        f"the tier control sets name {missing_tier}, which APPROVER_SENIORITY does not rank"
    )
    # And the ladder must not be padded with bodies nothing names, which would make the
    # identity above pass vacuously while the ordering drifts from reality.
    assert from_gates, "parsed no approvers out of the gate table - the walk is broken"
    assert from_tiers, "parsed no approvers out of the tier control sets - the walk is broken"


def test_canonicalisation_folds_only_the_named_collision():
    """Case-folding through an explicit map, never a blanket `.lower()` comparison.

    The one real collision is "AI Governance Committee" (gate table) vs "AI governance
    committee" (tier) - the same body. But "MRM Committee" is a DIFFERENT body that sits at
    a similar level, and a fuzzy matcher that merged those two would silently make one
    signature stand in for the other. Same reasoning the model-enforcement module applies
    to inference profiles, where a prefix match changes which model serves a request.
    """
    assert canonicalise("AI Governance Committee") == canonicalise("AI governance committee")
    assert canonicalise("MRM Committee") != canonicalise("AI governance committee")
    assert canonicalise("  Security Team  ") == "Security Team"
    # Blank and None are absent, not a body named "".
    assert canonicalise(None) is None
    assert canonicalise("   ") is None


# ───────────────────────── resolution rules ─────────────────────────


def test_neither_map_naming_an_approver_yields_none_not_a_default():
    """An approver invented to fill a field is a signature nobody gave."""
    r = resolve_approver(None, None, tier=None, tier_is_signed=False)
    assert r.approver is None
    assert r.source is ApproverSource.NEITHER
    assert r.advisory is False
    assert "not defaulted" in r.reason.lower()
    # The most senior name available must NOT appear - that is the failure mode.
    assert APPROVER_SENIORITY[-1] not in (r.approver or "")


def test_only_one_map_naming_an_approver_uses_it_with_no_comparison():
    stage_only = resolve_approver("Security Team", None, tier=None, tier_is_signed=False)
    assert stage_only.approver == "Security Team"
    assert stage_only.source is ApproverSource.STAGE
    assert stage_only.advisory is False

    tier_only = resolve_approver(None, "Business owner", tier=1, tier_is_signed=True)
    assert tier_only.approver == "Business owner"
    assert tier_only.source is ApproverSource.TIER


def test_agreement_is_reported_as_agreement_not_as_one_side_winning():
    """`BOTH_AGREE` exists so a reader is not told the tier "overrode" an identical value."""
    r = resolve_approver(
        "AI Governance Committee", "AI governance committee", tier=3, tier_is_signed=True
    )
    assert r.source is ApproverSource.BOTH_AGREE
    assert r.approver == "AI governance committee"
    assert r.advisory is False


def test_the_tier_escalates_a_junior_stage_approver():
    """THE RULE THE OPERATOR'S METHODOLOGY DECIDES. "The tier sets the approver" - so a
    Tier 4 system cannot be signed off by whoever the ported stage table happened to name.
    """
    r = resolve_approver(
        "Platform Engineering", "Committee, CRO signs off", tier=4, tier_is_signed=True
    )
    assert r.approver == "Committee, CRO signs off"
    assert r.source is ApproverSource.TIER
    # THE LOSER IS STILL PUBLISHED. Dropping it would lose the competence signal.
    assert r.stage_approver == "Platform Engineering"
    assert r.tier_approver == "Committee, CRO signs off"


def test_a_senior_stage_approver_is_not_demoted_by_a_low_tier():
    """The max is a FLOOR, not a replacement. A Tier 1 use case at the Reviewed gate still
    needs the MRM Committee, because that stage needs that competence regardless of
    consequence.
    """
    r = resolve_approver("MRM Committee", "Business owner", tier=1, tier_is_signed=True)
    assert r.approver == "MRM Committee"
    assert r.source is ApproverSource.STAGE
    assert r.tier_approver == "Business owner"


def test_an_unrankable_body_is_ambiguous_and_never_silently_outranked():
    """An unranked body is NOT a junior one.

    If `_rank` returned 0 or -1 for an unknown name, a renamed committee would be quietly
    outranked by "Business owner" and the escalation would run the wrong way - which is
    worse than refusing to choose.
    """
    r = resolve_approver("Some New Board", "AI risk (2nd line)", tier=2, tier_is_signed=True)
    assert r.ambiguous is True
    assert r.approver is None, "neither may be chosen when they cannot be ranked"
    assert set(r.candidates) == {"Some New Board", "AI risk (2nd line)"}
    assert "not on the seniority ladder" in r.reason


# ───────────────────────── signed vs computed ─────────────────────────


def test_an_escalation_from_an_UNSIGNED_tier_is_advisory():
    """A computed tier is a prediction; a recorded tier is a decision somebody signed.

    The platform may SUGGEST a more senior sign-off from a computed tier but must not
    manufacture the obligation - otherwise an unconfirmed factor set, seeded from a
    provisional methodology, silently creates a committee requirement nobody agreed to.
    """
    computed = resolve_approver(
        "Platform Engineering", "Committee, CRO signs off", tier=4, tier_is_signed=False
    )
    assert computed.approver == "Committee, CRO signs off"
    assert computed.advisory is True
    assert "recommendation" in computed.reason

    signed = resolve_approver(
        "Platform Engineering", "Committee, CRO signs off", tier=4, tier_is_signed=True
    )
    assert signed.approver == "Committee, CRO signs off"
    assert signed.advisory is False
    assert "recommendation" not in signed.reason


def test_advisory_is_only_set_when_the_TIER_won():
    """A stage-side answer owes nothing to the tier, so it is never advisory - even when
    the tier is unsigned. Setting `advisory` on a stage win would make an ordinary
    transition look provisional.
    """
    stage_won = resolve_approver(
        "MRM Committee", "Business owner", tier=1, tier_is_signed=False
    )
    assert stage_won.source is ApproverSource.STAGE
    assert stage_won.advisory is False

    agree = resolve_approver(
        "Security Team", "Security Team", tier=2, tier_is_signed=False
    )
    assert agree.source is ApproverSource.BOTH_AGREE
    assert agree.advisory is False


# ───────────────────────── shape ─────────────────────────


@pytest.mark.parametrize(
    "stage,tier_name,tier,signed",
    [
        (None, None, None, False),
        ("Security Team", None, None, False),
        (None, "Business owner", 1, True),
        ("Platform Engineering", "Committee, CRO signs off", 4, False),
        ("MRM Committee", "Business owner", 1, True),
        ("Some New Board", "AI risk (2nd line)", 2, True),
    ],
)
def test_every_outcome_carries_both_inputs_and_a_reason(stage, tier_name, tier, signed):
    """No arm may drop an input or ship a blank reason.

    The reason is the only thing that makes the choice disputable by an operator, and an
    arm that forgot to set it would present an escalation as a bare fact.
    """
    r = resolve_approver(stage, tier_name, tier=tier, tier_is_signed=signed)
    assert isinstance(r, EffectiveApprover)
    assert r.stage_approver == canonicalise(stage)
    assert r.tier_approver == canonicalise(tier_name)
    assert r.tier == tier
    assert r.tier_is_signed is signed
    assert r.reason and len(r.reason) > 30, "every arm owes an actionable reason"
    # `advisory` can only be true when the tier won.
    if r.advisory:
        assert r.source is ApproverSource.TIER

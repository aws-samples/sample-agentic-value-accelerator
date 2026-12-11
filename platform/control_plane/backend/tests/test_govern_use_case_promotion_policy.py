"""Gates on the promotion-readiness policy.

THE POLICY SHIPS BLOCKING NOTHING, which makes most of these tests vacuous unless something
proves they could fail. So every "nothing blocks" assertion here is paired with a POSITIVE
CONTROL that installs a synthetic blocking override and watches the refusal appear. Without
the pair, `test_the_shipped_policy_blocks_nothing` passes identically whether the engine
works or is a stub that returns ALLOW - which is the defect shape this whole branch has been
removing.
"""

from __future__ import annotations

from typing import Dict, List

import pytest

from models.govern_enforcement import Disposition, EnforcementMode
from models.govern_use_case_gates import (
    GATE_REQUIREMENTS,
    RequirementResult,
    RequirementVerdict,
    STAGES_WITHOUT_A_GATE,
    UnmeasurableKind,
)
from models.govern_use_case_lifecycle import (
    LIFECYCLE_TRANSITIONS,
    LifecycleStage,
)
import models.govern_use_case_promotion_policy as policy_mod
from models.govern_use_case_gates import SIGNAL_NONE
from models.govern_use_case_promotion_policy import (
    DEFAULT_DISPOSITIONS,
    SCOPE_ENTRY_EXEMPT,
    SCOPE_IN,
    SCOPE_TARGET_HAS_NO_GATE,
    STAGES_NOT_POLICY_GATED,
    decide_promotion,
    disposition_for,
    enforcement_mode_for,
    enforcing_stages,
    policy_blocks_anything,
    policy_scope,
    promotion_dispositions,
    verdict_class_of,
    verdict_classes,
)


def _result(
    req_id: str,
    verdict: RequirementVerdict,
    kind: UnmeasurableKind | None = None,
    name: str = "synthetic requirement",
) -> RequirementResult:
    """A minimally-valid RequirementResult. `reason` is mandatory for anything but `met`."""
    return RequirementResult(
        id=req_id,
        name=name,
        verdict=verdict,
        source_check="synthetic.check",
        signal="synthetic:signal",
        unmeasurable_kind=kind,
        reason=None if verdict is RequirementVerdict.MET else "synthetic reason",
    )


# ───────────────────────── the accounting identities ─────────────────────────


def test_every_lifecycle_stage_is_gated_or_explicitly_not_exactly_once():
    """THE ACCOUNTING IDENTITY. A hand-kept exclusion list is not a gate.

    CLAIM BEING DEFENDED: nobody can add a lifecycle stage and have the policy silently not
    cover it, and nobody can delete a stage from `STAGES_NOT_POLICY_GATED` to make a problem
    go away. CLAUDE.md records 29 unsafe lists across 19 files in this repo, all the same
    shape - a list that sums over itself, where deleting an entry passes. The independent
    population here is the `LifecycleStage` enum.
    """
    gated = set(GATE_REQUIREMENTS)
    not_gated = set(STAGES_NOT_POLICY_GATED)
    all_stages = set(LifecycleStage)

    assert gated & not_gated == set(), (
        "a stage is BOTH gated and declared not-gated: " f"{sorted(s.value for s in gated & not_gated)}"
    )
    assert gated | not_gated == all_stages, (
        "every lifecycle stage must be gated or explicitly exempted with a reason. "
        f"uncovered={sorted(s.value for s in all_stages - gated - not_gated)} "
        f"bogus={sorted(s.value for s in (gated | not_gated) - all_stages)}"
    )
    assert len(gated) == 8, f"expected 8 gate-source stages, found {len(gated)}"
    assert len(not_gated) == 6, f"expected 6 exempt stages, found {len(not_gated)}"


def test_every_exemption_carries_a_real_reason():
    """An exemption without an argument is a waiver, and a waiver rots."""
    thin = {s.value: why for s, why in STAGES_NOT_POLICY_GATED.items() if len(why) < 60}
    assert thin == {}, f"exemption(s) with no real argument behind them: {thin}"


def test_the_revalidated_exemption_agrees_with_the_gate_models_own_reason():
    """Two modules must not disagree about why Revalidated has no gate.

    `STAGES_WITHOUT_A_GATE` is the gate model's statement; `STAGES_NOT_POLICY_GATED` is the
    policy's. If they ever diverge, one of them is a stale copy - the exact failure CLAUDE.md
    records as "a correction that lands in one artefact gets re-introduced from another".
    """
    assert LifecycleStage.REVALIDATED in STAGES_WITHOUT_A_GATE
    assert LifecycleStage.REVALIDATED in STAGES_NOT_POLICY_GATED
    assert "cycle" in STAGES_NOT_POLICY_GATED[LifecycleStage.REVALIDATED].lower()


def test_the_disposition_table_is_total_over_the_derived_verdict_classes():
    """A SEVENTH UnmeasurableKind MUST NOT SILENTLY INHERIT A DISPOSITION.

    `verdict_classes()` is derived from the enums, so a new kind appears there the moment it
    is added. This asserts `DEFAULT_DISPOSITIONS` covers it EXACTLY - no missing key (which
    would fall through to the unknown-class branch) and no stale key (which would be a
    disposition for a class that no longer exists).
    """
    declared = set(DEFAULT_DISPOSITIONS)
    derived = set(verdict_classes())
    assert declared == derived, (
        f"missing a disposition for {sorted(derived - declared)}; "
        f"stale disposition for {sorted(declared - derived)}"
    )


def test_the_verdict_class_axis_covers_every_verdict_and_every_kind():
    """The axis is derived, so this pins WHAT it derives from rather than its length alone."""
    classes = verdict_classes()
    assert len(classes) == 2 + len(UnmeasurableKind), (
        f"expected met + unmet + one per UnmeasurableKind ({len(UnmeasurableKind)}), "
        f"got {len(classes)}"
    )
    assert "met" in classes and "unmet" in classes
    for kind in UnmeasurableKind:
        assert f"unmeasurable:{kind.value}" in classes, kind


def test_every_gated_stage_declares_at_least_one_requirement():
    """The premise of the not-evaluated check: a gate with no requirements cannot be graded.

    Without this, a gate whose requirement tuple emptied would make `requirements_not
    _evaluated` permanently empty, and the empty-population guard below would silently stop
    guarding anything.
    """
    bare = [s.value for s, g in GATE_REQUIREMENTS.items() if len(g.requirements) == 0]
    assert bare == [], f"gate-source stage(s) with zero requirements: {bare}"


# ───────────────────────── scope ─────────────────────────


def test_no_legal_transition_into_a_gated_stage_is_a_demotion():
    """PINS THE SIMPLIFICATION `policy_scope` RESTS ON.

    Scope is "a forward move into a gated stage", implemented WITHOUT any lifecycle-ordering
    comparison, because enumerating `LIFECYCLE_TRANSITIONS` showed that every legal
    transition into a gated stage is forward except `Revalidated -> Deployed`, the
    revalidation cycle. A demotion-exemption branch would have been dead code.

    THAT IS ONLY SAFE WHILE IT STAYS TRUE. The day a backward edge into a gated stage is
    added, `policy_scope` would start gating a correction and nothing else here would notice.
    So the topology is asserted, not assumed.
    """
    order = {stage: i for i, stage in enumerate(LifecycleStage)}
    backward: List[str] = []
    for src, targets in LIFECYCLE_TRANSITIONS.items():
        for target in targets:
            if target in GATE_REQUIREMENTS and order[target] <= order[src]:
                backward.append(f"{src.value} -> {target.value}")

    assert backward == ["Revalidated -> Deployed"], (
        "the set of backward/cyclic transitions into a gated stage changed. `policy_scope` "
        "has no ordering logic because this set had exactly one member; re-read its "
        "docstring and decide whether the new edge should be gated. got: " + repr(backward)
    )


def test_entering_the_lifecycle_is_never_gated():
    """Entry is exempt BY DESIGN, and the design reason is load-bearing.

    The lifecycle service deliberately allows any stage as an entry point so a system that is
    ALREADY deployed can be recorded at Deployed rather than walked through eleven
    transitions that never happened. Gating entry would make onboarding an existing estate
    impossible - the opposite of governing it.
    """
    for stage in LifecycleStage:
        in_scope, reason = policy_scope(None, stage)
        assert in_scope is False, f"entry at {stage.value} was gated"
        assert reason == SCOPE_ENTRY_EXEMPT


def test_moves_to_a_terminal_stage_are_never_gated():
    """Refusing to suspend a use case for being unready would trap the worst use cases."""
    for terminal in (LifecycleStage.SUSPENDED, LifecycleStage.DECOMMISSIONED):
        in_scope, reason = policy_scope(LifecycleStage.DEPLOYED, terminal)
        assert in_scope is False, f"a move to {terminal.value} was gated"
        assert reason == SCOPE_TARGET_HAS_NO_GATE


def test_the_revalidation_cycle_IS_gated():
    """`Revalidated -> Deployed` re-enters the gate where REQ-28 to REQ-31 live."""
    in_scope, reason = policy_scope(LifecycleStage.REVALIDATED, LifecycleStage.DEPLOYED)
    assert in_scope is True and reason == SCOPE_IN


def test_every_gated_stage_is_reachable_by_at_least_one_in_scope_transition():
    """A gate nothing can transition into is a gate the policy can never apply.

    Derived from the transition graph rather than listed, so this cannot pass by agreeing
    with a copy of itself.
    """
    reachable = {
        target
        for targets in LIFECYCLE_TRANSITIONS.values()
        for target in targets
        if target in GATE_REQUIREMENTS
    }
    unreachable = sorted(s.value for s in set(GATE_REQUIREMENTS) - reachable)
    assert unreachable == [], f"gated stage(s) no transition can reach: {unreachable}"


# ───────────────────────── the shipped policy, and its positive control ─────────────────────────


def test_enforcement_is_ON_for_exactly_one_gate_and_it_is_the_funnel_crossing():
    """THE OPERATOR'S DECISION (2026-12-01), AS A CHECKED PROPERTY.

    THIS TEST REPLACES `test_the_shipped_policy_blocks_nothing`, WHICH DID ITS JOB. It
    asserted the policy refused nothing and went red the moment enforcement was enabled -
    which was the point: its failure message said "If that is deliberate, update this test
    AND confirm the `no-signal` disposition is still ALLOW, or four gates are impassable."
    Both halves of that instruction are now assertions below rather than prose.

    WHY `SUBMITTED` IS THE RIGHT GATE, and the decision was nearly recorded against the
    wrong one. Entering a stage evaluates THAT stage's gate, so the transition
    `Submitted -> Risk Assessed` is graded against Risk Assessed's requirements - one of
    which is unwired. The gate the reasoning described is `-> Submitted`: 6 of 6 wired, and
    the funnel-to-governance crossing, reached only from the three pre-governance stages.
    """
    enforcing = enforcing_stages()
    assert enforcing == (LifecycleStage.SUBMITTED,), (
        f"expected enforcement on Submitted alone; enforcing={[s.value for s in enforcing]}. "
        "Adding a gate is a policy decision, so this pin is deliberate."
    )
    assert policy_blocks_anything() is True


def test_the_enforcing_gates_requirements_are_ALL_WIRED_so_it_is_passable():
    """A GATE THAT CANNOT BE PASSED IS NOT A CONTROL, IT IS AN OUTAGE.

    Enforcing `unmet: DENY` on a gate carrying an unwired requirement would be survivable
    (an unwired requirement is `no-signal`, not `unmet`), but enforcing on a gate whose
    requirements can never ALL be answered is how an override becomes the normal path. This
    asserts the chosen gate is fully wired, which is what makes no override necessary.
    """
    for stage in enforcing_stages():
        unwired = [
            r.id for r in GATE_REQUIREMENTS[stage].requirements if r.signal == SIGNAL_NONE
        ]
        assert unwired == [], (
            f"{stage.value} is enforcing but carries unwired requirement(s) {unwired}; it "
            "cannot be satisfied by any use case, so every promotion through it needs an "
            "override - and an override used every time is not a control"
        )


def test_no_signal_stays_ALLOW_everywhere_or_four_gates_are_impassable():
    """THE CONSEQUENCE THE WHOLE DESIGN TURNS ON, now that something does refuse.

    4 of 31 requirements are permanently `unmeasurable:no-signal` and three of them are MEANT
    to stay that way. Denying that class makes the four gates carrying them impassable - not
    strict, impassable. Only `unmet`, a MEASURED failure, may refuse.
    """
    no_signal = f"unmeasurable:{UnmeasurableKind.NO_SIGNAL.value}"
    for stage in GATE_REQUIREMENTS:
        disposition, matched = disposition_for(stage, no_signal)
        assert disposition is Disposition.ALLOW, (
            f"{stage.value} refuses `no-signal` (via {matched}), which makes every gate "
            "carrying a permanently-unmeasurable requirement impassable"
        )


def test_the_SEVEN_other_gates_still_allow_everything():
    """Per-stage granularity is only real if the other gates are untouched."""
    for stage in GATE_REQUIREMENTS:
        if stage in enforcing_stages():
            continue
        for verdict_class in verdict_classes():
            disposition, _matched = disposition_for(stage, verdict_class)
            assert disposition is Disposition.ALLOW, (
                f"{stage.value}/{verdict_class} is {disposition.value}; only the enforcing "
                "gate may refuse"
            )


def test_the_enforcing_gate_refuses_UNMET_and_permits_a_COMPLIANT_promotion():
    """BOTH DIRECTIONS, AND THE SECOND ONE CAUGHT A REAL BUG.

    The refusal branch in the lifecycle service tested the enforcement MODE alone, so the
    moment a gate started enforcing it would have refused EVERY transition into that stage -
    including a fully compliant one - making the gate impassable rather than strict. A branch
    that has never been reachable has never been right.
    """
    stage = LifecycleStage.SUBMITTED
    declared = [s.id for s in GATE_REQUIREMENTS[stage].requirements]
    predecessor = LifecycleStage.IDEATION

    refused = decide_promotion(
        predecessor, stage, [_result(r, RequirementVerdict.UNMET) for r in declared]
    )
    assert refused.disposition is Disposition.DENY
    assert refused.would_block is True
    assert any(r in refused.matched_by for r in declared), (
        f"the refusal must name the binding requirement; got {refused.matched_by!r}"
    )

    permitted = decide_promotion(
        predecessor, stage, [_result(r, RequirementVerdict.MET) for r in declared]
    )
    assert permitted.disposition is Disposition.ALLOW, (
        "a fully compliant promotion into the enforcing gate was refused - the gate is "
        "impassable, not strict"
    )
    assert permitted.would_block is False


def test_the_enforcement_MODE_is_derived_from_the_policy_not_hardcoded():
    """ONE DIAL, NOT TWO - and the first design had the worst failure mode for a control.

    The call site hardcoded `mode=ADVISORY`, so setting a DENY would have computed
    `would_block=True`, rendered "would block", written it to the audit trail, and refused
    nothing. An operator would have set the dial, seen evidence it was working, and been
    wrong. A control that reports itself as enforcing while permitting everything is worse
    than no control, because it ends the search for one.
    """
    from models.govern_enforcement import EnforcementMode

    assert enforcement_mode_for(LifecycleStage.SUBMITTED) is EnforcementMode.BLOCKING
    for stage in GATE_REQUIREMENTS:
        if stage is LifecycleStage.SUBMITTED:
            continue
        assert enforcement_mode_for(stage) is EnforcementMode.ADVISORY, stage

    # A DENY in the DEFAULTS is the global switch and must read as enforcing on every gate -
    # so a stage cannot be reported advisory while the default refuses.
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(
            policy_mod,
            "DEFAULT_DISPOSITIONS",
            {vc: Disposition.DENY for vc in verdict_classes()},
        )
        for stage in GATE_REQUIREMENTS:
            assert policy_mod.enforcement_mode_for(stage) is EnforcementMode.BLOCKING, stage

    # ...and an all-ALLOW policy reads as advisory everywhere, or the derivation is stuck on.
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(policy_mod, "STAGE_OVERRIDES", {})
        mp.setattr(
            policy_mod,
            "DEFAULT_DISPOSITIONS",
            {vc: Disposition.ALLOW for vc in verdict_classes()},
        )
        assert policy_mod.enforcing_stages() == ()
        for stage in GATE_REQUIREMENTS:
            assert policy_mod.enforcement_mode_for(stage) is EnforcementMode.ADVISORY


def test_a_blocking_override_DOES_block(monkeypatch: pytest.MonkeyPatch):
    """THE POSITIVE CONTROL. Without it, the test above proves only that ALLOW is returned.

    Installs a synthetic per-stage override denying `unmet` on one gate and asserts the
    refusal appears, with the correct provenance, and ONLY on that gate.
    """
    override: Dict[LifecycleStage, Dict[str, Disposition]] = {
        LifecycleStage.RISK_ASSESSED: {"unmet": Disposition.DENY}
    }
    monkeypatch.setattr(policy_mod, "STAGE_OVERRIDES", override)

    assert policy_mod.policy_blocks_anything() is True

    denied, matched = policy_mod.disposition_for(LifecycleStage.RISK_ASSESSED, "unmet")
    assert denied is Disposition.DENY
    assert matched == "stage-override:Risk Assessed", matched

    # The override is per-stage: another gate must be untouched.
    other, other_matched = policy_mod.disposition_for(LifecycleStage.APPROVED, "unmet")
    assert other is Disposition.ALLOW and other_matched == "default"

    # ...and a class the override does not mention still falls back to the default.
    met, met_matched = policy_mod.disposition_for(LifecycleStage.RISK_ASSESSED, "met")
    assert met is Disposition.ALLOW and met_matched == "default"


def test_an_unknown_verdict_class_pauses_rather_than_passing():
    """Refusing to guess. An unmapped class means the axis grew and the policy did not."""
    disposition, matched = disposition_for(LifecycleStage.RISK_ASSESSED, "unmeasurable:invented")
    assert disposition is Disposition.PAUSE, (
        "an unmapped verdict class defaulted to a pass; a class nobody has dispositioned is "
        "exactly the case that must reach a human"
    )
    assert "unknown-verdict-class" in matched


# ───────────────────────── classifying a verdict ─────────────────────────


def test_verdict_class_of_maps_every_verdict_and_kind():
    assert verdict_class_of(_result("R1", RequirementVerdict.MET)) == "met"
    assert verdict_class_of(_result("R2", RequirementVerdict.UNMET)) == "unmet"
    for kind in UnmeasurableKind:
        got = verdict_class_of(_result("R3", RequirementVerdict.UNMEASURABLE, kind))
        assert got == f"unmeasurable:{kind.value}", (kind, got)


def test_an_unmeasurable_verdict_with_no_kind_is_treated_as_UNREADABLE():
    """A BROKEN PRODUCER MUST NOT READ AS A GENERIC, HARMLESS UNMEASURABLE.

    The model requires `unmeasurable_kind` to be set exactly when the verdict is
    `unmeasurable`, so a missing kind means whatever produced it is broken. The safe reading
    of a broken producer is the operator's declared unreadable-signal path - which is
    counted - rather than a quiet pass through some generic bucket.
    """
    got = verdict_class_of(_result("R4", RequirementVerdict.UNMEASURABLE, None))
    assert got == f"unmeasurable:{UnmeasurableKind.READ_FAILED.value}", got


# ───────────────────────── the decision ─────────────────────────


def test_an_out_of_scope_transition_records_WHY_rather_than_nothing():
    decision = decide_promotion(LifecycleStage.DEPLOYED, LifecycleStage.SUSPENDED, [])
    assert decision.in_scope is False
    assert decision.scope_reason == SCOPE_TARGET_HAS_NO_GATE
    assert decision.matched_by == SCOPE_TARGET_HAS_NO_GATE, (
        "an out-of-scope decision must name the branch that exempted it; 'nothing happened' "
        "and 'the policy decided not to act' are different facts to a reviewer"
    )
    assert decision.would_block is False
    assert decision.requirements == []


def test_an_EMPTY_result_set_is_not_a_pass():
    """THE DEFECT THIS POLICY ALMOST SHIPPED WITH, found by driving it rather than reading it.

    The first implementation iterated only the results it was GIVEN, so `results=[]` at an
    in-scope gate returned a clean ALLOW with an empty requirement list - an empty population
    reported as a pass, which is one of the three recurring defect shapes this branch has
    spent the week removing. Reproduced inside the policy written to catch the others.

    Fixed by dispositioning against the gate's DECLARED requirements: an absence is classed
    as an unreadable signal, so it takes the fail-open-but-LOUDLY path and is COUNTED.
    """
    stage = LifecycleStage.RISK_ASSESSED
    declared = [spec.id for spec in GATE_REQUIREMENTS[stage].requirements]
    decision = decide_promotion(LifecycleStage.SUBMITTED, stage, [])

    assert decision.in_scope is True
    assert sorted(decision.requirements_not_evaluated) == sorted(declared), (
        "an in-scope gate evaluated against zero results did not report the requirements it "
        "never saw"
    )
    assert len(decision.requirements) == len(declared), (
        "a requirement the gate declares but the read did not return was OMITTED from the "
        "decision instead of dispositioned - it would vanish from the audit trail"
    )
    assert decision.allowed_on_unreadable_signal is True, (
        "the gate was allowed on an entirely unread signal and did not say so; fail-open "
        "without the counting is just fail-open"
    )
    assert {r.verdict_class for r in decision.requirements} == {
        f"unmeasurable:{UnmeasurableKind.READ_FAILED.value}"
    }


def test_a_PARTIALLY_empty_result_set_flags_only_the_missing_requirements():
    """The granular form of the above: one absent requirement must not hide behind five present ones."""
    stage = LifecycleStage.RISK_ASSESSED
    declared = [spec.id for spec in GATE_REQUIREMENTS[stage].requirements]
    assert len(declared) >= 2, "this test needs a gate with at least two requirements"
    present, absent = declared[:-1], declared[-1]

    decision = decide_promotion(
        LifecycleStage.SUBMITTED,
        stage,
        [_result(req_id, RequirementVerdict.MET) for req_id in present],
    )
    assert decision.requirements_not_evaluated == [absent]
    assert len(decision.requirements) == len(declared)
    classes = {r.requirement_id: r.verdict_class for r in decision.requirements}
    assert classes[absent] == f"unmeasurable:{UnmeasurableKind.READ_FAILED.value}"
    for req_id in present:
        assert classes[req_id] == "met"


def test_every_requirement_is_dispositioned_not_just_the_first():
    """Matches `threshold_write_refusals`: a caller shown one blocker fixes it and meets the next."""
    stage = LifecycleStage.RISK_ASSESSED
    declared = [spec.id for spec in GATE_REQUIREMENTS[stage].requirements]
    results = [_result(req_id, RequirementVerdict.UNMET) for req_id in declared]

    dispositions = promotion_dispositions(stage, results)
    assert len(dispositions) == len(declared)
    assert all(d.verdict_class == "unmet" for d in dispositions)
    assert all(d.reason == "synthetic reason" for d in dispositions), (
        "the requirement's own reason must survive into the decision, or the record is "
        "unreadable without re-running the gate engine"
    )


def test_the_aggregate_is_the_MOST_SEVERE_disposition(monkeypatch: pytest.MonkeyPatch):
    """deny beats pause beats allow, and the aggregate names the binding requirement."""
    stage = LifecycleStage.RISK_ASSESSED
    declared = [spec.id for spec in GATE_REQUIREMENTS[stage].requirements]
    monkeypatch.setattr(
        policy_mod,
        "STAGE_OVERRIDES",
        {stage: {"unmet": Disposition.DENY, "met": Disposition.ALLOW}},
    )

    results = [_result(req_id, RequirementVerdict.MET) for req_id in declared[:-1]]
    results.append(_result(declared[-1], RequirementVerdict.UNMET))

    decision = policy_mod.decide_promotion(LifecycleStage.SUBMITTED, stage, results)
    assert decision.disposition is Disposition.DENY, (
        "one denied requirement among allowed ones did not carry the aggregate"
    )
    assert declared[-1] in decision.matched_by, (
        f"the aggregate must name the BINDING requirement; got {decision.matched_by!r}"
    )


def test_would_block_is_computed_in_ADVISORY_mode():
    """THE WHOLE POINT OF THE ADVISORY PHASE.

    The counterfactual - "how many promotions would this policy have refused?" - is only
    answerable later if `would_block` is recorded now, while nothing is being enforced. If
    this were computed only under BLOCKING, the advisory period would accumulate no evidence
    and the eventual flip would be a guess.
    """
    stage = LifecycleStage.RISK_ASSESSED
    declared = [spec.id for spec in GATE_REQUIREMENTS[stage].requirements]
    results = [_result(req_id, RequirementVerdict.UNMET) for req_id in declared]

    # Shipped policy: allows, so would_block is False and that is honest.
    advisory = decide_promotion(LifecycleStage.SUBMITTED, stage, results)
    assert advisory.enforcement_mode is EnforcementMode.ADVISORY
    assert advisory.disposition is Disposition.ALLOW
    assert advisory.would_block is False


def test_would_block_is_TRUE_under_a_blocking_policy_while_still_advisory(
    monkeypatch: pytest.MonkeyPatch,
):
    """The positive control for the counterfactual: a would-be refusal is recorded as such.

    Mode stays ADVISORY - so nothing is actually refused - while `would_block` reports that
    this candidate policy WOULD have refused. That pair is what makes the flip safe.
    """
    stage = LifecycleStage.RISK_ASSESSED
    declared = [spec.id for spec in GATE_REQUIREMENTS[stage].requirements]
    monkeypatch.setattr(policy_mod, "STAGE_OVERRIDES", {stage: {"unmet": Disposition.DENY}})

    decision = policy_mod.decide_promotion(
        LifecycleStage.SUBMITTED,
        stage,
        [_result(req_id, RequirementVerdict.UNMET) for req_id in declared],
        mode=EnforcementMode.ADVISORY,
    )
    assert decision.enforcement_mode is EnforcementMode.ADVISORY
    assert decision.would_block is True, (
        "a candidate blocking policy did not record that it would have refused, so the "
        "advisory period accumulates no counterfactual evidence"
    )


def test_a_fully_met_gate_allows_and_flags_nothing():
    """The clean case. Needed, or every assertion above could be satisfied by always flagging."""
    stage = LifecycleStage.RISK_ASSESSED
    declared = [spec.id for spec in GATE_REQUIREMENTS[stage].requirements]
    decision = decide_promotion(
        LifecycleStage.SUBMITTED,
        stage,
        [_result(req_id, RequirementVerdict.MET) for req_id in declared],
    )
    assert decision.disposition is Disposition.ALLOW
    assert decision.would_block is False
    assert decision.allowed_on_unreadable_signal is False, (
        "a fully measured, fully met gate was reported as allowed on an unreadable signal"
    )
    assert decision.requirements_not_evaluated == []


def test_the_four_permanently_unmeasurable_requirements_cannot_make_a_gate_impassable():
    """THE CONSEQUENCE THE OPERATOR DECISION TURNS ON, asserted rather than argued.

    4 of 31 requirements are `unmeasurable:no-signal` and three of them are MEANT to stay
    that way. Under the shipped policy a gate carrying one must still pass, or the measured
    argument against naive enforcement ("four gates become impassable") would already be
    describing today's behaviour.
    """
    # A REAL predecessor per gate, derived from the transition graph rather than a fixed
    # stage: `Submitted -> Approved` is not a legal edge, and asserting over illegal
    # transitions would make this pass against a scope rule nobody can actually reach.
    predecessor = {
        target: src
        for src, targets in LIFECYCLE_TRANSITIONS.items()
        for target in targets
        if target in GATE_REQUIREMENTS
    }
    assert set(predecessor) == set(GATE_REQUIREMENTS), (
        "some gated stage has no legal predecessor, so this test would skip it silently"
    )

    for stage, from_stage in predecessor.items():
        declared = [spec.id for spec in GATE_REQUIREMENTS[stage].requirements]
        results = [
            _result(req_id, RequirementVerdict.UNMEASURABLE, UnmeasurableKind.NO_SIGNAL)
            for req_id in declared
        ]
        decision = decide_promotion(from_stage, stage, results)
        assert decision.in_scope is True, f"{from_stage.value} -> {stage.value} fell out of scope"
        assert decision.disposition is Disposition.ALLOW, (
            f"{stage.value} refuses a gate made entirely of permanently-unmeasurable "
            "requirements, which is the impassable-gate outcome the policy exists to avoid"
        )


# ═══════════ the promotion dial is ATTRIBUTED — §10.2 divergences 1 and 2 ═══════════
#
# `STAGE_OVERRIDES` was a bare `Dict[LifecycleStage, Dict[str, Disposition]]`, so the dial
# was real and its authorship was not. The direction document calls provenance mandatory;
# it lived in git history and a module comment, which is real provenance but is not ON the
# object and reached no surface.


def test_every_shipped_override_is_ATTRIBUTED():
    """TOTALITY over the shipped table, so a future override cannot arrive unattributed.

    Asserted over `STAGE_OVERRIDES` itself rather than a hand-kept list of stages: a list
    would be the shape this repo has been burned by 29 times, where deleting an entry passes.
    """
    from models.govern_use_case_promotion_policy import StageOverride

    assert policy_mod.STAGE_OVERRIDES, "the table is empty; this gate would pass vacuously"

    for stage, override in policy_mod.STAGE_OVERRIDES.items():
        assert isinstance(override, StageOverride), (
            f"{stage.value} carries a bare mapping, so its dispositions are in force with no "
            "author and no reason - which is the divergence this type exists to close"
        )
        assert override.authored_by.strip(), f"{stage.value} override names no author"
        assert override.reason.strip(), f"{stage.value} override gives no reason"
        assert override.authored_at.strip(), f"{stage.value} override has no date"
        assert override.dispositions, f"{stage.value} override decides nothing"
        # A reason that merely restates the disposition explains nothing. The one shipped
        # override's reason is ~90 words; a bare "deny unmet" would satisfy a non-blank check
        # while telling a reviewer exactly what they could already read off the table.
        assert len(override.reason.split()) >= 12, (
            f"{stage.value}'s reason is {len(override.reason.split())} words. §10.2's "
            "complaint was that the REASONING was not a field, not that the field was absent"
        )


def test_an_override_CANNOT_be_constructed_without_provenance():
    """THE ENFORCEMENT MECHANISM. No defaults, so the next person to turn a gate on must say
    who they are and why for the module to import at all.

    A default of `"unknown"` would have made the whole change decorative - the field would
    exist, every surface would render it, and it would name nobody.
    """
    from models.govern_use_case_promotion_policy import StageOverride

    ok = dict(
        dispositions={"unmet": Disposition.DENY},
        authored_by="a@example.com",
        reason="a reason long enough to be a reason and not a restatement of the value",
        authored_at="2026-12-02",
    )
    StageOverride(**ok)  # the control: the valid shape must construct

    for field in ("authored_by", "reason", "authored_at"):
        missing = {k: v for k, v in ok.items() if k != field}
        with pytest.raises(Exception):
            StageOverride(**missing)
        # Whitespace is the sharper case: `min_length=1` would accept it, and a field
        # containing "  " reads as populated in a JSON response while naming nobody.
        with pytest.raises(Exception):
            StageOverride(**{**ok, field: "   "})

    with pytest.raises(Exception):
        StageOverride(**{**ok, "dispositions": {}})


def test_a_shipped_override_is_FROZEN():
    """The policy in force must not be editable by whoever holds a reference to it.

    Without this, `override_provenance(stage).authored_by = "someone else"` would rewrite the
    authorship of a live control from any caller, which is worse than having no field.
    """
    from models.govern_use_case_promotion_policy import override_provenance

    override = override_provenance(LifecycleStage.SUBMITTED)
    assert override is not None
    with pytest.raises(Exception):
        override.authored_by = "impostor@example.com"


def test_a_CANDIDATE_policy_does_NOT_require_an_author():
    """THE DISCRIMINATING CASE, and the reason `override_dispositions` normalises two shapes.

    Nobody authored a hypothesis. Demanding an author for a policy the operator is only
    ASKING about would make the counterfactual harder to use and would attach a real name to
    something never adopted. So the shipped table is typed and a candidate is a bare mapping,
    and both resolve through the same lookup - which is the property that stops the
    counterfactual drifting from the live path.
    """
    disposition, matched_by = disposition_for(
        LifecycleStage.DEPLOYED,
        "unmet",
        overrides={LifecycleStage.DEPLOYED: {"unmet": Disposition.PAUSE}},
    )
    assert disposition is Disposition.PAUSE
    assert matched_by == "stage-override:Deployed", (
        "a bare candidate mapping stopped resolving, so the counterfactual can no longer "
        "score a policy the operator has not adopted"
    )


def test_the_STAGES_ROUTE_publishes_the_authorship():
    """A PROVENANCE FIELD NOTHING RENDERS IS STILL INVISIBLE, which is the half of divergence
    1 that putting a field on the object does not close.

    Only a route test can see the response body, and this repo has already had a fix at the
    wrong layer survive a full service suite.
    """
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes import govern_use_case_portfolio as routes
    from core import rbac
    from core.rbac import Role
    from models.govern_use_case_lifecycle import LIFECYCLE_STAGES

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
        app = FastAPI(title="t")
        app.include_router(routes.router, prefix="/api/v1")
        resp = TestClient(app).get("/api/v1/govern/use-case-portfolio/stages")

    assert resp.status_code == 200, resp.text
    by_stage = {s["stage"]: s for s in resp.json()["stages"]}

    submitted = by_stage["Submitted"]["enforcement"]
    assert submitted["mode"] == EnforcementMode.BLOCKING.value
    assert submitted["has_stage_override"] is True
    assert submitted["authored_by"] == "gsorrels@amazon.com"
    assert submitted["authored_at"] == "2026-12-01"
    assert submitted["reason"] and len(submitted["reason"].split()) >= 12
    assert submitted["dispositions"] == {"unmet": "deny"}

    # A stage with no override publishes NULLS, which is a measured absence: it inherits the
    # defaults, so there is no stage-specific decision to attribute. Inventing an author here
    # would be the fabrication defect this module's siblings were fixed for.
    ideation = by_stage["Ideation"]["enforcement"]
    assert ideation["has_stage_override"] is False
    assert ideation["authored_by"] is None
    assert ideation["reason"] is None
    assert ideation["dispositions"] is None

    # EVERY stage must carry the block, or a surface reading it would see `undefined` and
    # render "advisory" for a gate that refuses.
    assert len(by_stage) == len(LIFECYCLE_STAGES)
    for stage, body in by_stage.items():
        assert "enforcement" in body, f"{stage} publishes no enforcement block"
        assert body["enforcement"]["mode"] in {
            EnforcementMode.ADVISORY.value,
            EnforcementMode.BLOCKING.value,
        }


def test_the_published_mode_is_DERIVED_from_the_policy_not_restated():
    """ONE DIAL, asserted. The first design hardcoded `ADVISORY` at the call site, so setting
    a DENY rendered "would block" and refused nothing - an operator would set the dial, see
    evidence it was working, and be wrong.

    Restating the mode in the route would reintroduce that split one layer out, and the
    response would look identical either way. So move the table and require the response to
    follow.
    """
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes import govern_use_case_portfolio as routes
    from core import rbac
    from core.rbac import Role
    from models.govern_use_case_promotion_policy import StageOverride

    candidate = dict(policy_mod.STAGE_OVERRIDES)
    candidate[LifecycleStage.DEPLOYED] = StageOverride(
        dispositions={"unmet": Disposition.DENY},
        authored_by="someone@example.com",
        reason="a test-only override, long enough to pass the reason-length floor above",
        authored_at="2026-12-02",
    )

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
        mp.setattr(policy_mod, "STAGE_OVERRIDES", candidate)
        app = FastAPI(title="t")
        app.include_router(routes.router, prefix="/api/v1")
        body = TestClient(app).get("/api/v1/govern/use-case-portfolio/stages").json()

    deployed = {s["stage"]: s for s in body["stages"]}["Deployed"]["enforcement"]
    assert deployed["mode"] == EnforcementMode.BLOCKING.value, (
        "the route reported Deployed as advisory while the policy table refuses on it, so "
        "the published mode is restated rather than derived"
    )
    assert deployed["authored_by"] == "someone@example.com"

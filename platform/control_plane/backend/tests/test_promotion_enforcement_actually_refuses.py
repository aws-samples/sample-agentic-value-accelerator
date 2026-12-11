"""Enforcement on one gate, driven through `transition()` rather than asserted on the model.

WHY THIS FILE EXISTS, AND IT IS THE MOST USEFUL THING MEASURED TODAY. Three real bugs were
found and fixed while enabling enforcement, and a mutation sweep then showed all three could
be REPLANTED with nothing going red:

  1. `mode=EnforcementMode.ADVISORY` hardcoded at the call site - the dial set, `would_block`
     computed, "would block" rendered, the audit trail written, and nothing refused.
  2. The refusal branch testing the enforcement MODE alone - so every transition into the
     enforcing gate is refused, including a fully compliant one. Impassable, not strict.
  3. `_eval_fair_lending` reaching NOT_APPLICABLE from a MISSING declaration - the source
     platform's exact defect, where the absence of a framework mapping reads as the absence
     of the obligation.

The existing tests exercised the POLICY MODEL - pure functions returning DENY and BLOCKING -
and nothing drove `transition()` to check it actually raises, nor called the fair-lending
evaluator at all. **A fix with no test is a fix that can silently revert**, which is the
sequel to "a branch that has never been reachable has never been right".

So every test here goes through the real service method or the real evaluator.
"""

from __future__ import annotations

from typing import List, Optional

import pytest

from models.govern_enforcement import Disposition, EnforcementMode
from models.govern_use_case_gates import (
    GATE_REQUIREMENTS,
    RequirementResult,
    RequirementVerdict,
    UnmeasurableKind,
)
from models.govern_use_case_lifecycle import (
    LifecycleStage as S,
    LifecycleTransitionRequest,
)
import models.govern_use_case_promotion_policy as policy_mod
import services.govern_use_case_gate_service as gate_mod
from services.govern_use_case_lifecycle_service import (
    GovernUseCaseLifecycleService,
    PromotionNotReadyError,
)


def _uc(n: int) -> str:
    return f"uc-{n:010x}"


def _req(stage: S, reason: Optional[str] = None) -> LifecycleTransitionRequest:
    return LifecycleTransitionRequest(to_stage=stage, actor="tester", reason=reason)


def _result(req_id: str, verdict: RequirementVerdict, kind=None) -> RequirementResult:
    return RequirementResult(
        id=req_id,
        name="synthetic",
        verdict=verdict,
        source_check="synthetic.check",
        signal="synthetic:signal",
        unmeasurable_kind=kind,
        reason=None if verdict is RequirementVerdict.MET else "synthetic reason",
    )


class _FakeReadiness:
    """What `get_readiness` returns, in the shape `_record_promotion_policy_decision` reads."""

    def __init__(self, next_stage: S, requirements: List[RequirementResult]):
        self.live = True
        self.next_stage = next_stage
        self.requirements = requirements
        self.requirements_apply = True
        self.not_applicable_reason = None


def _service_with_readiness(monkeypatch, requirements, next_stage=S.SUBMITTED):
    """A memory-store service whose readiness read is faked at the ROUTE FACTORY seam.

    `_record_promotion_policy_decision` deliberately imports
    `api.routes.govern_use_case_portfolio.get_gate_service` inside the method - so the
    service and the route share one gate service and one TTL cache. Patching the factory is
    therefore how a test reaches the readiness input without building a gate service.
    """
    import api.routes.govern_use_case_portfolio as route_mod

    class _Gate:
        def get_readiness(self, _uc_id, include_live_signals=False):
            return _FakeReadiness(next_stage, requirements)

    monkeypatch.setattr(route_mod, "get_gate_service", lambda: _Gate())
    # No table: the dict IS the store, so no DynamoDB and no decision row is persisted.
    return GovernUseCaseLifecycleService(table_name="")


def _submitted_requirements(verdict: RequirementVerdict) -> List[RequirementResult]:
    return [
        _result(spec.id, verdict)
        for spec in GATE_REQUIREMENTS[S.SUBMITTED].requirements
    ]


# ───────────────── the enforcing gate, through the real method ─────────────────


def test_transition_into_the_enforcing_gate_RAISES_when_a_requirement_is_UNMET(monkeypatch):
    """BUG 1 AND BUG 2's REGRESSION TEST. Nothing else asserts that it actually refuses.

    Hardcoding the mode back to ADVISORY, or testing the mode without the disposition, both
    survived the sweep before this existed.
    """
    svc = _service_with_readiness(
        monkeypatch, _submitted_requirements(RequirementVerdict.UNMET)
    )
    uc = _uc(1)
    svc.transition(uc, _req(S.IDEATION))  # entry is exempt

    with pytest.raises(PromotionNotReadyError) as exc:
        svc.transition(uc, _req(S.SUBMITTED))

    # The refusal must NAME what to satisfy, or an operator can only obey it.
    declared = [s.id for s in GATE_REQUIREMENTS[S.SUBMITTED].requirements]
    assert any(d in str(exc.value) for d in declared), (
        f"the refusal named no binding requirement: {exc.value}"
    )
    assert exc.value.decision.disposition is Disposition.DENY
    assert exc.value.decision.enforcement_mode is EnforcementMode.BLOCKING

    # AND THE REFUSAL DID NOT HALF-APPLY. A rejected promotion that moved the stage anyway
    # would be the worst of both: refused on the wire, advanced in the store.
    assert svc.get_lifecycle(uc).stage is S.IDEATION


def test_a_COMPLIANT_transition_into_the_enforcing_gate_is_PERMITTED(monkeypatch):
    """BUG 2's OTHER DIRECTION, and the one that makes the gate a control rather than a wall.

    The refusal branch tested the enforcement MODE alone, so every transition into the gate
    would have been refused - including this one. A gate nothing can pass is an outage.
    """
    svc = _service_with_readiness(
        monkeypatch, _submitted_requirements(RequirementVerdict.MET)
    )
    uc = _uc(2)
    svc.transition(uc, _req(S.IDEATION))

    resp = svc.transition(uc, _req(S.SUBMITTED))
    assert resp.stage is S.SUBMITTED, "a fully compliant promotion was refused"


def test_a_PERMANENTLY_UNMEASURABLE_requirement_does_not_refuse(monkeypatch):
    """`no-signal` is ALLOW, so a gate carrying one stays passable.

    4 of 31 requirements can never be measured. If that class refused, four gates would be
    impassable - and this is the enforcing gate, so the consequence would be immediate.
    """
    svc = _service_with_readiness(
        monkeypatch,
        [
            _result(s.id, RequirementVerdict.UNMEASURABLE, UnmeasurableKind.NO_SIGNAL)
            for s in GATE_REQUIREMENTS[S.SUBMITTED].requirements
        ],
    )
    uc = _uc(3)
    svc.transition(uc, _req(S.IDEATION))
    assert svc.transition(uc, _req(S.SUBMITTED)).stage is S.SUBMITTED


def test_the_SEVEN_advisory_gates_still_do_not_refuse(monkeypatch):
    """Per-stage granularity, driven through the method rather than read off the table."""
    svc = _service_with_readiness(
        monkeypatch,
        [
            _result(s.id, RequirementVerdict.UNMET)
            for s in GATE_REQUIREMENTS[S.RISK_ASSESSED].requirements
        ],
        next_stage=S.RISK_ASSESSED,
    )
    uc = _uc(4)
    # Enter directly AT Submitted - entry is exempt, which is what makes this reachable
    # without satisfying the enforcing gate.
    svc.transition(uc, _req(S.SUBMITTED))
    resp = svc.transition(uc, _req(S.RISK_ASSESSED))
    assert resp.stage is S.RISK_ASSESSED, (
        "an ADVISORY gate refused a promotion; only the enforcing gate may refuse"
    )


def test_ENTRY_at_any_stage_is_still_exempt_even_under_enforcement(monkeypatch):
    """An already-deployed system must remain recordable. Enforcement must not break onboarding."""
    svc = _service_with_readiness(
        monkeypatch, _submitted_requirements(RequirementVerdict.UNMET)
    )
    # No prior record: this is ENTRY, and entry is exempt by design.
    resp = svc.transition(_uc(5), _req(S.SUBMITTED))
    assert resp.stage is S.SUBMITTED, (
        "entry into the enforcing gate was refused, which makes recording an existing "
        "deployed estate impossible"
    )


def test_a_POLICY_BUG_must_not_cost_a_transition_while_a_gate_is_advisory(monkeypatch):
    """The broad `except` is the right trade only where nothing is enforced - pinned here.

    A non-enforcing gate must survive a policy that raises, because refusing a promotion for
    an internal error is worse than not evaluating it.
    """
    import api.routes.govern_use_case_portfolio as route_mod

    def _explode():
        raise RuntimeError("synthetic policy failure")

    monkeypatch.setattr(route_mod, "get_gate_service", _explode)
    svc = GovernUseCaseLifecycleService(table_name="")
    uc = _uc(6)
    svc.transition(uc, _req(S.SUBMITTED))  # entry
    resp = svc.transition(uc, _req(S.RISK_ASSESSED))
    assert resp.stage is S.RISK_ASSESSED


# ───────────────── REQ-19's three arms, through the real evaluator ─────────────────


class _Ctx:
    """The minimum of `_Ctx` that `_eval_fair_lending` touches."""

    def __init__(self, frameworks):
        self.use_case_id = _uc(9)
        self._frameworks = frameworks


def _fair_lending(frameworks):
    """Drive `_eval_fair_lending` with a declared-frameworks list.

    `_declared_list` is patched rather than reimplemented, because the arms depend on its
    THREE-WAY return (value / outcome / empty-is-None) and a fake that returned a plain list
    would not reproduce the empty-list guard the NOT_APPLICABLE arm depends on.
    """
    spec = next(
        s for g in GATE_REQUIREMENTS.values() for s in g.requirements if s.id == "REQ-19"
    )
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(
            gate_mod,
            "_declared_list",
            lambda _ctx, _field: (frameworks, None) if frameworks else (None, None),
        )
        return gate_mod._eval_fair_lending(spec, _Ctx(frameworks))


def test_no_declaration_is_UNKNOWN_applicability_not_a_pass_and_not_not_applicable():
    """BUG 3's REGRESSION TEST, and it is the source platform's exact defect.

    Its rule was `not needs_fl or (bias <= 0.1)`, so a use case with NO frameworks mapped
    PASSED - the absence of the mapping read as the absence of the obligation. Reaching
    NOT_APPLICABLE from a missing declaration reproduces that in a new shape.
    """
    outcome = _fair_lending([])
    assert outcome.verdict is RequirementVerdict.UNMEASURABLE
    assert outcome.kind is UnmeasurableKind.NO_POPULATION, (
        f"a MISSING declaration produced {outcome.kind}; NOT_APPLICABLE here would record "
        "'assessed, not subject' about a use case that declared nothing - the source "
        "platform's defect in a new shape"
    )
    assert outcome.kind is not UnmeasurableKind.NOT_APPLICABLE
    assert "UNKNOWN" in outcome.reason


def test_declared_with_no_fair_lending_framework_is_NOT_APPLICABLE_and_says_it_is_not_a_pass():
    outcome = _fair_lending(["GDPR", "SOX"])
    assert outcome.verdict is RequirementVerdict.UNMEASURABLE
    assert outcome.kind is UnmeasurableKind.NOT_APPLICABLE, (
        f"an assessed non-applicability produced {outcome.kind}; collapsing it into a "
        "generic unmeasurable reports the one state that is NOT a gap as one"
    )
    assert "NOT APPLICABLE" in outcome.reason
    # The claim that matters: it must say explicitly that this is NOT a pass. Asserted on the
    # phrase the evaluator actually uses rather than on a paraphrase of it.
    assert "rather than as a pass" in outcome.reason


def test_declared_WITH_a_fair_lending_framework_is_SUBJECT_and_unevidenced():
    """The arm worth wiring for: the population a regulator would ask about."""
    outcome = _fair_lending(["ECOA / Regulation B", "GDPR"])
    assert outcome.verdict is RequirementVerdict.UNMEASURABLE
    assert outcome.kind is UnmeasurableKind.NO_SIGNAL
    assert "IS subject" in outcome.reason
    assert "ECOA" in outcome.reason


def test_the_three_arms_are_MUTUALLY_DISTINGUISHABLE():
    """Three different kinds AND three different reasons. Same kind twice is a collapse."""
    arms = {
        "none": _fair_lending([]),
        "not-subject": _fair_lending(["GDPR"]),
        "subject": _fair_lending(["HMDA"]),
    }
    kinds = {k: a.kind for k, a in arms.items()}
    assert len(set(kinds.values())) == 3, f"two arms share a kind: {kinds}"
    reasons = [a.reason for a in arms.values()]
    assert len(set(reasons)) == 3, "two arms share a reason string"
    # And NONE of them is a pass - the property that holds however the arms are worded.
    for name, arm in arms.items():
        assert arm.verdict is not RequirementVerdict.MET, f"{name} reported `met`"


@pytest.mark.parametrize(
    "declared,expect_subject",
    [
        (["ECOA"], True),
        (["ECOA / Regulation B"], True),
        (["FCRA"], True),
        (["fair housing act (FHA)"], True),
        (["HMDA reporting"], True),
        (["GDPR"], False),
        (["SOX", "PCI-DSS"], False),
        # WORD-BOUNDARY, NOT SUBSTRING. `'fha' in 'alfhabet'` is True, and a loose match here
        # changes WHICH regulatory obligation AVA says applies - not merely a label.
        (["PRECOAT"], False),
        (["alfhabet"], False),
        (["ECOAST survey"], False),
    ],
)
def test_the_framework_matcher_is_word_boundary_not_substring(declared, expect_subject):
    hits = gate_mod._fair_lending_frameworks_in(declared)
    assert bool(hits) is expect_subject, f"{declared} -> {hits}"

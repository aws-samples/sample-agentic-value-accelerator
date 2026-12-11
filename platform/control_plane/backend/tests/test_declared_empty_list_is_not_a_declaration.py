"""AN EMPTY DECLARED LIST IS NOT A DECLARATION, AND MUST NOT BE A PASS.

THE DEFECT, found 2026-11-30 by sweeping every `_met` call site in the gate service for the
empty-population shape, and PROVEN by driving the real service:

    REQ-04  met   observed='Declared region(s): .'
    REQ-06  met   observed='Declared classification(s): .'

Three wired requirements - REQ-04 `deploymentRegions` and REQ-06 `dataClassifications` on the
Submitted gate, REQ-08 `frameworks` on Risk Assessed - reported **met** for a use case whose
declared list was `[]`, rendering an empty value to the operator. A governance gate passing a
question nobody answered, with the emptiness visible in its own output.

## WHY IT SURVIVED, which is the interesting part

`govern_use_case_gates.py` states the rule those evaluators were written to honour, in
capitals:

    NOT DECLARED IS NOT THE SAME AS NONE APPLY. `None` means nobody has answered the
    question. `["none-apply"]` means somebody assessed it and the answer is genuinely none.
    Collapsing them is the live defect REQ-19 records in the platform this table came from.

Two states, carefully distinguished - and there is a **THIRD**. `[]` is neither: the field was
written and holds nothing. `_declared_list` returned it unchanged, `value is None` was False,
`value == [DECLARED_NONE]` was False, and every caller fell through to its `_met`. The guard
list was exhaustive over the two states its author had in mind.

`DeclaredGovernance` does not coerce it either - measured:
`DeclaredGovernance(deployment_regions=[]).deployment_regions` is `[]`, not `None`.

## THE FIX IS AT THE SHARED SEAM, DELIBERATELY

`_declared_list` now treats an empty list as no declaration and returns `None`, so all three
callers take their existing "nobody has declared this" UNMET branch - whose wording is
already right for the case ("Nobody has declared which regions this use case deploys to. Set
them on the use-case drawer."). One change, three requirements, one place to mutate.

**`[]` is collapsed into `None` rather than given a fourth state, and that is a judgement.**
The states exist to separate different ACTIONS, and these two do not differ: in both, nobody
has declared the field and the operator must declare it. A fourth verdict distinguishing
"empty" from "absent" would be a distinction the reader cannot act on differently.

## WHAT IS NOT CHANGED

`["none-apply"]` behaviour is untouched and is pinned below in both directions, because it is
the state this fix must NOT disturb: an assessed "no frameworks apply" is a real decision and
stays `met` for REQ-06/REQ-08, while for REQ-04 it stays UNMET (a deployed workload runs
somewhere, so "none apply" cannot be true of regions).
"""

from __future__ import annotations

from typing import Optional

import pytest

from core.use_case_declarations import DECLARED_NONE
from core.use_case_scope import DeclaredGovernance
from models.govern_use_case_gates import RequirementVerdict
from models.govern_use_case_lifecycle import LifecycleStage
from services.govern_use_case_gate_service import GovernUseCaseGateService

from test_govern_use_case_gates import UC, _FakePortfolio, _row

#: (requirement, the `DeclaredGovernance` attribute, the gate stage it sits on).
#: Stages are DERIVED in `test_the_population_matches_the_gate_table` rather than trusted,
#: because a test pointed at the wrong stage finds the requirement out of scope and passes.
CASES = [
    ("REQ-04", "deployment_regions", LifecycleStage.SUBMITTED),
    ("REQ-06", "data_classifications", LifecycleStage.SUBMITTED),
    ("REQ-08", "regulatory_frameworks", LifecycleStage.RISK_ASSESSED),
]


def _declared(**over) -> DeclaredGovernance:
    """A fully-declared use case, so a test changes exactly one field.

    BUILT DIRECTLY rather than through `test_govern_use_case_gates._declared`, which
    collapses `None` into a default for these three fields and so cannot express an empty
    or absent list at all - a trap already recorded in
    `test_govern_use_case_evidence_complete_gate.py`.
    """
    fields = {
        "use_case_id": UC,
        "name": "Loan underwriting",
        "business_owner": "Credit Risk",
        "selected_model_id": "anthropic.claude-sonnet-4-5",
        "deployment_regions": ["us-east-1"],
        "data_classifications": ["confidential"],
        "regulatory_frameworks": ["soc2"],
    }
    fields.update(over)
    return DeclaredGovernance(**fields)


def _result(req: str, stage: LifecycleStage, declared: DeclaredGovernance):
    svc = GovernUseCaseGateService(
        portfolio_service=_FakePortfolio([_row(use_case_id=UC, stage=stage)], {UC: declared})
    )
    matches = [r for r in svc.get_readiness(UC).requirements if r.id == req]
    assert len(matches) == 1, f"{req} appears {len(matches)} times at {stage.value}"
    return matches[0]


# ═════════════════════════ the population is real ═════════════════════════


def test_the_population_matches_the_gate_table():
    """Each requirement must actually sit on the stage this file drives it at."""
    from models.govern_use_case_gates import GATE_REQUIREMENTS

    for req, _attr, stage in CASES:
        ids = [r.id for r in GATE_REQUIREMENTS[stage].requirements]
        assert req in ids, f"{req} is not on the {stage.value} gate; it is elsewhere: {ids}"


def test_the_model_really_does_preserve_an_empty_list():
    """The premise. If `DeclaredGovernance` coerced `[]` to `None`, there would be no defect.

    Asserted rather than assumed, because the whole file rests on it - and because a future
    validator that DID coerce would make every test below pass for a different reason.
    """
    d = _declared(deployment_regions=[], data_classifications=[], regulatory_frameworks=[])
    assert d.deployment_regions == []
    assert d.data_classifications == []
    assert d.regulatory_frameworks == []


# ═════════════════════════ the defect ═════════════════════════


@pytest.mark.parametrize("req,attr,stage", CASES)
def test_an_EMPTY_declared_list_is_not_met(req, attr, stage):
    """THE LOAD-BEARING TEST. Measured as `met` before the fix, for all three.

    An empty list means the field was written and holds nothing - nobody has answered the
    question. Reporting that as a satisfied requirement is the empty-population pass, and it
    is the shape `govern_use_case_gates` states in capitals that it exists to avoid.
    """
    result = _result(req, stage, _declared(**{attr: []}))
    assert result.verdict is not RequirementVerdict.MET, (
        f"{req} reported MET for an EMPTY {attr}. Before the fix this published "
        f"observed={result.observed!r} - a pass rendering an empty value."
    )


@pytest.mark.parametrize("req,attr,stage", CASES)
def test_the_verdict_for_an_empty_list_says_what_to_do(req, attr, stage):
    """An unmet verdict with no action is just a red light.

    The reason must send the operator to declare the field - the same instruction the absent
    case already gives, because the action is identical and that is why the two states are
    collapsed.
    """
    result = _result(req, stage, _declared(**{attr: []}))
    reason = (result.reason or "").lower()
    assert len(reason) > 20, f"{req}: {result.reason!r}"
    assert "declare" in reason or "declared" in reason, result.reason


@pytest.mark.parametrize("req,attr,stage", CASES)
def test_an_empty_list_reads_the_same_as_an_ABSENT_one(req, attr, stage):
    """The two states are collapsed deliberately, so they must agree - verdict AND kind.

    If they ever diverge, somebody has given `[]` a fourth meaning without deciding what the
    operator should differently do about it.
    """
    empty = _result(req, stage, _declared(**{attr: []}))
    absent = _result(req, stage, _declared(**{attr: None}))
    assert empty.verdict is absent.verdict, (
        f"{req}: empty={empty.verdict.value} but absent={absent.verdict.value}"
    )
    assert empty.unmeasurable_kind is absent.unmeasurable_kind


# ═════════════════════════ the controls: do not over-correct ═════════════════════════


@pytest.mark.parametrize("req,attr,stage", CASES)
def test_a_REAL_declared_list_is_still_met(req, attr, stage):
    """THE GUARD ON THE FIX. A change that made every list unmet would delete the feature.

    As important as the defect test: the fix touches the shared `_declared_list` seam, so an
    over-broad falsy check (`if not value`) would take the populated case with it.
    """
    result = _result(req, stage, _declared())
    assert result.verdict is RequirementVerdict.MET, (
        f"{req} went {result.verdict.value} for a populated {attr} - the fix is over-broad"
    )


def test_assessed_none_apply_is_UNCHANGED_for_classifications_and_frameworks():
    """`["none-apply"]` is an assessed decision and stays `met`. This fix must not touch it.

    It is the state the module's capitalised rule exists to protect, and collapsing `[]` into
    `None` is only honest if it leaves this one alone.
    """
    for req, attr, stage in [
        ("REQ-06", "data_classifications", LifecycleStage.SUBMITTED),
        ("REQ-08", "regulatory_frameworks", LifecycleStage.RISK_ASSESSED),
    ]:
        result = _result(req, stage, _declared(**{attr: [DECLARED_NONE]}))
        assert result.verdict is RequirementVerdict.MET, (
            f"{req} no longer accepts an assessed 'none apply' ({result.verdict.value}) - "
            f"the fix has collapsed a real decision into a gap"
        )


def test_none_apply_for_REGIONS_stays_UNMET_because_a_workload_runs_somewhere():
    """The one field where `none-apply` is a contradiction rather than a third state.

    Pinned so the empty-list fix cannot accidentally turn it into a pass by routing it down a
    shared branch.
    """
    result = _result("REQ-04", LifecycleStage.SUBMITTED, _declared(deployment_regions=[DECLARED_NONE]))
    assert result.verdict is RequirementVerdict.UNMET
    assert "none apply" in (result.observed or "").lower()

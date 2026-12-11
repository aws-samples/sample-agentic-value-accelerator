"""AN ABSENT TRUNCATION FLAG MUST NOT ASSERT THAT THE READ WAS COMPLETE.

THE SHAPE-1 SWEEP THAT PRODUCED THIS, and its conclusion is mostly reassuring. Shape 1 is
"an unreadable signal reported as a measured zero" - the defect fixed on 2026-11-30 for
REQ-13/14/16/28 (`_attribution_floor`). Swept the gate service for its signature: a `getattr`
with a FALSY default, which reads as measured rather than unknown.

**31 sites. 30 of them are safe, for one structural reason worth stating:** every read helper
(`_approvals`, `_conditions`, `_artefacts`, `_latest_run`, ...) checks `read.live` FIRST and
returns `unmeasurable` when the store did not answer. So by the time an evaluator reads a
field off the response, the read has already succeeded - and a falsy default is then a
genuine measurement, not an assumption. The nine `getattr(resp, "live", False)` defaults in
the loaders are likewise safe, and in the right direction: an unrecognised shape degrades to
NOT live, which is pessimistic.

**`truncated` is the exception, because it is ORTHOGONAL to `live`.** A read can succeed and
still be capped - that is the whole point of the flag. `live=True` therefore says nothing
about truncation, so `getattr(resp, "truncated", False)` asserts "this read was not capped"
on no evidence. If the field ever went missing, a capped read would be graded as complete,
and `decision_recorded=False` would become a MEASURED UNMET against a use case whose approval
simply fell outside the page that was read.

That is not a hypothetical concern for this field specifically.
`govern_use_case_approval_service.py` records at `:83` that `truncated` exists precisely
because a capped read produced *"a false UNMET"*, and `models/govern_operations.py:1613`
states the same rule for the sibling endpoint: *"`truncated` is EXPLICIT rather than
inferable from `note` prose."* A flag introduced to prevent a false UNMET must not default to
the value that permits one.

## SEVERITY: LATENT

`ApprovalScopeResponse` declares `truncated: bool = False`, so a real read always carries it.
Reachable only via a shape change in another workstream's model - which is exactly the event
the `getattr` is there to survive, so the defence and the failure share a trigger. Same
reasoning as the attribution-floor fix, and stated the same way rather than inflated.
"""

from __future__ import annotations

from typing import Any, Optional

import pytest

from models.govern_use_case_gates import RequirementVerdict, UnmeasurableKind
from models.govern_use_case_lifecycle import LifecycleStage
from services.govern_use_case_gate_service import GovernUseCaseGateService

from test_govern_use_case_gates import UC, _FakePortfolio, _declared, _row

REQ = "REQ-20"
#: THE APPROVED GATE, not Reviewed - and I had it wrong first time.
#:
#: `test_req_20_is_on_the_stage_this_file_drives` caught it on the first run, which is the
#: whole reason that guard exists: with the wrong stage every other test here failed for the
#: wrong reason (the requirement was out of scope), and without the guard I would have been
#: debugging the evaluator instead of the fixture. REQ-17 `mrm_review` is the one on
#: Reviewed; REQ-20 `approval_record` sits with REQ-21 and REQ-22 on Approved.
STAGE = LifecycleStage.APPROVED


class _RespWithTruncated:
    """A faithful response: `live`, `decision_recorded`, and an explicit `truncated`."""

    live = True
    note = None
    decided_recorded = 0
    decided_auto = 0
    unattributed_decided = 0
    decided_review_bodies: tuple = ()

    def __init__(self, recorded: Optional[bool], truncated: bool) -> None:
        self.decision_recorded = recorded
        self.truncated = truncated


class _RespMissingTruncated:
    """The shape change: the flag is GONE, everything else intact.

    Not `truncated=None` - the ATTRIBUTE IS ABSENT, which is what a field rename or removal
    in another workstream's model actually looks like to `getattr`.
    """

    live = True
    note = None
    decided_recorded = 0
    decided_auto = 0
    unattributed_decided = 0
    decided_review_bodies: tuple = ()

    def __init__(self, recorded: Optional[bool]) -> None:
        self.decision_recorded = recorded


class _FakeApprovals:
    def __init__(self, resp: Any) -> None:
        self._resp = resp

    def get_approvals(self, uc_id: str) -> Any:
        return self._resp


def _result(resp: Any):
    svc = GovernUseCaseGateService(
        portfolio_service=_FakePortfolio(
            [_row(use_case_id=UC, stage=STAGE)], {UC: _declared(use_case_id=UC)}
        ),
        approvals_service=_FakeApprovals(resp),
    )
    matches = [r for r in svc.get_readiness(UC).requirements if r.id == REQ]
    assert len(matches) == 1, f"{REQ} appears {len(matches)} times at {STAGE.value}"
    return matches[0]


def test_req_20_is_on_the_stage_this_file_drives():
    """Guards every assertion below from passing on an out-of-scope requirement."""
    from models.govern_use_case_gates import GATE_REQUIREMENTS

    ids = [r.id for r in GATE_REQUIREMENTS[STAGE].requirements]
    assert REQ in ids, f"{REQ} is not on {STAGE.value}; it is on {ids}"


# ═════════════════════════ the defect ═════════════════════════


def test_an_ABSENT_truncation_flag_is_unmeasurable_not_a_measured_unmet():
    """THE LOAD-BEARING TEST. `live=True` says the read SUCCEEDED, not that it was COMPLETE.

    With the flag absent and no decision recorded, the old code asserted "no approver
    decision exists" - a finding against a use case whose approval may simply have fallen
    outside the page that was read. The flag was introduced to prevent exactly that false
    UNMET.
    """
    result = _result(_RespMissingTruncated(recorded=False))
    assert result.verdict is not RequirementVerdict.MET
    assert result.verdict is RequirementVerdict.UNMEASURABLE, (
        "an absent truncation flag produced a MEASURED verdict. `live=True` means the store "
        "answered; it says nothing about whether the answer was capped."
    )
    assert result.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE


def test_an_absent_flag_does_not_turn_a_RECORDED_decision_into_a_pass_either():
    """The other direction: unknown truncation must not be silently optimistic.

    A recorded decision is still evidence, but with truncation unknown the COUNT beside it
    is a floor. The verdict must not claim more than the read supports.
    """
    result = _result(_RespMissingTruncated(recorded=True))
    assert result.verdict is RequirementVerdict.UNMEASURABLE, (
        "with truncation unknown the read's completeness is unknown, so neither arm may be "
        "asserted as measured"
    )


@pytest.mark.parametrize("junk", [None, "", "no", 0, [], {}])
def test_a_NON_BOOL_truncation_value_is_also_unknown(junk):
    """`isinstance(truncated, bool)`, not `truncated is None`, and the difference is testable.

    ADDED BEFORE THE SWEEP, because without it a mutation narrowing the guard to
    `truncated is None` would SURVIVE: the absent-attribute test would still pass while
    `truncated=""` or `truncated=0` silently resumed meaning "not capped".

    The old code was `bool(getattr(resp, "truncated", False))`, which collapsed every one of
    these into False. Each of them means the flag could not be read, and an unreadable
    completeness flag makes the count a floor - `0` and `[]` are the two that look most like
    data and are the likeliest to arrive from a serialisation change.
    """
    result = _result(_RespWithTruncated(recorded=False, truncated=junk))
    assert result.verdict is RequirementVerdict.UNMEASURABLE, (
        f"truncated={junk!r} produced a MEASURED verdict; it is not a readable boolean, so "
        f"whether the read was capped is unknown"
    )
    assert result.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE


# ═════════════════════════ the controls: do not over-correct ═════════════════════════


def test_an_EXPLICIT_false_flag_still_produces_a_measured_verdict():
    """THE GUARD ON THE FIX. `truncated=False` is a measurement and must stay one.

    A fix that treated every falsy truncation value as unknown would make REQ-20 permanently
    unmeasurable - the store reports `False` on every complete read, which is the normal
    case.
    """
    result = _result(_RespWithTruncated(recorded=False, truncated=False))
    assert result.verdict is RequirementVerdict.UNMET, (
        f"an explicit truncated=False went {result.verdict.value}; the fix is over-broad "
        f"and has made the normal case unmeasurable"
    )
    assert result.unmeasurable_kind is None


def test_an_explicitly_truncated_read_is_still_partial_coverage():
    """Unchanged behaviour, pinned so the fix does not disturb the case that worked."""
    result = _result(_RespWithTruncated(recorded=False, truncated=True))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE


def test_a_recorded_decision_on_a_complete_read_is_still_met():
    """The happy path, pinned for the same reason."""
    result = _result(_RespWithTruncated(recorded=True, truncated=False))
    assert result.verdict is RequirementVerdict.MET


def test_a_None_decision_is_still_unmeasurable_regardless_of_truncation():
    """`decision_recorded` is tri-state already; this fix must not disturb it."""
    result = _result(_RespWithTruncated(recorded=None, truncated=False))
    assert result.verdict is RequirementVerdict.UNMEASURABLE

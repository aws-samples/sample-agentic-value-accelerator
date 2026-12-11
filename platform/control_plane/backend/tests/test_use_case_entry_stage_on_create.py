"""A NEWLY CREATED USE CASE ENTERS THE LIFECYCLE AT IDEATION.

WHY THIS EXISTS. Measured 2026-11-30: `PrioritizationService.create` wrote NO lifecycle
record. `GovernUseCasePortfolioService` reports `stage=lc.stage if lc else None`, and the
innovation funnel buckets on that stage - so every use case created through Plan was absent
from the one surface built to show the three pre-governance stages, while still being counted
in that surface's own denominator. `new_lifecycle()` was reachable ONLY from
`POST /{id}/transition`, whose UI callers are both Govern detail surfaces.

So nothing could ENTER the funnel by any route. The missing "submit an idea" affordance was
the symptom; this was the defect.

THREE PROPERTIES, and the second and third matter more than the first:

1. A create establishes an Ideation entry stage.
2. IDEATION ALWAYS, never derived from the submitted `status`. A caller may claim Concept,
   Active, Pilot, Production, Paused or Archived. Mapping those onto lifecycle stages would
   let a submitter skip the whole funnel by picking a dropdown value - manufacturing a
   governance journey nobody performed. `new_lifecycle`'s own docstring draws the same line
   for its `from_stage=None` first entry.
3. A LIFECYCLE FAILURE MUST NOT FAIL THE CREATE. Idea capture is the point of the feature;
   refusing to record an idea because a second table was unavailable is a worse outcome than
   an idea with no stage. The consequence is not swallowed, though - the funnel reports a
   stageless row rather than dropping it, which is the user-visible half of this design.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pytest

from models.govern_use_case_lifecycle import LifecycleStage, LifecycleTransitionRequest
from models.prioritization import UseCaseCreate, UseCaseStatus
from services.prioritization_service import PrioritizationService


class _FakeTable:
    """Records writes; answers enough of the boto3 Table surface for the create path."""

    def __init__(self) -> None:
        self.puts: List[Dict[str, Any]] = []

    def put_item(self, Item=None, **kwargs):  # noqa: N803 - boto3's keyword
        self.puts.append(Item if Item is not None else kwargs.get("Item"))
        return {}

    def get_item(self, Key):  # noqa: N803 - boto3's keyword
        return {}

    def delete_item(self, Key):  # noqa: N803 - boto3's keyword
        return {}


class _RecordingLifecycle:
    """Captures the transition request instead of writing it.

    NOT a MagicMock, deliberately: a mock would accept any call signature, so a request built
    with the wrong field names would pass. This asserts the real
    `LifecycleTransitionRequest` arrives, which is the contract that matters.
    """

    def __init__(self, raises: Optional[Exception] = None) -> None:
        self.calls: List[tuple[str, LifecycleTransitionRequest]] = []
        self._raises = raises

    def transition(self, use_case_id: str, req: LifecycleTransitionRequest):
        self.calls.append((use_case_id, req))
        if self._raises is not None:
            raise self._raises
        return None


def _svc(
    lifecycle: Optional[_RecordingLifecycle] = None,
) -> tuple[PrioritizationService, _FakeTable, Optional[_RecordingLifecycle]]:
    svc = PrioritizationService(
        table_name="test-prioritization",
        region="us-east-1",
        lifecycle_service=lifecycle,  # type: ignore[arg-type]
    )
    table = _FakeTable()
    svc.table = table  # type: ignore[assignment]
    return svc, table, lifecycle


# ═════════════════ 1. the entry stage is established ═════════════════


def test_creating_a_use_case_enters_it_at_ideation():
    lifecycle = _RecordingLifecycle()
    svc, table, _ = _svc(lifecycle)

    uc = svc.create(UseCaseCreate(name="Summarise claims correspondence"), created_by="greg")

    assert len(table.puts) == 1, "the use case itself must still be written"
    assert len(lifecycle.calls) == 1, (
        "creating a use case established no lifecycle stage, so it will report stage=None and "
        "be absent from every innovation-funnel column"
    )
    uc_id, req = lifecycle.calls[0]
    assert uc_id == uc.use_case_id, "the stage was written against the wrong use case"
    assert req.to_stage is LifecycleStage.IDEATION
    assert req.actor == "greg", "the entry stage must be attributed to whoever created it"
    assert req.reason, "an entry with no reason is an unexplained stage in the audit history"


def test_the_reason_explains_WHY_ideation_rather_than_just_naming_it():
    """The history entry is read by humans deciding whether a stage was earned.

    "Created" says nothing a timestamp does not. The reason has to record that a new record
    has no attested governance history, which is the argument for entering at the first stage
    rather than wherever the submitter claimed to be.
    """
    lifecycle = _RecordingLifecycle()
    svc, _, _ = _svc(lifecycle)
    svc.create(UseCaseCreate(name="Idea"), created_by="greg")
    reason = lifecycle.calls[0][1].reason or ""
    assert "attested" in reason.lower() or "no " in reason.lower(), (
        f"the entry reason does not explain why Ideation is the honest entry point: {reason!r}"
    )
    assert "transition" in reason.lower(), (
        f"the entry reason does not say a later stage needs an explicit transition: {reason!r}"
    )


def test_an_unattributed_create_still_records_a_stage():
    """`created_by=None` is a real case (an unauthenticated dev-mode call).

    The stage is still recorded, with a literal actor, rather than refused - the same choice
    the artefact store makes for `recorded_by`. An idea with an unknown submitter is still an
    idea; losing the stage would lose it from the funnel entirely.
    """
    lifecycle = _RecordingLifecycle()
    svc, _, _ = _svc(lifecycle)
    svc.create(UseCaseCreate(name="Idea"))
    assert len(lifecycle.calls) == 1
    assert lifecycle.calls[0][1].actor == "unknown"


# ═════════════════ 2. Ideation always - never the claimed status ═════════════════


@pytest.mark.parametrize("status", list(UseCaseStatus))
def test_the_entry_stage_is_IDEATION_for_every_claimed_status(status: UseCaseStatus):
    """THE LOAD-BEARING TEST IN THIS FILE.

    A submitter can claim any `status`, including Production. If the entry stage were derived
    from it, anyone could place a use case past the entire pre-governance funnel - and past
    the gate table's starting point - by selecting a dropdown value. The lifecycle stage
    records what AVA has ATTESTED; a record created a moment ago has attested nothing.

    Parametrised over the WHOLE enum rather than a sample, so a new status cannot be added
    with a quiet mapping.
    """
    lifecycle = _RecordingLifecycle()
    svc, _, _ = _svc(lifecycle)
    svc.create(UseCaseCreate(name="Idea", status=status), created_by="greg")
    assert lifecycle.calls[0][1].to_stage is LifecycleStage.IDEATION, (
        f"a claimed status of {status.value!r} moved the entry stage, so a submitter can skip "
        f"the funnel by picking a dropdown value"
    )


# ═════════════════ 3. a lifecycle failure never fails the create ═════════════════


def test_a_raising_lifecycle_store_does_not_fail_the_create():
    """Idea capture outranks stage bookkeeping, and the funnel reports the consequence."""
    lifecycle = _RecordingLifecycle(raises=RuntimeError("operations table unavailable"))
    svc, table, _ = _svc(lifecycle)

    uc = svc.create(UseCaseCreate(name="Idea"), created_by="greg")

    assert uc.use_case_id, "the create was lost because a second table was unavailable"
    assert len(table.puts) == 1, "the use case was not written"
    assert len(lifecycle.calls) == 1, "the stage write was not even attempted"


def test_a_failed_stage_write_is_REPORTED_by_its_return_value():
    """Swallowing the exception must not mean swallowing the fact.

    The method returns whether a stage was written, so the failure is observable rather than
    inferred from a log line nobody reads. A bare `except: pass` would make this
    indistinguishable from success.
    """
    svc, _, _ = _svc(_RecordingLifecycle(raises=RuntimeError("boom")))
    assert svc._establish_entry_stage("uc-0000000001", "greg") is False

    svc_ok, _, _ = _svc(_RecordingLifecycle())
    assert svc_ok._establish_entry_stage("uc-0000000001", "greg") is True


def test_no_lifecycle_service_wired_is_a_configuration_not_an_error():
    """A direct service caller with no lifecycle dependency still creates the use case.

    This is the one path that legitimately produces a stageless record, and it must not raise:
    `None` is a supported configuration, which is why the dependency is Optional. The funnel's
    stageless footnote is what makes the outcome visible.
    """
    svc, table, _ = _svc(None)
    uc = svc.create(UseCaseCreate(name="Idea"), created_by="greg")
    assert uc.use_case_id
    assert len(table.puts) == 1
    assert svc._establish_entry_stage("uc-0000000001", "greg") is False


def test_the_unwired_case_logs_as_a_CONFIGURATION_not_as_a_failure(caplog):
    """INFO for "none wired", WARNING-with-traceback only for a store that actually broke.

    WHY THIS TEST EXISTS, and it is the honest version of a MUTATION THAT SURVIVED. Replacing
    the `if self._lifecycle_service is None:` guard with `if False:` left every other
    assertion green - the call falls through to `None.transition(...)`, the deliberately broad
    `except Exception` catches the AttributeError, and the method returns False either way. The
    RETURN VALUE is genuinely identical, so that mutation was weak rather than revealing a
    hole.

    What is NOT identical is the operator's experience: without the guard, a perfectly normal
    store-less configuration emits a WARNING with a stack trace on EVERY use-case creation.
    An alarm that fires on a supported configuration trains people to ignore the channel that
    also carries the real "your stage write failed" message - and that real one is the only
    signal a stageless record produces server-side. So the levels are the property.
    """
    import logging

    svc, _, _ = _svc(None)
    with caplog.at_level(logging.INFO, logger="services.prioritization_service"):
        assert svc._establish_entry_stage("uc-0000000001", "greg") is False

    records = [r for r in caplog.records if "uc-0000000001" in r.getMessage()]
    assert records, "the unwired case logged nothing at all, so it is silently stageless"
    assert all(r.levelno == logging.INFO for r in records), (
        f"the unwired case logged at {[r.levelname for r in records]} rather than INFO - a "
        f"supported configuration must not raise an alarm, or the channel carrying the real "
        f"failed-stage-write warning gets ignored"
    )
    assert all(r.exc_info is None for r in records), (
        "the unwired case logged a stack trace, which reads as a crash rather than a config"
    )


def test_a_BROKEN_store_logs_at_warning_WITH_the_traceback(caplog):
    """The other half of the pair: a real failure must be loud and diagnosable.

    Asserted alongside the INFO case rather than alone, because "logs at WARNING" is satisfied
    by a function that logs everything at WARNING. The two together pin the DISTINCTION.
    """
    import logging

    svc, _, _ = _svc(_RecordingLifecycle(raises=RuntimeError("operations table unavailable")))
    with caplog.at_level(logging.INFO, logger="services.prioritization_service"):
        assert svc._establish_entry_stage("uc-0000000001", "greg") is False

    records = [r for r in caplog.records if "uc-0000000001" in r.getMessage()]
    assert records, "a failed stage write logged nothing, so the swallow is total"
    assert any(r.levelno >= logging.WARNING for r in records), (
        f"a failed stage write logged only at {[r.levelname for r in records]}, so the one "
        f"server-side signal of a stageless record is below the threshold anybody watches"
    )
    assert any(r.exc_info is not None for r in records), (
        "the failure logged no traceback, so there is nothing to diagnose it with"
    )


# ═════════════════ 4. the wiring, asserted rather than assumed ═════════════════


def test_the_route_wires_a_real_lifecycle_service_into_the_create_path():
    """THE SEAM. Every test above injects a fake, so all of them pass with the route unwired.

    This is the one that fails if `prioritization.py` stops passing `lifecycle_service=` - the
    difference between "the service CAN record an entry stage" and "a POST actually does".
    Read off the source rather than by constructing the service, which would need live AWS.
    """
    from pathlib import Path

    route = Path(__file__).resolve().parents[1] / "src" / "api" / "routes" / "prioritization.py"
    src = route.read_text(encoding="utf-8")
    assert "lifecycle_service=get_lifecycle_service()" in src, (
        "the prioritization route no longer wires a lifecycle service into "
        "PrioritizationService, so a created use case gets no entry stage and vanishes from "
        "the innovation funnel"
    )
    # And it must REUSE the portfolio route's resolver rather than build its own, or the two
    # drift on table name, region override, and the `process_cached` credential fix.
    assert "from api.routes.govern_use_case_portfolio import get_lifecycle_service" in src, (
        "the route builds its own lifecycle service instead of reusing get_lifecycle_service, "
        "so the table/region resolution and the expired-session memo fix can diverge"
    )

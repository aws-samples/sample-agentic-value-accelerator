"""The evaluation CADENCE read: four states, and the two collapses that must never ship.

WHAT THIS GATE IS DEFENDING. `GET /govern/evals/automation` answers "is anything
re-evaluating the models". There are FOUR possible answers and only two of them are
reassuring, so the two ways of collapsing them both move the surface toward the
flattering lie:

  * `no_cadence` -> `configured_disabled` reports a governance control that WAS NEVER
    BUILT as merely paused. "Configured and deliberately off" is a defensible posture;
    "never provisioned" is a finding.
  * a FAILED SCHEDULE READ -> `no_cadence` blames the estate for a permission or network
    problem, converting an unmeasured control into a measured absence.

Neither is catchable by a type checker: all four states are `str`, and `None` and `0` are
both falsy. So every assertion here is a VALUE assertion, and the fixtures cross the
branch boundaries rather than sitting on one side of them -- there is a no-schedule
fixture AND a disabled-schedule fixture, a failed-read fixture AND a zero-executions
fixture, a truncated window AND an untruncated one.

THE FIXTURES ARE THE REAL ACCOUNT. Measured live in us-east-1 on 2026-11-02 via
scheduler:GetSchedule, states:DescribeStateMachine and states:ListExecutions:

    schedule       ava-govern-model-eval-probe  DISABLED, cron(0 6 ? * MON *) UTC,
                   flexible window 60m, group `default`, target = the state machine
    state machine  ava-govern-model-eval-probe  ACTIVE, STANDARD, logging level ALL
    executions     0 -- it has NEVER run

Account ids in the fixture ARNs are the RFC-style placeholder 123456789012, never a real
one, and `test_no_account_id_or_arn_reaches_the_response` asserts the placeholder does not
survive into the serialised response -- which is the same assertion a real account id
would need.
"""

from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from botocore.exceptions import ClientError
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from models.govern_eval_automation import (  # noqa: E402
    CADENCE_DISABLED,
    CADENCE_ENABLED,
    CADENCE_NONE,
    CADENCE_UNKNOWN,
    EvalAutomationResponse,
    ExecutionHistoryOut,
    ScheduleOut,
    StateMachineOut,
    classify_cadence,
    state_machine_name_from_arn,
)
from services.govern_eval_automation_service import (  # noqa: E402
    AUTOMATION_REGION,
    SCHEDULE_NAME,
    STATE_MACHINE_NAME,
    GovernEvalAutomationService,
)

# Never a real AWS account id in a test.
FAKE_ACCOUNT = "123456789012"
SM_ARN = f"arn:aws:states:us-east-1:{FAKE_ACCOUNT}:stateMachine:{STATE_MACHINE_NAME}"
SCHED_ROLE_ARN = f"arn:aws:iam::{FAKE_ACCOUNT}:role/AVAGovernEvalSchedulerRole"
LOG_GROUP_ARN = (
    f"arn:aws:logs:us-east-1:{FAKE_ACCOUNT}:log-group:"
    "/aws/vendedlogs/states/ava-govern-model-eval:*"
)

CREATED = datetime(2026, 11, 2, 22, 51, 54, tzinfo=timezone.utc)

DENIED_MESSAGE = (
    f"User: arn:aws:sts::{FAKE_ACCOUNT}:assumed-role/ava-govern-reader/sess-1 is not "
    f"authorized to perform: scheduler:GetSchedule on resource: "
    f"arn:aws:scheduler:us-east-1:{FAKE_ACCOUNT}:schedule/default/{SCHEDULE_NAME}"
)


def _client_error(code: str, op: str) -> ClientError:
    return ClientError(
        {
            "Error": {"Code": code, "Message": DENIED_MESSAGE},
            "ResponseMetadata": {"HTTPStatusCode": 400},
        },
        op,
    )


def _schedule_response(state: str = "DISABLED", **overrides) -> dict:
    """The live GetSchedule response shape, measured 2026-11-02."""
    resp = {
        "Name": SCHEDULE_NAME,
        "Arn": f"arn:aws:scheduler:us-east-1:{FAKE_ACCOUNT}:schedule/default/{SCHEDULE_NAME}",
        "State": state,
        "ScheduleExpression": "cron(0 6 ? * MON *)",
        "ScheduleExpressionTimezone": "UTC",
        "FlexibleTimeWindow": {"Mode": "FLEXIBLE", "MaximumWindowInMinutes": 60},
        "GroupName": "default",
        "CreationDate": CREATED,
        "LastModificationDate": CREATED,
        "Description": "Recurring Bedrock evaluation probe for AVA Govern drift detection.",
        "Target": {"Arn": SM_ARN, "RoleArn": SCHED_ROLE_ARN},
    }
    resp.update(overrides)
    return resp


def _describe_response(**overrides) -> dict:
    resp = {
        "name": STATE_MACHINE_NAME,
        "stateMachineArn": SM_ARN,
        "status": "ACTIVE",
        "type": "STANDARD",
        "roleArn": f"arn:aws:iam::{FAKE_ACCOUNT}:role/AVAGovernEvalAutomationRole",
        "loggingConfiguration": {
            "level": "ALL",
            "includeExecutionData": True,
            "destinations": [{"cloudWatchLogsLogGroup": {"logGroupArn": LOG_GROUP_ARN}}],
        },
    }
    resp.update(overrides)
    return resp


class _FakeScheduler:
    def __init__(self, response=None, error=None):
        self._response = response
        self._error = error
        self.calls = []

    def get_schedule(self, Name):  # noqa: N803 - boto3's parameter name
        self.calls.append(Name)
        if self._error is not None:
            raise self._error
        return self._response


class _FakeSfn:
    def __init__(
        self,
        machines=None,
        describe=None,
        executions=None,
        executions_next_token=None,
        list_error=None,
        describe_error=None,
        executions_error=None,
    ):
        self._machines = machines if machines is not None else [
            {"name": STATE_MACHINE_NAME, "stateMachineArn": SM_ARN, "type": "STANDARD"},
            {"name": "other-machine", "stateMachineArn": SM_ARN.replace(
                STATE_MACHINE_NAME, "other-machine"), "type": "STANDARD"},
        ]
        self._describe = describe if describe is not None else _describe_response()
        self._executions = executions if executions is not None else []
        self._executions_next_token = executions_next_token
        self._list_error = list_error
        self._describe_error = describe_error
        self._executions_error = executions_error
        self.list_execution_kwargs = []

    def list_state_machines(self, **kwargs):
        if self._list_error is not None:
            raise self._list_error
        return {"stateMachines": self._machines}

    def describe_state_machine(self, stateMachineArn):  # noqa: N803
        if self._describe_error is not None:
            raise self._describe_error
        return self._describe

    def list_executions(self, **kwargs):
        self.list_execution_kwargs.append(kwargs)
        if self._executions_error is not None:
            raise self._executions_error
        out = {"executions": self._executions}
        if self._executions_next_token:
            out["nextToken"] = self._executions_next_token
        return out


def _service(scheduler, sfn, **kwargs) -> GovernEvalAutomationService:
    """A service with both clients pre-injected, so no AWS call is possible."""
    svc = GovernEvalAutomationService(region="us-east-1", **kwargs)
    svc._scheduler = scheduler
    svc._sfn = sfn
    return svc


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. The classifier. Four states, by VALUE.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_a_missing_schedule_is_no_cadence_and_not_a_disabled_one():
    """THE headline mutation. `no_cadence` and `configured_disabled` are not the same claim.

    Collapsing them reports a control that does not exist as merely paused, which is the
    most flattering error this surface can make.
    """
    assert classify_cadence(
        schedule_read_ok=True, schedule_exists=False, schedule_state=None
    ) == CADENCE_NONE


def test_an_existing_disabled_schedule_is_a_configured_cadence():
    assert classify_cadence(
        schedule_read_ok=True, schedule_exists=True, schedule_state="DISABLED"
    ) == CADENCE_DISABLED


def test_an_enabled_schedule_will_fire():
    assert classify_cadence(
        schedule_read_ok=True, schedule_exists=True, schedule_state="ENABLED"
    ) == CADENCE_ENABLED


def test_a_failed_schedule_read_is_unknown_and_never_no_cadence():
    """THE second headline mutation, and the order property that makes it work.

    `read_ok` is tested BEFORE `exists`. A failed read has nothing to report an existence
    for, so `exists` is False only because there is nothing to say -- and if existence
    were checked first, the failed read would fall straight through to `no_cadence`.
    """
    got = classify_cadence(
        schedule_read_ok=False, schedule_exists=False, schedule_state=None
    )
    assert got == CADENCE_UNKNOWN
    assert got != CADENCE_NONE


def test_a_failed_read_stays_unknown_even_with_stale_state_fields():
    """Belt and braces: a read failure wins over whatever the other two arguments say."""
    assert classify_cadence(
        schedule_read_ok=False, schedule_exists=True, schedule_state="ENABLED"
    ) == CADENCE_UNKNOWN


def test_a_schedule_state_aws_adds_later_is_unknown_not_disabled():
    """An unrecognised state must not be guessed at in the reassuring direction."""
    assert classify_cadence(
        schedule_read_ok=True, schedule_exists=True, schedule_state="PAUSED"
    ) == CADENCE_UNKNOWN
    assert classify_cadence(
        schedule_read_ok=True, schedule_exists=True, schedule_state=None
    ) == CADENCE_UNKNOWN


def test_the_state_is_matched_case_insensitively_and_trimmed():
    assert classify_cadence(
        schedule_read_ok=True, schedule_exists=True, schedule_state=" enabled "
    ) == CADENCE_ENABLED


def test_the_four_states_are_four_distinct_strings():
    """A copy-paste that made two constants equal would silently merge two states."""
    assert len({CADENCE_NONE, CADENCE_DISABLED, CADENCE_ENABLED, CADENCE_UNKNOWN}) == 4


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. The ARN parse: a name reaches the response, an account id never does.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_state_machine_name_is_parsed_off_the_target_arn():
    assert state_machine_name_from_arn(SM_ARN) == STATE_MACHINE_NAME


@pytest.mark.parametrize("arn", [
    None,
    "",
    "not-an-arn",
    f"arn:aws:lambda:us-east-1:{FAKE_ACCOUNT}:function:something",
    f"arn:aws:states:us-east-1:{FAKE_ACCOUNT}:execution:mach:exec",
    f"arn:aws:states:us-east-1:{FAKE_ACCOUNT}:stateMachine:",
])
def test_anything_that_is_not_a_state_machine_arn_parses_to_none(arn):
    """None is how a schedule aimed at some OTHER target type is DETECTED, not a default."""
    assert state_machine_name_from_arn(arn) is None


# ══════════════════════════════════════════════════════════════════════════════════════
# 3. The wire format refuses both collapses.
# ══════════════════════════════════════════════════════════════════════════════════════


def _response(**overrides) -> dict:
    """A valid payload, for mutating one field at a time."""
    payload = dict(
        cadence_status=CADENCE_DISABLED,
        cadence_summary="x",
        will_fire=False,
        stale_drift_expected=True,
        stale_drift_reason="x",
        schedule=ScheduleOut(
            name=SCHEDULE_NAME, read_ok=True, exists=True, state="DISABLED",
        ),
        state_machine=StateMachineOut(name=STATE_MACHINE_NAME, read_ok=True, exists=True),
        executions=ExecutionHistoryOut(read_ok=True, cap=25, examined=0, never_run=True),
        region="us-east-1",
        policy_provenance="x",
        live=True,
        source="x",
    )
    payload.update(overrides)
    return payload


def test_the_valid_shape_really_validates():
    """Without this, every `pytest.raises` below could be passing for the wrong reason."""
    resp = EvalAutomationResponse(**_response())
    assert resp.cadence_status == CADENCE_DISABLED


def test_a_disabled_verdict_over_a_nonexistent_schedule_cannot_be_serialised():
    with pytest.raises(ValidationError, match="never built"):
        EvalAutomationResponse(**_response(
            schedule=ScheduleOut(name=SCHEDULE_NAME, read_ok=True, exists=False),
        ))


def test_an_enabled_verdict_over_a_nonexistent_schedule_cannot_be_serialised():
    with pytest.raises(ValidationError):
        EvalAutomationResponse(**_response(
            cadence_status=CADENCE_ENABLED, will_fire=True, stale_drift_expected=False,
            schedule=ScheduleOut(name=SCHEDULE_NAME, read_ok=True, exists=False),
        ))


def test_a_no_cadence_verdict_over_a_failed_read_cannot_be_serialised():
    with pytest.raises(ValidationError, match="failed read is 'unknown'"):
        EvalAutomationResponse(**_response(
            cadence_status=CADENCE_NONE, will_fire=False, stale_drift_expected=True,
            schedule=ScheduleOut(name=SCHEDULE_NAME, read_ok=False, exists=False),
            live=False,
        ))


def test_a_no_cadence_verdict_over_an_existing_schedule_cannot_be_serialised():
    with pytest.raises(ValidationError, match="understates"):
        EvalAutomationResponse(**_response(
            cadence_status=CADENCE_NONE, will_fire=False, stale_drift_expected=True,
        ))


def test_a_disabled_verdict_over_an_enabled_schedule_cannot_be_serialised():
    with pytest.raises(ValidationError):
        EvalAutomationResponse(**_response(
            schedule=ScheduleOut(
                name=SCHEDULE_NAME, read_ok=True, exists=True, state="ENABLED",
            ),
        ))


def test_an_unknown_verdict_over_a_measured_state_cannot_be_serialised():
    """`unknown` is not a safe default either: it hides a cadence that is really there."""
    with pytest.raises(ValidationError, match="unknown over a measured state"):
        EvalAutomationResponse(**_response(
            cadence_status=CADENCE_UNKNOWN, will_fire=None, stale_drift_expected=None,
        ))


def test_an_unknown_cadence_cannot_carry_a_will_fire_verdict():
    with pytest.raises(ValidationError, match="must be null"):
        EvalAutomationResponse(**_response(
            cadence_status=CADENCE_UNKNOWN, will_fire=False, stale_drift_expected=None,
            schedule=ScheduleOut(name=SCHEDULE_NAME, read_ok=False, exists=False),
            live=False,
        ))


def test_a_measured_cadence_must_state_will_fire_rather_than_leave_it_null():
    with pytest.raises(ValidationError, match="must both be stated"):
        EvalAutomationResponse(**_response(will_fire=None))


def test_a_cadence_verdict_cannot_be_published_under_a_non_live_badge():
    with pytest.raises(ValidationError, match="non-live badge"):
        EvalAutomationResponse(**_response(live=False))


def test_an_unread_execution_window_cannot_report_zero_failures():
    """`failed` is INVERTED, so a fabricated 0 is the best possible value."""
    with pytest.raises(ValidationError, match="all-clear over zero measurements"):
        ExecutionHistoryOut(read_ok=False, cap=25, failed=0)


def test_an_unread_execution_window_cannot_claim_never_run_is_false():
    with pytest.raises(ValidationError, match="must be null"):
        ExecutionHistoryOut(read_ok=False, cap=25, never_run=False)


def test_an_unread_execution_window_with_everything_null_is_fine():
    h = ExecutionHistoryOut(read_ok=False, cap=25)
    assert (h.examined, h.succeeded, h.failed, h.never_run) == (None, None, None, None)


# ══════════════════════════════════════════════════════════════════════════════════════
# 4. The service against the REAL measured state.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_live_account_reads_as_a_configured_cadence_that_is_deliberately_off():
    """The measured 2026-11-02 state, end to end."""
    svc = _service(_FakeScheduler(_schedule_response("DISABLED")), _FakeSfn())
    r = svc._fetch()

    assert r.cadence_status == CADENCE_DISABLED
    assert r.will_fire is False
    assert r.stale_drift_expected is True
    assert r.live is True

    assert r.schedule.exists is True
    assert r.schedule.state == "DISABLED"
    assert r.schedule.schedule_expression == "cron(0 6 ? * MON *)"
    assert r.schedule.schedule_timezone == "UTC"
    assert r.schedule.flexible_window_minutes == 60
    assert r.schedule.group_name == "default"
    assert r.schedule.target_is_state_machine is True
    assert r.schedule.target_state_machine_name == STATE_MACHINE_NAME
    assert r.schedule.read_error is None

    assert r.state_machine.exists is True
    assert r.state_machine.status == "ACTIVE"
    assert r.state_machine.machine_type == "STANDARD"
    assert r.state_machine.logging_level == "ALL"
    assert r.state_machine.logging_configured is True

    # Never run, and that is MEASURED rather than unread.
    assert r.executions.read_ok is True
    assert r.executions.examined == 0
    assert r.executions.never_run is True
    assert r.executions.last_execution_at is None
    assert r.executions.truncated is False
    assert r.executions.failed == 0

    assert "never" in r.note.lower()
    assert "not an error and not a failure" in r.note
    assert "EXPECTED consequence" in r.stale_drift_reason


def test_the_execution_read_is_bounded_and_discloses_its_cap():
    svc = _service(_FakeScheduler(_schedule_response()), _FakeSfn(), execution_cap=11)
    r = svc._fetch()
    assert r.executions.cap == 11
    assert svc._sfn.list_execution_kwargs[0]["maxResults"] == 11


def test_no_schedule_at_all_is_reported_as_an_absent_control_not_a_paused_one():
    """The cadence does not exist. The LOOP does, which is a different finding again."""
    svc = _service(
        _FakeScheduler(error=_client_error("ResourceNotFoundException", "GetSchedule")),
        _FakeSfn(),
    )
    r = svc._fetch()

    assert r.cadence_status == CADENCE_NONE
    assert r.will_fire is False
    assert r.stale_drift_expected is True
    # The schedule READ answered, so this is a measured absence and the surface is live.
    assert r.live is True
    assert r.schedule.read_ok is True
    assert r.schedule.exists is False
    assert r.schedule.state is None
    assert "NO evaluation cadence exists" in r.cadence_summary
    assert "ABSENT rather than paused" in r.cadence_summary
    # The loop is provisioned; only the cadence is missing.
    assert r.state_machine.exists is True
    assert "machinery exists" in r.cadence_summary
    assert "nothing to enable" in r.stale_drift_reason


def test_nothing_provisioned_at_all_reports_both_halves_missing():
    svc = _service(
        _FakeScheduler(error=_client_error("ResourceNotFoundException", "GetSchedule")),
        _FakeSfn(machines=[{"name": "unrelated", "stateMachineArn": "arn:x"}]),
    )
    r = svc._fetch()
    assert r.cadence_status == CADENCE_NONE
    assert r.state_machine.exists is False
    assert r.state_machine.read_ok is True
    assert "no Step Functions loop is provisioned either" in r.cadence_summary
    # A machine that does not exist has no executions. MEASURED zero, with the cause named.
    assert r.executions.read_ok is True
    assert r.executions.examined == 0
    assert r.executions.never_run is True
    assert "nothing that could have run" in r.note


def test_a_failed_schedule_read_is_unknown_live_false_and_never_says_no_cadence():
    """The fourth state. A broken read must not look like a measured absence."""
    svc = _service(
        _FakeScheduler(error=_client_error("AccessDeniedException", "GetSchedule")),
        _FakeSfn(),
    )
    r = svc._fetch()

    assert r.cadence_status == CADENCE_UNKNOWN
    assert r.live is False
    assert r.will_fire is None
    assert r.stale_drift_expected is None
    assert r.schedule.read_ok is False
    assert r.schedule.exists is False
    assert "UNKNOWN" in r.cadence_summary
    assert "NOT the same as no cadence" in r.cadence_summary
    # The note must say OUT LOUD that it is refusing the collapse, and name the cause.
    assert "deliberately NOT reported as 'no cadence'" in r.note
    assert "blame the estate" in r.note
    assert "AccessDeniedException" in r.schedule.read_error
    assert r.source == "unavailable-fallback"
    # And the reason nothing has run must not be attributed to a configuration nobody read.
    assert "could not be read" in r.note


def test_a_failed_schedule_read_does_not_suppress_the_step_functions_reads():
    """The reads degrade INDEPENDENTLY: the loop can still be reported as provisioned."""
    svc = _service(
        _FakeScheduler(error=_client_error("AccessDeniedException", "GetSchedule")),
        _FakeSfn(),
    )
    r = svc._fetch()
    assert r.live is False
    assert r.state_machine.read_ok is True
    assert r.state_machine.exists is True
    assert r.state_machine.status == "ACTIVE"


def test_an_enabled_schedule_will_fire_and_a_stale_series_becomes_a_real_finding():
    svc = _service(_FakeScheduler(_schedule_response("ENABLED")), _FakeSfn())
    r = svc._fetch()
    assert r.cadence_status == CADENCE_ENABLED
    assert r.will_fire is True
    assert r.stale_drift_expected is False
    assert "ENABLED" in r.cadence_summary
    assert "real finding" in r.stale_drift_reason


def test_a_schedule_state_aws_adds_later_degrades_to_unknown_while_staying_live():
    """The read answered, so `live` is true -- but the verdict is still UNKNOWN."""
    svc = _service(_FakeScheduler(_schedule_response("PAUSED")), _FakeSfn())
    r = svc._fetch()
    assert r.cadence_status == CADENCE_UNKNOWN
    assert r.live is True
    assert r.will_fire is None
    assert "does not recognise" in r.cadence_summary


def test_a_window_that_is_not_flexible_reports_null_minutes_and_not_zero():
    """0 minutes and 'no window' are different configurations; 0 reads as a hard deadline."""
    svc = _service(
        _FakeScheduler(_schedule_response(FlexibleTimeWindow={"Mode": "OFF"})),
        _FakeSfn(),
    )
    r = svc._fetch()
    assert r.schedule.flexible_window_minutes is None


def test_a_schedule_pointed_at_something_other_than_the_loop_is_called_out():
    svc = _service(
        _FakeScheduler(_schedule_response(Target={
            "Arn": f"arn:aws:lambda:us-east-1:{FAKE_ACCOUNT}:function:unrelated",
            "RoleArn": SCHED_ROLE_ARN,
        })),
        _FakeSfn(),
    )
    r = svc._fetch()
    assert r.schedule.target_is_state_machine is False
    assert r.schedule.target_state_machine_name is None
    assert "target is NOT a state machine" in r.note


def test_a_cadence_whose_loop_is_missing_is_reported_as_firing_into_nothing():
    svc = _service(
        _FakeScheduler(_schedule_response()),
        _FakeSfn(machines=[{"name": "unrelated", "stateMachineArn": "arn:x"}]),
    )
    r = svc._fetch()
    assert r.cadence_status == CADENCE_DISABLED
    assert r.state_machine.exists is False
    assert "fire into nothing" in r.note


# ── the execution window ──────────────────────────────────────────────────────────────


def _execution(name: str, status: str, started: datetime, stopped=None) -> dict:
    row = {
        "executionArn": f"arn:aws:states:us-east-1:{FAKE_ACCOUNT}:execution:"
                        f"{STATE_MACHINE_NAME}:{name}",
        "stateMachineArn": SM_ARN,
        "name": name,
        "status": status,
        "startDate": started,
    }
    if stopped is not None:
        row["stopDate"] = stopped
    return row


def test_execution_statuses_are_counted_against_a_published_denominator():
    runs = [
        _execution("a", "SUCCEEDED", CREATED, CREATED + timedelta(minutes=30)),
        _execution("b", "FAILED", CREATED - timedelta(days=7), CREATED - timedelta(days=7)),
        _execution("c", "RUNNING", CREATED - timedelta(days=14)),
        _execution("d", "ABORTED", CREATED - timedelta(days=21),
                   CREATED - timedelta(days=21)),
        _execution("e", "TIMED_OUT", CREATED - timedelta(days=28),
                   CREATED - timedelta(days=28)),
    ]
    svc = _service(_FakeScheduler(_schedule_response("ENABLED")), _FakeSfn(executions=runs))
    r = svc._fetch()
    e = r.executions
    assert (e.succeeded, e.failed, e.running, e.other) == (1, 1, 1, 2)
    assert e.examined == 5
    assert e.succeeded + e.failed + e.running + e.other == e.examined
    assert e.never_run is False
    assert f"over the {e.examined} most recent execution(s)" in r.note


def test_the_last_execution_is_the_newest_by_date_not_the_first_in_the_list():
    """Crosses the branch: the fixture is deliberately NOT newest-first.

    ListExecutions documents a most-recent-first ordering, and this does not rely on it.
    Taking `executions[0]` would make `last_execution_at` the OLDEST run the moment that
    ordering changed, which inflates staleness in the reassuring direction.
    """
    oldest = CREATED - timedelta(days=30)
    newest = CREATED
    runs = [
        _execution("old", "FAILED", oldest, oldest),
        _execution("new", "SUCCEEDED", newest, newest),
    ]
    svc = _service(_FakeScheduler(_schedule_response("ENABLED")), _FakeSfn(executions=runs))
    r = svc._fetch()
    assert r.executions.last_execution_at == newest.isoformat()
    assert r.executions.last_execution_status == "SUCCEEDED"
    assert r.executions.last_execution_at != oldest.isoformat()


def test_a_capped_window_is_disclosed_as_truncated():
    runs = [_execution(f"r{i}", "SUCCEEDED", CREATED - timedelta(days=i)) for i in range(2)]
    svc = _service(
        _FakeScheduler(_schedule_response("ENABLED")),
        _FakeSfn(executions=runs, executions_next_token="more"),
        execution_cap=2,
    )
    r = svc._fetch()
    assert r.executions.truncated is True
    assert r.executions.examined == 2
    # A truncated window cannot say "never run", whatever it found.
    assert r.executions.never_run is False
    assert "CAPPED at 2" in r.note
    assert "not the machine's whole history" in r.note


def test_an_empty_page_that_still_carries_a_token_is_unknown_not_never_run():
    """The boundary no other fixture crossed, and the one a mutation found.

    AWS can answer ListExecutions with an empty `executions` array AND a nextToken. With
    zero rows the obvious predicate `len(rows) == 0` says "never run" -- the flattering
    collapse -- about a machine whose history is merely paginated out of reach. Neither
    verdict is observed here, so `never_run` is None.
    """
    svc = _service(
        _FakeScheduler(_schedule_response("ENABLED")),
        _FakeSfn(executions=[], executions_next_token="more"),
        execution_cap=2,
    )
    r = svc._fetch()
    assert r.executions.read_ok is True
    assert r.executions.examined == 0
    assert r.executions.truncated is True
    assert r.executions.never_run is None
    assert r.executions.never_run is not True


def test_an_untruncated_window_says_so_rather_than_implying_a_cap_was_hit():
    """The other side of the same boundary."""
    runs = [_execution("only", "SUCCEEDED", CREATED)]
    svc = _service(
        _FakeScheduler(_schedule_response("ENABLED")),
        _FakeSfn(executions=runs),
        execution_cap=2,
    )
    r = svc._fetch()
    assert r.executions.truncated is False
    assert "this is the whole history" in r.note


def test_a_failed_execution_read_nulls_every_count_rather_than_zeroing_them():
    svc = _service(
        _FakeScheduler(_schedule_response()),
        _FakeSfn(executions_error=_client_error("AccessDeniedException", "ListExecutions")),
    )
    r = svc._fetch()
    e = r.executions
    assert e.read_ok is False
    assert (e.examined, e.succeeded, e.failed, e.running, e.other) == (
        None, None, None, None, None
    )
    assert e.never_run is None
    assert e.last_execution_at is None
    # The cadence verdict is unaffected: the schedule read answered.
    assert r.cadence_status == CADENCE_DISABLED
    assert r.live is True
    assert "NULL rather than zero" in r.note


def test_a_denied_describe_keeps_a_machine_that_list_already_observed():
    """exists=False here would DELETE a resource ListStateMachines just returned."""
    svc = _service(
        _FakeScheduler(_schedule_response()),
        _FakeSfn(describe_error=_client_error("AccessDeniedException", "DescribeStateMachine")),
    )
    r = svc._fetch()
    assert r.state_machine.exists is True
    assert r.state_machine.read_ok is False
    assert r.state_machine.status is None
    assert r.state_machine.machine_type is None
    assert r.state_machine.logging_level is None
    assert r.state_machine.logging_configured is None
    assert "UNMEASURED rather than absent" in r.note


def test_a_failed_list_state_machines_leaves_the_loop_unknown_not_absent():
    svc = _service(
        _FakeScheduler(_schedule_response()),
        _FakeSfn(list_error=_client_error("AccessDeniedException", "ListStateMachines")),
    )
    r = svc._fetch()
    assert r.state_machine.read_ok is False
    assert r.state_machine.exists is False
    assert r.executions.read_ok is False
    assert r.executions.never_run is None
    assert "UNKNOWN rather than absent" in r.state_machine.read_error
    # And the cadence itself is still measured.
    assert r.cadence_status == CADENCE_DISABLED


def test_a_logging_configuration_with_no_destination_reports_false_not_null():
    svc = _service(
        _FakeScheduler(_schedule_response()),
        _FakeSfn(describe=_describe_response(
            loggingConfiguration={"level": "OFF", "includeExecutionData": False},
        )),
    )
    r = svc._fetch()
    assert r.state_machine.logging_level == "OFF"
    assert r.state_machine.logging_configured is False


# ══════════════════════════════════════════════════════════════════════════════════════
# 5. Disclosure, masking and caching.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_no_account_id_or_arn_reaches_the_response():
    """Every ARN in the fixtures carries the placeholder account; none may survive.

    The denied-read case is included because a botocore AccessDenied body quotes the
    calling principal's own assumed-role ARN, which is how this leak class usually ships.
    """
    for scheduler, sfn in (
        (_FakeScheduler(_schedule_response()), _FakeSfn()),
        (_FakeScheduler(error=_client_error("AccessDeniedException", "GetSchedule")),
         _FakeSfn(describe_error=_client_error("AccessDeniedException", "DescribeStateMachine"))),
        (_FakeScheduler(_schedule_response("ENABLED")),
         _FakeSfn(executions=[_execution("a", "FAILED", CREATED, CREATED)])),
    ):
        body = _service(scheduler, sfn)._fetch().model_dump_json()
        assert FAKE_ACCOUNT not in body
        assert "arn:aws:" not in body
        assert "assumed-role" not in body


def test_the_policy_provenance_labels_the_cadence_as_a_choice():
    r = _service(_FakeScheduler(_schedule_response()), _FakeSfn())._fetch()
    assert "POLICY, NOT MEASUREMENT" in r.policy_provenance
    assert r.policy_provenance in r.note


def test_the_note_carries_the_method_behind_every_number():
    r = _service(_FakeScheduler(_schedule_response()), _FakeSfn())._fetch()
    for api in ("scheduler:GetSchedule", "states:ListStateMachines",
                "states:DescribeStateMachine", "states:ListExecutions"):
        assert api in r.note
    assert "us-east-1" in r.note


def test_no_next_fire_time_is_published_because_aws_does_not_report_one():
    """GetSchedule carries no next-invocation field, so a computed one would be derived."""
    r = _service(_FakeScheduler(_schedule_response()), _FakeSfn())._fetch()
    assert not hasattr(r, "next_fire_at")
    assert "no next-invocation field" in r.note


def test_the_region_is_pinned_to_us_east_1_because_a_wrong_region_lies_plausibly():
    """The region is a correctness property here, not a configuration preference.

    MEASURED 2026-11-02: this host exports `AWS_REGION=us-west-2`, which is not one of the
    three region tiers, and `GovernEvalAutomationService(region="us-west-2")._fetch()`
    returns `cadence_status="no_cadence"` with `live=True` -- a self-consistent, measured,
    completely wrong "this governance control does not exist", published under a Live
    badge. The pin is what prevents it; the honest-degrade path cannot, because nothing
    failed.

    The Bedrock estate and the evaluation dataset bucket are both in us-east-1 and a
    Bedrock evaluation job must run in the region holding its dataset, so the automation
    can only exist there.
    """
    assert AUTOMATION_REGION == "us-east-1"
    assert GovernEvalAutomationService().region == AUTOMATION_REGION


def test_a_non_live_result_is_not_cached_so_a_transient_failure_does_not_stick():
    """`should_cache=lambda r: r.live`. A cached UNKNOWN would outlive the outage."""
    scheduler = _FakeScheduler(error=_client_error("AccessDeniedException", "GetSchedule"))
    # A distinctive cap keeps this test's cache key to itself.
    svc = _service(scheduler, _FakeSfn(), execution_cap=7)

    first = svc.get_automation()
    assert first.live is False
    assert first.cadence_status == CADENCE_UNKNOWN

    scheduler._error = None
    scheduler._response = _schedule_response("DISABLED")
    second = svc.get_automation()
    assert second.live is True
    assert second.cadence_status == CADENCE_DISABLED

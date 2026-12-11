"""THE SERVICE NEVER CALLS update_schedule WHEN ANYTHING REFUSES.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT THIS GATE IS DEFENDING
══════════════════════════════════════════════════════════════════════════════════════════

`POST /govern/evals/automation-apply` is stage 1 of the model pipeline's write path, and it
is a BILLABLE act in one direction only. Enabling `ava-govern-model-eval-probe` makes it
fire weekly, and every firing bills Bedrock inference per dataset record per model plus the
judge once per metric. Bedrock has no dry run: running the evaluation IS the spend. So the
failure that matters here is not a wrong number on a panel, it is a recurring charge nobody
asked for.

── THE ONE ASSERTION THAT MATTERS ─────────────────────────────────────────────────────────
`update_schedule` is recorded by a stub and asserted EMPTY on every refusing path. Asserting
the response shape is not enough, and this repo has already paid for learning it: a response
saying `state: refused` while the write has already fired is the exact defect these tests
exist to catch, and the response is computed AFTER the call. The same lesson as
`tests/test_govern_model_enforcement_service_apply.py`, where three service-level mutations
survived precisely because nothing tested the caller.

── THE FOUR COLLAPSES THIS FILE CROSSES THE BOUNDARY ON ───────────────────────────────────
Every one of these is a VALUE assertion over a fixture that sits on BOTH sides of the branch,
because a type checker cannot tell any of them apart -- `None` and `False` are both falsy, and
all four states are `str`:

  1. `enabled=None` collapsed to `False`. "The schedule read did not answer" would become
     "the cadence is off", and the apply would then compute a transition from nothing.
  2. The `already_in_desired_state` refusal removed. A no-op write on a billable schedule
     would return success for a change that did not happen.
  3. The `cost_unknown_while_enabling` refusal removed, OR made symmetric. The asymmetry is
     the design: enabling an unpriceable recurring charge is the worst outcome reachable
     here; disabling one is strictly an improvement, so DISABLE is never refused for it.
  4. `enabled_after` echoed from the request instead of read back. A prediction wearing the
     shape of a measurement.

Plus the one that is specific to this AWS call and is the sharpest of the five:
`scheduler:UpdateSchedule` is a FULL REPLACEMENT -- AWS's own reference says it resets every
omitted optional field to its system default -- so a write that forwards fewer fields than
GetSchedule returned DESTROYS the cadence it was meant to enable while returning success.
`test_the_write_resends_every_definition_field_*` pins the forwarded set by exact membership
AND by length, because a `toContain`-shaped assertion over it is satisfied by any one key.

THE FIXTURES ARE THE REAL SCHEDULE, measured live in us-east-1 on 2026-11-10 via
`aws scheduler get-schedule --name ava-govern-model-eval-probe`:

    State DISABLED, cron(0 6 ? * MON *) UTC, flexible window 60m, group `default`,
    ActionAfterCompletion NONE, target = the state machine, and a Target.Input payload
    declaring 3 models, the 150-record dataset, 4 metrics and the pinned judge.

Account ids in fixture ARNs are the RFC-style placeholder 123456789012, never a real one.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional

import pytest
from botocore.exceptions import ClientError
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from models.govern_eval_automation import (  # noqa: E402
    ADVISORY_REFUSALS,
    DESIRED_STATES,
    SCHEDULE_DISABLED,
    SCHEDULE_ENABLED,
    AutomationApplyRequest,
    AutomationApplyResponse,
    AutomationPlanResponse,
    CadenceApplyRefusal,
    cadence_apply_refusals,
    cadence_in_english,
    cost_drivers_from_target_input,
    missing_definition_fields,
    only_dry_run_refuses,
    schedule_enabled_tristate,
    update_schedule_forward_keys,
    update_schedule_required_keys,
)
from services.govern_eval_automation_service import (  # noqa: E402
    SCHEDULE_NAME,
    GovernEvalAutomationService,
)
from services.govern_evals_service import GovernEvalsService  # noqa: E402

FAKE_ACCOUNT = "123456789012"
SM_ARN = f"arn:aws:states:us-east-1:{FAKE_ACCOUNT}:stateMachine:{SCHEDULE_NAME}"
SCHED_ROLE_ARN = f"arn:aws:iam::{FAKE_ACCOUNT}:role/AVAGovernEvalSchedulerRole"
CREATED = datetime(2026, 11, 2, 22, 51, 54, tzinfo=timezone.utc)

GOOD_REASON = "enabling the weekly cadence to end the single-observation drift series"

#: Has a VERIFIED AWS Price List rate, so this model prices. Chosen over a current-generation
#: id on purpose: a Claude 3 rate is traceable to the Price List API and is not going to be
#: edited out of `core/model_pricing.py` by a future pricing pass, which would silently turn
#: this fixture into the unpriced one and delete the branch it exists to cross.
PRICED_MODEL = "anthropic.claude-3-haiku-20240307-v1:0"
#: Guaranteed to have NO rate. A made-up vendor id rather than a real unpriced model, so
#: adding a rate for a real model can never flip this fixture to the other side of the branch.
UNPRICED_MODEL = "examplevendor.model-with-no-published-rate-v9"
JUDGE_MODEL = "anthropic.claude-3-haiku-20240307-v1:0"

DENIED_MESSAGE = (
    f"User: arn:aws:sts::{FAKE_ACCOUNT}:assumed-role/ava-govern-reader/sess-1 is not "
    f"authorized to perform: scheduler:UpdateSchedule on resource: "
    f"arn:aws:scheduler:us-east-1:{FAKE_ACCOUNT}:schedule/default/{SCHEDULE_NAME}"
)


def _client_error(code: str, op: str) -> ClientError:
    return ClientError(
        {"Error": {"Code": code, "Message": DENIED_MESSAGE},
         "ResponseMetadata": {"HTTPStatusCode": 400}},
        op,
    )


def _target_input(
    models=(PRICED_MODEL,), metrics=("Correctness", "Faithfulness"), dataset="s3://b/d.jsonl",
    judge=JUDGE_MODEL,
) -> str:
    return json.dumps({
        "models": list(models),
        "dataset": dataset,
        "output": "s3://b/out/",
        "roleArn": f"arn:aws:iam::{FAKE_ACCOUNT}:role/AVAGovernModelEvalRole",
        "judge": judge,
        "metricNames": list(metrics),
        "stamp": "<aws.scheduler.scheduled-time>",
    })


def _schedule(state: str = SCHEDULE_DISABLED, *, target_input=None, **overrides) -> dict:
    """The live GetSchedule response shape, measured 2026-11-10."""
    resp = {
        "ActionAfterCompletion": "NONE",
        "Arn": f"arn:aws:scheduler:us-east-1:{FAKE_ACCOUNT}:schedule/default/{SCHEDULE_NAME}",
        "CreationDate": CREATED,
        "Description": "Recurring Bedrock evaluation probe for AVA Govern drift detection.",
        "FlexibleTimeWindow": {"MaximumWindowInMinutes": 60, "Mode": "FLEXIBLE"},
        "GroupName": "default",
        "LastModificationDate": CREATED,
        "Name": SCHEDULE_NAME,
        "ScheduleExpression": "cron(0 6 ? * MON *)",
        "ScheduleExpressionTimezone": "UTC",
        "State": state,
        "Target": {
            "Arn": SM_ARN,
            "Input": _target_input() if target_input is None else target_input,
            "RetryPolicy": {"MaximumEventAgeInSeconds": 3600, "MaximumRetryAttempts": 2},
            "RoleArn": SCHED_ROLE_ARN,
        },
    }
    resp.update(overrides)
    return resp


class FakeScheduler:
    """Records every write. Reads are configurable, and may differ before and after.

    `update_schedule` APPENDS rather than no-ops so an unwanted call is visible as DATA
    rather than inferred from a response field computed after it.
    """

    def __init__(
        self,
        response: Optional[dict] = None,
        *,
        get_error: Optional[Exception] = None,
        update_error: Optional[Exception] = None,
        verify_response: Optional[dict] = None,
        verify_error: Optional[Exception] = None,
        apply_state_on_write: bool = True,
    ):
        self.update_calls: List[dict] = []
        self.get_calls: List[str] = []
        self._response = _schedule() if response is None else response
        self._get_error = get_error
        self._update_error = update_error
        self._verify_response = verify_response
        self._verify_error = verify_error
        self._apply_state_on_write = apply_state_on_write
        self._written = False

    def get_schedule(self, Name):  # noqa: N803 - boto3's parameter name
        self.get_calls.append(Name)
        if self._written:
            if self._verify_error is not None:
                raise self._verify_error
            if self._verify_response is not None:
                return self._verify_response
        if self._get_error is not None:
            raise self._get_error
        return self._response

    def update_schedule(self, **kwargs):
        if self._update_error is not None:
            raise self._update_error
        self.update_calls.append(kwargs)
        self._written = True
        if self._apply_state_on_write and self._verify_response is None:
            # AWS really does reflect the new state on the next read; model that so the
            # read-back assertions describe the real service rather than a stub artefact.
            self._response = dict(self._response, State=kwargs.get("State"))
        return {"ScheduleArn": self._response.get("Arn")}


class FakeEvals(GovernEvalsService):
    """The REAL cost estimator over a stubbed dataset read.

    `_estimate_cost` is deliberately NOT stubbed. It is the repo's one definition of what an
    evaluation job costs, and a stub of it would make every cost assertion here a statement
    about the stub. Only `_read_dataset` is replaced, because that is the half that needs S3.
    """

    def __init__(self, records=150, version="v1", avg_prompt=102.1, avg_ref=1156.3):
        super().__init__(region="us-east-1")
        self._fixture = (records, version, avg_prompt, avg_ref)
        self.dataset_calls: List[str] = []

    def _read_dataset(self, s3_uri: str):
        self.dataset_calls.append(s3_uri)
        return self._fixture


def _service(scheduler: FakeScheduler, evals: Optional[FakeEvals] = None):
    svc = GovernEvalAutomationService(region="us-east-1")
    svc._scheduler = scheduler
    svc._sfn = object()  # the write path must never touch Step Functions
    svc._evals = evals if evals is not None else FakeEvals()
    return svc


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. UNKNOWN IS NOT OFF. The tri-state, by VALUE, on both sides of every branch.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_a_failed_schedule_read_is_unknown_and_not_disabled():
    """MUTATION TARGET: `enabled` coalesced to False.

    `schedule_enabled_tristate` returning False for an unread schedule would publish "the
    cadence is off" over a permission or network failure, and the apply would then compute a
    transition from nothing. `is None` rather than `not ...`: False is falsy too.
    """
    assert schedule_enabled_tristate(read_ok=False, exists=False, state=None) is None
    # And a read that answered DISABLED is a MEASURED False, not None. Both directions, or
    # a mutation that returns None unconditionally would also pass.
    assert schedule_enabled_tristate(
        read_ok=True, exists=True, state=SCHEDULE_DISABLED
    ) is False
    assert schedule_enabled_tristate(
        read_ok=True, exists=True, state=SCHEDULE_ENABLED
    ) is True


def test_an_absent_schedule_is_unknown_rather_than_disabled():
    """No schedule has no state. False here would invent a configured, paused control."""
    assert schedule_enabled_tristate(read_ok=True, exists=False, state=None) is None


@pytest.mark.parametrize(
    "read_ok,exists",
    [(False, True), (False, False), (True, False)],
)
def test_read_ok_and_exists_DOMINATE_a_state_string(read_ok, exists):
    """ORDER IS LOAD-BEARING, and this test exists because a mutation proved it had to.

    The combination looks impossible -- a state of "ENABLED" beside a read that did not
    answer -- and that is exactly why it needs asserting. `_schedule_out` happens to leave
    `state=None` on both the failed-read and the absent-schedule paths today, so deleting
    the `read_ok`/`exists` guard entirely left all 107 tests in this file GREEN: every
    fixture sat on one side of the branch, and the mutant reached the same answer by a
    different route. Found by mutation, not by inspection, which is the third time this
    repo has recorded that shape.

    So this asserts the RULE rather than today's call sites: a read that did not answer is
    UNKNOWN no matter what else is in the payload, and a schedule that does not exist has
    no state to report. `classify_cadence` carries the identical guard with the identical
    argument, and keeping the two parallel is the point.
    """
    assert schedule_enabled_tristate(
        read_ok=read_ok, exists=exists, state=SCHEDULE_ENABLED
    ) is None


def test_a_state_aws_added_later_is_unknown_in_neither_direction():
    assert schedule_enabled_tristate(read_ok=True, exists=True, state="PAUSED") is None
    assert schedule_enabled_tristate(read_ok=True, exists=True, state="") is None


@pytest.mark.parametrize("state", ["enabled", " Enabled ", "ENABLED"])
def test_the_state_comparison_is_case_and_whitespace_tolerant(state):
    assert schedule_enabled_tristate(read_ok=True, exists=True, state=state) is True


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. THE REFUSALS. Pure, all at once, and asymmetric on purpose.
# ══════════════════════════════════════════════════════════════════════════════════════


def _refuse(**kw):
    base = dict(
        desired_state=SCHEDULE_ENABLED,
        enabled=False,
        schedule_exists=True,
        missing_definition=[],
        estimated_cost_usd_per_firing=1.61,
        # The DEFAULT fixture is a fully-priced firing, so there is no bound beside the
        # estimate — the two are mutually exclusive by construction in the service, and a
        # fixture carrying both would let a test pass for the wrong reason.
        max_cost_usd_per_firing=None,
        cost_basis="priced",
        reason=GOOD_REASON,
        dry_run=False,
    )
    base.update(kw)
    return [c for c, _ in cadence_apply_refusals(**base)]


def test_a_clear_enable_refuses_nothing():
    """THE NEGATIVE CONTROL, and it is the reason every test below can mean anything.

    Without a fixture that reaches zero refusals, a mutation making some refusal
    unconditional would leave every other assertion in this section still passing.
    """
    assert _refuse() == []


def test_an_unreadable_current_state_refuses_in_both_directions():
    for desired in DESIRED_STATES:
        codes = _refuse(desired_state=desired, enabled=None)
        assert CadenceApplyRefusal.CURRENT_STATE_UNKNOWN.value in codes


def test_an_unreadable_state_does_not_also_claim_the_schedule_is_already_off():
    """MUTATION TARGET: `enabled` coalesced to False, seen from the refusal side.

    With `enabled=None` and `desired_state=DISABLED`, a collapse to False would ALSO add
    `already_in_desired_state` -- i.e. it would report a no-op against a state nothing read.
    That is the flattering failure: it reads as "nothing to do here".
    """
    codes = _refuse(desired_state=SCHEDULE_DISABLED, enabled=None)
    assert CadenceApplyRefusal.ALREADY_IN_DESIRED_STATE.value not in codes
    assert CadenceApplyRefusal.CURRENT_STATE_UNKNOWN.value in codes


@pytest.mark.parametrize(
    "enabled,desired",
    [(True, SCHEDULE_ENABLED), (False, SCHEDULE_DISABLED)],
)
def test_a_no_op_write_on_a_billable_schedule_is_refused(enabled, desired):
    """MUTATION TARGET: the already-in-that-state refusal removed.

    Both arms, because a one-sided test is satisfied by a mutation that only breaks the
    other. A no-op write returns success for a change that did not happen, records a reason
    against a transition that never occurred, and still carries the full-replacement risk.
    """
    assert CadenceApplyRefusal.ALREADY_IN_DESIRED_STATE.value in _refuse(
        enabled=enabled, desired_state=desired
    )


@pytest.mark.parametrize(
    "enabled,desired",
    [(False, SCHEDULE_ENABLED), (True, SCHEDULE_DISABLED)],
)
def test_a_real_transition_is_not_refused_as_a_no_op(enabled, desired):
    assert CadenceApplyRefusal.ALREADY_IN_DESIRED_STATE.value not in _refuse(
        enabled=enabled, desired_state=desired
    )


def test_enabling_with_an_unpriceable_firing_is_refused():
    """MUTATION TARGET: the cost-unknown-while-enabling refusal removed.

    This is the refusal that stops a RECURRING bill of unknown size being started by a
    single request, which is the worst outcome reachable from this endpoint.
    """
    codes = _refuse(desired_state=SCHEDULE_ENABLED, estimated_cost_usd_per_firing=None)
    assert CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value in codes


def test_disabling_with_an_unpriceable_firing_is_NOT_refused():
    """MUTATION TARGET: the asymmetry removed.

    THE WHOLE DESIGN IS IN THIS TEST. Disabling stops spend, so not knowing the size of a
    bill is not a reason to keep paying it. A symmetric guard would make the SAFE direction
    unreachable precisely when the dangerous one is blocked -- i.e. it would strand an
    operator with a running, unpriceable cadence they could not turn off.
    """
    codes = _refuse(
        desired_state=SCHEDULE_DISABLED, enabled=True, estimated_cost_usd_per_firing=None
    )
    assert CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value not in codes
    assert codes == []


def test_a_zero_cost_firing_is_priced_and_not_treated_as_unknown():
    """0.0 is a MEASURED cost. `if not cost:` instead of `is None` would refuse it."""
    codes = _refuse(desired_state=SCHEDULE_ENABLED, estimated_cost_usd_per_firing=0.0)
    assert CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value not in codes


@pytest.mark.parametrize("reason", [None, "", "   ", "fix", "a" * 40, "x " * 15])
def test_a_trivial_reason_is_refused(reason):
    """MUTATION TARGET: the reason check dropped.

    `"a" * 40` clears a length floor while carrying no information, and `"x " * 15` is the
    repeated-token form. Both come from `reason_is_trivial`, which is IMPORTED from
    `govern_model_enforcement` rather than reimplemented here -- see the next test.
    """
    assert CadenceApplyRefusal.REASON_MISSING_OR_TRIVIAL.value in _refuse(reason=reason)


def test_the_reason_threshold_is_the_shared_one_and_not_a_second_definition():
    """One question, one answer. A second threshold here would become the real gate.

    Asserted by IDENTITY against the imported object, not by behaviour: two functions that
    happen to agree on this file's fixtures would pass a behavioural check and still be two
    definitions.
    """
    import models.govern_eval_automation as mod
    from models.govern_model_enforcement import reason_is_trivial as shared

    assert mod.reason_is_trivial is shared


def test_dry_run_is_itself_a_refusal_and_is_reported_not_skipped():
    codes = _refuse(dry_run=True)
    assert codes == [CadenceApplyRefusal.DRY_RUN_NOT_DISABLED.value]
    assert only_dry_run_refuses(
        cadence_apply_refusals(
            desired_state=SCHEDULE_ENABLED, enabled=False, schedule_exists=True,
            missing_definition=[], estimated_cost_usd_per_firing=1.61,
            max_cost_usd_per_firing=None, cost_basis="p",
            reason=GOOD_REASON, dry_run=True,
        )
    ) is True


def test_only_dry_run_refuses_is_false_when_anything_else_also_refused():
    """Otherwise `would_write` would overstate readiness on a blocked act."""
    refusals = cadence_apply_refusals(
        desired_state=SCHEDULE_ENABLED, enabled=False, schedule_exists=True,
        missing_definition=[], estimated_cost_usd_per_firing=None,
        max_cost_usd_per_firing=None, cost_basis="x",
        reason=GOOD_REASON, dry_run=True,
    )
    assert only_dry_run_refuses(refusals) is False


def test_an_absent_schedule_refuses_because_update_cannot_create_one():
    codes = _refuse(enabled=None, schedule_exists=False)
    assert CadenceApplyRefusal.NO_SCHEDULE_TO_UPDATE.value in codes


def test_an_unknown_schedule_existence_does_not_claim_the_schedule_is_absent():
    """`schedule_exists=None` is "the read did not answer", not "there is none"."""
    codes = _refuse(enabled=None, schedule_exists=None)
    assert CadenceApplyRefusal.NO_SCHEDULE_TO_UPDATE.value not in codes


def test_a_partially_read_definition_refuses_because_update_is_a_full_replacement():
    codes = _refuse(missing_definition=["Target.RoleArn"])
    assert CadenceApplyRefusal.SCHEDULE_DEFINITION_INCOMPLETE.value in codes


def test_an_unknown_desired_state_is_refused_rather_than_passed_to_aws():
    codes = _refuse(desired_state="PAUSED")
    assert CadenceApplyRefusal.DESIRED_STATE_INVALID.value in codes
    # And it must not ALSO be graded as a transition: neither the no-op check nor the cost
    # check may fire for a state this code does not recognise.
    assert CadenceApplyRefusal.ALREADY_IN_DESIRED_STATE.value not in codes


def test_every_refusal_carries_a_detail_sentence():
    """A code with no sentence is a dead end for whoever has to clear it."""
    refusals = cadence_apply_refusals(
        desired_state="PAUSED", enabled=None, schedule_exists=False,
        missing_definition=["Target.Arn"], estimated_cost_usd_per_firing=None,
        max_cost_usd_per_firing=None, cost_basis="nope", reason="x", dry_run=True,
    )
    assert len(refusals) >= 6
    for code, detail in refusals:
        assert code in {r.value for r in CadenceApplyRefusal}
        assert len(detail) > 60, code


def test_the_refusal_vocabulary_is_pinned_by_exact_membership():
    """CARDINALITY PIN. A deleted enum member is a deleted guard, and a `>=` check or a
    `toContain`-shaped assertion over the set would pass for it."""
    assert {r.value for r in CadenceApplyRefusal} == {
        "current_state_unknown",
        "no_schedule_to_update",
        "schedule_definition_incomplete",
        "already_in_desired_state",
        "reason_missing_or_trivial",
        "cost_unknown_while_enabling",
        "dry_run_not_disabled",
        "desired_state_invalid",
    }


def test_the_advisory_split_names_exactly_the_two_a_plan_cannot_clear():
    assert ADVISORY_REFUSALS == frozenset({
        CadenceApplyRefusal.REASON_MISSING_OR_TRIVIAL.value,
        CadenceApplyRefusal.DRY_RUN_NOT_DISABLED.value,
    })


def test_a_plan_with_no_transition_cannot_fire_the_two_transition_refusals():
    """`desired_state=None` is how the plan asks "what already blocks this"."""
    codes = _refuse(desired_state=None, enabled=True, estimated_cost_usd_per_firing=None)
    assert CadenceApplyRefusal.ALREADY_IN_DESIRED_STATE.value not in codes
    assert CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value not in codes
    assert CadenceApplyRefusal.DESIRED_STATE_INVALID.value not in codes


# ══════════════════════════════════════════════════════════════════════════════════════
# 3. `dry_run` DEFAULTS TRUE, at the type boundary.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_dry_run_defaults_to_true_on_the_request_model():
    """MUTATION TARGET: `dry_run: bool = False`.

    The default is the whole reason this is a model rather than three loose parameters: an
    omitted field must produce a refusal with a sentence, never a silent write.
    """
    req = AutomationApplyRequest(desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON)
    assert req.dry_run is True


def test_a_missing_reason_fails_at_the_schema_boundary():
    with pytest.raises(ValidationError):
        AutomationApplyRequest(desired_state=SCHEDULE_ENABLED)


def test_dry_run_must_be_passed_false_explicitly_to_reach_a_write():
    req = AutomationApplyRequest(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert req.dry_run is False


# ══════════════════════════════════════════════════════════════════════════════════════
# 4. THE WIRE FORMAT REFUSES TO CARRY A FABRICATION.
# ══════════════════════════════════════════════════════════════════════════════════════


def _plan(**kw) -> AutomationPlanResponse:
    base = dict(
        enabled=False, schedule_name=SCHEDULE_NAME,
        schedule_expression="cron(0 6 ? * MON *)", cadence_english="Every Monday at 06:00",
        models_in_scope=3, dataset_records=150, metrics=4,
        estimated_cost_usd_per_firing=1.61, cost_basis="priced",
        refusals=[], refusal_detail=[], ready_to_confirm=True,
        live=True, source="s",
    )
    base.update(kw)
    return AutomationPlanResponse(**base)


def test_a_cost_may_not_be_published_over_a_null_driver():
    """The one combination where a plausible number could stand on a gap."""
    for driver in ("models_in_scope", "dataset_records", "metrics"):
        with pytest.raises(ValidationError):
            _plan(**{driver: None})
    # And a null cost beside a null driver is fine -- that is the honest shape.
    honest = _plan(
        dataset_records=None, estimated_cost_usd_per_firing=None,
        refusals=["cost_unknown_while_enabling"], refusal_detail=["x"],
        ready_to_confirm=False,
    )
    assert honest.estimated_cost_usd_per_firing is None
    assert honest.dataset_records is None


def test_ready_to_confirm_may_not_disagree_with_the_refusal_list():
    with pytest.raises(ValidationError):
        _plan(refusals=["current_state_unknown"], refusal_detail=["x"], ready_to_confirm=True)


def test_a_non_live_plan_may_not_publish_a_measured_state():
    with pytest.raises(ValidationError):
        _plan(live=False, enabled=False)
    # Null under a non-live badge is the correct shape.
    assert _plan(
        live=False, enabled=None, models_in_scope=None, dataset_records=None, metrics=None,
        estimated_cost_usd_per_firing=None, refusals=["current_state_unknown"],
        refusal_detail=["x"], ready_to_confirm=False,
    ).enabled is None


def _apply(**kw) -> AutomationApplyResponse:
    base = dict(
        dry_run=False, enabled_before=False, enabled_after=True, state="written",
        refusals=[], refusal_detail=[], reason=GOOD_REASON, statement="s",
        live=True, source="scheduler:UpdateSchedule",
    )
    base.update(kw)
    return AutomationApplyResponse(**base)


def test_a_dry_run_may_not_report_a_write():
    with pytest.raises(ValidationError):
        _apply(dry_run=True, state="written")


def test_a_written_response_may_not_carry_refusals():
    """A REFUSAL IS TERMINAL. This is the wire-format half of that rule."""
    with pytest.raises(ValidationError):
        _apply(state="written", refusals=["dry_run_not_disabled"], refusal_detail=["x"])


def test_would_write_exists_only_for_a_dry_run():
    with pytest.raises(ValidationError):
        _apply(dry_run=False, state="would_write", enabled_after=None)


@pytest.mark.parametrize("state", ["would_write", "refused", "failed"])
def test_enabled_after_may_only_be_stated_when_something_was_written(state):
    """MUTATION TARGET: `enabled_after` echoed from the request.

    A value here on any non-written path is the requested state masquerading as a
    read-back, which is the same class of defect as a fabricated cost.
    """
    with pytest.raises(ValidationError):
        _apply(dry_run=(state == "would_write"), state=state, enabled_after=True)


def test_an_undocumented_state_cannot_be_serialised():
    with pytest.raises(ValidationError):
        _apply(state="partially_written")


# ══════════════════════════════════════════════════════════════════════════════════════
# 5. THE FORWARDED DEFINITION. Derived from botocore, pinned by cardinality.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_forwarded_field_set_is_derivable_and_is_exactly_these_ten():
    """CARDINALITY PIN over a DERIVED population.

    The set comes from botocore's service model (UpdateSchedule's input members intersected
    with GetSchedule's output members, minus the two this code sets itself), so it cannot
    drift from the API the way a hand-typed list would. It is pinned here as well because a
    SHRINKING derived set is exactly as dangerous as a shrinking typed one and would
    otherwise show up nowhere: every omitted field is reset to its AWS default by the write.
    """
    keys = update_schedule_forward_keys()
    assert keys is not None, "botocore could not model scheduler; the write path would refuse"
    assert keys == frozenset({
        "ActionAfterCompletion", "Description", "EndDate", "FlexibleTimeWindow",
        "GroupName", "KmsKeyArn", "ScheduleExpression", "ScheduleExpressionTimezone",
        "StartDate", "Target",
    })
    assert len(keys) == 10
    # Name and State are set by the code, never forwarded blindly.
    assert "Name" not in keys and "State" not in keys


def test_the_required_field_set_is_derived_and_non_empty():
    required = update_schedule_required_keys()
    assert required == frozenset({"FlexibleTimeWindow", "ScheduleExpression", "Target"})


def test_an_unread_schedule_reports_everything_missing_rather_than_nothing():
    """`[]` for an unread definition would read as COMPLETE, which is the dangerous default."""
    missing = missing_definition_fields(None)
    assert "Target.Arn" in missing and "Target.RoleArn" in missing
    assert "ScheduleExpression" in missing
    assert len(missing) >= 5


def test_the_live_definition_is_complete():
    """The negative control: without this, a mutation making everything "missing" passes."""
    assert missing_definition_fields(_schedule()) == []


@pytest.mark.parametrize(
    "mutation,expected",
    [
        ({"ScheduleExpression": None}, "ScheduleExpression"),
        ({"FlexibleTimeWindow": {}}, "FlexibleTimeWindow"),
        ({"Target": {"Arn": SM_ARN}}, "Target.RoleArn"),
        ({"Target": {"RoleArn": SCHED_ROLE_ARN}}, "Target.Arn"),
        ({"Target": None}, "Target"),
    ],
)
def test_each_missing_definition_field_is_named(mutation, expected):
    assert expected in missing_definition_fields(_schedule(**mutation))


# ══════════════════════════════════════════════════════════════════════════════════════
# 6. THE COST DRIVERS COME OFF THE SCHEDULE'S OWN PAYLOAD.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_drivers_are_read_from_the_target_input_a_firing_really_uses():
    d = cost_drivers_from_target_input(_schedule())
    assert d["models"] == [PRICED_MODEL]
    assert d["metric_names"] == ["Correctness", "Faithfulness"]
    assert d["dataset_s3_uri"] == "s3://b/d.jsonl"
    assert d["judge_model_id"] == JUDGE_MODEL
    assert d["parse_error"] is None


@pytest.mark.parametrize(
    "raw",
    [
        None,
        {},
        {"Target": {}},
        {"Target": {"Input": "not json"}},
        {"Target": {"Input": "[1,2,3]"}},
        {"Target": "a string"},
    ],
)
def test_an_unreadable_payload_yields_nulls_and_a_stated_cause(raw):
    d = cost_drivers_from_target_input(raw)
    assert d["models"] is None and d["metric_names"] is None
    assert d["parse_error"], "a null driver with no stated cause reads as zero"


def test_an_empty_model_list_is_a_measured_zero_and_not_a_null():
    d = cost_drivers_from_target_input(_schedule(target_input=_target_input(models=())))
    assert d["models"] == []
    assert d["parse_error"] is None


# ══════════════════════════════════════════════════════════════════════════════════════
# 7. PLAIN ENGLISH, or NOTHING.
# ══════════════════════════════════════════════════════════════════════════════════════


@pytest.mark.parametrize(
    "expression,expected",
    [
        ("cron(0 6 ? * MON *)", "Every Monday at 06:00 UTC"),
        ("cron(30 23 ? * FRI *)", "Every Friday at 23:30 UTC"),
        ("cron(0 6 * * ? *)", "Every day at 06:00 UTC"),
        ("cron(15 9 1 * ? *)", "Day 1 of every month at 09:15 UTC"),
        ("rate(1 day)", "Every day"),
        ("rate(12 hours)", "Every 12 hours"),
    ],
)
def test_the_forms_this_cadence_uses_read_as_english(expression, expected):
    assert cadence_in_english(expression, "UTC") == expected


@pytest.mark.parametrize(
    "expression",
    [
        None, "", "cron()", "0 6 ? * MON *",          # 5-field Unix layout is NOT accepted
        "cron(0 6 ? * MON-FRI *)",                     # a range
        "cron(0/5 6 ? * MON *)",                       # a step
        "cron(0 6 ? JAN MON *)",                       # a specific month
        "cron(0 6 ? * MON 2027)",                      # a specific year
        "cron(0 6 1 * MON *)",                         # both dom and dow
        "cron(* 6 ? * MON *)",                         # a wildcard minute
        "cron(99 6 ? * MON *)",                        # out of range
        "rate(5 fortnights)",
    ],
)
def test_an_expression_this_parser_cannot_be_sure_of_returns_null(expression):
    """A misread cron is worse than an unparsed one: it is a fabricated statement about
    when real money gets spent."""
    assert cadence_in_english(expression, "UTC") is None


# ══════════════════════════════════════════════════════════════════════════════════════
# 8. THE SERVICE. `update_schedule` is asserted EMPTY on every refusing path.
#    This is the section that matters: the response is computed AFTER the call.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_happy_path_writes_exactly_once_and_reads_the_state_back():
    """The negative control for the whole section. Without a path that DOES write, every
    `update_calls == []` assertion below is satisfied by a service that can never write."""
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert resp.state == "written"
    assert len(fake.update_calls) == 1
    assert resp.enabled_before is False
    assert resp.enabled_after is True
    assert resp.refusals == []
    assert "WRITTEN" in resp.statement


def test_the_write_resends_every_definition_field_and_only_sets_name_and_state():
    """THE FULL-REPLACEMENT GUARD, pinned by exact key set AND by length.

    MUTATION TARGET: forwarding fewer fields. AWS resets every omitted optional field to its
    system default, so a write that sends only `State` drops the target, the cron expression
    and the flexible window -- destroying the cadence while returning success. A `in kwargs`
    assertion per key would be satisfied by any single one surviving, hence the set equality.
    """
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    sent = fake.update_calls[0]
    assert set(sent) == {
        "Name", "State",
        "ActionAfterCompletion", "Description", "FlexibleTimeWindow", "GroupName",
        "ScheduleExpression", "ScheduleExpressionTimezone", "Target",
    }
    assert len(sent) == 9  # 7 of the 10 forwardable keys are present on this schedule
    assert sent["Name"] == SCHEDULE_NAME
    assert sent["State"] == SCHEDULE_ENABLED
    # The two that AWS would silently reset and that would break the cadence outright.
    assert sent["Target"]["Arn"] == SM_ARN
    assert sent["Target"]["RoleArn"] == SCHED_ROLE_ARN
    assert sent["Target"]["Input"]  # the payload that decides what a firing evaluates
    assert sent["ScheduleExpression"] == "cron(0 6 ? * MON *)"
    assert sent["FlexibleTimeWindow"] == {"MaximumWindowInMinutes": 60, "Mode": "FLEXIBLE"}
    # Response-only fields must NOT be forwarded: UpdateSchedule has no parameter for them.
    for never in ("Arn", "CreationDate", "LastModificationDate"):
        assert never not in sent


def test_a_dry_run_writes_nothing():
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=True
    )
    assert fake.update_calls == []
    assert resp.state == "would_write"
    assert resp.dry_run is True
    assert resp.enabled_after is None
    assert resp.refusals == [CadenceApplyRefusal.DRY_RUN_NOT_DISABLED.value]


def test_a_trivial_reason_writes_nothing():
    """MUTATION TARGET: the reason check dropped, at the SERVICE level."""
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason="go", dry_run=False
    )
    assert fake.update_calls == []
    assert resp.state == "refused"
    assert CadenceApplyRefusal.REASON_MISSING_OR_TRIVIAL.value in resp.refusals


def test_a_no_op_writes_nothing():
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_DISABLED, reason=GOOD_REASON, dry_run=False
    )
    assert fake.update_calls == []
    assert resp.state == "refused"
    assert CadenceApplyRefusal.ALREADY_IN_DESIRED_STATE.value in resp.refusals


def test_an_unreadable_current_state_writes_nothing():
    """MUTATION TARGET: `if refusals:` made non-terminal, on the path where the service
    does not even know what it would be changing."""
    fake = FakeScheduler(get_error=_client_error("AccessDeniedException", "GetSchedule"))
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert fake.update_calls == []
    assert resp.state == "refused"
    assert resp.enabled_before is None
    assert resp.live is False
    assert CadenceApplyRefusal.CURRENT_STATE_UNKNOWN.value in resp.refusals


def test_an_absent_schedule_writes_nothing():
    fake = FakeScheduler(get_error=_client_error("ResourceNotFoundException", "GetSchedule"))
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert fake.update_calls == []
    assert resp.state == "refused"
    assert CadenceApplyRefusal.NO_SCHEDULE_TO_UPDATE.value in resp.refusals
    # The read ANSWERED, so this one is live: "no cadence" is a measurement.
    assert resp.live is True


def test_a_partially_read_definition_writes_nothing():
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED, Target={"Arn": SM_ARN}))
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert fake.update_calls == []
    assert CadenceApplyRefusal.SCHEDULE_DEFINITION_INCOMPLETE.value in resp.refusals


def test_enabling_an_unpriced_but_BOUNDED_cadence_is_allowed_and_publishes_the_bound():
    """SUPERSEDES `test_enabling_an_unpriceable_cadence_writes_nothing`, 2026-11-10.

    That test asserted this exact fixture REFUSES, and it was right for as long as an
    unpriced model meant an unknown bill. It does not any more: the service now computes an
    UPPER BOUND by pricing each unpriced model at the dearest rate on file, and the refusal
    exists to stop "a RECURRING bill of unknown size" -- which a bounded bill is not.

    WHY THE PROPERTY WAS CHANGED RATHER THAN THE TEST BENT. Claude Haiku 5.5 has no
    published rate to find: checked four ways on 2026-11-10 (Price List API 13,279 Bedrock
    usage types, only Claude 3 Haiku; model card has no price table; the pricing page's
    backing JSON is rate-code keyed; its name map is empty). It is Marketplace-billed and
    the number is simply not published. So the old property made one stage of the pipeline
    permanently unreachable, and "unpriceable forever" is not a safety property.

    WHAT STILL HOLDS, and is asserted here rather than assumed: the published figure is a
    BOUND and not an estimate. `estimated_cost_usd_per_firing` stays null -- the service
    must not start passing a partial sum off as a total -- and the bound arrives in its own
    field, so no caller can read one as the other.
    """
    fake = FakeScheduler(_schedule(
        SCHEDULE_DISABLED,
        target_input=_target_input(models=(PRICED_MODEL, UNPRICED_MODEL)),
    ))
    svc = _service(fake)
    plan = svc.build_plan()
    # THE ESTIMATE IS STILL NULL. This is the half that must not have changed.
    assert plan.estimated_cost_usd_per_firing is None
    # ...and the bound is real, and is a number rather than merely "not null" — a
    # `not.toBeNull`-shaped assertion would pass on a deleted field.
    assert isinstance(plan.max_cost_usd_per_firing, float)
    assert plan.max_cost_usd_per_firing > 0
    # The bound must EXCEED what the priced models alone come to, or it is not bounding
    # the unpriced one at all.
    assert "BOUNDED: at most $" in plan.cost_basis
    assert CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value not in plan.refusals

    resp = svc.apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert resp.state == "written"
    assert len(fake.update_calls) == 1
    assert fake.update_calls[0]["State"] == SCHEDULE_ENABLED


def test_an_estimate_and_a_bound_are_never_published_together():
    """THE EXCLUSIVITY PROPERTY, which was DOCUMENTED and not tested until mutation.

    `max_cost_usd_per_firing` is a different claim from `estimated_cost_usd_per_firing`,
    and the whole reason a reader can trust either is that only one is ever non-null: an
    estimate exists when every model in scope is priced, a bound only when one is not.

    Mutation M5 returned the ceiling on the fully-priced path too and every test stayed
    green. That matters because a surface showing both would have to choose, and the
    honest-looking choice ("at most $X" beside "$X") would present the same number as two
    different strengths of claim.

    Both directions, over the same service, differing only in whether a model is priced.
    """
    priced = _service(FakeScheduler(_schedule(
        SCHEDULE_DISABLED, target_input=_target_input(models=(PRICED_MODEL,)),
    ))).build_plan()
    # Fully priced: a real estimate, and NO bound beside it.
    assert isinstance(priced.estimated_cost_usd_per_firing, float)
    assert priced.max_cost_usd_per_firing is None

    unpriced = _service(FakeScheduler(_schedule(
        SCHEDULE_DISABLED, target_input=_target_input(models=(PRICED_MODEL, UNPRICED_MODEL)),
    ))).build_plan()
    # One unpriced: a bound, and NO estimate beside it.
    assert unpriced.estimated_cost_usd_per_firing is None
    assert isinstance(unpriced.max_cost_usd_per_firing, float)

    # AND THE BOUND EXCEEDS THE PRICED-ONLY SUM. Without this the bound could be the
    # priced subset's total under a different name, which would understate the bill while
    # claiming to bound it - the one failure mode that is worse than refusing outright.
    assert unpriced.max_cost_usd_per_firing > priced.estimated_cost_usd_per_firing


def test_enabling_refuses_when_not_even_a_BOUND_can_be_computed():
    """THE REMAINING GUARD, and the negative control for the test above.

    Without this, "a bound clears the refusal" is untested in the direction that matters:
    a service that could never refuse an enable would satisfy the test above perfectly.

    The dataset read failing is the real way this happens — no records means no per-model
    multiplier, so neither an estimate nor a bound can be computed, and the refusal is the
    only honest answer.
    """
    fake = FakeScheduler(_schedule(
        SCHEDULE_DISABLED,
        target_input=_target_input(models=(PRICED_MODEL, UNPRICED_MODEL)),
    ))
    # `records=None` is the dataset read failing. `FakeEvals` already models it, so no new
    # stub hook is needed and the REAL estimator still decides what that means.
    svc = _service(fake, FakeEvals(records=None, avg_prompt=None, avg_ref=None))
    plan = svc.build_plan()
    assert plan.estimated_cost_usd_per_firing is None
    assert plan.max_cost_usd_per_firing is None
    assert CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value in plan.refusals

    resp = svc.apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert fake.update_calls == []
    assert resp.state == "refused"
    assert CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value in resp.refusals


def test_disabling_an_unpriceable_cadence_DOES_write():
    """THE ASYMMETRY, at the service level. An operator must always be able to turn a
    running cadence OFF, and most of all when its cost is unknown."""
    fake = FakeScheduler(_schedule(
        SCHEDULE_ENABLED,
        target_input=_target_input(models=(PRICED_MODEL, UNPRICED_MODEL)),
    ))
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_DISABLED, reason=GOOD_REASON, dry_run=False
    )
    assert len(fake.update_calls) == 1
    assert fake.update_calls[0]["State"] == SCHEDULE_DISABLED
    assert resp.state == "written"
    assert resp.enabled_before is True
    assert resp.enabled_after is False


def test_an_unknown_desired_state_never_reaches_aws():
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    resp = _service(fake).apply_cadence(
        desired_state="PAUSED", reason=GOOD_REASON, dry_run=False
    )
    assert fake.update_calls == []
    assert CadenceApplyRefusal.DESIRED_STATE_INVALID.value in resp.refusals


def test_a_failed_write_reports_failed_and_claims_no_post_state():
    fake = FakeScheduler(
        _schedule(SCHEDULE_DISABLED),
        update_error=_client_error("AccessDeniedException", "UpdateSchedule"),
    )
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert fake.update_calls == []  # the stub raises before recording
    assert resp.state == "failed"
    assert resp.enabled_after is None
    assert resp.refusals == []
    assert "FAILED" in resp.statement


def test_a_write_whose_verify_read_fails_publishes_a_null_post_state():
    """MUTATION TARGET: `enabled_after` echoed from the request.

    The write succeeded, so `state` is `written` -- but nothing has SEEN the resulting
    state, so `enabled_after` is null. An echo here would claim a measurement never taken.
    """
    fake = FakeScheduler(
        _schedule(SCHEDULE_DISABLED),
        verify_error=_client_error("AccessDeniedException", "GetSchedule"),
    )
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert len(fake.update_calls) == 1
    assert resp.state == "written"
    assert resp.enabled_after is None
    assert "verify read did NOT answer" in resp.statement


def test_a_write_whose_verify_read_disagrees_publishes_what_was_measured():
    """The sharpest form of the same mutation: the read-back says the OTHER state.

    An echo would publish True here. The measurement is False, and the statement says the
    situation is unresolved rather than reporting a clean success.
    """
    fake = FakeScheduler(
        _schedule(SCHEDULE_DISABLED),
        verify_response=_schedule(SCHEDULE_DISABLED),
    )
    resp = _service(fake).apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=False
    )
    assert len(fake.update_calls) == 1
    assert resp.state == "written"
    assert resp.enabled_after is False
    assert "unresolved" in resp.statement


def test_every_refusing_path_leaves_the_schedule_untouched():
    """THE SUMMARY ASSERTION, run over every refusing shape at once.

    MUTATION TARGET: `if refusals:` -> `if False:`. One combined test rather than trusting
    the per-case tests above, because this is the assertion a reviewer should be able to
    read in one place: nothing writes while anything refuses.
    """
    cases = [
        ("dry run", _schedule(SCHEDULE_DISABLED), SCHEDULE_ENABLED, GOOD_REASON, True),
        ("trivial reason", _schedule(SCHEDULE_DISABLED), SCHEDULE_ENABLED, "no", False),
        ("no-op", _schedule(SCHEDULE_DISABLED), SCHEDULE_DISABLED, GOOD_REASON, False),
        ("bad state", _schedule(SCHEDULE_DISABLED), "PAUSED", GOOD_REASON, False),
        ("unknown state", _schedule(SCHEDULE_DISABLED, State="PAUSED"),
         SCHEDULE_ENABLED, GOOD_REASON, False),
        ("partial definition", _schedule(SCHEDULE_DISABLED, ScheduleExpression=None),
         SCHEDULE_ENABLED, GOOD_REASON, False),
        # WAS "unpriceable enable", with a priced-model-free payload, 2026-11-10. An
        # unpriced model is now BOUNDED rather than unknown, so that case correctly stopped
        # refusing and keeping it here would have pinned the opposite of the current
        # property. What still refuses is an UNBOUNDABLE enable: with no record count there
        # is no per-model multiplier, so neither an estimate nor a bound can be computed.
        ("unboundable enable",
         _schedule(SCHEDULE_DISABLED, target_input=_target_input(models=(UNPRICED_MODEL,))),
         SCHEDULE_ENABLED, GOOD_REASON, False,
         FakeEvals(records=None, avg_prompt=None, avg_ref=None)),
        ("unreadable payload", _schedule(SCHEDULE_DISABLED, target_input="not json"),
         SCHEDULE_ENABLED, GOOD_REASON, False, None),
    ]
    for label, schedule, desired, reason, dry, *rest in cases:
        evals = rest[0] if rest else None
        fake = FakeScheduler(schedule)
        resp = _service(fake, evals).apply_cadence(
            desired_state=desired, reason=reason, dry_run=dry
        )
        assert fake.update_calls == [], f"{label}: a refused act reached scheduler:UpdateSchedule"
        assert resp.state in ("refused", "would_write"), label
        assert resp.refusals, label
        assert resp.enabled_after is None, label


def test_an_unreadable_dataset_blocks_an_enable_but_not_a_disable():
    """Every read degrades independently: the dataset read failing must not suppress the
    whole act, only the priceable half -- and only in the dangerous direction."""
    for state, desired, expect_write in (
        (SCHEDULE_DISABLED, SCHEDULE_ENABLED, False),
        (SCHEDULE_ENABLED, SCHEDULE_DISABLED, True),
    ):
        fake = FakeScheduler(_schedule(state))
        svc = _service(fake, FakeEvals(records=None, version=None, avg_prompt=None,
                                       avg_ref=None))
        resp = svc.apply_cadence(desired_state=desired, reason=GOOD_REASON, dry_run=False)
        assert bool(fake.update_calls) is expect_write, (state, desired)
        if not expect_write:
            assert CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value in resp.refusals


# ══════════════════════════════════════════════════════════════════════════════════════
# 9. THE PLAN. Read-only, and null never means zero.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_plan_measures_the_drivers_and_prices_the_firing():
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    plan = _service(fake).build_plan()
    assert fake.update_calls == [], "a plan must never write"
    assert plan.live is True
    assert plan.enabled is False
    assert plan.schedule_name == SCHEDULE_NAME
    assert plan.cadence_english == "Every Monday at 06:00 UTC"
    assert plan.models_in_scope == 1
    assert plan.dataset_records == 150
    assert plan.metrics == 2
    assert plan.estimated_cost_usd_per_firing is not None
    assert plan.estimated_cost_usd_per_firing > 0
    assert "ESTIMATE" in plan.cost_basis
    assert plan.refusals == []
    assert plan.ready_to_confirm is True


def test_the_plan_never_lists_the_two_refusals_only_a_request_can_clear():
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    plan = _service(fake).build_plan()
    assert set(plan.refusals).isdisjoint(ADVISORY_REFUSALS)


def test_the_plan_refuses_an_implied_enable_it_cannot_BOUND():
    """The implied transition from DISABLED is ENABLE, so an unboundable firing blocks it.

    RENAMED FROM `..._it_cannot_price`, 2026-11-10. The plan no longer refuses an enable it
    cannot PRICE, because it can now BOUND one; it still refuses an enable it cannot bound.
    The title changed with the property so the test cannot be read as evidence for a claim
    it stopped making.
    """
    fake = FakeScheduler(_schedule(
        SCHEDULE_DISABLED, target_input=_target_input(models=(UNPRICED_MODEL,)),
    ))
    plan = _service(
        fake, FakeEvals(records=None, avg_prompt=None, avg_ref=None)
    ).build_plan()
    assert plan.estimated_cost_usd_per_firing is None
    assert plan.max_cost_usd_per_firing is None
    assert plan.refusals == [CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value]
    assert plan.ready_to_confirm is False
    assert "NOT PRICED" in plan.cost_basis


def test_the_plan_does_NOT_refuse_an_implied_enable_it_can_bound():
    """The other side of the boundary above, over the SAME unpriced model.

    The two fixtures differ only in whether the dataset could be read, which is exactly the
    branch the refusal now turns on. Without this pair, "unboundable refuses" would also be
    satisfied by a service that refuses every unpriced enable — the old behaviour.
    """
    fake = FakeScheduler(_schedule(
        SCHEDULE_DISABLED, target_input=_target_input(models=(UNPRICED_MODEL,)),
    ))
    plan = _service(fake).build_plan()
    assert plan.estimated_cost_usd_per_firing is None
    assert isinstance(plan.max_cost_usd_per_firing, float)
    assert plan.refusals == []
    assert plan.ready_to_confirm is True
    # The basis must say BOTH things: that no rate was found, and what the bound rests on.
    assert "No rate for" in plan.cost_basis
    assert "BOUNDED: at most $" in plan.cost_basis


def test_the_plan_does_not_refuse_an_implied_disable_it_cannot_price():
    """From ENABLED the implied transition is DISABLE, which is never cost-refused."""
    fake = FakeScheduler(_schedule(
        SCHEDULE_ENABLED, target_input=_target_input(models=(UNPRICED_MODEL,)),
    ))
    plan = _service(fake).build_plan()
    assert plan.estimated_cost_usd_per_firing is None
    assert plan.refusals == []
    assert plan.ready_to_confirm is True
    assert "the only transition available from here is DISABLED" in plan.note


def test_a_partially_priced_firing_is_null_and_names_the_shortfall():
    """UNKNOWN, never a partial sum. A total standing on two of three models would be read
    as the size of the bill."""
    fake = FakeScheduler(_schedule(
        SCHEDULE_DISABLED,
        target_input=_target_input(models=(PRICED_MODEL, UNPRICED_MODEL)),
    ))
    plan = _service(fake).build_plan()
    assert plan.estimated_cost_usd_per_firing is None
    assert "1 of 2 model(s) have a published rate" in plan.cost_basis
    assert UNPRICED_MODEL in plan.cost_basis
    assert "HIGHER by an unknown amount" in plan.cost_basis


def test_a_failed_schedule_read_yields_nulls_and_not_zeroes():
    fake = FakeScheduler(get_error=_client_error("AccessDeniedException", "GetSchedule"))
    plan = _service(fake).build_plan()
    assert plan.live is False
    assert plan.enabled is None
    assert plan.schedule_name is None
    assert plan.models_in_scope is None
    assert plan.dataset_records is None
    assert plan.metrics is None
    assert plan.estimated_cost_usd_per_firing is None
    assert plan.ready_to_confirm is False
    assert CadenceApplyRefusal.CURRENT_STATE_UNKNOWN.value in plan.refusals


def test_an_unreadable_dataset_leaves_the_record_count_null_and_states_why():
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    svc = _service(fake, FakeEvals(records=None, version=None, avg_prompt=None, avg_ref=None))
    plan = svc.build_plan()
    assert plan.dataset_records is None
    assert plan.estimated_cost_usd_per_firing is None
    # The other two drivers came off the schedule and ARE measured; a failed dataset read
    # must not null them too.
    assert plan.models_in_scope == 1
    assert plan.metrics == 2
    assert "NOT PRICED" in plan.cost_basis
    assert "UNMEASURED, not zero" in plan.cost_basis


def test_the_plan_reads_the_dataset_named_by_the_schedule_and_not_a_setting():
    """The drivers must come off the live payload, not from configuration."""
    fake = FakeScheduler(_schedule(
        SCHEDULE_DISABLED, target_input=_target_input(dataset="s3://other/elsewhere.jsonl"),
    ))
    evals = FakeEvals()
    _service(fake, evals).build_plan()
    assert evals.dataset_calls == ["s3://other/elsewhere.jsonl"]


def test_the_plan_states_the_asymmetry_so_a_reader_cannot_miss_it():
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    plan = _service(fake).build_plan()
    assert "DISABLING IS SAFE and ENABLING IS NOT" in plan.note


def test_no_account_id_or_arn_reaches_either_response():
    """The raw GetSchedule response carries an account id in three ARNs. Neither published
    response may leak one, and the placeholder stands in for a real one here."""
    fake = FakeScheduler(_schedule(SCHEDULE_DISABLED))
    svc = _service(fake)
    plan_json = svc.build_plan().model_dump_json()
    apply_json = svc.apply_cadence(
        desired_state=SCHEDULE_ENABLED, reason=GOOD_REASON, dry_run=True
    ).model_dump_json()
    for payload in (plan_json, apply_json):
        assert FAKE_ACCOUNT not in payload
        assert "arn:aws:" not in payload

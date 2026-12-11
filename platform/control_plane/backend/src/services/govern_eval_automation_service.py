"""Reads the evaluation CADENCE: the EventBridge Scheduler schedule and the loop it fires.

    CADENCE    scheduler:GetSchedule            -> does a cadence exist, and is it ON
    LOOP       states:ListStateMachines
               + states:DescribeStateMachine    -> is there anything behind the cadence
    EVIDENCE   states:ListExecutions (BOUNDED)  -> did the last runs succeed

WHAT THIS IS FOR. `GET /govern/model-drift` answers "has anything drifted"; it cannot
answer "is anything re-measuring". Those are different questions and the second one is
the governance control: a drift surface over an estate nobody re-evaluates reports
`unknown_single_observation` forever and looks like a quiet success. Measured on the
reference account 2026-11-02, 21 of 24 (model, metric-set) series have exactly ONE
observation, so the drift surface is structurally unable to find anything -- and the
reason is upstream, in a cadence that has never fired.

WHY THE CADENCE LIVES IN AWS AND IS NOT RUN BY THIS PROCESS. The durable half is an
EventBridge Scheduler schedule plus a Step Functions state machine
(`infrastructure/environments/dev/model-eval-automation.tf`, provisioned by
`scripts/create-eval-automation.py`). A governance cadence has to be PROVABLE, and a
daemon thread that misses a cycle because the container restarted leaves no trace. So AVA
does not RUN the cadence, and an auditor can be pointed at the same two resources.

CORRECTION, 2026-11-10: this paragraph used to end "So AVA does not own the cadence; it
READS it", and the sentence is quoted here rather than deleted because it was restated in
`infrastructure/iam/ava-govern-role.yaml` as a justification for granting reads only. AVA
can now TOGGLE the cadence -- `build_plan` and `apply_cadence` at the bottom of this file,
behind `GET /govern/evals/automation-plan` and `POST /govern/evals/automation-apply` -- so
the read-only half of the claim is superseded. What has NOT changed: AVA still cannot
create, delete or re-target a schedule, still does not execute the loop, and still cannot
enable anything without a non-trivial reason, an explicit `dry_run=false` and a priceable
per-firing cost.

THE STATE THIS SERVICE MUST NEVER GET WRONG. Four states, not two -- see
`models/govern_eval_automation` for the full argument. Measured live in us-east-1 on
2026-11-02 by the three calls above:

    schedule       EXISTS, state DISABLED, cron(0 6 ? * MON *) UTC, flexible window 60m,
                   target = the state machine
    state machine  ACTIVE, STANDARD, logging ALL
    executions     0 -- the machine has NEVER run

DISABLED is the CORRECT state and this service says so rather than flagging it: every
firing bills Bedrock inference for every dataset record on every model, plus the judge
once per metric, and Bedrock has no dry run. Enabling is a deliberate, auditable act.
`last_execution_at = None` here is therefore neither an error nor a failure, and a stale
drift series is the EXPECTED consequence of the configuration -- published as
`stale_drift_expected` so nobody spends an afternoon chasing a bug that is a decision.

EVERY READ DEGRADES INDEPENDENTLY, and `live` tracks the SCHEDULE read only, because that
is the read the headline question rests on. If the schedule read fails the cadence is
UNKNOWN -- never "no cadence". If the Step Functions reads fail, the cadence verdict still
stands and `state_machine.read_ok` / `executions.read_ok` go false on their own.

NO ARN IS EVER PUBLISHED. The schedule target and the state machine both carry an account
id; only names reach the response (`state_machine_name_from_arn`), and errors go through
`core.security_utils.sanitize_error_message`, which a botocore AccessDenied message needs
because it quotes the calling principal's own assumed-role ARN.

Gated by tests/test_govern_eval_automation.py.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.model_pricing import most_expensive_rate
from core.security_utils import mask_aws_error, mask_log_group, sanitize_error_message
from core.ttl_cache import get_or_load, invalidate_prefix
from models.govern_eval_automation import (
    ADVISORY_REFUSALS,
    CADENCE_DISABLED,
    CADENCE_ENABLED,
    CADENCE_NONE,
    CADENCE_UNKNOWN,
    SCHEDULE_DISABLED,
    SCHEDULE_ENABLED,
    AutomationApplyResponse,
    AutomationPlanResponse,
    EvalAutomationResponse,
    ExecutionHistoryOut,
    ExecutionOut,
    ScheduleOut,
    StateMachineOut,
    cadence_apply_refusals,
    cadence_in_english,
    classify_cadence,
    cost_drivers_from_target_input,
    missing_definition_fields,
    only_dry_run_refuses,
    schedule_enabled_tristate,
    state_machine_name_from_arn,
    update_schedule_forward_keys,
)

logger = logging.getLogger(__name__)

#: Both resources carry this name. They are provisioned as a pair and named identically on
#: purpose -- see scripts/create-eval-automation.py, where SM_NAME == SCHED_NAME.
SCHEDULE_NAME = "ava-govern-model-eval-probe"
STATE_MACHINE_NAME = "ava-govern-model-eval-probe"

#: us-east-1, PINNED. Not a default to be tidied away into a setting: the Bedrock estate
#: and the evaluation dataset bucket are both there, and a Bedrock evaluation job must run
#: in the region holding its dataset, so the automation can only exist in that one region.
#:
#: MEASURED 2026-11-02, and this is why the pin is a correctness property rather than a
#: preference: this host exports `AWS_REGION=us-west-2`, and
#: `GovernEvalAutomationService(region="us-west-2")._fetch()` returns
#: `cadence_status="no_cadence"` with `live=True` -- a self-consistent, measured,
#: completely wrong "this governance control does not exist", published under a Live
#: badge. The honest-degrade path cannot catch it, because nothing failed. Gated by
#: tests/test_govern_eval_automation.py::test_the_region_is_pinned_to_us_east_1_*.
AUTOMATION_REGION = "us-east-1"

#: Most-recent executions examined. A CHOSEN bound, published as `cap` beside `examined`
#: so a count is never mistaken for the machine's lifetime total. 25 covers roughly six
#: months of a weekly cadence, which is more history than any verdict here needs.
EXECUTION_CAP = 25

#: Pages of `list_state_machines` walked when resolving the ARN by name. The account holds
#: 3 state machines and one page (measured 2026-11-02), so this is headroom, not a limit
#: that binds today -- and it is bounded anyway, because an unbounded walk on a read path
#: is how a single request occupies a threadpool token for minutes.
STATE_MACHINE_PAGE_CAP = 10

#: 5 min. This surface reports CONFIGURATION, which moves only when somebody changes it --
#: but enabling the schedule is exactly the act an operator will want to see reflected, so
#: the TTL stays short enough that a re-check after `update-schedule` is not confusing.
#:
#: AND SINCE 2026-11-10 THE TTL IS NOT THE ONLY GUARD: `apply_cadence` calls
#: `invalidate_prefix("eval-automation:")` after a successful write, because an operator
#: who just enabled the cadence being shown DISABLED for five minutes by this cache is not
#: a stale read, it is a surface contradicting an act the same person just took.
_AUTOMATION_TTL = 300

POLICY_PROVENANCE = (
    "POLICY, NOT MEASUREMENT: the weekly interval, the 60-minute flexible window and the "
    f"{EXECUTION_CAP}-execution read cap are choices. Weekly was chosen because the drift "
    "threshold is 0.05 against a ~0.023 detection floor at 150 records, so cycles closer "
    "together than the signal they can resolve only spend money "
    "(infrastructure/environments/dev/model-eval-automation.tf). Nothing in the account "
    "derives any of the three."
)


def _error_text(exc: Exception) -> str:
    """A publishable one-line reason, with identifiers removed.

    `sanitize_error_message` over `mask_aws_error` because an AccessDenied body quotes the
    calling principal's own `assumed-role/<role>/<session>` ARN and the resource ARN; the
    response gets the shorter, path-stripped form and the log line keeps the diagnosable
    one.
    """
    code = ""
    if isinstance(exc, ClientError):
        code = (exc.response.get("Error", {}) or {}).get("Code") or ""
    detail = sanitize_error_message(str(exc)) or ""
    return f"{code}: {detail}" if code else detail or type(exc).__name__


def _is_not_found(exc: Exception) -> bool:
    """True when AWS said the resource is NOT THERE, as distinct from not answering.

    This single predicate is the hinge between `no_cadence` and `unknown`, so it matches
    the error CODE and nothing else. Matching on the message text would make a reworded
    AWS message silently reclassify a permission failure as an absent control.
    """
    if not isinstance(exc, ClientError):
        return False
    return (exc.response.get("Error", {}) or {}).get("Code") == "ResourceNotFoundException"


def _iso(value: Any) -> Optional[str]:
    """ISO8601 for a boto3 datetime, or None. Never a substituted `now`."""
    if value is None:
        return None
    isoformat = getattr(value, "isoformat", None)
    if callable(isoformat):
        return isoformat()
    text = str(value).strip()
    return text or None


class GovernEvalAutomationService:
    def __init__(self, region: str = AUTOMATION_REGION, execution_cap: int = EXECUTION_CAP):
        self.region = region
        self.execution_cap = execution_cap
        self._scheduler = None
        self._sfn = None
        #: Set lazily by `_evals_service`, and injectable by a test so the write path's
        #: gate never reaches S3 or Bedrock pricing by accident.
        self._evals = None

    def _scheduler_client(self):
        if self._scheduler is None:
            self._scheduler = aws_clients.client("scheduler", self.region)
        return self._scheduler

    def _sfn_client(self):
        if self._sfn is None:
            self._sfn = aws_clients.client("stepfunctions", self.region)
        return self._sfn

    # ------------------------------------------------------------------
    # Public, cached
    # ------------------------------------------------------------------

    def get_automation(self) -> EvalAutomationResponse:
        key = f"eval-automation:{self.region}:{SCHEDULE_NAME}:{self.execution_cap}"
        result, cached_at = get_or_load(
            key, _AUTOMATION_TTL, self._fetch, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    # ------------------------------------------------------------------
    # CADENCE
    # ------------------------------------------------------------------

    def _schedule_raw(self) -> Tuple[Optional[Dict[str, Any]], Optional[Exception]]:
        """`(GetSchedule response, None)` or `(None, exception)`. One AWS call.

        SPLIT OUT FROM `_read_schedule` so the WRITE path can see the RAW response.
        `ScheduleOut` deliberately publishes only names and never ARNs, which is right for
        a response -- but `scheduler:UpdateSchedule` is a FULL REPLACEMENT and needs the
        target ARN, the execution-role ARN and every optional field resent verbatim, or
        AWS resets them to its defaults. So the write path reads this, and the response
        path reads `_schedule_out` below. Neither can be derived from the other: one is
        deliberately lossy.
        """
        try:
            return self._scheduler_client().get_schedule(Name=SCHEDULE_NAME), None
        except (ClientError, BotoCoreError) as e:
            return None, e

    def _schedule_out(
        self, resp: Optional[Dict[str, Any]], error: Optional[Exception]
    ) -> ScheduleOut:
        """Three outcomes, kept apart on purpose.

        answered + found      -> exists=True with its state
        answered + NotFound   -> exists=False, read_ok=True. There is NO cadence.
        did not answer        -> read_ok=False. The cadence is UNKNOWN.
        """
        if error is not None:
            if _is_not_found(error):
                return ScheduleOut(name=SCHEDULE_NAME, read_ok=True, exists=False)
            logger.warning(
                "Eval automation: GetSchedule failed in %s: %s",
                self.region, mask_aws_error(str(error)),
            )
            return ScheduleOut(
                name=SCHEDULE_NAME, read_ok=False, exists=False,
                read_error=_error_text(error),
            )
        resp = resp or {}

        target = resp.get("Target") or {}
        target_arn = target.get("Arn")
        sm_name = state_machine_name_from_arn(target_arn)
        window = resp.get("FlexibleTimeWindow") or {}
        # None rather than 0 when the window is OFF: 0 minutes and "no window" are
        # different configurations and 0 would read as a hard deadline.
        flexible = (
            window.get("MaximumWindowInMinutes")
            if str(window.get("Mode") or "").upper() == "FLEXIBLE"
            else None
        )
        return ScheduleOut(
            name=SCHEDULE_NAME,
            read_ok=True,
            exists=True,
            state=resp.get("State"),
            schedule_expression=resp.get("ScheduleExpression"),
            schedule_timezone=resp.get("ScheduleExpressionTimezone"),
            flexible_window_minutes=flexible,
            group_name=resp.get("GroupName"),
            created_at=_iso(resp.get("CreationDate")),
            last_modified_at=_iso(resp.get("LastModificationDate")),
            description=resp.get("Description"),
            target_state_machine_name=sm_name,
            target_is_state_machine=sm_name is not None,
        )

    def _read_schedule(self) -> ScheduleOut:
        """One `scheduler:GetSchedule`, as the response model sees it."""
        return self._schedule_out(*self._schedule_raw())

    # ------------------------------------------------------------------
    # LOOP
    # ------------------------------------------------------------------

    def _resolve_state_machine_arn(self, hint_is_ours: bool) -> Tuple[Optional[str], bool]:
        """(arn, read_ok) for the loop, resolved by NAME through a bounded list walk.

        The schedule's target ARN is deliberately NOT trusted as the resolution source
        even when it points at the right name: the loop has to be findable when the
        schedule read failed or when no schedule exists, which is exactly the case where
        "is the machinery even there" matters most. `hint_is_ours` only shortens the log
        line.
        """
        token: Optional[str] = None
        try:
            for _page in range(STATE_MACHINE_PAGE_CAP):
                kwargs: Dict[str, Any] = {"maxResults": 100}
                if token:
                    kwargs["nextToken"] = token
                resp = self._sfn_client().list_state_machines(**kwargs)
                for m in resp.get("stateMachines", []) or []:
                    if m.get("name") == STATE_MACHINE_NAME:
                        return m.get("stateMachineArn"), True
                token = resp.get("nextToken")
                if not token:
                    break
        except (ClientError, BotoCoreError) as e:
            logger.warning(
                "Eval automation: ListStateMachines failed in %s (schedule target %s): %s",
                self.region, "matched" if hint_is_ours else "absent", mask_aws_error(str(e)),
            )
            return None, False
        # The walk completed and the name is not there. A truncated walk would be a lie
        # here, which is what STATE_MACHINE_PAGE_CAP's headroom is for.
        return None, True

    def _read_state_machine(self, arn: Optional[str], list_ok: bool) -> StateMachineOut:
        if not list_ok:
            return StateMachineOut(
                name=STATE_MACHINE_NAME, read_ok=False, exists=False,
                read_error="ListStateMachines did not answer, so the loop behind the "
                           "cadence is UNKNOWN rather than absent.",
            )
        if arn is None:
            return StateMachineOut(name=STATE_MACHINE_NAME, read_ok=True, exists=False)

        try:
            d = self._sfn_client().describe_state_machine(stateMachineArn=arn)
        except (ClientError, BotoCoreError) as e:
            logger.warning(
                "Eval automation: DescribeStateMachine failed in %s: %s",
                self.region, mask_aws_error(str(e)),
            )
            # The machine IS there -- ListStateMachines returned it. Only its detail is
            # unmeasured, and saying exists=False here would delete a resource that was
            # just observed.
            return StateMachineOut(
                name=STATE_MACHINE_NAME, read_ok=False, exists=True, read_error=_error_text(e),
            )

        logging_cfg = d.get("loggingConfiguration") or {}
        destinations = logging_cfg.get("destinations") or []
        group_arn = None
        if destinations:
            group_arn = (destinations[0].get("cloudWatchLogsLogGroup") or {}).get("logGroupArn")
        return StateMachineOut(
            name=STATE_MACHINE_NAME,
            read_ok=True,
            exists=True,
            status=d.get("status"),
            machine_type=d.get("type"),
            logging_level=logging_cfg.get("level"),
            # A boolean, not the group name: core.security_utils.mask_log_group is the
            # repo's rule for this, and the level is the property that carries the signal.
            logging_configured=mask_log_group(group_arn),
        )

    # ------------------------------------------------------------------
    # EVIDENCE
    # ------------------------------------------------------------------

    def _read_executions(self, arn: Optional[str], machine_known_absent: bool) -> ExecutionHistoryOut:
        """states:ListExecutions, capped at `execution_cap` and disclosing the cap.

        `states:DescribeExecution` and `states:GetExecutionHistory` are deliberately NOT
        called. They would add per-execution detail this surface does not need, and in
        `infrastructure/iam/ava-govern-role.yaml` both live in `AVAGovernWriteActions`,
        which is `Condition: UseWriteActions` with the parameter defaulting to false -- so
        a Govern READ depending on either is a surface that goes dark in every default
        deployment while the IAM gate still reports it granted
        (tests/test_govern_iam_action_inventory.py::test_no_govern_read_depends_on_the_opt_in_write_policy).
        """
        if arn is None:
            if machine_known_absent:
                # The machine does not exist, so it has no executions. That is a MEASURED
                # zero, not an unread one, and `never_run` says it with the right cause.
                return ExecutionHistoryOut(
                    read_ok=True, cap=self.execution_cap, examined=0, truncated=False,
                    succeeded=0, failed=0, running=0, other=0, never_run=True,
                )
            return ExecutionHistoryOut(
                read_ok=False, cap=self.execution_cap,
                read_error="The state machine could not be resolved, so its execution "
                           "history is UNKNOWN rather than empty.",
            )

        try:
            resp = self._sfn_client().list_executions(
                stateMachineArn=arn, maxResults=self.execution_cap
            )
        except (ClientError, BotoCoreError) as e:
            logger.warning(
                "Eval automation: ListExecutions failed in %s: %s",
                self.region, mask_aws_error(str(e)),
            )
            return ExecutionHistoryOut(
                read_ok=False, cap=self.execution_cap, read_error=_error_text(e),
            )

        raw = resp.get("executions", []) or []
        rows: List[ExecutionOut] = []
        succeeded = failed = running = other = 0
        for e in raw:
            status = str(e.get("status") or "").upper()
            if status == "SUCCEEDED":
                succeeded += 1
            elif status == "FAILED":
                failed += 1
            elif status == "RUNNING":
                running += 1
            else:
                # TIMED_OUT, ABORTED, and any status AWS adds later. Counted, never
                # folded into `succeeded`.
                other += 1
            rows.append(ExecutionOut(
                name=str(e.get("name") or ""),
                status=status or "UNKNOWN",
                started_at=_iso(e.get("startDate")),
                stopped_at=_iso(e.get("stopDate")),
            ))

        # ListExecutions returns most-recent first, but that is not asserted: sort on the
        # timestamp AVA actually publishes, so a changed API ordering cannot quietly make
        # `last_execution_at` the oldest run.
        dated = [r for r in rows if r.started_at]
        latest = max(dated, key=lambda r: r.started_at) if dated else None

        truncated = bool(resp.get("nextToken"))
        if truncated and not rows:
            # AWS answered with an EMPTY page while declaring more pages. Neither verdict
            # is observed: "never run" is contradicted by the token, and "has run" is
            # contradicted by having seen nothing. So it is None.
            #
            # Found by mutation, not by inspection: `len(rows) == 0` alone survived every
            # fixture because none of them put zero rows and a nextToken together, and it
            # would have published never_run=True -- the flattering collapse -- for a
            # machine whose history was merely paginated out of reach.
            never_run = None
        else:
            never_run = len(rows) == 0

        return ExecutionHistoryOut(
            read_ok=True,
            cap=self.execution_cap,
            examined=len(rows),
            truncated=truncated,
            succeeded=succeeded,
            failed=failed,
            running=running,
            other=other,
            last_execution_at=latest.started_at if latest else None,
            last_execution_status=latest.status if latest else None,
            never_run=never_run,
            recent=rows,
        )

    # ------------------------------------------------------------------
    # The join
    # ------------------------------------------------------------------

    def _fetch(self) -> EvalAutomationResponse:
        schedule = self._read_schedule()
        target_matches = schedule.target_state_machine_name == STATE_MACHINE_NAME
        arn, list_ok = self._resolve_state_machine_arn(target_matches)
        machine = self._read_state_machine(arn, list_ok)
        executions = self._read_executions(arn, machine_known_absent=list_ok and arn is None)

        status = classify_cadence(
            schedule_read_ok=schedule.read_ok,
            schedule_exists=schedule.exists,
            schedule_state=schedule.state,
        )

        if status == CADENCE_UNKNOWN:
            will_fire = None
            stale_expected = None
        else:
            will_fire = status == CADENCE_ENABLED
            stale_expected = status in (CADENCE_NONE, CADENCE_DISABLED)

        return EvalAutomationResponse(
            cadence_status=status,
            cadence_summary=self._summarise(status, schedule, machine, executions),
            will_fire=will_fire,
            stale_drift_expected=stale_expected,
            stale_drift_reason=self._stale_reason(status, schedule),
            schedule=schedule,
            state_machine=machine,
            executions=executions,
            region=self.region,
            policy_provenance=POLICY_PROVENANCE,
            live=schedule.read_ok,
            source=(
                "scheduler-get-schedule + states-describe-state-machine + states-list-executions"
                if schedule.read_ok else "unavailable-fallback"
            ),
            note=self._note(status, schedule, machine, executions),
        )

    # ------------------------------------------------------------------
    # Prose. Every sentence carries its method or its denominator.
    # ------------------------------------------------------------------

    @staticmethod
    def _summarise(
        status: str,
        schedule: ScheduleOut,
        machine: StateMachineOut,
        executions: ExecutionHistoryOut,
    ) -> str:
        if status == CADENCE_UNKNOWN:
            if schedule.read_ok:
                return (
                    f"A schedule named '{schedule.name}' exists but reports a state this "
                    f"build does not recognise ({schedule.state!r}), so whether it will "
                    "fire is UNKNOWN."
                )
            return (
                f"scheduler:GetSchedule could not read '{schedule.name}', so whether an "
                "evaluation cadence exists is UNKNOWN. This is NOT the same as no cadence."
            )
        if status == CADENCE_NONE:
            built = (
                "the Step Functions loop IS provisioned, so the machinery exists and only "
                "the cadence is missing"
                if machine.exists else
                "no Step Functions loop is provisioned either"
            )
            return (
                f"NO evaluation cadence exists: scheduler:GetSchedule reports no schedule "
                f"named '{schedule.name}'. Nothing will ever re-evaluate a model on its "
                f"own, so this governance control is ABSENT rather than paused ({built})."
            )
        when = " ".join(
            p for p in (schedule.schedule_expression, schedule.schedule_timezone) if p
        ) or "an unreported expression"
        if status == CADENCE_DISABLED:
            ran = (
                "it has never run"
                if executions.never_run else
                f"it last ran {executions.last_execution_at} "
                f"({executions.last_execution_status})"
                if executions.last_execution_at else
                "its run history is unmeasured"
            )
            return (
                f"A cadence IS configured and is deliberately OFF: '{schedule.name}' exists "
                f"with state DISABLED on {when}. Nothing fires until it is enabled, and "
                f"{ran}. DISABLED is the correct default: every firing bills Bedrock "
                "inference per dataset record per model plus the judge once per metric, so "
                "enabling is a deliberate act."
            )
        return (
            f"The cadence is ENABLED: '{schedule.name}' fires {when} into the "
            f"'{machine.name}' loop, and every firing bills Bedrock inference."
        )

    @staticmethod
    def _stale_reason(status: str, schedule: ScheduleOut) -> str:
        if status == CADENCE_UNKNOWN:
            return (
                "The cadence could not be read, so whether a stale drift series is "
                "expected is unknown. Do not assume either way."
            )
        if status == CADENCE_DISABLED:
            return (
                f"The schedule exists and is DISABLED, so NO new evaluation points are "
                f"being added and a stale drift series on /govern/model-drift is the "
                f"EXPECTED consequence of this configuration, not a bug. Enabling "
                f"'{schedule.name}' is what changes it."
            )
        if status == CADENCE_NONE:
            return (
                "No schedule exists, so nothing adds evaluation points and a stale drift "
                "series is expected. Unlike the disabled case there is nothing to enable: "
                "the cadence has to be provisioned first."
            )
        return (
            "The cadence is enabled, so new evaluation points should arrive on its "
            "interval. A series that stays stale anyway is a real finding -- check the "
            "execution counts below before assuming the configuration is at fault."
        )

    def _note(
        self,
        status: str,
        schedule: ScheduleOut,
        machine: StateMachineOut,
        executions: ExecutionHistoryOut,
    ) -> str:
        notes: List[str] = [
            f"method: scheduler:GetSchedule('{schedule.name}'), states:ListStateMachines + "
            f"states:DescribeStateMachine('{machine.name}') and states:ListExecutions, all "
            f"in {self.region}"
        ]
        if not schedule.read_ok:
            notes.append(
                "the schedule read FAILED, so the cadence is UNKNOWN and is deliberately "
                "NOT reported as 'no cadence' -- that would blame the estate for a "
                f"permission or network problem ({schedule.read_error})"
            )
        if not machine.read_ok:
            notes.append(
                "the Step Functions read did not answer, so the loop's status, type and "
                "logging level are UNMEASURED rather than absent"
            )
        elif machine.exists:
            notes.append(
                f"loop: status {machine.status}, type {machine.machine_type}, execution "
                f"logging {machine.logging_level} -- only a STANDARD machine keeps a "
                "durable execution history, which is the evidence that a cadence ran"
            )
        if schedule.exists and schedule.target_is_state_machine is False:
            notes.append(
                "the schedule's target is NOT a state machine, so the cadence fires "
                "something other than the evaluation loop"
            )
        elif schedule.exists and not machine.exists and machine.read_ok:
            notes.append(
                f"the schedule targets '{schedule.target_state_machine_name}' but no state "
                "machine of that name was found, so this cadence would fire into nothing"
            )

        if not executions.read_ok:
            notes.append(
                "the execution history could not be read, so the success and failure "
                "counts are NULL rather than zero -- a 0 in `failed` would be an "
                "all-clear over zero measurements"
            )
        elif executions.never_run:
            # WHY it has never run matters: an absent loop and a never-enabled cadence are
            # different findings, and "the schedule has never been enabled" is simply false
            # when there is no schedule.
            if not machine.exists:
                cause = "no loop is provisioned, so there is nothing that could have run"
            elif status == CADENCE_NONE:
                cause = (
                    "the loop exists but no schedule does, so nothing has ever started it"
                )
            elif status == CADENCE_DISABLED:
                cause = "the schedule exists and has never been enabled"
            elif status == CADENCE_ENABLED:
                cause = "the cadence is enabled but has not yet reached its first firing"
            else:
                cause = (
                    "the schedule could not be read, so WHY it has never run is unknown "
                    "too -- do not read this as 'the cadence is off'"
                )
            notes.append(
                "the loop has NEVER run (0 executions examined), so `last_execution_at` is "
                f"null. That is not an error and not a failure: {cause}"
            )
        else:
            notes.append(
                f"{executions.succeeded} succeeded / {executions.failed} failed / "
                f"{executions.running} running / {executions.other} other, over the "
                f"{executions.examined} most recent execution(s) examined"
                + (
                    f" -- CAPPED at {executions.cap}, so these counts describe the recent "
                    "window and not the machine's whole history"
                    if executions.truncated else
                    f" (cap {executions.cap}, not reached, so this is the whole history)"
                )
            )
        if status != CADENCE_UNKNOWN:
            notes.append(self._stale_reason(status, schedule))
        notes.append(
            "EventBridge Scheduler's GetSchedule carries no next-invocation field, so AVA "
            "publishes the schedule EXPRESSION and does not compute a next fire time"
        )
        notes.append(POLICY_PROVENANCE)
        return "; ".join(n for n in notes if n)

    # ══════════════════════════════════════════════════════════════════════════════════
    # THE WRITE PATH — plan, then confirm. See the banner in models/govern_eval_automation
    # for the design; this half only issues the calls.
    # ══════════════════════════════════════════════════════════════════════════════════

    def _measure_for_write(self) -> "_CadenceMeasurement":
        """Everything the plan and the apply BOTH need, measured once.

        ONE SHARED MEASUREMENT, deliberately, and for the same reason
        `govern_model_enforcement_service.apply` shares one plan with its estimate: if the
        apply re-measured, the thing the caller was shown and the thing written would come
        from two different reads of a moving estate.

        EVERY READ DEGRADES INDEPENDENTLY. The schedule read decides `live`; the dataset
        read only decides whether a cost can be stated, and its failure is reported in
        `cost_basis` rather than suppressing the whole plan.
        """
        raw, error = self._schedule_raw()
        schedule = self._schedule_out(raw, error)
        enabled = schedule_enabled_tristate(
            read_ok=schedule.read_ok, exists=schedule.exists, state=schedule.state,
        )

        missing = missing_definition_fields(raw if schedule.exists else None)
        forward_keys = update_schedule_forward_keys()
        if forward_keys is None:
            # Not knowing WHICH fields have to be resent is not a licence to resend fewer.
            missing = list(missing) + ["<botocore could not model scheduler:UpdateSchedule>"]

        drivers = cost_drivers_from_target_input(raw)
        cost, basis, records, ceiling = self._estimate_firing_cost(drivers)

        models = drivers.get("models")
        metric_names = drivers.get("metric_names")
        return _CadenceMeasurement(
            raw=raw,
            schedule=schedule,
            enabled=enabled,
            missing_definition=list(missing),
            forward_keys=forward_keys,
            models_in_scope=len(models) if isinstance(models, list) else None,
            dataset_records=records,
            metrics=len(metric_names) if isinstance(metric_names, list) else None,
            cost_usd=cost,
            cost_basis=basis,
            cost_ceiling_usd=ceiling,
        )

    def _evals_service(self):
        """The evaluation service, for its dataset read and its cost estimator.

        REUSED RATHER THAN REIMPLEMENTED. `GovernEvalsService._estimate_cost` is the
        repo's one definition of what an evaluation job costs, and it already carries the
        honest weak point in its own prose: the output length is unknowable before the run,
        so the dataset's reference-response length is a stated PROXY. A second estimator
        here would be a second set of assumptions, and the looser one would end up on a
        surface. Lazy so the read path's import graph is unchanged and so a test can inject.
        """
        if self._evals is None:
            from services.govern_evals_service import GovernEvalsService

            self._evals = GovernEvalsService(region=self.region)
        return self._evals

    @staticmethod
    def _ceiling_label() -> str:
        """The bound's basis, in the form a reader can check: which model, at what rate.

        NAMED, never "the maximum". A bound whose basis is not published cannot be
        challenged, and this one rests on an assumption (that nothing in scope is dearer)
        that a reader is entitled to reject.
        """
        key, rate = most_expensive_rate()
        return (
            f"{key} at ${rate.input * 1000:.0f}/${(rate.output or 0) * 1000:.0f} per 1M "
            f"tokens, {rate.provenance.value}"
        )

    def _ceiling_cost(
        self, *, unpriced: List[str], priced_total: float,
        records: Optional[int], metrics: int, judge: Optional[str],
        avg_prompt: Optional[float], avg_ref: Optional[float],
    ) -> Optional[float]:
        """Upper bound on a firing: the priced models plus each unpriced one at the
        dearest rate on file.

        IMPLEMENTED BY SUBSTITUTING THE MODEL ID, not by injecting a rate, so the bound
        runs through `GovernEvalsService._estimate_cost` — the repo's one definition of
        what an evaluation job costs, with the same token assumptions and the same
        per-metric judge fan-out. A second cost path here would be a second set of
        assumptions, and the looser one would end up on a surface.

        Returns None if the bound itself cannot be computed, which keeps this the same
        shape as everything else in this service: an unobtainable number is null, never a
        zero that reads as "free".
        """
        ceiling_key, _rate = most_expensive_rate()
        svc = self._evals_service()
        total = priced_total
        for _model_id in unpriced:
            est = svc._estimate_cost(
                # THE SUBSTITUTION. The unpriced id is replaced by the dearest priced one,
                # so what is bounded is this model's SHARE of the firing at that rate.
                model_id=ceiling_key,
                judge_model_id=judge,
                records=records,
                metrics=metrics,
                avg_prompt_chars=avg_prompt,
                avg_ref_chars=avg_ref,
            )
            if est.usd is None:
                return None
            total += est.usd
        return round(total, 4)

    @staticmethod
    def _unpriced_clause(unpriced: List[str]) -> str:
        """Why each unpriced model has no rate - A MEASURED ABSENCE OR AN UNFILLED GAP.

        THE OLD SENTENCE WAS A FALSE INSTRUCTION, AND IT WAS ON A COST SURFACE.
        ----------------------------------------------------------------------
        This read, for every unpriced id without distinction:

            "No rate for {ids} in core/model_pricing.py -- add one with its provenance; do
             not infer a price from a sibling model."

        The second clause is a good rule and it stays. The first clause told an operator
        looking at a live, billing weekly schedule that the missing number was one commit
        away. For `us.anthropic.claude-haiku-5-5` that is not true and has been known not
        to be true since 2026-11-10: AWS publishes no rate for it, and the AWS model card
        says it is billed on TIERED long-context pricing, which `ModelRate` has no shape
        for. The instruction therefore pointed at an action that cannot be taken, and
        reading it as a to-do is how a fabricated rate gets added by someone trying to be
        helpful - the exact outcome the rule in its own second clause forbids.

        So the two cases are now separated, and the separation is DERIVED rather than
        hand-listed: `core/model_pricing.NO_PUBLISHED_RATE` is the one record of a measured
        absence, with its search and its date, and an id that is not in it keeps the
        original instruction - because for that id the instruction is correct.

        THE ID GOES IN BOTH ARMS. A reader must be able to tell WHICH model the sentence is
        about without counting, and the two arms can both be non-empty in one firing.

        NO FORWARD REFERENCE TO THE BOUND. An earlier draft of this ended "the bound below
        is the honest treatment, not a rate" - and the bound is appended by the caller only
        when it can be COMPUTED, so that sentence would have pointed at nothing whenever
        `_ceiling_cost` returned None. This repo has had two cross-references rot for
        exactly that reason, so this clause says only what it can see from here.
        """
        from core.model_pricing import UnpublishedRate, unpublished_rate

        measured: List[Tuple[str, UnpublishedRate]] = []
        unexplained: List[str] = []
        for mid in sorted(set(unpriced)):
            # Looked up ONCE and carried, rather than re-queried inside the second loop: a
            # second call is a second chance for the two to disagree about the same id.
            entry = unpublished_rate(mid)
            if entry is None:
                unexplained.append(mid)
            else:
                measured.append((mid, entry))

        parts: List[str] = []
        if unexplained:
            parts.append(
                f"No rate for {', '.join(unexplained)} in core/model_pricing.py -- add one "
                "with its provenance; do not infer a price from a sibling model."
            )
        for mid, entry in measured:
            parts.append(
                f"There is NO PUBLISHED RATE to add for {mid}: {entry.summary} "
                f"(searched {entry.measured_on}; the search and its method are recorded in "
                "core/model_pricing.NO_PUBLISHED_RATE)."
            )
        return " ".join(parts)

    def _estimate_firing_cost(
        self, drivers: Dict[str, Any]
    ) -> Tuple[Optional[float], str, Optional[int], Optional[float]]:
        """`(usd_per_firing, cost_basis, dataset_records, max_usd_per_firing)`.

        Null cost is never a 0, and the FOURTH value is a different claim from the
        first: `usd_per_firing` is an estimate and is None whenever any model in scope
        lacks a published rate, while `max_usd_per_firing` is an upper BOUND that can
        be stated in exactly that case. Only one of the two is ever non-null on the
        unpriced path, so no caller can mistake a bound for an estimate by reading the
        wrong field.

        A TOTAL OR NOTHING. If ANY model in scope has no published rate the total is None
        and `cost_basis` says how far short the priced subset falls -- a partial sum wearing
        the name of a total is the defect `core/model_pricing.py` was rewritten to prevent,
        and this is the field an operator reads as the size of the bill they are starting.
        """
        if drivers.get("parse_error"):
            return None, (
                f"NOT PRICED: {drivers['parse_error']}. The cost drivers are read from the "
                "schedule's own Target.Input, which is the payload a firing really runs, so "
                "an unreadable payload means the cost is UNKNOWN rather than zero."
            ), None, None

        dataset = drivers.get("dataset_s3_uri")
        models = drivers.get("models")
        metric_names = drivers.get("metric_names")
        judge = drivers.get("judge_model_id")

        if not dataset:
            return None, (
                "NOT PRICED: the schedule's payload names no dataset, so the number of "
                "records a firing would infer on is UNKNOWN."
            ), None, None
        if models is None or metric_names is None:
            return None, (
                "NOT PRICED: the schedule's payload does not declare both a model list and "
                "a metric list, so the two multipliers that decide the bill are UNKNOWN."
            ), None, None

        svc = self._evals_service()
        records, _version, avg_prompt, avg_ref = svc._read_dataset(dataset)
        if records is None:
            return None, (
                "NOT PRICED: the evaluation dataset could not be read (s3:GetObject), so "
                "the record count -- the per-model multiplier -- is UNKNOWN. This is "
                "UNMEASURED, not zero."
            ), None, None
        if avg_prompt is None:
            return None, (
                f"NOT PRICED: the dataset object was readable but carried {records} "
                "parseable record(s) with no prompt text, so there is nothing to size an "
                "inference against."
            ), records, None

        if not models:
            return 0.0, (
                f"$0.00: the schedule's payload declares NO models, so a firing starts the "
                f"state machine and bills no Bedrock inference at all. {records} dataset "
                "record(s) and "
                f"{len(metric_names)} metric(s) are configured but nothing would consume "
                "them."
            ), records, None

        total = 0.0
        priced = 0
        unpriced: List[str] = []
        assumptions: List[str] = []
        for model_id in models:
            est = svc._estimate_cost(
                model_id=model_id,
                judge_model_id=judge,
                records=records,
                metrics=len(metric_names),
                avg_prompt_chars=avg_prompt,
                avg_ref_chars=avg_ref,
            )
            if est.usd is None:
                unpriced.extend(est.unpriced_models or [model_id])
                continue
            total += est.usd
            priced += 1
            # ── EVERY PRICED MODEL'S ASSUMPTIONS, NOT JUST THE FIRST ────────────────────
            #
            # This was `if not assumptions: assumptions = list(est.assumptions)`, which kept
            # the FIRST priced model's list and discarded the rest. That is not a cosmetic
            # loss, because the per-model lists are not interchangeable: four entries are
            # generic and identical across models (chars-per-token, the prompt/output proxy,
            # the judge's read pattern, the metric multiplier), but `_estimate_cost` appends
            # a MODEL-SPECIFIC one only when that model's rate is itself an estimate --
            # "the rate for {mid} is itself an estimate (provenance: ...), so this figure
            # inherits that".
            #
            # So on the live six-model schedule, where 2 of 5 priced rates are BEST_KNOWN,
            # exactly one of the two was disclosed and the other vanished. The rendered
            # basis then reads "All N model(s) priced. Assumptions: ..." -- a sentence that
            # sounds complete while under-reporting how many of its own inputs are guesses.
            # A cost surface that hides the provenance of its inputs is the same defect
            # class as a number under a Live badge that nothing measured.
            #
            # Deduplicated and ORDER-PRESERVING: the four generic entries are byte-identical
            # per model, so dedup collapses them to one copy each while every distinct
            # rate-provenance note survives. `dict.fromkeys` is not used because the
            # readability of the explicit loop matters more here than the line count.
            for assumption in est.assumptions:
                if assumption not in assumptions:
                    assumptions.append(assumption)

        shape = (
            f"{len(models)} model(s) x {records} dataset record(s) = "
            f"{len(models) * records} model inference(s), plus the judge once per record "
            f"PER METRIC ({len(metric_names)} metric(s)) = "
            f"{len(models) * records * len(metric_names)} judge inference(s)"
        )
        if unpriced:
            # ── A CEILING WHERE A RATE CANNOT BE HAD, 2026-11-10 ────────────────────────
            # `cost_usd` STAYS None: there is still no estimate, and this branch must not
            # start publishing a partial sum as a total. What is added is a separate,
            # differently-named claim -- an upper BOUND, computed by pricing each unpriced
            # model at the dearest rate in the table.
            #
            # WHY THIS IS NOT THE SHORTCUT THE SENTENCE BELOW FORBIDS. "Do not infer a
            # price from a sibling" stands, and the bound does not: giving Haiku 5.5 the
            # Haiku 4.5 rate asserts a number as likely low as high and calls it the price.
            # Pricing it at the table maximum asserts only that it is no dearer than the
            # dearest model on file, so the figure OVERSTATES the bill -- the safe
            # direction for a spend decision, and the error has a known sign.
            #
            # Measured 2026-11-10 and RE-MEASURED INDEPENDENTLY 2026-11-12: no published
            # rate for Claude Haiku 5.5 exists to find. Both searches reached the same
            # 13,279 Bedrock usage types with only Claude 3 Haiku rows. So the choice is a
            # bound or a permanent block, not a bound or a rate.
            #
            # THE SEARCH AND ITS METHOD NOW LIVE IN `core/model_pricing.NO_PUBLISHED_RATE`,
            # NOT IN THIS COMMENT, and moving them is the point rather than tidying: the
            # finding belongs beside the table it is about, where the next person to ask
            # "why is there no rate for this?" is already looking. The 2026-11-12 pass also
            # established the fact that settles it - the model card says Haiku 5.5 is
            # TIERED (<=100K-token prompts at one rate, above that at another, cache legs
            # included), and `ModelRate` has one input/output pair and no tier concept, so
            # this table could not hold a correct entry even with the numbers in hand.
            ceiling = self._ceiling_cost(
                unpriced=unpriced, priced_total=total, records=records,
                metrics=len(metric_names), judge=judge,
                avg_prompt=avg_prompt, avg_ref=avg_ref,
            )
            ceiling_note = (
                f" BOUNDED: at most ${ceiling:.2f} per firing, pricing "
                f"{'it' if len(set(unpriced)) == 1 else 'each'} at the dearest rate in "
                f"core/model_pricing.py ({self._ceiling_label()}). The real cost is LOWER; this "
                "assumes no model in scope is dearer than that, which is published here so "
                "it can be rejected."
            ) if ceiling is not None else ""
            # ── THE PRICED SUBSET'S OWN PROVENANCE BELONGS HERE TOO, 2026-11-13 ──────────
            #
            # This branch published NO assumptions at all, and it is THE BRANCH THE LIVE
            # SYSTEM TAKES: measured by driving `GET /govern/evals/automation-plan` against
            # the running stack, the weekly schedule names six models, one of which
            # (`claude-haiku-5-5`) has no published rate, so every real request lands here
            # and `cost_usd` is None with a $8.0516 ceiling beside it.
            #
            # The sentence it produces is "N of M model(s) have a published rate and those
            # alone estimate $X per firing". That $X is itself built on estimated rates --
            # measured 2026-11-12 with `rate_for_model`, 2 of the 5 priced models carry
            # `estimated=True / BEST_KNOWN` -- and the reader was told none of it. So the
            # figure most likely to be quoted as "the floor" was the one with its provenance
            # stripped, while the fully-priced branch (which nothing currently reaches)
            # disclosed its assumptions in full. The honesty was on the dead path.
            #
            # Found by driving the live endpoint after fixing the accumulation above and
            # discovering the fix changed nothing on the wire. A unit test on the priced
            # branch could not have surfaced this: the branch was correct and unreachable.
            subset_note = (
                " The priced subset's own assumptions: " + "; ".join(assumptions) + "."
            ) if assumptions else ""
            return None, (
                f"UNKNOWN, not partial: {priced} of {len(models)} model(s) have a published "
                f"rate and those alone estimate ${total:.2f} per firing, so the real "
                f"per-firing cost is HIGHER by an unknown amount. "
                f"{self._unpriced_clause(unpriced)} Shape: "
                f"{shape}.{ceiling_note}{subset_note}"
            ), records, ceiling

        return round(total, 4), (
            f"ESTIMATE, from core/model_pricing.py over measured drivers: {shape}. "
            f"All {len(models)} model(s) priced. Assumptions: "
            + "; ".join(assumptions)
            + ". This is an estimate and not a measurement -- the output length is "
            "unknowable before the run."
        ), records, None
        # The ceiling is None on THIS path on purpose: every model is priced, so there is a
        # real estimate and a bound beside it would be a second number for one question.

    def build_plan(self) -> AutomationPlanResponse:
        """READ-ONLY. What the cadence is, what a firing costs, and what already refuses.

        One `scheduler:GetSchedule` and one `s3:GetObject`. It writes nothing and bills
        nothing, which is why it is a GET and VIEWER-gated: this is the artifact a reviewer
        must be able to open freely BEFORE deciding whether the act should happen.

        THE REFUSALS ARE COMPUTED FOR THE IMPLIED TRANSITION -- the flip of the measured
        state, because that is the only transition `already_in_desired_state` leaves
        available. When the state is UNKNOWN no transition is implied, so the two refusals
        that need one cannot fire and `current_state_unknown` blocks the act on its own.

        The two refusals only a confirm can clear (a reason, and `dry_run`) are filtered
        out, exactly as `govern_model_enforcement_service._estimate_from_plan` does: listing
        them here would tell a reviewer the act is blocked by things nobody has asked them
        for yet.
        """
        m = self._measure_for_write()

        implied: Optional[str] = None
        if m.enabled is True:
            implied = SCHEDULE_DISABLED
        elif m.enabled is False:
            implied = SCHEDULE_ENABLED

        refusals = cadence_apply_refusals(
            desired_state=implied,
            enabled=m.enabled,
            schedule_exists=m.schedule.exists if m.schedule.read_ok else None,
            missing_definition=m.missing_definition,
            estimated_cost_usd_per_firing=m.cost_usd,
            max_cost_usd_per_firing=m.cost_ceiling_usd,
            cost_basis=m.cost_basis,
            reason=None,
            dry_run=True,
        )
        blocking = [(c, d) for c, d in refusals if c not in ADVISORY_REFUSALS]

        notes: List[str] = [
            f"method: scheduler:GetSchedule('{SCHEDULE_NAME}') in {self.region} for the "
            "state and the full definition, plus one s3:GetObject of the dataset named in "
            "the schedule's own Target.Input for the record count"
        ]
        if implied is None:
            notes.append(
                "no transition is implied because the current state is UNKNOWN; this plan "
                "cannot say what enabling would cost in that case either"
            )
        else:
            notes.append(
                f"the only transition available from here is {implied}, and these refusals "
                "are computed for it"
            )
        notes.append(
            "DISABLING IS SAFE and ENABLING IS NOT: a firing bills Bedrock inference per "
            "dataset record per model plus the judge once per metric, and Bedrock has no "
            "dry run, so enabling starts a recurring charge that needs no further action "
            "to keep billing"
        )
        if not m.schedule.read_ok:
            notes.append(
                "the schedule read FAILED, so `enabled` is NULL rather than false -- "
                f"unknown is not off ({m.schedule.read_error})"
            )
        notes.append(POLICY_PROVENANCE)

        return AutomationPlanResponse(
            enabled=m.enabled,
            schedule_name=SCHEDULE_NAME if m.schedule.read_ok else None,
            schedule_expression=m.schedule.schedule_expression,
            cadence_english=cadence_in_english(
                m.schedule.schedule_expression, m.schedule.schedule_timezone
            ),
            models_in_scope=m.models_in_scope,
            dataset_records=m.dataset_records,
            metrics=m.metrics,
            estimated_cost_usd_per_firing=m.cost_usd,
            max_cost_usd_per_firing=m.cost_ceiling_usd,
            cost_basis=m.cost_basis,
            refusals=[c for c, _ in blocking],
            refusal_detail=[d for _, d in blocking],
            ready_to_confirm=not blocking,
            live=m.schedule.read_ok,
            source=(
                "scheduler-get-schedule + s3-get-object(dataset) + core/model_pricing"
                if m.schedule.read_ok else "unavailable-fallback"
            ),
            note="; ".join(notes),
        )

    def apply_cadence(
        self, *, desired_state: str, reason: Optional[str], dry_run: bool = True,
    ) -> AutomationApplyResponse:
        """Move the cadence to `desired_state`, or REFUSE. `dry_run=True` writes NOTHING.

        A REFUSAL IS TERMINAL. Nothing below the refusal check runs if anything refused,
        and `dry_run` is itself one of the refusals -- so a dry run reports every OTHER
        condition it would also have hit rather than a clean `would_write` that hides them.

        THE WRITE RESENDS THE WHOLE DEFINITION. `scheduler:UpdateSchedule` overrides the
        existing schedule with exactly what the request carries and resets every omitted
        optional field to its AWS default, so the forwarded field set is derived from
        botocore and a definition that could not be read in full is refused rather than
        partially rewritten.

        AFTER A SUCCESSFUL WRITE THE STATE IS READ BACK, uncached, and the cached read
        surface is invalidated. `enabled_after` is that measurement or null -- never the
        requested state echoed, which would be a claim about an AWS call nobody made.
        """
        m = self._measure_for_write()
        refusals = cadence_apply_refusals(
            desired_state=desired_state,
            enabled=m.enabled,
            schedule_exists=m.schedule.exists if m.schedule.read_ok else None,
            missing_definition=m.missing_definition,
            estimated_cost_usd_per_firing=m.cost_usd,
            max_cost_usd_per_firing=m.cost_ceiling_usd,
            cost_basis=m.cost_basis,
            reason=reason,
            dry_run=dry_run,
        )

        if refusals:
            would = only_dry_run_refuses(refusals)
            return AutomationApplyResponse(
                dry_run=dry_run,
                enabled_before=m.enabled,
                enabled_after=None,
                state="would_write" if would else "refused",
                refusals=[c for c, _ in refusals],
                refusal_detail=[d for _, d in refusals],
                reason=reason,
                statement=(
                    f"NOTHING WAS WRITTEN. Every condition is clear and the schedule WOULD "
                    f"move to {desired_state}"
                    + (
                        f", at an estimated ${m.cost_usd:.2f} per firing"
                        if m.cost_usd is not None else ""
                    )
                    + ". Pass dry_run=false to write."
                    if would else
                    "NOTHING WAS WRITTEN: the act was refused. See `refusals`."
                ),
                live=m.schedule.read_ok,
                source="plan-only (no AWS write attempted)",
                note=self._write_note(m, desired_state),
            )

        kwargs: Dict[str, Any] = {
            k: m.raw[k] for k in sorted(m.forward_keys or ()) if k in (m.raw or {})
        }
        kwargs["Name"] = SCHEDULE_NAME
        kwargs["State"] = desired_state
        try:
            self._scheduler_client().update_schedule(**kwargs)
        except (ClientError, BotoCoreError) as e:
            logger.warning(
                "Eval cadence: UpdateSchedule to %s failed in %s: %s",
                desired_state, self.region, mask_aws_error(str(e)),
            )
            return AutomationApplyResponse(
                dry_run=False,
                enabled_before=m.enabled,
                enabled_after=None,
                state="failed",
                refusals=[],
                refusal_detail=[],
                reason=reason,
                statement=(
                    f"scheduler:UpdateSchedule FAILED, so the cadence is still "
                    f"{'ENABLED' if m.enabled else 'DISABLED'} and nothing changed. "
                    f"{_error_text(e)}"
                ),
                live=m.schedule.read_ok,
                source="scheduler:UpdateSchedule",
                note=self._write_note(m, desired_state),
            )

        # The read surface caches for 5 minutes on `live`. An operator who just enabled the
        # cadence must not be shown DISABLED by a cache, so the whole prefix goes.
        invalidate_prefix("eval-automation:")

        after_raw, after_err = self._schedule_raw()
        after = self._schedule_out(after_raw, after_err)
        enabled_after = schedule_enabled_tristate(
            read_ok=after.read_ok, exists=after.exists, state=after.state,
        )
        verified = enabled_after is not None and (
            enabled_after == (desired_state == SCHEDULE_ENABLED)
        )

        if enabled_after is None:
            tail = (
                "The verify read did NOT answer, so `enabled_after` is null: the write "
                "returned success but AVA has not seen the resulting state."
            )
        elif verified:
            tail = f"Verified by a fresh scheduler:GetSchedule: the schedule is {desired_state}."
        else:
            tail = (
                "The verify read answered with the OTHER state, which means something "
                "changed it back or the write did not take effect. Treat this as unresolved."
            )
        spend = (
            f" Every firing now bills an estimated ${m.cost_usd:.2f}."
            if desired_state == SCHEDULE_ENABLED and m.cost_usd is not None else ""
        )

        return AutomationApplyResponse(
            dry_run=False,
            enabled_before=m.enabled,
            enabled_after=enabled_after,
            state="written",
            refusals=[],
            refusal_detail=[],
            reason=reason,
            statement=(
                f"WRITTEN: scheduler:UpdateSchedule moved '{SCHEDULE_NAME}' to "
                f"{desired_state}.{spend} {tail}"
            ),
            live=m.schedule.read_ok,
            source="scheduler:UpdateSchedule",
            note=self._write_note(m, desired_state),
        )

    def _write_note(self, m: "_CadenceMeasurement", desired_state: str) -> str:
        bits = [
            f"method: one scheduler:UpdateSchedule on '{SCHEDULE_NAME}' in {self.region}, "
            f"resending {len(m.forward_keys or ())} definition field(s) read back from "
            "GetSchedule because UpdateSchedule is a FULL REPLACEMENT and resets every "
            "omitted field to its AWS default",
            f"cost basis: {m.cost_basis}",
        ]
        if desired_state == SCHEDULE_ENABLED:
            bits.append(
                "ENABLING is the dangerous direction: it starts a recurring Bedrock bill "
                "that needs no further action to keep charging. Disabling is safe and "
                "instantly reversible, and is the state this cadence ships in"
            )
        else:
            bits.append(
                "DISABLING stops recurring spend and is instantly reversible. A stale "
                "drift series becomes the EXPECTED consequence of this configuration "
                "again, not a bug to chase"
            )
        bits.append(POLICY_PROVENANCE)
        return "; ".join(bits)


@dataclass
class _CadenceMeasurement:
    """One shared read of everything the plan and the apply both branch on.

    A dataclass rather than a response model: nothing here is published as-is (`raw`
    carries ARNs and an account id), and the two public responses select from it.
    """

    raw: Optional[Dict[str, Any]]
    schedule: ScheduleOut
    enabled: Optional[bool]
    missing_definition: List[str] = field(default_factory=list)
    forward_keys: Optional[frozenset] = None
    models_in_scope: Optional[int] = None
    dataset_records: Optional[int] = None
    metrics: Optional[int] = None
    cost_usd: Optional[float] = None
    cost_basis: str = ""
    # An UPPER BOUND, and never non-null at the same time as `cost_usd`. See
    # `_estimate_firing_cost`: an estimate exists only when every model is priced, a bound
    # only when one is not, so a caller reading either field cannot get the other's claim.
    cost_ceiling_usd: Optional[float] = None

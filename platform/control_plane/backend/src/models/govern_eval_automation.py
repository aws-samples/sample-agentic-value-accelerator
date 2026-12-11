"""The evaluation CADENCE on the wire: does a recurring probe exist, and will it fire.

THE DISTINCTION THIS WHOLE MODULE EXISTS TO PROTECT, AND IT IS FOUR STATES, NOT TWO.

    no_cadence           The schedule does NOT exist. Nothing will ever run. The
                         governance control is absent, not paused.
    configured_disabled  The schedule EXISTS and is deliberately OFF. This is the
                         current, CORRECT state on the reference account: every firing
                         bills Bedrock inference for every dataset record on every model
                         plus the judge once per metric, and Bedrock has no dry run, so
                         enabling is a deliberate act.
    enabled              The schedule exists and will fire.
    unknown              The schedule READ did not answer. This is NOT "no schedule".

Collapsing `no_cadence` into `configured_disabled` would let a surface report a
governance control that DOES NOT EXIST as merely paused -- the single most flattering lie
available here, because "configured and deliberately off" is a defensible posture while
"never built" is a finding. Collapsing a failed READ into `no_cadence` is the same error
one layer down: it blames the estate for a permission or a network problem and turns an
unmeasured control into a measured absence.

THE WIRE FORMAT REFUSES TO CARRY EITHER COLLAPSE. `EvalAutomationResponse` validates
`cadence_status` against the evidence fields beside it, so

    cadence_status="configured_disabled" with schedule.exists=False      -> ValidationError
    cadence_status="no_cadence"          with schedule.read_ok=False     -> ValidationError
    cadence_status="enabled"             with schedule.state="DISABLED"  -> ValidationError
    cadence_status="unknown"             with a positively measured state -> ValidationError

cannot be serialised at all. That is deliberate duplication: `classify_cadence` below
already computes the right answer from the same three inputs, and the validator is a
SECOND guard that fails DIFFERENTLY (it raises where the classifier returns a value). A
second guard that merely returned the same value would absorb a mutation of the first and
make its regression test unfailable -- the same two-layer arrangement, and the same
reasoning, as `models/govern_model_drift.py`.

NULL IS NOT ZERO HERE EITHER. `executions.succeeded/failed/running` are Optional and are
None when the execution read did not answer. A 0 there would publish "no failed runs"
precisely when AVA had lost the ability to see any -- and failure count is an INVERTED
metric, so a fabricated 0 is the best possible value.

`last_execution_at is None` has TWO causes that must stay distinguishable, which is why
`never_run` is a separate tri-state field:

    read_ok=True,  examined=0  -> never_run=True   The machine has never run. On the
                                                   reference account this is the real
                                                   state (0 executions, measured
                                                   2026-11-02) and it is not an error
                                                   and not a failure: the schedule has
                                                   never been enabled.
    read_ok=False              -> never_run=None   UNKNOWN. Not "never".

THE WRITE PATH lives at the bottom of this file, under its own banner. It is a BILLABLE
act and follows the repo's established plan -> estimate -> confirm -> apply shape with
`dry_run` defaulting TRUE; read that section's header before changing anything in it.

Gated by tests/test_govern_eval_automation.py and
tests/test_govern_eval_cadence_write.py.
"""

from __future__ import annotations

import json
import re
from enum import Enum
from functools import lru_cache
from typing import Any, Dict, List, Optional, Sequence, Tuple

from pydantic import BaseModel, Field, model_validator

# `reason_is_trivial` is IMPORTED, not reimplemented. It is the repo's single definition of
# "a reason a reviewer could act on" (20 characters, two distinct words), already shared by
# the kill switch and the model-deny apply path. A second threshold here would mean two
# answers to one question, and the looser one would become the real gate.
from models.govern_model_enforcement import MIN_REASON_CHARS, reason_is_trivial

# ── the four states ───────────────────────────────────────────────────────────────────
#: Published verbatim as `cadence_status`. Strings rather than an Enum so the wire value
#: and the Python constant cannot drift apart silently.
CADENCE_NONE = "no_cadence"
CADENCE_DISABLED = "configured_disabled"
CADENCE_ENABLED = "enabled"
CADENCE_UNKNOWN = "unknown"

CADENCE_STATES = (CADENCE_NONE, CADENCE_DISABLED, CADENCE_ENABLED, CADENCE_UNKNOWN)

#: The two schedule states EventBridge Scheduler documents. Anything else is a state AWS
#: added after this was written, and is reported as UNKNOWN rather than guessed at.
SCHEDULE_ENABLED = "ENABLED"
SCHEDULE_DISABLED = "DISABLED"


def classify_cadence(
    *,
    schedule_read_ok: bool,
    schedule_exists: bool,
    schedule_state: Optional[str],
) -> str:
    """The four-state classification, as a pure function of the three things measured.

    Extracted and keyword-only so a test can assert the VALUE for each arm. A type
    checker cannot tell `no_cadence` from `configured_disabled` -- they are both `str` --
    so only a value assertion stops the collapse this module exists to prevent.

    Order is load-bearing: the READ is checked before existence, and existence before
    state. Checking existence first would let a failed read (which has nothing to report
    an existence for) fall through to `no_cadence`.
    """
    if not schedule_read_ok:
        return CADENCE_UNKNOWN
    if not schedule_exists:
        return CADENCE_NONE
    state = (schedule_state or "").strip().upper()
    if state == SCHEDULE_ENABLED:
        return CADENCE_ENABLED
    if state == SCHEDULE_DISABLED:
        return CADENCE_DISABLED
    # The schedule is there and its state is a string this code has never seen. Reporting
    # it as DISABLED would be a guess in the reassuring direction.
    return CADENCE_UNKNOWN


def state_machine_name_from_arn(arn: Optional[str]) -> Optional[str]:
    """The state-machine NAME out of a Step Functions ARN, or None.

    Exists so the account id in a target ARN never reaches a response: the name is the
    whole of what a surface needs, and `arn:aws:states:<region>:<account>:stateMachine:X`
    carries 12 digits that must not be published. Returns None for anything that is not a
    state-machine ARN, which is also how a schedule pointed at some OTHER target type is
    detected rather than mis-labelled.
    """
    if not arn:
        return None
    parts = str(arn).split(":")
    if len(parts) < 7 or parts[2] != "states" or parts[5] != "stateMachine":
        return None
    name = parts[6].strip()
    return name or None


class ScheduleOut(BaseModel):
    """The EventBridge Scheduler schedule: the cadence itself.

    `read_ok` is the field every other field in here is conditional on. False means
    scheduler:GetSchedule did not answer, and then `exists` carries no information -- it
    is False only because there is nothing to say, which is precisely why the response
    validator forbids `cadence_status="no_cadence"` in that case.
    """

    name: str = Field(..., description="The schedule name this read looked for")
    read_ok: bool = Field(
        ...,
        description="Did scheduler:GetSchedule answer. False => `exists` is meaningless "
                    "and the cadence is UNKNOWN, never 'no cadence'.",
    )
    exists: bool = Field(
        False,
        description="Measured only when read_ok. True => a cadence is configured; False "
                    "WITH read_ok => no cadence exists at all.",
    )
    state: Optional[str] = Field(
        default=None,
        description="ENABLED | DISABLED as returned by AWS. None when absent or unread -- "
                    "never defaulted to DISABLED, which would invent a configured cadence.",
    )
    schedule_expression: Optional[str] = Field(
        default=None, description="The cron/rate expression exactly as AWS returned it"
    )
    schedule_timezone: Optional[str] = Field(default=None)
    flexible_window_minutes: Optional[int] = Field(
        default=None,
        description="Maximum flexible-time-window minutes. None when the window is OFF "
                    "(mode != FLEXIBLE) or unread; 0 is not used as a stand-in.",
    )
    group_name: Optional[str] = None
    created_at: Optional[str] = Field(default=None, description="ISO8601 CreationDate")
    last_modified_at: Optional[str] = Field(default=None, description="ISO8601")
    description: Optional[str] = None
    target_state_machine_name: Optional[str] = Field(
        default=None,
        description="NAME only, parsed off the target ARN -- the ARN itself carries an "
                    "account id and is never published. None when the target is not a "
                    "state machine.",
    )
    target_is_state_machine: Optional[bool] = Field(
        default=None,
        description="None when unread. False means the cadence fires something OTHER than "
                    "the evaluation loop, which is a misconfiguration rather than a cadence.",
    )
    read_error: Optional[str] = Field(
        default=None, description="Sanitised AWS error when read_ok is False"
    )


class StateMachineOut(BaseModel):
    """The Step Functions state machine: the thing a cadence fires.

    Separate `read_ok` from the schedule's, because the two reads fail independently and a
    schedule with no machine behind it is a cadence that fires into nothing.
    """

    name: str = Field(..., description="The state-machine name this read looked for")
    read_ok: bool = Field(..., description="Did the states: reads answer")
    exists: bool = Field(
        False, description="Measured only when read_ok. False WITH read_ok => not provisioned."
    )
    status: Optional[str] = Field(
        default=None, description="ACTIVE | DELETING. None when absent or unread."
    )
    machine_type: Optional[str] = Field(
        default=None,
        description="STANDARD | EXPRESS. STANDARD matters: only STANDARD keeps a durable "
                    "execution history, which is the evidence a cadence actually ran.",
    )
    logging_level: Optional[str] = Field(
        default=None,
        description="ALL | ERROR | FATAL | OFF. None when unread. OFF means the execution "
                    "history is not vended to CloudWatch Logs at all.",
    )
    logging_configured: Optional[bool] = Field(
        default=None,
        description="Whether a log destination is attached, as a BOOLEAN. The log-group "
                    "name is deliberately not published (core.security_utils.mask_log_group).",
    )
    read_error: Optional[str] = None


class ExecutionOut(BaseModel):
    """One execution of the loop."""

    name: str
    status: str = Field(..., description="RUNNING | SUCCEEDED | FAILED | TIMED_OUT | ABORTED")
    started_at: Optional[str] = None
    stopped_at: Optional[str] = Field(
        default=None, description="None for a RUNNING execution, which is not a failure"
    )


class ExecutionHistoryOut(BaseModel):
    """Did the last runs succeed -- over a BOUNDED, disclosed window.

    EVERY COUNT HERE IS Optional AND IS None WHEN THE READ FAILED. `failed` is the one to
    read twice: it is an INVERTED metric, so a fabricated 0 is the most flattering value
    available and would publish "no failed runs" over an estate AVA could not see.
    """

    read_ok: bool = Field(..., description="Did states:ListExecutions answer")
    cap: int = Field(
        ...,
        description="The maximum executions this read examined. A CHOSEN bound, disclosed "
                    "so `examined` is never mistaken for the lifetime total.",
    )
    examined: Optional[int] = Field(
        default=None,
        description="Executions actually examined -- the DENOMINATOR for every count "
                    "below. None when the read failed.",
    )
    truncated: bool = Field(
        False,
        description="More executions exist beyond `cap`, so the counts describe the most "
                    "recent `examined` runs and NOT the machine's whole history.",
    )
    succeeded: Optional[int] = None
    failed: Optional[int] = Field(
        default=None, description="None when unread. NEVER 0 for an unread window."
    )
    running: Optional[int] = None
    other: Optional[int] = Field(
        default=None, description="Terminal statuses that are neither SUCCEEDED nor FAILED"
    )
    last_execution_at: Optional[str] = Field(
        default=None,
        description="Start of the most recent execution. None has TWO causes -- never run, "
                    "or unread -- told apart by `never_run`.",
    )
    last_execution_status: Optional[str] = None
    never_run: Optional[bool] = Field(
        default=None,
        description="True only when the read ANSWERED, found nothing, and was NOT "
                    "truncated. None has two causes, both genuinely unknown: the read "
                    "failed, or it returned an empty page while declaring more pages -- "
                    "where 'never run' is contradicted by the page token and 'has run' is "
                    "contradicted by having observed none.",
    )
    recent: List[ExecutionOut] = Field(default_factory=list)
    read_error: Optional[str] = None

    @model_validator(mode="after")
    def _unread_means_unknown_not_clean(self) -> "ExecutionHistoryOut":
        if not self.read_ok:
            fabricated = [
                n for n in ("examined", "succeeded", "failed", "running", "other", "never_run")
                if getattr(self, n) is not None
            ]
            if fabricated:
                raise ValueError(
                    "The execution read did not answer, so "
                    f"{', '.join(fabricated)} must be null. A 0 in `failed` here is an "
                    "all-clear over zero measurements, and `never_run=False` would claim "
                    "a run nothing observed."
                )
        return self


class EvalAutomationResponse(BaseModel):
    """Does an evaluation cadence exist, is it on, and did the last runs succeed."""

    cadence_status: str = Field(
        ...,
        description="no_cadence | configured_disabled | enabled | unknown. See the module "
                    "docstring: these are FOUR states and collapsing any pair is the "
                    "defect this surface exists to avoid.",
    )
    cadence_summary: str = Field(
        ..., description="One sentence a reader can act on, carrying the method"
    )
    will_fire: Optional[bool] = Field(
        default=None,
        description="Does the SCHEDULE fire on its own. None when the cadence is unknown. "
                    "Says nothing about whether the target can succeed -- "
                    "`state_machine.status` is the other half.",
    )
    stale_drift_expected: Optional[bool] = Field(
        default=None,
        description="Is a stale drift series the EXPECTED consequence of this "
                    "configuration. True for no_cadence and for configured_disabled: "
                    "nothing is adding points, so a stale series is deliberate "
                    "configuration and not a bug to chase. None when unknown.",
    )
    stale_drift_reason: str = Field(
        "", description="Why, in a full sentence, so the reader does not hunt a non-bug"
    )

    schedule: ScheduleOut
    state_machine: StateMachineOut
    executions: ExecutionHistoryOut

    region: str = Field(..., description="The region these three reads were issued in")
    policy_provenance: str = Field(
        ...,
        description="The cadence interval, the flexible window and the execution cap are "
                    "an OPERATOR'S CHOICES, not measurements. Stated so a reader never "
                    "reads the cron as a finding.",
    )

    live: bool = Field(
        ...,
        description="True only when the SCHEDULE read answered -- that is the question "
                    "this surface exists to answer. The two Step Functions reads carry "
                    "their own read_ok and must be gated separately.",
    )
    source: str
    note: Optional[str] = None

    @model_validator(mode="after")
    def _status_must_match_the_evidence(self) -> "EvalAutomationResponse":
        """The two collapses this feature must never ship, refused at serialisation.

        `classify_cadence` is the primary guard. This is the second, and it raises rather
        than returning a value so that a mutation of either one is visible: a guard that
        failed the same way as the one it backs up would absorb it silently.
        """
        if self.cadence_status not in CADENCE_STATES:
            raise ValueError(
                f"cadence_status {self.cadence_status!r} is not one of {CADENCE_STATES}"
            )

        read_ok = self.schedule.read_ok
        exists = self.schedule.exists
        state = (self.schedule.state or "").strip().upper()

        if self.cadence_status == CADENCE_UNKNOWN:
            if read_ok and exists and state in (SCHEDULE_ENABLED, SCHEDULE_DISABLED):
                raise ValueError(
                    "cadence_status is 'unknown' but the schedule read answered with a "
                    f"known state ({state}). An unknown over a measured state hides a "
                    "cadence that is really there."
                )
        else:
            if not read_ok:
                raise ValueError(
                    f"cadence_status is {self.cadence_status!r} but the schedule read "
                    "FAILED. A failed read is 'unknown'; publishing 'no_cadence' blames "
                    "the estate for a permission or network problem, and publishing "
                    "'configured_disabled' invents a governance control."
                )

        if self.cadence_status == CADENCE_NONE and exists:
            raise ValueError(
                "cadence_status is 'no_cadence' but the schedule EXISTS. That understates "
                "a configured control as absent."
            )
        if self.cadence_status in (CADENCE_DISABLED, CADENCE_ENABLED) and not exists:
            raise ValueError(
                f"cadence_status is {self.cadence_status!r} but no schedule exists. That "
                "reports a control that was never built as merely configured -- the "
                "single most flattering error this surface can make."
            )
        if self.cadence_status == CADENCE_DISABLED and state != SCHEDULE_DISABLED:
            raise ValueError(
                f"cadence_status is 'configured_disabled' but the schedule state is {state!r}"
            )
        if self.cadence_status == CADENCE_ENABLED and state != SCHEDULE_ENABLED:
            raise ValueError(
                f"cadence_status is 'enabled' but the schedule state is {state!r}"
            )

        if self.cadence_status == CADENCE_UNKNOWN:
            if self.will_fire is not None or self.stale_drift_expected is not None:
                raise ValueError(
                    "The cadence is unknown, so `will_fire` and `stale_drift_expected` "
                    "must be null. False in either is a claim about a configuration "
                    "nothing read."
                )
        elif self.will_fire is None or self.stale_drift_expected is None:
            raise ValueError(
                f"cadence_status {self.cadence_status!r} was measured, so `will_fire` and "
                "`stale_drift_expected` must both be stated rather than null."
            )

        if not self.live and self.cadence_status != CADENCE_UNKNOWN:
            raise ValueError(
                "live is False, so nothing was measured and the cadence cannot be "
                f"{self.cadence_status!r}. Never render a cadence verdict under a "
                "non-live badge."
            )
        return self


# ══════════════════════════════════════════════════════════════════════════════════════════
# THE WRITE PATH — plan, estimate, confirm, apply. Pure logic only; the AWS call is in the
# service. `dry_run` defaults TRUE at every layer that can write.
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# WHAT THIS ACT IS. Exactly one AWS call, `scheduler:UpdateSchedule`, to move
# `ava-govern-model-eval-probe` between DISABLED and ENABLED. It is stage 1 of the model
# pipeline's write path: until it existed, `GET /govern/evals/automation` could report that
# the governance control was configured and OFF and offer no way to turn it on, so the one
# measured finding the surface exists to produce was also the one thing nobody could act on.
#
# WHY IT IS SHAPED LIKE `apply_refusals` IN `govern_model_enforcement` RATHER THAN LIKE A
# SETTER. Enabling makes the schedule FIRE, and every firing bills Bedrock inference per
# dataset record per model plus the judge once per metric. Bedrock has no dry run: running
# the evaluation IS the spend. So this is a billable act, it follows the repo's existing
# billable-act shape (plan -> estimate -> confirm -> apply with `dry_run` defaulting TRUE),
# and the refusals REFUSE rather than warn and are returned ALL AT ONCE.
#
# ── THE ASYMMETRY, which is the whole design and is stated in the refusals themselves ──
# DISABLING IS SAFE. It stops recurring spend, it is instantly reversible, and the state it
# produces is the one `create-eval-automation.py` deliberately ships. ENABLING IS THE
# DANGEROUS DIRECTION: it starts a recurring bill that nobody has to touch again for it to
# keep charging. The refusal set is therefore NOT symmetric --
# `cost_unknown_while_enabling` fires only for ENABLED, because turning on a recurring
# charge of unknown size is the worst outcome reachable from here, while turning one OFF
# without knowing its size is strictly an improvement.
#
# ── WHY `schedule_definition_incomplete` EXISTS, and it is not defensive padding ──
# `UpdateSchedule` is a FULL REPLACEMENT. AWS's own reference says it: "EventBridge
# Scheduler uses all values, including empty values, specified in the request and overrides
# the existing schedule... if you do not set an optional field in your request, that field
# will be set to its system-default value after the update. Before calling this operation,
# we recommend that you call the GetSchedule API operation and make a note of all optional
# parameters." So a partial UpdateSchedule that only sets `State` DESTROYS the cadence it
# was meant to enable -- it would drop the Target, the cron expression and the flexible
# window while returning success. This is the same hazard the repo already records for
# `bedrock:UpdateGuardrail` ("any policy block not resent is DROPPED"). The forwarded field
# set is therefore DERIVED FROM BOTOCORE rather than hand-typed (see
# `update_schedule_forward_keys`), and a definition this code could not read in full is a
# REFUSAL, not a best-effort write.


#: The two states a caller may ask for. Same vocabulary as AWS returns, so a surface never
#: has to translate between a request value and a measured one.
DESIRED_STATES = (SCHEDULE_ENABLED, SCHEDULE_DISABLED)


def schedule_enabled_tristate(
    *,
    read_ok: bool,
    exists: bool,
    state: Optional[str],
) -> Optional[bool]:
    """`True` / `False` / `None` for "is the cadence on", and None is NOT false.

    THE ONE LINE THIS WHOLE WRITE PATH RESTS ON. `None` means the schedule read did not
    answer, or no schedule exists, or AWS returned a state string this build does not
    recognise. In every one of those cases AVA does not know what it would be changing, so
    the apply refuses. Collapsing None to False would publish "the cadence is off" over an
    unmeasured schedule -- and worse, it would let an apply for DISABLED look like a no-op
    refusal while an apply for ENABLED looked like a legitimate transition, both computed
    from nothing.

    Deliberately a SEPARATE function from `classify_cadence` even though both read the same
    three inputs. `classify_cadence` answers a four-state governance question; this answers
    the two-and-unknown question the write path branches on, and a caller that derived one
    from the other would make a mutation of either invisible in the other's tests.
    """
    if not read_ok or not exists:
        return None
    normalised = (state or "").strip().upper()
    if normalised == SCHEDULE_ENABLED:
        return True
    if normalised == SCHEDULE_DISABLED:
        return False
    # A state AWS added after this was written. Not guessed at in either direction.
    return None


#: Day-of-week names EventBridge cron accepts, in the order a human says them.
_CRON_DAYS = {
    "SUN": "Sunday", "MON": "Monday", "TUE": "Tuesday", "WED": "Wednesday",
    "THU": "Thursday", "FRI": "Friday", "SAT": "Saturday",
    "1": "Sunday", "2": "Monday", "3": "Tuesday", "4": "Wednesday",
    "5": "Thursday", "6": "Friday", "7": "Saturday",
}

_CRON = re.compile(r"^cron\((.+)\)$", re.IGNORECASE)
_RATE = re.compile(r"^rate\(\s*(\d+)\s+(minute|minutes|hour|hours|day|days)\s*\)$", re.IGNORECASE)


def cadence_in_english(
    expression: Optional[str], timezone: Optional[str] = None
) -> Optional[str]:
    """A plain-English cadence, or None when this parser cannot be sure.

    NONE RATHER THAN A GUESS. A cron expression a reader misunderstands is worse than one
    they have to look up: "every Monday" over an expression that really means "the first of
    the month" would be a fabricated statement about when real money gets spent. So this
    handles only the narrow, unambiguous forms AVA's own cadence uses -- a fixed minute and
    hour with a day-of-week, or a bare `rate(n unit)` -- and returns None for everything
    else, including every form with a step, a list or a range.

    The 6-field EventBridge cron layout is `minute hour day-of-month month day-of-week
    year`. A 5-field expression is NOT silently accepted: EventBridge does not use the Unix
    5-field layout, so reading one would shift every field by a position.
    """
    if not expression:
        return None
    text = str(expression).strip()
    suffix = f" {timezone.strip()}" if timezone and timezone.strip() else ""

    rate = _RATE.match(text)
    if rate:
        n, unit = int(rate.group(1)), rate.group(2).lower().rstrip("s")
        return f"Every {unit}" if n == 1 else f"Every {n} {unit}s"

    cron = _CRON.match(text)
    if not cron:
        return None
    fields = cron.group(1).split()
    if len(fields) != 6:
        return None
    minute, hour, dom, month, dow, year = fields

    # Only a literal minute and hour. Anything else (a `*`, a step, a list) means the
    # cadence is not "at a time of day" and this function has no sentence for it.
    if not (minute.isdigit() and hour.isdigit()):
        return None
    if int(minute) > 59 or int(hour) > 23:
        return None
    at = f"{int(hour):02d}:{int(minute):02d}"
    if year != "*" or month != "*":
        return None

    dow_key = dow.strip().upper()
    if dow_key in ("*", "?"):
        if dom in ("*", "?"):
            return f"Every day at {at}{suffix}"
        if dom.isdigit():
            return f"Day {int(dom)} of every month at {at}{suffix}"
        return None
    if dom not in ("*", "?"):
        # Both a day-of-month and a day-of-week. EventBridge rejects this combination, so
        # anything reaching here is not an expression to describe in a sentence.
        return None
    day = _CRON_DAYS.get(dow_key)
    return f"Every {day} at {at}{suffix}" if day else None


# ── the forwarded-field set, DERIVED from botocore and never hand-typed ──────────────────


@lru_cache(maxsize=1)
def update_schedule_forward_keys() -> Optional[frozenset]:
    """Every GetSchedule field that must be RESENT to UpdateSchedule, or None.

    MEMOISED because this sits on a request path: `get_service_model` parses botocore's
    `scheduler` JSON model, which is pure CPU and would otherwise be repaid on every plan
    and every apply. The answer depends only on the installed botocore, so a process-lifetime
    cache cannot go stale without a restart.

    DERIVED, because a hand-kept list here is the exact shape CLAUDE.md names as "not a
    gate": `UpdateSchedule` is a full replacement, so a field this list forgets is a field
    silently reset to its AWS default on every enable. The independent population is
    botocore's own service model -- the intersection of `UpdateSchedule`'s input members
    with `GetSchedule`'s output members, minus the two this code sets itself (`Name`, which
    identifies the schedule, and `State`, which is the thing being changed).

    Measured on botocore 1.43.118: UpdateSchedule takes 13 members, GetSchedule returns 15,
    and the intersection minus those two is 10 -- ActionAfterCompletion, Description,
    EndDate, FlexibleTimeWindow, GroupName, KmsKeyArn, ScheduleExpression,
    ScheduleExpressionTimezone, StartDate, Target. `Arn`, `CreationDate` and
    `LastModificationDate` fall out on their own because UpdateSchedule has no parameter
    for them, which is the right answer and not a special case.

    Returns None when botocore cannot model `scheduler` at all. The caller turns that into
    a REFUSAL rather than a best-effort write: not knowing what to resend is not a licence
    to resend less.
    """
    try:
        from botocore.session import get_session

        model = get_session().get_service_model("scheduler")
        update_in = set((model.operation_model("UpdateSchedule").input_shape.members or {}))
        get_out = set((model.operation_model("GetSchedule").output_shape.members or {}))
    except Exception:  # noqa: BLE001 - any botocore failure means "cannot know"
        return None
    return frozenset((update_in & get_out) - {"Name", "State"})


@lru_cache(maxsize=1)
def update_schedule_required_keys() -> Optional[frozenset]:
    """UpdateSchedule's REQUIRED members, minus the ones this code supplies. Derived.

    Memoised for the same reason as `update_schedule_forward_keys`.
    """
    try:
        from botocore.session import get_session

        model = get_session().get_service_model("scheduler")
        required = set(model.operation_model("UpdateSchedule").input_shape.required_members)
    except Exception:  # noqa: BLE001
        return None
    return frozenset(required - {"Name", "State"})


def missing_definition_fields(raw_schedule: Optional[Dict[str, Any]]) -> List[str]:
    """What UpdateSchedule needs and this GetSchedule response did not carry.

    A non-empty result means an UpdateSchedule built from this response would be REJECTED
    or would silently reduce the schedule, so the apply refuses. `None` for the whole
    response (the read failed) returns the derived requirement list rather than `[]`:
    nothing was read, so everything is missing, and an empty list there would read as
    "complete".

    `Target.Arn` and `Target.RoleArn` are checked explicitly because botocore's required
    members stop at `Target` -- a Target present but missing its execution role is a
    definition AWS will reject, and the error at that point looks like a trust-policy
    problem rather than a missing field.
    """
    required = update_schedule_required_keys()
    if required is None:
        return ["<botocore could not model scheduler:UpdateSchedule>"]
    if not raw_schedule:
        return sorted(required) + ["Target.Arn", "Target.RoleArn"]

    missing = sorted(k for k in required if raw_schedule.get(k) in (None, "", {}, []))
    target = raw_schedule.get("Target") or {}
    if not isinstance(target, dict) or not target.get("Arn"):
        missing.append("Target.Arn")
    if not isinstance(target, dict) or not target.get("RoleArn"):
        missing.append("Target.RoleArn")
    return missing


def cost_drivers_from_target_input(raw_schedule: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """The cost drivers the schedule itself declares, read off `Target.Input`.

    THE DRIVERS ARE MEASURED, NOT CONFIGURED. `Target.Input` is the literal JSON payload
    EventBridge Scheduler hands the state machine on every firing, so the model list, the
    dataset URI and the metric list in it ARE what a firing will spend money on. Reading
    them from a settings file or from `scripts/create-eval-automation.py` would be reading
    what somebody intended; this reads what will actually happen.

    Every value is None when it could not be read -- never 0 and never an empty list. A
    `models_in_scope` of 0 is reserved for a payload that genuinely declares no models,
    which is a measured zero and a different finding from an unreadable payload.
    """
    out: Dict[str, Any] = {
        "models": None, "dataset_s3_uri": None, "metric_names": None,
        "judge_model_id": None, "parse_error": None,
    }
    target = (raw_schedule or {}).get("Target") or {}
    if not isinstance(target, dict):
        out["parse_error"] = "the schedule's Target is not an object"
        return out
    payload_raw = target.get("Input")
    if not payload_raw:
        out["parse_error"] = (
            "the schedule's Target carries no Input payload, so what a firing would "
            "evaluate is UNKNOWN"
        )
        return out
    try:
        payload = json.loads(payload_raw)
    except (TypeError, ValueError):
        out["parse_error"] = (
            "the schedule's Target.Input is not valid JSON, so the models, dataset and "
            "metrics a firing would use could not be read"
        )
        return out
    if not isinstance(payload, dict):
        out["parse_error"] = "the schedule's Target.Input is not a JSON object"
        return out

    models = payload.get("models")
    if isinstance(models, list):
        out["models"] = [str(m) for m in models if isinstance(m, str)]
    metrics = payload.get("metricNames")
    if isinstance(metrics, list):
        out["metric_names"] = [str(m) for m in metrics if isinstance(m, str)]
    dataset = payload.get("dataset")
    if isinstance(dataset, str) and dataset.strip():
        out["dataset_s3_uri"] = dataset.strip()
    judge = payload.get("judge")
    if isinstance(judge, str) and judge.strip():
        out["judge_model_id"] = judge.strip()
    return out


class CadenceApplyRefusal(str, Enum):
    """Why a cadence write was refused. These REFUSE, they do not warn.

    Every one is a condition under which the act could be wrong in a way the caller cannot
    see from the plan they were shown -- which is the test the model-deny path's
    `ApplyRefusal` set is built to, and this follows it rather than inventing a second
    vocabulary.
    """

    #: The schedule read did not answer, or returned a state this build does not know. AVA
    #: does not know what it would be changing.
    CURRENT_STATE_UNKNOWN = "current_state_unknown"
    #: No schedule exists. UpdateSchedule cannot create one, and provisioning the cadence is
    #: a different act with different blast radius (scripts/create-eval-automation.py).
    NO_SCHEDULE_TO_UPDATE = "no_schedule_to_update"
    #: The full definition could not be read, and UpdateSchedule is a FULL REPLACEMENT.
    SCHEDULE_DEFINITION_INCOMPLETE = "schedule_definition_incomplete"
    #: The schedule is already in the requested state. A no-op write on a billable schedule
    #: is refused rather than performed: it would write an audit record for a change that
    #: did not happen, and it would read to the caller as a successful transition.
    ALREADY_IN_DESIRED_STATE = "already_in_desired_state"
    #: Not a sentence a reviewer could act on.
    REASON_MISSING_OR_TRIVIAL = "reason_missing_or_trivial"
    #: ENABLING only. The per-firing cost could not be estimated, so this would start a
    #: recurring bill of unknown size.
    COST_UNKNOWN_WHILE_ENABLING = "cost_unknown_while_enabling"
    #: `dry_run` was left at its TRUE default. Reported rather than silently skipped.
    DRY_RUN_NOT_DISABLED = "dry_run_not_disabled"
    #: Not one of DESIRED_STATES.
    DESIRED_STATE_INVALID = "desired_state_invalid"


#: The two refusals a PLAN cannot clear, because they are properties of a request body that
#: has not been submitted yet. Reporting them on the plan would tell a reviewer the act is
#: blocked by things they have not been asked for. Same split, same reasoning, as
#: `govern_model_enforcement_service._estimate_from_plan`.
ADVISORY_REFUSALS = frozenset({
    CadenceApplyRefusal.REASON_MISSING_OR_TRIVIAL.value,
    CadenceApplyRefusal.DRY_RUN_NOT_DISABLED.value,
})


def only_dry_run_refuses(refusals: Sequence[Tuple[str, str]]) -> bool:
    """True when `dry_run` is the ONLY thing standing between this request and the write.

    What lets a dry run report `would_write` honestly. If anything ELSE also refused the
    outcome is `refused`, because a caller reading `would_write` would otherwise believe
    the act is ready when it is blocked by, say, an unreadable schedule definition.
    """
    return [c for c, _ in refusals] == [CadenceApplyRefusal.DRY_RUN_NOT_DISABLED.value]


def cadence_apply_refusals(
    *,
    desired_state: Optional[str],
    enabled: Optional[bool],
    schedule_exists: Optional[bool],
    missing_definition: Sequence[str],
    estimated_cost_usd_per_firing: Optional[float],
    # KEYWORD-ONLY like the rest, and REQUIRED rather than defaulted to None. A default
    # would mean every existing caller silently kept the old refusing behaviour, which is
    # the quiet half of this change and the half a gate would not see: the arm below would
    # read as "a bound clears the refusal" while no caller ever passed one.
    max_cost_usd_per_firing: Optional[float],
    cost_basis: str,
    reason: Optional[str],
    dry_run: bool,
) -> List[Tuple[str, str]]:
    """Every condition that refuses this cadence write, as `(CadenceApplyRefusal, detail)`.

    RETURNS ALL OF THEM, not the first. A caller that fixes one refusal and resubmits
    should not discover the next one on the following round trip, and a reviewer reading
    the plan needs the whole list to judge whether the act is reachable at all.

    PURE. No AWS call, no clock, no settings read -- so every arm is reachable from a
    fixture and the mutation gate can cross each boundary.

    `desired_state=None` is how the PLAN asks "what already blocks this act", with no
    transition proposed. The two refusals that need a transition
    (`already_in_desired_state`, `cost_unknown_while_enabling`) then cannot fire, which is
    correct: neither is a fact about the estate on its own.
    """
    out: List[Tuple[str, str]] = []

    if desired_state is not None and desired_state not in DESIRED_STATES:
        out.append((
            CadenceApplyRefusal.DESIRED_STATE_INVALID.value,
            f"desired_state must be one of {', '.join(DESIRED_STATES)}. "
            f"{desired_state!r} is not a schedule state EventBridge Scheduler documents, "
            "and a state this code does not recognise is not something to pass through to "
            "an UpdateSchedule call.",
        ))

    if enabled is None:
        out.append((
            CadenceApplyRefusal.CURRENT_STATE_UNKNOWN.value,
            "The schedule's current state could not be read, so AVA does not know what it "
            "would be changing. UNKNOWN is not DISABLED: writing from here could enable a "
            "cadence somebody has already enabled, or could report a no-op as a "
            "transition. Re-read GET /govern/evals/automation first.",
        ))

    if schedule_exists is False:
        out.append((
            CadenceApplyRefusal.NO_SCHEDULE_TO_UPDATE.value,
            "No schedule exists, so there is no cadence to enable or disable. "
            "scheduler:UpdateSchedule cannot create one, and provisioning the cadence is a "
            "different act with a different blast radius -- it creates two IAM roles, a "
            "state machine and a log group (scripts/create-eval-automation.py). This "
            "governance control is ABSENT rather than paused.",
        ))

    if missing_definition:
        out.append((
            CadenceApplyRefusal.SCHEDULE_DEFINITION_INCOMPLETE.value,
            "scheduler:UpdateSchedule is a FULL REPLACEMENT -- AWS resets every field the "
            "request omits to its system default -- and this schedule's definition could "
            f"not be read in full ({', '.join(missing_definition)}). Writing from a partial "
            "read would DESTROY the cadence it was meant to change: the target, the cron "
            "expression and the flexible window would all be dropped while the call "
            "returned success.",
        ))

    if desired_state in DESIRED_STATES and enabled is not None:
        already = (enabled and desired_state == SCHEDULE_ENABLED) or (
            not enabled and desired_state == SCHEDULE_DISABLED
        )
        if already:
            out.append((
                CadenceApplyRefusal.ALREADY_IN_DESIRED_STATE.value,
                f"The schedule is already {desired_state}. A no-op write on a billable "
                "schedule is refused rather than performed: it would return success for a "
                "change that did not happen, record a reason against a transition that "
                "never occurred, and -- because UpdateSchedule is a full replacement -- "
                "still carry the risk of reducing the definition for no gain.",
            ))

    if reason_is_trivial(reason):
        out.append((
            CadenceApplyRefusal.REASON_MISSING_OR_TRIVIAL.value,
            f"A reason of at least {MIN_REASON_CHARS} characters and two distinct words is "
            "required. It is the only durable record of why a recurring, billable cadence "
            "was turned on or off.",
        ))

    # THE ASYMMETRY. Only ENABLING is gated on a priceable firing. Disabling stops spend,
    # so not knowing the size of a bill is not a reason to keep paying it.
    #
    # ── A BOUND CLEARS THIS, AN UNKNOWN DOES NOT, 2026-11-10 ────────────────────────────
    # The refusal's own wording says what it is protecting against: "a RECURRING bill of
    # UNKNOWN SIZE". A bill with a published upper bound is not of unknown size, so the
    # condition this refuses is absent and refusing anyway would be a block with no
    # argument behind it.
    #
    # It took a measured finding to justify adding this arm rather than a convenience:
    # Claude Haiku 5.5 has NO published rate to find. Checked four ways on 2026-11-10 --
    # the Price List API carries 13,279 Bedrock usage types and the only Haiku rows are
    # Claude 3 Haiku; the model card has no price table and defers to the Bedrock pricing
    # page; that page's backing JSON is reachable but keyed by rate code; its name-to-code
    # map is empty. The model is Marketplace-billed and the rate is simply not published.
    # So the choice was a bound or a PERMANENT block on a stage of the pipeline, and
    # "unpriceable forever" is not a safety property.
    #
    # The bound must still be a bound. `max_cost_usd_per_firing` is only ever non-null
    # when the estimate is null (see `_estimate_firing_cost`), it prices the unpriced model
    # at the dearest rate on file so the figure OVERSTATES the bill, and `cost_basis`
    # publishes the assumption it rests on. A reader who rejects that assumption still has
    # the refusal available by reading the basis.
    #
    # ── A NON-POSITIVE BOUND IS NOT A BOUND, 2026-11-15 ─────────────────────────────────
    # This arm read `and max_cost_usd_per_firing is None`, which made the whole refusal
    # turn on ONE `return None` in ONE helper: `_ceiling_cost` returns null when the bound
    # itself cannot be priced (an unpriceable JUDGE, which no model substitution can fix).
    # Mutating that single return to `0.0` left the entire pricing test file green, and the
    # consequence was not cosmetic -- a 0.0 satisfies `is not None`, so it would have
    # CLEARED this refusal and published "BOUNDED: at most $0.00 per firing" for a
    # recurring bill of genuinely unknown size. Null-to-zero, on the field an operator
    # reads as the size of the spend they are starting, clearing its own guard on the way.
    #
    # So the guard is local to the decision now rather than delegated to a caller's
    # discipline. `0.0` is never a legitimate bound here: the bound is only ever computed
    # on the unpriced branch, which has at least one model priced at the dearest rate on
    # file, so a non-positive figure can only be a derive that failed. Treating it as
    # "no bound" refuses, which is the safe direction for a billable act.
    if (
        desired_state == SCHEDULE_ENABLED
        and estimated_cost_usd_per_firing is None
        and not (max_cost_usd_per_firing is not None and max_cost_usd_per_firing > 0)
    ):
        out.append((
            CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value,
            "Enabling makes the schedule FIRE, and every firing bills Bedrock inference per "
            "dataset record per model plus the judge once per metric -- Bedrock has no dry "
            "run, so the evaluation IS the spend. The per-firing cost could not be "
            f"estimated and no upper bound could be computed either ({cost_basis}), so this "
            "would start a RECURRING bill of unknown size that nobody has to touch again "
            "for it to keep charging. Disabling is never refused for this reason: stopping "
            "an unpriceable spend is strictly an improvement.",
        ))

    if dry_run:
        out.append((
            CadenceApplyRefusal.DRY_RUN_NOT_DISABLED.value,
            "dry_run is TRUE, which is the default. Nothing was written. Pass "
            "dry_run=false explicitly to write, once every refusal above is clear.",
        ))

    return out


class AutomationPlanResponse(BaseModel):
    """What the cadence currently is, what a firing would cost, and what already refuses.

    READ-ONLY. One `scheduler:GetSchedule` plus one `s3:GetObject` of the evaluation
    dataset; it writes nothing and bills nothing.

    EVERY NULLABLE FIELD HERE MEANS NOT MEASURED. `enabled=None` is "the schedule read did
    not answer", which is a different claim from DISABLED; a null cost driver is "not
    measured", which is a different claim from 0. The validator below refuses to serialise
    a cost estimate standing on a null driver, because that is the one combination where a
    plausible number could be published over a gap.
    """

    enabled: Optional[bool] = Field(
        default=None,
        description="Is the cadence ON. null means the schedule read did not answer (or no "
                    "schedule exists, or AWS returned a state this build does not know) -- "
                    "NEVER false. false means measured-and-off.",
    )
    schedule_name: Optional[str] = Field(
        default=None, description="The schedule this plan is about. null when unread."
    )
    schedule_expression: Optional[str] = Field(
        default=None, description="The cron/rate expression exactly as AWS returned it"
    )
    cadence_english: Optional[str] = Field(
        default=None,
        description="The expression in plain English, or null when this build's parser "
                    "cannot be sure. A misread cron is worse than an unparsed one.",
    )

    models_in_scope: Optional[int] = Field(
        default=None,
        description="Models a firing would evaluate, read off the schedule's own "
                    "Target.Input. null = NOT MEASURED, never 0. A 0 means the payload "
                    "genuinely declares no models.",
    )
    dataset_records: Optional[int] = Field(
        default=None,
        description="Records in the evaluation dataset, counted from the S3 object. "
                    "null = the dataset could not be read, never 0.",
    )
    metrics: Optional[int] = Field(
        default=None,
        description="Metrics each record is graded on -- the largest single cost lever, "
                    "because the judge runs once per record PER METRIC. null = NOT "
                    "MEASURED, never 0.",
    )

    estimated_cost_usd_per_firing: Optional[float] = Field(
        default=None,
        description="Estimated USD for ONE firing. null when any cost driver is null OR "
                    "when any model in scope has no published rate -- never a partial sum "
                    "wearing the name of a total. An ESTIMATE, not a measurement: output "
                    "length is unknowable before the run.",
    )
    max_cost_usd_per_firing: Optional[float] = Field(
        default=None,
        description="UPPER BOUND on one firing, in USD. A DIFFERENT CLAIM from the field "
                    "above and never non-null at the same time: an estimate exists only "
                    "when every model in scope is priced, a bound only when one is not. "
                    "Computed by pricing each unpriced model at the dearest rate in "
                    "core/model_pricing.py, so it OVERSTATES the bill -- the real cost is "
                    "lower. It rests on the assumption that nothing in scope is dearer "
                    "than that, which cost_basis publishes so a reader can reject it. "
                    "null = no bound could be computed either, and enabling then refuses.",
    )
    cost_basis: str = Field(
        ...,
        description="How the estimate was computed, or why it could not be. Required, "
                    "because a null cost with no stated cause is indistinguishable from a "
                    "cost of zero to a reader.",
    )

    refusals: List[str] = Field(
        default_factory=list,
        description="CadenceApplyRefusal values that ALREADY hold, so a reviewer sees the "
                    "act is blocked before composing a confirm. The two refusals only a "
                    "request can clear (reason, dry_run) are deliberately NOT listed here.",
    )
    refusal_detail: List[str] = Field(default_factory=list)
    ready_to_confirm: bool = Field(
        default=False,
        description="True only when nothing this phase can check refuses. Read this rather "
                    "than `refusals == []`.",
    )

    live: bool = Field(
        ..., description="True only when the SCHEDULE read answered. The dataset read "
                         "degrades on its own and is reported in `cost_basis`."
    )
    source: str
    note: Optional[str] = None

    @model_validator(mode="after")
    def _a_cost_may_not_stand_on_a_null_driver(self) -> "AutomationPlanResponse":
        """The one combination that could publish a plausible number over a gap."""
        if self.estimated_cost_usd_per_firing is not None:
            nulls = [
                n for n in ("models_in_scope", "dataset_records", "metrics")
                if getattr(self, n) is None
            ]
            if nulls:
                raise ValueError(
                    f"estimated_cost_usd_per_firing is stated while {', '.join(nulls)} "
                    "is null. A cost computed over an unmeasured driver is a fabricated "
                    "number, and this is the field an operator would read as the size of "
                    "the recurring bill they are about to start."
                )
        if self.refusals and self.ready_to_confirm:
            raise ValueError(
                "ready_to_confirm is True while refusals are listed. `ready_to_confirm` is "
                "the scalar a surface branches on, so it may never disagree with the list."
            )
        if not self.live and self.enabled is not None:
            raise ValueError(
                "live is False, so the schedule read did not answer and `enabled` must be "
                "null. A measured-looking state under a non-live badge is the exact defect "
                "this module exists to prevent."
            )
        return self


class AutomationApplyRequest(BaseModel):
    """The confirm payload. A BODY, not query parameters, so no URL can carry this write.

    `dry_run` DEFAULTS TRUE, and that default is why this is a model rather than three
    loose parameters: there is one place the default lives, and `cadence_apply_refusals`
    reports `dry_run_not_disabled` when it is left alone -- so an omitted field produces a
    refusal with a sentence rather than a silent no-op.

    `reason` is REQUIRED by the type. The runtime triviality check stays (a type cannot
    reject "aaaa"), but an absent field should fail at the schema boundary with a 422
    rather than reaching the refusal list.
    """

    desired_state: str = Field(
        ...,
        description="ENABLED or DISABLED. ENABLED makes the schedule fire and starts a "
                    "recurring Bedrock bill; DISABLED stops it. Validated against "
                    "DESIRED_STATES at runtime so an unknown value produces the named "
                    "refusal rather than reaching AWS.",
    )
    reason: str = Field(
        ...,
        description="Why this change is being made. At least 20 characters and two "
                    "distinct words, enforced at runtime: it is the only durable record of "
                    "why a recurring billable cadence was turned on or off.",
    )
    dry_run: bool = Field(
        default=True,
        description="TRUE by default and NOTHING is written. Must be passed FALSE "
                    "explicitly, and only once every other refusal is clear.",
    )


class AutomationApplyResponse(BaseModel):
    """The apply phase. `dry_run` TRUE means nothing was written.

    `enabled_after` IS A READ-BACK, NOT A PREDICTION. It carries the state measured by a
    fresh, uncached `scheduler:GetSchedule` AFTER the write, and it is null on every other
    path -- dry run, refusal, failure, or a write whose verify read did not answer. Echoing
    the requested state there would make the response claim a measurement it never took,
    which is the same defect as a fabricated cost. The validator enforces it.
    """

    dry_run: bool
    enabled_before: Optional[bool] = Field(
        default=None,
        description="The state measured BEFORE the write. null = not measured, never false.",
    )
    enabled_after: Optional[bool] = Field(
        default=None,
        description="The state measured by a fresh read AFTER a successful write. null on "
                    "every other path, including a successful write whose verify read "
                    "failed. NEVER the requested state echoed back.",
    )
    state: str = Field(
        ...,
        description="would_write | written | failed | refused. `would_write` means dry_run "
                    "was the ONLY refusal; if anything else also refused the state is "
                    "`refused`, so `would_write` can never overstate readiness.",
    )
    refusals: List[str] = Field(default_factory=list)
    refusal_detail: List[str] = Field(default_factory=list)
    reason: Optional[str] = Field(
        default=None, description="Echoed so the audit record and the response agree."
    )
    statement: str = Field(
        ..., description="One sentence a reader can act on, carrying what did or did not "
                         "happen and what it costs."
    )
    live: bool
    source: str
    note: Optional[str] = None

    @model_validator(mode="after")
    def _the_response_may_not_claim_more_than_happened(self) -> "AutomationApplyResponse":
        if self.state not in ("would_write", "written", "failed", "refused"):
            raise ValueError(f"state {self.state!r} is not one of the four documented values")

        if self.dry_run and self.state == "written":
            raise ValueError(
                "state is 'written' while dry_run is True. A dry run writes nothing, so "
                "this combination would report a write that did not happen."
            )
        if self.state == "written" and self.refusals:
            raise ValueError(
                "state is 'written' while refusals are listed. A REFUSAL IS TERMINAL: "
                "nothing may be written when anything refused."
            )
        if self.state == "would_write" and not self.dry_run:
            raise ValueError(
                "state is 'would_write' while dry_run is False. `would_write` exists only "
                "to describe a dry run; a non-dry-run that did not write is 'failed' or "
                "'refused'."
            )
        if self.state != "written" and self.enabled_after is not None:
            raise ValueError(
                f"state is {self.state!r} but enabled_after is stated. Nothing was "
                "written, so there is no post-write state to have measured -- a value "
                "here would be the requested state masquerading as a read-back."
            )
        return self

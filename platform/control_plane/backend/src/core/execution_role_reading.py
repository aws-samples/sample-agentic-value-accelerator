"""Pure vocabulary for "what did we learn about this agent's EXECUTION ROLE?".

WHY THIS EXISTS AS A MODULE RATHER THAN A FIELD
-----------------------------------------------
`execution_role_arn: None` is not self-describing. It is the value for all four of:

  * the platform's describe call answered and carried no role field at all
  * the describe call was DENIED
  * the describe call errored or timed out
  * nobody looked

Those need four different fixes - fix the resource, grant the read, retry, ask for the
read - and a surface that tests the null without testing the SOURCE publishes an IAM gap
as an unconfigured agent. That is the same two-state collapse `core/use_case_scope.py`
was written to prevent for the `ava:use-case-id` tag, so this module is deliberately its
mirror image: same `live` contract, same "measured sources" frozenset, same
`classify_*` / `*_failure` pair.

THE `live` CONTRACT, which is the whole point
---------------------------------------------
`live=True` means the role read COMPLETED, so `role_arn is None` is a MEASURED ABSENCE -
the resource genuinely exposes no execution role. `live=False` means it did not complete,
so None means UNKNOWN. A consumer that counts an unreadable role as a role-less agent
reports "this use case has agents nothing can contain", which is an alarming finding
manufactured from a permission error.

WHY A ROLE IS A FLOOR-PRODUCING JOIN AND NOT A KEY
--------------------------------------------------
An execution role is SHARED across agents - that is not an edge case on the reference
estate, it is the normal shape (38 agents over 18 distinct roles, measured 2026-10-23 in
`govern_agent_killswitch_service`). So a role's permissions are a fact about every agent
on it, and attributing them to ONE use case is only honest when no agent of another use
case sits on the same role. `role_exclusive` on the per-use-case join is where that is
decided; this module only establishes what the role IS.

Keep this module free of `boto3`, `from models...` and `from services...` - it is
imported by `services/govern_fleet_service.py`, which every Govern aggregator reaches.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

#: Exactly one valid execution-role ARN was read off the resource.
ROLE_PRESENT = "role-present"
#: The describe call ANSWERED and the resource exposes no execution role. Measured.
ROLE_ABSENT = "role-absent"
#: The describe call returned a denial code. Attribution of the role is UNKNOWN.
ROLE_DENIED = "role-denied"
#: The resource was gone by the time the describe landed.
ROLE_NOT_FOUND = "role-resource-not-found"
#: Throttle, timeout, anything else.
ROLE_ERROR = "role-error"
#: Never queried. The default, so an enricher that returns early cannot leave a falsy
#: value that reads as a measured absence.
ROLE_NOT_READ = "role-not-read"

#: The sources under which the read COMPLETED, so a null `role_arn` is a measured
#: absence rather than an open question. Anything NOT in this set means the role is
#: unknown and the agent must be EXCLUDED from a has-role/no-role split rather than
#: counted on either side of it.
ROLE_MEASURED_SOURCES = frozenset({ROLE_PRESENT, ROLE_ABSENT})

#: Codes meaning the resource itself was gone. Denial codes are deliberately NOT defined
#: here - `core/aws_paging.DENIAL_CODES` is the one canonical denial set for the platform
#: and this module may not take a botocore dependency, so `role_read_failure` takes
#: `denied` as an explicit argument from a caller that already has it in scope. Exactly
#: the arrangement `core/use_case_scope.scope_tag_failure` uses, and for the same reason.
ROLE_NOT_FOUND_CODES = frozenset({
    "ResourceNotFoundException",
    "ResourceNotFound",
})

#: An IAM role ARN. Anchored and non-greedy on the path so a value that merely CONTAINS
#: something ARN-shaped is rejected rather than half-parsed.
_ROLE_ARN_RE: re.Pattern[str] = re.compile(
    r"^arn:aws[a-z-]*:iam::\d{12}:role/(?P<path>.*/)?(?P<name>[\w+=,.@-]+)$"
)


def role_name_from_arn(role_arn: Optional[str]) -> Optional[str]:
    """The role NAME out of an IAM role ARN, or None when it is not one.

    Returns None rather than a best guess for a non-ARN input. A `.split("/")[-1]` over
    an arbitrary string yields a plausible-looking token for a value that is not a role
    at all, and that token then becomes the key a permissions read is attempted against -
    so a malformed ARN turns into a confident `NoSuchEntity` against an invented name.

    The role NAME is publishable; the ARN is not. The ARN carries the 12-digit account
    id, so every surface publishes `role_name` (or `mask_arn(...)`) and keeps the raw ARN
    internal. `services/govern_inventory_gate_service.py` already set that precedent with
    `execution_role_name` beside `execution_role_masked`.
    """
    if not isinstance(role_arn, str):
        return None
    match = _ROLE_ARN_RE.match(role_arn.strip())
    return match.group("name") if match else None


@dataclass(frozen=True)
class ExecutionRoleReading:
    """What one agent's role read established. Frozen - shared by value between rows."""

    source: str
    live: bool
    role_arn: Optional[str] = None
    role_name: Optional[str] = None
    note: Optional[str] = None
    error_code: Optional[str] = None

    @property
    def measured(self) -> bool:
        """True when the read COMPLETED, whatever it found. Mirrors `live`, derived."""
        return self.source in ROLE_MEASURED_SOURCES


def classify_execution_role_arn(role_arn: Optional[str], *, api: str) -> ExecutionRoleReading:
    """Turn a SUCCESSFUL describe's role field into a reading. `live=True` either way.

    Call this ONLY when the describe call returned. A failed call must go through
    `role_read_failure` instead: passing None here for a read that did not happen is the
    exact conflation this module exists to prevent, and it would publish `role-absent` -
    a measured fact about the resource - over a permission error.

    A value that is present but not a role ARN lands on ROLE_ABSENT with a note rather
    than on a fifth state, because the consequence is identical (there is no role to read
    permissions from) and the note names the shape. It is never coerced: an execution
    role is the write target of the kill switch, and guessing one is how a Deny lands on
    a role nobody chose.
    """
    if role_arn is None or not str(role_arn).strip():
        return ExecutionRoleReading(
            source=ROLE_ABSENT,
            live=True,
            note=(
                f"{api} answered and returned no execution role for this agent, so it has "
                "none - a measured absence. There is no role whose permissions could be "
                "read and nothing for the kill switch to write to."
            ),
        )
    name = role_name_from_arn(role_arn)
    if name is None:
        return ExecutionRoleReading(
            source=ROLE_ABSENT,
            live=True,
            note=(
                f"{api} returned an execution-role value that is not an IAM role ARN, so "
                "no role name could be derived from it. The value is NOT guessed at - it "
                "is quoted nowhere here either, because a malformed ARN can still carry "
                "an account id."
            ),
        )
    return ExecutionRoleReading(
        source=ROLE_PRESENT, live=True, role_arn=str(role_arn).strip(), role_name=name
    )


def role_read_failure(
    error_code: Optional[str], api: str, *, denied: bool
) -> ExecutionRoleReading:
    """The reading for a role read that FAILED. Always `live=False`.

    `denied` is REQUIRED and keyword-only - never inferred from `error_code` - so the
    platform keeps ONE denial set (`core/aws_paging.DENIAL_CODES`) instead of a second
    copy here that can drift. Keyword-only so it can never slide into the `api` slot.

    `error_code` is a CONTRACTUAL AWS code, never an exception message. An AccessDenied
    message quotes the caller's own assumed-role ARN verbatim, which carries the
    12-digit account id, and there is no masking middleware behind these fields.
    """
    code = (error_code or "").strip() or None
    if denied:
        return ExecutionRoleReading(
            source=ROLE_DENIED,
            live=False,
            error_code=code,
            note=(
                f"{code or 'A denial'} on {api}, so this agent's execution role is "
                "UNKNOWN, not absent. Grant the read to measure it; until then this agent "
                "is excluded from any role-based count rather than counted as having no "
                "role."
            ),
        )
    if code in ROLE_NOT_FOUND_CODES:
        return ExecutionRoleReading(
            source=ROLE_NOT_FOUND,
            live=False,
            error_code=code,
            note=(
                f"The resource was gone by the time {api} ran ({code}) - it was deleted "
                "between the inventory listing and the describe, so its execution role is "
                "unknown rather than absent."
            ),
        )
    return ExecutionRoleReading(
        source=ROLE_ERROR,
        live=False,
        error_code=code,
        note=(
            f"{code or 'An unidentified error'} on {api}, so this agent's execution role "
            "could not be established. Unknown, not absent."
        ),
    )


def role_not_read(reason: str) -> ExecutionRoleReading:
    """The reading for an agent whose role read was never attempted."""
    return ExecutionRoleReading(source=ROLE_NOT_READ, live=False, note=reason)

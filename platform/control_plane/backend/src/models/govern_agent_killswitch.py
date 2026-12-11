"""Agent kill switch — models.

WHY THIS EXISTS SEPARATELY FROM core/harness_killswitch.py
----------------------------------------------------------
That module's kill switch suppresses the read-only harness-DISCOVERY endpoint. It stops
no agent, and it was being credited with satisfying five priority="critical" controls
that require the ability to stop an AI system until those mappings were removed. This is
the control those frameworks actually ask for.

THE OBLIGATION, QUOTED
----------------------
HKMA circular B1/15C Annex A, Principle R.4 "Response and recovery": for material or
higher-risk use cases "a kill switch or equivalent should be built-in to enable prompt
suspension, access revocation and prevention of further actions by the affected model."
Annex C(c) adds that intervention may mean "suspending the agent's access to particular
tools or systems, or activating an emergency stop".

Three limbs, and all three have to be reported separately, because on a Bedrock /
AgentCore estate they are not equally achievable:

  ACCESS REVOCATION      Achievable and strong. An inline Deny policy on the agent's
                         execution role. A role that cannot call Bedrock cannot act,
                         which makes this the limb that also delivers "prevention of
                         further actions" - it binds mid-session, not just on the next
                         invocation. Reversible via DeleteRolePolicy.

  SESSION TERMINATION    Achievable ONLY for session ids the caller already holds.
                         StopRuntimeSession requires `runtimeSessionId` and
                         `agentRuntimeArn`, and AWS exposes no way to enumerate live
                         runtime sessions - bedrock-agentcore ListSessions is the MEMORY
                         session list and requires memoryId + actorId. So "stop all live
                         sessions" is not implementable from the control plane, and this
                         model refuses to imply otherwise: the caller passes the ids it
                         knows, and the response says how many it was given.

  INBOUND BLOCK          NOT implemented. Refusing new invocations at the endpoint would
                         mean DeleteAgentRuntimeEndpoint or an UpdateAgentRuntimeEndpoint
                         that is not cheaply reversible, which is a different risk
                         posture from a reversible deny. Reported as unavailable rather
                         than silently folded into one of the limbs above.

DRY RUN IS THE DEFAULT, AND THAT IS DELIBERATE
----------------------------------------------
`dry_run` defaults to True on the request model, so a caller that forgets the field gets
a plan and not an outage. Arming requires sending `dry_run=false` explicitly. A plan and
a live run return the SAME shape with the same per-limb detail, so what a dry run reports
is exactly what an armed run would attempt - a dry run that cannot drift from the real
path is the only kind worth trusting.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_control_audit import ControlAuditReceipt


class KillSwitchLimb(str, Enum):
    """AVA'S ENGINEERING DECOMPOSITION of containment. NOT the regulator's enumeration.

    CORRECTED 2026-10-28. This docstring read "The three things HKMA R.4.3 asks a kill
    switch to do", which is an INFERENCE presented as a quotation - and the inference is
    wrong. R.4.3 asks that a kill switch "enable prompt suspension, access revocation and
    prevention of further actions by the affected model", and "prompt" there is an
    ADJECTIVE meaning immediate, not an LLM prompt. Confirmed three ways in the primary
    text: the lead-in reads "contain, suspend, or even decommission a given A.I. use
    case"; the sibling limb says "respond rapidly"; and the word "session" appears nowhere
    in the circular, Annex A or Annex C.

    WHY THE WRONG READING MATTERED IN BOTH DIRECTIONS. It made the three members below
    look like a checklist handed down by the regulator, on which this estate scores 1 of 3
    - understating what is actually proven, because the role Deny binds mid-session and so
    also delivers prevention-of-further-Bedrock-actions. And it made SESSION_TERMINATION
    look like a regulatory requirement AVA fails, when AWS exposes no way to enumerate live
    runtime sessions and the regulator never asked for one.

    So these are AVA's own limbs, and the honest residual gap is narrower and more useful
    than "1 of 3": the agent stays INVOCABLE; the deny list is five literal Bedrock actions
    plus bedrock-agentcore:*, leaving InvokeFlow, InvokeInlineAgent, RetrieveAndGenerate and
    InvokeModelWithBidirectionalStream outside it; and any non-Bedrock action the execution
    role retains still executes. HKMA-R-4.3's verdict is built on that statement rather
    than on a limb count - see core/hkma_art_verdicts.KILLSWITCH_SCOPE_NOTE.

    The mapping each limb DOES serve, stated as the inference it is:
      ACCESS_REVOCATION    -> the "access revocation" words, directly. Proven live.
      SESSION_TERMINATION  -> AVA's own limb. No session inventory exists to feed it.
      INBOUND_BLOCK        -> AVA's own limb. AWS offers no mechanism;
                              DeleteAgentRuntimeEndpoint is destructive and was declined.
    """

    ACCESS_REVOCATION = "access_revocation"
    SESSION_TERMINATION = "session_termination"
    INBOUND_BLOCK = "inbound_block"


class LimbOutcome(str, Enum):
    """What happened to one limb.

    PLANNED and APPLIED are kept apart from SKIPPED and FAILED so a caller can never read
    a dry run as an enforcement. UNAVAILABLE means the platform offers no mechanism for
    this limb on this agent - a permanent fact about the estate, not a transient error.
    """

    PLANNED = "planned"
    APPLIED = "applied"
    SKIPPED = "skipped"
    FAILED = "failed"
    UNAVAILABLE = "unavailable"


class LimbResult(BaseModel):
    """One limb's plan or outcome, with the concrete AWS call named."""

    limb: KillSwitchLimb
    outcome: LimbOutcome
    detail: str = Field(
        ...,
        description=(
            "What was or would be done, naming the AWS API and target. Required: an "
            "operator arming a kill switch needs to know exactly which role is about to "
            "be denied, not that 'revocation was applied'."
        ),
    )
    aws_api: Optional[str] = Field(
        None, description="The API this limb calls, e.g. iam:PutRolePolicy."
    )
    target: Optional[str] = Field(
        None,
        description=(
            "The resource acted on, as a MASKED ARN tail (core.security_utils.mask_arn). "
            "Never a full ARN: the repo's masking rule covers API responses as well as "
            "committed files, and an execution-role ARN carries the account id. The tail "
            "is the part an operator needs to identify the role."
        ),
    )
    error_code: Optional[str] = Field(
        None, description="Set only on FAILED. The AWS error code, not the message."
    )


class AgentKillSwitchRequest(BaseModel):
    """Arm or plan the kill switch for one agent."""

    reason: str = Field(
        ...,
        min_length=8,
        max_length=500,
        description=(
            "Why the switch is being armed. Required and non-trivial: this is the audit "
            "record HKMA R.4's 'auditable records' expects, and an optional reason field "
            "produces an audit trail of blanks."
        ),
    )
    dry_run: bool = Field(
        True,
        description=(
            "True (default) plans without calling AWS. Must be set to false EXPLICITLY "
            "to arm. The default is safe so that a malformed or forgetful caller cannot "
            "cause an outage."
        ),
    )
    runtime_session_ids: List[str] = Field(
        default_factory=list,
        description=(
            "Session ids to terminate. Supplied by the caller because AWS exposes no "
            "enumeration of live runtime sessions - see this module's docstring. An empty "
            "list means the session-termination limb is SKIPPED, and the response says "
            "so rather than implying no sessions were running."
        ),
    )


class AgentKillSwitchResponse(BaseModel):
    """The plan, or what was actually done."""

    agent_id: str
    agent_name: Optional[str] = None
    platform: Optional[str] = Field(
        None, description="bedrock-agent | agentcore-runtime"
    )
    dry_run: bool = Field(
        ...,
        description=(
            "Echoed back so a UI can never render a plan as an applied action. When true, "
            "every limb outcome is PLANNED, SKIPPED or UNAVAILABLE - never APPLIED."
        ),
    )
    limbs: List[LimbResult] = Field(default_factory=list)
    armed: bool = Field(
        False,
        description=(
            "True only when at least one limb was APPLIED. False for every dry run, and "
            "false for a live run in which every limb failed or was unavailable - a "
            "partial arm is not an arm, and reporting one would be the worst outcome "
            "here."
        ),
    )
    reason: str
    requested_by: Optional[str] = Field(
        None,
        description=(
            "The AUTHENTICATED principal, resolved from the verified token, never from a "
            "client-supplied header. The harness kill switch's disabled_by field reads "
            "an x-user-email header and is therefore spoofable; this one is not."
        ),
    )
    at: datetime = Field(default_factory=datetime.utcnow)
    note: Optional[str] = Field(
        None,
        description="Caveats that apply to the whole operation, including what it cannot do.",
    )
    audit: Optional[ControlAuditReceipt] = Field(
        None,
        description=(
            "Whether the durable audit record of this action reached DynamoDB. None on a "
            "dry run, which is not a control action and is not recorded. `live=False` "
            "means the record is in memory only and dies with the container - the action "
            "still happened. See models/govern_control_audit.py for why this is on the "
            "response rather than only in a log."
        ),
    )


class AgentKillSwitchState(BaseModel):
    """Whether a kill switch is currently armed for an agent, read from AWS."""

    agent_id: str
    armed: Optional[bool] = Field(
        None,
        description=(
            "True when the deny policy is present on the execution role, False when it "
            "is confirmed absent, None when the role could not be read. None is not "
            "False: an unreadable role means the state is unknown, and reporting 'not "
            "armed' from an IAM denial would be a false all-clear."
        ),
    )
    role_arn: Optional[str] = None
    policy_name: Optional[str] = None
    live: bool = Field(
        False, description="True only when IAM was actually read."
    )
    source: str = "unavailable"
    note: Optional[str] = None

"""Fleet controls — models. What the cards on `EmergencyControls.tsx` CAN do.

WHY THIS FILE EXISTS
--------------------
`EmergencyControls.tsx` offered eleven fleet actions and called ZERO endpoints:
`executeAction` awaited a `setTimeout` and set local state. An operator clicked "Kill All
Agents", saw a success state, and nothing happened. A control that appears to grant
protection and does not is the worst defect class in this codebase.

The fix is NOT "wire all of them". Some have a genuine, reversible AWS mechanism and some
do not, and pretending otherwise would reproduce the original defect with a network call in
the middle. So `Achievability` is a first-class field on every row: the catalog states, per
action, whether AWS offers the mechanism at all, and when it does not the UI renders WHY
rather than greying out a button with no reason.

No count of the achievable set appears in this docstring on purpose. It was "four of
eleven" here, in `FleetActionId`'s docstring, in the service's catalog note, in two prose
paragraphs of `EmergencyControls.tsx` and in two test assertions - six restatements of one
number, which is how the next author ends up correcting a tally instead of the fact behind
it. `FleetActionCatalogResponse` carries `achievable_count` and `total`, both derived from
the rows, and every surface reads those.

THE FOUR THAT ARE REAL, AND THE MECHANISM EACH USES
---------------------------------------------------
  KILL (fleet)        iam:PutRolePolicy inline Deny on every execution role in the fleet,
                      via the EXISTING `GovernAgentKillSwitchService`. Undo:
                      iam:DeleteRolePolicy.
  RESTRICT_ROLE       The same mechanism scoped to ONE role, reached through one agent id.
  LOG_ONLY            bedrock-agentcore:UpdatePolicy with `enforcementMode=LOG_ONLY` on
                      each Cedar policy in the engine. Undo: the same call with the mode
                      this service RECORDED before changing it.
  PATTERN_MATCH       bedrock:CreateGuardrailVersion to snapshot, then
                      bedrock:UpdateGuardrail adding one named regex to
                      `sensitiveInformationPolicyConfig`. Undo: UpdateGuardrail with that
                      one regex removed.

A CORRECTION TO THE OBVIOUS GUESS ABOUT LOG_ONLY
------------------------------------------------
`UpdatePolicyEngine` does NOT carry `enforcementMode`. Verified against botocore 1.43.108:
its entire input shape is `{policyEngineId, description}`. `enforcementMode` (enum
`ACTIVE | LOG_ONLY`) is a member of `UpdatePolicy`, i.e. it is a PER-POLICY field, not an
engine-level switch. There is also a THIRD, different LOG_ONLY in this estate - the
gateway's `policyEngineConfiguration.mode` (`ENFORCE | LOG_ONLY`), written by
`api/routes/policies.py::set_gateway_mode` through `UpdateGateway`. Three spellings of one
word, on three resources, and only the middle one is what this action sets. Naming them
apart here because picking the wrong one produces a 200 that changes nothing.

ROLES ARE SHARED, AND THAT IS WHY `BlastRadius` IS NOT OPTIONAL
---------------------------------------------------------------
Roles are SHARED BY DEFAULT, because the AgentCore SDK reuses one role per workspace. So
"kill one agent" is not what it looks like, and every response carries the role-level
blast radius; a per-agent action refuses a live run until the caller has acknowledged the
co-occupants it listed.

THE OCCUPANCY HISTOGRAM IS NOT WRITTEN DOWN HERE, AND THAT IS THE FIX. It used to be, as
"38 agents on 18 roles, 13 on one of them", measured 2026-10-23 - and that sentence
reached SIX files. The role-isolation migration then moved twelve agents onto per-agent
`AvaAgentRuntime-*` roles and every one of those six restatements became false in the
same minute, including a rendered string an operator reads
(`services/govern_control_audit_service.py`).

Re-measured 2026-10-29 by this module's author, via `ListAgentRuntimes` paginated to
exhaustion plus one `GetAgentRuntime` per runtime (31 runtimes, 0 errors): 31 AgentCore
runtimes on 27 distinct execution roles, maximum occupancy THREE, and the role that
carried thirteen now carries ONE. Quoted here once, dated, with the method - and nowhere
else. The number an operator acts on comes from `BlastRadius`, computed per request by
the fleet walk, which cannot go stale because it is a measurement rather than a memory.
The shared-role hazard is structural and survives the migration; the number does not.

This is the same invariant `services/govern_inventory_gate_service.py` enforces by making
the ROLE the unit of enforcement; the difference is that the gate REFUSES a shared role
outright whereas a deliberate fleet kill is SUPPOSED to span roles - so here the shared
role is disclosed and acknowledged rather than refused.

TWO THINGS A FLEET-WIDE ACTION HITS THAT THE OPERATOR WILL NOT EXPECT
---------------------------------------------------------------------
Surfaced in the plan rather than special-cased, because a control that quietly exempts
things is a control whose blast radius nobody can state:

  1. `AmazonBedrockAgentCoreHarnessDefaultServiceRole-*` is a DEFAULT service role. It has
     one occupant today (`harness_harness_678zx`), but any future harness deployment lands
     on it, so a Deny written there is a trap for an agent that does not exist yet.
  2. Three of the fleet are AVA'S OWN MACHINERY. `universal_router` is invoked by
     `demo-up.sh --traces`; `ava_strands_eval` and `harness_harness_678zx` are eval/test
     infrastructure. A fleet-wide kill breaks AVA's own demo path, and two of those three
     share the 13-agent role, so they cannot be avoided by skipping a role either.

DRY RUN IS THE DEFAULT, AND THE PLAN IS THE SAME CODE PATH
----------------------------------------------------------
`dry_run` defaults to True on every request model, and `reason` is required at
`min_length=8` - an optional reason field produces an audit trail of blanks. A plan and a
live run walk the same enumeration and report the same `targets`, so what a dry run names
is what a live run writes to. Same contract as `models/govern_agent_killswitch.py`, for
the same reason: a dry run that can drift from the real path is not worth trusting.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_control_audit import ControlAuditReceipt


class FleetActionId(str, Enum):
    """THE ACTION SET. This enum, not the frontend, decides which cards exist.

    Kept byte-identical to the frontend's `ACTION_PRESENTATION` keys so the catalog can be
    joined to the cards it describes without a translation table - a mapping layer between
    "the action the UI shows" and "the action the backend assessed" is exactly where an
    unachievable action would acquire a reassuring verdict.

    DO NOT COUNT THESE IN PROSE. Every statement of "the eleven actions" in this repo
    became wrong the moment a twelfth was added, and three such statements had to be
    corrected when `harden-runtime` and `network-quarantine` landed on 2026-10-29. Derive
    the count with `len(list(FleetActionId))`; the parity gate
    (`tests/test_fleet_action_catalog_parity.py` and its frontend half) does exactly that,
    in both languages, so a new member cannot be added to one side alone.
    """

    KILL = "kill"
    THROTTLE = "throttle"
    LOG_ONLY = "logonly"
    RESTART = "restart"
    BLOCK_ACCOUNT = "block-account"
    RESTRICT_ROLE = "restrict-role"
    SCOPE_AUTH = "scope-auth"
    REQUIRE_FIELDS = "require-fields"
    PATTERN_MATCH = "pattern-match"
    AGENT_FEDERATION = "agent-federation"
    CROSS_ACCOUNT = "cross-account"
    #: Added 2026-10-29. Both are AgentCore mechanics that existed with no UI at all:
    #: `UpdateAgentRuntime`'s per-runtime hardening knobs, and `networkMode=VPC`. They are
    #: in the catalog so the surface STATES they exist and what each still needs, rather
    #: than omitting them - a capability nobody renders is indistinguishable from one AWS
    #: does not have, and the 0-of-31-runtimes-with-an-authorizer finding is only legible
    #: next to a row that says an authorizer is settable.
    HARDEN_RUNTIME = "harden-runtime"
    NETWORK_QUARANTINE = "network-quarantine"


class Achievability(str, Enum):
    """Whether AWS offers a mechanism for this action AS LABELLED.

    NOT_ACHIEVABLE is a statement about the AWS API surface, not about this deployment's
    permissions and not about a feature nobody has got round to. It is paired with a
    required `missing` string naming the specific API that does not exist or the specific
    identifier that cannot be enumerated, so the UI never has to render a disabled button
    with no reason attached.

    AUTHORING_ONLY is the honest middle, and it is NOT limited to Cedar. The write exists
    and AWS will accept the call, but the action cannot be performed as a ONE-CLICK FLEET
    CONTROL because an input only the operator holds is missing, and guessing it produces
    something worse than inaction. Three distinct flavours are in this bucket, and each
    row's `missing` says which one it is:

      * an input VALUE nobody can derive - a Cedar field name, an agent ARN, a trusted
        account id, a requests-per-second ceiling;
      * a prerequisite RESOURCE that does not exist on this estate - `network-quarantine`
        needs an egress-denied security group, and there is none (see the measurement in
        `services/govern_fleet_actions_service.py`);
      * a SCOPE mismatch, where the mechanism is real but governs something narrower than
        the card's name implies - `throttle` rate-limits GATEWAY tool calls and cannot
        touch `InvokeAgentRuntime` at all.

    Cedar-shaped rows point at the existing `/api/v1/policies` CRUD surface rather than
    growing a second, worse policy editor. The others name the AWS call and the input it
    still needs.
    """

    ACHIEVABLE = "achievable"
    AUTHORING_ONLY = "authoring_only"
    NOT_ACHIEVABLE = "not_achievable"


class ActionOutcome(str, Enum):
    """What happened to the action as a whole.

    PLANNED and APPLIED are kept apart so a caller can never read a dry run as an
    enforcement, matching `LimbOutcome` in models/govern_agent_killswitch.py. PARTIAL is
    its own value rather than being folded into APPLIED: an action that changed four of
    eighteen roles has NOT contained the fleet, and "applied" is the reading that gets an
    operator to stop looking.

    REFUSED means a precondition failed - an incomplete fleet walk, an unacknowledged
    blast radius - and NOTHING was attempted. It is not a finding about the estate.

    NO_CHANGE is for a live run in which every target was ALREADY in the requested state.
    It is deliberately not APPLIED: this call changed nothing, and an operator who reads
    "applied" stops checking. It is equally not FAILED - the desired end state does hold,
    it just was not this call that produced it, which matters when the reason it holds is
    that the request named the wrong resource.
    """

    PLANNED = "planned"
    APPLIED = "applied"
    PARTIAL = "partial"
    NO_CHANGE = "no_change"
    FAILED = "failed"
    UNAVAILABLE = "unavailable"
    REFUSED = "refused"


class TargetOutcome(str, Enum):
    """Per-resource result. Same vocabulary as ActionOutcome minus the whole-action ones."""

    PLANNED = "planned"
    APPLIED = "applied"
    FAILED = "failed"
    SKIPPED = "skipped"


class RoleCoOccupant(BaseModel):
    """Another agent sharing the execution role an action is about to write to.

    Deliberately NOT reusing `models/govern_inventory_gate.RoleOccupant`: that model
    carries an `InventoryMembership`, which is a statement about use-case TAGS and has
    nothing to do with whether an agent is in a kill's blast radius. Importing it would
    force this module to invent a membership value for every co-occupant, and an invented
    governance verdict attached to a blast-radius row is worse than no verdict.
    """

    agent_id: str
    name: str
    platform: str = Field(..., description="agentcore-runtime | bedrock-agent")
    is_ava_machinery: bool = Field(
        False,
        description=(
            "True for agents that are AVA's own eval/demo infrastructure "
            "(`universal_router`, `ava_strands_eval`, `harness_harness_*`). Flagged rather "
            "than exempted: two of the three share the 13-agent role, so they cannot be "
            "skipped without skipping ten governed agents with them."
        ),
    )


class ActionTarget(BaseModel):
    """One resource an action would touch, or did.

    `identifier` is MASKED (core.security_utils.mask_arn) for anything ARN-shaped. An
    execution-role ARN carries the account id and this model reaches an API response, which
    the repo's masking rule covers as well as committed files. A role NAME is not masked -
    it carries no account id, and it is the string an operator needs to find the role in
    the console.
    """

    kind: str = Field(
        ...,
        description="execution-role | cedar-policy | guardrail | policy-engine | gateway",
    )
    identifier: str
    aws_api: str = Field(..., description="The exact operation, e.g. iam:PutRolePolicy.")
    outcome: TargetOutcome
    detail: str = Field(
        ...,
        description=(
            "What was or would be done to THIS resource. Required: an operator reading a "
            "blast radius needs the specific role about to be denied, not a count."
        ),
    )
    error_code: Optional[str] = Field(
        None, description="Set only on FAILED. The AWS error code, never the message."
    )
    co_occupants: List[RoleCoOccupant] = Field(
        default_factory=list,
        description=(
            "Every OTHER agent on this execution role. Non-empty is the normal case on a "
            "real estate, not an edge case - see this module's docstring."
        ),
    )
    prior_value: Optional[str] = Field(
        None,
        description=(
            "The value read BEFORE the write, which is what makes the undo exact rather "
            "than a guess at a default. For LOG_ONLY this is the policy's previous "
            "`enforcementMode`; for a guardrail edit it is the snapshot version number "
            "CreateGuardrailVersion returned. None on a dry run that could not read it."
        ),
    )


class BlastRadius(BaseModel):
    """How many agents an action actually reaches, and whether that number is trustworthy.

    `complete=False` is load-bearing. The fleet walk resolves one execution role per agent
    and is bounded by a count cap and a monotonic deadline; when it does not finish, an
    agent whose role is unknown may be sitting on a role about to be denied, so the counts
    below are a FLOOR and no live fleet action is permitted. Every count is Optional for
    the same reason an unmeasured input is excluded rather than zeroed: a failed walk is
    not an estate of zero agents.
    """

    roles: Optional[int] = Field(None, description="Distinct execution roles written to.")
    agents: Optional[int] = Field(
        None, description="Agents denied as a consequence. Always >= the agents NAMED."
    )
    agents_requested: Optional[int] = Field(
        None,
        description=(
            "Agents the caller asked about. The gap between this and `agents` IS the "
            "defect this model exists to show: 1 requested, 13 reached."
        ),
    )
    agent_names: List[str] = Field(default_factory=list)
    ava_machinery: List[str] = Field(
        default_factory=list,
        description="AVA's own eval/demo agents inside the radius. Disclosed, not exempted.",
    )
    default_service_roles: List[str] = Field(
        default_factory=list,
        description=(
            "Roles matching `*DefaultServiceRole*`. A Deny here binds agents that do not "
            "exist yet, so it is a trap for a later deployment rather than a contained "
            "action."
        ),
    )
    complete: bool = Field(
        False,
        description=(
            "True only when EVERY agent in the fleet resolved to an execution role. False "
            "makes the counts a floor and blocks a live run."
        ),
    )
    note: Optional[str] = None


class UndoDescriptor(BaseModel):
    """How to reverse the action. Reversibility is a feature, so this is required.

    `available=False` is only ever correct for something genuinely irreversible, and the
    one such thing in this family is session termination - which is in the NOT_ACHIEVABLE
    set anyway, so nothing this service applies is one-way.
    """

    available: bool
    aws_api: Optional[str] = None
    endpoint: Optional[str] = Field(
        None, description="The AVA route that performs the undo, if there is one."
    )
    detail: str


class FleetActionRequest(BaseModel):
    """Base request. Every action inherits the reason requirement and the safe default."""

    reason: str = Field(
        ...,
        min_length=8,
        max_length=500,
        description=(
            "Why this is being done. Required and non-trivial: this is the audit record, "
            "and an optional reason produces a trail of blanks."
        ),
    )
    dry_run: bool = Field(
        True,
        description=(
            "True (default) plans without any AWS write. Must be set to false EXPLICITLY. "
            "The default is safe so a forgetful caller cannot cause an outage."
        ),
    )


class KillFleetRequest(FleetActionRequest):
    """Deny every execution role in the fleet."""

    acknowledge_blast_radius: bool = Field(
        False,
        description=(
            "Must be true for a live run. Not ceremony: the dry run names every execution "
            "role, every agent on it and every piece of AVA's own machinery it reaches, "
            "and this field is the operator's statement that they read THAT list - the "
            "measured one, not a remembered count. A live run without it is REFUSED, not "
            "silently narrowed."
        ),
    )


class RestrictRoleRequest(FleetActionRequest):
    """Deny ONE execution role, reached through one agent id."""

    agent_id: str = Field(
        ...,
        min_length=1,
        description=(
            "Prefixed (`agentcore-<id>` / `bedrock-<id>`) or bare. The role is resolved "
            "from it, and the role - not the agent - is what gets written to."
        ),
    )
    acknowledge_co_occupants: bool = Field(
        False,
        description=(
            "Must be true for a live run WHEN the resolved role has other occupants. "
            "Naming one agent on a shared role denies every occupant of it, so an "
            "unacknowledged live run there is refused with the full occupant list "
            "attached. The occupant list is measured per request; no count is asserted "
            "here, because the one that used to be (13) was made false by the "
            "role-isolation migration."
        ),
    )


class LogOnlyRequest(FleetActionRequest):
    """Move the Cedar policies in a policy engine between ACTIVE and LOG_ONLY."""

    mode: str = Field(
        "LOG_ONLY",
        description=(
            "LOG_ONLY | ACTIVE. The AWS enum, uppercase, validated by the service rather "
            "than by a Literal so an unknown value produces a stated refusal instead of a "
            "422 a UI has to guess at. ACTIVE is how this action is undone."
        ),
    )
    policy_engine_id: Optional[str] = Field(
        None,
        description=(
            "Narrow to one engine. Omit for every engine in the governed region. Narrowing "
            "only ever REDUCES the target set."
        ),
    )


class PatternFilterRequest(FleetActionRequest):
    """Add one named regex to a guardrail's sensitive-information policy."""

    guardrail_id: str = Field(..., min_length=1)
    pattern: str = Field(
        ...,
        min_length=1,
        max_length=500,
        description="The regex, passed to AWS verbatim. AWS validates it, not this model.",
    )
    pattern_name: str = Field(
        "AvaFleetInputPatternFilter",
        min_length=1,
        max_length=100,
        description=(
            "Fixed and AVA-prefixed by default so the entry is unmistakably ours, "
            "greppable in the console, and idempotent - re-running replaces rather than "
            "accumulating. Same reasoning as KILLSWITCH_POLICY_NAME."
        ),
    )
    action: str = Field(
        "BLOCK",
        description="BLOCK | ANONYMIZE. Validated by the service against the live enum.",
    )


class FleetActionResponse(BaseModel):
    """The plan, or what was actually done. One shape for every action in the catalog.

    A NOT_ACHIEVABLE action returns this too, with `outcome=UNAVAILABLE` and `missing`
    populated - it does not 404 and it does not 400. The UI has to render something for
    every card, and an action that cannot be performed must say what is absent rather than
    disappearing or reporting a success it did not have.
    """

    action: FleetActionId
    label: str
    achievable: Achievability
    dry_run: bool = Field(
        ...,
        description=(
            "Echoed back so a UI cannot render a plan as an applied action. When true, no "
            "target outcome is ever APPLIED."
        ),
    )
    outcome: ActionOutcome
    aws_operations: List[str] = Field(
        default_factory=list,
        description="Every AWS operation this action calls, so an auditor can re-derive it.",
    )
    targets: List[ActionTarget] = Field(default_factory=list)
    blast_radius: Optional[BlastRadius] = None
    undo: UndoDescriptor
    missing: Optional[str] = Field(
        None,
        description=(
            "Required when `achievable` is not ACHIEVABLE: the specific AWS API that does "
            "not exist, or the specific identifier that cannot be enumerated. This is the "
            "string the UI renders in place of a disabled button."
        ),
    )
    refusal_reason: Optional[str] = Field(
        None,
        description=(
            "Why a precondition stopped the action. Set only with outcome=REFUSED, and it "
            "is never a finding about the estate - nothing was attempted."
        ),
    )
    reason: str
    requested_by: Optional[str] = Field(
        None,
        description=(
            "The AUTHENTICATED principal from `core.rbac.authenticated_principal`, which "
            "reads the verified token and stamps a dev-auth value `(unverified)`. Never "
            "a raw client-supplied header."
        ),
    )
    at: datetime = Field(default_factory=datetime.utcnow)
    region: Optional[str] = None
    note: Optional[str] = None
    audit: Optional[ControlAuditReceipt] = Field(
        None,
        description=(
            "Whether the durable audit record of this action reached DynamoDB. None on a "
            "dry run, which changes nothing and is not recorded. `live=False` means the "
            "record is in memory only and dies with the container - the action still "
            "happened. See models/govern_control_audit.py."
        ),
    )


class FleetActionCatalogRow(BaseModel):
    """One action's assessment, with no live AWS read required.

    The UI fetches the catalog to decide which cards are live, so this is the single place
    that decides an action's achievability. A second copy of that judgement in the frontend
    is how a card that cannot act acquires an Execute button.
    """

    action: FleetActionId
    label: str
    achievable: Achievability
    mechanism: Optional[str] = Field(
        None, description="The AWS operation chain, e.g. 'iam:PutRolePolicy'."
    )
    undo: Optional[str] = None
    missing: Optional[str] = Field(
        None, description="Required unless ACHIEVABLE. What is absent, specifically."
    )
    alternative: Optional[str] = Field(
        None, description="Where the capability DOES exist, when it exists elsewhere."
    )
    requires_admin: bool = True


class FleetActionCatalogResponse(BaseModel):
    rows: List[FleetActionCatalogRow]
    achievable_count: int
    total: int
    note: Optional[str] = None

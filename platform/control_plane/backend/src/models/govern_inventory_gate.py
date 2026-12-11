"""The AI-inventory gate — models.

THE OBLIGATION, QUOTED
----------------------
HKMA circular B1/15C, "Responsible Adoption of Artificial Intelligence" (15 Oct 2026).
The obligation itself is in ANNEX A, Principle 3, not in the covering circular, and its
words are:

  "Maintain an up-to-date inventory of A.I. use cases approved for deployment within
   the institution, and restrict the use of solutions not covered in the inventory."

That is ONE sentence carrying TWO controls, which is the whole reason this module exists:

  1. maintain the inventory - of use cases APPROVED FOR DEPLOYMENT, which is narrower
     than "every use case running"
  2. restrict the use of solutions NOT COVERED by it

CORRECTED 2026-10-28, and the correction is the point. This block previously titled
B1/15C "Risk Management Considerations on the Use of Artificial Intelligence" - a
different HKMA publication - and presented two short paraphrases as quotations under a
banner reading QUOTED, while attributing an Annex A obligation to the circular. Same
defect class as the SR 26-2 episode, caught before any of it reached a rendered string.

AVA has always done (1): `ava:use-case-id` on the resource is the join key, and
`/govern/fleet/summary` and `/govern/agentcore/agents` both report who carries it. (2)
was only ever OBSERVED - a count of untagged agents on a dashboard is a finding, not a
restriction. This module is the mechanism for (2), and it is the first Govern surface
that can deny an agent for a GOVERNANCE reason rather than a security incident.

THREE STATES, NEVER TWO
-----------------------
The entire safety argument rests on this. An agent is in exactly one of:

  IN_INVENTORY      Its tags were READ and carry a valid `uc-` id. Compliant.
  MEASURED_ABSENCE  Its tags were READ and carry no usable id. This is the finding, and
                    the ONLY state the gate will ever act on.
  UNREADABLE        Its tags were NOT read - denied, errored, never queried, or the
                    inventory API exposed no ARN to read them on. Attribution is
                    UNKNOWN.

A two-state model collapses UNREADABLE into MEASURED_ABSENCE, and that collapse is a
production outage waiting to happen. Measured on the reference account 2026-10-23: the
7 classic Bedrock agents read as UNREADABLE because `bedrock-agent:ListAgents`
summaries carry no resource ARN, so the discovery path has nothing to call
ListTagsForResource on. All 7 nevertheless carry a perfectly valid `ava:use-case-id` -
verified directly, and the fleet service reaches them by paying an extra `GetAgent` call
whose full response DOES include `agentArn`. A two-state gate would therefore have
denied the execution roles of five production SOC agents, a governance-platform agent
and a DDQ agent because of a limitation in OUR reader. "We could not read your tag" is
not "you are not in the inventory".

ROLE SHARING IS THE SECOND, LARGER TRAP
---------------------------------------
Enforcement acts on an execution ROLE, not on an agent, because that is the only
reversible lever AWS offers (see services/govern_agent_killswitch_service.py). The kill
switch's own docstring says it "is scoped to one role, so arming one agent does not
touch another" - and on a real AgentCore estate THAT IS FALSE, because the AgentCore SDK
reuses one `AmazonBedrockAgentCoreSDKRuntime-<region>-<hash>` role across every runtime
deployed from the same workspace.

Measured on the reference account: 38 agents share just 18 distinct execution roles, and
the 8 agents in MEASURED_ABSENCE sit on 5 roles, two of which are shared with 11 agents
that ARE in the inventory:

  AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0   13 agents
      3 absent (ava_strands_eval, financial_research_specialist, universal_router)
      10 IN the inventory, all tagged uc-1c17682f77 (the compliance-specialist fleet)
  AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c    3 agents
      2 absent (customer_care_teammate, customer_simulator)
      1 IN the inventory (trust_stack_assessment)

So the naive implementation of this control - "deny the execution role of every agent
not in the inventory" - would have denied 19 agents to restrict 8, and 11 of the 19 are
registered and compliant. A 138% over-enforcement, invisible to any test that reasons
about agents rather than roles.

Hence the exclusivity rule, which is the load-bearing invariant of this module:

    A role is enforceable ONLY IF every agent resolved to it is a MEASURED_ABSENCE,
    AND every agent in the fleet had its role resolved.

The second clause is not belt-and-braces, it is necessary: an agent whose role could not
be resolved might be sitting on the very role about to be denied, so an incomplete role
walk cannot prove exclusivity for ANY role.

DRY RUN IS THE DEFAULT
----------------------
`dry_run` defaults to True on the request model, so a caller that forgets the field gets
a plan and not an outage, matching AgentKillSwitchRequest. The plan enumerates the exact
role names that would be denied and the exact agents that would stop working, so the
blast radius is readable before anything is committed.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_agent_killswitch import LimbResult
from models.govern_control_audit import ControlAuditReceipt


class InventoryMembership(str, Enum):
    """Whether an agent is in the AI use-case inventory. See the module docstring.

    The string values are hyphenated rather than snake_cased to match the
    `scope_source` vocabulary in models/govern_agentcore.py, which these are derived
    from.
    """

    IN_INVENTORY = "in-inventory"
    MEASURED_ABSENCE = "measured-absence"
    UNREADABLE = "unreadable"


class EnforcementVerdict(str, Enum):
    """Why one agent is or is not in the enforce set.

    Every non-enforceable verdict names its own cause. A single "excluded" value would
    merge the two exclusions that must never be confused - an agent that is compliant
    and an agent we could not assess - and that merge is the defect this module exists
    to prevent.
    """

    #: Measured absence, on a role occupied by nothing else. The only actionable verdict.
    ENFORCEABLE = "enforceable"
    #: Carries a valid use-case id. Compliant; nothing to enforce.
    EXCLUDED_IN_INVENTORY = "excluded-in-inventory"
    #: THE SAFETY INVARIANT. Tags unread, so absence was never established.
    EXCLUDED_TAG_UNREADABLE = "excluded-tag-unreadable"
    #: Measured absence, but its execution role is shared with an agent that is not.
    BLOCKED_SHARED_ROLE = "blocked-shared-role"
    #: Measured absence, but this agent's own execution role could not be resolved.
    BLOCKED_ROLE_UNRESOLVED = "blocked-role-unresolved"
    #: Measured absence on an apparently exclusive role, but the fleet-wide role walk
    #: did not complete, so no role's exclusivity can be proven.
    BLOCKED_EXCLUSIVITY_UNPROVEN = "blocked-exclusivity-unproven"


class RoleOccupant(BaseModel):
    """One agent sharing an execution role with an enforcement candidate."""

    agent_id: str
    name: str
    membership: InventoryMembership
    use_case_id: Optional[str] = Field(
        None, description="The `uc-` id when this occupant is in the inventory."
    )


class ExecutionRoleGroup(BaseModel):
    """One execution role and every fleet agent resolved to it.

    The unit of enforcement. Grouped by role NAME rather than ARN because the role name
    is what `iam:PutRolePolicy` actually writes to, so it is the true blast-radius key -
    two agents whose role ARNs differ only by IAM path would still be one write target.
    """

    role_name: Optional[str] = Field(
        None,
        description=(
            "The IAM role name PutRolePolicy would target. Not an ARN: a role ARN "
            "carries the account id, and the repo's masking rule covers API responses "
            "as well as committed files."
        ),
    )
    role_arn_masked: Optional[str] = Field(
        None, description="Masked ARN tail (core.security_utils.mask_arn), for display."
    )
    occupants: List[RoleOccupant] = Field(default_factory=list)
    absent_count: int = Field(
        0, description="Occupants in MEASURED_ABSENCE - the agents enforcement targets."
    )
    collateral_count: int = Field(
        0,
        description=(
            "Occupants NOT in MEASURED_ABSENCE. Any value above zero makes this role "
            "un-enforceable: denying it would stop an agent the gate has no finding "
            "against."
        ),
    )
    exclusive: bool = Field(
        False,
        description=(
            "True only when every occupant is a measured absence. The enforceability "
            "test, modulo the fleet-wide completeness of the role walk."
        ),
    )


class InventoryGateAgent(BaseModel):
    """One agent's inventory membership — the per-agent field no endpoint exposed.

    `/fleet/inventory` is a model/provider rollup with no agent rows; `/fleet/exceptions`
    returns every agent but carries no use-case field; and the only in-inventory figure
    anywhere existed ONLY inside the `source` prose string of `/fleet/summary`. So nothing
    could answer "which agents, by name, are outside the inventory?" - which is the
    question any restriction of them has to start from.

    THE ARGUMENT ABOVE IS UNCHANGED; ONE WORD IN IT WAS WITHDRAWN. This sentence used to
    call that prose string "the authoritative 30-of-38 figure", and the figure has since
    stopped being either. RE-MEASURED 2026-11-29 in us-east-1 by paginating
    `bedrock-agentcore-control:ListAgentRuntimes` and calling `ListTagsForResource` on
    every runtime: 55 runtimes, 0 carrying `ava:use-case-id`, and 0 tag reads denied or
    errored - a MEASURED ZERO rather than a gap in the read, so the count is not a floor.
    The 30-of-38 reading was real when taken (2026-11-24: 23 of 31 AgentCore runtimes plus
    7 of 7 classic Bedrock agents); the runtimes were recreated between the two reads, and
    no cause beyond that is asserted here.

    WHY THE PARAGRAPH IS STILL WORTH READING, AND WHY THE FIGURE WAS NOT SIMPLY DELETED.
    The defect this model closes was never the VALUE of that figure - it was that the
    figure lived in a prose string and no endpoint exposed a PER-AGENT field. That is
    still true, and a 0-of-55 estate makes it bite harder rather than less: "every agent
    is outside the inventory" is exactly the reading from which an operator most needs
    agent NAMES, and a rollup still cannot supply them.
    """

    agent_id: str = Field(
        ...,
        description=(
            "The PREFIXED id (`agentcore-<id>` / `bedrock-<id>`) the kill-switch and "
            "fleet surfaces use, so this row can be passed straight to the enforce "
            "endpoint and to /govern/agent-killswitch without re-deriving a platform."
        ),
    )
    name: str
    platform: str = Field(..., description="bedrock-agent | agentcore-runtime")
    status: Optional[str] = None
    membership: InventoryMembership
    use_case_id: Optional[str] = Field(
        None,
        description=(
            "The registered `uc-` id, populated ONLY for IN_INVENTORY. Null for the "
            "other two states, which is why `membership` and not this field is the "
            "thing to branch on: null here means two different facts."
        ),
    )
    scope_source: str = Field(
        ...,
        description=(
            "The underlying `scope_source` from /govern/agentcore/agents "
            "(tags-present | tags-absent | tags-no-arn | tags-denied | ...), carried "
            "through verbatim so this row and that one can be reconciled."
        ),
    )
    scope_note: Optional[str] = Field(
        None, description="Why attribution is absent or unknown, naming the concrete cause."
    )
    execution_role_name: Optional[str] = Field(
        None,
        description=(
            "The execution role enforcement would target. None when unresolved OR when "
            "resolution was not attempted - `execution_role_source` distinguishes them. "
            "No Govern endpoint exposed this before; enforcement needs it, and so does "
            "any operator judging blast radius."
        ),
    )
    execution_role_masked: Optional[str] = Field(
        None, description="Masked role ARN tail for display. Never a full ARN."
    )
    execution_role_source: str = Field(
        "not-resolved",
        description=(
            "resolved | not-resolved | error:<AwsCode>. An error code, never an AWS "
            "error message: an AccessDenied quotes the caller's own role ARN, which "
            "contains the account id."
        ),
    )
    verdict: EnforcementVerdict
    verdict_detail: str = Field(
        ...,
        description=(
            "Why this agent received that verdict, in operator-readable prose naming "
            "the collateral agents where a shared role is the cause."
        ),
    )
    shares_role_with: List[RoleOccupant] = Field(
        default_factory=list,
        description=(
            "Fleet agents on the same execution role, excluding this one. Non-empty "
            "here is the single most important thing on this row: it means denying this "
            "agent denies those too."
        ),
    )


class InventoryGateStatus(BaseModel):
    """The gate's read-only view: the three-way count, and who is in each bucket.

    `live` is a FLOOR, as everywhere in Govern. Read it beside `scope_measured` /
    `total` and `roles_measured` / `roles_total`: "31 of 38 attributions measured, 38 of
    38 roles resolved" and "38 of 38 measured" are the same boolean and very different
    facts, and only the second permits enforcing on the whole finding.
    """

    total: Optional[int] = Field(
        None, description="Agents discovered. None when the inventory could not be read."
    )
    in_inventory: Optional[int] = Field(
        None,
        description=(
            "Tags read, valid `uc-` id present. None (never 0) when no tag read "
            "happened: a failed read must not be indistinguishable from a measured zero."
        ),
    )
    measured_absence: Optional[int] = Field(
        None,
        description=(
            "Tags read, no usable id. THE FINDING, and the only enforcement candidates. "
            "None when not measured."
        ),
    )
    unreadable: Optional[int] = Field(
        None,
        description=(
            "Tags not read. Attribution UNKNOWN, excluded from enforcement by "
            "invariant. None when not measured."
        ),
    )
    scope_measured: Optional[int] = Field(
        None,
        description="in_inventory + measured_absence. The honest denominator.",
    )
    partitions: bool = Field(
        True,
        description=(
            "Self-check, published rather than merely asserted: "
            "in_inventory + measured_absence + unreadable == total, and "
            "scope_measured + unreadable == total. False means this response is "
            "internally inconsistent and must not be rendered as a measurement."
        ),
    )
    tag_dimension_complete: bool = Field(
        False,
        description=(
            "True only when EVERY agent's attribution was measured (unreadable == 0). "
            "Distinct from `live`: this is the strict claim, `live` is the floor. "
            "Enforcement does NOT require this - requiring it would make the "
            "three-state model pointless, since any one unreadable agent would veto "
            "acting on a fleet of measured findings. It is published so a consumer can "
            "see that the fleet is only partly assessed."
        ),
    )
    enforceable_count: int = Field(
        0,
        description=(
            "Agents the gate would actually act on: measured absences on an exclusively "
            "occupied role. Normally FEWER than `measured_absence`, and the gap is the "
            "role-sharing finding - read `blocked_by_shared_role`."
        ),
    )
    blocked_by_shared_role: int = Field(
        0,
        description=(
            "Measured absences that cannot be enforced because their execution role is "
            "shared with an agent that is in the inventory or unreadable. On the "
            "reference account this is 5 of the 8, across 2 roles."
        ),
    )
    collateral_if_role_shared: int = Field(
        0,
        description=(
            "How many compliant or unassessed agents a role-blind implementation would "
            "have denied. Published because it is the measured magnitude of the trap, "
            "not a hypothetical: 11 on the reference account."
        ),
    )
    roles_measured: Optional[int] = Field(
        None,
        description=(
            "Fleet agents whose execution role was resolved. Must equal `total` before "
            "any role's exclusivity can be proven - see the module docstring. None when "
            "the walk was not attempted."
        ),
    )
    roles_total: Optional[int] = Field(
        None, description="Fleet agents the role walk attempted."
    )
    role_failures: int = Field(
        0,
        description=(
            "Per-agent role-resolution failures, COUNTED rather than collapsed into "
            "silence. Each one blocks its own agent and defeats fleet-wide exclusivity."
        ),
    )
    role_groups: List[ExecutionRoleGroup] = Field(
        default_factory=list,
        description=(
            "Execution roles occupied by at least one measured absence, with every "
            "occupant. The blast-radius table."
        ),
    )
    agents: List[InventoryGateAgent] = Field(default_factory=list)
    live: bool = Field(
        False,
        description=(
            "FLOOR: the agent inventory itself was read. It does NOT claim every "
            "attribution or every role was resolved - see the counted fields."
        ),
    )
    source: str = "unavailable"
    note: Optional[str] = None
    region: Optional[str] = Field(
        None,
        description=(
            "The GOVERNED region this was read from (tier 2, core/region_config.py), "
            "not AVA's control-plane region."
        ),
    )


class InventoryGateEnforceRequest(BaseModel):
    """Plan (default) or apply the inventory restriction."""

    reason: str = Field(
        ...,
        min_length=8,
        max_length=500,
        description=(
            "Why the restriction is being applied. Required and non-trivial, matching "
            "AgentKillSwitchRequest: this is the auditable record HKMA expects, and an "
            "optional reason field produces an audit trail of blanks."
        ),
    )
    dry_run: bool = Field(
        True,
        description=(
            "True (default) plans without any AWS write. Must be set to false "
            "EXPLICITLY to enforce. The default is safe so a malformed or forgetful "
            "caller cannot cause an outage."
        ),
    )
    agent_ids: List[str] = Field(
        default_factory=list,
        description=(
            "Optional subset to act on, as prefixed ids. Empty means every enforceable "
            "agent. A named id that is NOT a measured absence is refused with its "
            "verdict rather than honoured - the caller cannot widen the enforce set, "
            "only narrow it. This is deliberate: naming an id must never be a way "
            "around the safety invariant."
        ),
    )


class EnforcementAction(BaseModel):
    """What was or would be done to one agent."""

    agent_id: str
    name: str
    membership: InventoryMembership
    verdict: EnforcementVerdict
    role_name: Optional[str] = None
    detail: str
    limbs: List[LimbResult] = Field(
        default_factory=list,
        description=(
            "The kill switch's own per-limb plan or outcome, passed through unchanged. "
            "Populated only for ENFORCEABLE agents, because only those reach the "
            "mechanism. Empty for every excluded or blocked agent, which is itself the "
            "evidence that no AWS call was made for them."
        ),
    )


class InventoryGateEnforceResponse(BaseModel):
    """The plan, or what was actually done.

    A dry run and a live run return the SAME shape with the same per-agent detail, so
    what the plan reports is exactly what enforcement would attempt. A plan that cannot
    drift from the real path is the only kind worth trusting.
    """

    dry_run: bool = Field(
        ...,
        description=(
            "Echoed back so a UI can never render a plan as an applied action. When "
            "true, every limb outcome is PLANNED, SKIPPED or UNAVAILABLE."
        ),
    )
    refused: bool = Field(
        False,
        description=(
            "True when the gate declined to act at all, leaving `enforceable` empty. "
            "Distinct from 'nothing to do': a refusal means the PRECONDITIONS for "
            "enforcing were not met, and `refusal_reason` says which."
        ),
    )
    refusal_reason: Optional[str] = Field(
        None,
        description=(
            "Why the whole operation was refused - the tag dimension measured nothing, "
            "or the inventory itself was unreadable. Null when not refused."
        ),
    )
    enforceable: List[EnforcementAction] = Field(
        default_factory=list,
        description="Agents acted on (live) or that would be acted on (dry run).",
    )
    excluded: List[EnforcementAction] = Field(
        default_factory=list,
        description=(
            "Every agent NOT acted on, each with the verdict that spared it. Returned "
            "in full rather than summarised: 'excluded, not enforced, reason: tag "
            "unreadable' for a named agent is the audit evidence that the safety "
            "invariant held on this run."
        ),
    )
    roles_would_deny: List[str] = Field(
        default_factory=list,
        description=(
            "The exact IAM role names an inline Deny would be written to. The blast "
            "radius in one field, so an operator can read it before committing."
        ),
    )
    counts_source: Optional[InventoryGateStatus] = Field(
        None,
        description=(
            "The status snapshot this decision was computed from, embedded so the plan "
            "carries its own evidence. A reviewer does not have to trust that a "
            "separate GET returned the same thing."
        ),
    )
    reason: str
    requested_by: Optional[str] = Field(
        None,
        description=(
            "The AUTHENTICATED principal from the verified token, never a "
            "client-supplied header."
        ),
    )
    at: datetime = Field(default_factory=datetime.utcnow)
    note: Optional[str] = None
    audit: Optional[ControlAuditReceipt] = Field(
        None,
        description=(
            "The durable audit receipt for a LIVE enforcement, or null. Null on a dry run "
            "(nothing happened, so there is nothing to attest) and null if the audit write "
            "itself failed — in which case the Deny IS on the roles and this field means "
            "UNATTESTED, not not-enforced. Do not read a null here as 'no action taken': "
            "read `roles_would_deny` and `enforceable` for what was done. "
            "Added 2026-11-12: this response previously carried no receipt at all, so the "
            "widest-blast-radius act in AVA — an inline Deny on every non-compliant "
            "agent's execution role — was recorded only by an in-process log line."
        ),
    )

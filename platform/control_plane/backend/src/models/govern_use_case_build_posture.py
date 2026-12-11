"""Per-use-case BUILD posture: the execution-role join, monitoring, and kill-switch reach.

WHAT THIS MODULE IS FOR
-----------------------
Three facts about a registered use case were readable fleet-wide and NOT per use case, so
each was published at the wrong granularity or not at all:

  REQ-24  "IAM roles configured (least privilege)"   -> `role` below
  REQ-25  "CloudWatch monitoring active"             -> `monitoring` below
  control posture "Stop-all"                         -> `killswitch` below
  control posture "Read-only allow-list" / "Role-scoped permits" -> `role` below

The join that closes all four is the SAME ONE: the `ava:use-case-id` resource tag on each
agent (`core/use_case_scope.AGENT_USE_CASE_TAG`), resolved by
`services/use_case_agent_join.resolve_agents_by_use_case`. Nothing here invents a second
attribution path.

THE THREE RULES EVERY FIELD HERE OBEYS
--------------------------------------
1. AN UNREADABLE THING IS NOT AN ABSENT THING. Every count that can have an unreadable
   member carries a `JoinCoverage`, and `complete=False` means the count is a FLOOR. A
   denied read is an IAM finding; a measured absence is an estate finding; they need
   opposite responses, and adding them together publishes the first as the second.

2. A STATE IS NAMED, NOT INFERRED FROM A NULL. Each join has an explicit `state` string
   rather than letting a caller read `roles == []` or `configured == 0`. Those are the
   values for "measured, genuinely none" AND for "we could not look", and the alarming
   reading is the one a reader defaults to.

3. WHAT CANNOT BE MEASURED IS SAID OUT LOUD, IN THE RESPONSE. Two fields exist solely to
   carry that: `least_privilege_claim` and `traffic_is_not_the_control`. Both are
   constants, both are always populated, and both exist because the honest answer to the
   requirement is narrower than the requirement - see each one.

WHY THESE ARE NOT GATE VERDICTS
-------------------------------
This module publishes SIGNALS. The gate table (`models/govern_use_case_gates.py`) decides
what a signal means for a requirement, and it is owned elsewhere - it is the serialization
point across several workstreams. So nothing here returns `met` / `unmet`; it returns the
measured state and names what the state does and does not support.
"""

from __future__ import annotations

from enum import Enum
from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_use_case_portfolio import JoinCoverage

# ───────────────────────────── shared state vocabulary ─────────────────────────────
#
# EVERY JOIN SHARES THESE FOUR NOT-MEASURED STATES and defines its own measured ones.
# They are spelled identically across the three joins on purpose: a frontend that learns
# to render `not-requested` once renders it the same way everywhere, and a reviewer
# comparing two joins can see at a glance that the same four failures were considered.

#: The opt-in flag was off, so the fleet was never read. NOT zero agents.
STATE_NOT_REQUESTED = "not-requested"
#: The use case has no agents the tag attributes to it, and the tag read COMPLETED. A
#: measured zero - the honest answer for a use case nobody has built yet.
STATE_NO_AGENTS = "no-agents"
#: The fleet read failed, so which agents belong to this use case is unknown.
STATE_AGENTS_UNKNOWN = "agents-unknown"
#: The agents resolved but the signal's own read failed or was denied.
STATE_UNAVAILABLE = "unavailable"


class LeastPrivilegeVerdict(str, Enum):
    """What the role read supports saying about least privilege. ASYMMETRIC BY DESIGN.

    THE ASYMMETRY IS THE WHOLE POINT, and it is REQ-24's own finding restated as a type:
    "half of this IS readable and the measurable half is not the half the requirement asks
    about". Concretely -

      OVER_GRANTED            a role grants `*`, or `<service>:*`, on resource `*`. This
                              IS measurable and it IS a least-privilege failure. A gate may
                              fail a use case on it.
      NO_OVERGRANT_DETECTED   no wildcard grant was found among the policies that were
                              READ. This is NOT "least privilege is in place" - least
                              privilege is a judgement about whether each grant is the
                              minimum the workload needs, and no AWS read makes that
                              judgement. A gate must NOT pass a use case on it.
      UNKNOWN                 at least one policy could not be read, or no role resolved.
                              The over-granting policy may be the one we could not read.

    So this signal can FAIL the requirement on evidence and can never PASS it. A gate that
    can only fail is still a gate; a gate that passes on NO_OVERGRANT_DETECTED would be
    the exact substitution REQ-24's `source_defect` records ("`passed = True  # Assumed
    during onboarding`"), reached by a longer route.
    """

    OVER_GRANTED = "over-granted"
    NO_OVERGRANT_DETECTED = "no-overgrant-detected"
    UNKNOWN = "unknown"


#: Always published beside `least_privilege_verdict`. A CONSTANT rather than conditional
#: prose, because the limitation holds in every state including the reassuring one, and a
#: caveat that only appears sometimes is read as a caveat about that case.
LEAST_PRIVILEGE_CLAIM = (
    "This reads each execution role's EFFECTIVE GRANTS (attached managed policies plus "
    "inline policies, Allow statements only) and reports whether any of them is a "
    "wildcard grant. It does NOT establish least privilege: least privilege is a judgement "
    "that each grant is the minimum this workload needs, and no AWS read makes that "
    "judgement. 'no-overgrant-detected' therefore means 'no wildcard grant was found among "
    "the policies that could be read', which is weaker than the requirement and must not "
    "be rendered as meeting it. Policy CONDITIONS are not parsed, so a time-bounded or "
    "IP-bounded grant reads here exactly like an unbounded one."
)


class UseCaseRoleFinding(BaseModel):
    """One execution role, as it bears on ONE use case.

    `role_exclusive` is the field that decides whether anything else here is attributable
    to this use case at all. An execution role is SHARED across agents - the normal shape,
    not an edge case - so a role's grants are a fact about every agent on it. When another
    use case's agent sits on the same role, publishing these permissions as this use case's
    posture is the wrong denominator, which is the objection
    `govern_use_case_control_posture_service._NOT_OBSERVABLE` raises against the fleet-wide
    read ("Reading the roles AVA can see would answer a fleet-wide question, not this one").
    """

    role_name: str = Field(
        description=(
            "The IAM role name. PUBLISHABLE - unlike the ARN, which carries the 12-digit "
            "account id and is kept internal. Same split as "
            "`InventoryGateAgent.execution_role_name` / `execution_role_masked`."
        )
    )
    agents: List[str] = Field(
        default_factory=list,
        description="THIS use case's agents running on this role, by display name.",
    )
    role_exclusive: Optional[bool] = Field(
        None,
        description=(
            "True when no agent outside this use case was measured on this role, so the "
            "grants below are attributable to it. False when another use case's agent, or "
            "a measured-untagged agent, shares it. None when the fleet tag read was "
            "INCOMPLETE - an agent whose tag could not be read might be on this role, so "
            "exclusivity is unproven rather than false. None is not False."
        ),
    )
    shared_with_use_cases: List[str] = Field(
        default_factory=list,
        description="Other registered use cases with an agent on this role. Named, not counted.",
    )
    shared_with_unattributed_agents: int = Field(
        0,
        description=(
            "Agents on this role whose tag was READ and carries no use case. A measured "
            "finding in its own right - shadow AI on a role this use case depends on."
        ),
    )
    action_count: Optional[int] = Field(
        None,
        description=(
            "Distinct Allow actions across every policy READ. None when no policy could be "
            "read - never 0, which would read as a role that grants nothing."
        ),
    )
    wildcard_actions: List[str] = Field(
        default_factory=list,
        description=(
            "Allow actions that are `*` or end in `:*`. Non-empty here is the measured "
            "over-grant. Bounded; `action_count` carries the true total."
        ),
    )
    sensitive_actions: List[str] = Field(
        default_factory=list,
        description=(
            "High-risk actions, classified by `govern_iam_service._is_sensitive` - the same "
            "predicate the IAM vendor view uses, so the two surfaces cannot disagree about "
            "what is sensitive. Bounded."
        ),
    )
    resource_scope: Optional[str] = Field(
        None,
        description=(
            "`*` when any Allow statement scopes to all resources, otherwise a bounded "
            "summary of the distinct resource patterns. None when nothing was read."
        ),
    )
    policies_read: Optional[int] = Field(
        None, description="Policy documents successfully fetched. None when the LIST failed."
    )
    policies_unreadable: int = Field(
        0,
        description=(
            "Policies that were LISTED but whose document could not be fetched. Any value "
            "above zero makes this role's verdict UNKNOWN rather than reassuring: the "
            "document we could not read may be the one granting `*`."
        ),
    )
    killswitch_armed: Optional[bool] = Field(
        None,
        description=(
            "True when the kill-switch deny policy is CURRENTLY on this role, i.e. the "
            "agents on it are contained right now. Read for free from the same "
            "`iam:ListRolePolicies` call the permissions read already makes. None when IAM "
            "could not be read - and None is not False: publishing 'not armed' from a "
            "denial is a false all-clear on the one control checked during an incident. "
            "NOTE this is ENGAGEMENT, not capability - see UseCaseKillSwitchJoin."
        ),
    )
    permissions_source: str = Field(
        description=(
            "iam:ListAttachedRolePolicies+ListRolePolicies | denied:<Code> | error:<Code> | "
            "not-read. An AWS error CODE, never a message: an AccessDenied message quotes "
            "the caller's own assumed-role ARN, account id included."
        )
    )
    note: Optional[str] = Field(
        None, description="Mandatory whenever anything above is None or unreadable."
    )


class UseCaseRoleJoin(BaseModel):
    """The execution-role posture of one use case. Closes REQ-24's measurable half.

    READ `state` FIRST, then `coverage`, then the counts. `roles == []` is the value for a
    use case with no agents, for one whose agents expose no role, AND for a failed read.
    """

    state: str = Field(
        description=(
            "roles-resolved | roles-partial | roles-absent | not-requested | no-agents | "
            "agents-unknown | unavailable. `roles-partial` means at least one agent's role "
            "is unknown, so every count is a floor and no role can be proven exclusive."
        )
    )
    roles: List[UseCaseRoleFinding] = Field(default_factory=list)
    agents_total: Optional[int] = Field(
        None, description="Agents attributed to this use case. None when unknown."
    )
    agents_with_role: Optional[int] = None
    agents_role_absent: Optional[int] = Field(
        None,
        description=(
            "Agents whose describe ANSWERED and exposed no execution role. A measured "
            "absence: there is nothing to grant permissions on and nothing to contain."
        ),
    )
    agents_role_unreadable: Optional[int] = Field(
        None,
        description=(
            "Agents whose role read was denied, errored, or never ran. Kept apart from "
            "`agents_role_absent` because one is an IAM gap and the other is an estate "
            "fact, and collapsing them publishes the first as the second."
        ),
    )
    least_privilege_verdict: LeastPrivilegeVerdict = LeastPrivilegeVerdict.UNKNOWN
    least_privilege_claim: str = Field(
        default=LEAST_PRIVILEGE_CLAIM,
        description="Always populated. What this signal does and does not establish.",
    )
    overgranted_roles: List[str] = Field(
        default_factory=list,
        description="Role names carrying a measured wildcard grant. The evidence for OVER_GRANTED.",
    )
    coverage: JoinCoverage
    live: bool = Field(
        False, description="True only when the role reads for this use case completed."
    )
    source: str
    note: Optional[str] = None


class MonitoringState(str, Enum):
    """Per-use-case monitoring, and the ONE distinction this enum exists to protect.

    REQ-25's own text: "an agent that returned no datapoints is not the same fact as
    monitoring being switched off". Those two live in DIFFERENT fields here, not in two
    members of this enum, because they are answers to two different questions:

      * THIS ENUM answers "is monitoring CONFIGURED?" - read from CloudWatch vended-log
        delivery (a delivery source AND a delivery that links it; a source with no
        delivery emits nowhere). A configured absence is a real control failure.
      * `datapoints_present` answers "did anything come through in the window?" - which is
        TRAFFIC, and it grades nothing. `traffic_is_not_the_control` says so in the
        response.

    There is deliberately NO member meaning "monitoring is off because we saw no data".
    DELIVERY_ABSENT is the only state that supports a control failure, and it comes from a
    configuration read, never from an empty metric window.
    """

    #: Every attributed agent has both a logs and a traces delivery. The control is in place.
    DELIVERY_COMPLETE = "delivery-complete"
    #: Some agents configured, some measured absent. Named per agent, never averaged.
    DELIVERY_PARTIAL = "delivery-partial"
    #: Every attributed agent was measured as having NO delivery source. The control is OFF.
    DELIVERY_ABSENT = "delivery-absent"
    #: The agents are on a platform whose per-agent delivery config AVA cannot read (classic
    #: Bedrock agents - the delivery read enumerates AgentCore runtimes only). UNKNOWN, and
    #: emphatically not "off".
    NOT_READABLE_FOR_PLATFORM = "not-readable-for-platform"


class UseCaseAgentMonitoring(BaseModel):
    """One agent's monitoring configuration. Per agent, because an average hides the gap."""

    agent_name: str
    platform: Optional[str] = None
    delivery_configured: Optional[bool] = Field(
        None,
        description=(
            "True when this agent has BOTH a logs and a traces delivery source. False when "
            "the delivery configuration was read and this agent appears in none of it. None "
            "when it could not be read for this agent - including because its platform is "
            "not covered by the read, which is UNKNOWN and not a failure."
        ),
    )
    has_logs_source: Optional[bool] = None
    has_traces_source: Optional[bool] = None
    undelivered_sources: List[str] = Field(
        default_factory=list,
        description=(
            "Delivery SOURCES for this agent with no DELIVERY linking them. A source with "
            "no delivery emits nowhere, so this is configuration that looks complete and "
            "is not - measured at 3 of 93 sources on the reference estate."
        ),
    )
    configured_source: str = Field(
        description=(
            "logs:DescribeDeliverySources+DescribeDeliveries | not-readable-for-platform | "
            "unavailable | not-read."
        )
    )
    datapoints_in_window: Optional[bool] = Field(
        None,
        description=(
            "Whether CloudWatch returned any datapoint for this agent in the window. "
            "TRAFFIC, NOT THE CONTROL. None when not read. A False here is never a reason "
            "to call monitoring off - see `traffic_is_not_the_control`."
        ),
    )
    note: Optional[str] = None


class UseCaseMonitoringJoin(BaseModel):
    """Monitoring posture of one use case. Closes REQ-25 without turning quiet into broken."""

    state: str = Field(
        description=(
            "A MonitoringState value, or not-requested | no-agents | agents-unknown | "
            "unavailable. Only `delivery-absent` supports 'monitoring is not active'."
        )
    )
    agents: List[UseCaseAgentMonitoring] = Field(default_factory=list)
    agents_total: Optional[int] = None
    delivery_configured: Optional[int] = Field(
        None, description="Agents measured as having logs AND traces delivery. None when unknown."
    )
    delivery_absent: Optional[int] = Field(
        None,
        description=(
            "Agents measured as having NO delivery source. THE FINDING. None, never 0, when "
            "the delivery configuration could not be read."
        ),
    )
    delivery_unknown: Optional[int] = Field(
        None,
        description=(
            "Agents whose delivery config could not be established, including those on a "
            "platform the read does not cover. Excluded from both buckets above rather than "
            "counted in the reassuring one."
        ),
    )
    datapoints_present: Optional[bool] = Field(
        None,
        description=(
            "True when at least one attributed agent returned a CloudWatch datapoint in the "
            "window. A TRAFFIC fact. None when not read. Deliberately a separate field from "
            "`state` so no caller can reach it by asking about the control."
        ),
    )
    traffic_is_not_the_control: str = Field(
        default=(
            "`datapoints_present` is TRAFFIC and grades nothing. An agent that served no "
            "requests in the window returns no datapoints while its monitoring is perfectly "
            "configured, so reading an empty metric window as a control failure converts an "
            "absence of work into a finding - which is the defect REQ-25 names in its own "
            "unmeasurable_reason. Only `state == 'delivery-absent'` supports the claim that "
            "monitoring is not active, and that comes from a CONFIGURATION read."
        ),
        description="Always populated. Why an empty metric window is not a control failure.",
    )
    transaction_search_enabled: Optional[bool] = Field(
        None,
        description=(
            "ACCOUNT-WIDE X-Ray Transaction Search state, carried through because it gates "
            "whether traces are searchable at all. Explicitly not per use case, and labelled "
            "so, because answering a per-use-case question with an account fact without "
            "saying so is the scope substitution this whole surface exists to avoid."
        ),
    )
    coverage: JoinCoverage
    live: bool = False
    source: str
    note: Optional[str] = None


class KillSwitchReach(str, Enum):
    """Can the kill switch REACH this use case's agents? Capability, not engagement.

    THE CORRECTION THIS ENUM ENCODES. `_NOT_OBSERVABLE["Stop-all"]` reasons about an ARMED
    switch: "an armed switch would mark every use case's Stop-all in place including ones
    whose agents it does not cover". Arming is the right thing to scope per use case, but it
    is the wrong thing to read for the CONTROL. "Stop-all" asks whether a mechanism exists
    that can halt this use case's activity. A switch that is currently ARMED means the
    agents are stopped RIGHT NOW - that is an incident response in progress, not a control
    in steady state, and a use case whose Stop-all shows green only while its agents are
    disabled is backwards.

    So REACH (can we arm it?) is the control, and it is measured read-only by
    `iam:SimulatePrincipalPolicy` against this backend's own identity - never by
    arm-and-revert, which would momentarily deny a live agent. Current engagement is
    carried separately on `agents_currently_armed`.
    """

    #: Every attributed agent sits on a DEDICATED role proven armable. The control is in place.
    REACHES_ALL = "reaches-all"
    #: Some proven armable, some not. Named per agent.
    PARTIAL = "partial"
    #: At least one attributed agent is on a role PROVEN NOT armable - an agent this
    #: deployment cannot contain. The finding, even if every other role passes.
    CANNOT_REACH = "cannot-reach"
    #: Armable only by mutating an AWS DEFAULT SERVICE ROLE or a service-linked role. A
    #: measured state and deliberately NOT a pass: a Deny there is not a contained
    #: per-agent action, because AWS owns the role's purpose.
    DEFAULT_SERVICE_ROLE_ONLY = "default-service-role-only"
    #: A role was unprobed, undetermined, or unresolved. Coverage unproven is not coverage.
    UNDETERMINED = "undetermined"


class UseCaseKillSwitchAgent(BaseModel):
    """One agent's kill-switch reachability and current engagement."""

    agent_name: str
    role_name: Optional[str] = Field(
        None, description="The role the switch would write to. None when unresolved."
    )
    role_class: Optional[str] = Field(
        None,
        description=(
            "dedicated | default_service_role, from "
            "`govern_agent_killswitch_service.classify_execution_role`. A default service "
            "role is reported, never silently accepted as reachable."
        ),
    )
    armability: Optional[str] = Field(
        None,
        description=(
            "A `RoleArmability` value for this agent's role: proven_armable | "
            "proven_not_armable | armable_only_via_default_service_role | undetermined. "
            "None when this agent's role was never discovered by the probe."
        ),
    )
    currently_armed: Optional[bool] = Field(
        None,
        description=(
            "Whether the deny policy is on the role RIGHT NOW. Engagement, not capability. "
            "None when IAM could not be read - not False."
        ),
    )
    detail: Optional[str] = None


class UseCaseKillSwitchJoin(BaseModel):
    """Kill-switch posture of one use case. Makes "Stop-all" a per-use-case fact."""

    state: str = Field(
        description=(
            "A KillSwitchReach value, or not-requested | no-agents | agents-unknown | "
            "unavailable. `reaches-all` is the only state supporting Stop-all in place."
        )
    )
    agents: List[UseCaseKillSwitchAgent] = Field(default_factory=list)
    agents_total: Optional[int] = None
    agents_reachable: Optional[int] = None
    agents_not_reachable: Optional[int] = None
    agents_undetermined: Optional[int] = None
    agents_currently_armed: Optional[int] = Field(
        None,
        description=(
            "Attributed agents whose role carries the deny policy NOW. Reported so an "
            "operator can see containment in progress; it is NOT the control's state. A "
            "nonzero value here while `state` is `reaches-all` means the mechanism works "
            "AND is engaged, which is an incident, not a better score."
        ),
    )
    arming_is_fleet_wide: bool = Field(
        True,
        description=(
            "TRUE, and stated rather than implied: `POST /govern/agent-killswitch` arms ONE "
            "AGENT at a time by writing a deny to its execution ROLE, and a role is shared. "
            "So arming for one use case can contain another use case's agents on the same "
            "role. `UseCaseRoleFinding.role_exclusive` is where that blast radius is "
            "readable, and it must be consulted before arming anything."
        ),
    )
    coverage: JoinCoverage
    live: bool = False
    source: str
    note: Optional[str] = None


class UseCaseBuildPostureResponse(BaseModel):
    """The three Build-side joins for one use case, each independently degrading.

    INDEPENDENTLY, which is the design decision worth stating: the role read, the delivery
    read and the armability probe fail for different reasons and need different grants, so
    one `live` for all three would make a reader unable to tell which signal is missing.
    The top-level `live` is a FLOOR - true once ANY of the three measured something - and is
    useless on its own; read the three `state` fields.
    """

    use_case_id: str
    role: UseCaseRoleJoin
    monitoring: UseCaseMonitoringJoin
    killswitch: UseCaseKillSwitchJoin
    agents: List[str] = Field(
        default_factory=list,
        description="Agents attributed to this use case by the tag, by display name.",
    )
    agent_coverage: JoinCoverage = Field(
        description=(
            "Coverage of the TAG join itself, shared by all three signals above. When "
            "`complete` is False, every count in this response is a floor, because an "
            "agent whose tag could not be read might belong to this use case."
        )
    )
    live: bool = Field(
        False, description="A FLOOR: true once any one of the three joins measured something."
    )
    source: str
    note: Optional[str] = None

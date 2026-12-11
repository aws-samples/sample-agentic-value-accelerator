"""Fleet controls — the mechanism behind `EmergencyControls.tsx`.

See models/govern_fleet_actions.py for which actions are real, the measured
role-sharing numbers, and why `UpdatePolicyEngine` is NOT how LOG_ONLY is set. This module
is the implementation.

NO PARALLEL KILL MECHANISM
--------------------------
Both IAM-Deny actions (`kill` fleet-wide, `restrict-role` single-role) delegate to
`GovernAgentKillSwitchService.arm()` / `.disarm()`. There is deliberately no second way to
write `AvaAgentKillSwitchDeny`: one mechanism means one policy name to grep for, one
documented set of things it refuses to do, and one place an auditor has to read. The
kill switch's own docstring lists what it will not do (no DeleteAgentRuntime, no
trust-policy edit, no account-wide wildcard Deny) and this module inherits every one of
those refusals rather than relitigating them.

ONE WRITE PER ROLE, NOT ONE PER AGENT
-------------------------------------
`arm()` takes an agent id and writes to that agent's role. Calling it once per agent would
issue one `PutRolePolicy` per AGENT against a smaller number of ROLES - every call beyond
the first for a given role being a redundant overwrite of an identical document, and each
one a chance to be throttled midway and leave a half-contained fleet. So the fleet walk
groups by role first and arms ONE REPRESENTATIVE agent per role.
The written policy is role-scoped and idempotent, so the effect is identical and the call
count matches the number of things actually being changed.

WHY THE FLEET WALK REUSES THE DASHBOARD'S READER
------------------------------------------------
The agent list comes from `GovernAgentCoreService.get_agents()` - the same call, through
the same TTL cache, that backs `/govern/agentcore/agents` and the fleet page the operator
is looking at. The execution roles come from `GovernAgentKillSwitchService.
resolve_execution_role` - the same implementation the write path itself uses. Both choices
are the ones `services/govern_inventory_gate_service.py` made and for the same reason: a
blast radius computed from a second, independent reader is free to disagree with the write
it is describing, and "the plan named a different role from the one that got denied" is
the failure mode that makes a dry run worthless.

REFUSE RATHER THAN UNDERSTATE
-----------------------------
A live fleet action requires `walk.complete` - every agent in the fleet resolved to a
role. An unresolved agent may be sitting on a role about to be denied, so an incomplete
walk makes the blast radius a floor, and a floor is not something an operator can consent
to. The counts are still published (with `complete=False` and a note), because showing a
floor is useful; acting on one is not.
"""

from __future__ import annotations

import logging
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.region_config import control_region, get_governed_regions
from core.security_utils import mask_arn
from core.agent_id import fleet_agent_id
from models.govern_agent_killswitch import AgentKillSwitchRequest
from models.govern_fleet_actions import (
    Achievability,
    ActionOutcome,
    ActionTarget,
    BlastRadius,
    FleetActionCatalogResponse,
    FleetActionCatalogRow,
    FleetActionId,
    FleetActionResponse,
    KillFleetRequest,
    LogOnlyRequest,
    PatternFilterRequest,
    RestrictRoleRequest,
    RoleCoOccupant,
    TargetOutcome,
    UndoDescriptor,
)
from services.govern_agent_killswitch_service import (
    KILLSWITCH_POLICY_NAME,
    GovernAgentKillSwitchService,
    _role_name_from_arn,
)
from services.govern_agentcore_service import GovernAgentCoreService

logger = logging.getLogger(__name__)

#: Count cap on the execution-role fan-out: one call per agent, so an estate far larger
#: than the reference account's 38 would otherwise be an unbounded N+1 inside a request
#: the UI waits on. When the cap bites the walk is INCOMPLETE, which blocks every live
#: action rather than quietly narrowing one.
_FLEET_MAX_READS = 400

#: Wall-clock budget for the same walk. A count cap alone is not enough - 400 calls
#: against a throttling account can still blow a request budget. Measured by the inventory
#: gate on this account: 38 resolutions across 8 workers took 5.94s, so 30s is ~5x
#: headroom. `time.monotonic`, so an NTP step cannot extend or expire the window.
_FLEET_BUDGET_S = 30.0

#: Fan-out width. Matches the inventory gate and the tag-read batch in
#: govern_agentcore_service; botocore clients are safe for concurrent calls.
_FLEET_WORKERS = 8

#: AVA's OWN agents inside the governed fleet. Flagged in every blast radius and NEVER
#: exempted.
#:
#: `universal_router` is invoked by `demo-up.sh --traces`; `ava_strands_eval` and
#: `harness_harness_*` are eval/test infrastructure. An operator who kills the fleet during
#: a demo should find that out from the plan, not from a broken trace view afterwards.
#:
#: THIS IS A DISCLOSURE AND NOT A FILTER, and the reason changed on 2026-10-29 - which is
#: why it is stated rather than inherited. The old reason was mechanical: two of the three
#: shared the 13-agent role, so skipping them would have meant skipping ten governed agents
#: too. Role isolation ended that; re-measured 2026-10-29, all three now sit ALONE on their
#: own roles, so a skip rule would be mechanically possible for the first time. It is still
#: not implemented, now for the reason that was always the real one: a fleet kill that
#: quietly exempts agents reports a blast radius it did not apply, and an operator who
#: later asks "was everything stopped?" has no way to tell. An exemption would have to be
#: an input the operator supplies and acknowledges, not a constant in this file.
_AVA_MACHINERY_EXACT = frozenset({"universal_router", "ava_strands_eval"})
_AVA_MACHINERY_PREFIXES = ("harness_harness_",)

#: Substring marking a role AWS will hand to agents that do not exist yet. One occupant
#: today (`harness_harness_678zx` on `AmazonBedrockAgentCoreHarnessDefaultServiceRole-*`),
#: so a Deny there binds a future harness deployment rather than containing a known agent.
_DEFAULT_SERVICE_ROLE_MARKER = "DefaultServiceRole"

#: Guardrail policy blocks, as (GetGuardrail output member, UpdateGuardrail input member).
#:
#: THIS MAP IS WHY A GUARDRAIL EDIT IS DANGEROUS. `UpdateGuardrail` is a FULL REPLACEMENT:
#: `name`, `blockedInputMessaging` and `blockedOutputsMessaging` are required, and any
#: policy block NOT passed is DROPPED. So editing one regex means reading all six blocks
#: and sending all six back. Verified against botocore 1.43.108: for all six pairs the
#: item shapes have identical member sets - there are no output-only fields to strip - so
#: the conversion is purely this top-level rename plus `tier` -> `tierConfig`.
#: `automatedReasoningPolicy` is the exception that needs no rename at all; its members
#: (`policies`, `confidenceThreshold`) are spelled the same on both sides.
_GUARDRAIL_POLICY_BLOCKS: Tuple[Tuple[str, str], ...] = (
    ("topicPolicy", "topicPolicyConfig"),
    ("contentPolicy", "contentPolicyConfig"),
    ("wordPolicy", "wordPolicyConfig"),
    ("sensitiveInformationPolicy", "sensitiveInformationPolicyConfig"),
    ("contextualGroundingPolicy", "contextualGroundingPolicyConfig"),
    ("automatedReasoningPolicy", "automatedReasoningPolicyConfig"),
)

#: Within a policy block, the member renames. `automatedReasoningPolicy`'s members are
#: absent on purpose - they are already correct.
_GUARDRAIL_MEMBER_RENAMES: Dict[str, str] = {
    "topics": "topicsConfig",
    "filters": "filtersConfig",
    "words": "wordsConfig",
    "managedWordLists": "managedWordListsConfig",
    "piiEntities": "piiEntitiesConfig",
    "regexes": "regexesConfig",
    "tier": "tierConfig",
}

#: The AWS enums, kept here rather than trusted from the request. Validating against a
#: frozen set means an unknown value produces a stated refusal naming the accepted values,
#: not a botocore ParamValidationError surfaced as a 500.
_ENFORCEMENT_MODES = frozenset({"ACTIVE", "LOG_ONLY"})
_REGEX_ACTIONS = frozenset({"BLOCK", "ANONYMIZE"})

# ─────────────────── measured facts, each written down exactly once ───────────────────
#
# WHY THESE ARE CONSTANTS AND NOT PROSE INSIDE THE ROWS
# -----------------------------------------------------
# The previous catalog hardcoded "38 agents on 18 roles, so 18 writes" into the kill row
# and "on this estate one role carries 13 agents" into the restrict-role row. The
# role-isolation migration invalidated BOTH in the same minute, and the same sentence had
# already been copied into `EmergencyControls.tsx`, a rendered audit string, and two docs -
# six restatements of one measurement, each of which the next author had every reason to
# trust. Anything below that is a MEASUREMENT carries its date and the exact call that
# produced it, and anything that would go stale is NOT written here at all: it is computed
# per request by `_walk_fleet` / `_blast_radius` and read off the response.
#
# Verified by this module's author on 2026-10-29 against botocore 1.43.118 (the version in
# backend/venv312), by enumerating the service models rather than from recollection.

#: The six gateway rate-limit operations. `bedrock-agentcore-control` has 171 operations and
#: these are the ONLY six matching rate/throttle/quota; `bedrock-agentcore` (67 ops) and
#: `bedrock` (108 ops) have NONE. Note the two plural spellings - they are AWS's, not a typo.
_GATEWAY_RATE_LIMIT_OPS: Tuple[str, ...] = (
    "bedrock-agentcore:CreateGatewayRateLimit",
    "bedrock-agentcore:UpdateGatewayRateLimit",
    "bedrock-agentcore:DeleteGatewayRateLimit",
    "bedrock-agentcore:GetGatewayRateLimit",
    "bedrock-agentcore:ListGatewayRateLimits",
    "bedrock-agentcore:BatchPutGatewayRateLimits",
)

#: What a rate limit is actually SET to. A value, not a request - which is the whole
#: difference from Service Quotas. `entries[].requests[] = {rate: double, period: enum}`,
#: and `tokens[]` / `connections[]` take the same pair.
_GATEWAY_RATE_LIMIT_SHAPE = (
    "entries[].requests[] = {rate: <double>, period: second|minute}, with tokens[] and "
    "connections[] taking the same pair"
)

#: The dimensions a limit can be keyed on, quoted from the `DimensionKey` shape's own
#: documentation string. Max 10 keys per limit, and they must be unique per gateway.
_GATEWAY_RATE_LIMIT_DIMENSIONS = (
    "targetName, toolName, qualifiedModelId, $.context.iam.principal, "
    "$.context.iam.sourceIdentity, $.context.jwt.<claim>, $.context.request.header.<name> "
    "and $.context.request.body.<dotted.path>"
)

#: The per-runtime hardening knobs on `UpdateAgentRuntime`, as the exact input paths. EIGHT,
#: and the number is `len(_RUNTIME_HARDENING_KNOBS)` wherever it is stated, so adding a
#: ninth cannot leave a sentence saying eight. `protocolConfiguration.serverProtocol`
#: (MCP|HTTP|A2A|AGUI) is deliberately EXCLUDED: it selects a wire protocol, and changing it
#: breaks the agent rather than hardening it.
_RUNTIME_HARDENING_KNOBS: Tuple[str, ...] = (
    "authorizerConfiguration.customJWTAuthorizer.discoveryUrl",
    "authorizerConfiguration.customJWTAuthorizer.allowedAudience",
    "authorizerConfiguration.customJWTAuthorizer.allowedClients",
    "authorizerConfiguration.customJWTAuthorizer.allowedScopes",
    "networkConfiguration.networkMode (PUBLIC|VPC)",
    "lifecycleConfiguration.idleRuntimeSessionTimeout",
    "lifecycleConfiguration.maxLifetime",
    "requestHeaderConfiguration.requestHeaderAllowlist",
)

#: The hazard every `UpdateAgentRuntime` row has to state. `agentRuntimeId`,
#: `agentRuntimeArtifact` and `roleArn` are all REQUIRED, so the call REPLACES the whole
#: runtime definition - a knob you do not resend is a knob you cleared. The read-back is
#: safe: every settable input member except `clientToken` (an idempotency token, not state)
#: is returned by `GetAgentRuntime`, so read-modify-write is lossless. But the write creates
#: a new VERSION and a failed update keeps serving the PREVIOUS one, so an HTTP 200 is not
#: evidence - the version has to advance.
_UPDATE_AGENT_RUNTIME_HAZARD = (
    "UpdateAgentRuntime is a FULL REPLACEMENT (agentRuntimeId, agentRuntimeArtifact and "
    "roleArn are all required), so any knob not resent is CLEARED. The read-back is "
    "lossless - every settable input except clientToken is returned by GetAgentRuntime - "
    "but the write publishes a new VERSION and a FAILED update keeps serving the previous "
    "one, so a 200 is not evidence that anything changed."
)

#: Measured in the GOVERNED region (us-east-1) on 2026-10-29 by this module's author, via
#: ec2:DescribeVpcs / DescribeSubnets / DescribeSecurityGroups.
#:
#: THIS CORRECTS A CLAIM THAT WAS WRONG IN AVA'S FAVOUR. "Quarantine needs a VPC that does
#: not exist yet" was the going assumption; three VPCs exist. What is absent is narrower and
#: harder to notice: not one security group in the region is an egress-denied quarantine SG.
#: Exactly three have an empty egress rule set and all three are reserved for something else
#: (two `GuardDutyManagedSecurityGroup-*`, which AWS manages, and one
#: `security-group-for-inbound-nfs-*`), so repurposing one would silently change the
#: posture of whatever already depends on it.
_QUARANTINE_PREREQ_MEASUREMENT = (
    "Measured in us-east-1 on 2026-10-29 (ec2:DescribeVpcs / DescribeSubnets / "
    "DescribeSecurityGroups): 3 VPCs, 12 subnets and 17 security groups DO exist, so the "
    "missing piece is not a VPC. It is the security group: ZERO of the 17 are an "
    "egress-denied quarantine group, and the only 3 with an empty egress rule set are "
    "reserved for something else (2 AWS-managed GuardDutyManagedSecurityGroup-*, 1 "
    "inbound-NFS group), so repurposing one would change the posture of whatever already "
    "depends on it"
)


def _is_ava_machinery(name: str) -> bool:
    n = (name or "").strip()
    return n in _AVA_MACHINERY_EXACT or n.startswith(_AVA_MACHINERY_PREFIXES)


@dataclass
class _AgentRow:
    """One fleet member, after its execution role has been resolved (or failed to)."""

    agent_id: str
    name: str
    platform: str
    role_arn: Optional[str] = None
    role_name: Optional[str] = None
    error: Optional[str] = None

    @property
    def ava_machinery(self) -> bool:
        return _is_ava_machinery(self.name)


@dataclass
class _FleetWalk:
    """The fleet, grouped by execution role, with an honest completeness flag."""

    rows: List[_AgentRow] = field(default_factory=list)
    by_role: Dict[str, List[_AgentRow]] = field(default_factory=dict)
    #: True only when the inventory read succeeded AND every agent resolved to a role.
    complete: bool = False
    #: False when the agent INVENTORY itself could not be read, which is a different and
    #: more total failure than an unresolved role - there is no fleet to describe at all.
    inventory_live: bool = False
    note: Optional[str] = None
    failures: int = 0


class GovernFleetActionsService:
    """Plans (default) or applies the fleet controls that have a real AWS mechanism.

    How many that is comes from `catalog().achievable_count`, derived from the rows. It is
    not stated here, because it was "four" in this docstring, in the models docstring and
    in two test assertions, and a fifth wired action would have left three of the four
    saying four.
    """

    def __init__(self, region: Optional[str] = None) -> None:
        # TIER 2 - the GOVERNED fleet, never AVA's own control-plane region. Swapping the
        # tiers fails SILENTLY (core/region_config.py): the wrong region returns an empty
        # inventory rather than raising, so every action would report a clean estate and an
        # empty blast radius with nothing to see.
        if region:
            self.region = region
        else:
            governed = get_governed_regions()
            self.region = governed[0] if governed else control_region()
        self._agentcore_svc = GovernAgentCoreService(region=self.region)
        self._killswitch = GovernAgentKillSwitchService(region=self.region)

    # ───────────────────────────────── clients ─────────────────────────────────
    #
    # Through core.aws_clients so the scoped-role path and the DEFAULT Config apply. That
    # default carried timeouts only until 2026-12-04 and this line said so; it now also
    # carries a connection-pool size derived from the handler ceiling, which matters here
    # precisely because this module fans out.
    # No `retries` override: that module records that `retries={"max_attempts": 1}` reads
    # like "try once", means "do not retry", and measurably broke a working read here.

    def _agentcore_control(self):
        return aws_clients.client("bedrock-agentcore-control", self.region)

    def _bedrock(self):
        return aws_clients.client("bedrock", self.region)

    @staticmethod
    def _error_code(e: Exception) -> str:
        if isinstance(e, ClientError):
            return e.response.get("Error", {}).get("Code", "ClientError")
        return type(e).__name__

    # ───────────────────────────────── catalog ─────────────────────────────────

    def catalog(self) -> FleetActionCatalogResponse:
        """Per-action achievability. No AWS call - this is a property of the API surface.

        THIS IS THE SINGLE SOURCE for every action's label, tier and reason. The frontend
        renders these rows; it holds no copy of any of the three. `EmergencyControls.tsx`
        used to carry a `FLEET_ACTIONS` array with its own `label` per card, plus a
        docstring restating the tiers in prose, so one correction had to land in three
        places or the next reader would restate the stale one. The parity gate
        (`tests/test_fleet_action_catalog_parity.py` and its frontend half) fails if the
        frontend reacquires a label, a tier, or an action id this enum does not have.

        Deliberately not derived from a live probe. "Can AWS do this at all" and "does this
        deployment have the grant" are different questions, and answering the first with
        the second would make a missing IAM permission look like a missing AWS feature -
        the probe for the second already exists as `probe_agent_killswitch_armable`.

        NO ROW STATES AN OCCUPANCY COUNT. Counts that describe the estate are measured per
        request by `_walk_fleet` and reach the operator through `BlastRadius`; a count
        frozen into a catalog string is a count that goes wrong silently, which is exactly
        what the role-isolation migration did to the two that used to be here.
        """
        rows = [
            FleetActionCatalogRow(
                action=FleetActionId.KILL,
                # NOT "Kill All Agents". "All" is a scope claim this method cannot support:
                # the catalog makes no AWS call, so it does not know how many agents or
                # roles exist. The action DOES cover every role the walk resolves, and the
                # measured scope is appended to the response label by `_kill_label` from
                # the blast radius the same request computed.
                label="Kill Fleet — every execution role the walk resolves",
                achievable=Achievability.ACHIEVABLE,
                mechanism=(
                    "iam:PutRolePolicy — one inline Deny per execution role, written "
                    "through the existing agent kill switch. One write per ROLE, not per "
                    "agent; how many roles and how many agents that is comes from the dry "
                    "run's blast radius, measured on the request, not from a number "
                    "written down here."
                ),
                undo="iam:DeleteRolePolicy on each role (POST .../fleet-actions/kill/undo)",
            ),
            FleetActionCatalogRow(
                action=FleetActionId.THROTTLE,
                # RELABELLED 2026-10-29, and the old label was the defect. "Throttle Fleet
                # (10%)" was wrong twice: the only rate limit AWS offers here governs
                # GATEWAY tool calls, not fleet invocations, and it is an absolute rate
                # (requests per second/minute) with no percentage form at all.
                label="Rate-limit Gateway Tool Calls",
                # Was NOT_ACHIEVABLE on the claim that "Neither Bedrock nor AgentCore
                # exposes a settable invocation rate". That is FALSE and was corrected on
                # 2026-10-29: six gateway rate-limit operations exist, they take a VALUE
                # rather than a request, and they are reversible. The tier is
                # AUTHORING_ONLY, not ACHIEVABLE, for the two reasons in `missing` - the
                # rate is an operator input and the scope is narrower than a fleet.
                achievable=Achievability.AUTHORING_ONLY,
                mechanism=(
                    "Six real, reversible operations: "
                    + ", ".join(o.split(":", 1)[1] for o in _GATEWAY_RATE_LIMIT_OPS)
                    + ". The limit is a VALUE, not a request — "
                    + _GATEWAY_RATE_LIMIT_SHAPE
                    + " — and it can be keyed on up to 10 dimensions: "
                    + _GATEWAY_RATE_LIMIT_DIMENSIONS
                    + ". Reversible with DeleteGatewayRateLimit, or narrowed with "
                    "UpdateGatewayRateLimit."
                ),
                missing=(
                    "SCOPE FIRST, because it is the part a label can lie about: a gateway "
                    "rate limit governs GATEWAY TOOL CALLS and nothing else. There is NO "
                    "rate limit for bedrock-agentcore:InvokeAgentRuntime — verified "
                    "2026-10-29 by enumerating all 171 bedrock-agentcore-control "
                    "operations, all 67 bedrock-agentcore operations and all 108 bedrock "
                    "operations: the six above are the only rate-limit operations on the "
                    "entire surface, and every one of them takes a gatewayIdentifier. So "
                    "an agent invoked directly is untouched by this, and a button labelled "
                    "'Throttle Fleet' would have been a scope claim the mechanism cannot "
                    "honour. Second, it is not ONE-CLICK: the dimension keys, the dimension "
                    "values and the rate itself are operator inputs, and a PERCENTAGE "
                    "ceiling has no denominator to compute against. Measured in this "
                    "region 2026-10-23: of 325 Bedrock 'tokens/requests per minute' "
                    "ACCOUNT-level quotas, 132 are adjustable and ZERO carry a UsageMetric, "
                    "so the current rate cannot even be read — which is why the old "
                    "'(10%)' in this label had to go rather than be re-derived."
                ),
                alternative=(
                    "For gateway tool traffic: CreateGatewayRateLimit on the gateway, with "
                    "dimensionKeys of targetName or toolName and a requests-per-second "
                    "rate you choose. For a runaway RUNTIME, which no rate limit reaches, "
                    "there are two levers and both are real: "
                    "lifecycleConfiguration.idleRuntimeSessionTimeout / maxLifetime on "
                    "UpdateAgentRuntime bound how long a session can last (see Per-Agent "
                    "Runtime Hardening), and arming the kill switch on the specific roles "
                    "involved is a binary stop — stated as binary rather than approximated "
                    "as a percentage."
                ),
            ),
            FleetActionCatalogRow(
                action=FleetActionId.LOG_ONLY,
                label="LOG_ONLY Mode",
                achievable=Achievability.ACHIEVABLE,
                mechanism=(
                    "bedrock-agentcore:UpdatePolicy with enforcementMode=LOG_ONLY on each "
                    "Cedar policy in the engine. NOT UpdatePolicyEngine, whose input shape "
                    "is {policyEngineId, description} and carries no mode at all."
                ),
                undo=(
                    "The same call with the enforcementMode this service recorded before "
                    "changing it (POST .../fleet-actions/log-only with mode=ACTIVE)"
                ),
            ),
            FleetActionCatalogRow(
                action=FleetActionId.RESTART,
                label="Restart Sessions",
                achievable=Achievability.NOT_ACHIEVABLE,
                missing=(
                    "bedrock-agentcore:StopRuntimeSession requires a runtimeSessionId, and "
                    "AWS exposes NO enumeration of live runtime sessions. "
                    "bedrock-agentcore:ListSessions looks like the answer and is not: it "
                    "requires memoryId + actorId and returns sessionSummaries — it is the "
                    "MEMORY session list, a different identifier namespace from a runtime "
                    "session. So 'restart every session' has no input it could be given."
                ),
                alternative=(
                    "The Agent Kill Switch accepts session ids you already hold and calls "
                    "StopRuntimeSession for each. It cannot discover them for you, and an "
                    "empty list there is NOT evidence that no sessions are running."
                ),
            ),
            FleetActionCatalogRow(
                action=FleetActionId.BLOCK_ACCOUNT,
                label="Block AWS Account",
                achievable=Achievability.NOT_ACHIEVABLE,
                missing=(
                    "Blocking an AWS account means an Organizations service control "
                    "policy, which is account-wide and applies to every principal and "
                    "every service in that account — not to a fleet of agents. Not "
                    "implemented DELIBERATELY, for the reason the kill switch's own "
                    "docstring gives about wildcard denies: the blast radius of a "
                    "mis-armed account-wide deny is every agent, which is the opposite of "
                    "containment."
                ),
                alternative=(
                    "Govern READS the org's SCPs "
                    "(/govern/governance — organizations:ListPolicies) so an auditor can "
                    "see what is already restricted. Authoring one is an Organizations "
                    "change and belongs outside a fleet control."
                ),
            ),
            FleetActionCatalogRow(
                action=FleetActionId.RESTRICT_ROLE,
                label="Restrict IAM Role",
                achievable=Achievability.ACHIEVABLE,
                mechanism=(
                    "iam:PutRolePolicy — the same inline Deny, scoped to the ONE execution "
                    "role resolved from the agent id you name. THE ROLE IS THE UNIT, NOT "
                    "THE AGENT, and roles are shared by default because the AgentCore SDK "
                    "reuses one per workspace — so naming one agent can stop several. How "
                    "many is measured per request and listed as co_occupants on the dry "
                    "run. This row quotes no number on purpose: the occupancy figure it "
                    "used to state here was made false by the role-isolation migration and "
                    "went on rendering in the UI afterwards."
                ),
                undo="iam:DeleteRolePolicy (POST /govern/agent-killswitch/{agent_id}/disarm)",
            ),
            FleetActionCatalogRow(
                action=FleetActionId.SCOPE_AUTH,
                label="OAuth Scope Check",
                achievable=Achievability.NOT_ACHIEVABLE,
                missing=(
                    "There is no OAuth token on any request path in this deployment to "
                    "read a scope from — on EITHER of the two paths that could carry one. "
                    "At the gateway, measured 2026-10-23: the single gateway "
                    "(ai-trust-platform-gateway) has authorizerType=NONE and a null "
                    "authorizerConfiguration. At the runtimes, measured 2026-10-29: 0 of "
                    "31 AgentCore runtimes have an authorizerConfiguration at all. A Cedar "
                    "policy keyed on principal.getTag(\"scope\") would evaluate against an "
                    "attribute that is never populated — which in a default-deny engine "
                    "means it denies everything, and in a permit-only policy means it "
                    "matches nothing. Neither is a scope check. The tier stays "
                    "not-achievable as a ONE-CLICK FLEET action for that reason: with no "
                    "token arriving anywhere, there is nothing a fleet-wide assertion could "
                    "be true of."
                ),
                alternative=(
                    "TWO paths exist and they are independent — the second was missing from "
                    "this row until 2026-10-29, which made the gateway look like the only "
                    "way in. (1) PER GATEWAY: set authorizerType to CUSTOM_JWT with an OIDC "
                    "discovery URL (bedrock-agentcore:UpdateGateway), which puts a token on "
                    "the tool-call path for every target behind that gateway. (2) PER "
                    "RUNTIME, needing NO gateway change at all: "
                    "authorizerConfiguration.customJWTAuthorizer.allowedScopes on "
                    "bedrock-agentcore:UpdateAgentRuntime, which makes the RUNTIME itself "
                    "reject a caller whose token lacks the scope — enforced by AgentCore "
                    "before any Cedar policy is consulted, and reaching agents invoked "
                    "directly rather than through a gateway. discoveryUrl is REQUIRED "
                    "inside that block, so an OIDC issuer has to exist first; "
                    "allowedAudience, allowedClients and customClaims are optional "
                    "alongside it. " + _UPDATE_AGENT_RUNTIME_HAZARD
                ),
            ),
            FleetActionCatalogRow(
                action=FleetActionId.REQUIRE_FIELDS,
                label="Require Input Fields",
                achievable=Achievability.AUTHORING_ONLY,
                mechanism=(
                    "bedrock-agentcore:CreatePolicy / UpdatePolicy. The Cedar form is real "
                    "and this estate already uses it — the live Ava_Tool_Allowlist policy "
                    "ends `when { context has input }`, which IS a field-existence check."
                ),
                missing=(
                    "It is not a ONE-CLICK control, because the field name is the whole "
                    "policy and nothing in the control plane knows which context keys the "
                    "gateway actually sends. A forbid keyed on a field the gateway never "
                    "populates denies 100% of traffic — the same failure as attaching an "
                    "engine with no allow-list and watching 9 tools become 0. There is "
                    "also no guardrail member that can express it: of the six "
                    "(topic, content, word, sensitiveInformation, contextualGrounding, "
                    "automatedReasoning) not one asserts the PRESENCE of an input field."
                ),
                alternative=(
                    "Author it against the real context keys at /api/v1/policies, which "
                    "has Cedar validation, a preflight and a per-policy enable/disable."
                ),
            ),
            FleetActionCatalogRow(
                action=FleetActionId.PATTERN_MATCH,
                label="Input Pattern Filter",
                achievable=Achievability.ACHIEVABLE,
                mechanism=(
                    "bedrock:CreateGuardrailVersion to snapshot, then "
                    "bedrock:UpdateGuardrail adding one named regex to "
                    "sensitiveInformationPolicyConfig.regexesConfig. A genuine policy "
                    "edit: the regex is evaluated on every ApplyGuardrail call."
                ),
                undo=(
                    "bedrock:UpdateGuardrail with that one regex removed, plus the "
                    "snapshot version as a rollback reference "
                    "(POST .../fleet-actions/pattern-filter/undo)"
                ),
            ),
            FleetActionCatalogRow(
                action=FleetActionId.AGENT_FEDERATION,
                label="Multi-Agent Policy",
                achievable=Achievability.AUTHORING_ONLY,
                mechanism=(
                    "bedrock-agentcore:CreatePolicy — one Cedar policy per agent identity. "
                    "The write exists and the live engine holds 2 policies written this "
                    "way."
                ),
                missing=(
                    "Not performable as a fleet control. It needs a per-agent ARN and a "
                    "per-agent action list that only the operator has, and the policies it "
                    "writes are PERMITS — they widen access rather than restricting it, so "
                    "running one as an emergency control is backwards. A one-click version "
                    "would have to invent the action sets, and an invented permit is a "
                    "grant nobody reviewed."
                ),
                alternative="/api/v1/policies — per-policy CRUD with Cedar validation.",
            ),
            FleetActionCatalogRow(
                action=FleetActionId.CROSS_ACCOUNT,
                label="Cross-Account Access",
                achievable=Achievability.AUTHORING_ONLY,
                mechanism=(
                    "bedrock-agentcore:CreatePolicy, or PutResourcePolicy for a "
                    "resource-based trust. Both are real writes."
                ),
                missing=(
                    "Same two problems as Multi-Agent Policy, and the second one harder: "
                    "the input is a list of trusted account ids, which no fleet control can "
                    "derive, and the result is a PERMIT that grants cross-account "
                    "invocation. A button that widens a trust boundary does not belong "
                    "among emergency controls."
                ),
                alternative="/api/v1/policies, reviewed as an access change rather than an incident action.",
            ),
            # ── Added 2026-10-29: two AgentCore mechanics that existed with NO UI. ──
            #
            # They are here because an unrendered capability is indistinguishable from one
            # AWS does not have. The 0-of-31-runtimes-with-an-authorizer finding and the
            # 31-runtimes-PUBLIC finding were both unreadable while the only surface that
            # lists fleet controls did not mention that either knob was settable.
            FleetActionCatalogRow(
                action=FleetActionId.HARDEN_RUNTIME,
                label="Per-Agent Runtime Hardening",
                achievable=Achievability.AUTHORING_ONLY,
                mechanism=(
                    f"bedrock-agentcore:UpdateAgentRuntime — {len(_RUNTIME_HARDENING_KNOBS)} "
                    "settable per-runtime controls, all real and all reversible by resending "
                    "the previous value: "
                    + "; ".join(_RUNTIME_HARDENING_KNOBS)
                    + ". Scoped to ONE runtime, which makes it the only control in this "
                    "catalog whose blast radius is exactly the agent you name — unlike the "
                    "IAM-Deny actions, where the role is the unit and is shared."
                ),
                missing=(
                    "Not a one-click FLEET control, for one reason and one hazard. The "
                    "reason: every knob is a VALUE the operator has to choose. Measured "
                    "2026-10-29 by reading all 31 runtimes (ListAgentRuntimes paginated to "
                    "exhaustion, then GetAgentRuntime each, 0 errors): 31 of 31 carry a "
                    "lifecycleConfiguration and ALL 31 carry the IDENTICAL pair "
                    "idleRuntimeSessionTimeout=900, maxLifetime=28800 — i.e. the AgentCore "
                    "defaults, which means nobody has decided these values rather than that "
                    "they were chosen; 0 of 31 carry an authorizerConfiguration, and adding "
                    "one needs an OIDC discoveryUrl (a REQUIRED member of that block) that "
                    "this deployment does not have; and 0 of 31 set a "
                    "requestHeaderAllowlist, where UNSET means no allowlist rather than an "
                    "empty one, so writing [] would be a behaviour change disguised as a "
                    "tidy-up. The hazard: " + _UPDATE_AGENT_RUNTIME_HAZARD
                ),
                alternative=(
                    "Read the current values per runtime with "
                    "bedrock-agentcore:GetAgentRuntime (the whole settable surface comes "
                    "back, so there is no guessing involved in the READ), decide each value "
                    "deliberately, then apply read-modify-write ONE runtime at a time and "
                    "check agentRuntimeVersion advanced. The fleet surface at "
                    "/govern/fleet reports networkMode and authorizer presence per agent, "
                    "which is where to see which runtimes are still unhardened."
                ),
            ),
            FleetActionCatalogRow(
                action=FleetActionId.NETWORK_QUARANTINE,
                label="Network Quarantine (VPC)",
                # AUTHORING_ONLY rather than NOT_ACHIEVABLE, and the distinction is
                # deliberate: the AWS mechanism genuinely exists, so NOT_ACHIEVABLE - which
                # this enum defines as a statement about the API SURFACE - would be a
                # second false claim replacing the first. What is absent is a prerequisite
                # RESOURCE on this estate, which `missing` states with its measurement.
                achievable=Achievability.AUTHORING_ONLY,
                mechanism=(
                    "bedrock-agentcore:UpdateAgentRuntime with "
                    "networkConfiguration.networkMode=VPC and a networkModeConfig naming "
                    "the subnets and security groups the runtime may use. The enum is "
                    "exactly PUBLIC|VPC, and inside networkModeConfig BOTH `subnets` and "
                    "`securityGroups` are REQUIRED members — there is no VPC mode that "
                    "defaults either of them. requireServiceS3Endpoint is the third, "
                    "optional, member. Reversible by resending networkMode=PUBLIC."
                ),
                missing=(
                    "THE PREREQUISITE DOES NOT EXIST, and it is not the one you would "
                    "guess. " + _QUARANTINE_PREREQ_MEASUREMENT + ". Creating one is an "
                    "ec2:CreateSecurityGroup away, but it is a new network resource with "
                    "its own review, not something a fleet control should conjure during "
                    "an incident. Two further things make this unsafe as one click even "
                    "once an SG exists: a quarantined runtime whose subnets cannot reach "
                    "the services it needs does not report 'quarantined', it FAILS, and "
                    + _UPDATE_AGENT_RUNTIME_HAZARD
                    + " So a 200 here could mean quarantined, unchanged, or broken, and the "
                    "three are only distinguishable by re-reading the runtime."
                ),
                alternative=(
                    "Containment that works TODAY, with no new network resource: arm the "
                    "kill switch (Restrict IAM Role for one role, Kill Fleet for all of "
                    "them). An IAM Deny stops the agent acting mid-session, which is "
                    "strictly faster than a network change that only binds the next "
                    "connection — and it is reversible with one DeleteRolePolicy. Network "
                    "quarantine is the right tool for an agent you want to keep ALIVE but "
                    "isolated; for one you want stopped, the kill switch already does it."
                ),
            ),
        ]
        achievable = sum(1 for r in rows if r.achievable is Achievability.ACHIEVABLE)
        return FleetActionCatalogResponse(
            rows=rows,
            achievable_count=achievable,
            total=len(rows),
            note=(
                f"{achievable} of {len(rows)} fleet actions have a genuine, reversible AWS "
                "mechanism AND are wired to one in this build. The rest are reported with "
                "what is specifically missing rather than being hidden or greyed out: an "
                "action that cannot act must say why, and must never render as a success. "
                "Achievability here is a property of the AWS API surface, not of this "
                "deployment's IAM grants - the kill switch's armability probe measures "
                "that separately. Both numbers are derived from the rows; nothing in this "
                "catalog, this service or the frontend states either as a literal."
            ),
        )

    # ────────────────────────────── the fleet walk ──────────────────────────────

    def _walk_fleet(self) -> _FleetWalk:
        """Every agent, its execution role, and whether that picture is complete.

        Bounded by a count cap AND a monotonic deadline, with per-agent failures COUNTED
        rather than collapsed into an empty result - a systematic denial must leave a
        trace, not produce a fleet in which every role reads as unknown for no stated
        reason.
        """
        discovered = self._agentcore_svc.get_agents()
        if not discovered.live:
            return _FleetWalk(
                complete=False,
                inventory_live=False,
                note=(
                    "The agent inventory itself could not be read "
                    f"({discovered.note or 'no detail'}), so there is no fleet to describe "
                    "and no blast radius to compute. Every count is None, not 0: a failed "
                    "read is not a measured empty estate."
                ),
            )

        agents = discovered.agents
        notes: List[str] = []
        to_read = agents[:_FLEET_MAX_READS]
        deferred = agents[_FLEET_MAX_READS:]
        if deferred:
            notes.append(
                f"Execution-role resolution is capped at {_FLEET_MAX_READS} agent(s) per "
                f"request and {len(deferred)} fell outside it, so their roles are unknown. "
                "No live fleet action is permitted on this reading."
            )

        deadline = time.monotonic() + _FLEET_BUDGET_S
        timed_out = False

        def _one(a) -> _AgentRow:
            aid = self._prefixed_id(a.platform, a.id)
            row = _AgentRow(agent_id=aid, name=a.name or aid, platform=a.platform or "unknown")
            if time.monotonic() >= deadline:
                row.error = "Deadline"
                return row
            # Delegated to the kill switch's own resolver so the role this plan reasons
            # about is byte-for-byte the role the write will target.
            role_arn, _platform, _name, err = self._killswitch.resolve_execution_role(aid)
            row.role_arn = role_arn
            row.role_name = _role_name_from_arn(role_arn) if role_arn else None
            row.error = err or (None if role_arn else "NoRoleOnResource")
            return row

        rows: List[_AgentRow] = []
        if to_read:
            with ThreadPoolExecutor(max_workers=min(_FLEET_WORKERS, len(to_read))) as pool:
                for row in pool.map(_one, to_read):
                    rows.append(row)
                    if row.error == "Deadline":
                        timed_out = True

        # Deferred agents still appear as rows, with no role. Dropping them would make the
        # walk look complete over a subset, which is the one thing `complete` must not do.
        for a in deferred:
            rows.append(_AgentRow(
                agent_id=self._prefixed_id(a.platform, a.id),
                name=a.name or a.id,
                platform=a.platform or "unknown",
                error="NotAttempted",
            ))

        failures = sum(1 for r in rows if r.error)
        if timed_out:
            notes.append(
                f"The execution-role walk hit its {int(_FLEET_BUDGET_S)}s budget, so some "
                "roles are unknown and the blast radius below is a FLOOR."
            )
        if failures:
            codes = sorted({r.error for r in rows if r.error})
            notes.append(
                f"{failures} of {len(rows)} execution-role resolution(s) failed "
                f"({', '.join(c for c in codes if c)}). Error codes only - an AccessDenied "
                "message quotes the caller's own role ARN, which carries the account id."
            )

        by_role: Dict[str, List[_AgentRow]] = {}
        for r in rows:
            if r.role_name:
                by_role.setdefault(r.role_name, []).append(r)

        resolved = sum(1 for r in rows if r.role_name)
        complete = bool(rows) and resolved == len(rows) and not timed_out and not deferred

        notes.insert(
            0,
            f"{len(rows)} agent(s) on {len(by_role)} distinct execution role(s); "
            f"{resolved} role(s) resolved.",
        )
        return _FleetWalk(
            rows=rows,
            by_role=by_role,
            complete=complete,
            inventory_live=True,
            note=" ".join(notes),
            failures=failures,
        )

    @staticmethod
    def _prefixed_id(platform: str, bare_id: str) -> str:
        """`agentcore-<id>` / `bedrock-<id>` — the id every other Govern surface shows.

        Delegates to `core.agent_id.fleet_agent_id`. This method's body used to BE the
        conversion, and an identical copy lived in `govern_inventory_gate_service.py` —
        two definitions plus 17 inline f-strings across eight services, all minting the
        same id. "Converting in one place means a caller never re-derives a prefix and
        gets it wrong" was the right principle stated by a function that was itself one of
        nineteen places. The wrapper is kept so this class's own call sites and tests do
        not move in the same change.
        """
        return fleet_agent_id(platform, bare_id)

    @staticmethod
    def _co_occupants(members: List[_AgentRow], exclude_id: Optional[str] = None) -> List[RoleCoOccupant]:
        return [
            RoleCoOccupant(
                agent_id=m.agent_id,
                name=m.name,
                platform=m.platform,
                is_ava_machinery=m.ava_machinery,
            )
            for m in sorted(members, key=lambda x: x.name.lower())
            if m.agent_id != exclude_id
        ]

    def _blast_radius(
        self, walk: _FleetWalk, role_names: List[str], requested: Optional[int] = None
    ) -> BlastRadius:
        """The agents a set of roles reaches, counted as a SET of agent ids.

        A running sum per role would double-count an agent only if it occupied two roles,
        which cannot happen - but the set form also makes `agents` directly comparable to
        `agents_requested`, and that comparison IS the finding: 1 requested, 13 reached.
        """
        if not walk.inventory_live:
            return BlastRadius(complete=False, note=walk.note)

        touched: List[_AgentRow] = []
        seen: set[str] = set()
        for rn in role_names:
            for m in walk.by_role.get(rn, []):
                if m.agent_id not in seen:
                    seen.add(m.agent_id)
                    touched.append(m)

        return BlastRadius(
            roles=len(role_names),
            agents=len(touched),
            agents_requested=requested,
            agent_names=sorted(m.name for m in touched),
            ava_machinery=sorted(m.name for m in touched if m.ava_machinery),
            default_service_roles=sorted(
                rn for rn in role_names if _DEFAULT_SERVICE_ROLE_MARKER in rn
            ),
            complete=walk.complete,
            note=walk.note,
        )

    # ─────────────────────────── action 1: kill the fleet ───────────────────────────

    def kill_fleet(
        self,
        request: KillFleetRequest,
        requested_by: Optional[str] = None,
        undo: bool = False,
    ) -> FleetActionResponse:
        """Deny (or un-deny) every execution role in the fleet.

        One `arm()` / `disarm()` per ROLE, through one representative agent, for the reason
        in this module's docstring. `undo=True` runs `disarm()` over the same role set, so
        the reversal walks the identical enumeration rather than a remembered list that
        could have gone stale.
        """
        walk = self._walk_fleet()
        label = self._kill_label(walk, undo)
        aws_ops = ["iam:DeleteRolePolicy"] if undo else ["iam:PutRolePolicy"]
        undo_desc = UndoDescriptor(
            available=True,
            aws_api="iam:DeleteRolePolicy",
            endpoint="POST /govern/fleet-actions/kill/undo",
            detail=(
                f"Deletes the inline policy {KILLSWITCH_POLICY_NAME} from every role this "
                "action wrote to, restoring each role's own grants. Dry run by default, "
                "symmetrically with the kill itself - it is still a real IAM write."
            ),
        )

        refusal = self._fleet_refusal(walk, request, undo)
        if refusal:
            return FleetActionResponse(
                action=FleetActionId.KILL, label=label,
                achievable=Achievability.ACHIEVABLE,
                dry_run=request.dry_run, outcome=ActionOutcome.REFUSED,
                aws_operations=aws_ops, targets=[],
                blast_radius=self._blast_radius(walk, sorted(walk.by_role)),
                undo=undo_desc, refusal_reason=refusal,
                reason=request.reason, requested_by=requested_by, region=self.region,
                note="No AWS write was made. A refusal is a precondition failure, not a finding about the estate.",
            )

        role_names = sorted(walk.by_role)
        targets: List[ActionTarget] = []
        for rn in role_names:
            members = walk.by_role[rn]
            targets.append(self._apply_to_role(
                role_name=rn, members=members, representative=members[0],
                reason=request.reason, dry_run=request.dry_run,
                requested_by=requested_by, undo=undo,
                extra=(
                    " This is a DEFAULT SERVICE ROLE: it has "
                    f"{len(members)} occupant(s) today, but AWS assigns it to future "
                    "harness deployments, so a Deny here binds an agent that does not "
                    "exist yet."
                    if _DEFAULT_SERVICE_ROLE_MARKER in rn else ""
                ),
            ))

        radius = self._blast_radius(walk, role_names, requested=len(walk.rows))
        return self._finish(
            action=FleetActionId.KILL, label=label,
            dry_run=request.dry_run, targets=targets, radius=radius,
            aws_ops=aws_ops, undo_desc=undo_desc,
            reason=request.reason, requested_by=requested_by,
            extra_note=self._fleet_note(radius, undo),
        )

    @staticmethod
    def _kill_label(walk: _FleetWalk, undo: bool) -> str:
        """The kill action's label, with its SCOPE taken from the measured walk.

        THE DEFECT THIS REPLACES. The label was the constant "Kill All Agents". "All" was
        a defensible reading when one execution role carried thirteen agents and eighteen
        roles carried the estate - the word described something an operator could not
        otherwise see. After role isolation moved twelve agents onto per-agent roles, "All"
        was still rendered on a request whose actual reach the same response had already
        measured and reported two fields away in `blast_radius`. A label that disagrees
        with the response it is attached to is worse than a vague one.

        So the scope word is now DERIVED, never written down:

          * measured and complete  -> "N agent(s) on M execution role(s)"
          * measured but a FLOOR   -> "at least N agent(s) on M execution role(s)"
          * inventory unreadable   -> "scope NOT measured"

        The third arm is the one that matters. It says NOT MEASURED, not "0" and not
        "All": a failed inventory read is not an empty estate, and it is certainly not a
        licence to claim total coverage. A live run is refused in that state anyway
        (`_fleet_refusal`), so this label only ever appears on a refusal or a dry run -
        which is exactly when the operator needs to be told the number is absent.
        """
        base = "Kill Fleet" + (" — undo" if undo else "")
        if not walk.inventory_live or not walk.rows:
            return f"{base} — scope NOT measured"
        agents = len({r.agent_id for rs in walk.by_role.values() for r in rs})
        roles = len(walk.by_role)
        qualifier = "" if walk.complete else "at least "
        return f"{base} — {qualifier}{agents} agent(s) on {roles} execution role(s)"

    def _fleet_refusal(
        self, walk: _FleetWalk, request: KillFleetRequest, undo: bool
    ) -> Optional[str]:
        """Why a fleet-wide run must be refused, or None to proceed."""
        if not walk.inventory_live:
            return (
                "Refused: the agent inventory could not be read, so the set of execution "
                "roles to act on is unknown. Nothing was attempted."
            )
        if not walk.by_role:
            return (
                "Refused: no agent in the fleet resolved to an execution role, so there is "
                "nothing to write a Deny to. This is a failed measurement, not an empty "
                "fleet."
            )
        if request.dry_run:
            # A plan is always allowed. Its whole purpose is to show the operator the
            # blast radius they are being asked to acknowledge, including when the walk is
            # incomplete - the incompleteness is part of what they need to read.
            return None
        if not walk.complete:
            return (
                "Refused: the fleet-wide execution-role walk did not complete, so the "
                f"blast radius is a FLOOR ({walk.failures} of {len(walk.rows)} agent(s) "
                "unresolved). An agent whose role is unknown may be sitting on a role "
                "about to be denied. Nothing was attempted; re-run the plan once the walk "
                "resolves."
            )
        if not request.acknowledge_blast_radius:
            n_agents = len({r.agent_id for rs in walk.by_role.values() for r in rs})
            return (
                f"Refused: a live fleet action denies {len(walk.by_role)} execution role(s) "
                f"carrying {n_agents} agent(s), and `acknowledge_blast_radius` was not "
                "set. Read the dry run's target list - including AVA's own eval and demo "
                "agents and any default service role - then send "
                "acknowledge_blast_radius=true. Nothing was attempted."
                + (" (Undo is subject to the same acknowledgement, deliberately: removing"
                   " a containment during an incident is as consequential as applying it.)"
                   if undo else "")
            )
        return None

    @staticmethod
    def _fleet_note(radius: BlastRadius, undo: bool) -> str:
        bits: List[str] = []
        if radius.ava_machinery:
            bits.append(
                f"{len(radius.ava_machinery)} agent(s) in this radius are AVA's OWN "
                f"machinery ({', '.join(radius.ava_machinery)}). `universal_router` is "
                "invoked by demo-up.sh --traces and the others are eval/test "
                "infrastructure, so this "
                + ("restores" if undo else "breaks")
                + " AVA's own demo path. Disclosed rather than exempted, because a fleet "
                  "kill that quietly skips agents reports a blast radius it did not apply "
                  "- an exemption has to be something you ask for and acknowledge, not a "
                  "default."
            )
        if radius.default_service_roles:
            bits.append(
                f"{len(radius.default_service_roles)} DEFAULT service role(s) are in the "
                f"radius ({', '.join(radius.default_service_roles)}). AWS assigns these to "
                "agents that do not exist yet, so a Deny there is a trap for a later "
                "deployment rather than a contained action."
            )
        return " ".join(bits)

    # ──────────────────────── action 2: restrict ONE role ────────────────────────

    def restrict_role(
        self, request: RestrictRoleRequest, requested_by: Optional[str] = None
    ) -> FleetActionResponse:
        """Deny the single execution role resolved from one agent id.

        THE SUBTLE ONE. The caller names an agent; the write lands on a ROLE; and on this
        estate one role carries thirteen agents, ten of them registered and compliant. So
        this resolves the role, lists EVERY other occupant, and refuses a live run that has
        not acknowledged them. Reporting "restricted 1 agent" after denying thirteen would
        be wrong by an order of magnitude.
        """
        walk = self._walk_fleet()
        label = "Restrict IAM Role"
        undo_desc = UndoDescriptor(
            available=True,
            aws_api="iam:DeleteRolePolicy",
            endpoint=f"POST /govern/agent-killswitch/{request.agent_id}/disarm",
            detail=(
                f"Deletes {KILLSWITCH_POLICY_NAME} from the same role, restoring its own "
                "grants for every occupant. The existing kill-switch disarm endpoint IS "
                "the undo - there is no second removal path to get out of step with it."
            ),
        )

        role_arn, platform, agent_name, resolve_error = self._killswitch.resolve_execution_role(
            request.agent_id
        )
        role_name = _role_name_from_arn(role_arn) if role_arn else None

        def _refused(msg: str, radius: Optional[BlastRadius] = None) -> FleetActionResponse:
            return FleetActionResponse(
                action=FleetActionId.RESTRICT_ROLE, label=label,
                achievable=Achievability.ACHIEVABLE, dry_run=request.dry_run,
                outcome=ActionOutcome.REFUSED, aws_operations=["iam:PutRolePolicy"],
                targets=[], blast_radius=radius, undo=undo_desc, refusal_reason=msg,
                reason=request.reason, requested_by=requested_by, region=self.region,
                note="No AWS write was made.",
            )

        if resolve_error or not role_arn:
            return _refused(
                f"Refused: no execution role could be resolved for {request.agent_id}"
                + (f" ({resolve_error})" if resolve_error else "")
                + ". Without the role there is nothing to deny. Reported as a refusal "
                  "rather than a clean result, because the agent may well be acting."
            )
        if not role_name:
            return _refused(
                f"Refused: the execution role ARN {mask_arn(role_arn)!r} is not in a shape "
                "PutRolePolicy accepts (it needs a role name). Refused rather than guessed: "
                "writing to the wrong role is worse than not writing."
            )

        members = walk.by_role.get(role_name, [])
        co = self._co_occupants(members, exclude_id=request.agent_id)
        radius = self._blast_radius(walk, [role_name], requested=1)

        if not request.dry_run:
            if not walk.inventory_live:
                return _refused(
                    "Refused: the agent inventory could not be read, so who ELSE occupies "
                    f"role {role_name} is unknown. A role's co-occupants are the blast "
                    "radius, and an unknown blast radius cannot be consented to.",
                    radius,
                )
            if not walk.complete:
                return _refused(
                    f"Refused: the fleet-wide role walk did not complete, so the list of "
                    f"agents sharing {role_name} is a FLOOR ({walk.failures} of "
                    f"{len(walk.rows)} unresolved). An unresolved agent may share this "
                    "role.",
                    radius,
                )
            if co and not request.acknowledge_co_occupants:
                named = ", ".join(f"{c.name} ({c.platform})" for c in co[:12])
                more = f" and {len(co) - 12} more" if len(co) > 12 else ""
                return _refused(
                    f"Refused: role {role_name} is shared. Denying it stops "
                    f"{len(co) + 1} agent(s), not the 1 you named - the other {len(co)} "
                    f"are: {named}{more}. This is the AgentCore SDK reusing one role per "
                    "workspace, not a misconfiguration. Send "
                    "acknowledge_co_occupants=true to proceed. Nothing was attempted.",
                    radius,
                )

        target = self._apply_to_role(
            role_name=role_name,
            members=members or [_AgentRow(
                agent_id=request.agent_id, name=agent_name or request.agent_id,
                platform=platform or "unknown", role_arn=role_arn, role_name=role_name,
            )],
            representative=_AgentRow(
                agent_id=request.agent_id, name=agent_name or request.agent_id,
                platform=platform or "unknown", role_arn=role_arn, role_name=role_name,
            ),
            reason=request.reason, dry_run=request.dry_run,
            requested_by=requested_by, undo=False,
            exclude_agent_id=request.agent_id,
            extra=(
                f" This role carries {len(co) + 1} agent(s) in total; the other {len(co)} "
                "are listed under co_occupants and are stopped too."
                if co else
                " No other fleet agent resolved to this role, so the effect is confined to "
                "the named agent."
            ) + (
                " It is also a DEFAULT SERVICE ROLE, which AWS assigns to future harness "
                "deployments."
                if _DEFAULT_SERVICE_ROLE_MARKER in role_name else ""
            ),
        )

        return self._finish(
            action=FleetActionId.RESTRICT_ROLE, label=label,
            dry_run=request.dry_run, targets=[target], radius=radius,
            aws_ops=["iam:PutRolePolicy"], undo_desc=undo_desc,
            reason=request.reason, requested_by=requested_by,
            extra_note=(
                f"You named 1 agent; {radius.agents if radius.agents is not None else 'an unknown number of'} "
                "agent(s) are affected, because the execution role is the unit of "
                "enforcement. That gap is the point of this response."
            ),
        )

    def _apply_to_role(
        self,
        role_name: str,
        members: List[_AgentRow],
        representative: _AgentRow,
        reason: str,
        dry_run: bool,
        requested_by: Optional[str],
        undo: bool,
        extra: str = "",
        exclude_agent_id: Optional[str] = None,
    ) -> ActionTarget:
        """One role's plan or outcome, produced by delegating to the kill switch.

        The kill switch re-resolves the execution role for itself rather than accepting
        one. That is a genuine independent second read and it is also a SEAM: this method
        proved a blast radius for one role, and if `arm()` resolved a different one then
        that proof does not cover what got written. Compared on the masked tail (which is
        what LimbResult.target carries) and reported as a WARNING on the target, not
        swallowed.

        THE RACE IS NOW PREVENTED, NOT MERELY RECORDED (2026-11-02). The paragraph that
        used to sit here said preventing it "needs `arm()` to accept an expected-role
        argument, which is a change to a shared mechanism and is reported rather than
        taken". That change had ALREADY been taken: `arm()` and `disarm()` both accept
        `expected_role`, and `_expected_role_refusal`'s docstring names "the fleet controls
        build a blast radius for one role" as one of the two reasons it exists. The
        explanation had become the reason nobody wired it up - this repo's documented
        propagation failure mode, where a comment written as the record of a decision is
        restated by the next author as the current state.

        So `representative.role_arn` is passed as `expected_role` on both limbs. When the
        agent no longer resolves to the role this method proved a blast radius for, the
        access-revocation limb is REFUSED and nothing is written. `None` is passed through
        unchanged when the role could not be resolved: no role was proved, so there is no
        expectation to state, and the kill switch treats absent as exactly that.

        ONE VISIBLE BEHAVIOUR CHANGE. `_expected_role_refusal` runs BEFORE the dry_run
        branch, so a PREVIEW for an agent whose role has moved now returns a FAILED
        `ExpectedRoleMismatch` limb instead of a PLANNED one. That is correct - the plan
        shown would not be the plan executed - but it is new, and the mismatch comparison
        below is retained as a second, independent check rather than deleted: it covers
        the case where the role moves between the refusal check and the write.

        `exclude_agent_id` is None for a fleet-wide kill, so `co_occupants` lists EVERY
        agent on the role - the target there is the role itself and the operator needs the
        whole list. A per-agent action passes the id it was given, so the field means "the
        OTHERS this also stops", which is the number that makes the 1-vs-13 gap readable.
        """
        aws_api = "iam:DeleteRolePolicy" if undo else "iam:PutRolePolicy"
        co = self._co_occupants(members, exclude_id=exclude_agent_id)

        # PIN THE ROLE THIS METHOD PROVED A BLAST RADIUS FOR. `representative.role_arn` is
        # the role `_co_occupants` was computed over; if the agent has since moved, that
        # proof does not cover what would be written, so the kill switch refuses instead of
        # redirecting the write. None when the role could not be read - absent means "no
        # expectation stated", which is the truthful request when nothing was proved.
        if undo:
            ks = self._killswitch.disarm(
                representative.agent_id, requested_by=requested_by, dry_run=dry_run,
                expected_role=representative.role_arn,
            )
        else:
            ks = self._killswitch.arm(
                representative.agent_id,
                AgentKillSwitchRequest(reason=f"Fleet control: {reason}", dry_run=dry_run),
                requested_by=requested_by,
                expected_role=representative.role_arn,
            )

        limb = next((l for l in ks.limbs if l.limb.value == "access_revocation"), None)
        limb_outcome = limb.outcome.value if limb else None
        if limb_outcome == "applied":
            outcome = TargetOutcome.APPLIED
        elif limb_outcome == "planned":
            outcome = TargetOutcome.PLANNED
        elif limb_outcome in ("failed", "unavailable", None):
            outcome = TargetOutcome.FAILED
        else:
            outcome = TargetOutcome.SKIPPED

        targeted = limb.target if limb else None
        expected = mask_arn(representative.role_arn) if representative.role_arn else None
        mismatch = bool(targeted and expected and targeted != expected)
        if mismatch:
            logger.error(
                "FLEET ACTION ROLE MISMATCH: role %s was planned against %s but the kill "
                "switch targeted %s. The blast radius does not cover what was acted on. "
                "dry_run=%s",
                role_name, expected, targeted, dry_run,
            )

        verb = "Would delete" if (undo and dry_run) else (
            "Deleted" if undo else ("Would attach" if dry_run else "Attached")
        )
        detail = (
            f"{verb} inline policy {KILLSWITCH_POLICY_NAME} "
            f"{'from' if undo else 'to'} role {role_name}, via the agent kill switch "
            f"(representative agent {representative.agent_id}). "
            + (
                "Restores every grant the role had, for all of its occupants."
                if undo else
                "IAM Deny overrides the role's existing Allows, so every agent on this "
                "role stops acting mid-session, not at its next invocation."
            )
            + extra
            + (
                f" WARNING: the kill switch re-resolved this agent's role as {targeted}, "
                f"which is NOT the {expected} this plan analysed. Treat the blast radius "
                "as unverified."
                if mismatch else ""
            )
            + (f" Limb detail: {limb.detail}" if limb and outcome is TargetOutcome.FAILED else "")
        )

        return ActionTarget(
            kind="execution-role",
            identifier=role_name,
            aws_api=aws_api,
            outcome=outcome,
            detail=detail,
            error_code=(limb.error_code if limb else "NoRevocationLimbReported"),
            co_occupants=co,
            prior_value=None,
        )

    # ───────────────────────── action 3: LOG_ONLY mode ─────────────────────────

    def set_log_only(
        self, request: LogOnlyRequest, requested_by: Optional[str] = None
    ) -> FleetActionResponse:
        """Move every Cedar policy in the engine(s) to LOG_ONLY, or back to ACTIVE.

        `UpdatePolicy`, per policy - NOT `UpdatePolicyEngine`, which carries no mode. The
        PRIOR mode of each policy is read and returned in `prior_value`, which is what
        makes the undo exact instead of an assumption that everything used to be ACTIVE.
        """
        label = "LOG_ONLY Mode"
        mode = (request.mode or "").strip().upper()
        undo_desc = UndoDescriptor(
            available=True,
            aws_api="bedrock-agentcore:UpdatePolicy",
            endpoint="POST /govern/fleet-actions/log-only  (mode=ACTIVE)",
            detail=(
                "The same call with the enforcementMode recorded in `prior_value` before "
                "the change. Every target row carries its own prior mode, so a mixed "
                "engine is restored exactly rather than being flattened to ACTIVE."
            ),
        )

        def _resp(outcome, targets=None, refusal=None, note="") -> FleetActionResponse:
            return FleetActionResponse(
                action=FleetActionId.LOG_ONLY, label=label,
                achievable=Achievability.ACHIEVABLE, dry_run=request.dry_run,
                outcome=outcome,
                aws_operations=[
                    "bedrock-agentcore:ListPolicyEngines",
                    "bedrock-agentcore:ListPolicies",
                    "bedrock-agentcore:UpdatePolicy",
                ],
                targets=targets or [], undo=undo_desc, refusal_reason=refusal,
                reason=request.reason, requested_by=requested_by, region=self.region,
                note=note,
            )

        if mode not in _ENFORCEMENT_MODES:
            return _resp(
                ActionOutcome.REFUSED,
                refusal=(
                    f"Refused: mode {request.mode!r} is not an AWS enforcementMode. The "
                    f"enum is exactly {sorted(_ENFORCEMENT_MODES)}. Refused here rather "
                    "than passed to botocore, so the message names the accepted values "
                    "instead of surfacing a ParamValidationError as a 500."
                ),
                note="No AWS call was made.",
            )

        try:
            ac = self._agentcore_control()
            engines = self._list_engines(ac, request.policy_engine_id)
        except (BotoCoreError, ClientError) as e:
            code = self._error_code(e)
            return _resp(
                ActionOutcome.UNAVAILABLE,
                refusal=(
                    f"The policy engines could not be listed ({code}), so which Cedar "
                    "policies exist is unknown. This is NOT a finding that the engine is "
                    "unenforced."
                ),
                note="No AWS write was made.",
            )

        if not engines:
            return _resp(
                ActionOutcome.REFUSED,
                refusal=(
                    "Refused: no policy engine was found"
                    + (f" matching {request.policy_engine_id!r}" if request.policy_engine_id else "")
                    + f" in {self.region}. There is no enforcementMode to change. An "
                      "engine that does not exist is not an engine in LOG_ONLY."
                ),
                note="No AWS write was made.",
            )

        # Is the engine on a request path at all? A mode change on an engine no gateway
        # references is a real write with no behavioural effect, and an operator must be
        # told which of the two they are doing. Best-effort: an unreadable gateway list
        # degrades this sentence, never the action.
        attachment = self._engine_attachment(ac, [e["policyEngineId"] for e in engines])

        targets: List[ActionTarget] = []
        for eng in engines:
            eid = eng["policyEngineId"]
            try:
                policies = self._list_policies(ac, eid)
            except (BotoCoreError, ClientError) as e:
                targets.append(ActionTarget(
                    kind="policy-engine", identifier=eng.get("name") or eid,
                    aws_api="bedrock-agentcore:ListPolicies",
                    outcome=TargetOutcome.FAILED,
                    detail=(
                        f"The policies in engine {eng.get('name') or eid} could not be "
                        "listed, so none of them was touched. The engine's own mode is "
                        "unchanged because there is no such field."
                    ),
                    error_code=self._error_code(e),
                ))
                continue

            if not policies:
                targets.append(ActionTarget(
                    kind="policy-engine", identifier=eng.get("name") or eid,
                    aws_api="bedrock-agentcore:ListPolicies",
                    outcome=TargetOutcome.SKIPPED,
                    detail=(
                        f"Engine {eng.get('name') or eid} holds no policies, so there is "
                        "nothing to set a mode on. An empty engine in a default-deny "
                        "configuration denies everything regardless of mode."
                    ),
                ))
                continue

            for pol in policies:
                targets.append(self._set_policy_mode(
                    ac, eid, pol, mode, request.dry_run, attachment.get(eid)
                ))

        changed = [t for t in targets if t.outcome is TargetOutcome.APPLIED]
        if changed:
            logger.warning(
                "FLEET LOG_ONLY: %d Cedar policy(ies) set to %s by=%s reason=%r",
                len(changed), mode, requested_by or "unknown", request.reason,
            )

        return self._finish(
            action=FleetActionId.LOG_ONLY, label=label,
            dry_run=request.dry_run, targets=targets, radius=None,
            aws_ops=[
                "bedrock-agentcore:ListPolicyEngines",
                "bedrock-agentcore:ListPolicies",
                "bedrock-agentcore:UpdatePolicy",
            ],
            undo_desc=undo_desc, reason=request.reason, requested_by=requested_by,
            extra_note=(
                f"Target mode {mode}. "
                + (
                    "This engine IS referenced by a gateway, so the change takes effect on "
                    "a live request path: in LOG_ONLY a Cedar forbid is recorded and NOT "
                    "enforced, which means a policy that was blocking a tool stops "
                    "blocking it."
                    if any(attachment.values()) else
                    "NOTE: no gateway in this region references these engines, so the "
                    "write is real but changes no request outcome. A mode change on a "
                    "detached engine is not a control."
                )
                + " `enforcementMode` is a POLICY field: UpdatePolicyEngine's whole input "
                  "shape is {policyEngineId, description} and cannot carry it. A third, "
                  "separate LOG_ONLY exists on the gateway's policyEngineConfiguration.mode "
                  "and is NOT what this action sets."
            ),
        )

    def _list_engines(self, ac, only_id: Optional[str]) -> List[dict]:
        """Policy engines in this region, optionally narrowed to one.

        A caller-supplied id can only ever NARROW the set - the filter is applied to the
        listed result rather than trusted as a target, so naming an id is not a way to
        reach an engine the listing did not return.
        """
        engines: List[dict] = []
        token: Optional[str] = None
        while True:
            kwargs: dict = {"maxResults": 100}
            if token:
                kwargs["nextToken"] = token
            resp = ac.list_policy_engines(**kwargs)
            engines.extend(resp.get("policyEngines") or [])
            token = resp.get("nextToken")
            if not token or len(engines) >= 500:
                break
        if only_id:
            engines = [e for e in engines if e.get("policyEngineId") == only_id]
        return engines

    @staticmethod
    def _list_policies(ac, engine_id: str) -> List[dict]:
        policies: List[dict] = []
        token: Optional[str] = None
        while True:
            kwargs: dict = {"policyEngineId": engine_id, "maxResults": 100}
            if token:
                kwargs["nextToken"] = token
            resp = ac.list_policies(**kwargs)
            policies.extend(resp.get("policies") or [])
            token = resp.get("nextToken")
            if not token or len(policies) >= 500:
                break
        return policies

    def _engine_attachment(self, ac, engine_ids: List[str]) -> Dict[str, Optional[str]]:
        """engine id -> the gateway mode referencing it, or None when nothing references it.

        Best effort by construction. A denied gateway list must degrade the SENTENCE about
        enforcement, never the action: an unreadable attachment is "unknown whether this is
        on a request path", which is different from "it is not".
        """
        out: Dict[str, Optional[str]] = {eid: None for eid in engine_ids}
        try:
            gws = (ac.list_gateways(maxResults=100) or {}).get("items") or []
        except (BotoCoreError, ClientError) as e:
            logger.info("Gateway attachment unreadable (%s); reporting unknown", self._error_code(e))
            return out
        for gw in gws:
            gid = gw.get("gatewayId")
            if not gid:
                continue
            try:
                cfg = (ac.get_gateway(gatewayIdentifier=gid) or {}).get(
                    "policyEngineConfiguration"
                ) or {}
            except (BotoCoreError, ClientError):
                continue
            arn = cfg.get("arn") or ""
            for eid in engine_ids:
                if eid and eid in arn:
                    out[eid] = cfg.get("mode") or "attached"
        return out

    def _set_policy_mode(
        self, ac, engine_id: str, policy: dict, mode: str, dry_run: bool,
        gateway_mode: Optional[str],
    ) -> ActionTarget:
        pid = policy.get("policyId") or ""
        pname = policy.get("name") or pid
        prior = policy.get("enforcementMode") or None
        path = (
            f" The engine is referenced by a gateway in {gateway_mode} mode, so this is a "
            "live request path."
            if gateway_mode else
            " No gateway references this engine, so the write is real but changes no "
            "request outcome."
        )

        if prior == mode:
            return ActionTarget(
                kind="cedar-policy", identifier=pname,
                aws_api="bedrock-agentcore:UpdatePolicy",
                outcome=TargetOutcome.SKIPPED,
                detail=(
                    f"Policy {pname} is already at enforcementMode={mode}, so no call was "
                    "made. Reported as skipped rather than applied: a no-op is not a change."
                ),
                prior_value=prior,
            )

        if dry_run:
            return ActionTarget(
                kind="cedar-policy", identifier=pname,
                aws_api="bedrock-agentcore:UpdatePolicy",
                outcome=TargetOutcome.PLANNED,
                detail=(
                    f"Would call UpdatePolicy on {pname} moving enforcementMode "
                    f"{prior or 'unknown'} -> {mode}. The Cedar statement is NOT resent: "
                    "UpdatePolicy requires only policyEngineId and policyId, so the "
                    "definition is left exactly as it is."
                    + (
                        " In LOG_ONLY this policy's decisions are recorded and not "
                        "enforced, so anything it forbids becomes allowed."
                        if mode == "LOG_ONLY" else
                        " In ACTIVE this policy's decisions are enforced again."
                    )
                    + path
                ),
                prior_value=prior,
            )

        try:
            ac.update_policy(
                policyEngineId=engine_id, policyId=pid, enforcementMode=mode
            )
            return ActionTarget(
                kind="cedar-policy", identifier=pname,
                aws_api="bedrock-agentcore:UpdatePolicy",
                outcome=TargetOutcome.APPLIED,
                detail=(
                    f"Policy {pname} moved from enforcementMode {prior or 'unknown'} to "
                    f"{mode}. Reverse it by sending mode={prior or 'ACTIVE'}."
                    + path
                ),
                prior_value=prior,
            )
        except (BotoCoreError, ClientError) as e:
            code = self._error_code(e)
            return ActionTarget(
                kind="cedar-policy", identifier=pname,
                aws_api="bedrock-agentcore:UpdatePolicy",
                outcome=TargetOutcome.FAILED,
                detail=(
                    f"UpdatePolicy on {pname} failed with {code}; it is STILL at "
                    f"enforcementMode={prior or 'unknown'}. Commonly a missing "
                    "bedrock-agentcore:UpdatePolicy grant on this backend's role."
                ),
                error_code=code,
                prior_value=prior,
            )

    # ──────────────────── action 4: guardrail input pattern filter ────────────────────

    def set_pattern_filter(
        self,
        request: PatternFilterRequest,
        requested_by: Optional[str] = None,
        undo: bool = False,
    ) -> FleetActionResponse:
        """Add (or remove) one named regex on a guardrail's sensitive-information policy.

        THE ASYMMETRY THAT MAKES THIS DANGEROUS. `UpdateGuardrail` is a FULL REPLACEMENT:
        it requires `name`, `blockedInputMessaging` and `blockedOutputsMessaging`, and any
        policy block it is not given is DROPPED. So a one-regex edit means reading all six
        blocks with `GetGuardrail` and sending all six back. If any field cannot be
        round-tripped faithfully this method REFUSES rather than writing a guardrail with a
        silently missing policy - a weakened guardrail that still reports as configured is
        precisely the fabricated-protection defect this whole change is fixing.

        `CreateGuardrailVersion` runs FIRST on a live edit, so there is an immutable
        snapshot to roll back to even if the undo path itself is unavailable later.
        """
        label = "Input Pattern Filter" + (" — undo" if undo else "")
        action = (request.action or "").strip().upper()
        aws_ops = ["bedrock:GetGuardrail", "bedrock:UpdateGuardrail"]
        if not undo:
            aws_ops.insert(1, "bedrock:CreateGuardrailVersion")
        undo_desc = UndoDescriptor(
            available=True,
            aws_api="bedrock:UpdateGuardrail",
            endpoint="POST /govern/fleet-actions/pattern-filter/undo",
            detail=(
                f"Re-reads the guardrail, drops the single regex named "
                f"{request.pattern_name!r} and writes every other block back unchanged. "
                "The version created before the edit is an independent rollback reference: "
                "a published guardrail version is immutable, so it survives any later "
                "mistake in this code path."
            ),
        )

        def _resp(outcome, targets=None, refusal=None, note="") -> FleetActionResponse:
            return FleetActionResponse(
                action=FleetActionId.PATTERN_MATCH, label=label,
                achievable=Achievability.ACHIEVABLE, dry_run=request.dry_run,
                outcome=outcome, aws_operations=aws_ops, targets=targets or [],
                undo=undo_desc, refusal_reason=refusal, reason=request.reason,
                requested_by=requested_by, region=self.region, note=note,
            )

        if not undo and action not in _REGEX_ACTIONS:
            return _resp(
                ActionOutcome.REFUSED,
                refusal=(
                    f"Refused: action {request.action!r} is not a guardrail regex action. "
                    f"The enum is exactly {sorted(_REGEX_ACTIONS)}."
                ),
                note="No AWS call was made.",
            )

        try:
            bedrock = self._bedrock()
            # DRAFT explicitly: the working copy is what UpdateGuardrail edits, and reading
            # a published version then writing it back would silently revert any DRAFT-only
            # change someone else made.
            current = bedrock.get_guardrail(
                guardrailIdentifier=request.guardrail_id, guardrailVersion="DRAFT"
            )
        except (BotoCoreError, ClientError) as e:
            code = self._error_code(e)
            return _resp(
                ActionOutcome.UNAVAILABLE,
                refusal=(
                    f"Guardrail {request.guardrail_id} could not be read ({code}), so the "
                    "six policy blocks that must be resent are unknown. Refusing rather "
                    "than writing a partial guardrail: UpdateGuardrail drops any block it "
                    "is not given."
                ),
                note="No AWS write was made.",
            )

        try:
            params, carried = self._guardrail_update_params(current)
        except ValueError as e:
            return _resp(
                ActionOutcome.REFUSED,
                refusal=(
                    f"Refused: {e} UpdateGuardrail is a full replacement, so a field this "
                    "code cannot round-trip would be silently dropped, leaving a guardrail "
                    "weaker than the one an operator believes is configured."
                ),
                note="No AWS write was made.",
            )

        existing = list(
            ((current.get("sensitiveInformationPolicy") or {}).get("regexes")) or []
        )
        others = [r for r in existing if r.get("name") != request.pattern_name]
        mine = next((r for r in existing if r.get("name") == request.pattern_name), None)

        if undo:
            if mine is None:
                return _resp(
                    ActionOutcome.UNAVAILABLE,
                    refusal=(
                        f"No regex named {request.pattern_name!r} is present on guardrail "
                        f"{current.get('name') or request.guardrail_id}, so there is "
                        "nothing to remove. Reported as unavailable rather than success: "
                        "the desired end state holds, but this call did not bring it about "
                        "and may be pointing at the wrong guardrail."
                    ),
                    note="No AWS write was made.",
                )
            new_regexes = others
            verb_detail = (
                f"remove regex {request.pattern_name!r} (pattern "
                f"{mine.get('pattern')!r}, action {mine.get('action')}), leaving "
                f"{len(others)} other regex(es) untouched"
            )
        else:
            entry = {
                "name": request.pattern_name,
                "pattern": request.pattern,
                "action": action,
                "description": (
                    "Added by AVA Fleet Controls. Reversible via the pattern-filter undo "
                    "endpoint."
                ),
            }
            new_regexes = others + [entry]
            verb_detail = (
                f"{'replace' if mine else 'add'} regex {request.pattern_name!r} with "
                f"pattern {request.pattern!r} and action {action}"
                + (
                    f" (it already exists with pattern {mine.get('pattern')!r}; the name is "
                    "fixed and AVA-prefixed so re-running replaces rather than accumulates)"
                    if mine else ""
                )
                + f", alongside {len(others)} existing regex(es) which are resent unchanged"
            )

        gname = current.get("name") or request.guardrail_id
        if request.dry_run:
            return self._finish(
                action=FleetActionId.PATTERN_MATCH, label=label,
                dry_run=True,
                targets=[ActionTarget(
                    kind="guardrail", identifier=gname,
                    aws_api="bedrock:UpdateGuardrail",
                    outcome=TargetOutcome.PLANNED,
                    detail=(
                        (
                            "Would call CreateGuardrailVersion first to snapshot the "
                            "current DRAFT, then UpdateGuardrail to "
                            if not undo else
                            "Would call UpdateGuardrail to "
                        )
                        + verb_detail
                        + ". UpdateGuardrail is a FULL REPLACEMENT, so this plan also "
                          f"resends {len(carried)} unchanged block(s) read from "
                          f"GetGuardrail: {', '.join(carried) or 'none present'}. Any "
                          "block not resent would be deleted."
                    ),
                    prior_value=(mine.get("pattern") if mine else None),
                )],
                radius=None, aws_ops=aws_ops, undo_desc=undo_desc,
                reason=request.reason, requested_by=requested_by,
                extra_note=(
                    f"Guardrail {gname} currently holds {len(existing)} regex(es) and is "
                    f"at version {current.get('version') or 'unknown'}. The regex is "
                    "evaluated on every ApplyGuardrail call for this guardrail, so this is "
                    "a real policy change - not a Cedar reference design."
                ),
            )

        # ── Live. Snapshot BEFORE the edit. ──
        snapshot: Optional[str] = None
        if not undo:
            try:
                snapshot = (bedrock.create_guardrail_version(
                    guardrailIdentifier=request.guardrail_id,
                    description=f"AVA Fleet Controls pre-edit snapshot: {request.reason}"[:200],
                ) or {}).get("version")
            except (BotoCoreError, ClientError) as e:
                code = self._error_code(e)
                return _resp(
                    ActionOutcome.REFUSED,
                    refusal=(
                        f"Refused: CreateGuardrailVersion failed with {code}, so there "
                        "would be no immutable snapshot to roll back to. The edit was NOT "
                        "attempted. Reversibility is a precondition here, not a "
                        "nice-to-have."
                    ),
                    note="No guardrail was modified.",
                )

        if new_regexes:
            params.setdefault("sensitiveInformationPolicyConfig", {})["regexesConfig"] = new_regexes
        else:
            sip = params.get("sensitiveInformationPolicyConfig") or {}
            sip.pop("regexesConfig", None)
            if sip:
                params["sensitiveInformationPolicyConfig"] = sip
            else:
                params.pop("sensitiveInformationPolicyConfig", None)

        try:
            bedrock.update_guardrail(guardrailIdentifier=request.guardrail_id, **params)
        except (BotoCoreError, ClientError) as e:
            code = self._error_code(e)
            return _resp(
                ActionOutcome.FAILED,
                targets=[ActionTarget(
                    kind="guardrail", identifier=gname,
                    aws_api="bedrock:UpdateGuardrail",
                    outcome=TargetOutcome.FAILED,
                    detail=(
                        f"UpdateGuardrail failed with {code}. The guardrail is UNCHANGED - "
                        "UpdateGuardrail is atomic, so a rejected call does not partially "
                        "apply."
                        + (
                            f" The pre-edit snapshot version {snapshot} was created and is "
                            "harmless; it records the state that is still live."
                            if snapshot else ""
                        )
                    ),
                    error_code=code,
                    prior_value=snapshot,
                )],
                note="The pattern filter was NOT applied.",
            )

        logger.warning(
            "FLEET PATTERN FILTER %s: guardrail=%s regex=%s by=%s reason=%r snapshot=%s",
            "REMOVED" if undo else "APPLIED", gname, request.pattern_name,
            requested_by or "unknown", request.reason, snapshot,
        )
        return self._finish(
            action=FleetActionId.PATTERN_MATCH, label=label,
            dry_run=False,
            targets=[ActionTarget(
                kind="guardrail", identifier=gname,
                aws_api="bedrock:UpdateGuardrail",
                outcome=TargetOutcome.APPLIED,
                detail=(
                    f"Did {verb_detail}. {len(carried)} unchanged block(s) were resent "
                    f"({', '.join(carried) or 'none present'}), which is required because "
                    "UpdateGuardrail replaces rather than patches."
                    + (
                        f" Pre-edit snapshot published as version {snapshot}; it is "
                        "immutable and is the rollback reference."
                        if snapshot else ""
                    )
                ),
                prior_value=snapshot or (mine.get("pattern") if mine else None),
            )],
            radius=None, aws_ops=aws_ops, undo_desc=undo_desc,
            reason=request.reason, requested_by=requested_by,
            extra_note=(
                f"Guardrail {gname} now holds {len(new_regexes)} regex(es). The change "
                "applies to the DRAFT version, which is what ApplyGuardrail uses when a "
                "caller passes DRAFT; callers pinned to a published version are unaffected "
                "until a new version is published."
            ),
        )

    @staticmethod
    def _guardrail_update_params(current: dict) -> Tuple[dict, List[str]]:
        """GetGuardrail output -> UpdateGuardrail input. Raises ValueError if lossy.

        Verified against botocore 1.43.108: for all six policy blocks the output item
        shapes and the `*Config` item shapes have IDENTICAL member sets, so the conversion
        is the top-level member rename in `_GUARDRAIL_MEMBER_RENAMES` and nothing else -
        no field needs stripping and none needs inventing.

        The two fields that are NOT a rename are handled explicitly and are the reason this
        function can raise:
          * `crossRegionDetails {guardrailProfileId, guardrailProfileArn}` becomes
            `crossRegionConfig {guardrailProfileIdentifier}`.
          * `kmsKeyArn` becomes `kmsKeyId`.
        Either one present but unmappable means an edit would silently drop it, so the
        caller is told rather than the guardrail being quietly weakened.
        """
        name = current.get("name")
        bim = current.get("blockedInputMessaging")
        bom = current.get("blockedOutputsMessaging")
        if not (name and bim and bom):
            missing = [
                k for k, v in (
                    ("name", name),
                    ("blockedInputMessaging", bim),
                    ("blockedOutputsMessaging", bom),
                ) if not v
            ]
            raise ValueError(
                f"GetGuardrail returned no {', '.join(missing)}, which UpdateGuardrail "
                "requires."
            )

        params: dict = {
            "name": name,
            "blockedInputMessaging": bim,
            "blockedOutputsMessaging": bom,
        }
        if current.get("description"):
            params["description"] = current["description"]

        carried: List[str] = []
        for out_key, cfg_key in _GUARDRAIL_POLICY_BLOCKS:
            block = current.get(out_key)
            if not block:
                continue
            converted = {
                _GUARDRAIL_MEMBER_RENAMES.get(k, k): v
                for k, v in block.items()
                if v is not None
            }
            if converted:
                params[cfg_key] = converted
                carried.append(cfg_key)

        xr = current.get("crossRegionDetails") or {}
        if xr:
            profile = xr.get("guardrailProfileId") or xr.get("guardrailProfileArn")
            if not profile:
                raise ValueError(
                    "The guardrail has a crossRegionDetails block with no "
                    "guardrailProfileId or guardrailProfileArn to map to "
                    "crossRegionConfig.guardrailProfileIdentifier."
                )
            params["crossRegionConfig"] = {"guardrailProfileIdentifier": profile}
            carried.append("crossRegionConfig")

        if current.get("kmsKeyArn"):
            params["kmsKeyId"] = current["kmsKeyArn"]
            carried.append("kmsKeyId")

        return params, carried

    # ────────────────── every row that cannot be performed as one click ─────────────────

    def unavailable(
        self, action: FleetActionId, reason: str, requested_by: Optional[str] = None
    ) -> FleetActionResponse:
        """The honest response for an action AWS offers no mechanism for.

        Returns 200 with `outcome=UNAVAILABLE` and the catalog's `missing` string, rather
        than 404 or 400. The UI has to render something for every card, and an action that
        cannot be performed must say what is absent - a 4xx would surface as a generic
        "request failed", which reads as a transient problem rather than a permanent fact
        about the AWS API.
        """
        row = next((r for r in self.catalog().rows if r.action is action), None)
        label = row.label if row else action.value
        return FleetActionResponse(
            action=action,
            label=label,
            achievable=row.achievable if row else Achievability.NOT_ACHIEVABLE,
            dry_run=True,
            outcome=ActionOutcome.UNAVAILABLE,
            aws_operations=[],
            targets=[],
            undo=UndoDescriptor(
                available=False,
                detail=(
                    "Nothing was done, so there is nothing to undo. This is not a "
                    "statement that the action is irreversible."
                ),
            ),
            missing=(row.missing if row else None),
            reason=reason,
            requested_by=requested_by,
            region=self.region,
            note=(
                "No AWS call was made and no state changed. "
                + (f"Where the capability does exist: {row.alternative}" if row and row.alternative else "")
            ),
        )

    # ───────────────────────────────── shared tail ─────────────────────────────────

    def _finish(
        self,
        action: FleetActionId,
        label: str,
        dry_run: bool,
        targets: List[ActionTarget],
        radius: Optional[BlastRadius],
        aws_ops: List[str],
        undo_desc: UndoDescriptor,
        reason: str,
        requested_by: Optional[str],
        extra_note: str = "",
    ) -> FleetActionResponse:
        """Collapse per-target outcomes into one action outcome, honestly.

        The ordering matters and is the whole point: a dry run is ALWAYS `PLANNED`, never
        promoted by a stray APPLIED; a live run with any failure among successes is
        `PARTIAL`, never `APPLIED`, because "applied" is the reading that stops an operator
        looking; and a live run that applied nothing is `FAILED` even though the HTTP call
        succeeded. There is deliberately no fall-through arm that lands on a reassuring
        verdict - the final `else` is FAILED.
        """
        applied = sum(1 for t in targets if t.outcome is TargetOutcome.APPLIED)
        failed = sum(1 for t in targets if t.outcome is TargetOutcome.FAILED)
        skipped = sum(1 for t in targets if t.outcome is TargetOutcome.SKIPPED)

        if dry_run:
            outcome = ActionOutcome.PLANNED
        elif applied and failed:
            outcome = ActionOutcome.PARTIAL
        elif applied:
            outcome = ActionOutcome.APPLIED
        elif skipped and not failed and targets:
            # Everything was already in the requested state. Not APPLIED - this call
            # changed nothing - and not FAILED either, because nothing went wrong.
            outcome = ActionOutcome.NO_CHANGE
        else:
            outcome = ActionOutcome.FAILED

        base = (
            "DRY RUN - no AWS write was made. Send dry_run=false to act."
            if dry_run else
            f"Live run: {applied} target(s) changed, {failed} failed, {skipped} already in "
            "the requested state."
        )
        if not dry_run and failed:
            base += (
                " A request that succeeded is not an action that took effect - read every "
                "target below."
            )
        if outcome is ActionOutcome.NO_CHANGE:
            base += (
                " Nothing was changed by this call. Check that it named the resource you "
                "meant before reading the end state as this action's work."
            )
        return FleetActionResponse(
            action=action, label=label, achievable=Achievability.ACHIEVABLE,
            dry_run=dry_run, outcome=outcome, aws_operations=aws_ops,
            targets=targets, blast_radius=radius, undo=undo_desc,
            reason=reason, requested_by=requested_by,
            region=self.region, note=" ".join(p for p in (base, extra_note) if p),
        )

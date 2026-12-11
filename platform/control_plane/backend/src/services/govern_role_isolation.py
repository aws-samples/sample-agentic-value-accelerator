"""One execution role per agent — the standard that makes the kill switch surgical.

WHY THIS EXISTS
---------------
`govern_agent_killswitch_service.py` arms by attaching an inline Deny to the agent's
EXECUTION ROLE (`iam:PutRolePolicy`, see that module's `arm()`). The role is therefore
the unit of containment, and an agent id is NOT the blast radius. On the reference
account the two differ by an order of magnitude.

Measured by me 2026-10-28 in us-east-1 with boto3 paginators (`list_agent_runtimes` +
`get_agent_runtime().roleArn`, `list_agents` + `get_agent().agent.agentResourceRoleArn`):
38 agents, 18 distinct execution roles.

    13 agents  AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0
     5 agents  soc-agent-bedrock-role
     3 agents  AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c
     3 agents  AmazonBedrockAgentCoreSDKRuntime-us-east-1-4c8cacf589
     1 agent   x 14 roles

So arming the worst-placed single agent denies thirteen. The existing mitigation is
DISCLOSURE: `govern_fleet_actions_service` surfaces every co-occupant and refuses a live
run without `acknowledge_co_occupants`, and `govern_inventory_gate_service` only enforces
against a role whose every occupant is already a measured absence. Both are correct and
both are workarounds for an estate that should not share roles in the first place.

This module is the STANDARD rather than the workaround: it answers "does any pair of
fleet agents share an execution role", which is the property that makes containment
surgical. It is deliberately pure — it takes an already-walked fleet and returns a
verdict — so the merge gate that enforces it needs no AWS credentials. The live walk
belongs to the caller (`tests/test_govern_role_isolation.py` has an opt-in one).

WHAT "RE-ROLEABLE" COSTS
-----------------------
Changing an AgentCore runtime's role means `UpdateAgentRuntime`, whose REQUIRED input is
`{agentRuntimeId, agentRuntimeArtifact, roleArn}` (verified in the botocore model,
boto3 1.43.118). There is no narrow "set the role" call, so the whole definition is
resupplied. Two separate questions follow, and they have different answers:

  1. Does `GetAgentRuntime` return enough to reconstruct the PUT? STRUCTURALLY YES.
     `GetAgentRuntime`'s output members are a strict superset of `UpdateAgentRuntime`'s
     input members except `clientToken` (caller-generated idempotency) and
     `agentRuntimeId` (the key you already hold). Verified against the service model,
     not inferred from a response.

     Optional fields absent from a GET response are absent on the RESOURCE, not withheld
     by the API — evidenced by them varying across the fleet rather than being uniformly
     missing: `description` present on 9/31, `environmentVariables` 19/31,
     `platformVersion` 15/31 (V2 x12, V1 x3), `protocolConfiguration` 23/31. A field the
     API refused to disclose would be missing on all 31.

     ONE RESIDUAL, STATED BECAUSE IT IS NOT PROVABLE READ-ONLY: 16 of 31 runtimes report
     no `platformVersion`. If absent means "V1 implicit" then omitting it on the PUT is
     faithful; if AgentCore defaults an omitted `platformVersion` to something else, a
     re-role would silently move the runtime's platform. Proving it needs a write, so it
     is NOT claimed here. Pass `platformVersion` through when the GET returns it, and
     treat a runtime that reports none as NEEDS-REDEPLOY if its platform matters.

  2. Is the artifact still RESOLVABLE? OFTEN NOT, and this is the real crux. The GET
     returns an artifact DESCRIPTOR, not the bytes. For `codeConfiguration` that is an
     `S3Location` whose `prefix` is a full object key; if the object has been expired the
     descriptor still reads back fine and the PUT fails. Measured 2026-10-28 by
     `head_object` on each of the 28 code-artifact runtimes: 9 return 404. One of the 3
     container runtimes points at a `public.ecr.aws/<alias>/...` URI that `ecr:Describe-
     Images` cannot resolve (it requires a 12-digit registry id), so it is UNKNOWN, not
     absent. See docs/agentcore-artifact-retention-fix.md for the lifecycle rule that
     caused it — and note that doc's "22 runtimes unupdatable" is now STALE: re-measured
     today it is 9 provably absent + 1 unknown out of 31.

Hence the three verdicts in `remediation_verdict`. The useful asymmetry: all 13 occupants
of the worst role have resolvable artifacts, so the largest blast radius is also the
cheapest to eliminate.

CLASSIC BEDROCK AGENTS ARE DIFFERENT
------------------------------------
`bedrock-agent:UpdateAgent` likewise requires the full agent definition (agentName,
foundationModel, agentResourceRoleArn), and the 5 `soc-*` agents share
`soc-agent-bedrock-role`. They are NEEDS-REDEPLOY not because an artifact is missing but
because the re-supply surface is a different API this module does not model.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Tuple

# Imported rather than re-implemented: a second copy of "is this a default service role"
# would drift from the one the kill switch actually branches on.
from services.govern_agent_killswitch_service import (
    ROLE_CLASS_DEFAULT_SERVICE,
    _role_name_from_arn,
    classify_execution_role,
)

#: Verdicts for moving one agent onto its own role.
VERDICT_RE_ROLEABLE = "RE-ROLEABLE"
VERDICT_NEEDS_REDEPLOY = "NEEDS-REDEPLOY"
VERDICT_LEAVE = "LEAVE"

#: The occupancy at which a role stops being a containment boundary. One agent on a role
#: means arming that role denies exactly that agent; two means collateral. This is the
#: number the whole module branches on, named so a mutation of it is visible.
MAX_AGENTS_PER_ROLE = 1


@dataclass(frozen=True)
class FleetAgentRole:
    """One governed agent and the execution role it resolves to RIGHT NOW.

    `artifact_resupplyable` is tri-state ON PURPOSE. `None` means "not probed" or "could
    not be determined" and must never collapse to `False`: an unknown artifact is not a
    measured absence, and the verdict for the two differs.
    """

    agent_id: str
    name: str
    role_arn: str
    platform: str = "agentcore"           # "agentcore" | "bedrock-agent"
    status: Optional[str] = None
    artifact_resupplyable: Optional[bool] = None

    @property
    def role_name(self) -> str:
        return _role_name_from_arn(self.role_arn) or self.role_arn


@dataclass(frozen=True)
class SharedRoleFinding:
    """A role occupied by more than one agent, i.e. one kill-switch collateral group."""

    role_arn: str
    role_name: str
    role_class: str
    agent_ids: Tuple[str, ...]
    agent_names: Tuple[str, ...]

    @property
    def occupancy(self) -> int:
        return len(self.agent_ids)

    @property
    def collateral(self) -> int:
        """Agents denied as a side effect of arming any ONE occupant."""
        return self.occupancy - 1


@dataclass
class RoleIsolationReport:
    """Whether the fleet satisfies one-execution-role-per-agent, and where it does not."""

    agents_examined: int = 0
    roles_examined: int = 0
    isolated_roles: int = 0
    shared_roles: Tuple[SharedRoleFinding, ...] = ()
    agents_role_unresolved: int = 0
    unresolved_agent_ids: Tuple[str, ...] = ()

    @property
    def compliant(self) -> bool:
        """True only when NOTHING is shared AND nothing was unresolved.

        An agent whose role could not be read is not evidence of isolation, so it blocks
        a True the same way a shared role does. "Cannot determine" must not resolve to
        "compliant" — that is the failure mode this whole module exists to prevent.
        """
        return not self.shared_roles and self.agents_role_unresolved == 0

    @property
    def max_blast_radius(self) -> int:
        """Agents denied by arming the single worst-placed agent. 1 in a clean estate."""
        if self.agents_examined == 0:
            return 0
        if not self.shared_roles:
            return 1
        return max(f.occupancy for f in self.shared_roles)

    @property
    def agents_on_shared_roles(self) -> int:
        return sum(f.occupancy for f in self.shared_roles)

    def blast_radius(self, agent_id: str) -> Optional[int]:
        """How many agents arming `agent_id` would deny. None if the agent is unknown."""
        for f in self.shared_roles:
            if agent_id in f.agent_ids:
                return f.occupancy
        return 1 if agent_id in self._isolated_ids else None

    _isolated_ids: frozenset = field(default_factory=frozenset, repr=False)

    def summary(self) -> str:
        if self.agents_examined == 0:
            return "no agents examined"
        if self.compliant:
            return (
                f"{self.agents_examined} agents on {self.roles_examined} roles, "
                f"one each; blast radius 1"
            )
        worst = ""
        if self.shared_roles:
            w = max(self.shared_roles, key=lambda f: f.occupancy)
            worst = f"; worst {w.role_name} carries {w.occupancy}"
        return (
            f"{len(self.shared_roles)} of {self.roles_examined} roles are shared, "
            f"covering {self.agents_on_shared_roles} of {self.agents_examined} agents"
            f"{worst}"
        )


def analyse_role_isolation(agents: Iterable[FleetAgentRole]) -> RoleIsolationReport:
    """Group a walked fleet by execution role and report every role with >1 occupant.

    Pure: no AWS, no clock, no I/O. The merge gate drives this with a fixture; the live
    walk drives it with `get_agent_runtime` output. Both get the identical verdict,
    which is the point — a gate that tested a different code path than production would
    be theatre.
    """
    by_role: Dict[str, List[FleetAgentRole]] = {}
    unresolved: List[str] = []
    seen = 0

    for a in agents:
        seen += 1
        if not a.role_arn:
            unresolved.append(a.agent_id)
            continue
        by_role.setdefault(a.role_arn, []).append(a)

    shared: List[SharedRoleFinding] = []
    isolated = 0
    isolated_ids: List[str] = []

    for role_arn, occupants in by_role.items():
        # THE BRANCH. Occupancy of exactly MAX_AGENTS_PER_ROLE is a containment boundary;
        # anything above it is collateral.
        if len(occupants) > MAX_AGENTS_PER_ROLE:
            ordered = sorted(occupants, key=lambda o: o.agent_id)
            shared.append(
                SharedRoleFinding(
                    role_arn=role_arn,
                    role_name=_role_name_from_arn(role_arn) or role_arn,
                    role_class=classify_execution_role(role_arn),
                    agent_ids=tuple(o.agent_id for o in ordered),
                    agent_names=tuple(o.name for o in ordered),
                )
            )
        else:
            isolated += 1
            isolated_ids += [o.agent_id for o in occupants]

    return RoleIsolationReport(
        agents_examined=seen,
        roles_examined=len(by_role),
        isolated_roles=isolated,
        shared_roles=tuple(sorted(shared, key=lambda f: (-f.occupancy, f.role_name))),
        agents_role_unresolved=len(unresolved),
        unresolved_agent_ids=tuple(sorted(unresolved)),
        _isolated_ids=frozenset(isolated_ids),
    )


def remediation_verdict(agent: FleetAgentRole, occupancy: int) -> Tuple[str, str]:
    """`(verdict, why)` for moving one agent onto a dedicated role.

    Order matters and is deliberate:

      LEAVE           already the sole occupant - there is nothing to split. A DEFAULT
                      SERVICE ROLE still gets LEAVE but carries the warning, because the
                      role is a landing zone: a Deny written there today is a trap for a
                      future deployment, not a contained action. That is a reason to stop
                      NEW agents landing on it (see the target-state policy), not a
                      reason to re-role the one that is there.
      NEEDS-REDEPLOY  classic Bedrock agent (different re-supply API), or an AgentCore
                      runtime whose artifact is provably absent or UNKNOWN. Unknown lands
                      here rather than in RE-ROLEABLE so the conservative answer is the
                      default: a re-role attempted on a missing artifact fails the
                      UpdateAgentRuntime call and leaves the agent on its shared role.
      RE-ROLEABLE     AgentCore runtime whose artifact was PROVEN resolvable, so the GET
                      output resupplies the PUT unchanged apart from roleArn.
    """
    if occupancy <= MAX_AGENTS_PER_ROLE:
        if classify_execution_role(agent.role_arn) == ROLE_CLASS_DEFAULT_SERVICE:
            return (
                VERDICT_LEAVE,
                "sole occupant, but this is a DEFAULT SERVICE ROLE - future deployments "
                "land here, so block new arrivals rather than re-roling this one",
            )
        return VERDICT_LEAVE, "already the sole occupant of its role"

    if agent.platform != "agentcore":
        return (
            VERDICT_NEEDS_REDEPLOY,
            "classic Bedrock agent: bedrock-agent:UpdateAgent requires the full agent "
            "definition, which this module does not model",
        )

    if agent.artifact_resupplyable is True:
        return (
            VERDICT_RE_ROLEABLE,
            "artifact proven resolvable; UpdateAgentRuntime can resupply the GET output "
            "unchanged apart from roleArn",
        )
    if agent.artifact_resupplyable is False:
        return (
            VERDICT_NEEDS_REDEPLOY,
            "artifact object absent, so UpdateAgentRuntime would fail on a required "
            "parameter it cannot satisfy",
        )
    return (
        VERDICT_NEEDS_REDEPLOY,
        "artifact resolvability UNKNOWN - not probed or not probeable, which is not a "
        "measured 'present'",
    )

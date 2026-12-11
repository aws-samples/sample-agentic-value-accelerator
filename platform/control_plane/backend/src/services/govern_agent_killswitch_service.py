"""Agent kill switch — the control HKMA R.4.3 actually asks for.

See models/govern_agent_killswitch.py for the obligation, the three limbs, and why
session enumeration is not possible. This module is the mechanism.

WHAT ARMING DOES
----------------
Attaches an inline Deny policy to the agent's EXECUTION role. That is the limb that
matters: the role is what the agent uses to call Bedrock, read its data and invoke its
tools, so denying it stops the agent acting even mid-session. It is reversible with
DeleteRolePolicy.

IT IS SCOPED TO ONE ROLE, WHICH IS NOT THE SAME AS ONE AGENT. This docstring used to
say "it is scoped to one role, so arming one agent does not touch another", and the
second half of that is FALSE on a real estate. Measured 2026-10-23 on the reference
account: 38 agents share only EIGHTEEN execution roles, because the AgentCore SDK
reuses one `AmazonBedrockAgentCoreSDKRuntime-<region>-<hash>` role per workspace.

  AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0   13 agents, TEN of them
                                                          registered in the inventory
  AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c    3 agents, 1 registered

So arming ONE untagged agent on the first of those roles denies THIRTEEN agents, ten
of which are compliant and governed. A caller that treats an agent id as the blast
radius is wrong by an order of magnitude.

Callers MUST resolve the role and check who else occupies it before arming. The
inventory gate (services/govern_inventory_gate_service.py) does exactly that and is
the worked example: it will only enforce against a role whose every occupant is a
measured absence, which is why its enforceable set on this estate is 3 agents and not
8 - and a role-blind implementation would have denied 19 to restrict 8.

Note also that `AmazonBedrockAgentCoreHarnessDefaultServiceRole-*` is a DEFAULT
service role. It has one occupant today, but any future harness agent lands on it, so
a Deny written there is a trap for a later deployment rather than a contained action.

THE ROLE IT RESOLVES IS NOT NECESSARILY THE ROLE IT WRITES TO
-------------------------------------------------------------
`arm()` and `disarm()` resolve the agent's execution role and then mutate that role, and
the two steps are not atomic. An `UpdateAgentRuntime` between them repoints the agent at a
different role, so the Deny lands on a role that is no longer the agent's: the call
reports containment that does not exist, and simultaneously denies whatever else occupies
the stale role - which, per the numbers above, can be twelve other agents.

Two guards close it, and BOTH are refusals rather than best-effort writes:

  1. `expected_role=` (optional). The caller states the role it believes it is acting on -
     an ARN, a masked tail or a bare name - and the call refuses if the agent does not
     resolve to that role right now. This is for callers that analysed a role earlier and
     are acting on that analysis: `govern_inventory_gate_service.py` proves EXCLUSIVITY
     for one role and then arms, and `govern_fleet_actions_service.py` builds a blast
     radius for one role and then arms. Both previously compared afterwards and could only
     report the divergence; the comparison now happens BEFORE the write.
  2. An unconditional re-resolve immediately before the mutation, on live runs only. The
     agent's role is read again and must match the role the plan was built on. A re-read
     that FAILS is also a refusal: a role that cannot be re-read cannot be shown to still
     be this agent's, and "cannot determine" must not resolve to "write anyway".

Dry runs do not re-resolve, because a dry run writes nothing - there is no window to
protect, and making the safe path cost an extra API call would be the wrong trade during
an incident. The plan's detail says the live run will re-confirm.

Deliberately NOT done, each for a stated reason:

  - No DeleteAgentRuntime / DeleteAgentRuntimeEndpoint. Those are destructive and not
    cheaply reversible; a kill switch has to be something an operator will actually use
    during an incident, which means it has to be undoable.
  - No role deletion or trust-policy edit. Both break redeployment and leave the agent
    unrecoverable without a provisioning run.
  - No wildcard Deny across the account. The blast radius of a mis-armed account-wide
    deny is every agent, which is the opposite of containment.
"""

from __future__ import annotations

import json
import logging
import re
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.security_utils import mask_account_id, mask_arn, mask_arn_in_text
from core.ttl_cache import get_or_load
from core.agent_id import fleet_agent_id
from models.govern_agent_killswitch import (
    AgentKillSwitchRequest,
    AgentKillSwitchResponse,
    AgentKillSwitchState,
    KillSwitchLimb,
    LimbOutcome,
    LimbResult,
)

logger = logging.getLogger(__name__)

#: The inline policy name written to the agent's execution role. Fixed and prefixed so it
#: is unmistakably AVA's, greppable in the console, and idempotent - re-arming overwrites
#: rather than accumulating policies.
KILLSWITCH_POLICY_NAME = "AvaAgentKillSwitchDeny"

#: Actions denied when the switch is armed.
#:
#: Deny beats every Allow in IAM evaluation, so this does not need to find and remove the
#: role's existing grants - it overrides them. The list is the agent's ability to ACT:
#: call a model, use a gateway or tool, read its memory. `bedrock-agentcore:*` covers
#: tool invocation and gateway calls in one statement rather than enumerating an evolving
#: namespace, which is the same reasoning the gateway role's own policy records.
#:
#: Not included: iam:*, sts:*. Denying those can strand the role in ways that break
#: recovery, and they are not how the agent takes its actions.
KILLSWITCH_DENIED_ACTIONS = [
    "bedrock:InvokeModel",
    "bedrock:InvokeModelWithResponseStream",
    "bedrock:Converse",
    "bedrock:ConverseStream",
    "bedrock:InvokeAgent",
    "bedrock-agentcore:*",
]


def _killswitch_policy_document() -> dict:
    return {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "AvaKillSwitchDenyAgentAction",
                "Effect": "Deny",
                "Action": KILLSWITCH_DENIED_ACTIONS,
                "Resource": "*",
            }
        ],
    }


def _role_name_from_arn(role_arn: str) -> Optional[str]:
    """`arn:aws:iam::123456789012:role/Path/Name` -> `Name`.

    IAM's PutRolePolicy takes a role NAME, not an ARN, and a role in a path has the path
    embedded in the ARN. Returns None rather than guessing on a malformed value: arming
    the wrong role is worse than not arming.
    """
    if not role_arn or ":role/" not in role_arn:
        return None
    tail = role_arn.split(":role/", 1)[1]
    return tail.rsplit("/", 1)[-1] or None


#: The characters IAM allows in a role name. Used to REJECT a value that reduces to
#: something no role could be called, rather than comparing against it: a guard that
#: accepts garbage can match by accident, and the mismatch branch is the fail-safe one.
_ROLE_NAME_CHARS = re.compile(r"^[\w+=,.@-]+$")


def _normalised_role_name(value: Optional[str]) -> Optional[str]:
    """An ARN, a masked tail or a bare role name -> a comparable role name.

    Lower-cased because IAM entity names are unique WITHOUT regard to case, so `MyRole`
    and `myrole` are the same role and a case-sensitive compare would refuse a legitimate
    arm.

    Returns None for anything that cannot be reduced to a LEGAL role name - a full ARN
    that is not a role ARN, or a value carrying characters no role name may contain - so
    the caller refuses rather than comparing against a user name that happens to collide
    or against caller-supplied free text.
    """
    if not value:
        return None
    v = value.strip()
    if not v:
        return None
    if v.startswith("arn:"):
        name = _role_name_from_arn(v)
    else:
        # A masked tail (mask_arn output) is already the name; a `path/Name` form is not.
        name = v.rsplit("/", 1)[-1]
    if not name or not _ROLE_NAME_CHARS.match(name):
        return None
    return name.lower()


def _roles_match(expected: Optional[str], actual: Optional[str]) -> bool:
    """True only when both sides reduce to the SAME role name. Unusable input is False."""
    e, a = _normalised_role_name(expected), _normalised_role_name(actual)
    return bool(e and a and e == a)


def _safe_role_label(value: Optional[str], limit: int = 120) -> str:
    """A role identifier safe to put in a RESPONSE and in a LOG LINE.

    Three things happen here, each required:
      - masking, because an execution-role ARN carries the account id and the repo's rule
        covers responses and logs, not just committed files;
      - whitespace collapse, because `expected_role` is caller-supplied and a newline in it
        would forge an extra log line;
      - truncation, for the same reason.
    """
    if not value:
        return "<none>"
    if value.strip().startswith("arn:"):
        # The role-name reduction, not mask_arn, so a value whose role segment contains a
        # colon is still shown recognisably rather than truncated to its last fragment.
        text = _role_name_from_arn(value) or mask_arn(value)
    else:
        text = value
    text = mask_account_id(mask_arn_in_text(str(text))) or ""
    text = " ".join(text.split())
    return (text[:limit] + "…") if len(text) > limit else (text or "<none>")


# ═══════════════════════════════ ARMABILITY PROBE ═══════════════════════════════
#
# The question: can THIS deployment actually arm the kill switch on THIS fleet's execution
# roles? Arming is `iam:PutRolePolicy` on an agent's execution role, so a backend without
# that grant has a kill-switch endpoint that returns FAILED during an incident. The
# endpoint existing is a code-path fact; the grant is an environment-dependent measurement.
#
# WHAT THIS USED TO ASK, AND WHY IT WAS THE WRONG QUESTION
# --------------------------------------------------------
# It simulated `iam:PutRolePolicy` against ONE SYNTHETIC role ARN named
# `AmazonBedrockAgentCoreSDKRuntime-killswitch-probe` and reported the verdict as "the
# agent kill switch can be armed". For an agent whose execution role is not in that name
# family, the verdict was not about that agent's role at all - it was about a role name
# nothing uses. Measured 2026-10-23, us-east-1, reference account: 31 AgentCore runtimes on
# 15 distinct execution roles, SEVEN of them outside the probed family -
#
#   AmazonBedrockAgentCoreSDKRuntime-us-east-1-*           8 roles, 24 runtimes   probed
#   AgentCore-<stack>-ApplicationAgent<name>-<suffix>      6 roles,  6 runtimes   NOT probed
#   AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn  1 role,   1 runtime    NOT probed
#
# - plus 7 classic Bedrock agents, which it did not consider either. So the probe now
# resolves each agent's REAL role, de-duplicates by role, and simulates against that
# role's actual ARN, whatever it is named.
#
# THE FOUR STATES, AND WHY THE FOURTH IS NOT "ARMABLE"
# ----------------------------------------------------
#   proven_armable                         a simulation RAN and returned `allowed`, for a
#                                          DEDICATED agent execution role.
#   proven_not_armable                     a simulation RAN and did not allow; the
#                                          decision is carried in the detail.
#   undetermined                           the simulation could not run, or the agent's
#                                          role could not be resolved. NOT "not armable".
#   armable_only_via_default_service_role  the grant is proven, but the target is an AWS
#                                          DEFAULT SERVICE ROLE.
#
# The fourth state exists because writing a Deny onto
# `AmazonBedrockAgentCoreHarnessDefaultServiceRole-*` is a different and riskier act than
# touching a dedicated per-agent role. A default service role is what AWS hands to any
# future harness agent and may be shared with AWS-managed behaviour outside this fleet, so
# a Deny there is a trap for a later deployment rather than a contained action. Folding it
# into "armable" would tell an operator the containment is scoped to the agent they named,
# which is exactly what it is not.
#
# WHAT `proven_armable` DOES AND DOES NOT PROVE
# ---------------------------------------------
# It proves the CALLER'S GRANT for that role ARN. It does not prove the write will succeed:
# SimulatePrincipalPolicy evaluates identity-based policies and SCPs but NOT resource
# control policies, and AWS states plainly that "the policy simulator results can differ
# from your live AWS environment".
#
# EXISTENCE IS NOT CAPABILITY, IN BOTH DIRECTIONS
# -----------------------------------------------
# `iam:GetRole` is deliberately never called here. A role that exists is no evidence the
# caller may mutate it, and - because AWS documents that "you can simulate resources that
# don't exist in your account" - a simulation that passes is no evidence the role still
# exists. So no state below is ever derived from a role being found: every verdict comes
# from a simulation that actually ran, or it is `undetermined` WITH THE REASON.

#: A SYNTHETIC execution-role name. Used ONLY by the no-coverage fallback below, when the
#: fleet's real roles could not be enumerated at all. It is not evidence about any agent,
#: and the fallback's verdict is `None` for exactly that reason.
_PROBE_ROLE_NAME = "AmazonBedrockAgentCoreSDKRuntime-killswitch-probe"

#: Role-name prefixes that are AWS DEFAULT SERVICE ROLES rather than dedicated agent roles.
_DEFAULT_SERVICE_ROLE_PREFIXES = ("AmazonBedrockAgentCoreHarnessDefaultServiceRole",)

#: Service-linked roles carry this path in their ARN. Same bucket, same reason: AWS owns
#: the role's purpose, so a Deny on it is not a contained per-agent action.
_SERVICE_LINKED_ROLE_PATH = ":role/aws-service-role/"

ROLE_CLASS_DEDICATED = "dedicated"
ROLE_CLASS_DEFAULT_SERVICE = "default_service_role"

#: Wall-clock budget for one uncached fleet probe, and the cap on distinct roles
#: simulated (biggest blast radius first). Whatever is not reached inside either bound is
#: reported as UNPROBED and drops the fleet verdict to UNKNOWN - never a verdict
#: extrapolated from the roles that fitted.
#:
#: ~~Measured end-to-end on the reference account, 2026-10-23, over two runs: 17.7s and
#: 28.9s for the same 38 agents across 18 distinct roles (2 list calls + 38 Get + 18
#: Simulate, 8 workers).~~ The 11s spread is IAM simulate latency, not fleet size, which is
#: why the budget is set well above the slower observation rather than near the faster
#: one. Past the budget the probe degrades to UNKNOWN rather than to a confident subset -
#: the correct direction, and also the signal to raise these numbers.
#:
#: RAISED 2026-12-01, AND THE OLD COMMENT IS THE REASON RATHER THAN AN ASIDE. Its basis was
#: "38 agents across 18 distinct roles"; the estate is now **55 agents**, so the figure that
#: justified 40s stopped describing the thing it was measuring - the same frozen-measurement
#: defect as "all 7 classic agents" (now 0) and "30 of 38 runtimes tagged" (now 0 of 55).
#: The old comment's last clause told us exactly what to do here, and it took a live
#: measurement to notice it applied.
#:
#: Re-measured 2026-12-01 against 55 agents, us-east-1:
#:
#:   bedrock-agentcore-control:ListAgentRuntimes   ~16.7s per page, 2 pages
#:   bedrock-agent:ListAgents                     ~16.2s
#:   ---------------------------------------------------------------------
#:   enumeration subtotal                         ~49s   <- exceeded the whole 40s budget
#:   GetAgentRuntime (resolution)                 ~0.20s mean, 8 workers => ~1s for 55
#:
#: So the budget was consumed by enumeration BEFORE role resolution began, and every agent
#: was skipped unlooked-at. Note what this does NOT mean: resolution is not slow, and the
#: fleet is not too large. ~49s of the 40s budget went on two list calls.
#:
#: WHY 90 AND NOT MORE, WHICH IS THE CONSTRAINT THAT ACTUALLY DECIDES THIS NUMBER. A first
#: revision of this change set 180s, and that would have traded a false statement for a
#: timeout. Two posture aggregators call this ON A REQUEST PATH
#: (`govern_posture_score_service:719`, `govern_rai_posture_service:927`), and
#: `core/cache_prewarm.py` records a **120s per-call ceiling** with `rai-posture` already
#: costing ~57s cold and having hit that ceiling once. A budget larger than the ceiling
#: cannot help: the call is abandoned before it can spend it, so the extra seconds buy
#: nothing and the surface still reports UNKNOWN - only now for a second reason.
#:
#:   ~49s   enumeration (the structural floor - any budget below this can NEVER resolve a
#:          role, which is why 40 was not merely tight but incapable)
#:   ~1s    resolution for 55 agents
#:   ~11s   observed IAM simulate spread
#:   -----
#:   ~61s   worst observed, leaving ~29s headroom inside 90 and staying under the ceiling
#:
#: THE REAL TENSION IS ARCHITECTURAL AND IS NOT FIXED HERE. At a fleet size where
#: enumeration alone costs ~49s, this probe does not belong on a request path at all - it
#: belongs in the prewarmer, with the request path serving the 900s cache or reporting
#: UNKNOWN-with-a-reason. 90s makes a complete measurement POSSIBLE where 40s made it
#: impossible; it does not make it reliable on a cold request. Raising it further requires
#: moving the call off the request path first.
#:
#: `_ARMABILITY_MAX_ROLES` was 40 against a 55-agent fleet, so it could truncate even with
#: unlimited time. Raised above the current fleet with the same headroom argument. Both
#: numbers are a FLOOR on capability, never a claim about it: whatever is not reached is
#: still reported UNPROBED and still drops the fleet verdict to UNKNOWN.
_ARMABILITY_BUDGET_S = 90.0
_ARMABILITY_MAX_ROLES = 120
_ARMABILITY_WORKERS = 8
#: TTL for the cached fleet verdict. Two posture aggregators call this on a request path,
#: so it is cached - and only when it measured something, so a transient AWS failure does
#: not pin an UNKNOWN for the whole window.
_ARMABILITY_TTL_S = 900.0


class RoleArmability(str, Enum):
    """Per-role verdict. There is no reassuring default member, deliberately."""

    PROVEN_ARMABLE = "proven_armable"
    PROVEN_NOT_ARMABLE = "proven_not_armable"
    ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE = "armable_only_via_default_service_role"
    UNDETERMINED = "undetermined"


def classify_execution_role(role_arn: Optional[str]) -> str:
    """`dedicated` or `default_service_role`, from the role ARN alone."""
    arn = role_arn or ""
    if _SERVICE_LINKED_ROLE_PATH in arn:
        return ROLE_CLASS_DEFAULT_SERVICE
    name = _role_name_from_arn(arn) or ""
    if any(name.startswith(p) for p in _DEFAULT_SERVICE_ROLE_PREFIXES):
        return ROLE_CLASS_DEFAULT_SERVICE
    return ROLE_CLASS_DEDICATED


@dataclass
class RoleArmabilityResult:
    """One real execution role's armability, with the agents it carries."""

    role: str                            # MASKED tail (= the role name). Never an ARN.
    role_class: str                      # ROLE_CLASS_DEDICATED | ROLE_CLASS_DEFAULT_SERVICE
    state: RoleArmability
    detail: str
    eval_decision: Optional[str] = None  # None when no simulation ran
    error_code: Optional[str] = None
    agents: List[str] = field(default_factory=list)

    @property
    def agent_count(self) -> int:
        return len(self.agents)


@dataclass
class FleetArmabilityResult:
    """The fleet's armability, as counts over roles that were actually simulated.

    `armable` is the single boolean the posture surfaces consume, and it is `None`
    whenever the measurement does not support a boolean. See `_fleet_scalar` for the rule.
    """

    roles: List[RoleArmabilityResult] = field(default_factory=list)
    roles_discovered: int = 0            # distinct roles found (the denominator)
    roles_probed: int = 0                # distinct roles a simulation actually ran for
    agents_discovered: int = 0
    agents_role_unresolved: int = 0      # measured absence of a role, not a zero
    armable: Optional[bool] = None
    live: bool = False                   # a FLOOR: True once one role was simulated
    source: str = "unavailable"
    scope: str = "fleet"
    detail: str = ""
    note: str = ""
    discovery_errors: List[str] = field(default_factory=list)

    def count(self, state: RoleArmability) -> int:
        return sum(1 for r in self.roles if r.state is state)

    def agents_in(self, state: RoleArmability) -> int:
        return sum(r.agent_count for r in self.roles if r.state is state)


def _simulation_source_arn(region: str) -> Tuple[Optional[str], Optional[str]]:
    """`(policy_source_arn, error_detail)` for this backend's own identity.

    An assumed-role ARN is not a valid SimulatePrincipalPolicy source; the underlying role
    is. `sts:assumed-role/<RoleName>/<session>` -> `iam::<acct>:role/<RoleName>`.
    """
    try:
        identity = aws_clients.client("sts", region).get_caller_identity()
        principal_arn = identity.get("Arn")
    except (BotoCoreError, ClientError) as e:
        return None, (
            f"Could not resolve this backend's own identity "
            f"({GovernAgentKillSwitchService._error_code(e)}), so whether it can arm the "
            "kill switch is UNKNOWN, not false."
        )
    if not principal_arn:
        return None, "STS returned no caller ARN; armability is UNKNOWN."
    if ":assumed-role/" in principal_arn:
        try:
            acct = principal_arn.split(":")[4]
            role_name = principal_arn.split(":assumed-role/", 1)[1].split("/", 1)[0]
            return f"arn:aws:iam::{acct}:role/{role_name}", None
        except (IndexError, ValueError):
            return None, (
                "Caller ARN was an assumed role this probe could not reduce to a role "
                "ARN; armability is UNKNOWN."
            )
    return principal_arn, None


def _probe_resource_arn(sim_arn: str) -> Optional[str]:
    """The SYNTHETIC execution-role ARN the no-coverage fallback simulates against.

    Built from the ACCOUNT ID, not by string-splitting the caller's own ARN.

    The previous form was `f"{sim_arn.rsplit(':role/', 1)[0]}:role/*"`, which silently
    produced a malformed ARN for any caller that is not itself a role: an IAM user's ARN
    contains no `:role/`, so `rsplit` returned the whole string and the resource became
    `arn:aws:iam::<acct>:user/<name>:role/*`. IAM matches that against nothing and returns
    `implicitDeny`, so the probe reported "the kill switch would FAIL if armed" for a
    deployment whose credentials could in fact arm it perfectly well - and the advice
    attached to that finding was to grant a privilege-escalation primitive that was never
    missing.

    Returns None when the account cannot be parsed, so the caller reports UNKNOWN rather
    than inventing a verdict from a guessed ARN.
    """
    parts = sim_arn.split(":")
    if len(parts) < 5 or not parts[4]:
        return None
    return f"arn:aws:iam::{parts[4]}:role/{_PROBE_ROLE_NAME}"


def _simulate_put_role_policy(
    iam_client, sim_arn: str, role_arn: str
) -> Tuple[Optional[str], Optional[str]]:
    """`(eval_decision, error_code)` for `iam:PutRolePolicy` on ONE real role ARN.

    `ResourceArns` takes concrete ARNs - IAM does not read a wildcard here as "any one of
    these" - so this names the role itself. The previous code asked about `role/*`, i.e.
    "may I write an inline policy onto ANY role in this account?", whose correct answer for
    a properly scoped grant is no; the only way to make that probe go green was to widen
    `iam:PutRolePolicy` onto every role, which is the opposite of the intent.
    """
    try:
        resp = iam_client.simulate_principal_policy(
            PolicySourceArn=sim_arn,
            ActionNames=["iam:PutRolePolicy"],
            ResourceArns=[role_arn],
        )
    except (BotoCoreError, ClientError) as e:
        return None, GovernAgentKillSwitchService._error_code(e)
    results = resp.get("EvaluationResults") or []
    if not results:
        return None, "NoEvaluationResults"
    decision = results[0].get("EvalDecision")
    if not decision:
        # A missing decision is a malformed answer, not a denial. Returning "" here would
        # have been classified as PROVEN NOT ARMABLE - a verdict from no evidence.
        return None, "NoEvalDecision"
    return decision, None


def _probe_one_role(
    iam_client, sim_arn: str, role_arn: str, agents: List[str]
) -> RoleArmabilityResult:
    """Simulate against one REAL resolved role and classify the result."""
    label = mask_arn(role_arn) or "<unnamed>"
    role_class = classify_execution_role(role_arn)
    shared = (
        f" This role carries {len(agents)} agent(s), so arming it stops all of them."
        if len(agents) > 1 else ""
    )

    decision, error_code = _simulate_put_role_policy(iam_client, sim_arn, role_arn)
    if decision is None:
        return RoleArmabilityResult(
            role=label, role_class=role_class, state=RoleArmability.UNDETERMINED,
            error_code=error_code,
            detail=(
                f"iam:SimulatePrincipalPolicy for {label} raised {error_code}, so this "
                "role's armability is UNDETERMINED - not false. This is commonly the "
                "probe's own missing simulate grant rather than a missing PutRolePolicy "
                "grant; the two are different findings." + shared
            ),
            agents=list(agents),
        )

    if decision != "allowed":
        return RoleArmabilityResult(
            role=label, role_class=role_class, state=RoleArmability.PROVEN_NOT_ARMABLE,
            eval_decision=decision,
            detail=(
                f"iam:PutRolePolicy simulated as {decision!r} for {label}. The kill switch "
                "would FAIL if armed on this role during an incident. Grant "
                "iam:PutRolePolicy on the agent execution roles, scoped to those roles by "
                "name and denied on the control plane's own roles; do NOT grant it on "
                "role/* to clear this finding, because that makes every role in the "
                "account writable by the backend." + shared
            ),
            agents=list(agents),
        )

    if role_class == ROLE_CLASS_DEFAULT_SERVICE:
        return RoleArmabilityResult(
            role=label, role_class=role_class,
            state=RoleArmability.ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE,
            eval_decision=decision,
            detail=(
                f"iam:PutRolePolicy simulated as {decision!r} for {label}, but that is an "
                "AWS DEFAULT SERVICE ROLE, so this is NOT reported as armable. Attaching a "
                "Deny to a default service role is a different and riskier act than "
                "touching a dedicated per-agent role: AWS hands the same role to any "
                "future agent of this kind and it can be shared with AWS-managed "
                "behaviour outside this fleet, so the Deny is a trap for a later "
                "deployment rather than a contained action. Containment for this agent "
                "needs a dedicated execution role first." + shared
            ),
            agents=list(agents),
        )

    return RoleArmabilityResult(
        role=label, role_class=role_class, state=RoleArmability.PROVEN_ARMABLE,
        eval_decision=decision,
        detail=(
            f"iam:PutRolePolicy simulated as {decision!r} for the real execution role "
            f"{label}. Proves this backend's GRANT for that role; it does not prove the "
            "write will succeed, because the simulator does not evaluate resource control "
            "policies and AWS states its results can differ from the live environment."
            + shared
        ),
        agents=list(agents),
    )


def _discover_fleet_roles(
    region: str, deadline: float
) -> Tuple[Dict[str, List[str]], int, int, List[str]]:
    """`(role_arn -> [agent_id], agents_discovered, agents_role_unresolved, errors)`.

    Both platforms the kill switch supports, because a probe that enumerated only AgentCore
    would be claiming fleet coverage while skipping the classic agents the switch also
    arms. Neither list API returns the execution role (`ListAgentRuntimes` carries no
    `roleArn`, `ListAgents` no `agentResourceRoleArn`), so the role costs one Get per agent;
    those run in a pool against the deadline.

    An agent whose role cannot be read increments `agents_role_unresolved` and is otherwise
    EXCLUDED. It is never counted as a role that is armable or not armable.
    """
    svc = GovernAgentKillSwitchService(region=region)
    errors: List[str] = []
    ids: List[str] = []

    try:
        control = svc._agentcore_control(region)
        token = None
        while time.monotonic() < deadline:
            kw = {"maxResults": 50}
            if token:
                kw["nextToken"] = token
            page = control.list_agent_runtimes(**kw)
            ids += [
                fleet_agent_id("agentcore-runtime", a["agentRuntimeId"])
                for a in page.get("agentRuntimes", [])
                if a.get("agentRuntimeId")
            ]
            token = page.get("nextToken")
            if not token:
                break
        else:
            errors.append("AgentCore enumeration hit the probe budget")
    except (BotoCoreError, ClientError) as e:
        errors.append(f"bedrock-agentcore-control:ListAgentRuntimes {svc._error_code(e)}")

    try:
        agent_client = svc._bedrock_agent(region)
        token = None
        while time.monotonic() < deadline:
            kw = {"maxResults": 100}
            if token:
                kw["nextToken"] = token
            page = agent_client.list_agents(**kw)
            ids += [
                fleet_agent_id("bedrock-agent", a["agentId"])
                for a in page.get("agentSummaries", [])
                if a.get("agentId")
            ]
            token = page.get("nextToken")
            if not token:
                break
        else:
            errors.append("Classic Bedrock agent enumeration hit the probe budget")
    except (BotoCoreError, ClientError) as e:
        errors.append(f"bedrock-agent:ListAgents {svc._error_code(e)}")

    roles: Dict[str, List[str]] = {}
    unresolved = 0
    if not ids:
        return roles, 0, 0, errors

    # THE TWO WAYS A ROLE GOES MISSING ARE NOW KEPT APART, AND COLLAPSING THEM WAS A LIVE
    # DEFECT. This returned a bare `Optional[str]`, so "the probe ran out of budget before it
    # looked" and "GetAgentRuntime answered and there was no role" both came back as None and
    # both landed in `unresolved`. Measured consequence on this estate, 2026-12-01: the fleet
    # surface reported "55 agent(s) were listed in us-east-1 and none of them had a readable
    # execution role" - a statement that is true of the counter and FALSE of the world.
    # `GetAgentRuntime` returns `roleArn` on 10 of 10 sampled runtimes.
    #
    # It is the defect this repo documents more than any other: two states with different
    # remedies reported as one token. A budget overrun needs the budget raised; a genuinely
    # absent role needs a product change. Reporting the first as the second sends the reader
    # to AWS to look for a field that is already there.
    #
    # `_SKIPPED` is a sentinel rather than a second return value because `pool.map` yields
    # pairs and a three-tuple per agent would be read positionally at the call site, which is
    # how the original collapse happened.
    _SKIPPED = "__budget__"

    def _one(agent_id: str) -> Tuple[str, Optional[str]]:
        if time.monotonic() >= deadline:
            return agent_id, _SKIPPED
        role_arn, _platform, _name, _err = svc.resolve_execution_role(agent_id, region)
        return agent_id, role_arn

    budget_skipped = 0
    with ThreadPoolExecutor(max_workers=min(_ARMABILITY_WORKERS, len(ids))) as pool:
        for agent_id, role_arn in pool.map(_one, ids):
            if role_arn == _SKIPPED:
                budget_skipped += 1
            elif role_arn:
                roles.setdefault(role_arn, []).append(agent_id)
            else:
                unresolved += 1

    if budget_skipped:
        # NAMED, with the arithmetic, because the whole point is that the reader can tell
        # this from an absence. Enumeration is what consumes the budget on a fleet this size
        # - measured 2026-12-01: ListAgentRuntimes ~16.7s per page over 2 pages plus
        # ListAgents ~16.2s is ~49s before resolution starts - while resolution itself is
        # ~1s (GetAgentRuntime mean 0.20s over 8 workers). So the remedy is the budget, and
        # the message says so rather than leaving the reader to guess.
        errors.append(
            f"{budget_skipped} of {len(ids)} agent(s) were NOT LOOKED AT: the probe budget "
            "was exhausted during enumeration, before execution-role resolution began. "
            "This is NOT 'no readable execution role' - those agents were never queried. "
            "Raise the probe budget."
        )

    return roles, len(ids), unresolved, errors


def _fleet_scalar(result: FleetArmabilityResult) -> Tuple[Optional[bool], str]:
    """The one boolean the posture surfaces consume, and the rule behind it.

    True   EVERY dedicated role the fleet has was probed and is proven armable, and there
           is at least one. Not "every role that fitted in the budget".
    False  at least one dedicated role is PROVEN NOT armable - there is an agent this
           deployment cannot contain, and that is the finding even if the other 17 roles
           pass. The fraction is always stated in the detail.
    None   anything else. Specifically: nothing was probed; some dedicated role is
           UNDETERMINED or was never reached (coverage unproven is not coverage); or the
           only armable roles are DEFAULT SERVICE ROLES, which is a measured state a
           boolean cannot express - True would tell an operator they have per-agent
           containment they do not have, and False would send them to "grant
           iam:PutRolePolicy", which is not the missing thing. Consumers render None as
           UNKNOWN and exclude it from the score, which is the correct handling for an
           input that is not a clean yes/no.
    """
    dedicated = [r for r in result.roles if r.role_class == ROLE_CLASS_DEDICATED]
    not_armable = [r for r in dedicated if r.state is RoleArmability.PROVEN_NOT_ARMABLE]
    undetermined = [r for r in dedicated if r.state is RoleArmability.UNDETERMINED]
    armable = [r for r in dedicated if r.state is RoleArmability.PROVEN_ARMABLE]
    # Roles the fleet HAS and this probe never looked at, because the per-probe cap
    # dropped them. They are as unproven as a failed simulation and are counted as such -
    # a True derived from 20 of 25 roles would be the extrapolation this whole rewrite
    # exists to remove.
    unseen = max(0, result.roles_discovered - len(result.roles))
    default_only = [
        r for r in result.roles
        if r.state is RoleArmability.ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE
    ]

    coverage = (
        f"Probed {result.roles_probed} of {result.roles_discovered} distinct execution "
        f"role(s) across {result.agents_discovered} agent(s) in {result.scope}"
        + (
            f"; {result.agents_role_unresolved} agent(s) had no readable execution role "
            "and are excluded, not counted as armable"
            if result.agents_role_unresolved else ""
        )
        + ". "
    )
    default_note = (
        f"{len(default_only)} role(s) carrying {sum(r.agent_count for r in default_only)} "
        "agent(s) are armable ONLY by mutating an AWS DEFAULT SERVICE ROLE, which is "
        "reported separately and NOT counted as armable. "
        if default_only else ""
    )

    if not result.roles:
        return None, coverage + default_note + (
            "No execution role was simulated, so armability is UNKNOWN - not false."
        )
    if not_armable:
        return False, coverage + default_note + (
            f"{len(not_armable)} of {len(dedicated)} dedicated role(s) are PROVEN NOT "
            f"armable, carrying {sum(r.agent_count for r in not_armable)} agent(s) this "
            "deployment could not contain during an incident. "
            + not_armable[0].detail
        )
    if undetermined or unseen:
        return None, coverage + default_note + (
            f"{len(armable)} dedicated role(s) are proven armable, "
            f"{len(undetermined)} could not be determined and {unseen} were never "
            "reached, so FLEET armability is UNKNOWN rather than true - partial coverage "
            "is not coverage. "
            + (undetermined[0].detail if undetermined else "")
        )
    if not armable:
        return None, coverage + default_note + (
            "No DEDICATED execution role was proven armable. Armability is reported "
            "UNKNOWN rather than false because the grant is not the missing piece: "
            "containment here would mean mutating a default service role."
        )
    return True, coverage + default_note + (
        f"All {len(armable)} probed dedicated execution role(s), carrying "
        f"{sum(r.agent_count for r in armable)} agent(s), are proven armable. Proves this "
        "backend's iam:PutRolePolicy grant on those roles, read-only; it does not prove a "
        "write will succeed, and it is not a statement that the switch has ever been "
        "armed or drilled."
    )


def probe_fleet_killswitch_armability(
    region: str = "us-east-1",
    budget_s: float = _ARMABILITY_BUDGET_S,
    max_roles: int = _ARMABILITY_MAX_ROLES,
) -> FleetArmabilityResult:
    """Armability of the fleet's REAL execution roles, one simulation per distinct role.

    Read-only throughout: `iam:SimulatePrincipalPolicy` against this backend's own caller
    identity, never an attempt-and-revert, which would momentarily deny a live agent.
    """
    deadline = time.monotonic() + budget_s
    sim_arn, identity_error = _simulation_source_arn(region)
    if sim_arn is None:
        return FleetArmabilityResult(
            armable=None, live=False, source="unavailable", scope=region,
            detail=identity_error or "This backend's identity is unknown; armability is UNKNOWN.",
            note=identity_error or "",
        )

    roles, agents_found, unresolved, errors = _discover_fleet_roles(region, deadline)
    result = FleetArmabilityResult(
        roles_discovered=len(roles),
        agents_discovered=agents_found,
        agents_role_unresolved=unresolved,
        scope=region,
        discovery_errors=errors,
    )

    if not roles:
        # No real role to probe. The synthetic-name fallback is reported as a NON-COVERAGE
        # datapoint and the verdict stays None: a simulation against a role name that is no
        # agent's role cannot say whether any agent can be contained, and the empty case is
        # a measured zero that must not be dressed up as a pass.
        probe_resource = _probe_resource_arn(sim_arn)
        fallback = ""
        if probe_resource:
            decision, err = _simulate_put_role_policy(
                aws_clients.client("iam", region), sim_arn, probe_resource
            )
            fallback = (
                f" A simulation against the SYNTHETIC role name {_PROBE_ROLE_NAME} "
                f"returned {decision!r}, which is a statement about one role NAME and not "
                "about any agent, so it does not change the verdict."
                if decision is not None else
                f" The synthetic-name fallback also failed ({err})."
            )
        # `source` stays "unavailable" even though the fallback simulation ran: nothing
        # that could support a verdict was measured, and the honest-degrade triple has to
        # agree with itself.
        result.source = "unavailable"
        result.scope = f"{region} (no real role probed)"
        result.armable = None
        result.live = False
        result.note = "; ".join(errors) if errors else ""

        if errors:
            # Enumeration itself failed - this is UNKNOWN, and distinct from both of the
            # cases below.
            why = (
                f"The fleet's real execution roles could not be enumerated in {region} "
                f"({'; '.join(errors)}), so coverage is UNKNOWN - not false."
            )
        elif agents_found:
            # The fleet was listed. Agents exist and NONE of them has a readable role, so
            # there is nothing to simulate against; the agents are excluded, not zeroed.
            why = (
                f"{agents_found} agent(s) were listed in {region} and none of them had a "
                "readable execution role, so there is no role to simulate against and "
                "armability is UNKNOWN. Those agents are excluded from the verdict, not "
                "counted as unarmable."
            )
        else:
            why = (
                f"No agent was found in {region}, so there is no execution role to arm and "
                "armability is UNDETERMINED rather than true or false. This is a measured "
                "zero: both platform listings succeeded and returned nothing."
            )
        result.detail = why + fallback
        return result

    # Biggest blast radius first, so a budget-truncated probe reports the roles that matter
    # most rather than an arbitrary slice.
    ordered = sorted(roles.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:max_roles]
    iam_client = aws_clients.client("iam", region)

    def _one(item) -> RoleArmabilityResult:
        role_arn, agents = item
        if time.monotonic() >= deadline:
            return RoleArmabilityResult(
                role=mask_arn(role_arn) or "<unnamed>",
                role_class=classify_execution_role(role_arn),
                state=RoleArmability.UNDETERMINED,
                error_code="ProbeBudgetExhausted",
                detail=(
                    f"The probe's {budget_s:.0f}s budget was exhausted before "
                    f"{mask_arn(role_arn)} was simulated, so its armability is "
                    "UNDETERMINED - not false."
                ),
                agents=list(agents),
            )
        return _probe_one_role(iam_client, sim_arn, role_arn, agents)

    with ThreadPoolExecutor(max_workers=min(_ARMABILITY_WORKERS, len(ordered))) as pool:
        result.roles = list(pool.map(_one, ordered))

    result.roles_probed = sum(
        1 for r in result.roles if r.state is not RoleArmability.UNDETERMINED
    )
    # `live` is a FLOOR: true once ONE role was actually simulated, and always read
    # alongside roles_probed / roles_discovered.
    result.live = result.roles_probed > 0
    result.source = "iam:SimulatePrincipalPolicy" if result.live else "unavailable"
    if len(roles) > max_roles:
        result.discovery_errors.append(
            f"{len(roles) - max_roles} distinct role(s) beyond the per-probe cap of "
            f"{max_roles} were not simulated"
        )
    result.armable, result.detail = _fleet_scalar(result)
    result.note = "; ".join(result.discovery_errors)
    return result


def cached_fleet_killswitch_armability(
    region: str = "us-east-1",
) -> Tuple[Optional[FleetArmabilityResult], Optional[str]]:
    """The FULL armability result, TTL-cached, or `(None, reason)` when it could not run.

    THREE CONSUMERS NOW SHARE ONE MEASUREMENT AND ONE FRESHNESS WINDOW. The two posture
    surfaces want only the scalar and go through `probe_agent_killswitch_armable` below,
    which now delegates here; HKMA-R-4.3's compliance arms want the per-role counts too,
    which the scalar throws away. One cache key means those arms cannot report a different
    armability than the posture does on the same screen.

    OWNING THE FRESHNESS RATHER THAN READING UNCACHED, deliberately. The uncached probe
    costs ~21s on the reference account and fires one `iam:SimulatePrincipalPolicy` per
    distinct execution role, so an uncached read on every compliance scan AND every
    checklist evaluation would be the dominant cost of both. The TTL is therefore stated in
    every verdict built on it, because a probe that armed and disarmed inside the window
    would be describing the previous state. `should_cache=lambda r: r.live` means a
    transient AWS failure never pins an UNKNOWN for the whole TTL.
    """
    try:
        result, _cached_at = get_or_load(
            f"killswitch:armability:{region}",
            _ARMABILITY_TTL_S,
            lambda: probe_fleet_killswitch_armability(region),
            should_cache=lambda r: r.live,
        )
    except Exception as e:  # noqa: BLE001 - a probe must not break the surface it feeds
        logger.info("Fleet armability probe failed: %s", e)
        return None, (
            f"The kill-switch armability probe could not run "
            f"({GovernAgentKillSwitchService._error_code(e)}), so armability is UNKNOWN, "
            "not false."
        )
    return result, None


def probe_agent_killswitch_armable(region: str = "us-east-1") -> Tuple[Optional[bool], str]:
    """`(armable, detail)` — can THIS deployment arm the kill switch on THIS fleet?

    The scalar form of `probe_fleet_killswitch_armability`, kept because two posture
    surfaces consume exactly this shape. `None` is UNKNOWN and is not "not armable" -
    reporting False from a probe that could not run would understate readiness just as
    confidently as the old code overstated it. See `_fleet_scalar` for when each value is
    returned, including why "armable only by mutating a default service role" is None.

    Reads the shared cache through `cached_fleet_killswitch_armability` and discards
    everything but the scalar, so this and HKMA-R-4.3 can never disagree.
    """
    result, reason = cached_fleet_killswitch_armability(region)
    if result is None:
        return None, reason or (
            "The kill-switch armability probe could not run, so armability is UNKNOWN, "
            "not false."
        )
    return result.armable, result.detail


class GovernAgentKillSwitchService:
    """Plans and applies the agent kill switch. Dry run is the caller's default."""

    def __init__(self, region: str = "us-east-1") -> None:
        self.region = region

    def _iam(self):
        # IAM is global; the region only affects the endpoint. The pin is declared once in
        # region_config.SERVICE_PINNED_REGIONS and applied by aws_clients, so the region
        # passed here is carried through unchanged and ignored for this service.
        return aws_clients.client("iam", self.region)

    def _agentcore_control(self, region: Optional[str] = None):
        return aws_clients.client("bedrock-agentcore-control", region or self.region)

    def _agentcore(self, region: Optional[str] = None):
        return aws_clients.client("bedrock-agentcore", region or self.region)

    def _bedrock_agent(self, region: Optional[str] = None):
        return aws_clients.client("bedrock-agent", region or self.region)

    # ───────────────────────── execution-role resolution ─────────────────────────

    def resolve_execution_role(
        self, agent_id: str, region: Optional[str] = None
    ) -> Tuple[Optional[str], Optional[str], Optional[str], Optional[str]]:
        """`(role_arn, platform, agent_name, error)` for an agent id.

        Accepts the fleet service's prefixed ids (`agentcore-<id>`, `bedrock-<id>`) as
        well as a bare id, because those prefixed forms are what every Govern surface
        shows and an operator will paste what they see.

        Returns an `error` string rather than raising so the caller can report a single
        UNAVAILABLE limb instead of a 500 - a kill switch that 500s during an incident is
        the least useful possible behaviour.
        """
        bare = agent_id
        platform: Optional[str] = None
        if agent_id.startswith("agentcore-"):
            bare, platform = agent_id[len("agentcore-"):], "agentcore-runtime"
        elif agent_id.startswith("bedrock-"):
            bare, platform = agent_id[len("bedrock-"):], "bedrock-agent"

        # AgentCore first when the prefix says so or is absent: GetAgentRuntime returns
        # roleArn directly, which is the cheapest definitive answer.
        if platform in (None, "agentcore-runtime"):
            try:
                r = self._agentcore_control(region).get_agent_runtime(agentRuntimeId=bare)
                return (
                    r.get("roleArn"),
                    "agentcore-runtime",
                    r.get("agentRuntimeName"),
                    None,
                )
            except (BotoCoreError, ClientError) as e:
                if platform == "agentcore-runtime":
                    return None, platform, None, self._error_code(e)

        if platform in (None, "bedrock-agent"):
            try:
                a = self._bedrock_agent(region).get_agent(agentId=bare)["agent"]
                return (
                    a.get("agentResourceRoleArn"),
                    "bedrock-agent",
                    a.get("agentName"),
                    None,
                )
            except (BotoCoreError, ClientError) as e:
                return None, platform or "bedrock-agent", None, self._error_code(e)

        return None, platform, None, "NotFound"

    @staticmethod
    def _error_code(e: Exception) -> str:
        if isinstance(e, ClientError):
            return e.response.get("Error", {}).get("Code", "ClientError")
        return type(e).__name__

    # ──────────────────────── the expected-role race guard ────────────────────────
    #
    # Both helpers return a FAILED LimbResult or None. FAILED and not UNAVAILABLE,
    # because UNAVAILABLE means "the platform offers no mechanism for this limb on this
    # agent" - a permanent fact about the estate - whereas a role that moved under us is
    # a transient, retryable condition whose consequence is the one that matters:
    # NOTHING WAS DONE and the agent is not contained. `armed` stays False either way,
    # since only an APPLIED limb sets it.

    def _expected_role_refusal(
        self,
        agent_id: str,
        expected_role: str,
        resolved_role_arn: Optional[str],
        verb: str,
        resolve_error: Optional[str] = None,
    ) -> Optional[LimbResult]:
        """Refuse when the CALLER's stated role is not the agent's role right now.

        For callers that analysed a role earlier and are acting on that analysis - the
        inventory gate proves exclusivity for one role, the fleet controls build a blast
        radius for one role - the window between that analysis and this call is exactly
        where the role can move. They used to compare afterwards, which can only report a
        divergence that has already been written.
        """
        if _normalised_role_name(expected_role) is None:
            return LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=LimbOutcome.FAILED,
                detail=(
                    f"REFUSED: expected_role {_safe_role_label(expected_role)} is neither a "
                    "role ARN nor a role name, so the guard could not be evaluated and "
                    f"nothing was {verb}. Refused rather than ignored - silently dropping "
                    "the guard would hand back the race it exists to close."
                ),
                aws_api="iam:PutRolePolicy",
                error_code="ExpectedRoleUnusable",
            )
        if _roles_match(expected_role, resolved_role_arn):
            return None
        if not resolved_role_arn:
            # The expectation cannot be CHECKED, which is a different finding from an
            # expectation that was checked and failed. Still a refusal, and the error code
            # says which of the two it was.
            code = resolve_error or "RoleUnresolved"
            return LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=LimbOutcome.FAILED,
                detail=(
                    f"REFUSED: the caller stated it was acting on execution role "
                    f"{_safe_role_label(expected_role)}, and {agent_id}'s current role "
                    f"could not be read at all ({code}), so the expectation could not be "
                    f"checked. Nothing was {verb}. This is UNKNOWN, not a mismatch - but "
                    "an unverified expectation is not a licence to write."
                ),
                aws_api="iam:PutRolePolicy",
                error_code=code,
            )
        return LimbResult(
            limb=KillSwitchLimb.ACCESS_REVOCATION,
            outcome=LimbOutcome.FAILED,
            detail=(
                f"REFUSED: the caller stated it was acting on execution role "
                f"{_safe_role_label(expected_role)}, but {agent_id} resolves to "
                f"{_safe_role_label(resolved_role_arn)} right now. Nothing was {verb}. "
                "The agent was almost certainly redeployed onto a different role since the "
                "caller read it, and writing to the stated role anyway would either act on "
                "a role this agent no longer uses - reporting containment that does not "
                "exist - or deny a role that now belongs only to other agents. Re-read the "
                "role and retry."
            ),
            aws_api="iam:PutRolePolicy",
            target=mask_arn(resolved_role_arn),
            error_code="ExpectedRoleMismatch",
        )

    def _reconfirm_role_refusal(
        self,
        agent_id: str,
        planned_role_arn: str,
        region: Optional[str],
        aws_api: str,
        verb: str,
    ) -> Optional[LimbResult]:
        """Re-read the agent's role immediately before the write. Refuse on any doubt.

        This is the unconditional half of the guard: it protects every caller, including
        one that passed no `expected_role`, because the resolve-then-mutate window exists
        regardless of who called.

        A re-read that FAILS is also a refusal. That is the uncomfortable direction - it
        means declining to arm during an incident over a throttle - and it is still right:
        a role that cannot be re-read cannot be shown to still be this agent's, and
        "cannot determine" resolving to "write anyway" is how a Deny lands on thirteen
        unrelated agents. The refusal says so, and names the role so an operator can act
        out of band if the re-read keeps failing.
        """
        fresh_arn, _platform, _name, fresh_error = self.resolve_execution_role(
            agent_id, region
        )
        if fresh_error or not fresh_arn:
            code = fresh_error or "RoleReconfirmUnavailable"
            logger.warning(
                "AGENT KILL SWITCH REFUSED (role not re-confirmable): agent=%s role=%s code=%s",
                agent_id, _safe_role_label(planned_role_arn), code,
            )
            return LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=LimbOutcome.FAILED,
                detail=(
                    f"REFUSED before writing: {agent_id}'s execution role could not be "
                    f"re-confirmed immediately before the write ({code}). The plan targeted "
                    f"{_safe_role_label(planned_role_arn)} and NOTHING WAS {verb.upper()}, "
                    "because a role that cannot be re-read cannot be shown to still be this "
                    "agent's. Retry; if the re-read keeps failing, act on the named role out "
                    "of band rather than letting this call write to a role it cannot verify."
                ),
                aws_api=aws_api,
                target=mask_arn(planned_role_arn),
                error_code=code,
            )
        if _roles_match(planned_role_arn, fresh_arn):
            return None
        logger.warning(
            "AGENT KILL SWITCH REFUSED (role changed under the plan): agent=%s planned=%s fresh=%s",
            agent_id, _safe_role_label(planned_role_arn), _safe_role_label(fresh_arn),
        )
        return LimbResult(
            limb=KillSwitchLimb.ACCESS_REVOCATION,
            outcome=LimbOutcome.FAILED,
            detail=(
                f"REFUSED before writing: {agent_id}'s execution role CHANGED between the "
                f"plan and the write. The plan targeted "
                f"{_safe_role_label(planned_role_arn)}; a fresh read now returns "
                f"{_safe_role_label(fresh_arn)}. NOTHING WAS {verb.upper()}. Writing anyway "
                "would either act on a role the agent no longer uses - reporting containment "
                "that does not exist - or act on a role that now carries only other agents. "
                "Re-run to plan against the current role."
            ),
            aws_api=aws_api,
            target=mask_arn(fresh_arn),
            error_code="ExpectedRoleMismatch",
        )

    # ───────────────────────────────── arm / plan ─────────────────────────────────

    def arm(
        self,
        agent_id: str,
        request: AgentKillSwitchRequest,
        requested_by: Optional[str] = None,
        region: Optional[str] = None,
        expected_role: Optional[str] = None,
    ) -> AgentKillSwitchResponse:
        """Plan (default) or apply the kill switch for one agent.

        Every limb is attempted independently and reported independently. A failure on
        one does not abort the others: during an incident, revoking access is worth
        doing even if a session id turns out to be stale.

        `expected_role` is the execution role the CALLER believes it is acting on - an
        ARN, a `mask_arn` tail, or a bare role name. When supplied, the access-revocation
        limb is REFUSED unless the agent still resolves to that role. Optional, so the
        existing callers keep working, but a caller that resolved the role earlier and
        reasoned about its occupants should pass it: that reasoning is void if the role
        moved. Independently of this argument, a LIVE run always re-resolves the role
        immediately before the write and refuses if it has changed or cannot be re-read -
        see this module's docstring.
        """
        role_arn, platform, agent_name, resolve_error = self.resolve_execution_role(
            agent_id, region
        )
        limbs: List[LimbResult] = []

        # ── Limb 1: access revocation ──
        role_name = _role_name_from_arn(role_arn) if role_arn else None
        expected_refusal = (
            self._expected_role_refusal(
                agent_id, expected_role, role_arn, "armed", resolve_error
            )
            if expected_role is not None else None
        )
        if expected_refusal is not None:
            # First, and ahead of the unresolvable-role branch: when the caller stated a
            # role and the agent does not resolve to it, the caller's belief is the thing
            # that is wrong, and saying so is more useful than "could not resolve a role".
            limbs.append(expected_refusal)
        elif resolve_error or not role_arn:
            limbs.append(LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=LimbOutcome.UNAVAILABLE,
                detail=(
                    f"Could not resolve an execution role for {agent_id}"
                    + (f" ({resolve_error})" if resolve_error else "")
                    + ". Without the role there is nothing to deny, so this limb cannot "
                      "run - it is reported unavailable rather than skipped, because the "
                      "agent may well be acting and this switch cannot stop it."
                ),
                aws_api="bedrock-agentcore-control:GetAgentRuntime / bedrock-agent:GetAgent",
                error_code=resolve_error,
            ))
        elif not role_name:
            limbs.append(LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=LimbOutcome.UNAVAILABLE,
                detail=(
                    f"The execution role ARN {mask_arn_in_text(role_arn)!r} is not in a shape PutRolePolicy "
                    "accepts (it needs a role name). Refused rather than guessed: arming "
                    "the wrong role is worse than not arming."
                ),
                aws_api="iam:PutRolePolicy",
                target=mask_arn(role_arn),
            ))
        elif request.dry_run:
            limbs.append(LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=LimbOutcome.PLANNED,
                detail=(
                    f"Would attach inline policy {KILLSWITCH_POLICY_NAME} to role "
                    f"{role_name}, denying {', '.join(KILLSWITCH_DENIED_ACTIONS)} on all "
                    "resources. Deny overrides the role's existing Allows, so the agent "
                    "stops acting even mid-session. Reversible with iam:DeleteRolePolicy. "
                    "A live run re-reads this agent's execution role immediately before "
                    "writing and refuses if it is no longer "
                    f"{role_name} - so the role named here is the only role a live run can "
                    "touch."
                ),
                aws_api="iam:PutRolePolicy",
                target=mask_arn(role_arn),
            ))
        elif (
            reconfirm_refusal := self._reconfirm_role_refusal(
                agent_id, role_arn, region, "iam:PutRolePolicy", "armed"
            )
        ) is not None:
            # The unconditional half of the race guard, live runs only: a dry run writes
            # nothing, so there is no window to protect and no reason to make the safe
            # path cost an extra API call during an incident.
            limbs.append(reconfirm_refusal)
        else:
            try:
                self._iam().put_role_policy(
                    RoleName=role_name,
                    PolicyName=KILLSWITCH_POLICY_NAME,
                    PolicyDocument=json.dumps(_killswitch_policy_document()),
                )
                logger.warning(
                    "AGENT KILL SWITCH ARMED: agent=%s role=%s by=%s reason=%r",
                    agent_id, role_name, requested_by or "unknown", request.reason,
                )
                limbs.append(LimbResult(
                    limb=KillSwitchLimb.ACCESS_REVOCATION,
                    outcome=LimbOutcome.APPLIED,
                    detail=(
                        f"Attached inline policy {KILLSWITCH_POLICY_NAME} to role "
                        f"{role_name}. The agent can no longer invoke a model or any "
                        "bedrock-agentcore action. Reverse with disarm()."
                    ),
                    aws_api="iam:PutRolePolicy",
                    target=mask_arn(role_arn),
                ))
            except (BotoCoreError, ClientError) as e:
                code = self._error_code(e)
                logger.error(
                    "AGENT KILL SWITCH FAILED: agent=%s role=%s code=%s: %s",
                    agent_id, role_name, code, e,
                )
                limbs.append(LimbResult(
                    limb=KillSwitchLimb.ACCESS_REVOCATION,
                    outcome=LimbOutcome.FAILED,
                    detail=(
                        f"PutRolePolicy on {role_name} failed with {code}. The agent is "
                        "NOT contained. Commonly a missing iam:PutRolePolicy grant on "
                        "this backend's own role, or a permissions boundary on the "
                        "target role."
                    ),
                    aws_api="iam:PutRolePolicy",
                    target=mask_arn(role_arn),
                    error_code=code,
                ))

        # ── Limb 2: session termination ──
        limbs.append(self._terminate_sessions(agent_id, platform, request, region))

        # ── Limb 3: inbound block ──
        limbs.append(LimbResult(
            limb=KillSwitchLimb.INBOUND_BLOCK,
            outcome=LimbOutcome.UNAVAILABLE,
            detail=(
                "Not implemented. Refusing new invocations at the endpoint would mean "
                "DeleteAgentRuntimeEndpoint or an UpdateAgentRuntimeEndpoint that is not "
                "cheaply reversible - a different risk posture from a reversible deny. "
                "The access-revocation limb already prevents the agent ACTING on a new "
                "invocation, so the gap is that a caller still gets a connection, not "
                "that the agent can still do work."
            ),
            aws_api="bedrock-agentcore-control:UpdateAgentRuntimeEndpoint",
        ))

        armed = any(l.outcome == LimbOutcome.APPLIED for l in limbs)
        return AgentKillSwitchResponse(
            agent_id=agent_id,
            agent_name=agent_name,
            platform=platform,
            dry_run=request.dry_run,
            limbs=limbs,
            armed=armed,
            reason=request.reason,
            requested_by=requested_by,
            note=(
                "DRY RUN - no AWS call was made. Send dry_run=false to arm."
                if request.dry_run else
                "Live run. Access revocation is reversible via the disarm endpoint."
            ),
        )

    def _terminate_sessions(
        self,
        agent_id: str,
        platform: Optional[str],
        request: AgentKillSwitchRequest,
        region: Optional[str],
    ) -> LimbResult:
        """StopRuntimeSession for each caller-supplied session id."""
        if platform != "agentcore-runtime":
            return LimbResult(
                limb=KillSwitchLimb.SESSION_TERMINATION,
                outcome=LimbOutcome.UNAVAILABLE,
                detail=(
                    "StopRuntimeSession applies to AgentCore runtimes only; classic "
                    "Bedrock agents expose no session-termination API. Access revocation "
                    "is the containment path for them."
                ),
                aws_api="bedrock-agentcore:StopRuntimeSession",
            )

        if not request.runtime_session_ids:
            return LimbResult(
                limb=KillSwitchLimb.SESSION_TERMINATION,
                outcome=LimbOutcome.SKIPPED,
                detail=(
                    "No session ids supplied, so nothing was terminated. This is NOT a "
                    "statement that no sessions are running: StopRuntimeSession requires "
                    "a runtimeSessionId and AWS exposes no enumeration of live runtime "
                    "sessions (bedrock-agentcore ListSessions is the MEMORY session list "
                    "and requires memoryId and actorId). Supply the ids you hold, or rely "
                    "on access revocation, which binds regardless of session."
                ),
                aws_api="bedrock-agentcore:StopRuntimeSession",
            )

        runtime_arn = self._runtime_arn(agent_id, region)
        if not runtime_arn:
            return LimbResult(
                limb=KillSwitchLimb.SESSION_TERMINATION,
                outcome=LimbOutcome.UNAVAILABLE,
                detail=(
                    f"Could not resolve the runtime ARN for {agent_id}, which "
                    "StopRuntimeSession requires alongside the session id."
                ),
                aws_api="bedrock-agentcore:StopRuntimeSession",
            )

        n = len(request.runtime_session_ids)
        if request.dry_run:
            return LimbResult(
                limb=KillSwitchLimb.SESSION_TERMINATION,
                outcome=LimbOutcome.PLANNED,
                detail=(
                    f"Would call StopRuntimeSession for {n} supplied session id(s) on "
                    f"{mask_arn(runtime_arn)}. Each is attempted independently; a stale id fails "
                    "that one session only."
                ),
                aws_api="bedrock-agentcore:StopRuntimeSession",
                target=mask_arn(runtime_arn),
            )

        stopped, failures = 0, []
        client = self._agentcore(region)
        for sid in request.runtime_session_ids:
            try:
                client.stop_runtime_session(
                    runtimeSessionId=sid, agentRuntimeArn=runtime_arn
                )
                stopped += 1
            except (BotoCoreError, ClientError) as e:
                failures.append(f"{sid}:{self._error_code(e)}")

        if stopped and not failures:
            outcome = LimbOutcome.APPLIED
        elif stopped:
            # Partial. APPLIED, because sessions genuinely were stopped, but the detail
            # names every failure - a caller must not read "applied" as "all contained".
            outcome = LimbOutcome.APPLIED
        else:
            outcome = LimbOutcome.FAILED

        return LimbResult(
            limb=KillSwitchLimb.SESSION_TERMINATION,
            outcome=outcome,
            detail=(
                f"Stopped {stopped} of {n} supplied session(s)."
                + (f" Failed: {', '.join(failures)}." if failures else "")
                + " Sessions not supplied were not touched and are not accounted for."
            ),
            aws_api="bedrock-agentcore:StopRuntimeSession",
            target=mask_arn(runtime_arn),
            error_code=failures[0].split(":")[-1] if failures and not stopped else None,
        )

    def _runtime_arn(self, agent_id: str, region: Optional[str]) -> Optional[str]:
        bare = agent_id[len("agentcore-"):] if agent_id.startswith("agentcore-") else agent_id
        try:
            r = self._agentcore_control(region).get_agent_runtime(agentRuntimeId=bare)
            return r.get("agentRuntimeArn")
        except (BotoCoreError, ClientError) as e:
            logger.warning("Runtime ARN unresolved for %s: %s", agent_id, e)
            return None

    # ─────────────────────────────── disarm / state ───────────────────────────────

    def disarm(
        self,
        agent_id: str,
        requested_by: Optional[str] = None,
        dry_run: bool = True,
        region: Optional[str] = None,
        expected_role: Optional[str] = None,
    ) -> AgentKillSwitchResponse:
        """Remove the deny policy. Dry run by default, symmetrically with arm().

        DOES DISARM NEED THE SAME RACE GUARD? YES, AND IT IS APPLIED HERE.
        ------------------------------------------------------------------
        The argument that it does not: the write is a DeleteRolePolicy of one fixed,
        AVA-owned policy name, so a mis-targeted call cannot destroy anything a customer
        wrote, and the direction of the error is a loosening rather than an outage.

        That argument is wrong, for a specific reason. If the agent's role moved after the
        resolve, this call deletes `AvaAgentKillSwitchDeny` from a role that is no longer
        the named agent's - so it SILENTLY RELEASES every other occupant of the stale role
        (up to thirteen agents on this estate, ten of them governed) while reporting
        success for an agent that is in fact still denied through its new role. That is a
        false all-clear on a containment control, which is the exact failure mode this
        module is built to avoid, and it is worse than the arm case in one respect: arming
        the wrong role is loud, because the denied agents fail immediately, whereas
        un-denying the wrong role is silent.

        The asymmetry is only in what a REFUSAL costs. Refusing to arm leaves an agent
        running; refusing to disarm leaves agents denied - an availability cost, not a
        containment hole - so refusing is the safe direction on both sides, and neither
        refusal is a reason to skip the check.
        """
        role_arn, platform, agent_name, resolve_error = self.resolve_execution_role(
            agent_id, region
        )
        role_name = _role_name_from_arn(role_arn) if role_arn else None
        limbs: List[LimbResult] = []

        expected_refusal = (
            self._expected_role_refusal(
                agent_id, expected_role, role_arn, "removed", resolve_error
            )
            if expected_role is not None else None
        )

        if expected_refusal is not None:
            limbs.append(expected_refusal.model_copy(
                update={"aws_api": "iam:DeleteRolePolicy"}
            ))
        elif not role_name:
            limbs.append(LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=LimbOutcome.UNAVAILABLE,
                detail=(
                    f"Could not resolve an execution role for {agent_id}"
                    + (f" ({resolve_error})" if resolve_error else "")
                    + ", so there is no policy to remove."
                ),
                error_code=resolve_error,
            ))
        elif dry_run:
            limbs.append(LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=LimbOutcome.PLANNED,
                detail=(
                    f"Would delete inline policy {KILLSWITCH_POLICY_NAME} from role "
                    f"{role_name}, restoring the role's own grants for EVERY occupant of "
                    "that role. A live run re-reads this agent's execution role "
                    f"immediately before deleting and refuses if it is no longer "
                    f"{role_name}."
                ),
                aws_api="iam:DeleteRolePolicy",
                target=mask_arn(role_arn),
            ))
        elif (
            reconfirm_refusal := self._reconfirm_role_refusal(
                agent_id, role_arn, region, "iam:DeleteRolePolicy", "removed"
            )
        ) is not None:
            limbs.append(reconfirm_refusal)
        else:
            try:
                self._iam().delete_role_policy(
                    RoleName=role_name, PolicyName=KILLSWITCH_POLICY_NAME
                )
                logger.warning(
                    "AGENT KILL SWITCH DISARMED: agent=%s role=%s by=%s",
                    agent_id, role_name, requested_by or "unknown",
                )
                limbs.append(LimbResult(
                    limb=KillSwitchLimb.ACCESS_REVOCATION,
                    outcome=LimbOutcome.APPLIED,
                    detail=f"Deleted {KILLSWITCH_POLICY_NAME} from role {role_name}.",
                    aws_api="iam:DeleteRolePolicy",
                    target=mask_arn(role_arn),
                ))
            except (BotoCoreError, ClientError) as e:
                code = self._error_code(e)
                # NoSuchEntity means it was already absent, which is the desired end
                # state - reporting that as a failure would push an operator into
                # retrying a no-op during an incident.
                already_gone = code in ("NoSuchEntity", "NoSuchEntityException")
                limbs.append(LimbResult(
                    limb=KillSwitchLimb.ACCESS_REVOCATION,
                    outcome=LimbOutcome.APPLIED if already_gone else LimbOutcome.FAILED,
                    detail=(
                        f"{KILLSWITCH_POLICY_NAME} was already absent from {role_name}; "
                        "the role is not denied."
                        if already_gone else
                        f"DeleteRolePolicy on {role_name} failed with {code}. The agent "
                        "is STILL denied."
                    ),
                    aws_api="iam:DeleteRolePolicy",
                    target=mask_arn(role_arn),
                    error_code=None if already_gone else code,
                ))

        return AgentKillSwitchResponse(
            agent_id=agent_id,
            agent_name=agent_name,
            platform=platform,
            dry_run=dry_run,
            limbs=limbs,
            armed=False,
            reason="disarm",
            requested_by=requested_by,
            note=(
                "DRY RUN - no AWS call was made."
                if dry_run else
                "Live run. Session termination is not reversible and is not attempted here."
            ),
        )

    def state(self, agent_id: str, region: Optional[str] = None) -> AgentKillSwitchState:
        """Is the deny policy currently on the agent's execution role?

        `armed=None` when IAM could not be read. That is not False: an unreadable role
        makes the state unknown, and publishing "not armed" from an AccessDenied would be
        a false all-clear on the one control an operator checks during an incident.
        """
        role_arn, _platform, _name, resolve_error = self.resolve_execution_role(
            agent_id, region
        )
        role_name = _role_name_from_arn(role_arn) if role_arn else None
        if not role_name:
            return AgentKillSwitchState(
                agent_id=agent_id,
                armed=None,
                role_arn=mask_arn(role_arn),
                live=False,
                source="unavailable",
                note=(
                    "Execution role unresolved"
                    + (f" ({resolve_error})" if resolve_error else "")
                    + "; armed state is UNKNOWN, not false."
                ),
            )
        try:
            policies = self._iam().list_role_policies(RoleName=role_name)
            names = policies.get("PolicyNames", [])
        except (BotoCoreError, ClientError) as e:
            code = self._error_code(e)
            return AgentKillSwitchState(
                agent_id=agent_id,
                armed=None,
                role_arn=mask_arn(role_arn),
                live=False,
                source="unavailable",
                note=(
                    f"iam:ListRolePolicies on {role_name} raised {code}; armed state is "
                    "UNKNOWN, not false."
                ),
            )
        return AgentKillSwitchState(
            agent_id=agent_id,
            armed=KILLSWITCH_POLICY_NAME in names,
            role_arn=mask_arn(role_arn),
            policy_name=KILLSWITCH_POLICY_NAME,
            live=True,
            source="iam",
            note=f"{len(names)} inline policy(ies) on {role_name}.",
        )

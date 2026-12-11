"""The two callers that PROVE something about a role must pin it on the write.

`GovernAgentKillSwitchService._expected_role_refusal` exists for exactly two callers, and
its own docstring names them: "the inventory gate proves exclusivity for one role, the
fleet controls build a blast radius for one role". Neither passed `expected_role`.

WHAT THAT LEFT OPEN, AND WHY IT IS NOT HYPOTHETICAL
---------------------------------------------------
`arm()` deliberately re-resolves the execution role for itself rather than accepting one.
That is a genuine independent second read, and it is also a SEAM: the caller proved
something about role A, and if `arm()` resolves role B then that proof does not cover what
got written. Both call sites COMPARED the two answers afterwards and logged a mismatch -
which, on a live run, can only report a divergence that has already been written to IAM.

  * fleet controls: the blast radius ("denying this stops 14 agents, not the 1 you named")
    was computed over role A while the Deny landed on role B.
  * inventory gate: the exclusivity proof ("no other fleet agent occupies this role") was
    computed over role A while the Deny landed on role B, which may carry agents that ARE
    in the inventory. That is the gate's one safety invariant.
  * disarm is the worst of the three and it is SILENT: deleting the deny policy from a
    stale role releases every other occupant of that role while reporting success for an
    agent that is still denied through its new one.

THE PROPAGATION FAILURE THIS FILE ALSO GUARDS
---------------------------------------------
Both call sites carried a paragraph saying preventing this "needs arm() to accept an
expected-role argument, which is a change to a shared mechanism and is reported rather
than taken". The argument had ALREADY been added. So the explanation of a deferral had
become the next author's statement of current state - this repo's documented failure mode.
The tests below assert the kwarg's EFFECT, not the comment, because a comment cannot fail.
"""

from __future__ import annotations

from datetime import datetime, timezone

import boto3
import pytest
from botocore.stub import Stubber

import services.govern_inventory_gate_service as gate_mod
from models.govern_agentcore import (
    SCOPE_TAGS_ABSENT,
    SCOPE_TAGS_PRESENT,
    SCOPE_TAGS_SOURCE_READ,
    DiscoveredAgent,
    DiscoveredAgentsResponse,
)
from models.govern_fleet_actions import TargetOutcome
from models.govern_inventory_gate import InventoryGateEnforceRequest
from services.govern_agent_killswitch_service import GovernAgentKillSwitchService
from services.govern_agentcore_service import partition_scope
from services.govern_fleet_actions_service import _AgentRow, GovernFleetActionsService
from services.govern_inventory_gate_service import GovernInventoryGateService

ACCOUNT = "123456789012"
REGION = "us-east-1"
NOW = datetime(2026, 11, 2, tzinfo=timezone.utc)
UC = "uc-0123456789"

ROLE_A = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-aaaaaaaaaa"
ROLE_B = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-bbbbbbbbbb"


def _client(service):
    return boto3.client(
        service, region_name=REGION,
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


def _role_arn(name: str) -> str:
    return f"arn:aws:iam::{ACCOUNT}:role/{name}"


# ═════════════════════════ 1. fleet controls (_apply_to_role) ═════════════════════════


def _fleet_service(resolved_role: str) -> GovernFleetActionsService:
    """A fleet-actions service whose kill switch resolves `resolved_role` for every agent.

    The ONE thing under test is the divergence between the role `_apply_to_role` was
    handed (which is what the blast radius was proved over) and the role `arm()` resolves
    for itself. No IAM client is wired at all: with the kwarg in place the refusal fires
    before any write is attempted, and if a write WERE attempted the missing client would
    raise rather than pass quietly.
    """
    svc = GovernFleetActionsService(region=REGION)
    ks = GovernAgentKillSwitchService(region=REGION)
    ks.resolve_execution_role = (
        lambda agent_id, region=None: (_role_arn(resolved_role), "agentcore-runtime", agent_id, None)
    )
    svc._killswitch = ks
    return svc


def _row(role: str) -> _AgentRow:
    return _AgentRow(
        agent_id="agentcore-r1", name="dora_specialist", platform="agentcore-runtime",
        role_arn=_role_arn(role), role_name=role,
    )


@pytest.mark.parametrize("undo", [False, True], ids=["arm", "disarm"])
def test_fleet_action_refuses_when_the_role_moved_under_it(undo):
    """Role A was analysed; the agent now resolves to role B. Nothing may be written.

    Parametrised over BOTH limbs: the disarm half was the one with no guard at all on
    either side of the wire, and it fails silently.
    """
    svc = _fleet_service(resolved_role=ROLE_B)
    row = _row(ROLE_A)

    target = svc._apply_to_role(
        role_name=ROLE_A, members=[row], representative=row,
        reason="role-moved check", dry_run=True, requested_by="tester", undo=undo,
    )

    assert target.outcome is TargetOutcome.FAILED, (
        "the kill switch resolved a role the blast radius was not proved over, so the "
        "limb must refuse rather than plan or apply"
    )
    # FAILED alone could come from any number of causes; assert it is THIS one.
    assert "ExpectedRoleMismatch" in (target.detail or "") or "REFUSED" in (target.detail or "")


@pytest.mark.parametrize("undo", [False, True], ids=["arm", "disarm"])
def test_fleet_action_proceeds_when_the_role_is_unchanged(undo):
    """THE COUNTER-TEST. Without it, a limb hardwired to FAILED would pass above.

    A dry run against the SAME role must still reach PLANNED - the guard must not be a
    blanket refusal.
    """
    svc = _fleet_service(resolved_role=ROLE_A)
    row = _row(ROLE_A)

    target = svc._apply_to_role(
        role_name=ROLE_A, members=[row], representative=row,
        reason="unchanged role check", dry_run=True, requested_by="tester", undo=undo,
    )

    assert target.outcome is TargetOutcome.PLANNED
    assert "ExpectedRoleMismatch" not in (target.detail or "")


def test_fleet_action_with_an_unresolvable_role_states_no_expectation():
    """`role_arn=None` means nothing was proved, so no expectation may be stated.

    Passing a placeholder would be worse than passing nothing: `_expected_role_refusal`
    returns an `ExpectedRoleUnusable` refusal for an unparseable value, which would turn
    "we could not read the role" into "the caller lied about the role".
    """
    svc = _fleet_service(resolved_role=ROLE_A)
    row = _AgentRow(
        agent_id="agentcore-r9", name="unreadable", platform="agentcore-runtime",
        role_arn=None, role_name=None,
    )

    target = svc._apply_to_role(
        role_name=ROLE_A, members=[row], representative=row,
        reason="unresolvable role check", dry_run=True, requested_by="tester", undo=False,
    )

    # No expectation was stated, so the limb is NOT refused for ExpectedRoleUnusable.
    assert "ExpectedRoleUnusable" not in (target.detail or "")


# ═════════════════════════ 2. inventory gate ═════════════════════════


def _rt_id(name):
    return f"{name}-abcdefghij"


def _rt_arn(name):
    return f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}:runtime/{name}-abcdefghij"


def _runtime(name, uc=None):
    return DiscoveredAgent(
        id=_rt_id(name), name=name, status="READY", platform="agentcore-runtime",
        arn=_rt_arn(name), version="1",
        scope_use_case_id=uc, scope_live=True,
        scope_source=SCOPE_TAGS_PRESENT if uc else SCOPE_TAGS_ABSENT,
        scope_note=None if uc else "Tags read; no use-case tag.",
    )


def _discovered(agents):
    part = partition_scope(agents)
    return DiscoveredAgentsResponse(
        agents=agents, total=len(agents), bedrock_agents=0,
        agentcore_runtimes=len(agents), live=True, source="bedrock+agentcore",
        scope_tags_live=part.complete, scope_tags_source=SCOPE_TAGS_SOURCE_READ,
        scope_attributed=part.attributed, scope_unattributed=part.unattributed,
        scope_indeterminate=part.indeterminate, scope_measured=part.measured,
        scope_regions_measured=1, scope_regions_total=1,
    )


def _queue_runtime_role(sa, agent, role_arn):
    sa.add_response(
        "get_agent_runtime",
        {"agentRuntimeArn": _rt_arn(agent.name), "agentRuntimeName": agent.name,
         "agentRuntimeId": _rt_id(agent.name), "agentRuntimeVersion": "1",
         "createdAt": NOW, "lastUpdatedAt": NOW, "roleArn": role_arn,
         "status": "READY", "lifecycleConfiguration": {}},
        {"agentRuntimeId": _rt_id(agent.name)},
    )


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    """The gate's status is TTL-cached in a module-level store keyed only on region."""
    from core.ttl_cache import invalidate_prefix

    invalidate_prefix("inventory-gate:")
    yield
    invalidate_prefix("inventory-gate:")


def _gate(monkeypatch, walk_role: str, arm_role: str):
    """A gate whose role WALK sees `walk_role` and whose `arm()` re-read sees `arm_role`.

    `_ROLE_WORKERS` is forced to 1 so Stubber's ordered queue matches call order; with
    the real fan-out width the order is nondeterministic and Stubber fails on a queue
    mismatch rather than on anything under test.

    NO IAM response is queued. Stubber raises on an unexpected call, so a write attempt
    fails this test instead of passing quietly - and that is the whole point: the refusal
    has to happen BEFORE the write, not be reported after it.
    """
    monkeypatch.setattr(gate_mod, "_ROLE_WORKERS", 1)
    agent = _runtime("shadow_agent")          # no use-case tag: a measured absence
    discovered = _discovered([agent])

    svc = GovernInventoryGateService(region=REGION)
    svc._agentcore.get_agents = lambda: discovered

    agentcore = _client("bedrock-agentcore-control")
    sa = Stubber(agentcore)
    _queue_runtime_role(sa, agent, _role_arn(walk_role))   # the walk
    _queue_runtime_role(sa, agent, _role_arn(arm_role))    # arm()'s own re-read
    svc._killswitch._agentcore_control = lambda region=None: agentcore
    svc._killswitch._bedrock_agent = lambda region=None: _client("bedrock-agent")
    svc._killswitch._iam = lambda: _client("iam")
    return svc, sa


def _revocation(action):
    limb = next((l for l in action.limbs if l.limb.value == "access_revocation"), None)
    assert limb is not None, "the access-revocation limb must always be reported"
    return limb


def test_inventory_gate_refuses_when_the_role_moved_under_the_exclusivity_proof(monkeypatch):
    """The gate's one safety invariant: never act on a role it did not prove exclusive.

    THE ASSERTION IS ON THE LIMB, NOT THE DETAIL STRING, and that distinction was
    measured rather than chosen. A first version of this test asserted
    `"REFUSED" in detail or "NOT the role" in detail` and stayed GREEN with the
    `expected_role` kwarg mutated away - because the gate's pre-existing post-hoc mismatch
    WARNING already contains "which is NOT the role ... the exclusivity analysis was run
    against". The substring was satisfied by the very text that proves the race was only
    recorded. `error_code` can only come from `_expected_role_refusal`.
    """
    svc, sa = _gate(monkeypatch, walk_role=ROLE_A, arm_role=ROLE_B)

    with sa:
        out = svc.enforce(InventoryGateEnforceRequest(
            reason="HKMA B1/15C role-moved check", dry_run=True,
        ))

    assert out.refused is False, "the precondition pass itself should not refuse here"
    assert len(out.enforceable) == 1
    limb = _revocation(out.enforceable[0])
    assert limb.outcome.value == "failed", (
        "the role moved after the exclusivity proof, so the limb must refuse - a PLANNED "
        "limb here means the gate would write to a role it never analysed"
    )
    assert limb.error_code == "ExpectedRoleMismatch"
    # And the action must not describe a write it is not going to make.
    detail = out.enforceable[0].detail or ""
    assert detail.startswith("NOT ENFORCED")
    assert "WOULD attach inline policy" not in detail
    # Nor claim the role among those it would deny.
    assert out.roles_would_deny == []
    # And the headline note must say so: `enforceable` is the set this run ATTEMPTED, and
    # "1 agent in the enforce set" on its own reads as one agent restricted.
    assert "REFUSED by the kill switch and NOTHING was written" in (out.note or "")
    sa.assert_no_pending_responses()


def test_inventory_gate_plans_normally_when_the_role_is_unchanged(monkeypatch):
    """THE COUNTER-TEST. Without it, a gate hardwired to refuse would pass above."""
    svc, sa = _gate(monkeypatch, walk_role=ROLE_A, arm_role=ROLE_A)

    with sa:
        out = svc.enforce(InventoryGateEnforceRequest(
            reason="HKMA B1/15C unchanged-role check", dry_run=True,
        ))

    assert out.refused is False
    assert len(out.enforceable) == 1
    limb = _revocation(out.enforceable[0])
    assert limb.outcome.value == "planned"
    assert limb.error_code is None
    detail = out.enforceable[0].detail or ""
    assert "WOULD attach inline policy" in detail
    assert "NOT ENFORCED" not in detail
    assert out.roles_would_deny == [ROLE_A]
    assert "REFUSED" not in (out.note or "")
    sa.assert_no_pending_responses()

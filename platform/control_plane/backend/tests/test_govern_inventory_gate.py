"""The AI-inventory gate must never enforce against an agent it could not assess.

HKMA B1/15C ("Responsible Adoption of Artificial Intelligence"), Annex A Principle 3,
asks for an inventory of A.I. use cases approved for deployment AND a restriction on
solutions not covered in it. Paraphrased, not quoted; the verbatim sentence is in
models/govern_inventory_gate.py. The restriction is the dangerous half, and these tests
pin the two ways it can go wrong on a real estate. Both were MEASURED on the reference account 2026-10-23, not
imagined.

WRONG WAY 1 - COLLAPSING THREE STATES INTO TWO
The 7 classic Bedrock agents read as UNREADABLE, because `bedrock-agent:ListAgents`
summaries carry no resource ARN and the discovery path has nothing to call
ListTagsForResource on. All 7 nevertheless carry a valid `ava:use-case-id` - verified
directly against the account. A gate that treats "no id" as "not in the inventory"
would have denied five production SOC agents, a governance-platform agent and a DDQ
agent because of a limitation in AVA's reader.

WRONG WAY 2 - REASONING ABOUT AGENTS INSTEAD OF ROLES
Enforcement writes an inline Deny to an execution ROLE. The AgentCore SDK reuses one
`AmazonBedrockAgentCoreSDKRuntime-<region>-<hash>` role across every runtime from the
same workspace, so 38 agents share just 18 roles. The 8 measured absences sit on 5
roles, two of which are shared with 11 agents that ARE in the inventory - so
"deny the role of every agent not in the inventory" denies 19 agents to restrict 8. The
kill switch's own docstring claims it "is scoped to one role, so arming one agent does
not touch another", and on this estate that is false.

Stubber drives real botocore clients, so the role-resolution path sees real botocore
error shapes rather than a fake client's opinion of them. Stubber also raises on an
UNEXPECTED call, which is what makes `test_dry_run_performs_no_aws_write` a real
assertion: an IAM stub with nothing queued fails the moment `put_role_policy` is
attempted. Account ids are always 123456789012, never a real one.

BOTOCORE FLOOR - READ THIS BEFORE EDITING A FIXTURE
Stubber validates every stubbed response against the INSTALLED service model, so a
fixture is only valid relative to a botocore version. `_queue_role`'s GetAgentRuntime
response supplies exactly the members `GetAgentRuntimeResponse` requires at the
`requirements.txt` floor (botocore 1.43.118). Below 1.43.80 that model ALSO required
`networkConfiguration`, so an environment behind the floor fails most of this file with
`Missing required parameter in input: "networkConfiguration"` - which reads like a gate
bug and is not one. Check `botocore.__version__` against `requirements.txt` first.
"""

import logging
from datetime import datetime, timezone

import boto3
import pytest
from botocore.stub import Stubber

import services.govern_inventory_gate_service as gate_mod
from models.govern_agentcore import (
    SCOPE_TAGS_ABSENT,
    SCOPE_TAGS_DENIED,
    SCOPE_TAGS_NO_ARN,
    SCOPE_TAGS_PRESENT,
    SCOPE_TAGS_SOURCE_NOT_READ,
    SCOPE_TAGS_SOURCE_READ,
    DiscoveredAgent,
    DiscoveredAgentsResponse,
)
from models.govern_inventory_gate import (
    EnforcementVerdict,
    InventoryGateEnforceRequest,
    InventoryGateStatus,
    InventoryMembership,
)
from services.govern_agent_killswitch_service import KILLSWITCH_POLICY_NAME
from services.govern_agentcore_service import partition_scope
from services.govern_inventory_gate_service import GovernInventoryGateService

ACCOUNT = "123456789012"
NOW = datetime(2026, 10, 23, tzinfo=timezone.utc)
UC = "uc-0123456789"
REASON = "HKMA B1/15C inventory restriction test"


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    """The gate's status is TTL-cached in a MODULE-LEVEL store keyed only on region.

    So without this, the second test in this file reads the first test's fleet: every
    test here uses region us-east-1, which is the same cache key. That presented as a
    pile of unrelated assertion failures ("assert 1 == 3") rather than as a cache
    problem, so it is worth naming - and it is also a real property of the service, not
    a test artifact: two callers in the same process share one entry for _TTL seconds.
    """
    from core.ttl_cache import invalidate_prefix

    invalidate_prefix("inventory-gate:")
    yield
    invalidate_prefix("inventory-gate:")


def _client(service):
    return boto3.client(
        service,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _rt_id(name):
    """A runtime id matching the response-shape pattern `<alpha><...>-<10 alnum>`."""
    return f"{name}-abcdefghij"


def _rt_arn(name):
    return f"arn:aws:bedrock-agentcore:us-east-1:{ACCOUNT}:runtime/{name}-abcdefghij"


def _role_arn(name):
    return f"arn:aws:iam::{ACCOUNT}:role/{name}"


# ───────────────────────── fleet fixture builders ─────────────────────────


def _runtime(name, uc=None, source=None, live=True):
    return DiscoveredAgent(
        id=_rt_id(name), name=name, status="READY", platform="agentcore-runtime",
        arn=_rt_arn(name), version="1",
        scope_use_case_id=uc, scope_live=live,
        scope_source=source or (SCOPE_TAGS_PRESENT if uc else SCOPE_TAGS_ABSENT),
        scope_note=None if uc else "Tags read; no use-case tag.",
    )


def _classic(name, source=SCOPE_TAGS_NO_ARN):
    """A classic Bedrock agent: UNREADABLE, because its summary carries no ARN."""
    return DiscoveredAgent(
        id=name, name=name, status="PREPARED", platform="bedrock-agent", arn=None,
        scope_use_case_id=None, scope_live=False, scope_source=source,
        scope_note="No resource ARN exposed; attribution unknown, not absent.",
    )


def _discovered(agents, **overrides):
    part = partition_scope(agents)
    kwargs = dict(
        agents=agents, total=len(agents),
        bedrock_agents=sum(1 for a in agents if a.platform == "bedrock-agent"),
        agentcore_runtimes=sum(1 for a in agents if a.platform == "agentcore-runtime"),
        live=True, source="bedrock+agentcore",
        scope_tags_live=part.complete, scope_tags_source=SCOPE_TAGS_SOURCE_READ,
        scope_attributed=part.attributed, scope_unattributed=part.unattributed,
        scope_indeterminate=part.indeterminate, scope_measured=part.measured,
        scope_regions_measured=1, scope_regions_total=1,
    )
    kwargs.update(overrides)
    return DiscoveredAgentsResponse(**kwargs)


def _queue_role(sa, sb, agent, target):
    """Queue ONE execution-role resolution for `agent`, resolving to `target`.

    `target` is a role ARN to succeed, or an AWS error code string to fail.
    """
    if agent.platform == "agentcore-runtime":
        if isinstance(target, str) and target.startswith("arn:"):
            sa.add_response(
                "get_agent_runtime",
                {"agentRuntimeArn": _rt_arn(agent.name), "agentRuntimeName": agent.name,
                 "agentRuntimeId": _rt_id(agent.name), "agentRuntimeVersion": "1",
                 "createdAt": NOW, "lastUpdatedAt": NOW, "roleArn": target,
                 "status": "READY", "lifecycleConfiguration": {}},
                {"agentRuntimeId": _rt_id(agent.name)},
            )
        else:
            sa.add_client_error(
                "get_agent_runtime", service_error_code=target or "AccessDeniedException",
                http_status_code=403,
            )
    else:
        if isinstance(target, str) and target.startswith("arn:"):
            sb.add_response(
                "get_agent",
                {"agent": {
                    "agentId": agent.id, "agentName": agent.name,
                    "agentArn": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:agent/{agent.id}",
                    # `agentVersion` carries min length 5 in the GetAgent response shape,
                    # enforced by botocore against the fixture - so "1" fails the TEST
                    # with ParamValidationError. DRAFT is the real value a classic
                    # agent's latest version carries.
                    "agentVersion": "DRAFT", "agentStatus": "PREPARED",
                    "idleSessionTTLInSeconds": 600,
                    "agentResourceRoleArn": target,
                    "createdAt": NOW, "updatedAt": NOW,
                }},
                {"agentId": agent.id},
            )
        else:
            sb.add_client_error(
                "get_agent", service_error_code=target or "AccessDeniedException",
                http_status_code=403,
            )


def _service(discovered, roles, monkeypatch, iam=None, arms=()):
    """A gate wired to a canned inventory and a Stubber-backed role walk.

    `roles` maps agent NAME -> execution role ARN, or to an AWS error code string to make
    that agent's resolution fail. The membership dimension is canned because it comes
    from the SHARED discovery reader, which test_govern_agentcore_scope_envelope.py
    already drives through Stubber end to end; what the gate reads for ITSELF is the
    execution role, and that is what is stubbed live here.

    `arms` names the agents that will reach `GovernAgentKillSwitchService.arm()`, in
    fleet order. THIS IS NOT A TEST DETAIL - it reflects a real property of the design:
    `arm()` re-resolves the execution role for itself rather than accepting the one the
    gate already resolved, so enforcing N agents costs N additional per-agent calls. The
    gate compares the two answers and warns on a mismatch (see the role-mismatch guard);
    queuing the second resolution here is what exercises that path.

    `_ROLE_WORKERS` is forced to 1 so the Stubber's ordered response queue matches the
    call order. With the real fan-out width the order is nondeterministic and Stubber
    would fail on a queue mismatch rather than on anything under test.
    """
    monkeypatch.setattr(gate_mod, "_ROLE_WORKERS", 1)

    svc = GovernInventoryGateService(region="us-east-1")
    svc._agentcore.get_agents = lambda: discovered

    agentcore, bedrock = _client("bedrock-agentcore-control"), _client("bedrock-agent")
    sa, sb = Stubber(agentcore), Stubber(bedrock)

    # `_resolve_roles` walks the rows in order, so queue the walk stubs in that order...
    for a in discovered.agents:
        _queue_role(sa, sb, a, roles.get(a.name))
    # ...then arm()'s own re-resolution, which happens after the whole walk.
    by_name = {a.name: a for a in discovered.agents}
    for name in arms:
        _queue_role(sa, sb, by_name[name], roles.get(name))

    svc._killswitch._agentcore_control = lambda region=None: agentcore
    svc._killswitch._bedrock_agent = lambda region=None: bedrock
    iam_client = iam if iam is not None else _client("iam")
    svc._killswitch._iam = lambda: iam_client
    return svc, sa, sb, iam_client


# ═══════════════════════ the safety invariant ═══════════════════════


def test_an_unreadable_tag_agent_is_never_in_the_enforce_set(monkeypatch):
    """THE INVARIANT. "We could not read your tag" is not "you are not in the inventory"."""
    agents = [
        _runtime("tagged", uc=UC),
        _runtime("untagged"),
        _classic("soc_triage_agent"),                       # tags-no-arn
        _runtime("denied", source=SCOPE_TAGS_DENIED, live=False),  # tags-denied
    ]
    roles = {
        "tagged": _role_arn("RoleTagged"),
        "untagged": _role_arn("RoleUntagged"),
        "soc_triage_agent": _role_arn("RoleSoc"),
        "denied": _role_arn("RoleDenied"),
    }
    svc, sa, sb, _ = _service(_discovered(agents), roles, monkeypatch, arms=("untagged",))
    with sa, sb:
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON, dry_run=True))

    enforced_names = {a.name for a in result.enforceable}
    assert enforced_names == {"untagged"}

    # Both unreadable agents are excluded, BY NAME, with the reason stated.
    excluded = {a.name: a for a in result.excluded}
    for name in ("soc_triage_agent", "denied"):
        assert excluded[name].verdict is EnforcementVerdict.EXCLUDED_TAG_UNREADABLE
        assert excluded[name].membership is InventoryMembership.UNREADABLE
        assert "tag unreadable" in excluded[name].detail.lower()
        assert excluded[name].limbs == [], "an excluded agent must reach no mechanism"

    # And the compliant one is excluded for a DIFFERENT, non-interchangeable reason.
    assert excluded["tagged"].verdict is EnforcementVerdict.EXCLUDED_IN_INVENTORY

    # The note names them, so an operator reading only the summary still sees it.
    assert "soc_triage_agent" in result.note and "denied" in result.note


def test_an_unreadable_agent_is_excluded_even_when_its_role_is_exclusive(monkeypatch):
    """No combination of favourable circumstances makes an unassessed agent eligible.

    This agent is alone on its role, so every test except membership passes. Membership
    alone has to be enough to exclude it.
    """
    agents = [_classic("lonely_unreadable")]
    svc, sa, sb, _ = _service(
        _discovered(agents), {"lonely_unreadable": _role_arn("RoleLonely")}, monkeypatch
    )
    with sa, sb:
        status = svc.status()
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON))
    assert status.enforceable_count == 0
    assert result.enforceable == []
    assert result.excluded[0].verdict is EnforcementVerdict.EXCLUDED_TAG_UNREADABLE


def test_a_tag_dimension_that_measured_nothing_makes_enforce_refuse(monkeypatch):
    """Nothing measured means "carries no tag" is a DEFAULT, not a reading."""
    agents = [_classic("classic_a"), _classic("classic_b")]
    svc, sa, sb, _ = _service(
        _discovered(agents, scope_tags_source=SCOPE_TAGS_SOURCE_NOT_READ),
        {"classic_a": _role_arn("RoleA"), "classic_b": _role_arn("RoleB")},
        monkeypatch,
    )
    with sa, sb:
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON))

    assert result.refused is True
    assert result.enforceable == []
    assert result.roles_would_deny == []
    # THE MEASURED-ZERO HALF. scope_measured is a measured 0 here (both tag reads
    # were refused), so the sentence must state that zero AND the counts behind it.
    # The old prose said "measured NOTHING on this reading (0 of 0 agents
    # unreadable)" - it rendered `unreadable or 0` / `total or 0`, which in the
    # unmeasured arm contradicted its own first clause.
    assert "measured 0 attributions on this reading" in result.refusal_reason
    assert "2 of 2 agents unreadable" in result.refusal_reason
    assert "0 of 0" not in result.refusal_reason
    assert "unread tag is not an absent tag" in result.refusal_reason
    # Every agent is still returned, so the refusal is auditable rather than opaque.
    assert len(result.excluded) == 2


def test_the_refusal_prose_cannot_contradict_itself_when_nothing_was_measured():
    """THE UNMEASURED HALF. scope_measured None must not print fabricated counts.

    `_refusal_reason` is called directly: the None arm is unreachable through
    `status()` today (it is guarded by `status.live` and `status.partitions`, both
    checked first), which is exactly why the defect survived - the sentence it
    produced was never rendered. The guard stays because `not scope_measured` has to
    keep catching the reachable measured zero above, and this test pins the prose so
    the None arm can never again claim "0 of 0 agents unreadable" in the same breath
    as "nothing was measured".
    """
    status = InventoryGateStatus(
        total=None, in_inventory=None, measured_absence=None, unreadable=None,
        scope_measured=None, live=True, source="test", region="us-east-1",
    )
    reason = GovernInventoryGateService._refusal_reason(status)
    assert reason is not None
    assert "was not measured on this reading" in reason
    assert "reported no agent counts at all" in reason
    # The contradiction, gone: no fabricated zero anywhere in the sentence.
    assert "0 of 0" not in reason
    assert "measured 0 attributions" not in reason
    assert "unread tag is not an absent tag" in reason


def test_an_unreadable_inventory_makes_enforce_refuse(monkeypatch):
    """A dead discovery path must not read as a clean estate."""
    svc, sa, sb, _ = _service(
        _discovered([], live=False, scope_attributed=None, scope_unattributed=None,
                    scope_indeterminate=None, scope_measured=None,
                    scope_tags_source=SCOPE_TAGS_SOURCE_NOT_READ,
                    note="ListAgentRuntimes raised AccessDeniedException."),
        {}, monkeypatch,
    )
    with sa, sb:
        status = svc.status()
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON))

    # House rule: None, not 0, when nothing was measured.
    assert status.total is None
    assert status.in_inventory is None
    assert status.measured_absence is None
    assert status.unreadable is None
    assert status.live is False
    assert result.refused is True
    assert "could not be read" in result.refusal_reason


def test_the_pre_action_guard_refuses_rather_than_enforcing(monkeypatch, caplog):
    """Belt and braces: if a future edit lets an ineligible agent through, it still stops.

    The verdict pass is bypassed deliberately here - an UNREADABLE agent is relabelled
    ENFORCEABLE to simulate exactly that regression. Mirrors the forced downgrade in
    `run_auto_detection`'s guardrail arm: a logger.error plus a refusal, never a silent
    pass.

    The compliant agent is NOT decoration: with only the unreadable agent in the fleet,
    `scope_measured` is 0 and the whole operation is refused before the guard is ever
    reached - so the fixture has to get past the refusal to test the guard behind it.
    """
    agents = [_classic("smuggled"), _runtime("compliant", uc=UC)]
    svc, sa, sb, iam = _service(
        _discovered(agents),
        {"smuggled": _role_arn("RoleSmuggled"), "compliant": _role_arn("RoleCompliant")},
        monkeypatch,
    )
    with sa, sb:
        real_status = svc.status
        def _tampered():
            s = real_status()
            # By NAME, not by index: `status.agents` is sorted by name, so agents[0] is
            # "compliant" here and an index-based tamper would relabel the wrong agent
            # and pass this test for the wrong reason.
            for a in s.agents:
                if a.name == "smuggled":
                    a.verdict = EnforcementVerdict.ENFORCEABLE
            return s
        svc.status = _tampered

        # Nothing is queued on the IAM stub, so any write attempt raises.
        with Stubber(iam), caplog.at_level(logging.ERROR):
            result = svc.enforce(InventoryGateEnforceRequest(reason=REASON, dry_run=False))

    assert result.enforceable == [], "the guard must stop an ineligible agent"
    assert result.refused is False, "this must be the GUARD stopping it, not the refusal"
    smuggled = [a for a in result.excluded if a.name == "smuggled"][0]
    assert smuggled.verdict is EnforcementVerdict.EXCLUDED_TAG_UNREADABLE
    assert "safety guard" in smuggled.detail.lower()
    assert "SAFETY GUARD TRIPPED" in caplog.text
    assert "code defect" in caplog.text


def test_the_pre_action_guard_also_catches_a_smuggled_shared_role(monkeypatch, caplog):
    """The second limb of the guard: role exclusivity is re-proven at the action."""
    agents = [_runtime("absent_one"), _runtime("compliant", uc=UC)]
    shared = _role_arn("SharedRole")
    svc, sa, sb, iam = _service(
        _discovered(agents), {"absent_one": shared, "compliant": shared}, monkeypatch
    )
    with sa, sb:
        real_status = svc.status
        def _tampered():
            s = real_status()
            for a in s.agents:
                if a.name == "absent_one":
                    a.verdict = EnforcementVerdict.ENFORCEABLE
            return s
        svc.status = _tampered
        with Stubber(iam), caplog.at_level(logging.ERROR):
            result = svc.enforce(InventoryGateEnforceRequest(reason=REASON, dry_run=False))

    assert result.enforceable == []
    assert "SAFETY GUARD TRIPPED" in caplog.text
    blocked = [a for a in result.excluded if a.name == "absent_one"][0]
    assert blocked.verdict is EnforcementVerdict.BLOCKED_SHARED_ROLE


# ═══════════════════════ the role-sharing trap ═══════════════════════


def test_a_shared_execution_role_blocks_enforcement_and_names_the_collateral(monkeypatch):
    """The measured reference-account shape, reduced: 3 absent on a role with 2 compliant."""
    agents = [
        _runtime("absent_a"), _runtime("absent_b"), _runtime("absent_c"),
        _runtime("compliant_x", uc=UC), _runtime("compliant_y", uc=UC),
    ]
    shared = _role_arn("AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0")
    svc, sa, sb, _ = _service(
        _discovered(agents), {a.name: shared for a in agents}, monkeypatch
    )
    with sa, sb:
        status = svc.status()
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON))

    assert status.measured_absence == 3, "the finding is still 3 agents"
    assert status.enforceable_count == 0, "but none of them can be restricted safely"
    assert status.blocked_by_shared_role == 3
    # DISTINCT collateral agents, not a sum of blockers per candidate. The naive sum
    # here is 6 (2 blockers x 3 candidates) for a fleet that contains only 2 of them -
    # a blast-radius figure larger than the thing it describes.
    assert status.collateral_if_role_shared == 2

    # The blast-radius table names every occupant of the candidate role.
    group = [g for g in status.role_groups if g.absent_count == 3][0]
    assert group.exclusive is False
    assert group.collateral_count == 2
    assert {o.name for o in group.occupants} == {a.name for a in agents}

    for a in result.excluded:
        if a.name.startswith("absent_"):
            assert a.verdict is EnforcementVerdict.BLOCKED_SHARED_ROLE
            assert "compliant_x" in a.detail or "compliant_y" in a.detail
    assert result.enforceable == []
    assert result.roles_would_deny == []


def test_an_exclusively_occupied_role_is_enforceable(monkeypatch):
    """Two absent agents on one role they alone occupy: still exclusive, still actionable."""
    agents = [_runtime("probe_one"), _runtime("probe_two"), _runtime("compliant", uc=UC)]
    probe_role = _role_arn("ProbeOnlyRole")
    svc, sa, sb, _ = _service(
        _discovered(agents),
        {"probe_one": probe_role, "probe_two": probe_role,
         "compliant": _role_arn("CompliantRole")},
        monkeypatch,
        arms=("probe_one", "probe_two"),
    )
    with sa, sb:
        status = svc.status()
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON))

    assert status.enforceable_count == 2
    assert status.blocked_by_shared_role == 0
    assert [g.exclusive for g in status.role_groups] == [True]
    assert {a.name for a in result.enforceable} == {"probe_one", "probe_two"}
    # One role name, not two: it is one write target, and that is the blast radius.
    assert result.roles_would_deny == ["ProbeOnlyRole"]


def test_an_incomplete_role_walk_blocks_every_candidate(monkeypatch):
    """Exclusivity cannot be PROVEN while any agent's own role is unknown.

    The unresolved agent might be sitting on the very role about to be denied, so a
    partial walk blocks the whole enforce set rather than most of it.
    """
    agents = [_runtime("absent_alone"), _runtime("mystery", uc=UC)]
    svc, sa, sb, _ = _service(
        _discovered(agents),
        {"absent_alone": _role_arn("AloneRole"), "mystery": "AccessDeniedException"},
        monkeypatch,
    )
    with sa, sb:
        status = svc.status()
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON))

    assert status.roles_measured == 1
    assert status.roles_total == 2
    assert status.role_failures == 1
    assert status.enforceable_count == 0
    candidate = [a for a in status.agents if a.name == "absent_alone"][0]
    assert candidate.verdict is EnforcementVerdict.BLOCKED_EXCLUSIVITY_UNPROVEN
    assert result.enforceable == []
    # Counted, not collapsed into silence.
    assert "execution-role resolution(s) failed" in status.note
    assert "AccessDeniedException" in status.note


def test_a_candidate_whose_own_role_is_unresolved_is_blocked(monkeypatch):
    agents = [_runtime("absent_no_role")]
    svc, sa, sb, _ = _service(
        _discovered(agents), {"absent_no_role": "ResourceNotFoundException"}, monkeypatch
    )
    with sa, sb:
        status = svc.status()
    a = status.agents[0]
    assert a.verdict is EnforcementVerdict.BLOCKED_ROLE_UNRESOLVED
    assert a.execution_role_name is None
    assert a.execution_role_source == "error:ResourceNotFoundException"


# ═══════════════════════ counts, masking, and no-write ═══════════════════════


def test_the_three_counts_partition_the_total(monkeypatch):
    """measured == present + absent; measured + unreadable == total."""
    agents = (
        [_runtime(f"tagged_{i}", uc=UC) for i in range(23)]
        + [_runtime(f"untagged_{i}") for i in range(8)]
        + [_classic(f"classic_{i}") for i in range(7)]
    )
    roles = {a.name: _role_arn(f"Role{a.name}") for a in agents}
    svc, sa, sb, _ = _service(_discovered(agents), roles, monkeypatch)
    with sa, sb:
        status = svc.status()

    # The live account's exact partition.
    assert (status.in_inventory, status.measured_absence, status.unreadable) == (23, 8, 7)
    assert status.total == 38
    assert status.in_inventory + status.measured_absence + status.unreadable == status.total
    assert status.scope_measured == 31
    assert status.scope_measured + status.unreadable == status.total
    assert status.partitions is True
    # Not complete, because 7 are unreadable - but enforcement is still permitted on the
    # 31 that WERE measured, which is the whole point of the three-state model.
    assert status.tag_dimension_complete is False
    assert status.enforceable_count == 8


def test_dry_run_performs_no_aws_write(monkeypatch):
    """Asserted via Stubber: an IAM stub with nothing queued raises on any call.

    So this is not "we did not observe a write" - it is "a write was impossible and the
    dry run still produced its full plan".
    """
    agents = [_runtime("absent_one"), _runtime("absent_two")]
    svc, sa, sb, iam = _service(
        _discovered(agents),
        {"absent_one": _role_arn("RoleOne"), "absent_two": _role_arn("RoleTwo")},
        monkeypatch,
        arms=("absent_one", "absent_two"),
    )
    iam_stub = Stubber(iam)
    with sa, sb, iam_stub:
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON, dry_run=True))
        # Nothing was queued and nothing was consumed: no put_role_policy was attempted.
        iam_stub.assert_no_pending_responses()

    assert result.dry_run is True
    assert len(result.enforceable) == 2
    assert sorted(result.roles_would_deny) == ["RoleOne", "RoleTwo"]
    # The plan still enumerates precisely what WOULD happen.
    for a in result.enforceable:
        assert "WOULD attach" in a.detail
        assert KILLSWITCH_POLICY_NAME in a.detail
        assert a.role_name in ("RoleOne", "RoleTwo")
    assert "DRY RUN" in result.note
    assert "no AWS write" in result.note


def test_dry_run_limbs_are_planned_never_applied(monkeypatch):
    agents = [_runtime("absent_one")]
    svc, sa, sb, iam = _service(
        _discovered(agents), {"absent_one": _role_arn("RoleOne")}, monkeypatch,
        arms=("absent_one",),
    )
    with sa, sb, Stubber(iam):
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON, dry_run=True))
    outcomes = {l.outcome.value for l in result.enforceable[0].limbs}
    assert "applied" not in outcomes
    assert "planned" in outcomes


def test_agent_ids_can_only_narrow_the_enforce_set(monkeypatch):
    """Naming an id must never be a route around the safety invariant."""
    agents = [_runtime("absent_one"), _runtime("absent_two"),
              _runtime("compliant", uc=UC), _classic("unreadable_one")]
    roles = {a.name: _role_arn(f"Role{a.name}") for a in agents}
    # Only the narrowed call reaches arm(); the widened one is refused per agent before
    # the mechanism, so it queues no second resolution.
    svc, sa, sb, iam = _service(
        _discovered(agents), roles, monkeypatch, arms=("absent_one",)
    )

    with sa, sb, Stubber(iam):
        # Narrowing works.
        narrowed = svc.enforce(InventoryGateEnforceRequest(
            reason=REASON, agent_ids=[f"agentcore-{_rt_id('absent_one')}"]
        ))
        # Widening does not: both ineligible ids are named explicitly.
        widened = svc.enforce(InventoryGateEnforceRequest(
            reason=REASON,
            agent_ids=["bedrock-unreadable_one", f"agentcore-{_rt_id('compliant')}"],
        ))

    assert {a.name for a in narrowed.enforceable} == {"absent_one"}
    assert "absent_two" in {a.name for a in narrowed.excluded}

    assert widened.enforceable == [], "a named id cannot widen past the verdict"
    verdicts = {a.name: a.verdict for a in widened.excluded}
    assert verdicts["unreadable_one"] is EnforcementVerdict.EXCLUDED_TAG_UNREADABLE
    assert verdicts["compliant"] is EnforcementVerdict.EXCLUDED_IN_INVENTORY


def test_no_full_arn_or_account_id_reaches_the_response(monkeypatch):
    """Role ARNs carry the account id, and the masking rule covers API responses."""
    agents = [_runtime("absent_one"), _runtime("compliant", uc=UC)]
    roles = {a.name: _role_arn(f"Role{a.name}") for a in agents}
    svc, sa, sb, iam = _service(
        _discovered(agents), roles, monkeypatch, arms=("absent_one",)
    )
    with sa, sb, Stubber(iam):
        status = svc.status()
        result = svc.enforce(InventoryGateEnforceRequest(reason=REASON))

    for payload in (status.model_dump_json(), result.model_dump_json()):
        assert ACCOUNT not in payload, "an account id reached the response"
        assert "arn:aws:iam::" not in payload, "a full role ARN reached the response"
    # The role NAME is still present, because that is what an operator needs and it
    # carries no account id.
    assert status.agents[0].execution_role_name is not None


def test_the_status_reports_the_governed_region_not_the_control_region(monkeypatch):
    """Tier 2. The wrong region returns a smaller inventory rather than raising."""
    svc, sa, sb, _ = _service(_discovered([_runtime("a", uc=UC)]),
                              {"a": _role_arn("RoleA")}, monkeypatch)
    with sa, sb:
        status = svc.status()
    assert status.region == "us-east-1"


def test_enforce_requires_a_substantive_reason():
    """min_length=8, so the audit trail cannot be a column of blanks."""
    with pytest.raises(ValueError):
        InventoryGateEnforceRequest(reason="x")
    assert InventoryGateEnforceRequest(reason="a" * 8).dry_run is True, "dry run is the default"

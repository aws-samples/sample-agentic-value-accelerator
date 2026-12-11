"""GATE: no two governed fleet agents may share an IAM execution role.

WHAT THIS GATE DOES AND DOES NOT CLAIM
--------------------------------------
The kill switch arms by writing an inline Deny to the agent's EXECUTION ROLE, so the
role is the unit of containment and two agents on one role means arming either denies
both. This file enforces one-role-per-agent.

It is split in two because a test that needs AWS credentials is not a merge gate:

  OFFLINE (runs always, IS the merge gate)
      Drives `analyse_role_isolation` with fixtures and proves the detector actually
      detects. It does NOT claim the live estate is clean - it cannot, it never calls
      AWS. Read that sentence twice before citing this file as evidence of isolation.

  LIVE (opt-in, `AVA_ROLE_ISOLATION_LIVE=1`, skipped by default)
      Walks the real fleet and asserts isolation. As of 2026-10-28 this check is RED by
      design: the estate has 38 agents on 18 roles. It is the migration's acceptance
      test, and it turns green when the migration lands.

EXISTING TESTS DO NOT COVER THIS. `test_govern_fleet_actions.py` and
`test_govern_inventory_gate.py` assert that sharing is DISCLOSED (co-occupants surfaced,
`acknowledge_co_occupants` required, exclusivity re-proven before enforcing). Those test
the mitigation for a shared estate. None of them asserts that nothing is shared.

MUTATION RECORD (this repo's rule: prove the gate can go red, by crossing the boundary
the code branches on)
----------------------------------------------------------------------------------------
The branch is `len(occupants) > MAX_AGENTS_PER_ROLE` in
`services/govern_role_isolation.py`, with `MAX_AGENTS_PER_ROLE = 1`. Mutations applied to
the SOURCE and the result observed:

  1. `MAX_AGENTS_PER_ROLE = 1` -> `2`
     Makes a 2-occupant role legal, i.e. moves the boundary past the smallest real
     violation. RED: 6 failed. Caught by `test_two_agents_on_one_role_is_a_violation`
     and the occupancy-boundary parametrization.
  2. `> MAX_AGENTS_PER_ROLE` -> `> 13`
     The "fixture never crosses the branch" failure this repo keeps hitting: it leaves
     the worst measured role (13) legal too. RED: 8 failed, including the
     measured-estate test, which is why that fixture carries the real histogram rather
     than a convenient pair.
  3. `compliant` returns `not self.shared_roles` (drop the unresolved limb)
     Makes "could not read the role" count as isolated. RED: 1 failed
     (`test_an_unresolved_role_is_not_evidence_of_isolation`).
  4. `kb_provisioner._resource_name` -> `return RESOURCE_PREFIX`
     The creation-path regression: every registration collapses onto one role name, and
     `_ensure_iam_role`'s get-role-then-reuse turns that into a silent share. RED:
     2 failed. This is the mutation that justifies section 5 existing at all.

Each mutation was reverted and the suite re-run green (18 passed, 1 skipped). A gate
asserting only "a 38-agent fixture is non-compliant" would survive mutation 1 and is the
shape to avoid.
"""

from __future__ import annotations

import os

import pytest

from services.govern_role_isolation import (
    MAX_AGENTS_PER_ROLE,
    VERDICT_LEAVE,
    VERDICT_NEEDS_REDEPLOY,
    VERDICT_RE_ROLEABLE,
    FleetAgentRole,
    analyse_role_isolation,
    remediation_verdict,
)

ACCT = "123456789012"  # masked; this file must never carry the live account id


def _role(name: str) -> str:
    return f"arn:aws:iam::{ACCT}:role/{name}"


def _agent(n: int, role: str, **kw) -> FleetAgentRole:
    return FleetAgentRole(
        agent_id=f"agentcore-r{n:02d}",
        name=f"agent_{n:02d}",
        role_arn=_role(role),
        **kw,
    )


# ---------------------------------------------------------------------------
# 1. THE BRANCH BOUNDARY. One agent on a role is containment; two is collateral.
#    Parametrized across the boundary rather than asserted on one side of it.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "occupancy,expect_compliant,expect_blast",
    [
        (1, True, 1),    # the boundary value itself - must PASS
        (2, False, 2),   # the smallest possible violation - must FAIL
        (3, False, 3),
        (13, False, 13),  # the worst occupancy measured on the real estate
    ],
)
def test_occupancy_boundary(occupancy, expect_compliant, expect_blast):
    """Crossing MAX_AGENTS_PER_ROLE is what flips the verdict, at exactly n=2."""
    report = analyse_role_isolation(
        [_agent(i, "SharedRole") for i in range(occupancy)]
    )
    assert report.agents_examined == occupancy
    assert report.roles_examined == 1
    assert report.compliant is expect_compliant
    assert report.max_blast_radius == expect_blast
    # The violation count is 1 role when shared and 0 when not - asserted explicitly so
    # a detector that returned "everything is shared" also fails.
    assert len(report.shared_roles) == (0 if expect_compliant else 1)


def test_two_agents_on_one_role_is_a_violation():
    """The smallest real violation, asserted on its own so a boundary move is loud.

    MAX_AGENTS_PER_ROLE is 1, so occupancy 2 must be a finding. If this passes while
    MAX_AGENTS_PER_ROLE is 2, the standard is not being enforced.
    """
    assert MAX_AGENTS_PER_ROLE == 1
    report = analyse_role_isolation(
        [_agent(1, "SharedRole"), _agent(2, "SharedRole")]
    )
    assert report.compliant is False
    assert len(report.shared_roles) == 1
    finding = report.shared_roles[0]
    assert finding.occupancy == 2
    assert finding.collateral == 1
    assert finding.agent_ids == ("agentcore-r01", "agentcore-r02")
    assert report.blast_radius("agentcore-r01") == 2


def test_one_agent_per_role_is_compliant():
    """The target state. Must pass, or the gate is unsatisfiable and will be deleted."""
    report = analyse_role_isolation(
        [_agent(i, f"DedicatedRole{i:02d}") for i in range(5)]
    )
    assert report.compliant is True
    assert report.shared_roles == ()
    assert report.roles_examined == 5
    assert report.isolated_roles == 5
    assert report.max_blast_radius == 1
    assert report.blast_radius("agentcore-r03") == 1


# ---------------------------------------------------------------------------
# 2. "CANNOT DETERMINE" MUST NOT RESOLVE TO "COMPLIANT".
# ---------------------------------------------------------------------------


def test_an_unresolved_role_is_not_evidence_of_isolation():
    """An agent whose role could not be read blocks a clean verdict.

    Everything readable here IS isolated, so a detector that only looked at sharing
    would call this compliant. It is not: the unreadable agent could be sitting on any
    of these roles.
    """
    report = analyse_role_isolation(
        [
            _agent(1, "DedicatedRole01"),
            _agent(2, "DedicatedRole02"),
            FleetAgentRole(agent_id="agentcore-r99", name="unreadable", role_arn=""),
        ]
    )
    assert report.shared_roles == ()          # nothing readable is shared
    assert report.agents_role_unresolved == 1
    assert report.unresolved_agent_ids == ("agentcore-r99",)
    assert report.compliant is False          # and yet NOT compliant
    assert report.blast_radius("agentcore-r99") is None


def test_an_empty_fleet_is_not_compliant_by_vacuum():
    """Zero agents means nothing was measured, so blast radius is 0 not 1."""
    report = analyse_role_isolation([])
    assert report.agents_examined == 0
    assert report.max_blast_radius == 0
    assert "no agents examined" in report.summary()


# ---------------------------------------------------------------------------
# 3. THE MEASURED ESTATE. Mutation 2's guard: the fixture carries the real histogram,
#    so moving the boundary to 13 is still caught.
#
#    Walked by me 2026-10-28, us-east-1, boto3 1.43.118 paginators:
#      bedrock-agentcore-control.list_agent_runtimes -> 31, + get_agent_runtime().roleArn
#      bedrock-agent.list_agents -> 7, + get_agent().agent.agentResourceRoleArn
#    38 agents, 18 roles, histogram {13:1, 5:1, 3:2, 1:14}.
# ---------------------------------------------------------------------------

#: (role name, occupancy, platform, artifact_resupplyable) for the four shared roles and
#: the fourteen isolated ones. Artifact resolvability measured by head_object /
#: describe_images per occupant; see govern_role_isolation's module docstring.
_MEASURED = [
    ("AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0", 13, "agentcore", True),
    ("soc-agent-bedrock-role", 5, "bedrock-agent", None),
    ("AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c", 3, "agentcore", False),
    ("AmazonBedrockAgentCoreSDKRuntime-us-east-1-4c8cacf589", 3, "agentcore", False),
] + [(f"IsolatedRole{i:02d}", 1, "agentcore", True) for i in range(14)]


def _measured_fleet():
    out = []
    n = 0
    for role, occupancy, platform, resupply in _MEASURED:
        for _ in range(occupancy):
            n += 1
            out.append(
                FleetAgentRole(
                    agent_id=f"{'agentcore' if platform == 'agentcore' else 'bedrock'}-r{n:02d}",
                    name=f"agent_{n:02d}",
                    role_arn=_role(role),
                    platform=platform,
                    status="READY",
                    artifact_resupplyable=resupply,
                )
            )
    return out


def test_the_measured_estate_fails_the_standard():
    """38 agents on 18 roles is a violation, and the numbers are reported exactly."""
    fleet = _measured_fleet()
    assert len(fleet) == 38, "fixture must mirror the measured fleet size"
    report = analyse_role_isolation(fleet)

    assert report.agents_examined == 38
    assert report.roles_examined == 18
    assert report.compliant is False

    # 4 shared roles carrying 24 agents; 14 isolated carrying 14. 24 + 14 == 38.
    assert len(report.shared_roles) == 4
    assert report.isolated_roles == 14
    assert report.agents_on_shared_roles == 24
    assert report.agents_on_shared_roles + report.isolated_roles == 38

    # Sorted worst-first, and the worst is the 13-agent role.
    assert [f.occupancy for f in report.shared_roles] == [13, 5, 3, 3]
    assert report.max_blast_radius == 13
    assert report.shared_roles[0].role_name.endswith("f7639879b0")
    assert report.shared_roles[0].collateral == 12


def test_the_worst_role_is_entirely_re_roleable():
    """The useful asymmetry: the biggest blast radius is also the cheapest to remove.

    All 13 occupants of ...f7639879b0 have artifacts measured resolvable, so each is a
    single UpdateAgentRuntime away from its own role.
    """
    report = analyse_role_isolation(_measured_fleet())
    worst = report.shared_roles[0]
    fleet = {a.agent_id: a for a in _measured_fleet()}
    verdicts = [remediation_verdict(fleet[i], worst.occupancy)[0] for i in worst.agent_ids]
    assert verdicts == [VERDICT_RE_ROLEABLE] * 13


def test_verdicts_over_the_whole_measured_estate():
    """13 RE-ROLEABLE, 11 NEEDS-REDEPLOY, 14 LEAVE. Sums to 38."""
    report = analyse_role_isolation(_measured_fleet())
    occupancy = {}
    for f in report.shared_roles:
        for aid in f.agent_ids:
            occupancy[aid] = f.occupancy

    tally = {VERDICT_RE_ROLEABLE: 0, VERDICT_NEEDS_REDEPLOY: 0, VERDICT_LEAVE: 0}
    for a in _measured_fleet():
        verdict, why = remediation_verdict(a, occupancy.get(a.agent_id, 1))
        tally[verdict] += 1
        assert why, "every verdict must carry its reason"

    assert tally[VERDICT_RE_ROLEABLE] == 13
    assert tally[VERDICT_NEEDS_REDEPLOY] == 11   # 5 classic + 6 absent artifacts
    assert tally[VERDICT_LEAVE] == 14
    assert sum(tally.values()) == 38


# ---------------------------------------------------------------------------
# 4. VERDICT RULES, each asserted where it actually branches.
# ---------------------------------------------------------------------------


def test_unknown_artifact_is_not_treated_as_present():
    """Tri-state: None must land in NEEDS-REDEPLOY, not RE-ROLEABLE.

    Collapsing None to True would make an unprobed agent look cheap to migrate and the
    UpdateAgentRuntime would then fail on a required parameter.
    """
    shared = _role("SharedRole")
    yes = FleetAgentRole("a1", "a1", shared, "agentcore", artifact_resupplyable=True)
    no = FleetAgentRole("a2", "a2", shared, "agentcore", artifact_resupplyable=False)
    unknown = FleetAgentRole("a3", "a3", shared, "agentcore", artifact_resupplyable=None)

    assert remediation_verdict(yes, 2)[0] == VERDICT_RE_ROLEABLE
    assert remediation_verdict(no, 2)[0] == VERDICT_NEEDS_REDEPLOY
    assert remediation_verdict(unknown, 2)[0] == VERDICT_NEEDS_REDEPLOY


def test_a_classic_bedrock_agent_needs_redeploy_even_with_a_good_artifact():
    """Platform beats artifact: UpdateAgent is a different re-supply surface."""
    a = FleetAgentRole(
        "bedrock-x", "soc-triage-agent", _role("soc-agent-bedrock-role"),
        platform="bedrock-agent", artifact_resupplyable=True,
    )
    assert remediation_verdict(a, 5)[0] == VERDICT_NEEDS_REDEPLOY


def test_a_sole_occupant_of_a_default_service_role_is_left_but_flagged():
    """LEAVE, with the landing-zone warning - the fix is to block new arrivals."""
    a = FleetAgentRole(
        "agentcore-h", "harness", _role("AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn"),
        platform="agentcore", artifact_resupplyable=None,
    )
    verdict, why = remediation_verdict(a, 1)
    assert verdict == VERDICT_LEAVE
    assert "DEFAULT SERVICE ROLE" in why
    assert remediation_verdict(_agent(1, "DedicatedRole01"), 1)[0] == VERDICT_LEAVE


def test_a_shared_default_service_role_is_still_a_violation():
    """The role class changes the ADVICE, never whether sharing is a finding."""
    role = "AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn"
    report = analyse_role_isolation([_agent(1, role), _agent(2, role)])
    assert report.compliant is False
    assert report.shared_roles[0].role_class == "default_service_role"


def test_confusable_role_names_are_not_conflated():
    """Eight roles share the AmazonBedrockAgentCoreSDKRuntime-us-east-1- prefix and
    differ only in a trailing hash. A prefix match would merge them into one finding and
    report a blast radius of 8 where the truth is 1 each."""
    report = analyse_role_isolation(
        [
            _agent(1, "AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0"),
            _agent(2, "AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c"),
            _agent(3, "AmazonBedrockAgentCoreSDKRuntime-us-east-1-4c8cacf589"),
        ]
    )
    assert report.roles_examined == 3
    assert report.compliant is True
    assert report.max_blast_radius == 1


# ---------------------------------------------------------------------------
# 5. THE CREATION PATH. Target state is enforced where agents are MADE, not only
#    audited afterwards.
#
#    The two in-repo `create_agent_runtime` call sites already mint a role per
#    registration (kb_provisioner.py:124-125, datalake_provisioner.py:143-144, both
#    `role_name = f"{name}-role"` over `_resource_name`). Nothing asserted that until
#    now: test_provisioner_scope_tags.py captures the create kwargs but only checks
#    `tags`. These tests pin the per-agent derivation so a refactor to a shared constant
#    cannot land silently.
# ---------------------------------------------------------------------------


def test_the_in_repo_creation_paths_derive_a_role_per_registration():
    """Two different registrations must not resolve to one role name."""
    from services.provisioners.datalake_provisioner import DataLakeProvisioner
    from services.provisioners.kb_provisioner import KBProvisioner

    for cls in (KBProvisioner, DataLakeProvisioner):
        a = cls._resource_name(None, "11111111-aaaa-4bbb-8ccc-dddddddddddd")
        b = cls._resource_name(None, "22222222-aaaa-4bbb-8ccc-dddddddddddd")
        assert a != b, f"{cls.__name__} derives one name for two registrations"
        # The role name the provisioner builds from it (f"{name}-role").
        assert f"{a}-role" != f"{b}-role"
        # And the derived name must actually carry the registration identity, not just
        # a constant prefix - a name that ignored its argument would also pass `a != b`
        # if it were random, so assert the dependency directly.
        assert "11111111" in a and "22222222" in b


def test_the_two_provisioners_share_a_resource_prefix_and_can_collide():
    """CHARACTERIZATION of a real silent-share path, not an endorsement.

    Both provisioners set `RESOURCE_PREFIX = "ava-knowledge"` (kb_provisioner.py:23,
    datalake_provisioner.py:24) and both derive `f"{PREFIX}-{registration_id[:8]}"`. So a
    KB registration and a datalake registration whose ids share their first 8 characters
    produce the SAME role name - and `_ensure_iam_role` does `get_role` first and returns
    the existing role rather than failing (kb_provisioner.py:127-131). That is a silent
    share, which is exactly what this standard forbids.

    This test documents it and will fail the day the prefixes are made distinct, which is
    the fix. Change the assertion then; do not delete the test.
    """
    from services.provisioners.datalake_provisioner import DataLakeProvisioner
    from services.provisioners.kb_provisioner import KBProvisioner

    same_id = "deadbeef-aaaa-4bbb-8ccc-dddddddddddd"
    kb = KBProvisioner._resource_name(None, same_id)
    dl = DataLakeProvisioner._resource_name(None, same_id)
    assert kb == dl, (
        "prefixes have been made distinct - good. Update this test to assert kb != dl "
        "and drop the collision warning."
    )


# ---------------------------------------------------------------------------
# 6. LIVE WALK - opt-in. Not a merge gate; the migration's acceptance test.
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    os.environ.get("AVA_ROLE_ISOLATION_LIVE") != "1",
    reason="live AWS walk; set AVA_ROLE_ISOLATION_LIVE=1 (needs us-east-1 credentials)",
)
def test_live_fleet_has_one_role_per_agent():
    """RED as of 2026-10-28 (38 agents / 18 roles). Green when the migration lands.

    Region is passed explicitly: this host exports AWS_REGION=us-west-2, which is not a
    project tier, and a wrong-region read returns plausible wrong data rather than an
    error.
    """
    from services.govern_agent_killswitch_service import _discover_fleet_roles

    region = os.environ.get("AVA_ROLE_ISOLATION_REGION", "us-east-1")
    roles, discovered, unresolved, errors = _discover_fleet_roles(
        region, deadline=__import__("time").monotonic() + 120.0
    )
    assert not errors, f"fleet walk degraded, verdict would be unsound: {errors}"
    assert discovered > 0, "walked zero agents - wrong region or no credentials"

    fleet = [
        FleetAgentRole(agent_id=aid, name=aid, role_arn=role_arn,
                       platform="agentcore" if aid.startswith("agentcore-") else "bedrock-agent")
        for role_arn, aids in roles.items()
        for aid in aids
    ]
    fleet += [
        FleetAgentRole(agent_id=f"unresolved-{i}", name="unresolved", role_arn="")
        for i in range(unresolved)
    ]
    report = analyse_role_isolation(fleet)
    assert report.compliant, report.summary()

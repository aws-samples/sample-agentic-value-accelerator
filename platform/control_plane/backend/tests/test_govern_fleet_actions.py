"""Fleet controls: the dry path must not write, and a shared role must not understate.

`EmergencyControls.tsx` offered eleven fleet actions and called zero endpoints -
`executeAction` awaited a `setTimeout` and set local state, so an operator clicked "Kill
All Agents", saw a success state, and nothing happened. These tests pin the properties
that make the replacement trustworthy rather than merely wired:

  1. `dry_run` defaults to TRUE and a dry run makes NO AWS write. Proven by giving the
     Stubber no `put_role_policy` / `update_policy` / `update_guardrail` response at all:
     Stubber raises on an unstubbed call, so the test fails loudly if a write happens.
  2. Every action has an undo, and the undo is exercised.
  3. A per-agent action on a SHARED role surfaces every co-occupant and refuses a live run
     until they are acknowledged. The real estate has 38 agents on 18 roles with 13 on one
     of them, so "restrict one agent" denying thirteen is the normal case.
  4. An unachievable action cannot report success.
  5. A reason under 8 characters is rejected.

Stubber validates fixtures against the response shape, so a fixture missing a required
member fails the TEST with ParamValidationError rather than revealing a code bug. The
AgentCore ARN patterns are strict (policyEngineArn min 76 with a trailing
`-[a-zA-Z0-9_]{10}` id segment, policyArn min 96), which is why the ids below look the way
they do. Account ids are always 123456789012 - never a real one.

Role resolution is overridden with a pure dict lookup rather than stubbed. The fleet walk
fans out over a ThreadPoolExecutor and Stubber consumes queued responses in call order, so
a stubbed `get_agent_runtime` would be handed to whichever worker got there first and the
test would be nondeterministic. The override is thread-safe, deterministic, and - because
`arm()` calls the same method - is also what the write path resolves with, which is the
property the service relies on.
"""

from __future__ import annotations

import boto3
import pytest
from botocore.stub import Stubber
from pydantic import ValidationError

from models.govern_agentcore import DiscoveredAgent, DiscoveredAgentsResponse
from models.govern_fleet_actions import (
    Achievability,
    ActionOutcome,
    FleetActionId,
    KillFleetRequest,
    LogOnlyRequest,
    PatternFilterRequest,
    RestrictRoleRequest,
    TargetOutcome,
)
from services.govern_agent_killswitch_service import (
    KILLSWITCH_POLICY_NAME,
    GovernAgentKillSwitchService,
)
from services.govern_fleet_actions_service import GovernFleetActionsService

ACCOUNT = "123456789012"
REGION = "us-east-1"

# The reference account's shape, shrunk: one role carrying several agents (including two
# pieces of AVA's own machinery) plus a single-occupant default service role.
SHARED_ROLE = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0"
LONE_ROLE = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-4c8cacf589"
DEFAULT_ROLE = "AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn"

FLEET = {
    # agent_id -> (name, role_name)
    "agentcore-r1": ("dora_specialist", SHARED_ROLE),
    "agentcore-r2": ("universal_router", SHARED_ROLE),
    "agentcore-r3": ("ava_strands_eval", SHARED_ROLE),
    "agentcore-r4": ("governance_automation", LONE_ROLE),
    "agentcore-r5": ("harness_harness_678zx", DEFAULT_ROLE),
}

ENGINE_ID = "AvaTestEngine-abcdefghij"
ENGINE_ARN = f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}:policy-engine/{ENGINE_ID}"
POLICY_ID = "AvaTestPolicy-klmnopqrst"
POLICY_ARN = f"{ENGINE_ARN}/policy/{POLICY_ID}"
NOW = "2026-10-23T00:00:00Z"

GUARDRAIL_ID = "ef8shal31gle"
GUARDRAIL_ARN = f"arn:aws:bedrock:{REGION}:{ACCOUNT}:guardrail/{GUARDRAIL_ID}"


def _client(service):
    return boto3.client(
        service,
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _role_arn(role_name: str) -> str:
    return f"arn:aws:iam::{ACCOUNT}:role/{role_name}"


def _discovered() -> DiscoveredAgentsResponse:
    return DiscoveredAgentsResponse(
        agents=[
            DiscoveredAgent(
                id=aid.removeprefix("agentcore-"),
                name=name,
                status="READY",
                platform="agentcore-runtime",
            )
            for aid, (name, _role) in FLEET.items()
        ],
        total=len(FLEET),
        agentcore_runtimes=len(FLEET),
        live=True,
        source="bedrock-agentcore-control:ListAgentRuntimes",
    )


def _service(iam=None, agentcore=None, bedrock=None, fleet=None, inventory_live=True):
    """A service whose fleet reader and clients are injected, nothing else faked."""
    svc = GovernFleetActionsService(region=REGION)

    rows = fleet if fleet is not None else FLEET
    ks = GovernAgentKillSwitchService(region=REGION)

    def _resolve(agent_id, region=None):
        if agent_id in rows:
            name, role = rows[agent_id]
            return _role_arn(role), "agentcore-runtime", name, None
        return None, "agentcore-runtime", None, "ResourceNotFoundException"

    # Deterministic and thread-safe; also what `arm()` resolves with, so the role this
    # plan analyses is the role the write targets.
    ks.resolve_execution_role = _resolve
    if iam is not None:
        ks._iam = lambda: iam
    svc._killswitch = ks

    if inventory_live:
        svc._agentcore_svc.get_agents = _discovered
    else:
        svc._agentcore_svc.get_agents = lambda: DiscoveredAgentsResponse(
            live=False, source="unavailable", note="AccessDeniedException"
        )

    if agentcore is not None:
        svc._agentcore_control = lambda: agentcore
    if bedrock is not None:
        svc._bedrock = lambda: bedrock
    return svc


# ── 1. dry_run defaults true, and the dry path writes nothing ────────────────────────


def test_dry_run_is_the_default_on_every_request_model():
    """A caller that forgets the field gets a plan, not an outage."""
    assert KillFleetRequest(reason="incident 42").dry_run is True
    assert RestrictRoleRequest(reason="incident 42", agent_id="agentcore-r1").dry_run is True
    assert LogOnlyRequest(reason="incident 42").dry_run is True
    assert PatternFilterRequest(
        reason="incident 42", guardrail_id=GUARDRAIL_ID, pattern="[0-9]{3}"
    ).dry_run is True
    # And the acknowledgements default to NOT given.
    assert KillFleetRequest(reason="incident 42").acknowledge_blast_radius is False
    assert RestrictRoleRequest(
        reason="incident 42", agent_id="agentcore-r1"
    ).acknowledge_co_occupants is False


def test_fleet_kill_dry_run_makes_no_iam_write():
    """No `put_role_policy` is queued. Stubber raises on an unstubbed call, so if the dry
    path wrote anything this test fails rather than passing quietly."""
    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c).kill_fleet(KillFleetRequest(reason="dry run check"))

    assert result.dry_run is True
    assert result.outcome is ActionOutcome.PLANNED
    assert result.targets, "a plan with no targets would hide the blast radius"
    assert all(t.outcome is TargetOutcome.PLANNED for t in result.targets)
    assert "DRY RUN" in (result.note or "")
    iam.assert_no_pending_responses()


def test_log_only_dry_run_makes_no_update_policy_call():
    ac = Stubber(c := _client("bedrock-agentcore-control"))
    ac.add_response("list_policy_engines", {"policyEngines": [_engine()]})
    ac.add_response("list_gateways", {"items": []})
    ac.add_response("list_policies", {"policies": [_policy("ACTIVE")]})
    # Deliberately NO update_policy response.

    with ac:
        result = _service(agentcore=c).set_log_only(LogOnlyRequest(reason="dry run check"))

    assert result.dry_run is True
    assert result.outcome is ActionOutcome.PLANNED
    assert [t.outcome for t in result.targets] == [TargetOutcome.PLANNED]
    assert result.targets[0].prior_value == "ACTIVE"
    ac.assert_no_pending_responses()


def test_pattern_filter_dry_run_makes_no_guardrail_write():
    """Neither `create_guardrail_version` nor `update_guardrail` is queued."""
    br = Stubber(c := _client("bedrock"))
    br.add_response("get_guardrail", _guardrail())

    with br:
        result = _service(bedrock=c).set_pattern_filter(
            PatternFilterRequest(
                reason="dry run check", guardrail_id=GUARDRAIL_ID, pattern=r"\bACC-\d{6}\b"
            )
        )

    assert result.dry_run is True
    assert result.outcome is ActionOutcome.PLANNED
    assert "Would call CreateGuardrailVersion first" in result.targets[0].detail
    br.assert_no_pending_responses()


# ── 2. every action has an undo, and the undo is exercised ───────────────────────────


def test_every_achievable_catalog_row_names_an_undo():
    rows = GovernFleetActionsService(region=REGION).catalog().rows
    achievable = [r for r in rows if r.achievable is Achievability.ACHIEVABLE]
    assert achievable, "the catalog must report at least one achievable action"
    for r in achievable:
        assert r.undo, f"{r.action.value} is achievable but names no undo"
        assert r.mechanism, f"{r.action.value} is achievable but names no AWS mechanism"


def test_every_response_carries_an_undo_descriptor():
    """`undo` is a required field, so no action can be built without answering for its
    reversal. Checked across all four achievable paths plus an unavailable one."""
    iam = Stubber(c := _client("iam"))
    with iam:
        svc = _service(iam=c)
        kill = svc.kill_fleet(KillFleetRequest(reason="undo check"))
        restrict = svc.restrict_role(
            RestrictRoleRequest(reason="undo check", agent_id="agentcore-r4")
        )
    unavailable = GovernFleetActionsService(region=REGION).unavailable(
        FleetActionId.THROTTLE, "undo check"
    )

    assert kill.undo.available is True and kill.undo.aws_api == "iam:DeleteRolePolicy"
    assert restrict.undo.available is True and "disarm" in (restrict.undo.endpoint or "")
    # An action that did nothing has nothing to undo, and says so in those words rather
    # than claiming irreversibility.
    assert unavailable.undo.available is False
    assert "nothing to undo" in unavailable.undo.detail


def test_fleet_kill_undo_deletes_the_policy_from_every_role():
    """The undo is exercised for real: one DeleteRolePolicy per role, and the fleet has
    three distinct roles in this fixture."""
    iam = Stubber(c := _client("iam"))
    for role in (DEFAULT_ROLE, LONE_ROLE, SHARED_ROLE):      # service sorts role names
        iam.add_response(
            "delete_role_policy", {},
            {"RoleName": role, "PolicyName": KILLSWITCH_POLICY_NAME},
        )

    with iam:
        result = _service(iam=c).kill_fleet(
            KillFleetRequest(
                reason="restore after drill", dry_run=False, acknowledge_blast_radius=True
            ),
            undo=True,
        )

    assert result.dry_run is False
    assert result.outcome is ActionOutcome.APPLIED
    assert len(result.targets) == 3
    assert all(t.aws_api == "iam:DeleteRolePolicy" for t in result.targets)
    assert all(t.outcome is TargetOutcome.APPLIED for t in result.targets)
    iam.assert_no_pending_responses()


def test_log_only_undo_restores_the_recorded_prior_mode():
    """The undo is `mode=ACTIVE`, and it is driven by the `prior_value` the forward action
    read - not by an assumption that everything used to be ACTIVE."""
    ac = Stubber(c := _client("bedrock-agentcore-control"))
    ac.add_response("list_policy_engines", {"policyEngines": [_engine()]})
    ac.add_response("list_gateways", {"items": []})
    ac.add_response("list_policies", {"policies": [_policy("LOG_ONLY")]})
    ac.add_response(
        "update_policy", _updated_policy("ACTIVE"),
        {"policyEngineId": ENGINE_ID, "policyId": POLICY_ID, "enforcementMode": "ACTIVE"},
    )

    with ac:
        result = _service(agentcore=c).set_log_only(
            LogOnlyRequest(reason="restore enforcement", mode="ACTIVE", dry_run=False)
        )

    assert result.outcome is ActionOutcome.APPLIED
    assert result.targets[0].prior_value == "LOG_ONLY"
    assert "LOG_ONLY to ACTIVE" in result.targets[0].detail
    ac.assert_no_pending_responses()


def test_pattern_filter_undo_removes_only_the_ava_regex_and_resends_the_rest():
    """The round-trip is the dangerous part: UpdateGuardrail is a full replacement, so the
    undo must resend every other block and every other regex."""
    br = Stubber(c := _client("bedrock"))
    existing = _guardrail(
        regexes=[
            {"name": "AvaFleetInputPatternFilter", "pattern": "[0-9]{3}", "action": "BLOCK"},
            {"name": "PreExisting", "pattern": "[a-z]+", "action": "ANONYMIZE"},
        ]
    )
    br.add_response("get_guardrail", existing)
    br.add_response(
        "update_guardrail",
        {
            "guardrailId": GUARDRAIL_ID, "guardrailArn": GUARDRAIL_ARN,
            "version": "DRAFT", "updatedAt": NOW,
        },
    )

    with br:
        result = _service(bedrock=c).set_pattern_filter(
            PatternFilterRequest(
                reason="remove the drill filter", guardrail_id=GUARDRAIL_ID,
                pattern="ignored-on-undo", dry_run=False,
            ),
            undo=True,
        )

    assert result.outcome is ActionOutcome.APPLIED
    detail = result.targets[0].detail
    assert "remove regex 'AvaFleetInputPatternFilter'" in detail
    assert "leaving 1 other regex(es) untouched" in detail
    # No CreateGuardrailVersion on the undo path - there is nothing new to snapshot.
    assert "bedrock:CreateGuardrailVersion" not in result.aws_operations
    br.assert_no_pending_responses()


def test_pattern_filter_undo_on_a_missing_regex_is_not_a_success():
    """The end state holds, but THIS call did not produce it - and the likely cause is the
    wrong guardrail id, which a success message would hide."""
    br = Stubber(c := _client("bedrock"))
    br.add_response("get_guardrail", _guardrail(regexes=[]))

    with br:
        result = _service(bedrock=c).set_pattern_filter(
            PatternFilterRequest(
                reason="remove the drill filter", guardrail_id=GUARDRAIL_ID,
                pattern="x", dry_run=False,
            ),
            undo=True,
        )

    assert result.outcome is ActionOutcome.UNAVAILABLE
    assert result.outcome is not ActionOutcome.APPLIED
    assert "nothing to remove" in (result.refusal_reason or "")
    assert "may be pointing at the wrong guardrail" in (result.refusal_reason or "")
    br.assert_no_pending_responses()


# ── 3. a per-agent action on a shared role surfaces every co-occupant ────────────────


def test_restrict_role_surfaces_every_co_occupant_of_a_shared_role():
    """THE SUBTLE ONE. One agent is named; three sit on the role; the response says three."""
    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c).restrict_role(
            RestrictRoleRequest(reason="containment drill", agent_id="agentcore-r1")
        )

    assert result.outcome is ActionOutcome.PLANNED
    target = result.targets[0]
    assert target.identifier == SHARED_ROLE
    names = {c.name for c in target.co_occupants}
    assert names == {"universal_router", "ava_strands_eval"}
    assert "agentcore-r1" not in {c.agent_id for c in target.co_occupants}

    # The gap between requested and reached is the finding, and it is stated numerically.
    assert result.blast_radius is not None
    assert result.blast_radius.agents_requested == 1
    assert result.blast_radius.agents == 3
    assert "You named 1 agent; 3 agent(s) are affected" in (result.note or "")
    iam.assert_no_pending_responses()


def test_restrict_role_refuses_a_live_run_on_a_shared_role_without_acknowledgement():
    """No `put_role_policy` is queued, so a write here fails the test."""
    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c).restrict_role(
            RestrictRoleRequest(
                reason="containment drill", agent_id="agentcore-r1", dry_run=False
            )
        )

    assert result.outcome is ActionOutcome.REFUSED
    assert result.targets == []
    reason = result.refusal_reason or ""
    assert "is shared" in reason
    assert "stops 3 agent(s), not the 1 you named" in reason
    assert "universal_router" in reason and "ava_strands_eval" in reason
    assert "Nothing was attempted" in reason
    iam.assert_no_pending_responses()


def test_restrict_role_proceeds_once_the_co_occupants_are_acknowledged():
    iam = Stubber(c := _client("iam"))
    iam.add_response("put_role_policy", {})

    with iam:
        result = _service(iam=c).restrict_role(
            RestrictRoleRequest(
                reason="containment drill", agent_id="agentcore-r1",
                dry_run=False, acknowledge_co_occupants=True,
            )
        )

    assert result.outcome is ActionOutcome.APPLIED
    assert result.targets[0].outcome is TargetOutcome.APPLIED
    assert len(result.targets[0].co_occupants) == 2
    iam.assert_no_pending_responses()


def test_an_unshared_role_needs_no_acknowledgement():
    """The acknowledgement is gated on the real blast radius, not demanded unconditionally -
    an always-on confirmation is one people learn to click through."""
    iam = Stubber(c := _client("iam"))
    iam.add_response("put_role_policy", {})

    with iam:
        result = _service(iam=c).restrict_role(
            RestrictRoleRequest(
                reason="containment drill", agent_id="agentcore-r4", dry_run=False
            )
        )

    assert result.outcome is ActionOutcome.APPLIED
    assert result.targets[0].co_occupants == []
    assert "No other fleet agent resolved to this role" in result.targets[0].detail
    iam.assert_no_pending_responses()


def test_fleet_kill_lists_every_occupant_and_flags_avas_own_machinery():
    """A fleet kill targets ROLES, so each target lists ALL of its occupants - not all but
    the arbitrary representative that happened to be armed."""
    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c).kill_fleet(KillFleetRequest(reason="blast radius read"))

    by_role = {t.identifier: t for t in result.targets}
    assert len(by_role[SHARED_ROLE].co_occupants) == 3
    assert {c.name for c in by_role[SHARED_ROLE].co_occupants} == {
        "dora_specialist", "universal_router", "ava_strands_eval"
    }

    radius = result.blast_radius
    assert radius is not None and radius.roles == 3 and radius.agents == 5
    # AVA's own machinery is DISCLOSED, never exempted.
    assert set(radius.ava_machinery) == {
        "universal_router", "ava_strands_eval", "harness_harness_678zx"
    }
    assert "AVA's OWN machinery" in (result.note or "")
    assert "breaks AVA's own demo path" in (result.note or "")
    # And the default service role is called out as a trap for a later deployment.
    assert radius.default_service_roles == [DEFAULT_ROLE]
    assert "DEFAULT service role" in (result.note or "")
    assert "agents that do not exist yet" in (result.note or "")
    iam.assert_no_pending_responses()


def test_fleet_kill_refuses_a_live_run_without_acknowledgement():
    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c).kill_fleet(
            KillFleetRequest(reason="unacknowledged attempt", dry_run=False)
        )

    assert result.outcome is ActionOutcome.REFUSED
    assert "acknowledge_blast_radius` was not set" in (result.refusal_reason or "")
    assert "3 execution role(s) carrying 5 agent(s)" in (result.refusal_reason or "")
    iam.assert_no_pending_responses()


def test_fleet_kill_refuses_a_live_run_when_the_role_walk_is_incomplete():
    """An agent whose role is unknown may be sitting on a role about to be denied, so the
    blast radius is a FLOOR - and a floor cannot be consented to."""
    partial = dict(FLEET)
    partial.pop("agentcore-r3")        # resolution fails for this one

    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c, fleet=partial).kill_fleet(
            KillFleetRequest(
                reason="incomplete walk", dry_run=False, acknowledge_blast_radius=True
            )
        )

    assert result.outcome is ActionOutcome.REFUSED
    assert "did not complete" in (result.refusal_reason or "")
    assert "FLOOR" in (result.refusal_reason or "")
    # The counts are still PUBLISHED - showing a floor is useful, acting on one is not.
    assert result.blast_radius is not None
    assert result.blast_radius.complete is False
    iam.assert_no_pending_responses()


def test_a_dry_run_is_still_allowed_over_an_incomplete_walk():
    """The incompleteness is part of what the operator needs to read, so the plan runs."""
    partial = dict(FLEET)
    partial.pop("agentcore-r3")

    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c, fleet=partial).kill_fleet(
            KillFleetRequest(reason="plan over a partial walk")
        )

    assert result.outcome is ActionOutcome.PLANNED
    assert result.blast_radius.complete is False
    assert "failed" in (result.blast_radius.note or "")
    iam.assert_no_pending_responses()


def test_an_unreadable_inventory_is_refused_rather_than_reported_as_an_empty_fleet():
    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c, inventory_live=False).kill_fleet(
            KillFleetRequest(reason="inventory down")
        )

    assert result.outcome is ActionOutcome.REFUSED
    assert "inventory could not be read" in (result.refusal_reason or "")
    # Every count is None, not 0: a failed read is not a measured empty estate.
    assert result.blast_radius is not None
    assert result.blast_radius.agents is None
    assert result.blast_radius.roles is None
    iam.assert_no_pending_responses()


# ── 4. an unachievable action cannot report success ──────────────────────────────────


@pytest.mark.parametrize(
    "action",
    # DERIVED, not a hand-listed seven. The literal list was missing `harden-runtime` and
    # `network-quarantine` the moment they were added, and a parametrize list that does not
    # cover the enum is a gate with holes in exactly the rows nobody has looked at yet.
    sorted(
        (
            a for a in FleetActionId
            if next(
                r for r in GovernFleetActionsService(region=REGION).catalog().rows
                if r.action is a
            ).achievable is not Achievability.ACHIEVABLE
        ),
        key=lambda a: a.value,
    ),
    ids=lambda a: a.value,
)
def test_an_unachievable_action_reports_unavailable_with_a_reason(action):
    result = GovernFleetActionsService(region=REGION).unavailable(action, "operator asked")

    assert result.outcome is ActionOutcome.UNAVAILABLE
    assert result.outcome not in (
        ActionOutcome.APPLIED, ActionOutcome.PLANNED, ActionOutcome.PARTIAL
    )
    assert result.achievable is not Achievability.ACHIEVABLE
    assert result.targets == []
    # The whole point: it says WHAT is missing, so the UI never renders a disabled button
    # with no reason attached.
    assert result.missing and len(result.missing) > 40
    assert "No AWS call was made and no state changed." in (result.note or "")


def test_the_catalog_never_leaves_a_non_achievable_row_without_a_reason():
    for row in GovernFleetActionsService(region=REGION).catalog().rows:
        if row.achievable is Achievability.ACHIEVABLE:
            continue
        assert row.missing, f"{row.action.value} is not achievable but says nothing about why"
        assert row.alternative, (
            f"{row.action.value} is not achievable and points nowhere; an operator needs "
            "to know where the capability does exist, if anywhere"
        )


def test_the_catalog_covers_every_action_exactly_once():
    """A missing row would make a card fall through to whatever the UI's default arm is.

    DERIVED FROM THE ENUM, not from the literal 11 this used to assert. That literal was
    the gate that had to be edited when `harden-runtime` and `network-quarantine` were
    added - which means it was testing the number rather than the coverage, and an author
    who bumped it to 13 without adding the rows would have had a green gate. The enum is
    the action set; the assertion is now that the catalog covers it.
    """
    cat = GovernFleetActionsService(region=REGION).catalog()
    actions = [r.action for r in cat.rows]
    assert len(actions) == len(set(actions)), "a row is duplicated"
    assert set(actions) == set(FleetActionId), (
        "the catalog and FleetActionId disagree: "
        f"missing rows {sorted(a.value for a in set(FleetActionId) - set(actions))}, "
        f"unknown rows {sorted(a.value for a in set(actions) - set(FleetActionId))}"
    )
    assert cat.total == len(list(FleetActionId))
    # Also derived. `achievable_count` must agree with the rows it summarises, which is a
    # property; the VALUE of that count is not one.
    assert cat.achievable_count == sum(
        1 for r in cat.rows if r.achievable is Achievability.ACHIEVABLE
    )
    assert cat.achievable_count >= 1, "the catalog must report at least one live action"


def test_throttle_names_the_measured_reason_not_a_vague_one():
    """The honest finding, which took a real measurement: the quotas exist, 132 of them are
    adjustable, and NOT ONE carries a UsageMetric - so utilisation cannot even be read."""
    row = next(
        r for r in GovernFleetActionsService(region=REGION).catalog().rows
        if r.action is FleetActionId.THROTTLE
    )
    assert "ZERO carry a UsageMetric" in row.missing
    assert "ACCOUNT-level" in row.missing


def test_restart_sessions_names_the_listsessions_trap():
    """`bedrock-agentcore:ListSessions` looks like the answer and is the MEMORY API. The
    kill switch already records this; the catalog must not contradict it."""
    row = next(
        r for r in GovernFleetActionsService(region=REGION).catalog().rows
        if r.action is FleetActionId.RESTART
    )
    assert "requires memoryId + actorId" in row.missing
    assert "MEMORY session list" in row.missing


def test_log_only_row_corrects_the_updatepolicyengine_guess():
    """Measured against botocore: UpdatePolicyEngine's whole input is
    {policyEngineId, description} and carries no enforcementMode at all."""
    row = next(
        r for r in GovernFleetActionsService(region=REGION).catalog().rows
        if r.action is FleetActionId.LOG_ONLY
    )
    assert "NOT UpdatePolicyEngine" in row.mechanism


def _row(action: FleetActionId):
    return next(
        r for r in GovernFleetActionsService(region=REGION).catalog().rows
        if r.action is action
    )


# ── 4b. the rows corrected on 2026-10-29, and the two that were added ────────────────


def test_throttle_no_longer_claims_no_settable_rate_exists():
    """THE CORRECTION. This row used to say "Neither Bedrock nor AgentCore exposes a
    settable invocation rate for an agent, a runtime or a fleet", which is FALSE: six
    `*GatewayRateLimit*` operations exist on bedrock-agentcore-control, they take a rate
    VALUE rather than a quota request, and they are reversible.

    Verified 2026-10-29 against botocore 1.43.118 by enumerating the service models.
    """
    row = _row(FleetActionId.THROTTLE)
    assert row.achievable is Achievability.AUTHORING_ONLY, (
        "a settable, reversible mechanism exists, so NOT_ACHIEVABLE is a false claim about "
        "the AWS surface"
    )
    # The false sentence, pinned so it cannot return.
    assert "exposes a settable invocation rate" not in (row.missing or "")
    for op in (
        "CreateGatewayRateLimit", "UpdateGatewayRateLimit", "DeleteGatewayRateLimit",
        "GetGatewayRateLimit", "ListGatewayRateLimits", "BatchPutGatewayRateLimits",
    ):
        assert op in row.mechanism, f"{op} is missing from the mechanism"
    # The value shape, which is what makes it a setting rather than a request.
    assert "period: second|minute" in row.mechanism


def test_throttle_states_the_invokeagentruntime_boundary_and_drops_the_percentage():
    """THE SCOPE, which is the part a label can lie about.

    A gateway rate limit governs gateway TOOL CALLS. There is no rate limit for
    InvokeAgentRuntime anywhere on the surface, so an agent invoked directly is untouched -
    and a card titled with a fleet-wide percentage would have been a scope claim the
    mechanism cannot honour. Both the boundary and the relabel are asserted together,
    because either one alone is still dishonest.
    """
    row = _row(FleetActionId.THROTTLE)
    assert "InvokeAgentRuntime" in row.missing
    assert "GATEWAY TOOL CALLS" in row.missing
    assert "Gateway" in row.label and "Fleet" not in row.label, (
        f"label {row.label!r} still implies fleet scope"
    )
    assert "10%" not in row.label and "(10%)" not in row.label, (
        "a percentage ceiling has no denominator: ZERO of the account's Bedrock rate quotas "
        "carry a UsageMetric, so the current rate cannot be read"
    )


def test_scope_auth_alternative_names_the_per_runtime_path_not_only_the_gateway():
    """The row named ONLY `UpdateGateway` -> CUSTOM_JWT, which made the gateway look like
    the single way in. `authorizerConfiguration.customJWTAuthorizer.allowedScopes` on
    `UpdateAgentRuntime` needs no gateway change at all; verified in the service model
    2026-10-29, where `discoveryUrl` is a REQUIRED member of that block."""
    row = _row(FleetActionId.SCOPE_AUTH)
    alt = row.alternative or ""
    assert "UpdateGateway" in alt, "the gateway path must still be named"
    assert "allowedScopes" in alt
    assert "UpdateAgentRuntime" in alt
    assert "discoveryUrl is REQUIRED" in alt, (
        "naming allowedScopes without its required sibling invites a call that will be "
        "rejected"
    )
    # The tier stays not-achievable, and the row must say why rather than leaving it to be
    # inferred from the absence of a button.
    assert row.achievable is Achievability.NOT_ACHIEVABLE
    assert "0 of 31" in row.missing


def test_the_runtime_hardening_row_enumerates_its_knobs_and_states_the_replace_hazard():
    row = _row(FleetActionId.HARDEN_RUNTIME)
    assert row.achievable is Achievability.AUTHORING_ONLY
    for knob in (
        "allowedScopes",
        "networkMode",
        "idleRuntimeSessionTimeout",
        "maxLifetime",
        "requestHeaderAllowlist",
    ):
        assert knob in row.mechanism, f"{knob} is missing from the mechanism"
    # The hazard that makes a 200 insufficient evidence.
    assert "FULL REPLACEMENT" in row.missing
    assert "a 200 is not evidence" in row.missing
    # The measured state it is answering, WITH its denominator and its method. Re-measured
    # 2026-10-29: 31 runtimes, all on the AgentCore default lifecycle pair, none with an
    # authorizer, none with a header allowlist.
    assert "0 of 31 carry an authorizerConfiguration" in row.missing
    assert "idleRuntimeSessionTimeout=900, maxLifetime=28800" in row.missing
    assert "GetAgentRuntime each, 0 errors" in row.missing, (
        "a count without its method is the defect this repo keeps relearning"
    )
    # UNSET is not an empty allowlist, and the row must not treat the two as the same.
    assert "UNSET means no allowlist rather than an empty one" in row.missing


def test_the_quarantine_row_names_the_missing_security_group_not_a_missing_vpc():
    """THE CORRECTION THAT WAS WRONG IN AVA'S FAVOUR.

    The going assumption was "quarantine needs a VPC that does not exist yet". Measured in
    us-east-1 on 2026-10-29 via ec2:DescribeVpcs / DescribeSubnets / DescribeSecurityGroups:
    3 VPCs, 12 subnets and 17 security groups DO exist. The absent prerequisite is narrower
    and easier to miss - no egress-denied quarantine security group - and the only three
    groups with an empty egress set are reserved for something else.
    """
    row = _row(FleetActionId.NETWORK_QUARANTINE)
    assert row.achievable is Achievability.AUTHORING_ONLY, (
        "networkMode=VPC is a real AWS mechanism, so NOT_ACHIEVABLE would replace one "
        "false claim with another"
    )
    assert "3 VPCs" in row.missing, "the measurement that corrects 'no VPC exists'"
    assert "not a VPC" in row.missing
    assert "egress-denied" in row.missing
    assert "GuardDutyManagedSecurityGroup" in row.missing
    # Both networkModeConfig members are REQUIRED, which is why there is no default.
    assert "`subnets` and `securityGroups` are REQUIRED" in row.mechanism


def test_no_catalog_row_quotes_a_role_occupancy_count():
    """The two counts that role isolation invalidated, pinned as absences.

    `38 agents on 18 roles` was in the kill row and `one role carries 13 agents` in the
    restrict-role row, and both became false in the minute the migration ran while still
    rendering. Occupancy now reaches the operator only through `BlastRadius`, measured per
    request.
    """
    for row in GovernFleetActionsService(region=REGION).catalog().rows:
        text = " ".join(
            p for p in (row.label, row.mechanism, row.missing, row.alternative, row.undo)
            if p
        )
        for stale in ("38 agents", "18 roles", "carries 13", "13 agents"):
            assert stale not in text, (
                f"row {row.action.value} quotes the stale occupancy figure {stale!r}; the "
                "measured number belongs in BlastRadius, not in a frozen string"
            )


# ── 4c. the kill label states the MEASURED scope, never "All" ────────────────────────


def test_the_kill_label_states_the_measured_scope():
    """"Kill All Agents" was a constant. "All" was the only scope claim in a response that
    had already measured its own reach two fields away, and after role isolation it was
    also the only part of the label nothing could check."""
    result = _service().kill_fleet(KillFleetRequest(reason="scope label check"))
    # The fixture is 5 agents on 3 roles; the label must say so rather than say "All".
    assert result.label == "Kill Fleet — 5 agent(s) on 3 execution role(s)", result.label
    assert "All" not in result.label
    # And it must agree with the blast radius in the same response, which is the property
    # that was violated: a label and a radius that can disagree.
    assert result.blast_radius.agents == 5
    assert result.blast_radius.roles == 3


def test_the_kill_label_says_NOT_MEASURED_when_the_inventory_cannot_be_read():
    """An unreadable inventory is not an empty fleet and is certainly not total coverage.

    MUTATION TARGET: make this arm fall through to the measured branch and the label reads
    "0 agent(s) on 0 execution role(s)" over a failed read - a measured-zero claim from no
    measurement at all.
    """
    result = _service(inventory_live=False).kill_fleet(
        KillFleetRequest(reason="unreadable inventory")
    )
    assert result.label == "Kill Fleet — scope NOT measured", result.label
    assert "0 agent" not in result.label
    assert "All" not in result.label
    assert result.outcome is ActionOutcome.REFUSED


def test_the_kill_label_marks_an_incomplete_walk_as_a_floor():
    """An unresolved agent may sit on a role about to be denied, so the count is a FLOOR and
    the label has to say `at least`. A dry run over an incomplete walk is permitted (the
    operator needs to see the floor), which is exactly when the word matters."""
    partial = {aid: v for aid, v in FLEET.items() if aid != "agentcore-r5"}
    svc = _service(fleet=partial)
    result = svc.kill_fleet(KillFleetRequest(reason="incomplete walk label"))
    assert result.label.startswith("Kill Fleet — at least "), result.label
    assert result.blast_radius.complete is False


def test_the_kill_undo_label_carries_the_same_measured_scope():
    result = _service().kill_fleet(KillFleetRequest(reason="undo label check"), undo=True)
    assert result.label == "Kill Fleet — undo — 5 agent(s) on 3 execution role(s)", result.label


# ── 5. a reason under 8 characters is rejected ───────────────────────────────────────


@pytest.mark.parametrize("bad", ["", "short", "1234567"])
def test_a_reason_under_eight_characters_is_rejected(bad):
    """An optional or trivial reason produces an audit trail of blanks."""
    for build in (
        lambda: KillFleetRequest(reason=bad),
        lambda: RestrictRoleRequest(reason=bad, agent_id="agentcore-r1"),
        lambda: LogOnlyRequest(reason=bad),
        lambda: PatternFilterRequest(reason=bad, guardrail_id=GUARDRAIL_ID, pattern="x"),
    ):
        with pytest.raises(ValidationError):
            build()


def test_exactly_eight_characters_is_accepted():
    """The boundary, pinned so a later tightening is a deliberate change."""
    assert KillFleetRequest(reason="12345678").reason == "12345678"


# ── additional honesty properties ────────────────────────────────────────────────────


def test_an_unknown_enforcement_mode_is_refused_with_the_enum_named():
    """Refused here rather than handed to botocore, so the message names the accepted
    values instead of surfacing a ParamValidationError as a 500."""
    ac = Stubber(c := _client("bedrock-agentcore-control"))
    with ac:
        result = _service(agentcore=c).set_log_only(
            LogOnlyRequest(reason="bad mode test", mode="ENFORCE", dry_run=False)
        )

    assert result.outcome is ActionOutcome.REFUSED
    assert "is not an AWS enforcementMode" in (result.refusal_reason or "")
    assert "['ACTIVE', 'LOG_ONLY']" in (result.refusal_reason or "")
    ac.assert_no_pending_responses()


def test_a_policy_already_in_the_target_mode_is_skipped_not_applied():
    """A no-op is not a change, and NO_CHANGE is not APPLIED - an operator who reads
    'applied' stops checking."""
    ac = Stubber(c := _client("bedrock-agentcore-control"))
    ac.add_response("list_policy_engines", {"policyEngines": [_engine()]})
    ac.add_response("list_gateways", {"items": []})
    ac.add_response("list_policies", {"policies": [_policy("LOG_ONLY")]})

    with ac:
        result = _service(agentcore=c).set_log_only(
            LogOnlyRequest(reason="already log only", mode="LOG_ONLY", dry_run=False)
        )

    assert result.targets[0].outcome is TargetOutcome.SKIPPED
    assert result.outcome is ActionOutcome.NO_CHANGE
    assert result.outcome is not ActionOutcome.APPLIED
    assert "Nothing was changed by this call" in (result.note or "")
    ac.assert_no_pending_responses()


def test_log_only_says_when_no_gateway_references_the_engine():
    """A mode change on a detached engine is a real write with no behavioural effect, and
    an operator must be told which of the two they are doing."""
    ac = Stubber(c := _client("bedrock-agentcore-control"))
    ac.add_response("list_policy_engines", {"policyEngines": [_engine()]})
    ac.add_response("list_gateways", {"items": []})
    ac.add_response("list_policies", {"policies": [_policy("ACTIVE")]})

    with ac:
        result = _service(agentcore=c).set_log_only(LogOnlyRequest(reason="detached engine"))

    assert "no gateway in this region references these engines" in (result.note or "")
    assert "is not a control" in (result.note or "")
    ac.assert_no_pending_responses()


def test_log_only_says_when_the_engine_IS_on_a_request_path():
    ac = Stubber(c := _client("bedrock-agentcore-control"))
    ac.add_response("list_policy_engines", {"policyEngines": [_engine()]})
    ac.add_response("list_gateways", {"items": [_gateway()]})
    ac.add_response("get_gateway", _gateway_detail())
    ac.add_response("list_policies", {"policies": [_policy("ACTIVE")]})

    with ac:
        result = _service(agentcore=c).set_log_only(LogOnlyRequest(reason="attached engine"))

    assert "IS referenced by a gateway" in (result.note or "")
    assert "stops blocking it" in (result.note or "")
    assert "live request path" in result.targets[0].detail
    ac.assert_no_pending_responses()


def test_a_failed_snapshot_blocks_the_guardrail_edit_entirely():
    """Reversibility is a precondition here, not a nice-to-have: with no immutable
    snapshot there is nothing to roll back to, so the edit is not attempted."""
    br = Stubber(c := _client("bedrock"))
    br.add_response("get_guardrail", _guardrail())
    br.add_client_error("create_guardrail_version", service_error_code="AccessDeniedException")
    # Deliberately NO update_guardrail response.

    with br:
        result = _service(bedrock=c).set_pattern_filter(
            PatternFilterRequest(
                reason="snapshot failure", guardrail_id=GUARDRAIL_ID,
                pattern="[0-9]+", dry_run=False,
            )
        )

    assert result.outcome is ActionOutcome.REFUSED
    assert "CreateGuardrailVersion failed" in (result.refusal_reason or "")
    assert "edit was NOT attempted" in (result.refusal_reason or "")
    assert "No guardrail was modified." in (result.note or "")
    br.assert_no_pending_responses()


def test_the_guardrail_round_trip_resends_every_block_it_read():
    """UpdateGuardrail is a FULL REPLACEMENT - a block it is not given is DROPPED. The
    conversion is the top-level `X -> XConfig` rename and nothing else."""
    current = _guardrail(
        topic=True, content=True, word=True, grounding=True,
        regexes=[{"name": "PreExisting", "pattern": "[a-z]+", "action": "ANONYMIZE"}],
    )
    params, carried = GovernFleetActionsService._guardrail_update_params(current)

    assert set(carried) == {
        "topicPolicyConfig", "contentPolicyConfig", "wordPolicyConfig",
        "sensitiveInformationPolicyConfig", "contextualGroundingPolicyConfig",
    }
    # Required members of UpdateGuardrail, all carried over from the read.
    assert params["name"] == "FSI-Best-Practice-Guardrail"
    assert params["blockedInputMessaging"] and params["blockedOutputsMessaging"]
    # The member renames, including the easy-to-miss `tier -> tierConfig`.
    assert "topicsConfig" in params["topicPolicyConfig"]
    assert "tierConfig" in params["topicPolicyConfig"]
    assert "filtersConfig" in params["contentPolicyConfig"]
    assert "wordsConfig" in params["wordPolicyConfig"]
    assert "regexesConfig" in params["sensitiveInformationPolicyConfig"]
    assert "filtersConfig" in params["contextualGroundingPolicyConfig"]
    # No output-only field survives under its read-side name.
    for block in ("topicPolicy", "contentPolicy", "wordPolicy"):
        assert block not in params


def test_an_unmappable_cross_region_block_refuses_rather_than_dropping_it():
    """A guardrail silently losing its cross-region profile would be weaker than the one
    an operator believes is configured - the exact defect this change exists to remove."""
    current = _guardrail()
    current["crossRegionDetails"] = {}                       # present but carries no id
    current["crossRegionDetails"] = {"unexpectedField": "x"}

    with pytest.raises(ValueError, match="crossRegionDetails"):
        GovernFleetActionsService._guardrail_update_params(current)


def test_a_guardrail_missing_a_required_field_refuses():
    current = _guardrail()
    del current["blockedOutputsMessaging"]

    with pytest.raises(ValueError, match="blockedOutputsMessaging"):
        GovernFleetActionsService._guardrail_update_params(current)


def test_the_pattern_filter_replaces_rather_than_accumulates_on_re_run():
    """The regex name is fixed and AVA-prefixed so re-running is idempotent."""
    br = Stubber(c := _client("bedrock"))
    br.add_response(
        "get_guardrail",
        _guardrail(regexes=[
            {"name": "AvaFleetInputPatternFilter", "pattern": "OLD", "action": "BLOCK"},
        ]),
    )

    with br:
        result = _service(bedrock=c).set_pattern_filter(
            PatternFilterRequest(
                reason="re-run idempotence", guardrail_id=GUARDRAIL_ID, pattern="NEW"
            )
        )

    detail = result.targets[0].detail
    assert "replace regex 'AvaFleetInputPatternFilter'" in detail
    assert "re-running replaces rather than accumulates" in detail
    assert result.targets[0].prior_value == "OLD"
    br.assert_no_pending_responses()


def test_a_bad_regex_action_is_refused_before_any_aws_call():
    br = Stubber(c := _client("bedrock"))
    with br:
        result = _service(bedrock=c).set_pattern_filter(
            PatternFilterRequest(
                reason="bad action test", guardrail_id=GUARDRAIL_ID,
                pattern="x", action="REDACT",
            )
        )

    assert result.outcome is ActionOutcome.REFUSED
    assert "is not a guardrail regex action" in (result.refusal_reason or "")
    br.assert_no_pending_responses()


def test_an_unresolvable_agent_is_refused_not_reported_clean():
    """"No role" is not "nothing to worry about" - the agent may well be acting."""
    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c).restrict_role(
            RestrictRoleRequest(reason="missing agent", agent_id="agentcore-nope")
        )

    assert result.outcome is ActionOutcome.REFUSED
    assert "no execution role could be resolved" in (result.refusal_reason or "")
    assert "the agent may well be acting" in (result.refusal_reason or "")
    iam.assert_no_pending_responses()


def test_a_failed_iam_write_is_not_reported_as_applied():
    iam = Stubber(c := _client("iam"))
    iam.add_client_error("put_role_policy", service_error_code="AccessDeniedException")

    with iam:
        result = _service(iam=c).restrict_role(
            RestrictRoleRequest(
                reason="denied write", agent_id="agentcore-r4", dry_run=False
            )
        )

    assert result.outcome is ActionOutcome.FAILED
    assert result.outcome is not ActionOutcome.APPLIED
    assert result.targets[0].outcome is TargetOutcome.FAILED
    assert result.targets[0].error_code == "AccessDeniedException"
    iam.assert_no_pending_responses()


def test_a_partial_fleet_write_is_partial_not_applied():
    """"Applied" is the reading that stops an operator looking, so a fleet kill that
    denied two of three roles must not claim it."""
    iam = Stubber(c := _client("iam"))
    iam.add_response("put_role_policy", {})                                  # DEFAULT_ROLE
    iam.add_client_error("put_role_policy", service_error_code="AccessDeniedException")
    iam.add_response("put_role_policy", {})                                  # SHARED_ROLE

    with iam:
        result = _service(iam=c).kill_fleet(
            KillFleetRequest(
                reason="partial write", dry_run=False, acknowledge_blast_radius=True
            )
        )

    assert result.outcome is ActionOutcome.PARTIAL
    assert result.outcome is not ActionOutcome.APPLIED
    assert "A request that succeeded is not an action that took effect" in (result.note or "")
    iam.assert_no_pending_responses()


def test_no_account_id_reaches_the_response():
    """The repo's masking rule covers API responses as well as committed files, and an
    execution-role ARN carries the account id."""
    iam = Stubber(c := _client("iam"))
    with iam:
        result = _service(iam=c).restrict_role(
            RestrictRoleRequest(reason="masking check", agent_id="agentcore-r1")
        )

    assert ACCOUNT not in result.model_dump_json()


# ── fixtures ─────────────────────────────────────────────────────────────────────────


def _engine():
    return {
        "policyEngineId": ENGINE_ID,
        "name": "AvaTestEngine",
        "createdAt": NOW,
        "updatedAt": NOW,
        "policyEngineArn": ENGINE_ARN,
        "status": "ACTIVE",
        "statusReasons": [],
    }


def _policy(mode: str):
    return {
        "policyId": POLICY_ID,
        "name": "Ava_Tool_Allowlist",
        "policyEngineId": ENGINE_ID,
        "createdAt": NOW,
        "updatedAt": NOW,
        "policyArn": POLICY_ARN,
        "status": "ACTIVE",
        "enforcementMode": mode,
        "definition": {"cedar": {"statement": "permit(principal, action, resource);"}},
        "statusReasons": [],
    }


def _updated_policy(mode: str):
    return _policy(mode)


def _gateway():
    return {
        "gatewayId": "ai-trust-platform-gateway-nb15y905zj",
        "name": "ai-trust-platform-gateway",
        "status": "READY",
        "createdAt": NOW,
        "updatedAt": NOW,
        "authorizerType": "NONE",
    }


def _gateway_detail():
    return {
        "gatewayArn": (
            f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}:gateway/"
            "ai-trust-platform-gateway-nb15y905zj"
        ),
        "gatewayId": "ai-trust-platform-gateway-nb15y905zj",
        "name": "ai-trust-platform-gateway",
        "createdAt": NOW,
        "updatedAt": NOW,
        "status": "READY",
        "authorizerType": "NONE",
        "policyEngineConfiguration": {"arn": ENGINE_ARN, "mode": "ENFORCE"},
    }


def _guardrail(
    regexes=None, topic=False, content=False, word=False, grounding=False, pii=False
):
    """A GetGuardrail response. Mirrors the live shape: six optional policy blocks plus
    four required scalars."""
    out = {
        "name": "FSI-Best-Practice-Guardrail",
        "guardrailId": GUARDRAIL_ID,
        "guardrailArn": GUARDRAIL_ARN,
        "version": "DRAFT",
        "status": "READY",
        "createdAt": NOW,
        "updatedAt": NOW,
        "blockedInputMessaging": "This request cannot be processed.",
        "blockedOutputsMessaging": "This response cannot be provided.",
    }
    if topic:
        out["topicPolicy"] = {
            "topics": [{
                "name": "Investment_Advice",
                "definition": "Specific investment recommendations.",
                "examples": ["You should buy AAPL stock now"],
                "type": "DENY",
            }],
            "tier": {"tierName": "CLASSIC"},
        }
    if content:
        out["contentPolicy"] = {
            "filters": [
                {"type": "PROMPT_ATTACK", "inputStrength": "HIGH", "outputStrength": "NONE"}
            ],
            "tier": {"tierName": "CLASSIC"},
        }
    if word:
        out["wordPolicy"] = {"words": [{"text": "guaranteed returns"}]}
    if grounding:
        out["contextualGroundingPolicy"] = {
            "filters": [{"type": "GROUNDING", "threshold": 0.7}]
        }
    sip = {}
    if pii:
        sip["piiEntities"] = [{"type": "US_SOCIAL_SECURITY_NUMBER", "action": "BLOCK"}]
    if regexes is not None:
        sip["regexes"] = regexes
    if sip:
        out["sensitiveInformationPolicy"] = sip
    return out

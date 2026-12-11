"""Agent kill switch — the properties worth pinning.

The point of this suite is NOT coverage of the happy path. It is the four properties that,
if they ever broke, would turn this control into the thing it replaced:

  1. A dry run makes NO AWS call. If that regresses, a plan becomes an outage.
  2. A dry run never reports `armed=True` or a limb as APPLIED.
  3. An unreadable state reports armed=None, never False. A false all-clear on a kill
     switch is the worst failure mode available to it.
  4. The limbs the platform cannot perform are reported UNAVAILABLE, not quietly omitted
     and not folded into a limb that did work.

The predecessor control had zero tests, and its dead 503 decorator would have been caught
by one.
"""

from __future__ import annotations

import json

import pytest
from botocore.exceptions import ClientError

from models.govern_agent_killswitch import (
    AgentKillSwitchRequest,
    KillSwitchLimb,
    LimbOutcome,
)
from services.govern_agent_killswitch_service import (
    KILLSWITCH_POLICY_NAME,
    GovernAgentKillSwitchService,
    _role_name_from_arn,
)

_ROLE_ARN = "arn:aws:iam::111122223333:role/AgentCoreRuntime-test"
_RUNTIME_ARN = "arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/demo-abc123"


class FakeIam:
    """Records calls so a test can assert none were made."""

    def __init__(self, policy_names=None, raise_code=None):
        self.calls: list[tuple] = []
        self._policy_names = policy_names or []
        self._raise_code = raise_code

    def put_role_policy(self, **kw):
        self.calls.append(("put_role_policy", kw))
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "PutRolePolicy")
        return {}

    def delete_role_policy(self, **kw):
        self.calls.append(("delete_role_policy", kw))
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "DeleteRolePolicy")
        return {}

    def list_role_policies(self, **kw):
        self.calls.append(("list_role_policies", kw))
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "ListRolePolicies")
        return {"PolicyNames": self._policy_names}


class FakeAgentCoreControl:
    def __init__(self, role_arn=_ROLE_ARN, raise_code=None):
        self._role_arn = role_arn
        self._raise_code = raise_code
        self.calls: list[str] = []

    def get_agent_runtime(self, **kw):
        self.calls.append("get_agent_runtime")
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "GetAgentRuntime")
        return {
            "roleArn": self._role_arn,
            "agentRuntimeName": "demo",
            "agentRuntimeArn": _RUNTIME_ARN,
        }


class FakeAgentCoreData:
    def __init__(self, raise_code=None):
        self.stopped: list[str] = []
        self._raise_code = raise_code

    def stop_runtime_session(self, **kw):
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "StopRuntimeSession")
        self.stopped.append(kw["runtimeSessionId"])
        return {}


def _svc(monkeypatch, iam=None, control=None, data=None):
    svc = GovernAgentKillSwitchService(region="us-east-1")
    iam = iam or FakeIam()
    control = control or FakeAgentCoreControl()
    data = data or FakeAgentCoreData()
    monkeypatch.setattr(svc, "_iam", lambda: iam)
    monkeypatch.setattr(svc, "_agentcore_control", lambda region=None: control)
    monkeypatch.setattr(svc, "_agentcore", lambda region=None: data)
    return svc, iam, control, data


def _limb(resp, limb):
    return next(l for l in resp.limbs if l.limb == limb)


# ===========================================================================
# 1. A dry run makes no AWS call
# ===========================================================================

def test_a_dry_run_issues_no_iam_call_at_all(monkeypatch):
    """The property that makes this endpoint safe to call. If a plan can mutate IAM,
    every "let me just see what it would do" becomes an outage."""
    svc, iam, _c, data = _svc(monkeypatch)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="planning an incident drill"),
    )

    mutating = [c for c, _ in iam.calls if c in ("put_role_policy", "delete_role_policy")]
    assert mutating == [], f"a dry run mutated IAM: {mutating}"
    assert data.stopped == [], "a dry run stopped a session"
    assert resp.dry_run is True


def test_dry_run_is_the_default_when_the_field_is_omitted(monkeypatch):
    """A caller that forgets `dry_run` must get a plan, not an arm. This is the whole
    reason the default lives on the model rather than in the route."""
    assert AgentKillSwitchRequest(reason="omitted the flag").dry_run is True


def test_a_disarm_dry_run_also_issues_no_iam_call(monkeypatch):
    svc, iam, _c, _d = _svc(monkeypatch)
    svc.disarm("agentcore-demo-abc123", dry_run=True)
    assert [c for c, _ in iam.calls if c == "delete_role_policy"] == []


# ===========================================================================
# 2. A dry run never claims to have done anything
# ===========================================================================

def test_a_dry_run_never_reports_armed_or_applied(monkeypatch):
    """`armed` and APPLIED are the two things a UI renders as "this agent is contained".
    Neither may appear on a plan."""
    svc, _i, _c, _d = _svc(monkeypatch)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(
            reason="planning only", runtime_session_ids=["sess-1", "sess-2"]
        ),
    )

    assert resp.armed is False
    assert LimbOutcome.APPLIED not in [l.outcome for l in resp.limbs]
    assert _limb(resp, KillSwitchLimb.ACCESS_REVOCATION).outcome == LimbOutcome.PLANNED
    assert _limb(resp, KillSwitchLimb.SESSION_TERMINATION).outcome == LimbOutcome.PLANNED
    assert resp.note and "DRY RUN" in resp.note


def test_a_live_arm_whose_every_limb_failed_is_not_armed(monkeypatch):
    """`armed=True` must mean something was actually applied. An arm that failed on every
    limb leaves the agent running, and reporting it as armed is the worst outcome here."""
    svc, _i, _c, _d = _svc(monkeypatch, iam=FakeIam(raise_code="AccessDenied"))

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="live attempt that is denied", dry_run=False),
    )

    assert resp.armed is False
    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.FAILED
    assert rev.error_code == "AccessDenied"
    assert "NOT contained" in rev.detail


# ===========================================================================
# 3. A live arm does exactly one thing, and it is reversible
# ===========================================================================

def test_a_live_arm_attaches_a_deny_policy_to_the_execution_role(monkeypatch):
    svc, iam, _c, _d = _svc(monkeypatch)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="contain a misbehaving agent", dry_run=False),
    )

    assert resp.armed is True
    put = [kw for c, kw in iam.calls if c == "put_role_policy"]
    assert len(put) == 1, "exactly one role should be touched"
    assert put[0]["RoleName"] == "AgentCoreRuntime-test"
    assert put[0]["PolicyName"] == KILLSWITCH_POLICY_NAME

    doc = json.loads(put[0]["PolicyDocument"])
    stmt = doc["Statement"][0]
    assert stmt["Effect"] == "Deny", "an Allow here would be the opposite of a kill switch"
    assert "bedrock:InvokeModel" in stmt["Action"]
    assert "bedrock-agentcore:*" in stmt["Action"]
    # Deliberately absent: denying these can strand the role and break recovery.
    flat = " ".join(stmt["Action"])
    assert "iam:" not in flat and "sts:" not in flat


def test_disarm_treats_an_already_absent_policy_as_success(monkeypatch):
    """NoSuchEntity means the desired end state already holds. Reporting it as a failure
    pushes an operator into retrying a no-op mid-incident."""
    svc, _i, _c, _d = _svc(monkeypatch, iam=FakeIam(raise_code="NoSuchEntity"))

    resp = svc.disarm("agentcore-demo-abc123", dry_run=False)

    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.APPLIED
    assert rev.error_code is None
    assert "already absent" in rev.detail


# ===========================================================================
# 4. Unknown state is never reported as safe
# ===========================================================================

def test_an_unreadable_role_reports_armed_none_not_false(monkeypatch):
    """The single most important assertion in this file. armed=False is a statement that
    the agent is NOT contained-by-us and is free to act; armed=None says nobody could
    check. An IAM denial must produce the second."""
    svc, _i, _c, _d = _svc(monkeypatch, iam=FakeIam(raise_code="AccessDenied"))

    state = svc.state("agentcore-demo-abc123")

    assert state.armed is None, "an unreadable role must not read as 'not armed'"
    assert state.live is False
    assert state.note and "UNKNOWN, not false" in state.note


def test_an_unresolvable_agent_reports_armed_none(monkeypatch):
    svc, _i, _c, _d = _svc(
        monkeypatch, control=FakeAgentCoreControl(raise_code="ResourceNotFoundException")
    )
    state = svc.state("agentcore-does-not-exist")
    assert state.armed is None
    assert state.live is False


def test_a_readable_role_reports_the_real_armed_state(monkeypatch):
    svc, _i, _c, _d = _svc(
        monkeypatch, iam=FakeIam(policy_names=[KILLSWITCH_POLICY_NAME, "Other"])
    )
    assert svc.state("agentcore-demo-abc123").armed is True

    svc2, _i2, _c2, _d2 = _svc(monkeypatch, iam=FakeIam(policy_names=["Other"]))
    s2 = svc2.state("agentcore-demo-abc123")
    assert s2.armed is False and s2.live is True


# ===========================================================================
# 5. What the platform cannot do is reported, not hidden
# ===========================================================================

def test_no_supplied_session_ids_is_skipped_and_says_why(monkeypatch):
    """SKIPPED, not APPLIED and not "0 sessions running". AWS exposes no enumeration of
    live runtime sessions, so an empty list is ignorance, not an all-clear."""
    svc, _i, _c, _d = _svc(monkeypatch)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="no session ids to hand", dry_run=False),
    )

    term = _limb(resp, KillSwitchLimb.SESSION_TERMINATION)
    assert term.outcome == LimbOutcome.SKIPPED
    assert "not a statement that no sessions are running" in term.detail.lower()


def test_the_inbound_block_limb_is_reported_unavailable(monkeypatch):
    """Always present in the response. Omitting the limb we cannot do would let a reader
    conclude the kill switch covers all three of R.4.3's requirements."""
    svc, _i, _c, _d = _svc(monkeypatch)
    resp = svc.arm("agentcore-demo-abc123", AgentKillSwitchRequest(reason="check limbs"))

    inbound = _limb(resp, KillSwitchLimb.INBOUND_BLOCK)
    assert inbound.outcome == LimbOutcome.UNAVAILABLE
    assert len(resp.limbs) == 3, "all three limbs must always be reported"


def test_supplied_sessions_are_stopped_and_counted(monkeypatch):
    svc, _i, _c, data = _svc(monkeypatch)
    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(
            reason="stop two known sessions",
            dry_run=False,
            runtime_session_ids=["s1", "s2"],
        ),
    )
    assert data.stopped == ["s1", "s2"]
    term = _limb(resp, KillSwitchLimb.SESSION_TERMINATION)
    assert term.outcome == LimbOutcome.APPLIED
    assert "Stopped 2 of 2" in term.detail
    assert "not accounted for" in term.detail


def test_a_classic_bedrock_agent_cannot_have_sessions_terminated(monkeypatch):
    """Reported UNAVAILABLE with the reason, so the operator knows access revocation is
    the whole containment story for classic agents."""
    svc = GovernAgentKillSwitchService(region="us-east-1")
    monkeypatch.setattr(svc, "_iam", lambda: FakeIam())
    monkeypatch.setattr(
        svc, "_agentcore_control",
        lambda region=None: FakeAgentCoreControl(raise_code="ResourceNotFoundException"),
    )

    class FakeBedrockAgent:
        def get_agent(self, **kw):
            return {"agent": {
                "agentResourceRoleArn": _ROLE_ARN, "agentName": "classic"
            }}

    monkeypatch.setattr(svc, "_bedrock_agent", lambda region=None: FakeBedrockAgent())

    resp = svc.arm("bedrock-ABC123", AgentKillSwitchRequest(reason="classic agent plan"))

    assert resp.platform == "bedrock-agent"
    term = _limb(resp, KillSwitchLimb.SESSION_TERMINATION)
    assert term.outcome == LimbOutcome.UNAVAILABLE
    assert "classic" in term.detail.lower()


# ===========================================================================
# 6. Role-name derivation refuses to guess
# ===========================================================================

@pytest.mark.parametrize("arn,expected", [
    ("arn:aws:iam::111122223333:role/Simple", "Simple"),
    ("arn:aws:iam::111122223333:role/with/a/path/Name", "Name"),
    ("", None),
    ("not-an-arn", None),
    ("arn:aws:iam::111122223333:user/NotARole", None),
])
def test_role_name_derivation(arn, expected):
    """PutRolePolicy takes a NAME, and a role in a path has the path in its ARN. A
    malformed value returns None so the caller reports UNAVAILABLE - arming the wrong
    role is worse than not arming."""
    assert _role_name_from_arn(arn) == expected


# ===========================================================================
# 7. No response leaks an account id or a full ARN
# ===========================================================================

@pytest.mark.parametrize("dry_run", [True, False])
def test_no_arm_response_leaks_an_account_id_or_full_arn(monkeypatch, dry_run):
    """The repo's masking rule covers API RESPONSES, not just committed files, and an
    execution-role ARN carries the account id. The first live run of this endpoint
    returned the full role ARN including the account; this pins the fix.
    """
    svc, _i, _c, _d = _svc(monkeypatch)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(
            reason="masking check", dry_run=dry_run, runtime_session_ids=["s1"]
        ),
    )

    blob = resp.model_dump_json()
    assert "111122223333" not in blob, "an account id reached the response"
    assert "arn:aws:iam::" not in blob, "a full IAM ARN reached the response"
    assert "arn:aws:bedrock-agentcore:" not in blob, "a full runtime ARN reached the response"
    # The useful part survives - masking must not make the response useless.
    assert "AgentCoreRuntime-test" in blob


def test_the_state_response_does_not_leak_the_role_arn(monkeypatch):
    svc, _i, _c, _d = _svc(monkeypatch, iam=FakeIam(policy_names=[]))
    blob = svc.state("agentcore-demo-abc123").model_dump_json()
    assert "111122223333" not in blob
    assert "arn:aws:iam::" not in blob


def test_a_reason_is_mandatory_and_non_trivial():
    """The audit record HKMA R.4's 'auditable records' expects. An optional reason field
    produces an audit trail of blanks."""
    with pytest.raises(Exception):
        AgentKillSwitchRequest(reason="")
    with pytest.raises(Exception):
        AgentKillSwitchRequest(reason="short")


# ─────────────── Armability probe: the resource ARN it simulates against ───────────────
#
# Regression tests for a probe that reported "the kill switch would FAIL if armed" on a
# deployment that could arm it perfectly well. The probe built its resource ARN with
# `sim_arn.rsplit(':role/', 1)[0] + ':role/*'`, which only yields a valid ARN when the
# caller is itself a role. An IAM user's ARN contains no `:role/`, so rsplit returned the
# whole string and the resource became `arn:aws:iam::<acct>:user/<name>:role/*` - matching
# nothing, hence implicitDeny.
#
# Two separate defects were in that one expression, and both are pinned here:
#   1. the malformed ARN for a non-role caller;
#   2. asking about `role/*` at all, which asks "can I write to ANY role in the account?"
#      A correctly scoped grant answers no, so the only way to make the probe green was to
#      widen iam:PutRolePolicy onto every role - the opposite of the intent.
from services.govern_agent_killswitch_service import (  # noqa: E402
    _PROBE_ROLE_NAME,
    _probe_resource_arn,
    probe_agent_killswitch_armable,
)

_ACCT = "123456789012"


def test_probe_resource_arn_is_wellformed_for_an_iam_user_caller():
    """The case that produced the false negative."""
    got = _probe_resource_arn(f"arn:aws:iam::{_ACCT}:user/some-operator")
    assert got == f"arn:aws:iam::{_ACCT}:role/{_PROBE_ROLE_NAME}"
    # The old bug's signature: the caller's own principal path leaking into the resource.
    assert ":user/" not in got
    assert got.count(":role/") == 1


def test_probe_resource_arn_is_wellformed_for_a_role_caller():
    """The case that always worked must keep working."""
    got = _probe_resource_arn(f"arn:aws:iam::{_ACCT}:role/ava-ecs-task-role")
    assert got == f"arn:aws:iam::{_ACCT}:role/{_PROBE_ROLE_NAME}"


def test_probe_never_simulates_against_a_role_wildcard():
    """A scoped grant must be able to pass the probe.

    Simulating `role/*` asks whether the caller may write an inline policy onto every
    role in the account. A kill-switch grant scoped to agent execution roles correctly
    answers no, so a wildcard here makes a well-configured deployment look broken.
    """
    for caller in (
        f"arn:aws:iam::{_ACCT}:user/some-operator",
        f"arn:aws:iam::{_ACCT}:role/ava-ecs-task-role",
    ):
        assert not _probe_resource_arn(caller).endswith(":role/*")


def test_probe_resource_arn_declines_rather_than_guessing():
    """No account id means UNKNOWN, not a fabricated ARN."""
    assert _probe_resource_arn("not-an-arn") is None
    assert _probe_resource_arn("arn:aws:iam:::user/no-account") is None


# ═══════════════════════════════════════════════════════════════════════════════
# 8. THE EXPECTED-ROLE RACE
#
# `arm()` resolved the agent's execution role and then mutated that role, and the two
# steps are not atomic. An UpdateAgentRuntime in between repoints the agent, so the Deny
# lands on a role that is no longer the agent's: containment is reported where none
# exists, and whatever else occupies the stale role is denied instead. On this estate one
# role carries thirteen agents, ten of them governed, so the wrong role is not a near
# miss.
#
# Every test below asserts the SAME two things, because either alone is insufficient:
#   - the limb is FAILED and says why, naming both roles;
#   - put_role_policy / delete_role_policy was NEVER called.
# A refusal that still wrote would pass the first assertion on its own.
# ═══════════════════════════════════════════════════════════════════════════════

_OTHER_ROLE_ARN = "arn:aws:iam::111122223333:role/AgentCoreRuntime-SOMEONE-ELSE"


class SequencedControl:
    """`get_agent_runtime` returns a different role on the second call — the race itself.

    `raise_on` makes the Nth call fail instead, which is the "cannot determine" path:
    the role is neither confirmed nor refuted.
    """

    def __init__(self, role_arns, raise_on=None):
        self._role_arns = list(role_arns)
        self._raise_on = raise_on
        self.calls = 0

    def get_agent_runtime(self, **kw):
        self.calls += 1
        if self._raise_on == self.calls:
            raise ClientError({"Error": {"Code": "ThrottlingException"}}, "GetAgentRuntime")
        idx = min(self.calls - 1, len(self._role_arns) - 1)
        return {
            "roleArn": self._role_arns[idx],
            "agentRuntimeName": "demo",
            "agentRuntimeArn": _RUNTIME_ARN,
        }


def _mutations(iam):
    return [c for c, _ in iam.calls if c in ("put_role_policy", "delete_role_policy")]


def test_a_live_arm_refuses_when_the_role_changed_under_the_plan(monkeypatch):
    """THE RACE. The agent resolves to role A, is repointed to role B, and the write must
    not happen: arming A would report containment the agent does not have, and A may now
    carry only other agents."""
    control = SequencedControl([_ROLE_ARN, _OTHER_ROLE_ARN])
    svc, iam, _c, _d = _svc(monkeypatch, control=control)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="arming during a redeploy", dry_run=False),
    )

    assert _mutations(iam) == [], "the write happened despite the role having moved"
    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.FAILED
    assert rev.error_code == "ExpectedRoleMismatch"
    assert resp.armed is False
    # Both roles named, so an operator can see what moved where.
    assert "AgentCoreRuntime-test" in rev.detail
    assert "AgentCoreRuntime-SOMEONE-ELSE" in rev.detail
    assert "NOTHING WAS ARMED" in rev.detail
    assert control.calls == 2, "the live path must re-resolve exactly once before writing"


def test_a_live_arm_refuses_when_the_role_cannot_be_reconfirmed(monkeypatch):
    """CANNOT DETERMINE is a refusal, not a write. A role that cannot be re-read cannot be
    shown to still be this agent's, and 'unknown' resolving to 'write anyway' is how a
    Deny lands on thirteen unrelated agents."""
    control = SequencedControl([_ROLE_ARN], raise_on=2)
    svc, iam, _c, _d = _svc(monkeypatch, control=control)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="arming while IAM throttles", dry_run=False),
    )

    assert _mutations(iam) == []
    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.FAILED
    assert rev.error_code == "ThrottlingException"
    assert "could not be re-confirmed" in rev.detail
    assert "NOTHING WAS ARMED" in rev.detail
    assert resp.armed is False


def test_an_unchanged_role_still_arms(monkeypatch):
    """The guard must not break the thing it guards. Same role on both reads -> write."""
    control = SequencedControl([_ROLE_ARN, _ROLE_ARN])
    svc, iam, _c, _d = _svc(monkeypatch, control=control)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="normal containment", dry_run=False),
    )

    assert [c for c, _ in iam.calls if c == "put_role_policy"] != []
    assert resp.armed is True
    assert _limb(resp, KillSwitchLimb.ACCESS_REVOCATION).outcome == LimbOutcome.APPLIED


def test_a_dry_run_does_not_pay_for_the_guard(monkeypatch):
    """A plan writes nothing, so there is no window to protect. Making the safe path cost
    an extra AWS call during an incident would be the wrong trade — and the plan says the
    live run will re-confirm, so the promise is visible before anyone approves it."""
    control = SequencedControl([_ROLE_ARN, _OTHER_ROLE_ARN])
    svc, _i, _c, _d = _svc(monkeypatch, control=control)

    resp = svc.arm("agentcore-demo-abc123", AgentKillSwitchRequest(reason="just planning"))

    assert control.calls == 1, "a dry run re-resolved the role"
    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.PLANNED
    assert "re-reads this agent's execution role immediately before writing" in rev.detail


def test_a_live_disarm_refuses_when_the_role_changed(monkeypatch):
    """Disarm carries the same guard, and the reason is sharper than arm's: deleting the
    deny from a role the agent has LEFT releases every other occupant of that role while
    reporting success for an agent that is still denied through its new role. Arming the
    wrong role is loud; un-denying the wrong role is silent."""
    control = SequencedControl([_ROLE_ARN, _OTHER_ROLE_ARN])
    svc, iam, _c, _d = _svc(monkeypatch, control=control)

    resp = svc.disarm("agentcore-demo-abc123", dry_run=False)

    assert _mutations(iam) == [], "the deny was removed from a role that moved"
    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.FAILED
    assert rev.error_code == "ExpectedRoleMismatch"
    assert rev.aws_api == "iam:DeleteRolePolicy"
    assert "NOTHING WAS REMOVED" in rev.detail


def test_a_live_disarm_refuses_when_the_role_cannot_be_reconfirmed(monkeypatch):
    svc, iam, _c, _d = _svc(monkeypatch, control=SequencedControl([_ROLE_ARN], raise_on=2))
    resp = svc.disarm("agentcore-demo-abc123", dry_run=False)
    assert _mutations(iam) == []
    assert _limb(resp, KillSwitchLimb.ACCESS_REVOCATION).error_code == "ThrottlingException"


# ─────────── The caller's own expectation, checked BEFORE anything is planned ───────────
#
# `expected_role` is for callers that analysed a role earlier and are acting on that
# analysis: the inventory gate proves EXCLUSIVITY for one role before arming, and the
# fleet controls build a blast radius for one role. Both used to compare afterwards,
# which can only report a divergence that has already been written.

@pytest.mark.parametrize("dry_run", [True, False])
def test_a_stated_role_that_is_not_the_agents_role_is_refused(monkeypatch, dry_run):
    """Refused on a DRY RUN too: the plan is what an operator approves, and a plan built
    on a role the agent does not have is the wrong plan."""
    svc, iam, _c, _d = _svc(monkeypatch)

    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="acting on a stale analysis", dry_run=dry_run),
        expected_role=_OTHER_ROLE_ARN,
    )

    assert _mutations(iam) == []
    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.FAILED
    assert rev.error_code == "ExpectedRoleMismatch"
    assert "AgentCoreRuntime-SOMEONE-ELSE" in rev.detail   # what the caller believed
    assert "AgentCoreRuntime-test" in rev.detail           # what is actually there
    assert resp.armed is False


@pytest.mark.parametrize("stated", [
    _ROLE_ARN,                        # a full ARN
    "AgentCoreRuntime-test",          # the mask_arn tail this API hands back
    "agentcoreruntime-test",          # IAM entity names are unique without regard to case
    "some/path/AgentCoreRuntime-test",  # a path-form role
])
def test_a_correctly_stated_role_does_not_block_the_arm(monkeypatch, stated):
    """Every form a caller plausibly holds must be accepted, or the guard becomes a
    reason not to pass it."""
    svc, iam, _c, _d = _svc(monkeypatch)
    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="stating the role correctly", dry_run=False),
        expected_role=stated,
    )
    assert resp.armed is True
    assert [c for c, _ in iam.calls if c == "put_role_policy"] != []


@pytest.mark.parametrize("unusable", [
    f"arn:aws:iam::{_ACCT}:user/not-a-role",   # a principal that is not a role
    "   ",                                      # whitespace
    "has a space",                               # no role name may contain one
    f"arn:aws:iam::{_ACCT}:role/Else\nAGENT KILL SWITCH ARMED: forged",  # injected text
])
def test_an_unusable_expected_role_is_refused_not_ignored(monkeypatch, unusable):
    """Silently dropping an unparseable guard hands back the race the guard exists to
    close, so the call refuses instead. A value that reduces to something no IAM role
    could be called is rejected rather than compared - a guard that accepts garbage can
    match by accident."""
    svc, iam, _c, _d = _svc(monkeypatch)
    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="passing an unusable role", dry_run=False),
        expected_role=unusable,
    )
    assert _mutations(iam) == []
    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.FAILED
    assert rev.error_code == "ExpectedRoleUnusable"
    assert "\n" not in rev.detail, "a newline in caller input reached a log-bound string"


def test_a_mismatch_refusal_leaks_neither_account_id_nor_a_full_arn(monkeypatch):
    """The masking rule covers responses AND logs, and an execution-role ARN carries the
    account id — including the one the CALLER supplied."""
    svc, _i, _c, _d = _svc(monkeypatch)
    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="masking the mismatch message", dry_run=False),
        expected_role=f"arn:aws:iam::{_ACCT}:role/SomewhereElse",
    )

    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.error_code == "ExpectedRoleMismatch"
    blob = resp.model_dump_json()
    assert _ACCT not in blob and "111122223333" not in blob
    assert "arn:aws:iam::" not in blob
    # Masking must not make the refusal unactionable: both role names survive.
    assert "SomewhereElse" in rev.detail and "AgentCoreRuntime-test" in rev.detail


def test_the_route_treats_an_empty_expected_role_as_not_supplied(monkeypatch):
    """`?expected_role=` arrives as "" and is a client serialising undefined, not an
    operator stating a role. The service stays strict about every non-None value; the
    HTTP-shaped ambiguity is resolved at the route, so an empty query string cannot
    refuse an arm during an incident."""
    from api.routes.govern_agent_killswitch import _expected_role_param

    assert _expected_role_param("") is None
    assert _expected_role_param("   ") is None
    assert _expected_role_param(None) is None
    assert _expected_role_param("AgentCoreRuntime-test") == "AgentCoreRuntime-test"


def test_an_expectation_that_cannot_be_checked_is_still_a_refusal(monkeypatch):
    """Unverifiable is not the same finding as mismatched, and neither is a licence to
    write. The error code carries the AWS reason so a reviewer can tell them apart."""
    svc, iam, _c, _d = _svc(
        monkeypatch, control=FakeAgentCoreControl(raise_code="ThrottlingException")
    )
    resp = svc.arm(
        "agentcore-demo-abc123",
        AgentKillSwitchRequest(reason="stating a role while AWS throttles", dry_run=False),
        expected_role="AgentCoreRuntime-test",
    )
    assert _mutations(iam) == []
    rev = _limb(resp, KillSwitchLimb.ACCESS_REVOCATION)
    assert rev.outcome == LimbOutcome.FAILED
    assert rev.error_code == "ThrottlingException"
    assert "could not be checked" in rev.detail


# ═══════════════════════════════════════════════════════════════════════════════
# 9. THE ARMABILITY PROBE, WIDENED TO THE FLEET'S REAL ROLES
#
# It used to simulate against ONE SYNTHETIC role name,
# `AmazonBedrockAgentCoreSDKRuntime-killswitch-probe`, and report the answer as "the agent
# kill switch can be armed". Measured 2026-10-23 on the reference account: of 15 distinct
# execution roles behind 31 AgentCore runtimes, SEVEN are outside that name family — six
# CloudFormation-named `AgentCore-*-ApplicationAgent*` roles and one
# `AmazonBedrockAgentCoreHarnessDefaultServiceRole-*`. For those agents the verdict was
# about a role name nothing uses.
#
# The role names below are the real shapes from that measurement.
# ═══════════════════════════════════════════════════════════════════════════════
from services.govern_agent_killswitch_service import (  # noqa: E402
    ROLE_CLASS_DEDICATED,
    ROLE_CLASS_DEFAULT_SERVICE,
    RoleArmability,
    classify_execution_role,
    probe_fleet_killswitch_armability,
)
from core import ttl_cache  # noqa: E402

_SDK_ROLE = f"arn:aws:iam::{_ACCT}:role/AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0"
_CFN_ROLE = f"arn:aws:iam::{_ACCT}:role/AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob"
_HARNESS_DEFAULT_ROLE = (
    f"arn:aws:iam::{_ACCT}:role/AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn"
)
_SERVICE_LINKED_ROLE = (
    f"arn:aws:iam::{_ACCT}:role/aws-service-role/bedrock.amazonaws.com/AWSServiceRoleForBedrock"
)


@pytest.mark.parametrize("arn,expected", [
    (_SDK_ROLE, ROLE_CLASS_DEDICATED),
    (_CFN_ROLE, ROLE_CLASS_DEDICATED),
    (_HARNESS_DEFAULT_ROLE, ROLE_CLASS_DEFAULT_SERVICE),
    (_SERVICE_LINKED_ROLE, ROLE_CLASS_DEFAULT_SERVICE),
])
def test_role_classification(arn, expected):
    assert classify_execution_role(arn) == expected


class FakeSts:
    def __init__(self, arn=f"arn:aws:iam::{_ACCT}:role/ava-backend", raise_code=None):
        self._arn = arn
        self._raise_code = raise_code

    def get_caller_identity(self):
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "GetCallerIdentity")
        return {"Arn": self._arn, "Account": _ACCT}


class ProbeIam:
    """Simulates per-role decisions and RECORDS EVERY CALL.

    The recording is the point of one test below: the probe must never derive a verdict
    from a role's existence, so `get_role` must never be reached.
    """

    def __init__(self, decisions=None, default="allowed", raise_for=()):
        self.decisions = decisions or {}
        self.default = default
        self.raise_for = set(raise_for)
        self.calls: list[tuple] = []

    def simulate_principal_policy(self, **kw):
        role = kw["ResourceArns"][0].rsplit("/", 1)[-1]
        self.calls.append(("simulate_principal_policy", role))
        if role in self.raise_for:
            raise ClientError(
                {"Error": {"Code": "AccessDenied"}}, "SimulatePrincipalPolicy"
            )
        return {"EvaluationResults": [{
            "EvalDecision": self.decisions.get(role, self.default),
            "EvalActionName": "iam:PutRolePolicy",
        }]}

    def get_role(self, **kw):
        self.calls.append(("get_role", kw.get("RoleName")))
        return {"Role": {"Arn": "irrelevant"}}


class ProbeAgentCore:
    def __init__(self, runtimes, raise_code=None):
        self._runtimes = runtimes                 # {runtime_id: role_arn or None}
        self._raise_code = raise_code

    def list_agent_runtimes(self, **kw):
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "ListAgentRuntimes")
        return {"agentRuntimes": [{"agentRuntimeId": i} for i in self._runtimes]}

    def get_agent_runtime(self, **kw):
        role = self._runtimes.get(kw["agentRuntimeId"])
        if role is None:
            raise ClientError({"Error": {"Code": "ResourceNotFoundException"}}, "GetAgentRuntime")
        return {"roleArn": role, "agentRuntimeName": kw["agentRuntimeId"]}


class ProbeBedrockAgent:
    def __init__(self, agents=None, raise_code=None):
        self._agents = agents or {}
        self._raise_code = raise_code

    def list_agents(self, **kw):
        if self._raise_code:
            raise ClientError({"Error": {"Code": self._raise_code}}, "ListAgents")
        return {"agentSummaries": [{"agentId": i} for i in self._agents]}

    def get_agent(self, **kw):
        role = self._agents.get(kw["agentId"])
        if role is None:
            raise ClientError({"Error": {"Code": "ResourceNotFoundException"}}, "GetAgent")
        return {"agent": {"agentResourceRoleArn": role, "agentName": kw["agentId"]}}


def _probe_boto3(
    monkeypatch, *, sts=None, iam=None, agentcore=None, classic=None, clear_cache=True
):
    """Route every boto3 client the probe builds to a fake. No AWS call leaves the test."""
    import services.govern_agent_killswitch_service as mod

    sts = sts or FakeSts()
    iam = iam or ProbeIam()
    agentcore = agentcore if agentcore is not None else ProbeAgentCore({})
    classic = classic if classic is not None else ProbeBedrockAgent({})
    table = {
        "sts": sts,
        "iam": iam,
        "bedrock-agentcore-control": agentcore,
        "bedrock-agent": classic,
        "bedrock-agentcore": object(),
    }

    def _client(name, region=None, **kw):
        if name not in table:
            raise AssertionError(f"the probe built an unexpected client: {name}")
        return table[name]

    # Patched on `core.aws_clients`, not on `boto3`, because the service builds its clients
    # through the scoped-role factory now. `region` is a POSITIONAL parameter there, which
    # is why the fake accepts it positionally rather than in **kw.
    monkeypatch.setattr(mod.aws_clients, "client", _client)
    if clear_cache:
        ttl_cache.invalidate_prefix("killswitch:armability:")
    return iam


def _state_of(result, role_name_fragment):
    return next(r.state for r in result.roles if role_name_fragment in r.role)


def test_the_probe_simulates_every_real_role_whatever_its_name(monkeypatch):
    """The widening. All three families are probed against their OWN ARN — the
    CloudFormation-named role used to get a verdict derived from a role name nothing
    uses."""
    iam = _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({
        "sdk-1": _SDK_ROLE, "sdk-2": _SDK_ROLE, "cfn-1": _CFN_ROLE,
    }))

    result = probe_fleet_killswitch_armability(region="us-east-1")

    probed = {r for c, r in iam.calls if c == "simulate_principal_policy"}
    assert probed == {
        "AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0",
        "AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob",
    }, "a real resolved role was not simulated against its own ARN"
    assert result.roles_discovered == 2, "two distinct roles behind three agents"
    assert result.agents_discovered == 3
    assert result.armable is True
    assert result.live is True
    # The measured/attempted count travels with the verdict.
    assert f"Probed {result.roles_probed} of {result.roles_discovered}" in result.detail


def test_a_default_service_role_is_its_own_state_and_is_not_armable(monkeypatch):
    """THE HONESTY REQUIREMENT. `iam:PutRolePolicy` is ALLOWED on the harness default
    service role here, and the probe still must not call it armable: AWS hands the same
    role to any future harness agent and it can be shared with AWS-managed behaviour
    outside this fleet, so the Deny is a trap for a later deployment rather than a
    contained action."""
    _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({
        "harness-1": _HARNESS_DEFAULT_ROLE,
    }))

    result = probe_fleet_killswitch_armability(region="us-east-1")

    state = _state_of(result, "HarnessDefaultServiceRole")
    assert state is RoleArmability.ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE
    assert state is not RoleArmability.PROVEN_ARMABLE
    # Visible, not folded away.
    assert result.count(RoleArmability.PROVEN_ARMABLE) == 0
    assert result.count(RoleArmability.ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE) == 1
    # And it must not become a reassuring boolean in either direction: True would promise
    # per-agent containment that does not exist, False would send an operator to grant a
    # permission that is not missing.
    assert result.armable is None
    assert "DEFAULT SERVICE ROLE" in result.detail


def test_a_default_service_role_does_not_dilute_a_dedicated_verdict(monkeypatch):
    """The mixed case, which is the real estate: the dedicated roles are armable and the
    one default service role is reported separately, with its agent count."""
    _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({
        "sdk-1": _SDK_ROLE, "cfn-1": _CFN_ROLE, "harness-1": _HARNESS_DEFAULT_ROLE,
    }))

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert result.armable is True
    assert result.count(RoleArmability.PROVEN_ARMABLE) == 2
    assert result.agents_in(RoleArmability.ARMABLE_ONLY_VIA_DEFAULT_SERVICE_ROLE) == 1
    assert "armable ONLY by mutating an AWS DEFAULT SERVICE ROLE" in result.detail


def test_a_proven_denial_is_false_and_names_the_agents_it_cannot_contain(monkeypatch):
    """One dedicated role that cannot be armed is the finding, even when the others pass:
    there exists an agent this deployment could not stop."""
    _probe_boto3(
        monkeypatch,
        iam=ProbeIam(decisions={
            "AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob": "implicitDeny",
        }),
        agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE, "cfn-1": _CFN_ROLE, "cfn-2": _CFN_ROLE}),
    )

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert _state_of(result, "ApplicationAgentSoctriage") is RoleArmability.PROVEN_NOT_ARMABLE
    assert result.armable is False
    assert "carrying 2 agent(s) this deployment could not contain" in result.detail
    assert "do NOT grant it on role/*" in result.detail


def test_a_simulation_that_cannot_run_is_undetermined_not_not_armable(monkeypatch):
    """CANNOT DETERMINE, with the reason. A missing simulate grant is a different finding
    from a missing PutRolePolicy grant, and reporting the first as the second understates
    readiness exactly as confidently as the old probe overstated it."""
    _probe_boto3(
        monkeypatch,
        iam=ProbeIam(raise_for={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0"}),
        agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE}),
    )

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert _state_of(result, "SDKRuntime") is RoleArmability.UNDETERMINED
    assert result.armable is None
    assert result.roles_probed == 0
    assert result.live is False, "live must not be true when nothing was measured"
    assert "UNDETERMINED - not false" in result.detail
    assert "AccessDenied" in result.detail


def test_partial_coverage_is_not_coverage(monkeypatch):
    """One role proven armable and one undetermined is UNKNOWN, not True. Extrapolating
    the probed roles onto the unprobed ones is how a fleet verdict becomes a guess."""
    _probe_boto3(
        monkeypatch,
        iam=ProbeIam(raise_for={"AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob"}),
        agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE, "cfn-1": _CFN_ROLE}),
    )

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert result.count(RoleArmability.PROVEN_ARMABLE) == 1
    assert result.count(RoleArmability.UNDETERMINED) == 1
    assert result.armable is None
    assert result.live is True, "live is a floor - one role WAS measured"
    assert result.roles_probed == 1 and result.roles_discovered == 2


def test_roles_the_probe_never_reached_are_not_extrapolated_over(monkeypatch):
    """A fleet larger than the per-probe cap must not get a verdict from the subset that
    fitted. The roles it did probe all pass here, and the fleet answer is still UNKNOWN,
    with the denominator naming the gap."""
    _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({
        "sdk-1": _SDK_ROLE, "sdk-2": _SDK_ROLE, "cfn-1": _CFN_ROLE,
        "harness-1": _HARNESS_DEFAULT_ROLE,
    }))

    result = probe_fleet_killswitch_armability(region="us-east-1", max_roles=1)

    assert result.roles_discovered == 3
    assert len(result.roles) == 1
    assert result.count(RoleArmability.PROVEN_NOT_ARMABLE) == 0
    assert result.armable is None, "a subset verdict was extrapolated onto the fleet"
    assert "Probed 1 of 3 distinct execution role(s)" in result.detail
    assert "2 were never reached" in result.detail
    assert "beyond the per-probe cap" in result.note
    # Biggest blast radius first: the role carrying the most agents is the one probed.
    assert "SDKRuntime" in result.roles[0].role


def test_a_proven_denial_outranks_incomplete_coverage(monkeypatch):
    """False, not UNKNOWN: an agent that provably cannot be contained is a finding on its
    own, and burying it under "coverage incomplete" would lose it."""
    _probe_boto3(
        monkeypatch,
        iam=ProbeIam(default="implicitDeny"),
        agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE, "cfn-1": _CFN_ROLE}),
    )
    result = probe_fleet_killswitch_armability(region="us-east-1", max_roles=1)
    assert result.armable is False


def test_existence_is_never_used_as_evidence_of_capability(monkeypatch):
    """AWS documents that you can simulate a resource that does not exist, so a passing
    simulation is no proof the role is there — and a role being there is no proof the
    caller may write to it. Neither direction may feed a verdict, so iam:GetRole is never
    called."""
    iam = _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE}))

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert [c for c, _ in iam.calls if c == "get_role"] == [], (
        "the probe read a role's existence; existence is not capability"
    )
    assert result.roles[0].eval_decision == "allowed", "the verdict came from a simulation"


def test_an_agent_with_no_readable_role_is_excluded_not_counted(monkeypatch):
    """An unmeasured input is EXCLUDED, never defaulted and never zeroed. The agent is
    counted in its own field so the gap is visible, and it is not counted as a role that
    is armable or not armable."""
    _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({
        "sdk-1": _SDK_ROLE, "broken-1": None, "broken-2": None,
    }))

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert result.agents_discovered == 3
    assert result.agents_role_unresolved == 2
    assert result.roles_discovered == 1
    assert "2 agent(s) had no readable execution role and are excluded" in result.detail


def test_classic_bedrock_agents_are_in_scope_of_the_probe(monkeypatch):
    """The kill switch arms classic agents too, so a probe that enumerated only AgentCore
    would be claiming fleet coverage while skipping them. Seven exist on the reference
    account."""
    iam = _probe_boto3(
        monkeypatch,
        agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE}),
        classic=ProbeBedrockAgent({"CLASSICAG01": _CFN_ROLE}),
    )

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert result.agents_discovered == 2
    assert result.roles_discovered == 2
    assert len({r for c, r in iam.calls if c == "simulate_principal_policy"}) == 2


def test_an_empty_fleet_is_a_measured_zero_and_not_a_pass(monkeypatch):
    """Nothing to arm is UNDETERMINED, not armable. A measured zero must survive as
    itself, and it must not be dressed up by the synthetic-name fallback."""
    _probe_boto3(monkeypatch)

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert result.armable is None
    assert result.live is False
    assert result.source == "unavailable", "the honest-degrade triple must agree with itself"
    assert result.agents_discovered == 0
    assert "measured zero" in result.detail
    assert "SYNTHETIC role name" in result.detail
    assert "does not change the verdict" in result.detail


def test_a_fleet_whose_every_role_is_unreadable_is_its_own_finding(monkeypatch):
    """Distinct from an empty fleet AND from a failed enumeration: the agents ARE there,
    they are excluded rather than counted as unarmable, and the count says how many."""
    _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({"broken-1": None, "broken-2": None}))

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert result.armable is None
    assert result.agents_discovered == 2 and result.agents_role_unresolved == 2
    assert "none of them had a readable execution role" in result.detail
    assert "excluded from the verdict, not counted as unarmable" in result.detail


def test_a_malformed_simulation_answer_is_undetermined_not_a_denial(monkeypatch):
    """An EvaluationResult with no EvalDecision is no evidence. Classifying it as a
    denial would be a verdict derived from a missing field."""
    class NoDecisionIam(ProbeIam):
        def simulate_principal_policy(self, **kw):
            self.calls.append(("simulate_principal_policy", kw["ResourceArns"][0]))
            return {"EvaluationResults": [{"EvalActionName": "iam:PutRolePolicy"}]}

    _probe_boto3(
        monkeypatch, iam=NoDecisionIam(), agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE})
    )

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert result.roles[0].state is RoleArmability.UNDETERMINED
    assert result.roles[0].error_code == "NoEvalDecision"
    assert result.armable is None


def test_an_unenumerable_fleet_is_unknown_not_armable(monkeypatch):
    """The honest replacement for the old behaviour. A simulation against a role NAME
    cannot say whether any agent can be contained, so a deployment that cannot list its
    own fleet gets UNKNOWN with the reason - not the reassuring pass the synthetic probe
    used to return."""
    _probe_boto3(
        monkeypatch,
        agentcore=ProbeAgentCore({}, raise_code="AccessDeniedException"),
        classic=ProbeBedrockAgent({}, raise_code="AccessDeniedException"),
    )

    result = probe_fleet_killswitch_armability(region="us-east-1")

    assert result.armable is None
    assert result.live is False
    assert "could not be enumerated" in result.detail
    assert "AccessDeniedException" in result.detail


def test_an_unknown_caller_identity_is_unknown_not_false(monkeypatch):
    _probe_boto3(monkeypatch, sts=FakeSts(raise_code="ExpiredToken"))
    result = probe_fleet_killswitch_armability(region="us-east-1")
    assert result.armable is None
    assert "UNKNOWN, not false" in result.detail


def test_the_scalar_the_posture_surfaces_consume_matches_the_fleet_verdict(monkeypatch):
    """`probe_agent_killswitch_armable` is the 2-tuple two posture services read. It must
    carry the fleet verdict and the coverage count, not a per-role one."""
    _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({
        "sdk-1": _SDK_ROLE, "harness-1": _HARNESS_DEFAULT_ROLE,
    }))

    armable, detail = probe_agent_killswitch_armable("us-east-1")

    assert armable is True
    assert "Probed 2 of 2 distinct execution role(s) across 2 agent(s)" in detail
    assert "DEFAULT SERVICE ROLE" in detail


def test_no_probe_detail_leaks_an_account_id_or_a_full_arn(monkeypatch):
    """Every one of these strings reaches a response body."""
    _probe_boto3(
        monkeypatch,
        iam=ProbeIam(decisions={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0": "implicitDeny"},
                     raise_for={"AgentCore-soctriage-defau-ApplicationAgentSoctriage-RyEakz6ObOob"}),
        agentcore=ProbeAgentCore({
            "sdk-1": _SDK_ROLE, "cfn-1": _CFN_ROLE, "harness-1": _HARNESS_DEFAULT_ROLE,
        }),
    )

    result = probe_fleet_killswitch_armability(region="us-east-1")

    blob = " ".join([result.detail, result.note] + [r.detail + r.role for r in result.roles])
    assert _ACCT not in blob, "an account id reached a probe detail"
    assert "arn:aws:iam::" not in blob, "a full IAM ARN reached a probe detail"
    assert "AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0" in blob, (
        "masking must not make the finding unactionable"
    )


def test_a_result_that_measured_nothing_is_not_cached(monkeypatch):
    """A transient AWS failure must not pin an UNKNOWN for the whole TTL.

    Note the second `_probe_boto3` does NOT clear the cache: if an unmeasured result had
    been stored, the healthy re-read below would never happen."""
    _probe_boto3(
        monkeypatch,
        iam=ProbeIam(raise_for={"AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0"}),
        agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE}),
    )
    first, _d = probe_agent_killswitch_armable("us-east-1")
    assert first is None

    _probe_boto3(
        monkeypatch, agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE}), clear_cache=False
    )
    second, _d2 = probe_agent_killswitch_armable("us-east-1")
    assert second is True

    # And a measured result IS cached, so the posture aggregators do not pay ~21s per
    # request. Third call with every client removed: a cache miss would raise.
    import services.govern_agent_killswitch_service as mod
    monkeypatch.setattr(
        mod.aws_clients, "client",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("probe was not cached")),
    )
    third, _d3 = probe_agent_killswitch_armable("us-east-1")
    assert third is True
    ttl_cache.invalidate_prefix("killswitch:armability:")


def test_the_probe_import_surface_the_posture_services_use_is_unchanged(monkeypatch):
    """Two services import this name and unpack two values. The widening must not have
    changed that shape, or both posture surfaces break on import."""
    _probe_boto3(monkeypatch, agentcore=ProbeAgentCore({"sdk-1": _SDK_ROLE}))
    out = probe_agent_killswitch_armable("us-east-1")
    assert isinstance(out, tuple) and len(out) == 2
    assert out[0] is True and isinstance(out[1], str)

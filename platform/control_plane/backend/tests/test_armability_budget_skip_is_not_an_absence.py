"""A role the probe never looked at is NOT a role that has no execution role.

THE DEFECT THIS CLOSES WAS LIVE AND PUBLISHED A FALSE STATEMENT. `_discover_fleet_roles`
resolved each agent's execution role through a worker that returned `Optional[str]`, so two
different facts came back as `None`:

  * the wall-clock budget ran out before this agent was queried at all, and
  * `GetAgentRuntime` answered and the agent genuinely has no readable role.

Both landed in one `unresolved` counter, and the fleet surface rendered:

    "55 agent(s) were listed in us-east-1 and none of them had a readable execution role,
     so there is no role to simulate against and armability is UNKNOWN."

Measured 2026-12-01: `GetAgentRuntime` returns `roleArn` on **10 of 10** sampled runtimes.
The sentence was true of the counter and false of the world. Enumeration costs ~49s on a
55-agent fleet (`ListAgentRuntimes` ~16.7s x 2 pages + `ListAgents` ~16.2s) against a budget
that was 40s, so the budget was gone before resolution began and every agent was skipped
unlooked-at.

WHY THIS IS THE REPO'S SIGNATURE DEFECT, COMMITTED INSIDE THE KILL SWITCH. Two states with
DIFFERENT REMEDIES reported as one token - a budget overrun needs the budget raised, an
absent role needs a product change. Reporting the first as the second sends the reader to
AWS to hunt for a field that is already there. The whole `UnmeasurableKind` vocabulary exists
to stop exactly this, and the service that enforces containment was doing it.

THESE TESTS DRIVE THE REAL FUNCTION WITH A FROZEN CLOCK, not a reimplementation of it. The
budget arm is otherwise only reachable by making AWS slow, which is not a test.
"""

from __future__ import annotations

from typing import Dict, List, Optional, Tuple

import pytest

import services.govern_agent_killswitch_service as ks


class _FakeControl:
    """`svc._agentcore_control(region)`. One page, no nextToken, so the loop `break`s."""

    def __init__(self, runtime_ids: List[str]):
        self._ids = runtime_ids

    def list_agent_runtimes(self, **_kw):
        return {"agentRuntimes": [{"agentRuntimeId": i} for i in self._ids]}


class _FakeBedrockAgent:
    """`svc._bedrock_agent(region)`. Empty classic fleet, which is this estate's real shape.

    Measured 2026-12-01: `bedrock-agent list-agents` returns 0 and
    `bedrock-agentcore-control list-agent-runtimes` returns 55.
    """

    def list_agents(self, **_kw):
        return {"agentSummaries": []}


class _FakeSvc:
    """Stands in for `GovernAgentKillSwitchService` as `_discover_fleet_roles` uses it.

    THE FOUR MEMBERS HERE ARE THE ONES THE FUNCTION ACTUALLY CALLS, read out of the source
    rather than guessed: `_agentcore_control`, `_bedrock_agent`, `resolve_execution_role`
    and `_error_code`. A first version of this file patched `_killswitch_service` and
    `_enumerate_fleet_agent_ids` - two names that DO NOT EXIST - with `raising=False`, so
    monkeypatch silently created unused attributes and the tests exercised the real code
    path against real AWS stubs. That is this repo's most-documented trap, and passing
    `raising=False` is what disables the alarm for it. Nothing here uses `raising=False`.

    `asked` records which agents reached `resolve_execution_role`, which is the load-bearing
    observation: a budget-skipped agent must never reach it at all.
    """

    def __init__(self, roles: Dict[str, Optional[str]], runtime_ids: List[str]):
        self._roles = roles
        self.asked: List[str] = []
        self._control = _FakeControl(runtime_ids)
        self._agent = _FakeBedrockAgent()

    def _agentcore_control(self, _region: str) -> _FakeControl:
        return self._control

    def _bedrock_agent(self, _region: str) -> _FakeBedrockAgent:
        return self._agent

    def resolve_execution_role(
        self, agent_id: str, region: str
    ) -> Tuple[Optional[str], Optional[str], Optional[str], Optional[str]]:
        self.asked.append(agent_id)
        return self._roles.get(agent_id), "agentcore", agent_id, None

    @staticmethod
    def _error_code(exc: BaseException) -> str:  # pragma: no cover - no error path here
        return type(exc).__name__


def _run(
    monkeypatch: pytest.MonkeyPatch,
    runtime_ids: List[str],
    roles_by_agent_id: Dict[str, Optional[str]],
    *,
    clock: List[float],
    deadline: float,
) -> Tuple[Dict[str, List[str]], int, int, List[str], _FakeSvc]:
    """Drive the REAL `_discover_fleet_roles` with a scripted clock and a faked service.

    `time.monotonic` is patched on the service module's own `time`, which is the attribute
    the function consults. Both patches use the default `raising=True`, so a renamed target
    fails loudly instead of quietly testing nothing.
    """
    svc = _FakeSvc(roles_by_agent_id, runtime_ids)
    ticks = list(clock)

    def _monotonic() -> float:
        # The last value repeats, so a loop longer than the script cannot IndexError.
        return ticks.pop(0) if len(ticks) > 1 else ticks[0]

    monkeypatch.setattr(ks.time, "monotonic", _monotonic)
    monkeypatch.setattr(ks, "GovernAgentKillSwitchService", lambda **_kw: svc)

    roles_out, found, unresolved, errors = ks._discover_fleet_roles("us-east-1", deadline)
    return roles_out, found, unresolved, errors, svc


def _agent_id(runtime_id: str) -> str:
    """The composite id the enumeration builds, so assertions use the real key shape."""
    return ks.fleet_agent_id("agentcore-runtime", runtime_id)


# ───────────────────────── the discriminating pair ─────────────────────────


def test_a_budget_skip_is_not_counted_as_an_unresolved_role(monkeypatch):
    """THE DEFECT. Budget exhausted before resolution: nothing is 'unresolved'.

    `unresolved` must stay 0, because no agent was asked and therefore nothing was
    MEASURED to be absent. An `unresolved` of 55 here is the false statement.
    """
    runtimes = [f"rt-{i}" for i in range(5)]
    # t=0 for both enumeration loops (so they run and `break` on no nextToken), then the
    # clock is past the deadline by the time resolution starts.
    roles_out, found, unresolved, errors, svc = _run(
        monkeypatch, runtimes,
        {_agent_id(r): "arn:role/a" for r in runtimes},
        clock=[0.0, 0.0, 100.0], deadline=50.0,
    )
    assert found == 5
    assert roles_out == {}, "nothing could be resolved, so no role may be reported"
    assert unresolved == 0, (
        "a skipped agent was counted as having no readable execution role - this is the "
        "exact collapse that published 'none of them had a readable execution role' about "
        "a fleet whose roles are readable"
    )
    assert svc.asked == [], "a budget-skipped agent must never be queried"
    assert len(errors) == 1
    assert "NOT LOOKED AT" in errors[0]
    assert "5 of 5" in errors[0]
    assert "Raise the probe budget" in errors[0]
    assert "NOT 'no readable execution role'" in errors[0]


def test_a_genuinely_unreadable_role_IS_counted_and_reports_no_budget_error(monkeypatch):
    """THE POSITIVE ARM. Without it the fix could be 'never count anything'.

    This is the discriminating case: the agent WAS asked, the answer was 'no role', and that
    is a measured absence which must still be reported as one.
    """
    a, b = _agent_id("rt-a"), _agent_id("rt-b")
    roles_out, found, unresolved, errors, svc = _run(
        monkeypatch, ["rt-a", "rt-b"], {a: "arn:role/a", b: None},
        clock=[0.0], deadline=9999.0,
    )
    assert found == 2
    assert roles_out == {"arn:role/a": [a]}
    assert unresolved == 1, "a measured absence must still count as unresolved"
    assert sorted(svc.asked) == sorted([a, b]), "both agents must be queried"
    assert errors == [], "no budget error when the budget was not exhausted"


def test_the_two_states_are_reported_differently_in_the_same_run(monkeypatch):
    """The mixed case, which is the one a real overrun produces.

    Some agents are asked and answer; then the clock passes the deadline and the rest are
    skipped. Both counts must be non-zero and distinguishable, because an operator needs to
    know that part of the fleet was measured absent and part was never looked at.
    """
    a1, a2 = _agent_id("rt-1"), _agent_id("rt-2")
    # Two enumeration ticks at t=0, then a1 asked (t=1), a2 asked (t=2) with no role, then
    # the clock jumps past the deadline so the remaining two are skipped unlooked-at.
    # `_ARMABILITY_WORKERS` is forced to 1 so the scripted clock maps to a deterministic
    # order; with 8 workers the pool would interleave and the skip count would be racy.
    monkeypatch.setattr(ks, "_ARMABILITY_WORKERS", 1)
    roles_out, found, unresolved, errors, svc = _run(
        monkeypatch, ["rt-1", "rt-2", "rt-3", "rt-4"],
        {a1: "arn:role/x", a2: None},
        clock=[0.0, 0.0, 1.0, 2.0, 500.0], deadline=100.0,
    )
    assert found == 4
    assert roles_out == {"arn:role/x": [a1]}
    assert unresolved == 1, "the second agent was asked and had no role - a measured absence"
    assert len(svc.asked) == 2, "only the agents reached before the deadline are queried"
    assert len(errors) == 1 and "2 of 4" in errors[0], (
        "the error must state how many were skipped, not merely that some were"
    )


# ───────────────────── the constants that made it impossible ─────────────────────


def test_the_budget_clears_the_measured_enumeration_floor():
    """40s could NEVER have resolved a role on this estate, which is the point.

    Enumeration measured ~49s (ListAgentRuntimes ~16.7s x 2 pages + ListAgents ~16.2s), so
    any budget below that is not merely tight - it is structurally incapable, and every run
    would skip every agent. Pinned so a future tightening has to confront the floor.
    """
    assert ks._ARMABILITY_BUDGET_S >= 60.0, (
        f"budget {ks._ARMABILITY_BUDGET_S}s is at or below the ~49s enumeration floor plus "
        "resolution, so role resolution can never begin"
    )


def test_the_budget_stays_under_the_prewarmers_per_call_ceiling():
    """AND IT MUST NOT GROW WITHOUT MOVING THE CALL OFF THE REQUEST PATH.

    Two posture aggregators call this on a request path and `core/cache_prewarm.py` records a
    120s per-call ceiling, with rai-posture already ~57s cold and having hit it. A budget
    above the ceiling buys nothing - the call is abandoned before it can spend it - so this
    bound is what stops a well-meant increase turning a false statement into a timeout. A
    first revision of the fix set 180s; this test is why it is 90s.
    """
    assert ks._ARMABILITY_BUDGET_S <= 120.0, (
        f"budget {ks._ARMABILITY_BUDGET_S}s exceeds the prewarmer's 120s per-call ceiling; "
        "move the probe off the request path before raising it further"
    )


def test_the_role_cap_is_above_the_measured_fleet_size():
    """40 roles against a 55-agent fleet could truncate even with unlimited time."""
    assert ks._ARMABILITY_MAX_ROLES >= 55, (
        f"role cap {ks._ARMABILITY_MAX_ROLES} is below the 55-agent fleet measured "
        "2026-12-01, so a complete probe is impossible regardless of the budget"
    )

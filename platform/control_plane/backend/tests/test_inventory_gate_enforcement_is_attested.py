"""AVA's widest-blast-radius enforcement must leave a DURABLE record, not a log line.

WHAT WAS WRONG, measured 2026-11-12. `POST /govern/inventory-gate/enforce` writes an
inline IAM Deny (`AvaAgentKillSwitchDeny`) to the execution role of EVERY agent the
AI-inventory gate found non-compliant — the largest blast radius of any act in the
product. It had no durable record of any kind:

  * It calls `arm()` at the SERVICE layer (`govern_inventory_gate_service.py`), which
    bypasses the route-level `_record_killswitch` wrapper its per-agent sibling
    (`POST /govern/agent-killswitch/{id}/arm`) has always used.
  * `InventoryGateEnforceResponse` had no `audit` field, so nothing came back on the wire
    either.
  * Neither the route nor the service imported the control-audit service.
  * And the route's own comment asserted that its `logger.warning` *was* "the audit
    record". A log line is in-process: not durable, not queryable, and gone with the
    container — and this backend's ASGI server exited six times in a single day.

So the honest statement of the old behaviour is: AVA could apply a fleet-wide Deny and
then could not prove it had. For a control plane that is the defect, not a gap.

WHY THESE PROPERTIES AND NOT "a receipt is returned". The interesting cases are the three
where a receipt is the WRONG answer or where its absence means something specific:
  * a DRY RUN must not produce one — a receipt for a plan makes the log useless for
    answering "what was actually enforced";
  * a REFUSAL must produce one — "attempted and declined" is a different fact from
    "nobody tried", and this repo has a recorded case of an unexercised control reading as
    a satisfied one;
  * an audit write FAILURE must leave the enforcement standing and report `audit: null`,
    because re-raising would turn a bookkeeping failure into an apparent enforcement
    failure and invite a retry of an act that already succeeded.

These are route-level tests against stubs. The AWS write path itself is covered by the
kill-switch suite; what is under test here is whether the act is attested, which is a
property of this route's wiring.
"""

from __future__ import annotations

from typing import Any, Optional

import pytest

import api.routes.govern_inventory_gate as route
from models.govern_control_audit import ControlAction


class _FakeStatus:
    def __init__(self, scope_measured: Optional[int], total: Optional[int]) -> None:
        self.scope_measured = scope_measured
        self.total = total


class _FakeAgent:
    def __init__(self, agent_id: str, role_name: str, verdict: str = "WOULD_DENY") -> None:
        self.agent_id = agent_id
        self.role_name = role_name
        self.verdict = verdict


class _FakeResponse:
    """Stands in for `InventoryGateEnforceResponse` for the recorder's own unit tests."""

    def __init__(
        self,
        *,
        dry_run: bool = False,
        refused: bool = False,
        enforceable: Optional[list] = None,
        excluded: Optional[list] = None,
        roles: Optional[list] = None,
        status: Any = None,
    ) -> None:
        self.dry_run = dry_run
        self.refused = refused
        self.enforceable = enforceable if enforceable is not None else []
        self.excluded = excluded if excluded is not None else []
        self.roles_would_deny = roles if roles is not None else []
        self.counts_source = status
        self.region = "us-east-1"


# ─────────────────────── the recorder's own behaviour ───────────────────────

def _recorder():
    from services.govern_control_audit_service import GovernControlAuditService
    svc = GovernControlAuditService.__new__(GovernControlAuditService)
    captured: dict = {}

    def fake_record(**kwargs):
        captured.update(kwargs)
        return "RECEIPT"

    svc.record = fake_record  # type: ignore[method-assign]
    return svc, captured


def test_a_live_enforcement_records_one_limb_per_agent_and_names_the_aws_api() -> None:
    svc, cap = _recorder()
    resp = _FakeResponse(
        enforceable=[_FakeAgent("agentcore-a", "RoleA"), _FakeAgent("bedrock-b", "RoleB")],
        excluded=[_FakeAgent("agentcore-c", "RoleC", "EXCLUDED")],
        roles=["RoleA", "RoleB"],
        status=_FakeStatus(31, 38),
    )
    svc.record_inventory_gate_enforce(
        endpoint="POST /govern/inventory-gate/enforce", response=resp,
        principal="alice", reason="quarterly inventory gate",
    )

    assert cap["action"] is ControlAction.INVENTORY_GATE_ENFORCE
    assert cap["dry_run"] is False
    assert cap["outcome"] == "APPLIED"
    assert len(cap["limbs"]) == 2, "one limb per ENFORCEABLE agent, excluded ones are not limbs"
    assert {l.aws_api for l in cap["limbs"]} == {"iam:PutRolePolicy"}
    assert cap["execution_roles"] == ["RoleA", "RoleB"]
    # The radius is the gate's population, and `agents_requested` must include the excluded
    # ones — otherwise an operator cannot see how much of the fleet was considered.
    assert cap["blast_radius_agents"] == 2
    assert cap["blast_radius_agents_requested"] == 3
    assert cap["blast_radius_roles"] == 2


def test_an_incomplete_gate_population_is_recorded_as_incomplete() -> None:
    """31 of 38 measured is a FLOOR, and the record must say so rather than imply totality."""
    svc, cap = _recorder()
    svc.record_inventory_gate_enforce(
        endpoint="e", response=_FakeResponse(
            enforceable=[_FakeAgent("a", "R")], roles=["R"], status=_FakeStatus(31, 38),
        ),
        principal="p", reason="r",
    )
    assert cap["blast_radius_complete"] is False
    assert "31 of 38" in cap["blast_radius_note"]


def test_a_complete_population_is_recorded_as_complete() -> None:
    """The other side of the branch — without this the assertion above passes for any
    implementation that always returns False."""
    svc, cap = _recorder()
    svc.record_inventory_gate_enforce(
        endpoint="e", response=_FakeResponse(
            enforceable=[_FakeAgent("a", "R")], roles=["R"], status=_FakeStatus(38, 38),
        ),
        principal="p", reason="r",
    )
    assert cap["blast_radius_complete"] is True


def test_no_status_snapshot_means_UNKNOWN_completeness_not_false() -> None:
    """Absent is not incomplete. `None` here, never `False`."""
    svc, cap = _recorder()
    svc.record_inventory_gate_enforce(
        endpoint="e", response=_FakeResponse(enforceable=[_FakeAgent("a", "R")], roles=["R"]),
        principal="p", reason="r",
    )
    assert cap["blast_radius_complete"] is None
    assert "unknown rather than total" in cap["blast_radius_note"]


def test_a_refusal_is_recorded_as_REFUSED_and_says_no_deny_was_written() -> None:
    svc, cap = _recorder()
    svc.record_inventory_gate_enforce(
        endpoint="e", response=_FakeResponse(
            refused=True, enforceable=[_FakeAgent("a", "R")], roles=["R"],
        ),
        principal="p", reason="r",
    )
    # `refused` outranks a non-empty enforceable list: the control declined, so nothing was
    # written no matter how many agents qualified.
    assert cap["outcome"] == "REFUSED"
    assert "REFUSED" in cap["blast_radius_note"]


def test_a_dry_run_is_recorded_as_PLANNED_if_it_reaches_the_recorder_at_all() -> None:
    svc, cap = _recorder()
    svc.record_inventory_gate_enforce(
        endpoint="e", response=_FakeResponse(
            dry_run=True, enforceable=[_FakeAgent("a", "R")], roles=["R"],
        ),
        principal="p", reason="r",
    )
    assert cap["outcome"] == "PLANNED"


# ─────────────────────── the route's wiring ───────────────────────

class _StubService:
    def __init__(self, resp) -> None:
        self._resp = resp
        self.calls = 0

    def enforce(self, body, requested_by=None):  # noqa: ANN001
        self.calls += 1
        return self._resp


def _real_response(**kw):
    from models.govern_inventory_gate import InventoryGateEnforceResponse
    base = dict(dry_run=False, refused=False, enforceable=[], excluded=[],
                roles_would_deny=[], reason="a sufficient reason")
    base.update(kw)
    return InventoryGateEnforceResponse(**base)


def _request():
    class _R:
        headers: dict = {}
        state = type("S", (), {})()
    return _R()


def test_a_live_enforcement_comes_back_WITH_a_receipt(monkeypatch) -> None:
    resp = _real_response(roles_would_deny=["RoleA"])
    monkeypatch.setattr(route, "_service", lambda: _StubService(resp))
    monkeypatch.setattr(route, "_authenticated_principal", lambda r: "alice")

    recorded: dict = {}

    class _Audit:
        def record_inventory_gate_enforce(self, **kwargs):
            recorded.update(kwargs)
            return "RECEIPT"

    monkeypatch.setattr(route, "_control_audit", lambda: _Audit())

    from models.govern_inventory_gate import InventoryGateEnforceRequest
    body = InventoryGateEnforceRequest(dry_run=False, reason="a sufficient reason")
    out = route.enforce_inventory_gate(body=body, request=_request())

    assert out.audit == "RECEIPT", "a live enforcement must carry a durable receipt"
    assert recorded["principal"] == "alice", "the AUTHENTICATED principal, not a header"


def test_a_DRY_RUN_gets_no_receipt_and_never_touches_the_audit_log(monkeypatch) -> None:
    """A receipt for a plan would make the log unusable for 'what was enforced'.

    THE FIXTURE MUST SUCCEED, NOT RAISE, and the first version of this test got that
    wrong — found by mutation. It installed a `_control_audit` that raised
    `AssertionError` as a tripwire, but `_record_inventory_gate` wraps the whole recording
    in `except Exception`, and `AssertionError` IS an `Exception`. So the route swallowed
    the tripwire by design, the response came back with `audit: None` either way, and
    mutating the guard to `if True:` — recording on every dry run — SURVIVED.

    A succeeding recorder is the discriminating fixture: on the correct code it is never
    called and `audit` stays None; under the mutation it returns a receipt and `audit`
    becomes non-None. The call counter makes the failure name the cause rather than just
    the symptom.
    """
    resp = _real_response(dry_run=True)
    monkeypatch.setattr(route, "_service", lambda: _StubService(resp))
    monkeypatch.setattr(route, "_authenticated_principal", lambda r: "alice")

    calls: list[dict] = []

    class _Audit:
        def record_inventory_gate_enforce(self, **kwargs):
            calls.append(kwargs)
            return "RECEIPT"

    monkeypatch.setattr(route, "_control_audit", lambda: _Audit())

    from models.govern_inventory_gate import InventoryGateEnforceRequest
    body = InventoryGateEnforceRequest(dry_run=True, reason="a sufficient reason")
    out = route.enforce_inventory_gate(body=body, request=_request())

    assert calls == [], (
        "the audit log was written for a DRY RUN. Nothing happened, so there is nothing to "
        "attest, and a receipt for a plan makes the log unusable for answering 'what was "
        "actually enforced'."
    )
    assert out.audit is None


def test_an_audit_WRITE_FAILURE_leaves_the_enforcement_standing(monkeypatch) -> None:
    """The failure arm that matters: the Deny is already on the roles.

    Re-raising here would turn a bookkeeping failure into an apparent enforcement failure
    and invite an operator to retry an act that already succeeded. `audit: null` means
    UNATTESTED, not not-enforced — which is what the field's description says.
    """
    resp = _real_response(roles_would_deny=["RoleA", "RoleB"])
    monkeypatch.setattr(route, "_service", lambda: _StubService(resp))
    monkeypatch.setattr(route, "_authenticated_principal", lambda r: "alice")

    class _Broken:
        def record_inventory_gate_enforce(self, **kwargs):
            raise RuntimeError("dynamodb is unreachable")

    monkeypatch.setattr(route, "_control_audit", lambda: _Broken())

    from models.govern_inventory_gate import InventoryGateEnforceRequest
    body = InventoryGateEnforceRequest(dry_run=False, reason="a sufficient reason")
    # Must NOT raise.
    out = route.enforce_inventory_gate(body=body, request=_request())
    assert out.audit is None
    # And the response must still report the enforcement it performed.
    assert out.roles_would_deny == ["RoleA", "RoleB"]


def test_the_response_model_actually_carries_the_field() -> None:
    """Guards the three route tests above from passing vacuously on a typo'd attribute."""
    from models.govern_inventory_gate import InventoryGateEnforceResponse
    assert "audit" in InventoryGateEnforceResponse.model_fields
    desc = InventoryGateEnforceResponse.model_fields["audit"].description or ""
    # The distinction the failure arm depends on must be stated on the wire, not only in
    # this test file.
    assert "unattested" in desc.lower()


def test_the_control_action_enum_states_no_LIVE_prose_count() -> None:
    """Its docstring said "The eight mutating control actions" and there are now nine.

    ASSERTED ON ORDER, NOT ABSENCE — and the first version of this test got that wrong,
    which is worth recording because the repo documents exactly this trap. A bare
    `"eight" not in doc` went RED against the corrected docstring, because a good
    correction QUOTES what it supersedes: the docstring now reads 'This docstring opened
    "the eight mutating control actions" until 2026-11-12...'. Asserting absence therefore
    punishes the fix and would pressure the next author to delete the explanation.

    The device that works for a claim living in a comment is ORDER: the supersession
    marker must appear BEFORE the stale wording, so a quote-in-a-correction passes while a
    reintroduced live count fails.
    """
    doc = (ControlAction.__doc__ or "").lower()
    assert "no prose count" in doc, "the docstring must declare that it carries no count"
    for stale in ("eight", "nine", "ten"):
        if stale in doc:
            assert doc.index("no prose count") < doc.index(stale), (
                f"the count word {stale!r} appears BEFORE the supersession marker, so it "
                f"reads as a live claim rather than a quoted correction"
            )
    # A DELIBERATE CARDINALITY PIN, and it has already earned its keep: adding
    # `FEDERATION_CREDENTIAL_ISSUED` on 2026-11-13 turned this red, which is exactly the
    # intent. There is no independent population to derive this from — the enum IS the
    # list of control actions — so the pin is the only device that forces a reviewer
    # through this file when the set grows. And the question this file exists to ask has
    # to be answered once per action: is that act durably attested, or does it mutate /
    # grant something while leaving no record? Both actions added this week were ones
    # where the answer was "no" and nobody had asked.
    assert len(ControlAction) == 10

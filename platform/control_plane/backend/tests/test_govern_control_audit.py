"""Control-action audit — the properties that make this record worth trusting.

Every test here was MUTATION-PROVEN: the source was broken and the test was confirmed to
go RED before being kept. The mutations are listed against each section. That discipline
is this repo's hard rule because five unfailable gates were written here in one night, all
with the same shape - a fixture that never crossed the branch boundary, or a substring
assertion satisfiable by an import line.

The specific unfailable shapes guarded against in this file:

  * No test asserts on a substring that an import or a sibling line could satisfy. The
    assertions are on VALUES returned by the code under test.
  * Every fixture CROSSES the branch: there is a buffered case AND a durable case, a
    verified principal AND a dev-bypass one AND None, a measured-zero co-occupant count
    AND an unmeasured one, a dry run AND a live run.
  * The two values compared in the "0 is not None" tests are NOT equal by construction -
    one comes from a path that measures and one from a path that does not.
"""

from __future__ import annotations

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from models.govern_agent_killswitch import (
    AgentKillSwitchResponse,
    KillSwitchLimb,
    LimbOutcome,
    LimbResult,
)
from models.govern_audit import AuditCategory, AuditEvent, AuditEventCreate, AuditSeverity
from models.govern_control_audit import (
    ControlAction,
    ControlActionFeed,
    ControlActionRecord,
    PrincipalVerification,
)
from models.govern_fleet_actions import (
    Achievability,
    ActionOutcome,
    ActionTarget,
    BlastRadius,
    FleetActionId,
    FleetActionResponse,
    RoleCoOccupant,
    TargetOutcome,
    UndoDescriptor,
)
from services.govern_audit_service import GovernAuditService
from services.govern_control_audit_service import (
    GovernControlAuditService,
    classify_principal,
)


# ===========================================================================
# Fakes. The table is the only thing faked: everything else is the real code.
# ===========================================================================


class _FakeTable:
    """A DynamoDB table that accepts writes and replays them."""

    def __init__(self):
        self.items: list[dict] = []
        self.puts = 0

    def put_item(self, Item):  # noqa: N803 - boto3's casing
        self.puts += 1
        self.items.append(Item)
        return {}

    def query(self, **kw):
        return {"Items": list(reversed(self.items))}


class _BrokenTable:
    """A table that is not provisioned. Writes raise; reads raise."""

    def __init__(self):
        self.puts = 0

    def put_item(self, Item):  # noqa: N803
        self.puts += 1
        raise RuntimeError("ResourceNotFoundException: table not found")

    def query(self, **kw):
        raise RuntimeError("ResourceNotFoundException: table not found")


@pytest.fixture(autouse=True)
def _isolate(monkeypatch):
    """Clear the class-level buffer, the table-availability latch and the TTL cache.

    All three are process-wide in the real service, so without this a test's buffered
    event leaks into the next test's feed and the cool-off from a _BrokenTable suppresses
    the next test's PutItem entirely - which would make a durable-write test pass for the
    wrong reason.
    """
    from core import ttl_cache

    GovernAuditService._mem = []
    GovernAuditService._table_ok = None
    GovernAuditService._table_failed_at = None
    ttl_cache.invalidate_prefix("")
    yield
    GovernAuditService._mem = []
    GovernAuditService._table_ok = None
    GovernAuditService._table_failed_at = None
    ttl_cache.invalidate_prefix("")


def _recorder(table=None):
    audit = GovernAuditService(table_name="t-control-audit", region="us-east-2")
    audit.table = table if table is not None else _FakeTable()
    return GovernControlAuditService(audit), audit


def _ks_response(*, dry_run: bool, outcome: LimbOutcome, error_code=None) -> AgentKillSwitchResponse:
    """A kill-switch response with ONE access-revocation limb at the given outcome."""
    return AgentKillSwitchResponse(
        agent_id="agentcore-demo-abc123",
        agent_name="demo",
        platform="agentcore-runtime",
        dry_run=dry_run,
        armed=outcome is LimbOutcome.APPLIED,
        reason="contained during incident INC-4417",
        limbs=[
            LimbResult(
                limb=KillSwitchLimb.ACCESS_REVOCATION,
                outcome=outcome,
                detail="d",
                aws_api="iam:PutRolePolicy",
                target="role/AgentCoreRuntime-test",
                error_code=error_code,
            ),
            LimbResult(
                limb=KillSwitchLimb.INBOUND_BLOCK,
                outcome=LimbOutcome.UNAVAILABLE,
                detail="not implemented",
            ),
        ],
    )


def _fleet_response(
    *,
    dry_run: bool,
    outcome: ActionOutcome,
    co_occupants: list[RoleCoOccupant] | None = None,
    radius: BlastRadius | None = None,
    with_target: bool = True,
) -> FleetActionResponse:
    targets = []
    if with_target:
        targets.append(ActionTarget(
            kind="execution-role",
            identifier="role/AgentCoreRuntime-shared",
            aws_api="iam:PutRolePolicy",
            outcome=TargetOutcome.APPLIED,
            detail="d",
            co_occupants=co_occupants or [],
        ))
    return FleetActionResponse(
        action=FleetActionId.RESTRICT_ROLE,
        label="Restrict role",
        achievable=Achievability.ACHIEVABLE,
        dry_run=dry_run,
        outcome=outcome,
        targets=targets,
        blast_radius=radius,
        undo=UndoDescriptor(available=True, detail="DeleteRolePolicy"),
        reason="contained during incident INC-4417",
        region="us-east-1",
    )


def _co(n: int) -> list[RoleCoOccupant]:
    return [
        RoleCoOccupant(agent_id=f"a{i}", name=f"agent-{i}", platform="agentcore-runtime")
        for i in range(n)
    ]


# ===========================================================================
# 1. THE CENTRAL HONESTY PROPERTY: an unmeasured blast radius is None, never 0.
#
# MUTATIONS PROVEN RED:
#   a) in record_killswitch, pass `co_occupant_count=0` instead of omitting it
#      -> test_an_unmeasured_blast_radius_is_none_not_zero FAILS
#   b) in ControlActionRecord, change `co_occupant_count: Optional[int] = Field(None,...)`
#      to `int = Field(0,...)`
#      -> test_an_unmeasured_blast_radius_is_none_not_zero FAILS
#   c) in record_fleet_action, drop the `getattr(radius, "agents", None) is not None`
#      guard so co_occupants is computed from an absent radius
#      -> test_a_fleet_action_with_no_measured_radius_reports_none FAILS
# ===========================================================================


def test_an_unmeasured_blast_radius_is_none_not_zero():
    """The per-agent arm path does not walk the fleet, so it must not claim a radius.

    0 would read as "this action touched nobody else" - a measured all-clear invented
    from an absent measurement, on an estate where one role carries thirteen agents.
    """
    svc, audit = _recorder()
    receipt = svc.record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="alice@bank.example", reason="incident", reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)

    assert rec.co_occupant_count is None, (
        "the per-agent path measures no co-occupants, so this must be None (unknown) "
        "and never 0 (measured exclusive)"
    )
    assert rec.blast_radius_agents is None
    assert rec.blast_radius_roles is None
    assert rec.blast_radius_complete is None
    # An absent measurement with no stated reason is indistinguishable from an oversight,
    # so the record must SAY why - and name the endpoint that does measure it.
    assert rec.blast_radius_note is not None
    assert "restrict-role" in rec.blast_radius_note
    # But the role that WAS acted on is recorded, so reach is re-derivable after the fact.
    assert rec.execution_roles == ["role/AgentCoreRuntime-test"]


def test_a_measured_zero_co_occupant_count_is_recorded_as_zero_not_none():
    """The other half of the branch, and the reason this is not one test.

    A fleet action on a role that genuinely has no other occupants measured 0, and 0 is a
    real finding ("exclusively this agent's"). Collapsing it to None would throw away a
    measurement; collapsing None to 0 would invent one. Both directions must be pinned, so
    the two values compared here are NOT equal by construction - this one comes from a
    path that measured and the one above from a path that did not.
    """
    svc, audit = _recorder()
    receipt = svc.record_fleet_action(
        action=ControlAction.FLEET_RESTRICT_ROLE, endpoint="/fleet/restrict-role",
        response=_fleet_response(
            dry_run=False, outcome=ActionOutcome.APPLIED, co_occupants=[],
            radius=BlastRadius(roles=1, agents=1, agents_requested=1, complete=True),
        ),
        principal="alice@bank.example", reason="incident", reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)

    assert rec.co_occupant_count == 0
    assert rec.co_occupant_count is not None
    assert rec.blast_radius_complete is True


def test_the_measured_co_occupant_count_is_the_real_number_and_deduplicated():
    """13 co-occupants must be recorded as 13 - this is the 1-requested/13-reached gap."""
    svc, audit = _recorder()
    receipt = svc.record_fleet_action(
        action=ControlAction.FLEET_RESTRICT_ROLE, endpoint="/fleet/restrict-role",
        response=_fleet_response(
            dry_run=False, outcome=ActionOutcome.APPLIED, co_occupants=_co(13),
            radius=BlastRadius(roles=1, agents=14, agents_requested=1, complete=True),
        ),
        principal="alice@bank.example", reason="incident", reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)

    assert rec.co_occupant_count == 13
    assert rec.blast_radius_agents == 14
    assert rec.blast_radius_agents_requested == 1


def test_a_fleet_action_with_no_measured_radius_reports_none():
    """A refused action whose fleet walk never completed measured nothing."""
    svc, audit = _recorder()
    receipt = svc.record_fleet_action(
        action=ControlAction.FLEET_KILL, endpoint="/fleet/kill",
        response=_fleet_response(
            dry_run=False, outcome=ActionOutcome.REFUSED, radius=None, with_target=False,
        ),
        principal="alice@bank.example", reason="incident", reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)

    assert rec.co_occupant_count is None
    assert rec.blast_radius_agents is None
    assert rec.blast_radius_note is not None


def test_an_incomplete_fleet_walk_keeps_its_floor_flag():
    """complete=False makes every count a FLOOR, and that flag must survive the copy.

    A floor presented as a total is the same class of fabrication as a zero presented as
    a measurement.
    """
    svc, audit = _recorder()
    receipt = svc.record_fleet_action(
        action=ControlAction.FLEET_KILL, endpoint="/fleet/kill",
        response=_fleet_response(
            dry_run=False, outcome=ActionOutcome.PARTIAL, co_occupants=_co(2),
            radius=BlastRadius(
                roles=4, agents=9, complete=False, note="walk hit the deadline",
            ),
        ),
        principal="alice@bank.example", reason="incident", reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)

    assert rec.blast_radius_complete is False
    assert rec.blast_radius_agents == 9
    assert rec.blast_radius_note == "walk hit the deadline"


# ===========================================================================
# 2. THE PRINCIPAL MUST NOT BE LAUNDERED.
#
# MUTATIONS PROVEN RED:
#   d) restore the ORIGINAL BUG - `endswith("(unverified)")` instead of `endswith(
#      "unverified)")` -> the header-form parametrization FAILS. This is the real defect
#      that shipped in the first draft of this file, so the mutation is the historical bug
#      rather than a synthetic one.
#   e) in classify_principal, return VERIFIED for None instead of UNATTRIBUTED
#      -> test_the_three_principal_arms_are_classified_from_rbacs_own_output FAILS
#   f) in record(), store `principal.replace(" (dev-auth, unverified)", "")`
#      -> test_the_unverified_suffix_is_stored_verbatim FAILS
#   g) in classify_principal, drop the UNATTRIBUTED branch for an EMPTY string
#      -> test_an_unverifiable_shape_fails_safe FAILS
#
# A MUTATION THAT WOULD NOT GO RED, AND WHAT WAS DONE ABOUT IT. An earlier version
# required a second conjunct (`"dev-auth" in text`). Deleting that conjunct left all four
# parametrizations GREEN, because no input rbac can produce distinguishes the two rules.
# Rather than add a test for an unreachable input - which is how an unfailable gate gets
# written - the conjunct was DELETED from the source. It was also failing in the unsafe
# direction; see the block above classify_principal.
# ===========================================================================


@pytest.mark.parametrize(
    "dev_auth_allowed,header,expected_class",
    [
        # The dev bypass, with a client-supplied header. THE arm that matters: the value
        # is whatever the caller typed, and it looks like a real person.
        (True, "attacker@evil.example", PrincipalVerification.DEV_BYPASS),
        # The dev bypass with no header at all.
        (True, None, PrincipalVerification.DEV_BYPASS),
        # No bypass and no token: rbac returns None.
        (False, "ignored@example.com", PrincipalVerification.UNATTRIBUTED),
        (False, None, PrincipalVerification.UNATTRIBUTED),
    ],
)
def test_the_three_principal_arms_are_classified_from_rbacs_own_output(
    monkeypatch, dev_auth_allowed, header, expected_class
):
    """Drive the REAL core.rbac.authenticated_principal and classify what it returns.

    THIS IS A COUPLING GATE, NOT A STRING TEST. The classifier reads rbac's own vocabulary
    ("dev-auth", a trailing "unverified)"), and rbac is a file this change must not edit.
    So rather than asserting on literals copied out of it - which would keep passing after
    rbac changed, silently relabelling an unverifiable actor as verified - this calls the
    real function and asserts the classification of its real output.

    The first version of `classify_principal` used `endswith("(unverified)")` and got the
    header arm WRONG, because rbac writes `... (dev-auth, unverified)` - the paren sits
    before "dev-auth". That bug was found by running this, not by reading the code.
    """
    # Guard the guard: if rbac ever stops producing a distinguishable dev-bypass string,
    # the parametrization below would pass vacuously for the DEV_BYPASS rows (everything
    # would classify the same way). Pin that the two classes are actually distinguishable.
    assert (
        classify_principal("dev-auth (unverified)")
        is not classify_principal("alice@bank.example")
    )
    from core import rbac

    monkeypatch.setattr(rbac, "_is_dev_auth_allowed", lambda: dev_auth_allowed)

    # Driven through a real request rather than a stub, so the header plumbing is the
    # real plumbing: `authenticated_principal` reads `request.headers`, and a hand-rolled
    # fake object is exactly where a wrong assumption about that would hide.
    #
    # `Request` MUST be imported at module scope, not here. This file has
    # `from __future__ import annotations`, so the annotation below is a string that
    # FastAPI resolves against the MODULE globals - a function-local import leaves it
    # unresolvable, FastAPI then treats `request` as a query parameter, and the route
    # returns 422 with no mention of the real cause.
    app = FastAPI()

    @app.get("/p")
    def _p(request: Request):
        return {"principal": rbac.authenticated_principal(request)}

    headers = {"x-user-email": header} if header else {}
    principal = TestClient(app).get("/p", headers=headers).json()["principal"]

    assert classify_principal(principal) is expected_class, (
        f"rbac returned {principal!r}; classifier must call that {expected_class.value}"
    )
    # And a genuinely verified-looking identity must NOT be swept into the same bucket,
    # or the classification would be vacuous.
    assert classify_principal("alice@bank.example") is PrincipalVerification.VERIFIED


@pytest.mark.parametrize(
    "principal,expected",
    [
        # rbac's two real dev-bypass forms.
        ("dev-auth (unverified)", PrincipalVerification.DEV_BYPASS),
        ("a@b.example (dev-auth, unverified)", PrincipalVerification.DEV_BYPASS),
        # A HYPOTHETICAL future rbac wording that drops the "dev-auth" token. This must
        # still be called unverified. It is the case that justified deleting the second
        # conjunct: the old two-conjunct rule called this VERIFIED, i.e. it laundered an
        # unverifiable actor the moment rbac's wording drifted.
        ("a@b.example (bypass, unverified)", PrincipalVerification.DEV_BYPASS),
        # Ordinary verified identities must NOT be swept up, or the field is vacuous.
        ("alice@bank.example", PrincipalVerification.VERIFIED),
        ("dev-auth@bank.example", PrincipalVerification.VERIFIED),
        # Absent or blank: unattributed, never verified and never a plausible name.
        (None, PrincipalVerification.UNATTRIBUTED),
        ("", PrincipalVerification.UNATTRIBUTED),
        ("   ", PrincipalVerification.UNATTRIBUTED),
    ],
)
def test_an_unverifiable_shape_fails_safe(principal, expected):
    """When the classifier is wrong it must over-report distrust, never under-report it.

    Covers the simplified single-conjunct rule across every shape, including one rbac does
    not currently produce - which is the point: this classifier reads a string owned by a
    file this change must not edit, so its behaviour on a CHANGED wording is part of its
    contract, not an accident.
    """
    assert classify_principal(principal) is expected


def test_the_unverified_suffix_is_stored_verbatim():
    """The suffix IS the evidence. Stripping it for a tidy name is the laundering."""
    svc, audit = _recorder()
    receipt = svc.record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="attacker@evil.example (dev-auth, unverified)",
        reason="incident", reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)

    assert rec.principal == "attacker@evil.example (dev-auth, unverified)"
    assert rec.principal_verification is PrincipalVerification.DEV_BYPASS


def test_an_unattributed_action_does_not_get_a_plausible_actor():
    """A blank must not be filled with something that reads like a person.

    "unattributed" is a word no principal can be, which is the point - nobody goes looking
    for a missing identity that reads like a real name.
    """
    svc, audit = _recorder()
    receipt = svc.record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal=None, reason="incident", reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)
    event = _stored_event(audit, receipt)

    assert rec.principal is None
    assert rec.principal_verification is PrincipalVerification.UNATTRIBUTED
    assert event.actor == "unattributed"


# ===========================================================================
# 3. A PLACEHOLDER REASON IS NOT A JUSTIFICATION.
#
# MUTATION PROVEN RED:
#   g) in record(), store `reason=reason` unconditionally instead of
#      `reason if reason_supplied else None`
#      -> test_an_unsupplied_reason_is_null_and_flagged FAILS
# ===========================================================================


def test_an_unsupplied_reason_is_null_and_flagged():
    """disarm()'s response carries the literal "disarm"; that must never be stored as a reason."""
    svc, audit = _recorder()
    receipt = svc.record_killswitch(
        action=ControlAction.AGENT_DISARM, endpoint="/disarm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="alice@bank.example", reason="disarm", reason_supplied=False,
    )
    rec = _stored_record(audit, receipt)

    assert rec.reason_supplied is False
    assert rec.reason is None, "a placeholder must not be stored as an operator's reason"
    event = _stored_event(audit, receipt)
    assert "NO REASON SUPPLIED" in (event.decision_context or "")


def test_a_supplied_reason_is_stored_verbatim():
    """The other side of the branch."""
    svc, audit = _recorder()
    receipt = svc.record_killswitch(
        action=ControlAction.AGENT_DISARM, endpoint="/disarm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="alice@bank.example",
        reason="incident INC-4417 resolved, releasing containment",
        reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)

    assert rec.reason_supplied is True
    assert rec.reason == "incident INC-4417 resolved, releasing containment"


# ===========================================================================
# 4. A WRITE FAILURE MUST NOT BREAK THE CONTROL, AND MUST NOT BE SILENT.
#
# MUTATIONS PROVEN RED:
#   h) in record(), re-raise in the except block instead of returning a receipt
#      -> test_a_recorder_crash_returns_a_receipt_and_never_raises FAILS
#   i) in record(), set `live=True` unconditionally
#      -> test_a_buffered_record_is_reported_as_not_live FAILS
#   j) in GovernAuditService.was_buffered, `return False`
#      -> test_a_buffered_record_is_reported_as_not_live FAILS
# ===========================================================================


def test_a_durable_write_reports_live_dynamodb():
    """The baseline the degrade case is measured against. Crosses the branch."""
    table = _FakeTable()
    svc, _audit = _recorder(table)
    receipt = svc.record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="alice@bank.example", reason="incident", reason_supplied=True,
    )

    assert table.puts == 1
    assert receipt.recorded is True
    assert receipt.live is True
    assert receipt.source == "dynamodb"
    assert receipt.note is None
    assert receipt.record_id and receipt.audit_event_id


def test_a_buffered_record_is_reported_as_not_live():
    """An unprovisioned table must not be reported as a durable write.

    This is the case the receipt exists for: the action succeeded, HTTP 200 is correct,
    and the audit record is in memory only. `live=True` here would be a false claim of
    durability on an examiner-facing record.
    """
    table = _BrokenTable()
    svc, audit = _recorder(table)
    receipt = svc.record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="alice@bank.example", reason="incident", reason_supplied=True,
    )

    assert table.puts == 1, "the write must have been ATTEMPTED"
    assert receipt.recorded is True, "the record exists, just not durably"
    assert receipt.live is False
    assert receipt.source == "memory"
    # Not silent: the caller is told, in words, what the consequence is.
    assert receipt.note and "LOST" in receipt.note
    # And it really is in the buffer, so the claim is not merely a flag.
    assert audit.was_buffered(receipt.audit_event_id) is True
    assert len(GovernAuditService._mem) == 1


def test_a_recorder_crash_returns_a_receipt_and_never_raises(monkeypatch):
    """A bug in the audit layer must not turn a successful containment into a 500.

    `record()` runs AFTER the IAM write. Raising here would tell an operator their
    containment failed when the agent is in fact already denied - the worst lie this
    endpoint could tell.
    """
    svc, audit = _recorder()
    monkeypatch.setattr(
        audit, "append", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")),
    )

    receipt = svc.record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="alice@bank.example", reason="incident", reason_supplied=True,
    )

    assert receipt.recorded is False
    assert receipt.live is False
    assert receipt.source == "error"
    assert receipt.note and "NOT in the audit log" in receipt.note


# ===========================================================================
# 5. THE ROUTE WIRING. A live run records; a dry run does not.
#
# MUTATIONS PROVEN RED:
#   k) in arm_killswitch, move the `_record_killswitch(...)` call OUTSIDE the
#      `if not body.dry_run:` block -> test_a_dry_run_is_not_recorded FAILS
#   l) in arm_killswitch, delete the `_record_killswitch(...)` call
#      -> test_a_live_arm_writes_exactly_one_record FAILS
#   m) in _record_killswitch, return `result` without the model_copy update
#      -> test_a_live_arm_writes_exactly_one_record FAILS (no audit on the response)
# ===========================================================================


@pytest.fixture
def wired(monkeypatch):
    """TestClient over the kill-switch router with the kill-switch service faked.

    RBAC IS OVERRIDDEN EXPLICITLY RATHER THAN RELYING ON THE DEV-AUTH BYPASS. That bypass
    is being switched off by default (USE_DEV_AUTH's Field default moved True -> False),
    which is already making sibling route tests 401. A gate that depends on an auth
    default is a gate that reports an auth change as a feature failure.
    """
    from api.routes import govern_agent_killswitch as routes
    from core.rbac import Role, require_role

    def _wire(table, *, ks_response=None, fleet_response=None, principal="alice@bank.example"):
        audit = GovernAuditService(table_name="t-control-audit", region="us-east-2")
        audit.table = table
        monkeypatch.setattr(routes, "_control_audit", lambda: GovernControlAuditService(audit))
        monkeypatch.setattr(routes, "_authenticated_principal", lambda _r: principal)

        class _KS:
            def arm(self, *a, **k):
                return ks_response

            def disarm(self, *a, **k):
                return ks_response

        class _Fleet:
            def restrict_role(self, *a, **k):
                return fleet_response

        monkeypatch.setattr(routes, "_service", lambda: _KS())
        monkeypatch.setattr(routes, "_fleet_service", lambda: _Fleet())

        app = FastAPI()
        app.include_router(routes.router)
        for role in (Role.VIEWER, Role.OPERATOR, Role.ADMIN):
            app.dependency_overrides[require_role(role)] = lambda: Role.ADMIN
        # require_role returns a fresh closure per call, so overriding by the object the
        # router captured is the only thing that works: walk the routes and override
        # whatever dependency each one actually declared.
        for r in routes.router.routes:
            for dep in getattr(getattr(r, "dependant", None), "dependencies", []) or []:
                if dep.call is not None:
                    app.dependency_overrides[dep.call] = lambda: Role.ADMIN
        return TestClient(app), audit

    return _wire


def test_a_live_arm_writes_exactly_one_record(wired):
    table = _FakeTable()
    client, audit = wired(
        table, ks_response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
    )

    resp = client.post(
        "/govern/agent-killswitch/agentcore-demo-abc123/arm",
        json={"reason": "contained during incident INC-4417", "dry_run": False},
    )

    assert resp.status_code == 200, resp.text
    assert table.puts == 1, "exactly one audit record per operator action"
    body = resp.json()
    # The receipt reaches the WIRE, which is what stops a write failure being silent.
    assert body["audit"] is not None
    assert body["audit"]["live"] is True
    assert body["audit"]["source"] == "dynamodb"
    # And the stored record is a control action for the right agent.
    stored = _events(audit)[0]
    assert stored.category is AuditCategory.CONTROL_ACTION
    assert stored.control_action is not None
    assert stored.control_action.action is ControlAction.AGENT_ARM
    assert stored.control_action.agent_id == "agentcore-demo-abc123"
    assert stored.control_action.dry_run is False
    assert stored.control_action.endpoint.endswith("/arm")


def test_a_dry_run_is_not_recorded(wired):
    """A plan calls no AWS API and changes nothing. Recording it would bury the real rows.

    This CROSSES the branch the code tests: the same route, the same fixture, the one
    field flipped. The test above proves the write happens; this proves it does not.
    """
    table = _FakeTable()
    client, _audit = wired(
        table, ks_response=_ks_response(dry_run=True, outcome=LimbOutcome.PLANNED),
    )

    resp = client.post(
        "/govern/agent-killswitch/agentcore-demo-abc123/arm",
        json={"reason": "just looking at the plan", "dry_run": True},
    )

    assert resp.status_code == 200, resp.text
    assert table.puts == 0, "a dry run must write no audit record"
    assert GovernAuditService._mem == [], "and must not buffer one either"
    assert resp.json()["audit"] is None


def test_a_failed_live_arm_is_still_recorded_and_is_critical(wired):
    """The case that matters most: the write failed, so the agent is STILL RUNNING.

    An audit trail that only records successes is worse than useless during an incident.
    """
    table = _FakeTable()
    client, audit = wired(
        table,
        ks_response=_ks_response(
            dry_run=False, outcome=LimbOutcome.FAILED, error_code="AccessDenied",
        ),
    )

    resp = client.post(
        "/govern/agent-killswitch/agentcore-demo-abc123/arm",
        json={"reason": "contained during incident INC-4417", "dry_run": False},
    )

    assert resp.status_code == 200, resp.text
    assert table.puts == 1
    stored = _events(audit)[0]
    assert stored.control_action.outcome == "failed"
    assert stored.severity is AuditSeverity.CRITICAL, (
        "a failed containment is more urgent than a successful one, not less"
    )
    assert stored.control_action.limbs[0].error_code == "AccessDenied"


def test_a_disarm_without_a_reason_records_reason_supplied_false(wired):
    """The optional-reason path, end to end through the route."""
    table = _FakeTable()
    client, audit = wired(
        table, ks_response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
    )

    resp = client.post(
        "/govern/agent-killswitch/agentcore-demo-abc123/disarm",
        params={"dry_run": False},
    )

    assert resp.status_code == 200, resp.text
    rec = _events(audit)[0].control_action
    assert rec.action is ControlAction.AGENT_DISARM
    assert rec.reason_supplied is False
    assert rec.reason is None


def test_a_disarm_with_a_reason_records_it(wired):
    """Crosses the same branch the other way."""
    table = _FakeTable()
    client, audit = wired(
        table, ks_response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
    )

    resp = client.post(
        "/govern/agent-killswitch/agentcore-demo-abc123/disarm",
        params={"dry_run": False, "reason": "INC-4417 closed"},
    )

    assert resp.status_code == 200, resp.text
    rec = _events(audit)[0].control_action
    assert rec.reason_supplied is True
    assert rec.reason == "INC-4417 closed"


def test_a_live_fleet_action_records_its_measured_radius(wired):
    table = _FakeTable()
    client, audit = wired(
        table,
        fleet_response=_fleet_response(
            dry_run=False, outcome=ActionOutcome.APPLIED, co_occupants=_co(12),
            radius=BlastRadius(roles=1, agents=13, agents_requested=1, complete=True),
        ),
    )

    resp = client.post(
        "/govern/agent-killswitch/fleet/restrict-role",
        json={
            "agent_id": "agentcore-demo-abc123",
            "reason": "contained during incident INC-4417",
            "dry_run": False,
            "acknowledge_co_occupants": True,
        },
    )

    assert resp.status_code == 200, resp.text
    assert table.puts == 1
    rec = _events(audit)[0].control_action
    assert rec.action is ControlAction.FLEET_RESTRICT_ROLE
    assert rec.co_occupant_count == 12
    assert rec.blast_radius_agents == 13
    assert rec.blast_radius_agents_requested == 1
    assert rec.agent_id == "agentcore-demo-abc123"


# ===========================================================================
# 6. THE READ PATH. The record is not terminal.
#
# MUTATIONS PROVEN RED:
#   n) in ControlActionFeed.build, count unverified_actor as
#      `sum(1 for r in records if r.principal_verification is PrincipalVerification.VERIFIED)`
#      -> test_the_feed_aggregates_read_the_structured_fields FAILS
#   o) in _feed_impl, pass `live=True` instead of `live=inner.live`
#      -> test_a_degraded_read_is_not_badged_live FAILS
#   p) in GovernControlAuditService.feed, drop `should_cache=lambda r: r.live`
#      -> test_a_degraded_feed_is_not_cached_for_the_whole_ttl FAILS
# ===========================================================================


def test_the_feed_aggregates_read_the_structured_fields():
    """The anti-"terminal field" gate: the counts must COME FROM the record's own fields.

    The fixture is built so that no two counts are equal by construction - 3 records with
    3 different outcomes and 2 different verification classes - so a mutation that swapped
    one count for another, or that counted the whole list, cannot stay green.
    """
    table = _FakeTable()
    svc, _audit = _recorder(table)

    # applied + verified + measured radius
    svc.record_fleet_action(
        action=ControlAction.FLEET_RESTRICT_ROLE, endpoint="/fleet/restrict-role",
        response=_fleet_response(
            dry_run=False, outcome=ActionOutcome.APPLIED, co_occupants=_co(3),
            radius=BlastRadius(roles=1, agents=4, complete=True),
        ),
        principal="alice@bank.example", reason="r", reason_supplied=True,
    )
    # failed + dev bypass + UNmeasured radius
    svc.record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a2",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.FAILED, error_code="X"),
        principal="bob@bank.example (dev-auth, unverified)",
        reason="r", reason_supplied=True,
    )
    # refused + unattributed + UNmeasured radius
    svc.record_fleet_action(
        action=ControlAction.FLEET_KILL, endpoint="/fleet/kill",
        response=_fleet_response(
            dry_run=False, outcome=ActionOutcome.REFUSED, radius=None, with_target=False,
        ),
        principal=None, reason="r", reason_supplied=True,
    )

    feed = svc.feed()

    assert feed.live is True
    assert feed.source == "dynamodb"
    assert feed.total == 3
    assert feed.applied == 1
    assert feed.failed == 1
    assert feed.refused == 1
    # 2 of 3: the dev-bypass one and the unattributed one. NOT 3 (that would be the whole
    # list) and NOT 1 (that would be the verified one).
    assert feed.unverified_actor == 2
    # 2 of 3: the kill-switch arm and the refused fleet kill. The applied fleet action
    # measured its radius.
    assert feed.unmeasured_blast_radius == 2


def test_a_degraded_read_is_not_badged_live():
    """An unreachable table must report live=False, and a 0 there is not a measured 0."""
    svc, _audit = _recorder(_BrokenTable())
    # Write one record; it buffers because the table is broken.
    svc.record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="alice@bank.example", reason="r", reason_supplied=True,
    )

    feed = svc.feed()

    assert feed.live is False
    assert feed.source == "memory"
    assert feed.note is not None
    # The buffered record is still SERVED - it really happened - it is just not durable.
    assert feed.total == 1


def test_a_degraded_feed_is_not_cached_for_the_whole_ttl():
    """`should_cache=lambda r: r.live` - a buffer-served feed must not be pinned.

    Without it one transient DynamoDB failure degrades this endpoint for a full TTL even
    after the table recovers, and no request can refresh it. The fixture CROSSES that
    boundary: the first read fails, the table is then repaired, and the second read must
    see the repair rather than the cached degrade.
    """
    audit = GovernAuditService(table_name="t-control-audit", region="us-east-2")
    audit.table = _BrokenTable()
    svc = GovernControlAuditService(audit)

    first = svc.feed()
    assert first.live is False

    # Repair the table and clear the service's own failure cool-off (a real recovery
    # clears it after 60s; this is the same state, without the wait).
    audit.table = _FakeTable()
    GovernAuditService._table_ok = None
    GovernAuditService._table_failed_at = None

    second = svc.feed()
    assert second.live is True, (
        "the degraded feed was cached, so the endpoint stayed degraded after recovery"
    )


def test_the_feed_route_publishes_the_documented_envelope(wired):
    """Pin the wire shape the frontend client is typed against."""
    table = _FakeTable()
    client, audit = wired(table)
    GovernControlAuditService(audit).record_killswitch(
        action=ControlAction.AGENT_ARM, endpoint="/arm", agent_id="a1",
        response=_ks_response(dry_run=False, outcome=LimbOutcome.APPLIED),
        principal="alice@bank.example", reason="r", reason_supplied=True,
    )

    resp = client.get("/govern/agent-killswitch/audit/actions")

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert set(body) == {
        # `unclassified` joined the wire on 2026-10-28. It has to be ON the response and
        # not merely logged: the buckets are allowed not to close over `total` (6 of 82
        # live rows did), and a consumer reading `failed` must be able to learn from the
        # same payload that the number is a floor.
        "records", "total", "applied", "failed", "refused", "unclassified",
        "unverified_actor",
        "unmeasured_blast_radius", "truncated", "live", "source", "note",
    }
    assert body["total"] == 1
    rec = body["records"][0]
    # Every field requirement 1 asked for, present on the wire.
    for field in (
        "at", "action", "agent_id", "execution_roles", "dry_run", "outcome", "limbs",
        "co_occupant_count", "reason", "reason_supplied", "principal",
        "principal_verification",
    ):
        assert field in rec, f"{field} missing from the published record"


def test_an_empty_live_feed_is_a_measured_zero_not_a_degrade():
    """A log with no control actions is CORRECT and must badge live, not degraded."""
    svc, _audit = _recorder(_FakeTable())

    feed = svc.feed()

    assert feed.live is True
    assert feed.source == "dynamodb"
    assert feed.total == 0
    assert feed.note and "measured zero" in feed.note


# ===========================================================================
# 7. STRUCTURAL GUARDS.
#
# MUTATIONS PROVEN RED:
#   q) add `control_action` to AuditEventBase instead of AuditEvent
#      -> test_a_client_cannot_forge_a_control_action_record FAILS
#   r) in _enum_value, `return str(v)` -> test_outcomes_are_enum_values_not_reprs FAILS
# ===========================================================================


def test_a_client_cannot_forge_a_control_action_record():
    """The structured record must be unreachable from the OPERATOR-gated create payload.

    `POST /govern/audit/events` takes an AuditEventCreate at Role.OPERATOR; arming the
    kill switch needs Role.ADMIN. If `control_action` were on the shared base, an OPERATOR
    who cannot arm anything could POST a fabricated record of an ADMIN-only containment
    into the examiner-facing log. A forged audit row is worse than a missing one.
    """
    assert "control_action" not in AuditEventCreate.model_fields
    assert "control_action" in AuditEvent.model_fields
    # And it is genuinely rejected rather than silently dropped-then-defaulted: pydantic
    # ignores unknown keys by default, so the proof is that the built event has none.
    created = AuditEventCreate(
        category=AuditCategory.CONTROL_ACTION, actor="x", summary="s", action="a",
        **{"control_action": {"action": "fleet_kill"}},  # type: ignore[arg-type]
    )
    assert not hasattr(created, "control_action") or created.control_action is None  # type: ignore[attr-defined]


def test_outcomes_are_enum_values_not_reprs():
    """`str(SomeEnum.MEMBER)` is "SomeEnum.MEMBER", which would silently zero every count.

    A record persisted with that string stops matching every `outcome ==` comparison in
    ControlActionFeed.build, so the aggregates would read 0 applied over a log full of
    applied actions - a wrong number under a Live badge, with nothing to notice it by.
    """
    svc, audit = _recorder()
    receipt = svc.record_fleet_action(
        action=ControlAction.FLEET_RESTRICT_ROLE, endpoint="/fleet/restrict-role",
        response=_fleet_response(
            dry_run=False, outcome=ActionOutcome.APPLIED, co_occupants=_co(1),
            radius=BlastRadius(roles=1, agents=2, complete=True),
        ),
        principal="alice@bank.example", reason="r", reason_supplied=True,
    )
    rec = _stored_record(audit, receipt)

    assert rec.outcome == "applied"
    assert "." not in rec.outcome
    assert rec.limbs[0].outcome == "applied"
    assert "ActionOutcome" not in rec.outcome


def test_the_audit_read_route_is_not_captured_by_the_agent_id_route():
    """`/audit/actions` must not be swallowed by `/{agent_id}/state`.

    FastAPI matches in declaration order and `/{agent_id}/...` is declared first, so this
    only holds because the per-agent routes require a literal second segment. A future
    `/{agent_id}/{anything}` route would break it silently - the audit endpoint would
    start 404ing or, worse, resolve as an agent lookup.
    """
    from api.routes import govern_agent_killswitch as routes

    paths = [getattr(r, "path", "") for r in routes.router.routes]
    assert "/govern/agent-killswitch/audit/actions" in paths
    for p in paths:
        if "{agent_id}" in p:
            tail = p.split("{agent_id}/", 1)[1] if "{agent_id}/" in p else ""
            assert "{" not in tail, (
                f"route {p} has a variable second segment, which can capture "
                "/audit/actions"
            )


def test_every_mutating_route_on_this_router_records(wired):
    """A census, so a NEW destructive endpoint cannot be added without an audit record.

    This is the gate that stops the original defect coming back in a ninth handler. It
    reads the router's own POST routes and asserts each one's source calls a recorder -
    deliberately checked against the FUNCTION SOURCE rather than a module-level substring,
    because a substring over the whole file is satisfied by any single call site and would
    pass with seven of eight handlers unwired.
    """
    import inspect

    from api.routes import govern_agent_killswitch as routes

    # `/fleet/attempt/{action}` is POST but by construction writes NOTHING - it is the
    # honest-refusal endpoint for the seven unachievable actions. Excluded explicitly, by
    # name, so that the exclusion is a decision rather than a gap.
    non_mutating = {"/govern/agent-killswitch/fleet/attempt/{action}"}

    unwired = []
    for r in routes.router.routes:
        if "POST" not in (getattr(r, "methods", None) or set()):
            continue
        if r.path in non_mutating:
            continue
        src = inspect.getsource(r.endpoint)
        if "_record_fleet(" not in src and "_record_killswitch(" not in src:
            unwired.append(r.path)

    assert not unwired, (
        f"these mutating control routes write no durable audit record: {unwired}"
    )


# ===========================================================================
# Helpers that read back what was STORED, not what was returned.
#
# Deliberate: asserting on the object the service handed back would not prove it was
# serialized, persisted and rehydrated. A nested pydantic model that failed to round-trip
# through `json.dumps` / `model_validate` would pass every in-memory assertion and store
# nothing.
# ===========================================================================


def _events(audit: GovernAuditService) -> list[AuditEvent]:
    """Rehydrate every event from the fake table (or the buffer), newest-first."""
    if getattr(audit.table, "items", None):
        return [audit._from_item(i) for i in reversed(audit.table.items)]
    return list(GovernAuditService._mem)


def _stored_event(audit: GovernAuditService, receipt) -> AuditEvent:
    match = [e for e in _events(audit) if e.id == receipt.audit_event_id]
    assert match, f"event {receipt.audit_event_id} was not stored anywhere"
    return match[0]


def _stored_record(audit: GovernAuditService, receipt) -> ControlActionRecord:
    event = _stored_event(audit, receipt)
    assert event.control_action is not None, (
        "the event was stored without its structured record - a round-trip failure"
    )
    assert event.control_action.record_id == receipt.record_id
    return event.control_action


# ═══════════ The bucket-closure invariant (added 2026-10-28) ═══════════
#
# MEASURED LIVE DEFECT, NOT A HYPOTHETICAL. `GET /govern/agent-killswitch/audit/actions`
# returned `total 82, applied 27, failed 2, refused 47` - the buckets summed to 76 - with
# `note: null` and no field disclosing the gap. A `Counter` over the records found 4 rows
# carrying `"ActionOutcome.REFUSED"` and 2 carrying `"ActionOutcome.APPLIED"`: the
# `str(enum_member)` repr form, written inside a bounded window on 2026-10-28 before
# `_enum_value` was added to the WRITE path. `ControlActionFeed.build` compared `outcome`
# by literal string equality, so those six matched nothing.
#
# `failed` IS THE DANGEROUS BUCKET. A failed containment written in that window read as
# zero failures, which on this control means "every containment worked".
#
# Repaired on READ, never by rewriting the rows: the store is append-only, the corruption
# window is closed, and a migration over an audit log is a worse artefact than a
# normaliser. Anything still unrecognised after normalisation lands in `unclassified` and
# is NOT guessed at.


def _record_with_outcome(outcome: str) -> ControlActionRecord:
    """A minimal record carrying one `outcome` string verbatim.

    Built directly rather than through the recorder because the whole point is to persist
    a string the writer can no longer produce - the write path is fixed, so the only way
    to exercise the legacy form is to construct it.
    """
    return ControlActionRecord(
        id="ca-test",
        recorded_at="2026-10-28T15:30:00",
        action=ControlAction.FLEET_RESTRICT_ROLE,
        endpoint="/fleet/restrict-role",
        principal="alice@bank.example",
        principal_verification=PrincipalVerification.VERIFIED,
        dry_run=False,
        outcome=outcome,
        reason_supplied=True,
    )


def test_the_legacy_repr_outcome_form_is_normalised_on_read():
    """The six live rows must land in their real buckets rather than in none of them."""
    records = (
        [_record_with_outcome("ActionOutcome.REFUSED")] * 4
        + [_record_with_outcome("ActionOutcome.APPLIED")] * 2
        + [_record_with_outcome("applied")] * 25
        + [_record_with_outcome("refused")] * 47
        + [_record_with_outcome("failed")] * 2
    )
    assert len(records) == 80

    feed = ControlActionFeed.build(records, live=True, source="dynamodb")

    # The repr rows are counted, so the buckets now close over the total.
    assert feed.applied == 27, "the 2 repr-form APPLIED rows were not normalised"
    assert feed.refused == 51, "the 4 repr-form REFUSED rows were not normalised"
    assert feed.failed == 2
    assert feed.unclassified == 0
    assert feed.applied + feed.failed + feed.refused + feed.unclassified == feed.total
    # A closed feed makes no floor claim, so the disclosure is not unconditional noise.
    assert feed.note is None


def test_the_buckets_always_close_over_the_total():
    """The invariant itself, over every vocabulary value plus values from neither.

    `no_change`, `planned` and `unavailable` are REAL `ActionOutcome` members and none of
    them is applied, failed or refused - so each must land in `unclassified` rather than
    being assigned to the nearest-looking bucket. That is the branch an "unclassified is
    always zero" implementation would pass while hiding exactly the records it exists for.
    """
    vocabulary = [
        "applied", "partial", "failed", "refused",
        "no_change", "planned", "unavailable",
        "ActionOutcome.APPLIED", "ActionOutcome.NO_CHANGE", "", "something-new",
    ]
    records = [_record_with_outcome(v) for v in vocabulary]

    feed = ControlActionFeed.build(records, live=True, source="dynamodb")

    assert feed.total == len(vocabulary)
    assert feed.applied + feed.failed + feed.refused + feed.unclassified == feed.total
    # applied | partial | ActionOutcome.APPLIED
    assert feed.applied == 3
    assert feed.failed == 1
    assert feed.refused == 1
    # no_change, planned, unavailable, ActionOutcome.NO_CHANGE, "", something-new
    assert feed.unclassified == 6


def test_an_unrecognised_outcome_is_disclosed_in_the_note_not_absorbed():
    """A non-zero `unclassified` must reach the RESPONSE, not only a log line.

    The original defect was silent: `note` was null while six records were missing from
    every bucket. A consumer reading `failed` has to be able to find out from the same
    response that the number is a floor.
    """
    feed = ControlActionFeed.build(
        [_record_with_outcome("planned"), _record_with_outcome("failed")],
        live=True,
        source="dynamodb",
    )

    assert feed.unclassified == 1
    assert feed.note is not None, "a bucket shortfall was not disclosed anywhere"
    assert "does not recognise" in feed.note
    assert "FLOOR" in feed.note
    # And it names `failed` specifically, because that is the bucket whose under-report is
    # dangerous rather than merely inaccurate.
    assert "failed" in feed.note


def test_a_degrade_note_survives_the_shortfall_disclosure():
    """An existing `note` is appended to, never replaced.

    `note` already carries why `live` is False or why a zero is measured. Overwriting it
    with the shortfall disclosure would trade one hidden fact for another.
    """
    feed = ControlActionFeed.build(
        [_record_with_outcome("planned")],
        live=False,
        source="memory",
        note="DynamoDB unreachable; records are in memory only",
    )

    assert "DynamoDB unreachable" in feed.note
    assert "does not recognise" in feed.note


def test_a_measured_zero_feed_is_live_with_closed_buckets():
    """The positive control: an EMPTY store is not a shortfall.

    Without this, "unclassified is disclosed" would be satisfiable by an implementation
    that always reports a shortfall - which would make the signal meaningless in the other
    direction and put a permanent floor caveat on an honest measured zero.
    """
    feed = ControlActionFeed.build([], live=True, source="dynamodb")

    assert feed.total == 0
    assert feed.unclassified == 0
    assert feed.note is None
    assert feed.live is True

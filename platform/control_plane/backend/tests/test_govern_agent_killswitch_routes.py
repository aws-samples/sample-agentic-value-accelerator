"""The kill-switch and fleet-control routes, exercised over HTTP. They never were.

WHY THIS FILE EXISTS
--------------------
`api/routes/govern_agent_killswitch.py` serves the most destructive endpoints in this
backend - an inline IAM Deny on one execution role, or on EVERY execution role in the
fleet - and before this file not one test reached it through the HTTP layer. The coverage
that did exist (`tests/test_govern_agent_killswitch.py`, `tests/test_govern_fleet_actions.py`,
~130 tests) calls the SERVICES directly, constructing `AgentKillSwitchRequest(...)` and
`RestrictRoleRequest(...)` in Python. That is the wrong side of three gates:

  1. **The defaults are a property of parsing a request body, not of the service.** Every
     service test that wanted a plan passed `dry_run=True` explicitly or relied on the
     model default while still constructing the model itself. Neither covers "a POST whose
     JSON body omits the field". The route is where that happens, and `dry_run` defaulting
     to True is the single property standing between a forgetful caller and a fleet-wide
     outage.
  2. **`dry_run` is a QUERY parameter on disarm and a BODY field on arm.** No service test
     can see that asymmetry, because the service takes a bool either way. A client that
     posts `{"dry_run": false}` to disarm is IGNORED - which happens to be the safe
     direction, and is pinned below so it stays that way rather than being "fixed" into a
     body field by someone who never knew it was a query param.
  3. **`Depends(require_role(...))` does not exist below the route.** A service test cannot
     tell ADMIN from anonymous. The role tests here drive `_extract_role` directly, so they
     hold whatever the dev-auth bypass is doing - see `_as_role`.

WHAT IS FAKED, AND WHAT IS NOT
------------------------------
The real `GovernFleetActionsService` and `GovernAgentKillSwitchService` run. Only two
boundaries are replaced: `resolve_execution_role` (deterministic, and the same function
the live write re-reads, so the role a plan analyses is the role a write targets) and the
boto3 clients, which are botocore `Stubber`s. This mirrors
`tests/test_govern_fleet_actions.py`, which is where the fleet shape and the role names
below come from.

A STUBBER ALONE CANNOT PROVE "NOTHING WAS WRITTEN", which is why `_RecordedIam` exists.
An unexpected call on a Stubber with nothing queued raises `UnStubbedResponseError`, and
that subclasses `botocore.exceptions.BotoCoreError` - which both services catch, turning
the call into a FAILED limb inside an HTTP 200. Measured, not assumed: with the `dry_run`
default mutated to False, a test asserting only `status_code == 200` stayed green while a
`put_role_policy` was being attempted. `assert_no_pending_responses()` does not help
either; it reports unconsumed QUEUED responses, not unexpected calls. So every no-write
assertion here reads a recorded call list.

THE DEFECT THE ACKNOWLEDGEMENT TESTS CORRESPOND TO
--------------------------------------------------
`EmergencyControls.tsx` contained `const ack = true;` and sent it as
`acknowledge_blast_radius` / `acknowledge_co_occupants` on every live run, so the refusals
at `govern_fleet_actions_service.py` (the `if co and not request.acknowledge_co_occupants`
branch, and `_fleet_refusal`'s `if not request.acknowledge_blast_radius`) could not fire
from the one UI that calls them. The backend was never wrong. What was missing was any
test proving that a request body WITHOUT the field is refused - because that, not a
Python kwarg, is what a client actually sends.
"""

from __future__ import annotations

import logging
from typing import Optional

import boto3
import pytest
from botocore.stub import Stubber
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import govern_agent_killswitch as routes
from core import rbac
from core.rbac import Role
from models.govern_agentcore import DiscoveredAgent, DiscoveredAgentsResponse
from models.govern_fleet_actions import FleetActionId
from services.govern_agent_killswitch_service import (
    KILLSWITCH_POLICY_NAME,
    GovernAgentKillSwitchService,
)
from services.govern_fleet_actions_service import GovernFleetActionsService

ACCOUNT = "123456789012"
REGION = "us-east-1"
REASON = "incident 4471 containment"

# The reference account's shape, shrunk, as in tests/test_govern_fleet_actions.py: one role
# carrying three agents (two of them AVA's own machinery) plus a single-occupant role.
SHARED_ROLE = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0"
LONE_ROLE = "AmazonBedrockAgentCoreSDKRuntime-us-east-1-4c8cacf589"

FLEET = {
    # agent_id -> (name, role_name)
    "agentcore-r1": ("dora_specialist", SHARED_ROLE),
    "agentcore-r2": ("universal_router", SHARED_ROLE),
    "agentcore-r3": ("ava_strands_eval", SHARED_ROLE),
    "agentcore-r4": ("governance_automation", LONE_ROLE),
}


class _RecordedIam:
    """A stubbed IAM client that remembers every operation called through it.

    `calls` is the measurement behind every "nothing was written" assertion in this file.
    See the module docstring for why the Stubber cannot be that measurement on its own.
    """

    def __init__(self, client) -> None:
        self._client = client
        self.calls: list[str] = []

    def __getattr__(self, name):
        attr = getattr(self._client, name)
        if not callable(attr):
            return attr

        def _wrapped(*args, **kwargs):
            self.calls.append(name)
            return attr(*args, **kwargs)

        return _wrapped

    @property
    def writes(self) -> list[str]:
        """Calls that MUTATE IAM. A `list_role_policies` is not a write."""
        return [c for c in self.calls if c.startswith(("put_", "delete_", "attach_", "update_"))]


def _iam():
    """A `(Stubber, recorded client)` pair over one boto3 IAM client.

    The Stubber is activated on the underlying client's event system, so calls made through
    the recorder are stubbed exactly as direct ones would be.
    """
    client = boto3.client(
        "iam",
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )
    return Stubber(client), _RecordedIam(client)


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


def _killswitch(iam) -> GovernAgentKillSwitchService:
    ks = GovernAgentKillSwitchService(region=REGION)

    def _resolve(agent_id, region=None):
        if agent_id in FLEET:
            name, role = FLEET[agent_id]
            return _role_arn(role), "agentcore-runtime", name, None
        return None, "agentcore-runtime", None, "ResourceNotFoundException"

    # The same callable `arm()` re-reads immediately before the write, so the role a plan
    # analyses is the role a live run targets - the seam the service's own race guard
    # checks.
    ks.resolve_execution_role = _resolve
    ks._iam = lambda: iam
    return ks


def _fleet(iam) -> GovernFleetActionsService:
    svc = GovernFleetActionsService(region=REGION)
    svc._killswitch = _killswitch(iam)
    svc._agentcore_svc.get_agents = _discovered
    return svc


class _NeverCalled:
    """A service stand-in whose every attribute access fails the test.

    Used where the assertion is that the handler body is NEVER REACHED - a 403 from the
    role gate, or a 422 from request validation. Asserting on the status code alone would
    pass just as well if the write had happened and the response had been thrown away.
    """

    def __init__(self, label: str) -> None:
        self._label = label

    def __getattr__(self, item):  # pragma: no cover - the test fails if this runs
        raise AssertionError(
            f"{self._label}.{item} was reached; the request should have been rejected "
            "before the handler body ran"
        )


def _as_role(monkeypatch, role: Role) -> None:
    """Pin the role the RBAC dependency resolves, whatever auth is configured.

    `core.rbac._extract_role` is the single function `require_role`'s checker consults
    (via `to_thread.run_sync`, looked up as a module global at call time). Patching it
    sits BELOW the dev-auth bypass, the Cognito JWKS path and the `x-user-role` header, so
    these tests state a role directly and do not depend on `USE_DEV_AUTH`, `ENVIRONMENT`
    or a token. `monkeypatch.setattr` raises if the name ever goes away, so a rename
    breaks this loudly instead of silently granting ADMIN.
    """
    monkeypatch.setattr(rbac, "_extract_role", lambda _request: role)


# The two durable-audit seams this file MUST stub. Named once, because the stub and the
# guard test below have to refer to the same set, and because a rename that got past both
# would send every live-run test in this file to a real DynamoDB table.
_AUDIT_SEAMS = ("_record_killswitch", "_record_fleet")


def _stub_durable_audit(monkeypatch, sink: list) -> None:
    """Replace the control-action audit recorders with pass-throughs that record into `sink`.

    NOT optional, and not tidiness. `_record_fleet` / `_record_killswitch` call
    `GovernControlAuditService.record_*`, which `append()`s to AVA's REAL `GOVERN_AUDIT`
    DynamoDB table in `region_config.table_region("GOVERN_AUDIT")`. Both helpers wrap that
    in `except Exception`, so an unstubbed test fails silently in the only direction that
    matters. Measured on this host before the stub existed: a live-run test logged
    `botocore.credentials: Found credentials in shared credentials file` and NO audit
    failure - so the write went out. A test for a destructive endpoint must not append rows
    to the system of record it is pretending to exercise.

    `sink` receives `(kind, action)` per call, so the "act, then audit" ordering is still
    assertable without the write. Both real helpers return the response unchanged on an
    audit failure, which is what the pass-through imitates; the response is found by duck
    type rather than position, because the two helpers put it in different places.
    """

    def _recorder(kind: str):
        def _rec(action, endpoint, *args, **kwargs):
            sink.append((kind, getattr(action, "value", action)))
            for candidate in args:
                if hasattr(candidate, "dry_run"):
                    return candidate
            raise AssertionError("no response object was passed to the audit recorder")

        return _rec

    for name in _AUDIT_SEAMS:
        # raising=False so a rename in the in-flight audit work does not redden all of
        # these tests at once; `test_the_durable_audit_seams_this_file_stubs_still_exist`
        # is what turns such a rename into one loud failure instead of a silent live write.
        monkeypatch.setattr(
            routes, name, _recorder(name.removeprefix("_record_")), raising=False,
        )


def _client(
    monkeypatch, *, killswitch=None, fleet=None, role: Role = Role.ADMIN,
    audit: Optional[list] = None,
) -> TestClient:
    _as_role(monkeypatch, role)
    _stub_durable_audit(monkeypatch, audit if audit is not None else [])
    if killswitch is not None:
        monkeypatch.setattr(routes, "_service", lambda: killswitch)
    if fleet is not None:
        monkeypatch.setattr(routes, "_fleet_service", lambda: fleet)
    app = FastAPI()
    app.include_router(routes.router)
    # raise_server_exceptions stays default (True): an unexpected exception inside a
    # handler must surface as a test failure, not as a 500 an assertion could mistake for
    # a refusal.
    return TestClient(app)


def test_the_durable_audit_seams_this_file_stubs_still_exist():
    """A rename here silently turns every live-run test in this file into a real DB write.

    `_stub_durable_audit` patches with `raising=False` so the in-flight audit work can
    rename these without reddening 34 tests at once. This is the one test that must go red
    instead, and it is the reason that leniency is safe.
    """
    for name in _AUDIT_SEAMS:
        assert callable(getattr(routes, name, None)), (
            f"api/routes/govern_agent_killswitch.py no longer defines {name}; "
            "update _stub_durable_audit or these tests will write to the real "
            "GOVERN_AUDIT table"
        )


ARM = "/govern/agent-killswitch/agentcore-r1/arm"
DISARM = "/govern/agent-killswitch/agentcore-r1/disarm"
STATE = "/govern/agent-killswitch/agentcore-r1/state"
RESTRICT = "/govern/agent-killswitch/fleet/restrict-role"
KILL = "/govern/agent-killswitch/fleet/kill"


def _limbs(body: dict) -> dict:
    return {limb["limb"]: limb["outcome"] for limb in body["limbs"]}


# ═════════════════ 1. dry_run defaults TRUE on the wire, not just in Python ═════════════


def test_an_arm_body_that_omits_dry_run_is_a_plan_and_writes_nothing(monkeypatch):
    """The whole safety property, stated at the layer a client actually uses."""
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam))
        r = c.post(ARM, json={"reason": REASON})

    assert r.status_code == 200
    body = r.json()
    assert body["dry_run"] is True
    assert body["armed"] is False
    # Crosses the contract the model documents: on a dry run no limb may read APPLIED.
    assert "applied" not in set(_limbs(body).values())
    assert _limbs(body)["access_revocation"] == "planned"
    assert "DRY RUN" in (body["note"] or "")
    # The measurement, not an inference from the response: IAM was not touched at all.
    assert iam.calls == []
    stub.assert_no_pending_responses()


def test_an_explicit_dry_run_false_on_arm_does_write(monkeypatch):
    """The other side of the boundary, so the default test is not equal by construction.

    Without this, a `dry_run` default of False would still pass the test above for the
    wrong reason on any build where the write silently did nothing.
    """
    stub, iam = _iam()
    stub.add_response("put_role_policy", {})
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam))
        r = c.post(ARM, json={"reason": REASON, "dry_run": False})

    assert r.status_code == 200
    body = r.json()
    assert body["dry_run"] is False
    assert body["armed"] is True
    assert _limbs(body)["access_revocation"] == "applied"
    assert iam.writes == ["put_role_policy"]
    stub.assert_no_pending_responses()


def test_a_disarm_with_no_query_string_is_a_plan_and_writes_nothing(monkeypatch):
    """`dry_run` is a QUERY param here, not a body field. Its default must still be True."""
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam))
        r = c.post(DISARM)

    assert r.status_code == 200
    body = r.json()
    assert body["dry_run"] is True
    assert "applied" not in set(_limbs(body).values())
    assert iam.calls == []
    stub.assert_no_pending_responses()


def test_an_explicit_dry_run_false_on_disarm_does_delete_the_policy(monkeypatch):
    stub, iam = _iam()
    stub.add_response("delete_role_policy", {})
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam))
        r = c.post(f"{DISARM}?dry_run=false")

    assert r.status_code == 200
    assert r.json()["dry_run"] is False
    assert _limbs(r.json())["access_revocation"] == "applied"
    assert iam.writes == ["delete_role_policy"]
    stub.assert_no_pending_responses()


def test_a_dry_run_false_in_the_DISARM_BODY_is_ignored(monkeypatch):
    """The arm/disarm asymmetry, pinned because it is invisible from either signature.

    Arm reads `dry_run` from the body; disarm reads it from the query string. A client that
    sends it in the body to disarm gets a PLAN. That is the fail-safe direction and it is
    why this is a test rather than a bug report - but it is also the kind of asymmetry
    somebody "tidies up" into a body field without realising which way the default then
    falls for every existing caller.
    """
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam))
        r = c.post(DISARM, json={"dry_run": False})

    assert r.json()["dry_run"] is True
    assert iam.calls == []
    stub.assert_no_pending_responses()


@pytest.mark.parametrize("path", [RESTRICT, KILL])
def test_a_fleet_action_body_that_omits_dry_run_is_a_plan(monkeypatch, path):
    audit: list = []
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam), audit=audit)
        payload = {"reason": REASON}
        if path == RESTRICT:
            payload["agent_id"] = "agentcore-r1"
        r = c.post(path, json=payload)

    assert r.status_code == 200
    body = r.json()
    assert body["dry_run"] is True
    assert body["outcome"] == "planned"
    assert {t["outcome"] for t in body["targets"]} <= {"planned"}
    assert iam.calls == []
    # A PLAN is not a control action, so it writes no durable audit record. The matching
    # positive is in `test_a_live_fleet_kill_applies_once_acknowledged`; together they cross
    # the `if not body.dry_run:` branch the recorder sits behind.
    assert audit == []
    stub.assert_no_pending_responses()


# ══════════════════════ 2. the acknowledgement refusal, over HTTP ══════════════════════


def test_a_live_restrict_role_with_no_acknowledgement_field_is_refused(monkeypatch):
    """A body that simply does not carry `acknowledge_co_occupants`.

    This is the exact request `EmergencyControls.tsx` could never send, because it hardcoded
    the flag to true. The refusal must be a 200 with `outcome: refused` - not a 4xx, which a
    UI renders as a transient failure - and must name the agents that would have been
    stopped as collateral.
    """
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam))
        r = c.post(RESTRICT, json={
            "reason": REASON, "agent_id": "agentcore-r1", "dry_run": False,
        })

    assert r.status_code == 200
    body = r.json()
    assert body["outcome"] == "refused"
    assert body["targets"] == []
    refusal = body["refusal_reason"] or ""
    assert "is shared" in refusal
    assert "stops 3 agent(s), not the 1 you named" in refusal
    assert "universal_router" in refusal and "ava_strands_eval" in refusal
    assert "Nothing was attempted" in refusal
    # The blast radius is still published on a refusal: it is what the operator has to read
    # before they can acknowledge anything.
    assert body["blast_radius"]["agents"] == 3
    assert body["blast_radius"]["agents_requested"] == 1
    # Nothing was attempted, which is exactly what the refusal claims.
    assert iam.calls == []
    stub.assert_no_pending_responses()


def test_a_live_restrict_role_with_the_acknowledgement_FALSE_is_refused_identically(monkeypatch):
    """An explicit `false` and an absent field must behave the same.

    Separate from the test above on purpose. "Omitted" exercises the model default;
    "present and false" exercises the service predicate. A model default of True would pass
    only one of them.
    """
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam))
        r = c.post(RESTRICT, json={
            "reason": REASON, "agent_id": "agentcore-r1", "dry_run": False,
            "acknowledge_co_occupants": False,
        })

    assert r.json()["outcome"] == "refused"
    assert r.json()["targets"] == []
    assert iam.calls == []
    stub.assert_no_pending_responses()


def test_the_same_request_applies_once_the_acknowledgement_is_in_the_body(monkeypatch):
    """Crosses the branch: with the flag true, exactly one IAM write happens."""
    stub, iam = _iam()
    stub.add_response("put_role_policy", {})
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam))
        r = c.post(RESTRICT, json={
            "reason": REASON, "agent_id": "agentcore-r1", "dry_run": False,
            "acknowledge_co_occupants": True,
        })

    body = r.json()
    assert body["outcome"] == "applied"
    assert [t["outcome"] for t in body["targets"]] == ["applied"]
    assert len(body["targets"][0]["co_occupants"]) == 2
    assert iam.writes == ["put_role_policy"]
    stub.assert_no_pending_responses()


def test_an_unshared_role_needs_no_acknowledgement_over_http_either(monkeypatch):
    """The requirement is gated on the real blast radius, not demanded unconditionally.

    Here so that the refusal tests above cannot be satisfied by a blanket "always refuse a
    live run" - which would pass every one of them and be a different bug.
    """
    stub, iam = _iam()
    stub.add_response("put_role_policy", {})
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam))
        r = c.post(RESTRICT, json={
            "reason": REASON, "agent_id": "agentcore-r4", "dry_run": False,
        })

    body = r.json()
    assert body["outcome"] == "applied"
    assert body["targets"][0]["co_occupants"] == []
    assert iam.writes == ["put_role_policy"]
    stub.assert_no_pending_responses()


def test_a_live_fleet_kill_with_no_acknowledgement_field_is_refused(monkeypatch):
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam))
        r = c.post(KILL, json={"reason": REASON, "dry_run": False})

    body = r.json()
    assert r.status_code == 200
    assert body["outcome"] == "refused"
    assert body["targets"] == []
    assert "acknowledge_blast_radius" in (body["refusal_reason"] or "")
    assert iam.calls == []
    stub.assert_no_pending_responses()


def test_a_live_fleet_kill_applies_once_acknowledged(monkeypatch):
    """Two roles in the fixture, so two writes - the branch the refusal test suppresses."""
    audit: list = []
    stub, iam = _iam()
    stub.add_response("put_role_policy", {})
    stub.add_response("put_role_policy", {})
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam), audit=audit)
        r = c.post(KILL, json={
            "reason": REASON, "dry_run": False, "acknowledge_blast_radius": True,
        })

    # Act, then audit: the durable record is written for a LIVE run, exactly once.
    assert audit == [("fleet", "fleet_kill")]

    body = r.json()
    assert body["outcome"] == "applied"
    assert sorted(t["identifier"] for t in body["targets"]) == sorted([SHARED_ROLE, LONE_ROLE])
    assert {t["outcome"] for t in body["targets"]} == {"applied"}
    assert iam.writes == ["put_role_policy", "put_role_policy"]
    stub.assert_no_pending_responses()


def test_the_kill_UNDO_is_subject_to_the_same_acknowledgement(monkeypatch):
    """Removing a containment mid-incident is as consequential as applying one.

    An undo easier to fire than the action it reverses is a hole in the control, and the
    route docstring claims this symmetry explicitly.
    """
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam))
        r = c.post(f"{KILL}/undo", json={"reason": REASON, "dry_run": False})

    assert r.json()["outcome"] == "refused"
    assert r.json()["targets"] == []
    assert iam.calls == []
    stub.assert_no_pending_responses()


# ═══════════════ 3. a live arm requires what the route claims it requires ═══════════════


@pytest.mark.parametrize("bad_reason", ["", "short", "       ", "x" * 501])
def test_an_unacceptable_reason_is_422_and_the_service_is_never_reached(monkeypatch, bad_reason):
    """The audit record cannot be blank, and the check happens before anything runs.

    `_NeverCalled` is what makes this more than a status-code assertion: a 422 returned
    AFTER an arm would pass on the status alone.
    """
    c = _client(monkeypatch, killswitch=_NeverCalled("killswitch service"))
    r = c.post(ARM, json={"reason": bad_reason, "dry_run": False})
    assert r.status_code == 422


def test_a_body_with_no_reason_at_all_is_422(monkeypatch):
    c = _client(monkeypatch, killswitch=_NeverCalled("killswitch service"))
    assert c.post(ARM, json={}).status_code == 422


def test_exactly_the_minimum_reason_length_is_accepted(monkeypatch):
    """The boundary itself, so the rejection tests above are not passing on an off-by-one."""
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam))
        r = c.post(ARM, json={"reason": "12345678"})
    # 200 AND a plan. A bare status assertion would also be satisfied by a LIVE arm whose
    # IAM call failed, because a swallowed BotoCoreError still returns 200.
    assert r.status_code == 200
    assert r.json()["dry_run"] is True
    assert iam.calls == []


def test_a_live_arm_writes_the_audit_line_and_a_dry_run_does_not(monkeypatch, caplog):
    """The route's own audit record, and the branch that decides whether it exists.

    Both halves in one test deliberately: `if not body.dry_run: logger.warning(...)` is
    satisfiable by a test that only ever sends one value of `dry_run`.
    """
    stub, iam = _iam()
    stub.add_response("put_role_policy", {})
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam))

        with caplog.at_level(logging.WARNING, logger=routes.logger.name):
            c.post(ARM, json={"reason": REASON})
        assert not [r for r in caplog.records if "AGENT KILL SWITCH arm attempt" in r.message]

        caplog.clear()
        with caplog.at_level(logging.WARNING, logger=routes.logger.name):
            c.post(ARM, json={"reason": REASON, "dry_run": False})
        audit = [r for r in caplog.records if "AGENT KILL SWITCH arm attempt" in r.message]
        assert len(audit) == 1
        # The reason is in the record, which is the point of requiring one.
        assert REASON in (audit[0].getMessage())

    # Exactly one write across the two requests: the dry run made none.
    assert iam.writes == ["put_role_policy"]
    stub.assert_no_pending_responses()


@pytest.mark.parametrize(
    ("query", "expected"),
    [
        ("", None),                  # `?expected_role=` - a client serialising undefined
        ("   ", None),               # whitespace is no expectation either
        (SHARED_ROLE, SHARED_ROLE),  # a real statement is passed through UNCHANGED
    ],
)
def test_what_the_route_passes_as_expected_role(monkeypatch, query, expected):
    """`_expected_role_param` normalises an empty query string to None, and nothing else.

    Asserted on the value the ROUTE HANDS THE SERVICE, not on the response. That is
    deliberate: the service refuses any non-None `expected_role` that does not reduce to a
    legal role name (`ExpectedRoleUnusable`), so an empty string reaching it would refuse
    an arm during an incident over a query-string artefact. Reading the argument directly
    is the only way to pin a route-layer normalisation whose effect is otherwise visible
    only as the absence of a refusal.
    """
    seen: dict = {}

    class _Recorder:
        def arm(self, agent_id, body, requested_by=None, expected_role=None):
            seen["expected_role"] = expected_role
            seen["dry_run"] = body.dry_run
            from models.govern_agent_killswitch import AgentKillSwitchResponse

            return AgentKillSwitchResponse(
                agent_id=agent_id, dry_run=body.dry_run, limbs=[], armed=False,
                reason=body.reason,
            )

    c = _client(monkeypatch, killswitch=_Recorder())
    r = c.post(f"{ARM}?expected_role={query}", json={"reason": REASON})

    assert r.status_code == 200
    assert "expected_role" in seen, "the handler never ran"
    assert seen["expected_role"] == expected
    # And the body default still arrived as a plan, on the same request.
    assert seen["dry_run"] is True


def test_an_expected_role_the_agent_does_not_resolve_to_refuses_the_write(monkeypatch):
    """The anti-race guard, reached through the query string.

    A caller that showed an operator a role and a blast radius must send back the role it
    showed; approving a plan for one role and writing to another is what this closes.
    """
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam))
        wrong = c.post(f"{ARM}?expected_role={LONE_ROLE}", json={
            "reason": REASON, "dry_run": False,
        })
    assert wrong.status_code == 200
    assert _limbs(wrong.json())["access_revocation"] != "applied"
    assert wrong.json()["armed"] is False
    # The guard refused BEFORE the write, which is the only useful place to refuse.
    assert iam.calls == []
    stub.assert_no_pending_responses()

    # And the SAME request with the role the agent really resolves to goes through, so the
    # refusal above is the guard firing rather than the path being broken.
    ok_stub, ok_iam = _iam()
    ok_stub.add_response("put_role_policy", {})
    with ok_stub:
        c2 = _client(monkeypatch, killswitch=_killswitch(ok_iam))
        right = c2.post(f"{ARM}?expected_role={SHARED_ROLE}", json={
            "reason": REASON, "dry_run": False,
        })
    assert right.json()["armed"] is True
    assert ok_iam.writes == ["put_role_policy"]
    ok_stub.assert_no_pending_responses()


# ════════════════════════════ 4. the role gate on each route ════════════════════════════


@pytest.mark.parametrize("role", [Role.VIEWER, Role.OPERATOR])
def test_only_an_admin_can_arm_and_a_refusal_never_reaches_the_service(monkeypatch, role):
    """OPERATOR is the boundary the dependency actually branches on (`user_role < min_role`).

    A VIEWER-only test would still pass if the gate were lowered to OPERATOR, which is the
    one-step mistake worth catching.
    """
    c = _client(monkeypatch, killswitch=_NeverCalled("killswitch service"), role=role)
    assert c.post(ARM, json={"reason": REASON, "dry_run": False}).status_code == 403
    assert c.post(DISARM).status_code == 403


@pytest.mark.parametrize("role", [Role.VIEWER, Role.OPERATOR])
def test_only_an_admin_can_run_a_destructive_fleet_action(monkeypatch, role):
    c = _client(monkeypatch, fleet=_NeverCalled("fleet service"), role=role)
    assert c.post(KILL, json={"reason": REASON}).status_code == 403
    assert c.post(f"{KILL}/undo", json={"reason": REASON}).status_code == 403
    assert c.post(RESTRICT, json={"reason": REASON, "agent_id": "agentcore-r1"}).status_code == 403
    assert c.post(
        "/govern/agent-killswitch/fleet/log-only", json={"reason": REASON},
    ).status_code == 403
    assert c.post("/govern/agent-killswitch/fleet/pattern-filter", json={
        "reason": REASON, "guardrail_id": "ef8shal31gle", "pattern": "[0-9]{3}",
    }).status_code == 403


def test_a_viewer_can_still_READ_the_armed_state(monkeypatch):
    """The read is VIEWER on purpose: checking containment during an incident must not
    require the role that can cause one. Here so the tests above cannot be satisfied by
    locking the whole router to ADMIN."""
    stub, iam = _iam()
    stub.add_response(
        "list_role_policies", {"PolicyNames": [KILLSWITCH_POLICY_NAME]},
    )
    with stub:
        c = _client(monkeypatch, killswitch=_killswitch(iam), role=Role.VIEWER)
        r = c.get(STATE)

    assert r.status_code == 200
    assert r.json()["armed"] is True
    # A VIEWER read is a read: one `list_role_policies` and no mutation.
    assert iam.calls == ["list_role_policies"]
    assert iam.writes == []
    stub.assert_no_pending_responses()


def test_a_viewer_can_read_the_catalog_but_it_describes_no_grant_it_has(monkeypatch):
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam), role=Role.VIEWER)
        r = c.get("/govern/agent-killswitch/fleet/catalog")
    assert r.status_code == 200
    # Derived from the enum, not the literal 11 this used to assert: that literal had to be
    # edited when two rows were added, so it pinned the count rather than the coverage.
    assert len(r.json()["rows"]) == len(list(FleetActionId))
    assert {row["action"] for row in r.json()["rows"]} == {a.value for a in FleetActionId}
    assert iam.calls == []
    stub.assert_no_pending_responses()


def test_with_the_dev_auth_bypass_OFF_an_unauthenticated_arm_is_401(monkeypatch):
    """The only test here that goes through the real `_extract_role`.

    Every other role test patches it, which is what makes them independent of how auth is
    configured. This one proves the routes are genuinely behind authentication once the
    bypass is off - otherwise "independent of the bypass" could be true of tests that are
    all green against a router nobody is guarding.
    """
    monkeypatch.setattr(rbac, "_is_dev_auth_allowed", lambda: False)
    monkeypatch.setattr(routes, "_service", lambda: _NeverCalled("killswitch service"))
    app = FastAPI()
    app.include_router(routes.router)
    c = TestClient(app)

    assert c.post(ARM, json={"reason": REASON, "dry_run": False}).status_code == 401
    assert c.get(STATE).status_code == 401


# ═══════════════ 5. the generic executor cannot perform a destructive action ═══════════════


def test_the_generic_attempt_route_refuses_an_achievable_action(monkeypatch):
    """`POST /fleet/attempt/kill` must not kill the fleet.

    A generic executor reachable with a base request body - no target, no acknowledgement -
    is the exact shape the specific endpoints exist to replace. It is also only
    OPERATOR-gated, so a hole here would be a privilege hole as well as a safety one.
    """
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam), role=Role.OPERATOR)
        r = c.post("/govern/agent-killswitch/fleet/attempt/kill", json={"reason": REASON})

    assert r.status_code == 200
    body = r.json()
    assert body["outcome"] == "unavailable"
    assert body["targets"] == []
    assert "has its own endpoint" in (body["refusal_reason"] or "")
    assert body["missing"] is None
    assert iam.calls == []
    stub.assert_no_pending_responses()


def test_the_generic_attempt_route_still_explains_a_genuinely_unachievable_action(monkeypatch):
    """The branch the test above suppresses: for `throttle` there IS no mechanism, so the
    response carries `missing` and no refusal about endpoints."""
    stub, iam = _iam()
    with stub:
        c = _client(monkeypatch, fleet=_fleet(iam), role=Role.OPERATOR)
        r = c.post("/govern/agent-killswitch/fleet/attempt/throttle", json={"reason": REASON})

    body = r.json()
    assert body["outcome"] == "unavailable"
    assert body["missing"]
    assert "has its own endpoint" not in (body["refusal_reason"] or "")
    assert iam.calls == []
    stub.assert_no_pending_responses()

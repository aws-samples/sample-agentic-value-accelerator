"""`GET /govern/cost/caller-rules`: `provisioned` must be MEASURED, not parsed from prose.

THE DEFECT THIS FILE EXISTS FOR, found 2026-12-01 by an audit of what reads an absent table.
The route computed:

    provisioned = "not provisioned" not in note and "no caller-rule store is provisioned" not in note

...where `note` is produced by `core/caller_rule_store`. So a correctness-bearing boolean
depended on the exact WORDING of a string owned by another module, and a grep for
`list_caller_rules` or `CallerRulesResponse` across `tests/` returned ZERO hits. Rewording
that note - a change no reviewer would flag - silently flipped `provisioned` to True, and
`CallerRulesPanel.ruleStoreState` then falls through to `'readable'`, which renders

    "The rule store is provisioned and empty: no caller rule has been written."

...over a table that DOES NOT EXIST. Measured the same day: the table is absent in both
us-east-1 and us-east-2 on the demo account, so that sentence would have been live.

A believable empty answer is the single worst outcome for this module, because it is
indistinguishable from the truth by inspection. The fix is structural - `read_rules` returns
the DynamoDB outcome - and these are the tests that make the fix hold.

WHAT IS FAKED: only the boto3 seam, via `core.aws_clients.resource`. The real route, the real
`read_rules`, and the real response model all run.
"""

from __future__ import annotations

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import govern_cost as routes
from core import aws_clients, rbac, ttl_cache
from core.caller_rule_store import RULE_PK, read_rules
from core.rbac import Role

RULES = "/api/v1/govern/cost/caller-rules"
REGION = "us-east-2"
TABLE = "fsi-control-plane-govern-caller-rules"


@pytest.fixture(autouse=True)
def _clean_cache():
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


class _FakeTable:
    def __init__(self, items=None, error_code=None, note_items=None):
        self.items = items or []
        self.error_code = error_code

    def query(self, **_kw):
        if self.error_code:
            raise ClientError(
                {"Error": {"Code": self.error_code, "Message": "x"}}, "Query"
            )
        return {"Items": self.items}


def _wire(monkeypatch, table, *, table_name: str = TABLE) -> TestClient:
    class _Res:
        def Table(self, _name):  # noqa: N802 - boto3 resource API shape
            return table

    monkeypatch.setattr(aws_clients, "resource", lambda *_a, **_k: _Res())
    monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
    monkeypatch.setattr(
        routes, "_rule_store_args", lambda: (REGION, table_name)
    )
    app = FastAPI(title="t")
    app.include_router(routes.router, prefix="/api/v1")
    return TestClient(app)


# ───────────────── the two states that must never be confused ─────────────────


def test_a_MISSING_table_reports_provisioned_FALSE_on_the_wire():
    """The state the whole file is about: absent table, successful read, no rules CAN exist."""
    with pytest.MonkeyPatch.context() as mp:
        client = _wire(mp, _FakeTable(error_code="ResourceNotFoundException"))
        body = client.get(RULES).json()

    assert body["live"] is True, "a missing table is a SUCCESSFUL read of an empty rule set"
    assert body["provisioned"] is False, (
        "an absent table reported itself as provisioned; the surface would render 'the rule "
        "store is provisioned and empty' over a table that does not exist"
    )
    assert body["rules"] == []


def test_a_PROVISIONED_but_empty_table_reports_provisioned_TRUE():
    """THE DISCRIMINATING CASE. Both states return zero rules, so only this flag separates them.

    Without this test the one above could be satisfied by hardcoding `provisioned=False`.
    """
    with pytest.MonkeyPatch.context() as mp:
        client = _wire(mp, _FakeTable(items=[]))
        body = client.get(RULES).json()

    assert body["live"] is True
    assert body["provisioned"] is True, (
        "a real, empty table reported as unprovisioned - the opposite error, which tells an "
        "operator to run Terraform that has already been applied"
    )
    assert body["rules"] == []


def test_REWORDING_THE_NOTE_CANNOT_CHANGE_PROVISIONED():
    """THE REGRESSION TEST FOR THE ACTUAL DEFECT.

    The old implementation read `provisioned` out of `note`. This replaces the note with text
    containing NEITHER of the two fragments the old code searched for, while leaving the
    DynamoDB outcome unchanged. Under the old code `provisioned` flipped to True. Under the
    structural implementation the note is irrelevant to the flag.

    Patching the note rather than editing the module is deliberate: it reproduces exactly the
    change a future author would make - improving some prose - and proves it is now harmless.
    """
    from core import caller_rule_store as store

    with pytest.MonkeyPatch.context() as mp:
        real = store.read_rules

        def _reworded(region, table_name):
            read = real(region, table_name)
            return store.CallerRuleRead(
                read.rules,
                "this deployment has never run the rule-store Terraform",  # neither fragment
                read.provisioned,
            )

        mp.setattr(store, "read_rules", _reworded)
        client = _wire(mp, _FakeTable(error_code="ResourceNotFoundException"))
        body = client.get(RULES).json()

    assert "not provisioned" not in body["note"], "the fixture must not contain the old fragment"
    assert "no caller-rule store is provisioned" not in body["note"]
    assert body["provisioned"] is False, (
        "rewording the note changed `provisioned` - the flag is still derived from prose"
    )


def test_a_DENIED_read_is_not_live_and_claims_no_absence():
    """`live: false` is the surface's first branch, so it renders 'unreadable' regardless.

    The flag must still not assert the store is ABSENT, because "no rules can exist" and "we
    could not find out whether any exist" are opposite claims.
    """
    with pytest.MonkeyPatch.context() as mp:
        client = _wire(mp, _FakeTable(error_code="AccessDeniedException"))
        body = client.get(RULES).json()

    assert body["live"] is False
    assert body["rules"] == []
    assert body["provisioned"] is True, (
        "an unreadable store was reported as measured-absent, which publishes 'no rules can "
        "exist' about an estate we could not see"
    )
    assert "could not be read" in body["note"]


def test_no_configured_table_is_unreadable_not_absent():
    with pytest.MonkeyPatch.context() as mp:
        client = _wire(mp, _FakeTable(items=[]), table_name="")
        body = client.get(RULES).json()

    assert body["live"] is False
    assert body["provisioned"] is True, "an unconfigured table is UNKNOWN, not measured-absent"


def test_rules_are_carried_through_with_their_claims():
    """A rule that claims overhead or reclassifies a caller must survive to the wire."""
    with pytest.MonkeyPatch.context() as mp:
        client = _wire(
            mp,
            _FakeTable(
                items=[
                    {
                        "pk": RULE_PK,
                        "pattern": "svc-billing",
                        "use_case_id": "uc-1234567890",
                        "label": "Billing",
                        "claims_overhead": True,
                    }
                ]
            ),
        )
        body = client.get(RULES).json()

    assert body["live"] is True and body["provisioned"] is True
    assert len(body["rules"]) == 1
    row = body["rules"][0]
    assert row["pattern"] == "svc-billing"
    assert row["claims_overhead"] is True, (
        "a rule that CLAIMS OVERHEAD is materially different from an ordinary mapping and a "
        "reader cannot tell from the pattern alone"
    )


# ───────────────── the store's tri-state, directly ─────────────────


def test_read_rules_provisioned_is_TRI_STATE(monkeypatch):
    """True / False / None, and None must never be collapsed into False.

    `provisioned is not False` is what the route projects onto the wire, so the difference
    between None and False is exactly the difference between "we could not look" and "it is
    not there".
    """
    class _Res:
        def __init__(self, table):
            self._t = table

        def Table(self, _name):  # noqa: N802
            return self._t

    def wire(table):
        monkeypatch.setattr(aws_clients, "resource", lambda *_a, **_k: _Res(table))

    wire(_FakeTable(items=[]))
    assert read_rules(REGION, TABLE).provisioned is True, "a successful query proves it exists"

    wire(_FakeTable(error_code="ResourceNotFoundException"))
    absent = read_rules(REGION, TABLE)
    assert absent.provisioned is False, "DynamoDB said it is not there; that is a measurement"
    assert absent.rules == [], "...and a missing table is the empty rule set, not a failure"

    wire(_FakeTable(error_code="AccessDeniedException"))
    denied = read_rules(REGION, TABLE)
    assert denied.provisioned is None, (
        "a denied read was reported as measured-absent; nothing was learned about the table"
    )
    assert denied.rules is None

    wire(_FakeTable(error_code="ThrottlingException"))
    assert read_rules(REGION, TABLE).provisioned is None

    # No table configured: nothing was read at all.
    assert read_rules(REGION, "").provisioned is None


def test_a_NON_ClientError_failure_is_also_UNKNOWN(monkeypatch):
    """THE BRANCH A MUTATION FOUND UNCOVERED, and the gap was real.

    `AccessDeniedException` and `ThrottlingException` are both `ClientError`, so every test
    above lands in the `except ClientError` arm. The separate `except (BotoCoreError,
    ValueError)` arm - a connection failure, an endpoint resolution failure, a malformed
    response - was reached by NOTHING, so collapsing its `provisioned` to False survived the
    sweep silently.

    That matters beyond coverage arithmetic: a transport failure is the MOST likely way this
    read breaks in production, and it is the one where publishing "no rules can exist" would
    be most wrong.
    """
    from botocore.exceptions import EndpointConnectionError

    class _Exploding:
        def query(self, **_kw):
            raise EndpointConnectionError(endpoint_url="https://dynamodb.invalid")

    class _Res:
        def Table(self, _name):  # noqa: N802
            return _Exploding()

    monkeypatch.setattr(aws_clients, "resource", lambda *_a, **_k: _Res())
    read = read_rules(REGION, TABLE)
    assert read.rules is None, "a transport failure is not an empty rule set"
    assert read.provisioned is None, (
        "a connection failure was reported as measured-absent; nothing was learned about "
        "whether the table exists"
    )
    assert "could not be read" in read.note


def test_load_rules_still_returns_exactly_two_values(monkeypatch):
    """The wrapper must stay a PAIR: three call sites unpack it, one returns it onward.

    Widening it in place would have changed a contract two modules away from the defect. If
    someone later widens `load_rules` itself, this fails rather than those callers breaking
    at runtime.
    """
    from core.caller_rule_store import load_rules

    class _Res:
        def Table(self, _name):  # noqa: N802
            return _FakeTable(items=[])

    monkeypatch.setattr(aws_clients, "resource", lambda *_a, **_k: _Res())
    got = load_rules(REGION, TABLE)
    assert isinstance(got, tuple) and len(got) == 2, f"load_rules returned {got!r}"
    rules, note = got  # must not raise
    assert rules == [] and note == ""

"""An approval decision must JOIN to a use case, and a zero must never lie about it.

WHY THIS FILE EXISTS
--------------------
`models/govern_use_case_gates.py` CARRIED one blocker string, `_NO_APPROVALS_JOIN`, on two
requirements - REQ-17 "MRM committee review completed" and REQ-20 "Approval decision
recorded" - and stated it verbatim:

    "No approval record joins to a use case. `/api/v1/approval-requests` and
     `services/approval_policy_engine.py` carry no use-case field (grepped: zero hits for
     `use_case`), so a committee decision cannot be attributed to this use case."

TENSE CORRECTED 2026-11-29, because the present tense was doing real damage. Both of those
requirements now name a real signal - `:578` and `:639` of that file both read
`"approval-requests:scope_use_case_id -> GovernUseCaseApprovalService.get_approvals"` - and
`_NO_APPROVALS_JOIN` itself is DEFINED AND REFERENCED BY NOTHING (verified: the only code
occurrence in the whole backend is its own assignment at `:259`; the other three hits are
prose in this docstring and in `models/govern_use_case_approvals.py`). So a reader who came
here to find out whether the join exists was told, in the present tense, that it does not.
The quote is kept because a correction that deletes what it supersedes is the thing the
next author re-derives from scratch.

The same claim was still being PUBLISHED, and rendered, from a third place until the same
day: `models/govern_use_case_evidence.py` bound item `EV-CTL-04` to `SOURCE_NONE` with
`static_gap_kind=NO_SIGNAL` - the only kind that reaches `not-collectable`, i.e. "no work on
this use case will ever close it". It is `JOIN_NOT_WIRED` against the signal above now.

What this file pins is that the join is TRUSTWORTHY, because a join key that is merely
present is the failure this repo has already paid for twice - though BOTH of those examples
have since been fixed too, and the sentence is kept with that noted rather than rewritten,
because the FAILURE SHAPE is what makes this file's six sections worth reading:
`BusinessCase.scope_use_case_id` was declared, validated, had a backend writer and was never
populated by any frontend path (REQ-05's recorded blocker; a picker in
`frontend/src/components/business_cases/BusinessCaseDrawer.tsx` landed in `65470b9a` and 1 of
7 stored cases is attributed), and `Deployment.scope_use_case_id` was the same story one
table over (a picker in `frontend/src/components/DeploymentCreate.tsx` landed in `b47695a6`;
the table still held 0 rows when last measured 2026-11-24).

THE SIX WAYS THIS COULD GO WRONG QUIETLY, one section each below
----------------------------------------------------------------
1. A MALFORMED id collapsing to None instead of raising. "No use case" and "a broken
   reference to a use case" render identically downstream and only one is the operator's
   fault, so a typo must be a 422 at the boundary - never a None in the store.

2. A NULL OR AN EMPTY STRING instead of an omission. boto3 serialises `None` as a DynamoDB
   NULL, which is a STORED VALUE asserting the row is attributed to nothing in particular -
   a different claim from "not attributed". It also breaks harder later: once a GSI is keyed
   on the attribute, a NULL or "" key value makes DynamoDB reject the WHOLE PutItem.

3. ATTRIBUTION OR PROVENANCE LOST ON UPDATE. The attribute endpoint must not re-put an item
   assembled from `RequestCreate`: `enqueue_approval` writes ~20 attributes this module
   never models (`verdict_snapshot`, `policy_read_ok`, `registry_record_arn`, ...) and
   `tests/test_approval_queue_records_why.py` exists to defend exactly those. A re-put would
   delete them silently.

4. AN AUTO-APPROVED AUDIT ROW COUNTING AS A DECISION. `enqueue_approval` writes rows with
   `status="approved"` and a synthetic decision entry whose own stored comment can read
   "AUTO-APPROVED WITHOUT CONSULTING THE APPROVAL POLICY ENGINE". By shape it is identical
   to a decision an approver recorded. Counting it would read a governance decision off a
   row that says, in its own text, that nothing decided it.

5. AN UNATTRIBUTED ROW MAKING A ZERO LOOK MEASURED. The attribute is sparse, so an
   unattributed decision could be about any use case. Every per-use-case count must travel
   with the store-wide unattributed remainder.

6. A TRUNCATED READ PUBLISHED AS A NUMBER. The table has one hash key and no index, so
   enumeration is a Scan. A short read LOWERS the attributed count, which a gate reads as
   "no decision recorded" - a false UNMET.

Faked by hand. This repo uses neither moto nor responses, and `tests/conftest.py` blocks
real DynamoDB traffic at the transport (251 rows once reached a live table).
"""

from __future__ import annotations

import ast
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core.model_decision_store import (
    DECISION_PROVENANCE_AUTO,
    DECISION_PROVENANCE_RECORDED,
    DECISION_PROVENANCE_UNKNOWN,
    row_decision_provenance,
    row_is_decided,
    row_review_body,
    row_scope_use_case_id,
)
from core.ttl_cache import clear_all
from core.use_case_scope import scope_item_attrs
from models.govern_use_case_approvals import (
    ApprovalDecisionRecord,
    ApprovalScopeCoverage,
    UseCaseApprovalsResponse,
)
from services.govern_use_case_approval_service import (
    ApprovalScopeRead,
    GovernUseCaseApprovalService,
)

SRC = Path(__file__).resolve().parents[1] / "src"

_UC = "uc-a1b2c3d4e5"
_UC_OTHER = "uc-0f1e2d3c4b"
_TABLE = "fake-approval-requests"


# ===========================================================================
# Fakes
# ===========================================================================


class FakeApprovalTable:
    """A `request_id`-keyed Table supporting get/put/update/scan.

    `update_item` really applies the `SET` expression rather than recording it, because
    section 3's whole question is what the stored item looks like AFTERWARDS - a fake that
    only recorded the call could not tell a targeted SET from a destructive re-put.
    """

    def __init__(self, rows: Optional[List[dict]] = None) -> None:
        self.rows: List[dict] = [dict(r) for r in (rows or [])]
        self.puts: List[dict] = []
        self.updates: List[dict] = []
        self.scan_calls = 0
        #: Set to split the scan into pages so truncation is reachable.
        self.page_size: Optional[int] = None

    def put_item(self, Item: dict):  # noqa: N803 - boto3's own parameter name
        self.puts.append(dict(Item))
        self.rows = [r for r in self.rows if r.get("request_id") != Item.get("request_id")]
        self.rows.append(dict(Item))
        return {}

    def get_item(self, Key: dict):  # noqa: N803
        for r in self.rows:
            if r.get("request_id") == Key.get("request_id"):
                return {"Item": dict(r)}
        return {}

    def update_item(self, **kw):
        self.updates.append(kw)
        rid = kw["Key"]["request_id"]
        names = kw.get("ExpressionAttributeNames") or {}
        values = kw.get("ExpressionAttributeValues") or {}
        expr = kw["UpdateExpression"]
        assignments = expr.split("SET", 1)[1].split(",")
        target = None
        for r in self.rows:
            if r.get("request_id") == rid:
                target = r
                break
        assert target is not None, "update_item on a row that does not exist"
        for piece in assignments:
            left, right = (p.strip() for p in piece.split("=", 1))
            attr = names.get(left, left)
            target[attr] = values[right]
        return {"Attributes": dict(target)}

    def scan(self, **kw):
        self.scan_calls += 1
        start = int((kw.get("ExclusiveStartKey") or {}).get("i", 0))
        if self.page_size is None:
            return {"Items": [dict(r) for r in self.rows]}
        page = self.rows[start : start + self.page_size]
        out: Dict[str, Any] = {"Items": [dict(r) for r in page]}
        if start + len(page) < len(self.rows):
            out["LastEvaluatedKey"] = {"i": start + len(page)}
        return out


def _client(monkeypatch, table: FakeApprovalTable, role: str = "ADMIN") -> TestClient:
    """TestClient over just the approval-requests router, bound to `table`.

    PATCHES WHAT THE SOURCE DOES. `_table` is the real accessor in
    `api/routes/approval_requests.py`; a guessed name (`_approvals_table`, `_ddb`) would be
    a no-op that reads as a precaution, and `tests/conftest.py` would then block the real
    client - which is the only reason this is correct rather than quietly writing to AWS.

    AUTHORIZATION IS STATED, NOT INHERITED. `core.rbac._extract_role` is what
    `require_role`'s checker consults, looked up as a module global at call time, so
    patching it sits BELOW the dev-auth bypass and the JWKS path.
    """
    from api.routes import approval_requests as routes
    from core import rbac
    from core.rbac import Role

    monkeypatch.setattr(rbac, "_extract_role", lambda _request: getattr(Role, role))
    monkeypatch.setattr(routes, "_table", lambda: table)
    monkeypatch.setattr(routes.settings, "APPROVAL_REQUESTS_TABLE_NAME", _TABLE, raising=False)
    # The spine hook is a cache drop with a resource_kind guard; it imports a heavy service
    # for `resource_kind == "model"` rows only. Neutered so a test choosing that kind does
    # not pay an import, and so a failure in it cannot be mistaken for a failure here.
    monkeypatch.setattr(routes, "_invalidate_model_spine", lambda *a, **k: None)
    app = FastAPI()
    app.include_router(routes.router)
    return TestClient(app)


def _create(client: TestClient, **over) -> Any:
    body = {"resource_kind": "application", "resource_id": "agent-1", "action": "deploy"}
    body.update(over)
    return client.post("/approval-requests", json=body)


def _row(**over) -> dict:
    """A stored queue row with the shape `enqueue_approval` writes."""
    row = {
        "request_id": "r-1",
        "resource_kind": "registry_record:mcp",
        "resource_id": "rec-1",
        "resource_label": "Thing",
        "action": "publish",
        "status": "pending",
        "decisions": [],
        "created_at": "2026-11-20T00:00:00+00:00",
        "updated_at": "2026-11-20T00:00:00+00:00",
        "requested_by": "alice@example.com",
        "required_role": "OPERATOR",
        "policy_id": "",
        "policy_name": "AVA Registry: MCP publish",
        "governed": False,
        "policy_evaluated": True,
        "policy_read_ok": True,
        "policy_reason": "no rule matched",
        "verdict_snapshot": {"rule": "none"},
        "registry_record_id": "rec-1",
        "registry_record_arn": "",
    }
    row.update(over)
    return row


def _decided(outcome: str, provenance: Optional[str], **over) -> dict:
    decision: Dict[str, Any] = {
        "by": "bob@example.com",
        "outcome": outcome,
        "comment": "ok",
        "at": "2026-11-21T00:00:00+00:00",
    }
    if provenance is not None:
        decision["provenance"] = provenance
    return _row(status=outcome, decisions=[decision], **over)


def _svc(table: FakeApprovalTable) -> GovernUseCaseApprovalService:
    clear_all()
    svc = GovernUseCaseApprovalService(table_name=_TABLE, region="us-east-1")
    svc._table = table
    return svc


@pytest.fixture(autouse=True)
def _clean_cache():
    clear_all()
    yield
    clear_all()


# ===========================================================================
# 1. The field exists, normalises, and REFUSES a broken reference
# ===========================================================================


def test_the_create_payload_accepts_a_use_case_anchor():
    from api.routes.approval_requests import RequestCreate

    req = RequestCreate(
        resource_kind="model", resource_id="m", action="register", scope_use_case_id=_UC
    )
    assert req.scope_use_case_id == _UC


@pytest.mark.parametrize("raw", ["UC-A1B2C3D4E5", " uc-a1b2c3d4e5 ", "Uc-A1b2C3d4E5"])
def test_the_anchor_is_stripped_and_lowercased(raw):
    """So the `pk = USECASE#<id>` lookup and every join stay exact matches."""
    from api.routes.approval_requests import RequestCreate

    req = RequestCreate(
        resource_kind="model", resource_id="m", action="register", scope_use_case_id=raw
    )
    assert req.scope_use_case_id == _UC


@pytest.mark.parametrize("blank", [None, "", "   "])
def test_a_blank_anchor_becomes_none_not_an_empty_string(blank):
    """An unattributed request is a FACT, not an error - but it must not be a sentinel."""
    from api.routes.approval_requests import RequestCreate

    req = RequestCreate(
        resource_kind="model", resource_id="m", action="register", scope_use_case_id=blank
    )
    assert req.scope_use_case_id is None


@pytest.mark.parametrize(
    "bad",
    [
        "kyc_banking",          # a Foundry slug: a different namespace entirely
        "uc-xyz",               # right prefix, wrong body
        "uc-a1b2c3d4e",         # 9 hex, off by one
        "uc-a1b2c3d4e5f",       # 11 hex
        "uc-A1B2C3D4E5G",       # not hex
        "USECASE#uc-a1b2c3d4e5",  # the storage key, not the id
        12345,
    ],
)
def test_a_malformed_reference_is_refused_not_quietly_dropped(bad):
    from api.routes.approval_requests import RequestCreate

    with pytest.raises(ValidationError):
        RequestCreate(
            resource_kind="model", resource_id="m", action="register", scope_use_case_id=bad
        )


def test_the_error_names_the_expected_shape_and_the_value_received():
    """A 422 that does not say what was wrong sends the caller to guess."""
    from api.routes.approval_requests import RequestCreate

    with pytest.raises(ValidationError) as exc:
        RequestCreate(
            resource_kind="model",
            resource_id="m",
            action="register",
            scope_use_case_id="kyc_banking",
        )
    message = str(exc.value)
    assert "uc-[0-9a-f]{10}" in message
    assert "kyc_banking" in message


def test_the_approval_anchor_uses_the_same_coercion_as_an_incident():
    """ONE coercion, so a typo behaves identically on every surface that accepts one.

    Asserted on BEHAVIOUR over a table that crosses every branch, not on an import line -
    an import assertion is satisfied by the import itself even if the field then used a
    second, divergent validator.
    """
    from api.routes.approval_requests import RequestCreate
    from models.govern_operations import IncidentCreate

    for raw in ["UC-A1B2C3D4E5", " uc-a1b2c3d4e5 ", None, "", "   "]:
        approval = RequestCreate(
            resource_kind="m", resource_id="m", action="register", scope_use_case_id=raw
        ).scope_use_case_id
        incident = IncidentCreate(title="t", scope_use_case_id=raw).scope_use_case_id
        assert approval == incident, raw
    for bad in ["kyc_banking", "uc-xyz", "uc-a1b2c3d4e"]:
        with pytest.raises(ValidationError):
            RequestCreate(
                resource_kind="m", resource_id="m", action="register", scope_use_case_id=bad
            )
        with pytest.raises(ValidationError):
            IncidentCreate(title="t", scope_use_case_id=bad)


def test_review_body_is_bounded():
    """Unbounded free text on a row that is scanned whole is a growth path with no ceiling."""
    from api.routes.approval_requests import RequestCreate

    with pytest.raises(ValidationError):
        RequestCreate(
            resource_kind="m", resource_id="m", action="register", review_body="x" * 121
        )


# ===========================================================================
# 2. SPARSE: an omission, never a NULL and never an empty string
# ===========================================================================


def test_the_shared_helper_omits_rather_than_nulls():
    assert scope_item_attrs(None) == {}
    assert scope_item_attrs("") == {}
    assert scope_item_attrs("   ") == {}
    assert scope_item_attrs(_UC) == {"scope_use_case_id": _UC}


def test_the_shared_helper_drops_a_value_that_is_not_an_anchor():
    """The one behavioural difference from the two `_scope_attrs` it replaced.

    `enqueue_approval` takes this as a plain keyword with NO pydantic boundary in front of
    it, so a malformed value cannot be refused with a 422 from there. Promoting it would put
    a typo into the attribute every later reader joins on; dropping it leaves the row
    honestly unattributed.
    """
    assert scope_item_attrs("kyc_banking") == {}
    assert scope_item_attrs("uc-xyz") == {}
    assert scope_item_attrs(12345) == {}


def test_the_two_existing_scope_helpers_delegate_to_the_one_definition():
    """Behaviour, over a table that crosses every branch - not an import assertion.

    Both `govern_operations_service._scope_attrs` and `evaluation_service._scope_attrs`
    documented themselves as "deliberately identical" and were maintained by hand. The
    approval store and the conditions store would have made four hand-kept copies of one
    sparse-write rule, which is four places it can stop being sparse.
    """
    from services.evaluation_service import _scope_attrs as eval_attrs
    from services.govern_operations_service import _scope_attrs as ops_attrs

    for raw in [None, "", "   ", _UC, "UC-A1B2C3D4E5", "kyc_banking", "uc-xyz", 12345]:
        expected = scope_item_attrs(raw)
        assert ops_attrs(raw) == expected, raw
        assert eval_attrs(raw) == expected, raw


def test_a_scoped_create_stores_a_top_level_attribute(monkeypatch):
    table = FakeApprovalTable()
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = _create(client, scope_use_case_id=_UC, review_body="MRM Committee")

    assert resp.status_code == 201, resp.text
    assert resp.json()["scope_use_case_id"] == _UC
    stored = table.puts[0]
    assert stored["scope_use_case_id"] == _UC
    assert stored["review_body"] == "MRM Committee"


@pytest.mark.parametrize("omitted", [{}, {"scope_use_case_id": None}, {"scope_use_case_id": ""}])
def test_an_unattributed_create_stores_no_scope_attribute_at_all(monkeypatch, omitted):
    """Not "", not NULL, ABSENT. A NULL is a stored value making a different claim, and once
    a GSI is keyed on this attribute it makes DynamoDB reject the whole PutItem."""
    table = FakeApprovalTable()
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = _create(client, **omitted)

    assert resp.status_code == 201, resp.text
    stored = table.puts[0]
    assert "scope_use_case_id" not in stored
    assert [k for k in stored if "scope" in k] == []


@pytest.mark.parametrize("blank", [None, "", "   "])
def test_an_unnamed_review_body_stores_no_attribute_at_all(monkeypatch, blank):
    """A stored `review_body: ""` reads as "a body decided this and nobody recorded which",
    which is a more alarming claim than "no body was named"."""
    table = FakeApprovalTable()
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = _create(client, review_body=blank)

    assert resp.status_code == 201, resp.text
    assert "review_body" not in table.puts[0]


def test_posting_a_malformed_scope_is_a_422_and_writes_nothing(monkeypatch):
    """A 201 with the reference silently dropped is the outcome this field exists to stop."""
    table = FakeApprovalTable()
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = _create(client, scope_use_case_id="kyc_banking")

    assert resp.status_code == 422, resp.text
    assert table.puts == []


def test_the_row_reader_never_matches_an_absent_attribution():
    """The ABSENT case must not join. A falsy-tolerant predicate would hand every
    unattributed decision to whichever use case was asked about first - a fabricated join,
    and worse than the zero it replaces because it is unfalsifiable from the response."""
    assert row_scope_use_case_id({}) is None
    assert row_scope_use_case_id({"scope_use_case_id": None}) is None
    assert row_scope_use_case_id({"scope_use_case_id": ""}) is None
    assert row_scope_use_case_id({"scope_use_case_id": "kyc_banking"}) is None
    # A stored upper-case value from an older writer must still join.
    assert row_scope_use_case_id({"scope_use_case_id": "UC-A1B2C3D4E5"}) == _UC


def test_the_review_body_reader_treats_whitespace_as_absent():
    assert row_review_body({}) is None
    assert row_review_body({"review_body": "   "}) is None
    assert row_review_body({"review_body": " MRM Committee "}) == "MRM Committee"


# ===========================================================================
# 3. The attribute endpoint: sets, corrects, and STRIPS NOTHING
# ===========================================================================


def test_attributing_a_pending_row_sets_the_anchor(monkeypatch):
    table = FakeApprovalTable([_row()])
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = client.post("/approval-requests/r-1/attribute", json={"scope_use_case_id": _UC})

    assert resp.status_code == 200, resp.text
    assert resp.json()["scope_use_case_id"] == _UC
    assert table.rows[0]["scope_use_case_id"] == _UC


def test_attributing_an_ALREADY_DECIDED_row_is_allowed(monkeypatch):
    """THE CASE THAT MATTERS. The rows worth attributing are mostly already decided -
    `_record_decision` 409s a second decision, and rightly, but attribution is bookkeeping
    about which use case a decision was ABOUT, not a new decision. Refusing these would
    leave the gate reading only the pending queue, which is the opposite of REQ-20."""
    table = FakeApprovalTable([_decided("approved", DECISION_PROVENANCE_RECORDED)])
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = client.post("/approval-requests/r-1/attribute", json={"scope_use_case_id": _UC})

    assert resp.status_code == 200, resp.text
    assert table.rows[0]["scope_use_case_id"] == _UC
    assert table.rows[0]["status"] == "approved"


def test_attribution_does_not_strip_the_policy_provenance(monkeypatch):
    """A re-put assembled from `RequestCreate` would DELETE ~20 attributes
    `enqueue_approval` writes - the very fields `test_approval_queue_records_why.py` exists
    to defend. A targeted SET touches nothing else."""
    table = FakeApprovalTable([_decided("approved", DECISION_PROVENANCE_RECORDED)])
    client = _client(monkeypatch, table, role="OPERATOR")

    client.post("/approval-requests/r-1/attribute", json={"scope_use_case_id": _UC})

    stored = table.rows[0]
    for field in (
        "verdict_snapshot",
        "policy_read_ok",
        "policy_evaluated",
        "policy_reason",
        "governed",
        "registry_record_id",
        "registry_record_arn",
        "requested_by",
        "decisions",
    ):
        assert field in stored, f"{field} was stripped by the attribution write"
    assert stored["verdict_snapshot"] == {"rule": "none"}
    assert stored["decisions"][0]["provenance"] == DECISION_PROVENANCE_RECORDED
    # And it was an UpdateItem, not a PutItem. A put would have replaced the row.
    assert table.puts == []
    assert len(table.updates) == 1


def test_a_correction_records_what_it_corrected(monkeypatch):
    """Re-attributing moves a decision on every downstream gate. With only the current value
    stored the move leaves no trace, and "which use case was this counted under last
    quarter" is unanswerable."""
    table = FakeApprovalTable([_row()])
    client = _client(monkeypatch, table, role="OPERATOR")

    client.post("/approval-requests/r-1/attribute", json={"scope_use_case_id": _UC})
    resp = client.post(
        "/approval-requests/r-1/attribute",
        json={"scope_use_case_id": _UC_OTHER, "review_body": "AI Governance Committee"},
    )

    assert resp.status_code == 200, resp.text
    history = table.rows[0]["attribute_history"]
    assert len(history) == 2
    assert "previous_scope_use_case_id" not in history[0]
    assert history[1]["previous_scope_use_case_id"] == _UC
    assert history[1]["scope_use_case_id"] == _UC_OTHER
    assert history[1]["review_body"] == "AI Governance Committee"
    assert table.rows[0]["scope_use_case_id"] == _UC_OTHER
    assert table.rows[0]["review_body"] == "AI Governance Committee"


def test_the_history_is_bounded_and_says_so(monkeypatch):
    """An unbounded append on an endpoint an operator can call repeatedly is a growth path
    with no ceiling, and the day it hits DynamoDB's 400KB the failure is a 400 on an
    unrelated-looking write. Truncation keeps the NEWEST hops and is REPORTED."""
    from api.routes.approval_requests import _MAX_ATTRIBUTE_HISTORY

    prior = [
        {"scope_use_case_id": _UC, "by": "x@example.com", "at": f"2026-01-{n:02d}"}
        for n in range(1, _MAX_ATTRIBUTE_HISTORY + 1)
    ]
    table = FakeApprovalTable([_row(attribute_history=prior, scope_use_case_id=_UC)])
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = client.post(
        "/approval-requests/r-1/attribute", json={"scope_use_case_id": _UC_OTHER}
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["attribute_history_truncated"] is True
    assert "400KB" in body["attribute_history_note"]
    stored = table.rows[0]["attribute_history"]
    assert len(stored) == _MAX_ATTRIBUTE_HISTORY
    # The NEWEST survived; the oldest hop is the one whose loss is survivable.
    assert stored[-1]["scope_use_case_id"] == _UC_OTHER


def test_attributing_an_unknown_request_is_a_404_and_writes_nothing(monkeypatch):
    """A PutItem here would mint a queue row carrying a use case and no resource, no
    requester and no policy - a decision record for a decision nobody made."""
    table = FakeApprovalTable([])
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = client.post("/approval-requests/nope/attribute", json={"scope_use_case_id": _UC})

    assert resp.status_code == 404, resp.text
    assert table.puts == []
    assert table.updates == []
    assert table.rows == []


@pytest.mark.parametrize("bad", [{}, {"scope_use_case_id": ""}, {"scope_use_case_id": None},
                                 {"scope_use_case_id": "kyc_banking"}])
def test_the_attribute_endpoint_refuses_a_blank_or_malformed_anchor(monkeypatch, bad):
    """REQUIRED here, unlike on the create payload. This endpoint sets or corrects an
    attribution and cannot clear one, so an omitted value would be ambiguous."""
    table = FakeApprovalTable([_row()])
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = client.post("/approval-requests/r-1/attribute", json=bad)

    assert resp.status_code == 422, resp.text
    assert table.updates == []


@pytest.mark.parametrize("blank", ["", "   ", None])
def test_a_blank_anchor_is_refused_with_the_REASON_not_just_a_422(monkeypatch, blank):
    """THE STATUS CODE ALONE DOES NOT TEST THE GUARD, which a mutation proved.

    `RequestAttribution._validate_scope` runs the shared coercion and then refuses the None
    it maps a blank to. Deleting that refusal leaves the test above GREEN: the coercion
    returns None, pydantic's own `str` type check rejects it, and the response is still a
    422. The mutation survived for exactly that reason - a sibling mechanism satisfied the
    assertion.

    So what the guard actually buys is the MESSAGE, and that is what is pinned here. The
    generic "Input should be a valid string" tells an operator nothing about why a field
    they left blank was rejected on an endpoint where blank is legitimate one screen over
    (the create form accepts it, and means "not attributed"). The explicit sentence says
    this endpoint sets or corrects an attribution and cannot clear one.
    """
    table = FakeApprovalTable([_row()])
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = client.post("/approval-requests/r-1/attribute", json={"scope_use_case_id": blank})

    assert resp.status_code == 422, resp.text
    detail = resp.text
    assert "cannot clear one" in detail, detail
    assert "uc-<10 lowercase hex>" in detail, detail
    # And the generic pydantic string message is NOT what the caller gets, so the guard is
    # demonstrably the thing that answered rather than the type check behind it.
    assert "Input should be a valid string" not in detail, detail
    assert table.updates == []


def test_a_malformed_anchor_names_the_pattern_rather_than_the_blank_reason(monkeypatch):
    """The companion. A typo and a blank are refused by DIFFERENT arms with different
    messages, and asserting one message over both inputs would let either arm answer for
    the other - the same substitution the test above exists to stop."""
    table = FakeApprovalTable([_row()])
    client = _client(monkeypatch, table, role="OPERATOR")

    resp = client.post(
        "/approval-requests/r-1/attribute", json={"scope_use_case_id": "kyc_banking"}
    )

    assert resp.status_code == 422, resp.text
    detail = resp.text
    assert "uc-[0-9a-f]{10}" in detail, detail
    assert "kyc_banking" in detail, detail
    assert "cannot clear one" not in detail, detail
    assert table.updates == []


def test_the_attribute_endpoint_is_not_reachable_by_a_viewer(monkeypatch):
    """A mutating write is never VIEWER. `test_govern_rbac_write_coverage.py` is the
    accounting identity; this is the behavioural half of it."""
    table = FakeApprovalTable([_row()])
    client = _client(monkeypatch, table, role="VIEWER")

    resp = client.post("/approval-requests/r-1/attribute", json={"scope_use_case_id": _UC})

    assert resp.status_code == 403, resp.text
    assert table.updates == []


def test_the_attribute_endpoint_declares_operator_in_the_source():
    """And is gated by `require_role`, not by nothing. Parsed, so a future refactor that
    drops the dependency fails here rather than silently opening the write."""
    tree = ast.parse((SRC / "api" / "routes" / "approval_requests.py").read_text("utf8"))
    handlers = [
        n
        for n in ast.walk(tree)
        if isinstance(n, ast.FunctionDef) and n.name == "attribute_request"
    ]
    assert len(handlers) == 1
    levels = [
        a.attr
        for d in list(handlers[0].args.defaults) + list(handlers[0].args.kw_defaults or [])
        if d is not None
        for sub in ast.walk(d)
        if isinstance(sub, ast.Call)
        and isinstance(sub.func, ast.Name)
        and sub.func.id == "require_role"
        for a in sub.args
        if isinstance(a, ast.Attribute)
    ]
    assert levels == ["OPERATOR"]


# ===========================================================================
# 4. Decision PROVENANCE: a recorded decision is not an audit row
# ===========================================================================


def test_recording_a_decision_stamps_it_recorded(monkeypatch):
    table = FakeApprovalTable([_row()])
    client = _client(monkeypatch, table, role="ADMIN")

    resp = client.post("/approval-requests/r-1/approve", json={"comment": "fine"})

    assert resp.status_code == 200, resp.text
    decisions = table.rows[0]["decisions"]
    assert len(decisions) == 1
    assert decisions[0]["provenance"] == DECISION_PROVENANCE_RECORDED


def test_an_audit_only_auto_approval_stamps_it_auto(monkeypatch):
    """THE HALF THAT MATTERS. That synthetic entry's `by` is the REQUESTER - a real address -
    so by shape it is identical to a decision an approver recorded, while its own `comment`
    can read "AUTO-APPROVED WITH NO MATCHING POLICY - this is a governance GAP, not an
    approval"."""
    import services.agent_registry_client as arc

    written: List[dict] = []

    class _Table:
        def put_item(self, **kw):
            written.append(kw["Item"])
            return {}

    class _Resource:
        def Table(self, _name):  # noqa: N802 - boto3's own casing
            return _Table()

    monkeypatch.setattr(arc.settings, "APPROVAL_REQUESTS_TABLE_NAME", _TABLE, raising=False)
    monkeypatch.setattr(arc.aws_clients, "resource", lambda *a, **k: _Resource())

    arc.enqueue_approval(
        record={"recordId": "rec-1", "recordArn": "", "displayName": "T", "name": "T"},
        kind="mcp",
        requested_by="alice@example.com",
        initial_status="approved",
    )

    assert len(written) == 1
    decisions = written[0]["decisions"]
    assert len(decisions) == 1
    assert decisions[0]["provenance"] == DECISION_PROVENANCE_AUTO
    assert decisions[0]["by"] == "alice@example.com"
    # The row says, in its own text, that nothing decided it.
    assert "AUTO-APPROVED" in decisions[0]["comment"]


def test_enqueue_approval_stores_a_scope_sparsely(monkeypatch):
    import services.agent_registry_client as arc

    written: List[dict] = []

    class _Table:
        def put_item(self, **kw):
            written.append(kw["Item"])
            return {}

    class _Resource:
        def Table(self, _name):  # noqa: N802
            return _Table()

    monkeypatch.setattr(arc.settings, "APPROVAL_REQUESTS_TABLE_NAME", _TABLE, raising=False)
    monkeypatch.setattr(arc.aws_clients, "resource", lambda *a, **k: _Resource())
    base = dict(
        record={"recordId": "rec-1", "recordArn": "", "displayName": "T", "name": "T"},
        kind="application",
        requested_by="alice@example.com",
    )

    arc.enqueue_approval(**base, scope_use_case_id=_UC)
    arc.enqueue_approval(**base)
    arc.enqueue_approval(**base, scope_use_case_id=None)
    # Unvalidated input: a malformed value is DROPPED rather than promoted, which is the
    # correct degradation for a best-effort audit write with no pydantic boundary.
    arc.enqueue_approval(**base, scope_use_case_id="kyc_banking")

    assert written[0]["scope_use_case_id"] == _UC
    assert "scope_use_case_id" not in written[1]
    assert "scope_use_case_id" not in written[2]
    assert "scope_use_case_id" not in written[3]


def test_exactly_one_enqueue_call_site_passes_a_scope_and_it_is_the_deploy_one():
    """Of the eight call sites, ONE has a use case in hand. The other seven pass nothing
    DELIBERATELY - a registry record is not a use case, and inventing an attribution for
    one would be worse than leaving it unattributed.

    COUNTED rather than asserted once: a `toContain`-shaped assertion here would be
    satisfied by any single call site, including a wrong one.
    """
    routes = SRC / "api" / "routes"
    with_scope: List[str] = []
    total_calls = 0
    for path in sorted(routes.glob("*.py")):
        tree = ast.parse(path.read_text("utf8", errors="replace"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            name = (
                node.func.attr
                if isinstance(node.func, ast.Attribute)
                else getattr(node.func, "id", "")
            )
            if name != "enqueue_approval":
                continue
            total_calls += 1
            if any(kw.arg == "scope_use_case_id" for kw in node.keywords):
                with_scope.append(path.name)
    assert total_calls >= 7, f"only found {total_calls} enqueue_approval call sites"
    assert with_scope == ["deployments.py"], with_scope


def test_the_provenance_reader_keeps_absent_apart_from_unknown():
    """None means NO decision at all; `unknown` means one exists and does not say where it
    came from. A caller collapsing those cannot tell a pending request from a legacy
    approval."""
    assert row_decision_provenance(_row()) is None
    assert row_decision_provenance(_row(decisions=[])) is None
    assert row_decision_provenance(_decided("approved", None)) == DECISION_PROVENANCE_UNKNOWN
    assert (
        row_decision_provenance(_decided("approved", "something-else"))
        == DECISION_PROVENANCE_UNKNOWN
    )
    assert (
        row_decision_provenance(_decided("approved", DECISION_PROVENANCE_RECORDED))
        == DECISION_PROVENANCE_RECORDED
    )
    assert (
        row_decision_provenance(_decided("approved", DECISION_PROVENANCE_AUTO))
        == DECISION_PROVENANCE_AUTO
    )


@pytest.mark.parametrize(
    "status, decided",
    [
        ("approved", True),
        ("denied", True),
        ("pending", False),
        ("cancelled", False),
        ("expired", False),
    ],
)
def test_only_approve_and_deny_count_as_decisions(status, decided):
    """A cancelled request is a decision WITHDRAWN and an expired one is a decision nobody
    made in time. Counting either as "an approval decision was recorded" is the vacuous-pass
    shape the gate table exists to remove."""
    assert row_is_decided(_row(status=status)) is decided


def test_a_decided_record_cannot_be_built_without_a_provenance():
    """`decided=True, provenance=None` is exactly the state in which a consumer counts a row
    towards "a decision was recorded" without being able to tell a human approver from an
    audit-only auto-approval."""
    with pytest.raises(ValidationError):
        ApprovalDecisionRecord(
            request_id="r-1", scope_use_case_id=_UC, status="approved", decided=True
        )
    # And an unrecognised value is refused rather than passed through: it would compare
    # unequal to every known one and silently demote a real decision.
    with pytest.raises(ValidationError):
        ApprovalDecisionRecord(
            request_id="r-1",
            scope_use_case_id=_UC,
            status="approved",
            decided=True,
            provenance="rec0rded",
        )


# ===========================================================================
# 5. The read: a zero never travels without the floor under it
# ===========================================================================


def test_an_attributed_recorded_decision_answers_req_20(monkeypatch):
    table = FakeApprovalTable(
        [
            _decided(
                "approved",
                DECISION_PROVENANCE_RECORDED,
                request_id="r-1",
                scope_use_case_id=_UC,
                review_body="MRM Committee",
            )
        ]
    )

    resp = _svc(table).get_approvals(_UC)

    assert resp.live is True
    assert resp.truncated is False
    assert resp.total == 1
    assert resp.decided_recorded == 1
    assert resp.decision_recorded is True
    assert resp.decided_review_bodies == ["MRM Committee"]


def test_an_auto_approval_can_never_satisfy_req_20(monkeypatch):
    """The row is `status="approved"` with a decision entry whose `by` is a real address.
    Counting it would read a governance decision off a row that says nothing decided it."""
    table = FakeApprovalTable(
        [
            _decided(
                "approved",
                DECISION_PROVENANCE_AUTO,
                request_id="r-1",
                scope_use_case_id=_UC,
                review_body="MRM Committee",
            )
        ]
    )

    resp = _svc(table).get_approvals(_UC)

    assert resp.approved == 1
    assert resp.decided_auto == 1
    assert resp.decided_recorded == 0
    assert resp.decision_recorded is False
    # And it names NO body, because an auto-approval names no body that decided anything.
    assert resp.decided_review_bodies == []
    assert "audit-only AUTO-approvals" in (resp.note or "")


def test_the_response_refuses_to_claim_a_decision_off_an_auto_row():
    """Structural, not a discipline: a future caller computing the verdict as
    `bool(decided_rows)` gets a ValidationError rather than a silent green."""
    with pytest.raises(ValidationError):
        UseCaseApprovalsResponse(
            use_case_id=_UC,
            total=1,
            approved=1,
            decided_auto=1,
            decision_recorded=True,
            live=True,
        )


def test_a_legacy_decided_row_is_unknown_not_recorded(monkeypatch):
    table = FakeApprovalTable(
        [_decided("approved", None, request_id="r-1", scope_use_case_id=_UC)]
    )

    resp = _svc(table).get_approvals(_UC)

    assert resp.decided_unknown == 1
    assert resp.decided_recorded == 0
    assert resp.decision_recorded is False
    assert "predate the decision-provenance field" in (resp.note or "")


def test_an_unattributed_decision_makes_the_zero_a_floor(monkeypatch):
    """The attribute is sparse, so an unattributed decision could be about ANY use case."""
    table = FakeApprovalTable(
        [_decided("denied", DECISION_PROVENANCE_RECORDED, request_id="r-9")]
    )

    resp = _svc(table).get_approvals(_UC)

    assert resp.total == 0
    assert resp.decision_recorded is False
    assert resp.unattributed_decided == 1
    assert resp.store_total == 1
    note = resp.note or ""
    assert "floor" in note
    assert "no use-case attribution" in note


def test_an_unattributed_row_is_never_handed_to_the_use_case_that_asked(monkeypatch):
    """A fabricated join is worse than the zero it replaces: it is unfalsifiable from the
    response."""
    table = FakeApprovalTable(
        [
            _decided("approved", DECISION_PROVENANCE_RECORDED, request_id="r-1"),
            _decided(
                "approved",
                DECISION_PROVENANCE_RECORDED,
                request_id="r-2",
                scope_use_case_id=_UC_OTHER,
            ),
        ]
    )
    svc = _svc(table)

    mine = svc.get_approvals(_UC)
    theirs = svc.get_approvals(_UC_OTHER)

    assert [r.request_id for r in mine.approvals] == []
    assert [r.request_id for r in theirs.approvals] == ["r-2"]


def test_a_truncated_read_has_no_verdict(monkeypatch):
    """A short read LOWERS the attributed count, which a gate reads as "no decision
    recorded" - a false UNMET. So the verdict is forced to None, not to a smaller number."""
    from services import govern_use_case_approval_service as mod

    rows = [
        _decided(
            "approved", DECISION_PROVENANCE_RECORDED, request_id=f"r-{n}", scope_use_case_id=_UC
        )
        for n in range(10)
    ]
    table = FakeApprovalTable(rows)
    table.page_size = 1
    monkeypatch.setattr(mod, "_MAX_SCAN_PAGES", 2)

    resp = _svc(table).get_approvals(_UC)

    assert resp.live is True
    assert resp.truncated is True
    assert resp.decision_recorded is None
    assert "FLOOR" in (resp.note or "")


def test_the_response_refuses_a_verdict_over_a_truncated_read():
    with pytest.raises(ValidationError):
        UseCaseApprovalsResponse(
            use_case_id=_UC, truncated=True, decision_recorded=False, live=True
        )


def test_an_unreadable_store_is_unknown_not_zero(monkeypatch):
    from botocore.exceptions import ClientError

    class _Boom:
        def scan(self, **kw):
            raise ClientError(
                {"Error": {"Code": "AccessDeniedException", "Message": "no"}}, "Scan"
            )

    svc = _svc(FakeApprovalTable())
    svc._table = _Boom()

    resp = svc.get_approvals(_UC)

    assert resp.live is False
    assert resp.decision_recorded is None
    assert resp.source == "unavailable"
    assert "AccessDeniedException" in (resp.note or "")
    assert "UNKNOWN" in (resp.note or "")


def test_an_unconfigured_store_is_unknown_not_zero():
    svc = GovernUseCaseApprovalService(table_name="", region="us-east-1")

    resp = svc.get_approvals(_UC)

    assert resp.live is False
    assert resp.decision_recorded is None
    assert resp.source == "not-configured"
    assert "UNKNOWN, not no" in (resp.note or "")


def test_the_response_refuses_a_verdict_over_a_dead_read():
    with pytest.raises(ValidationError):
        UseCaseApprovalsResponse(use_case_id=_UC, live=False, decision_recorded=False)


def test_a_malformed_anchor_attempts_no_lookup(monkeypatch):
    table = FakeApprovalTable([_row()])
    svc = _svc(table)

    resp = svc.get_approvals("kyc_banking")

    assert resp.source == "invalid-id"
    assert resp.live is False
    assert table.scan_calls == 0
    assert "NOT a statement" in (resp.note or "")


def test_decision_log_rows_are_not_approval_decisions(monkeypatch):
    """The table holds model-retirement tombstones and change-log entries under the same
    key. Counting them would make a model retirement show up as an approval decision about
    a use case. `is_queue_row` is imported, not reproduced, so this reader cannot drift from
    the queue's own definition."""
    table = FakeApprovalTable(
        [
            _decided(
                "approved", DECISION_PROVENANCE_RECORDED, request_id="r-1", scope_use_case_id=_UC
            ),
            _row(
                request_id="r-2",
                status="decommissioned",
                decision_type="decommission",
                scope_use_case_id=_UC,
            ),
            _row(
                request_id="r-3",
                status="recorded",
                decision_type="model_change",
                scope_use_case_id=_UC,
            ),
        ]
    )

    resp = _svc(table).get_approvals(_UC)

    assert resp.total == 1
    assert resp.store_total == 1
    assert [r.request_id for r in resp.approvals] == ["r-1"]


def test_governed_is_carried_as_none_when_absent(monkeypatch):
    """An absent `governed` means the row does not carry the field; a stored False means the
    policy store was read and no rule matched. Different fixes - wire the engine vs. write a
    rule - and `test_approval_queue_records_why.py` exists because collapsing them cost this
    repo an unmeasurable governance gap."""
    row = _decided(
        "approved", DECISION_PROVENANCE_RECORDED, request_id="r-1", scope_use_case_id=_UC
    )
    for key in ("governed", "policy_evaluated", "policy_read_ok"):
        row.pop(key)
    table = FakeApprovalTable([row])

    resp = _svc(table).get_approvals(_UC)

    record = resp.approvals[0]
    assert record.governed is None
    assert record.policy_evaluated is None
    assert record.policy_read_ok is None


def test_a_body_typed_twice_is_one_body_and_the_newest_spelling_wins(monkeypatch):
    """Two entries would make a consumer think two bodies reviewed it.

    AND WHICH SPELLING SURVIVES IS A RULE. The first draft of the service used a bare
    `setdefault` over a newest-first list, which published whichever spelling happened to
    sort first among rows sharing a `created_at` second - so two reads of the same data
    could disagree about a committee's rendered name. The rule is now "the most recently
    recorded spelling", which this fixture crosses by dating the rows apart.
    """
    table = FakeApprovalTable(
        [
            _decided(
                "approved",
                DECISION_PROVENANCE_RECORDED,
                request_id="r-1",
                scope_use_case_id=_UC,
                review_body="MRM Committee",
                created_at="2026-11-01T00:00:00+00:00",
            ),
            _decided(
                "approved",
                DECISION_PROVENANCE_RECORDED,
                request_id="r-2",
                scope_use_case_id=_UC,
                review_body="Model Risk Committee",
                created_at="2026-11-20T00:00:00+00:00",
            ),
            _decided(
                "approved",
                DECISION_PROVENANCE_RECORDED,
                request_id="r-3",
                scope_use_case_id=_UC,
                review_body="mrm committee",
                created_at="2026-11-10T00:00:00+00:00",
            ),
        ]
    )

    resp = _svc(table).get_approvals(_UC)

    # Two bodies, not three: "MRM Committee" and "mrm committee" are one body typed twice,
    # and the LATER of those two spellings (2026-11-10) is the one published.
    assert resp.decided_review_bodies == ["Model Risk Committee", "mrm committee"]
    assert len(resp.decided_review_bodies) == 2


def test_the_published_spelling_is_stable_across_reads(monkeypatch):
    """A tie on `created_at` must still be deterministic. Two reads of one store that
    disagree about a committee's name would make an operator doubt the record."""
    rows = [
        _decided(
            "approved",
            DECISION_PROVENANCE_RECORDED,
            request_id=f"r-{n}",
            scope_use_case_id=_UC,
            review_body=spelling,
        )
        for n, spelling in enumerate(["MRM Committee", "mrm committee", "Mrm COMMITTEE"])
    ]
    first = _svc(FakeApprovalTable(rows)).get_approvals(_UC).decided_review_bodies
    second = _svc(FakeApprovalTable(list(reversed(rows)))).get_approvals(_UC).decided_review_bodies

    assert len(first) == 1
    assert first == second


def test_req_17_and_req_20_are_answerable_as_two_different_questions(monkeypatch):
    """Without the body, a signal that says "some approval decision exists" answers both
    gate rows identically - which the gate table itself names as a defect one row earlier
    (REQ-09: "which is REQ-07's question, already asked one row above")."""
    table = FakeApprovalTable(
        [
            _decided(
                "approved",
                DECISION_PROVENANCE_RECORDED,
                request_id="r-1",
                scope_use_case_id=_UC,
                review_body="AI Governance Committee",
            )
        ]
    )

    resp = _svc(table).get_approvals(_UC)

    # REQ-20 is satisfiable...
    assert resp.decision_recorded is True
    # ...while REQ-17's body is demonstrably absent from the same response.
    assert "MRM Committee" not in resp.decided_review_bodies
    assert resp.decided_review_bodies == ["AI Governance Committee"]


# ===========================================================================
# 6. Coverage: is the field POPULATED, or merely declared?
# ===========================================================================


def test_an_empty_store_has_no_attribution_rate(monkeypatch):
    """0 of 0 is undefined. Rendering it as 0% reports a perfect wiring failure for a store
    that simply holds nothing yet."""
    resp = _svc(FakeApprovalTable()).coverage()

    assert resp.live is True
    assert resp.store_total == 0
    assert resp.attribution_rate is None
    assert "holds no queue rows" in (resp.note or "")


def test_the_coverage_model_refuses_a_rate_over_an_empty_denominator():
    with pytest.raises(ValidationError):
        ApprovalScopeCoverage(store_total=0, attribution_rate=0.0, live=True)
    with pytest.raises(ValidationError):
        ApprovalScopeCoverage(store_total=3, attributed_total=1, unattributed_total=2,
                              attribution_rate=0.33, live=False)


def test_rows_with_nothing_attributed_is_named_as_a_wiring_gap(monkeypatch):
    """THE CASE `BusinessCase.scope_use_case_id` IS IN. A field that is declared and never
    populated is, from a gate's point of view, indistinguishable from a field that does not
    exist - so the note says which one this is in those words."""
    table = FakeApprovalTable([_row(request_id="r-1"), _row(request_id="r-2")])

    resp = _svc(table).coverage()

    assert resp.store_total == 2
    assert resp.attributed_total == 0
    assert resp.attribution_rate == 0.0
    assert "wiring gap, not an empty store" in (resp.note or "")


def test_the_coverage_census_reconciles(monkeypatch):
    table = FakeApprovalTable(
        [
            _row(request_id="r-1", scope_use_case_id=_UC),
            _row(request_id="r-2", scope_use_case_id=_UC),
            _row(request_id="r-3", scope_use_case_id=_UC_OTHER),
            _row(request_id="r-4"),
        ]
    )

    resp = _svc(table).coverage()

    assert resp.store_total == 4
    assert resp.attributed_total == 3
    assert resp.unattributed_total == 1
    assert resp.by_use_case == {_UC: 2, _UC_OTHER: 1}
    assert resp.attribution_rate == 0.75


def test_an_unreadable_store_publishes_no_coverage(monkeypatch):
    svc = GovernUseCaseApprovalService(table_name="", region="us-east-1")

    resp = svc.coverage()

    assert resp.live is False
    assert resp.attribution_rate is None
    assert resp.store_total == 0
    assert "not configured" in (resp.note or "")


def test_a_failed_read_is_never_cached(monkeypatch):
    """One transient failure must not pin every use case to "unknown" for a TTL window."""
    from botocore.exceptions import ClientError

    calls = {"n": 0}

    class _Flaky:
        def scan(self, **kw):
            calls["n"] += 1
            if calls["n"] == 1:
                raise ClientError({"Error": {"Code": "ThrottlingException"}}, "Scan")
            return {"Items": []}

    svc = _svc(FakeApprovalTable())
    svc._table = _Flaky()

    first = svc.all_decisions()
    second = svc.all_decisions()

    assert first.live is False
    assert second.live is True
    assert calls["n"] == 2


def test_a_truncated_read_is_never_cached(monkeypatch):
    """A floor frozen in place for a TTL window reads as a measurement."""
    from services import govern_use_case_approval_service as mod

    table = FakeApprovalTable([_row(request_id=f"r-{n}") for n in range(10)])
    table.page_size = 1
    monkeypatch.setattr(mod, "_MAX_SCAN_PAGES", 2)
    svc = _svc(table)

    svc.all_decisions()
    before = table.scan_calls
    svc.all_decisions()

    assert table.scan_calls > before


def test_a_complete_read_is_cached(monkeypatch):
    """The positive control for the two tests above - without it they would pass over a
    service that never caches anything."""
    table = FakeApprovalTable([_row(request_id="r-1", scope_use_case_id=_UC)])
    svc = _svc(table)

    svc.all_decisions()
    before = table.scan_calls
    svc.all_decisions()

    assert table.scan_calls == before


# ===========================================================================
# 7. The SIGNAL CONTRACT a gate evaluator will call
# ===========================================================================
#
# WHAT THIS SECTION USED TO BE, AND WHY IT WAS WRONG. It pinned the gate table's two
# blocker strings and their occurrence counts (`unmeasurable_reason=_NO_APPROVALS_JOIN`
# twice, `_NO_CONDITIONS_STORE` twice), as evidence that this workstream had not edited
# `models/govern_use_case_gates.py` - which the brief forbade, since that file is the
# serialization point several workstreams touch.
#
# IT WOULD HAVE GONE RED THE MOMENT THE GATE WAS WIRED, WHICH IS THE INTENDED NEXT STEP.
# A test that fails when somebody does the very thing this work exists to enable is worse
# than no test: it either blocks the wiring or gets deleted by whoever hits it, and in both
# cases it has taught nobody anything. (The concern was also measurably misplaced - a peer
# workstream rewrote `_NO_EVAL_JOIN` into `_NO_EVAL_RUN_READ` in that same file on the same
# day, so pinning its prose from here would have failed on somebody else's correct change.)
# "Did this workstream edit that file" is a question for a diff, not for a test.
#
# WHAT IS PINNED INSTEAD is the thing a gate evaluator actually depends on and that only
# this workstream can break: the METHOD NAMES it calls and the RESPONSE FIELDS it reads.
# Renaming `decision_recorded`, dropping `unattributed_decided`, or deleting `usable` would
# leave the gate reading None off a missing attribute - and in pydantic a missing field read
# through `getattr(resp, name, None)` is silently None, i.e. it would publish "unmeasurable"
# for a signal that exists. This section is the gate's half of the handshake, asserted from
# the side that can break it.


def test_the_approval_signal_contract_a_gate_evaluator_calls():
    """The exact methods and fields the gate wiring depends on. Rename one and this fails.

    Asserted as a SUBSET rather than equality, so adding a field is free and removing one
    is not - the direction that matters, since the evaluator reads fields it does not own.
    """
    for name in ("all_decisions", "get_approvals", "coverage"):
        assert callable(getattr(GovernUseCaseApprovalService, name)), name

    # The portfolio-sweep read: one Scan serves every use case.
    read_fields = set(ApprovalScopeRead.__dataclass_fields__)
    assert {
        "by_use_case",
        "unattributed_total",
        "unattributed_decided",
        "store_total",
        "live",
        "truncated",
        "source",
        "reason",
    } <= read_fields
    # DERIVED, not stored, so they cannot disagree with `by_use_case`.
    assert "attributed_total" not in read_fields
    assert isinstance(ApprovalScopeRead.attributed_total, property)
    assert isinstance(ApprovalScopeRead.usable, property)

    assert {
        "use_case_id",
        "approvals",
        "total",
        "pending",
        "approved",
        "denied",
        "withdrawn",
        "decided_recorded",
        "decided_auto",
        "decided_unknown",
        "decided_review_bodies",
        "decision_recorded",
        "unattributed_decided",
        "unattributed_total",
        "store_total",
        "truncated",
        "live",
        "source",
        "note",
    } <= set(UseCaseApprovalsResponse.model_fields)

    assert {
        "by_use_case",
        "store_total",
        "attributed_total",
        "unattributed_total",
        "unattributed_decided",
        "attribution_rate",
        "truncated",
        "live",
        "source",
        "note",
    } <= set(ApprovalScopeCoverage.model_fields)


def test_usable_is_stricter_than_live_and_both_are_exposed():
    """The gate must test `usable`, not `live`, before publishing a count. They differ on
    exactly one input, and a caller that reached for the wrong one would publish a floor as
    a measurement - so the difference is asserted as a truth table rather than described."""
    assert ApprovalScopeRead(live=True, truncated=False).usable is True
    assert ApprovalScopeRead(live=True, truncated=True).usable is False
    assert ApprovalScopeRead(live=False, truncated=False).usable is False
    assert ApprovalScopeRead(live=False, truncated=True).usable is False
    # And `live` really is the weaker of the two, so the two names are not interchangeable.
    assert ApprovalScopeRead(live=True, truncated=True).live is True


def test_the_provenance_vocabulary_has_one_definition():
    """Both writers and both readers import these from `core.model_decision_store`. A second
    spelling of the discriminator is how a recorded decision gets silently demoted, which is
    the drift `is_queue_row` was promoted into that module to stop."""
    from core import model_decision_store as store
    from models import govern_use_case_approvals as approvals

    assert approvals.DECISION_PROVENANCE_RECORDED is store.DECISION_PROVENANCE_RECORDED
    assert approvals.DECISION_PROVENANCE_AUTO is store.DECISION_PROVENANCE_AUTO
    assert approvals.DECISION_PROVENANCE_UNKNOWN is store.DECISION_PROVENANCE_UNKNOWN
    # `unknown` is a READER's answer and must never be writable: a writer storing it would
    # be fabricating ignorance it does not have.
    assert store.DECISION_PROVENANCE_UNKNOWN not in store.WRITABLE_DECISION_PROVENANCES
    assert approvals.DECISION_PROVENANCES == frozenset(
        {"recorded", "auto", "unknown"}
    )


# ═══════════ the policy-evidence census: did a POLICY decide, or did nothing? ═══════════
#
# MEASURED 2026-12-02 against the deployed store (89 rows, complete pagination via boto3):
# `governed` / `policy_evaluated` / `policy_read_ok` are ABSENT on all 89, and on all 5 rows
# of the code-default store too. The current writer sets them on every row, so no stored row
# came from it. `policy_id` + `verdict_snapshot` are present on all 89 and co-vary perfectly
# - 54 absent/absent, 35 present/present, ZERO mixed - giving 54 of 89 = 60.7% approved with
# no evidence any policy was consulted.


def _ev(table) -> "object":
    """The census off one scan of `table`."""
    cov = _svc(table).coverage()
    assert cov.live is True, cov.note
    assert cov.policy_evidence is not None
    return cov.policy_evidence


def test_an_ABSENT_policy_evaluated_is_NOT_a_wiring_gap():
    """THE LOAD-BEARING TRI-STATE, and the mistake that would have inverted the headline.

    `policy_evaluated` is `Optional[bool]`: True, False and ABSENT are three facts.
    `if not item.get("policy_evaluated")` merges ABSENT with False, turning every legacy row
    into a WIRING gap it was never measured for - which against the deployed store would
    have reported 89 wiring gaps where the honest answer is 89 UNMEASURED rows.

    A wiring gap is a real finding that sends someone to go and wire the engine into a code
    path. Ninety fabricated ones would send them to wire paths that are already wired.
    """
    row = _row(request_id="r-absent")
    for field in ("policy_evaluated", "governed", "policy_read_ok"):
        row.pop(field, None)
    ev = _ev(FakeApprovalTable([row]))

    assert ev.fields_absent == 1, "an unmeasured row was classified as a measured gap"
    assert ev.fields_wiring_gap == 0
    assert ev.fields_policy_gap == 0
    assert ev.fields_governed == 0


def test_the_field_gap_rate_is_NONE_when_no_row_carries_the_fields():
    """0/0 is undefined, and 0.0 would report "no governance gaps" for a signal that has
    measured nothing. This is the state of the deployed store today.

    `fields_coverage_rate` is 0.0 in the same breath and that is CORRECT, not an
    inconsistency: its denominator is `store_total`, so 0.0 means "rows exist and none
    carries the fields", which is a measurement rather than an undefined quotient.
    """
    rows = []
    for i in range(3):
        r = _row(request_id=f"r-{i}")
        for field in ("policy_evaluated", "governed", "policy_read_ok"):
            r.pop(field, None)
        rows.append(r)
    ev = _ev(FakeApprovalTable(rows))

    assert ev.field_gap_rate is None, (
        "a gap rate was published over a population of zero measured rows"
    )
    assert ev.fields_coverage_rate == 0.0
    assert ev.store_total == 3


def test_a_wiring_gap_and_a_policy_gap_are_counted_SEPARATELY():
    """They have different fixes, and the writer already distinguishes them.

    `policy_evaluated=False` means nobody consulted the engine on that path - a WIRING gap.
    `policy_evaluated=True, governed=False` means the engine ran, read the store, and no
    rule mentions this resource kind - a POLICY gap. Collapsing them in the aggregate is the
    conflation `governed` was introduced to break, committed one level up.
    """
    wiring = _row(request_id="r-w", policy_evaluated=False, governed=False)
    policy = _row(request_id="r-p", policy_evaluated=True, governed=False)
    matched = _row(request_id="r-g", policy_evaluated=True, governed=True)
    ev = _ev(FakeApprovalTable([wiring, policy, matched]))

    assert (ev.fields_wiring_gap, ev.fields_policy_gap, ev.fields_governed) == (1, 1, 1)
    assert ev.fields_absent == 0
    # Both gaps, over the three rows that carry the fields.
    assert ev.field_gap_rate == round(2 / 3, 4)


def test_an_EMPTY_verdict_snapshot_counts_as_ABSENT_evidence():
    """FOUND BY MEASURING THE REAL ROWS. A presence check would have scored 89 of 89.

    The 54 deployed rows with no policy carry the `verdict_snapshot` KEY holding an EMPTY
    map, so `"verdict_snapshot" in item` is True for every row in the store. A membership
    test would have reported complete evidence everywhere and a gap rate of zero - the
    precise opposite of the measured 60.7%.
    """
    empty = _row(request_id="r-e", policy_id="", verdict_snapshot={})
    ev = _ev(FakeApprovalTable([empty]))

    assert ev.evidence_absent == 1, "an empty snapshot was counted as evidence"
    assert ev.evidence_complete == 0
    assert ev.evidence_partial == 0


def test_evidence_PARTIAL_is_its_own_bucket():
    """Exactly one of id / snapshot is neither complete nor absent.

    An id with no snapshot cannot prove what the policy SAID; a snapshot with no id cannot
    say which policy it was. Folding partial into `complete` overstates the evidence and
    folding it into `absent` understates it, so it is counted and narrated.
    """
    id_only = _row(request_id="r-i", policy_id="pol-1", verdict_snapshot={})
    snap_only = _row(request_id="r-s", policy_id="", verdict_snapshot={"rule": "x"})
    ev = _ev(FakeApprovalTable([id_only, snap_only]))

    assert ev.evidence_partial == 2
    assert ev.evidence_complete == 0
    assert ev.evidence_absent == 0


def test_approved_without_evidence_is_the_sharp_number_and_a_SUBSET():
    """An approved row that cannot name the policy that approved it.

    `pending` rows with no evidence are not counted here: nothing has decided them yet, so
    there is no unattributable decision. Counting them would inflate the finding with rows
    that are merely waiting.
    """
    approved = _row(
        request_id="r-a", status="approved", policy_id="", verdict_snapshot={}
    )
    pending = _row(request_id="r-q", status="pending", policy_id="", verdict_snapshot={})
    ev = _ev(FakeApprovalTable([approved, pending]))

    assert ev.evidence_absent == 2
    assert ev.approved_without_evidence == 1, (
        "a pending row with no evidence was counted as an unattributable APPROVAL"
    )
    assert ev.evidence_absent_rate == 1.0


def test_BOTH_signal_identities_reconcile_and_a_miscount_RAISES():
    """The two identities are what make the census checkable, and they are separate.

    One combined identity would be satisfiable by an error in one signal offset by an error
    in the other - the two are readings of the SAME rows, so their errors can cancel.
    """
    from models.govern_use_case_approvals import PolicyEvidenceCensus

    PolicyEvidenceCensus(
        store_total=2, fields_governed=1, fields_absent=1,
        evidence_complete=1, evidence_absent=1,
    )
    with pytest.raises(ValidationError):  # fields sum to 1 over a store of 2
        PolicyEvidenceCensus(
            store_total=2, fields_governed=1, evidence_complete=1, evidence_absent=1
        )
    with pytest.raises(ValidationError):  # evidence sums to 1 over a store of 2
        PolicyEvidenceCensus(
            store_total=2, fields_governed=1, fields_absent=1, evidence_complete=1
        )
    with pytest.raises(ValidationError):  # approved_without is not a subset of absent
        PolicyEvidenceCensus(
            store_total=1, fields_absent=1, evidence_complete=1,
            approved_without_evidence=1,
        )
    with pytest.raises(ValidationError):  # a gap rate over zero measured rows
        PolicyEvidenceCensus(
            store_total=1, fields_absent=1, evidence_absent=1, field_gap_rate=0.0
        )


def test_an_UNREADABLE_store_publishes_NO_census():
    """A zeroed census over an unreadable store would read as "no governance gaps".

    Same rule as `attribution_rate`: `live` is about THE READ. The model refuses the
    combination outright rather than relying on the service to remember.
    """
    cov = GovernUseCaseApprovalService(table_name="", region="us-east-1").coverage()
    assert cov.live is False
    assert cov.policy_evidence is None

    with pytest.raises(ValidationError):
        ApprovalScopeCoverage(
            live=False,
            policy_evidence={"store_total": 0},
        )


def test_the_census_store_total_cannot_DISAGREE_with_the_coverage_one():
    """Both are counted off the SAME scan, so a disagreement means one is stale.

    This is the shape that lets a census drift from the denominator printed beside it, and a
    reader has no way to tell which number to trust.
    """
    from models.govern_use_case_approvals import PolicyEvidenceCensus

    with pytest.raises(ValidationError):
        ApprovalScopeCoverage(
            live=True,
            store_total=5,
            attributed_total=5,
            unattributed_total=0,
            policy_evidence=PolicyEvidenceCensus(
                store_total=4, fields_absent=4, evidence_absent=4
            ),
        )


def test_the_census_REPRODUCES_the_measured_deployed_shape():
    """THE REGRESSION ANCHOR, built from the real distribution rather than a tidy fixture.

    54 rows with no policy evidence, all approved; 35 with both id and snapshot; none
    carrying the tri-state fields. If the classifier drifts, this is the test that says so
    in the units the finding was reported in.
    """
    rows = []
    for i in range(54):
        r = _row(request_id=f"gap-{i}", status="approved", policy_id="", verdict_snapshot={})
        for field in ("policy_evaluated", "governed", "policy_read_ok"):
            r.pop(field, None)
        rows.append(r)
    for i in range(35):
        r = _row(
            request_id=f"ok-{i}", status="approved",
            policy_id=f"pol-{i}", verdict_snapshot={"rule": "matched"},
        )
        for field in ("policy_evaluated", "governed", "policy_read_ok"):
            r.pop(field, None)
        rows.append(r)
    ev = _ev(FakeApprovalTable(rows))

    assert ev.store_total == 89
    assert (ev.evidence_complete, ev.evidence_absent, ev.evidence_partial) == (35, 54, 0)
    assert ev.approved_without_evidence == 54
    assert ev.evidence_absent_rate == 0.6067, "the 60.7% headline moved"
    assert ev.fields_absent == 89
    assert ev.field_gap_rate is None
    assert ev.fields_coverage_rate == 0.0

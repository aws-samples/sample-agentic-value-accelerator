"""No conditions recorded must NEVER be indistinguishable from all conditions verified.

WHY THIS FILE EXISTS
--------------------
`models/govern_use_case_gates.py` carries one blocker string, `_NO_CONDITIONS_STORE`, on two
requirements - REQ-21 "Conditions documented" and REQ-29 "All conditions verified" - and
records the source platform's check for REQ-29 verbatim:

    `all(c['status'] == 'Active' for c in conditions) if conditions else True`

So **a use case with no recorded conditions PASSED "All conditions verified"**. That is
`all([]) == True` wearing a governance verdict, and the gates module names the family in its
`NO_POPULATION` note: "the vacuous-truth arm, and `all([])` being `True` in Python is
exactly how a requirement like this gets reported as a pass by accident".

REQ-21's source check was wrong in the same direction for a different reason:
`len(conditions) > 0 or risk in ['Low', 'Medium']`, so every Low or Medium use case
satisfied "Conditions documented" with nothing documented.

WHAT IS PINNED, AND WHY IT IS STRUCTURE RATHER THAN DISCIPLINE
--------------------------------------------------------------
Remembering not to write `all([])` is not a property; the next reader of this response will
write it themselves. So section 1 below asserts that the WRONG ANSWER CANNOT BE
CONSTRUCTED: `UseCaseConditionsResponse` raises on `all_verified=True` with `total == 0`, on
any verdict over a dead read, and on counts that do not reconcile. A caller who computes the
verdict with a bare `all()` gets a ValidationError naming the defect, not a silent green.

Section 2 then pins that the service produces the FOUR distinct states - measured-with-rows,
measured-empty, unreadable, and invalid-id - because a structurally-correct model fed by a
service that conflates two of them is no better.

Faked by hand; this repo uses neither moto nor responses, and `tests/conftest.py` blocks
real DynamoDB traffic at the transport.
"""

from __future__ import annotations

import ast
import json
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core.ttl_cache import clear_all
from models.govern_use_case_conditions import (
    CONDITION_TEXT_MIN,
    SOURCE_DYNAMODB,
    SOURCE_INVALID_ID,
    SOURCE_MEMORY,
    SOURCE_UNAVAILABLE,
    ApprovalCondition,
    ConditionCreate,
    ConditionState,
    ConditionVerifyRequest,
    UseCaseConditionsResponse,
)
from services.govern_use_case_conditions_service import (
    ConditionAlreadyVerifiedError,
    ConditionNotFoundError,
    ConditionsStoreUnavailableError,
    GovernUseCaseConditionsService,
)

SRC = Path(__file__).resolve().parents[1] / "src"

_UC = "uc-a1b2c3d4e5"
_UC_OTHER = "uc-0f1e2d3c4b"
_TABLE = "fake-govern-operations"
_TEXT = "Model monitoring must be live before go-live"
_TEXT2 = "Fair-lending analysis must be re-run each quarter"


# ===========================================================================
# Fakes
# ===========================================================================


class FakeTable:
    """A pk/sk Table honouring `begins_with(sk, ...)` and `LastEvaluatedKey`.

    Real read-back matters here: almost every assertion below is "write, then read what a
    reader would see", and a write-only fake would let a lost write pass. `begins_with` is
    honoured because the per-use-case write path queries by sort-key PREFIX and a fake that
    ignored it would hide a wrong prefix.
    """

    def __init__(self, rows: Optional[List[dict]] = None) -> None:
        self.rows: List[dict] = [dict(r) for r in (rows or [])]
        self.puts: List[dict] = []
        self.queries: List[dict] = []
        self.page_size: Optional[int] = None
        self.fail_put = False
        self.fail_query = False

    def put_item(self, Item: dict):  # noqa: N803 - boto3's own parameter name
        if self.fail_put:
            raise ClientError({"Error": {"Code": "ProvisionedThroughputExceededException"}}, "PutItem")
        self.puts.append(dict(Item))
        key = (Item.get("pk"), Item.get("sk"))
        self.rows = [r for r in self.rows if (r.get("pk"), r.get("sk")) != key]
        self.rows.append(dict(Item))
        return {}

    def query(self, **kw):
        self.queries.append(kw)
        if self.fail_query:
            raise ClientError({"Error": {"Code": "AccessDeniedException"}}, "Query")
        values = kw["ExpressionAttributeValues"]
        pk = values[":pk"]
        prefix = values.get(":skp")
        rows = [
            r
            for r in self.rows
            if r.get("pk") == pk
            and (prefix is None or str(r.get("sk", "")).startswith(prefix))
        ]
        rows.sort(key=lambda r: str(r.get("sk", "")))
        start = int((kw.get("ExclusiveStartKey") or {}).get("i", 0))
        if self.page_size is None:
            return {"Items": [dict(r) for r in rows[start:]]}
        page = rows[start : start + self.page_size]
        out: Dict[str, Any] = {"Items": [dict(r) for r in page]}
        if start + len(page) < len(rows):
            out["LastEvaluatedKey"] = {"i": start + len(page)}
        return out


def _svc(table: Optional[FakeTable], table_name: str = _TABLE) -> GovernUseCaseConditionsService:
    clear_all()
    svc = GovernUseCaseConditionsService(table_name=table_name, region="us-east-1")
    if table is not None:
        svc._table = table
    return svc


def _mem_svc() -> GovernUseCaseConditionsService:
    """A service with NO table configured. Its dict IS the store, so writes are legitimate
    and reads report `source="memory"` with no verdict published."""
    clear_all()
    return GovernUseCaseConditionsService(table_name="", region="us-east-1")


def _stored_row(cond: ApprovalCondition) -> dict:
    svc = GovernUseCaseConditionsService(table_name=_TABLE)
    return svc._to_item(cond)


def _condition(**over) -> ApprovalCondition:
    kwargs: Dict[str, Any] = {
        "use_case_id": _UC,
        "text": _TEXT,
        "set_by": "alice@example.com",
    }
    kwargs.update(over)
    return ApprovalCondition(**kwargs)


def _client(monkeypatch, svc: GovernUseCaseConditionsService, role: str = "OPERATOR") -> TestClient:
    """TestClient over just the portfolio router, bound to `svc`.

    PATCHES WHAT THE SOURCE DOES: `get_conditions_service` is the real accessor in
    `api/routes/govern_use_case_portfolio.py`. AUTHORIZATION IS STATED, NOT INHERITED -
    `core.rbac._extract_role` is what `require_role`'s checker consults as a module global
    at call time, so patching it sits below the dev-auth bypass and the JWKS path.
    """
    from api.routes import govern_use_case_portfolio as routes
    from core import rbac
    from core.rbac import Role

    monkeypatch.setattr(rbac, "_extract_role", lambda _request: getattr(Role, role))
    monkeypatch.setattr(routes, "get_conditions_service", lambda: svc)
    app = FastAPI()
    app.include_router(routes.router)
    return TestClient(app)


@pytest.fixture(autouse=True)
def _clean_cache():
    clear_all()
    yield
    clear_all()


# ===========================================================================
# 1. THE VACUOUS PASS IS UNREPRESENTABLE
# ===========================================================================


def test_all_verified_cannot_be_true_with_no_conditions():
    """THE SOURCE DEFECT, made impossible to construct rather than merely avoided."""
    with pytest.raises(ValidationError) as exc:
        UseCaseConditionsResponse(
            use_case_id=_UC, total=0, verified=0, unverified=0, all_verified=True, live=True
        )
    message = str(exc.value)
    # The error TEACHES, naming the shipped defect rather than saying "invalid".
    assert "all([]) == True" in message
    assert "if conditions else" in message


def test_none_is_the_only_available_answer_for_an_empty_population():
    """The positive control for the test above: None is accepted, so that test is pinning
    the True arm specifically rather than rejecting every empty response."""
    resp = UseCaseConditionsResponse(
        use_case_id=_UC, total=0, verified=0, unverified=0, all_verified=None,
        documented=False, live=True, note="measured absence",
    )
    assert resp.all_verified is None
    assert resp.documented is False


def test_no_verdict_may_be_published_over_a_dead_read():
    """A False would publish "this use case documented no conditions" - a finding - on the
    strength of a ClientError."""
    for field in ("documented", "all_verified"):
        with pytest.raises(ValidationError):
            UseCaseConditionsResponse(use_case_id=_UC, live=False, **{field: False})
        with pytest.raises(ValidationError):
            UseCaseConditionsResponse(use_case_id=_UC, live=False, **{field: True})


def test_the_counts_must_reconcile():
    """These three are published together and divided by each other; if they do not sum,
    every derived percentage is arithmetic on a miscount."""
    with pytest.raises(ValidationError):
        UseCaseConditionsResponse(
            use_case_id=_UC, total=3, verified=1, unverified=1, live=True, documented=True,
            all_verified=False,
        )


def test_the_summary_must_agree_with_the_counts_beside_it():
    """Or the two halves of one response disagree and a reader has to guess which to
    believe."""
    with pytest.raises(ValidationError):
        UseCaseConditionsResponse(
            use_case_id=_UC, total=2, verified=1, unverified=1, all_verified=True, live=True,
            documented=True,
        )
    with pytest.raises(ValidationError):
        UseCaseConditionsResponse(
            use_case_id=_UC, total=2, verified=2, unverified=0, all_verified=False, live=True,
            documented=True,
        )


# ===========================================================================
# 2. FOUR DISTINCT STATES OUT OF THE SERVICE
# ===========================================================================


def test_a_successful_read_with_no_conditions_is_a_MEASURED_ABSENCE():
    """REQ-21 is UNMET - somebody can fix that by recording the conditions. REQ-29 has NO
    VERDICT - there is nothing for "all" to range over. Two different answers off one fact,
    which is the whole point of the pair."""
    resp = _svc(FakeTable()).get_conditions(_UC)

    assert resp.live is True
    assert resp.source == SOURCE_DYNAMODB
    assert resp.total == 0
    assert resp.documented is False
    assert resp.all_verified is None
    note = resp.note or ""
    assert "measured absence" in note
    assert "NO verdict" in note


def test_a_read_with_an_unverified_condition_is_a_MEASURED_FINDING():
    table = FakeTable([_stored_row(_condition()), _stored_row(_condition(text=_TEXT2))])

    resp = _svc(table).get_conditions(_UC)

    assert resp.live is True
    assert resp.total == 2
    assert resp.verified == 0
    assert resp.unverified == 2
    assert resp.documented is True
    assert resp.all_verified is False
    assert "2 of 2" in (resp.note or "")


def test_a_read_with_every_condition_verified_is_the_only_true():
    now = datetime.utcnow()
    table = FakeTable(
        [
            _stored_row(
                _condition(
                    state=ConditionState.VERIFIED,
                    verified_by="bob@example.com",
                    verified_at=now,
                )
            )
        ]
    )

    resp = _svc(table).get_conditions(_UC)

    assert resp.total == 1
    assert resp.verified == 1
    assert resp.documented is True
    assert resp.all_verified is True
    assert resp.note is None


def test_an_unreadable_store_is_UNKNOWN_and_says_not_to_render_it_as_clean():
    table = FakeTable()
    table.fail_query = True

    resp = _svc(table).get_conditions(_UC)

    assert resp.live is False
    assert resp.source == SOURCE_UNAVAILABLE
    assert resp.conditions == []
    assert resp.documented is None
    assert resp.all_verified is None
    note = resp.note or ""
    assert "UNKNOWN" in note
    assert "NOT 'no conditions recorded'" in note
    assert "clean sheet" in note


def test_a_malformed_anchor_attempts_no_lookup():
    table = FakeTable()
    svc = _svc(table)

    resp = svc.get_conditions("kyc_banking")

    assert resp.source == SOURCE_INVALID_ID
    assert resp.live is False
    assert resp.documented is None
    assert resp.all_verified is None
    assert table.queries == []
    assert "NOT a statement" in (resp.note or "")


def test_a_memory_read_with_rows_publishes_no_verdict():
    """The rows are real for this process and invisible to every other one, and they do not
    survive a restart - so no governance fact is published off them."""
    svc = _mem_svc()
    svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")

    resp = svc.get_conditions(_UC)

    assert resp.total == 1
    assert resp.live is False
    assert resp.source == SOURCE_MEMORY
    assert resp.documented is None
    assert resp.all_verified is None
    assert "survive a restart" in (resp.note or "")


def test_the_four_states_are_four_distinct_answers():
    """ACCOUNTING over the pairs, so collapsing ANY two fails here rather than only the
    pair somebody happened to write a case for. The measured-empty and unreadable rows are
    the pair the source platform conflated."""
    verified_now = datetime.utcnow()
    states = {
        "measured-empty": _svc(FakeTable()).get_conditions(_UC),
        "measured-unverified": _svc(FakeTable([_stored_row(_condition())])).get_conditions(_UC),
        "measured-all-verified": _svc(
            FakeTable(
                [
                    _stored_row(
                        _condition(
                            state=ConditionState.VERIFIED,
                            verified_by="bob@example.com",
                            verified_at=verified_now,
                        )
                    )
                ]
            )
        ).get_conditions(_UC),
    }
    unreadable = FakeTable()
    unreadable.fail_query = True
    states["unreadable"] = _svc(unreadable).get_conditions(_UC)

    signatures = {
        name: (r.live, r.documented, r.all_verified) for name, r in states.items()
    }
    assert len(set(signatures.values())) == 4, signatures
    assert signatures["measured-empty"] == (True, False, None)
    assert signatures["measured-unverified"] == (True, True, False)
    assert signatures["measured-all-verified"] == (True, True, True)
    assert signatures["unreadable"] == (False, None, None)


# ===========================================================================
# 3. The condition record's own invariants
# ===========================================================================


def test_a_verified_condition_must_name_who_verified_it_and_when():
    """A discharge nobody is accountable for is not evidence, and `verified_by` renders
    beside the state - so a None would render as a verification by a blank."""
    with pytest.raises(ValidationError) as exc:
        _condition(state=ConditionState.VERIFIED)
    assert "verified_by" in str(exc.value)
    assert "verified_at" in str(exc.value)

    with pytest.raises(ValidationError):
        _condition(state=ConditionState.VERIFIED, verified_by="bob@example.com")
    with pytest.raises(ValidationError):
        _condition(state=ConditionState.VERIFIED, verified_at=datetime.utcnow())
    with pytest.raises(ValidationError):
        _condition(
            state=ConditionState.VERIFIED, verified_by="   ", verified_at=datetime.utcnow()
        )


def test_an_unverified_condition_must_not_carry_a_verification_stamp():
    """The reverse half. A `verified_at` on an outstanding condition would be counted as a
    real discharge date by anything measuring how long conditions take to clear."""
    with pytest.raises(ValidationError):
        _condition(verified_at=datetime.utcnow())
    with pytest.raises(ValidationError):
        _condition(verified_by="bob@example.com")


def test_a_condition_shorter_than_the_substance_floor_is_refused():
    """"TBD", "see email" and "ok" cannot be discharged or disputed."""
    assert CONDITION_TEXT_MIN == 12
    for bad in ["", "TBD", "ok", "see email"]:
        with pytest.raises(ValidationError):
            ConditionCreate(text=bad)
        with pytest.raises(ValidationError):
            _condition(text=bad)


def test_a_condition_is_born_unverified_and_the_payload_cannot_say_otherwise():
    """A condition that could be born verified would let ONE call both impose an obligation
    and discharge it - the whole control collapsed into a checkbox."""
    assert _condition().state is ConditionState.UNVERIFIED
    fields = set(ConditionCreate.model_fields)
    assert "state" not in fields
    assert "verified_by" not in fields
    assert "verified_at" not in fields
    # And no author either: a client-supplied author on a governance record is a
    # client-supplied audit trail.
    assert "set_by" not in fields
    assert "set_at" not in fields
    assert fields == {"text", "source_approval_request_id"}


def test_the_verify_payload_cannot_nominate_the_verifier():
    """The whole value of a verification is that it names somebody other than the imposer,
    which a client-supplied string cannot establish."""
    fields = set(ConditionVerifyRequest.model_fields)
    assert "verified_by" not in fields
    assert fields == {"note"}


def test_the_condition_id_is_not_an_array_index():
    """A verify call addressing a condition by POSITION would discharge the wrong one as
    soon as another was added."""
    first = _condition()
    second = _condition(text=_TEXT2)
    assert first.condition_id != second.condition_id
    assert first.condition_id.startswith("ucc-")
    assert len(first.condition_id) == len("ucc-") + 12


@pytest.mark.parametrize("bad", ["kyc_banking", "uc-xyz", "uc-a1b2c3d4e", ""])
def test_a_condition_cannot_be_filed_against_a_malformed_anchor(bad):
    with pytest.raises(ValidationError):
        _condition(use_case_id=bad)


@pytest.mark.parametrize("blank", ["", "   ", None])
def test_a_blank_anchor_is_refused_here_even_though_the_shared_type_allows_it(blank):
    """THE HOLE THIS TEST FOUND, kept as the regression. `ScopeUseCaseId` is
    `Annotated[Optional[str], ...]` and its coercion maps a blank to None - correct on every
    OTHER surface, where an unattributed record is a fact. `Field(...)` only requires the
    KEY to be present, and None is legal for an `Optional[str]`, so
    `ApprovalCondition(use_case_id="")` constructed successfully with `use_case_id=None`.

    It would then have been stored under `sk = "None#ucc-<hex>"` with
    `scope_use_case_id: None` promoted - a DynamoDB NULL, the one shape `scope_item_attrs`
    exists to prevent, and a row no `begins_with` query could ever find again.
    """
    with pytest.raises(ValidationError) as exc:
        _condition(use_case_id=blank)
    assert "required" in str(exc.value)


def test_the_same_blank_is_STILL_ACCEPTED_where_attribution_is_optional():
    """The positive control, and the reason the test above is a narrow fix rather than a
    change to the shared type. An incident, an SLA target and an approval request are all
    legitimately unattributed; only a condition is not."""
    from api.routes.approval_requests import RequestCreate
    from models.govern_operations import IncidentCreate

    assert IncidentCreate(title="t", scope_use_case_id="").scope_use_case_id is None
    assert (
        RequestCreate(
            resource_kind="m", resource_id="m", action="register", scope_use_case_id=""
        ).scope_use_case_id
        is None
    )


# ===========================================================================
# 4. Writes
# ===========================================================================


def test_adding_a_condition_stores_the_platform_scope_spelling():
    """Promoted under `scope_use_case_id` - the same attribute name `Incident`, `SLATarget`,
    `ChangeRecord` and `EvalRun` already store - so ONE future index covers all of them.

    AND under the older bare `use_case_id`, which is the assertion below that is easy to
    mistake for redundancy and delete. Both are written from one value in one literal, and
    neither is read (the service rehydrates from `data`), so the test is here to stop a
    "two spellings of one anchor" tidy-up from silently narrowing what persisted rows carry
    - the bare spelling is what the lifecycle and tier stores promote and what
    `use_case_scope_resolver` reads off the prioritization table. See
    `GovernUseCaseConditionsService._to_item` for the full reasoning.
    """
    table = FakeTable()
    svc = _svc(table)

    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")

    assert len(table.puts) == 1
    item = table.puts[0]
    assert item["pk"] == "USECASE_CONDITION"
    assert item["sk"] == f"{_UC}#{cond.condition_id}"
    assert item["scope_use_case_id"] == _UC
    assert item["use_case_id"] == _UC
    assert item["state"] == "unverified"


def test_the_server_stamps_the_author_and_the_time():
    before = datetime.utcnow() - timedelta(seconds=2)
    svc = _svc(FakeTable())

    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")

    assert cond.set_by == "alice@example.com"
    assert cond.set_at >= before
    assert cond.verified_by is None
    assert cond.verified_at is None


def test_verifying_stamps_a_second_actor_and_instant():
    table = FakeTable()
    svc = _svc(table)
    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")

    verified = svc.verify_condition(
        _UC, cond.condition_id, ConditionVerifyRequest(note="dashboard attached"), "bob@example.com"
    )

    assert verified.state is ConditionState.VERIFIED
    assert verified.verified_by == "bob@example.com"
    assert verified.verified_at is not None
    assert verified.verification_note == "dashboard attached"
    # The IMPOSER is untouched: an audit that cannot distinguish the imposer from the
    # discharger cannot answer the only interesting question about a condition.
    assert verified.set_by == "alice@example.com"
    assert verified.condition_id == cond.condition_id


def test_a_second_verification_is_refused_and_the_first_verifier_survives():
    """Applying it would overwrite the first verifier and instant - the only evidence that
    anybody independent checked the obligation."""
    table = FakeTable()
    svc = _svc(table)
    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")
    first = svc.verify_condition(_UC, cond.condition_id, ConditionVerifyRequest(), "bob@example.com")

    with pytest.raises(ConditionAlreadyVerifiedError) as exc:
        svc.verify_condition(_UC, cond.condition_id, ConditionVerifyRequest(), "carol@example.com")

    assert "bob@example.com" in str(exc.value)
    still = svc.get_conditions(_UC).conditions[0]
    assert still.verified_by == "bob@example.com"
    assert still.verified_at == first.verified_at


def test_verifying_an_unknown_condition_is_a_lookup_error():
    svc = _svc(FakeTable())
    svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")

    with pytest.raises(ConditionNotFoundError) as exc:
        svc.verify_condition(_UC, "ucc-000000000000", ConditionVerifyRequest(), "bob@example.com")

    # BOTH ids, because the two failure modes need different fixes: a wrong condition id is
    # a stale board, a right one under the wrong use case is a bad join.
    assert _UC in str(exc.value)
    assert "ucc-000000000000" in str(exc.value)


def test_a_condition_cannot_be_verified_through_a_different_use_case():
    """The sort-key prefix is what makes this fall out, and it is a real hazard: the
    condition id alone is not scoped."""
    table = FakeTable()
    svc = _svc(table)
    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")

    with pytest.raises(ConditionNotFoundError):
        svc.verify_condition(_UC_OTHER, cond.condition_id, ConditionVerifyRequest(), "bob@example.com")

    assert svc.get_conditions(_UC).conditions[0].state is ConditionState.UNVERIFIED


def test_an_unreadable_store_refuses_a_verification_rather_than_404ing_it():
    """THE ORDERING IS THE TEST. An unreadable store yields an empty map, so a lookup-first
    implementation surfaces it as "no such condition" - telling an operator their condition
    was deleted when the truth is that nobody can see it."""
    table = FakeTable([_stored_row(_condition())])
    table.fail_query = True
    svc = _svc(table)

    with pytest.raises(ConditionsStoreUnavailableError) as exc:
        svc.verify_condition(_UC, "ucc-000000000000", ConditionVerifyRequest(), "bob@example.com")

    assert "refused rather than applied" in str(exc.value)


def test_adding_a_condition_is_NOT_refused_on_an_unreadable_store():
    """The asymmetry with verify is deliberate: a create computes nothing from existing
    state, so an unreadable store cannot make it wrong - only fail it, which the fallback
    handles. Refusing would lose the one thing the operator was writing down."""
    table = FakeTable()
    table.fail_query = True
    table.fail_put = True
    svc = _svc(table)

    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")

    assert cond.text == _TEXT
    assert svc._mem[(_UC, cond.condition_id)] is cond


def test_a_failed_write_falls_back_and_is_visible_to_this_process():
    """The lifecycle store records the defect the old merge rule caused: a failed write was
    invisible even to the process that made it."""
    table = FakeTable()
    svc = _svc(table)
    table.fail_put = True

    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")
    resp = svc.get_conditions(_UC)

    assert [c.condition_id for c in resp.conditions] == [cond.condition_id]
    # And NO verdict is published off a row no other process can see.
    assert resp.live is True  # the READ succeeded
    assert resp.total == 1


@pytest.mark.parametrize("bad", ["kyc_banking", "uc-xyz", ""])
def test_a_malformed_anchor_is_refused_by_both_writers(bad):
    svc = _svc(FakeTable())
    with pytest.raises(ValueError):
        svc.add_condition(bad, ConditionCreate(text=_TEXT), "alice@example.com")
    with pytest.raises(ValueError):
        svc.verify_condition(bad, "ucc-000000000000", ConditionVerifyRequest(), "bob@example.com")


def test_two_conditions_with_the_same_words_are_two_obligations():
    """Silently collapsing them would drop one obligation on the floor."""
    svc = _svc(FakeTable())

    a = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")
    b = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "carol@example.com")

    assert a.condition_id != b.condition_id
    assert svc.get_conditions(_UC).total == 2


# ===========================================================================
# 5. Storage round-trip
# ===========================================================================


def test_the_record_rehydrates_from_data_and_not_from_the_promoted_copy():
    """The promoted attributes are WRITE-ONLY, exactly as in the lifecycle, operations and
    prioritization services, so a promoted copy can never become a second divergent source
    of truth for the state."""
    cond = _condition()
    row = _stored_row(cond)
    row["state"] = "verified"  # a lying promoted copy

    parsed = GovernUseCaseConditionsService._from_item(row)

    assert parsed is not None
    assert parsed.state is ConditionState.UNVERIFIED


def test_an_unparseable_row_is_counted_not_swallowed():
    """A corrupt row is a GAP in the numbers beside it. Silently skipping it would make an
    incomplete count look total - which for a conditions count means an unverified
    obligation can vanish out of the denominator of "all conditions verified"."""
    good = _stored_row(_condition())
    bad = dict(good)
    bad["sk"] = f"{_UC}#ucc-ffffffffffff"
    bad["data"] = json.dumps({"use_case_id": _UC})  # missing required fields
    worse = dict(good)
    worse["sk"] = f"{_UC}#ucc-eeeeeeeeeeee"
    worse["data"] = "{not json"
    table = FakeTable([good, bad, worse])
    svc = _svc(table)

    grouped, unparseable, source = svc.all_conditions()

    assert source == SOURCE_DYNAMODB
    assert unparseable == 2
    assert len(grouped[_UC]) == 1
    # And the summary PUBLISHES the gap rather than reporting 1 as a total.
    assert svc.summary().unparseable_rows == 2


def test_a_row_with_no_data_blob_is_a_gap_not_a_crash():
    table = FakeTable([{"pk": "USECASE_CONDITION", "sk": f"{_UC}#ucc-aaaaaaaaaaaa"}])

    grouped, unparseable, source = _svc(table).all_conditions()

    assert source == SOURCE_DYNAMODB
    assert unparseable == 1
    assert grouped == {}


def test_the_read_paginates_to_exhaustion():
    """A truncated conditions read manufactures a PASS: a missing unverified condition flips
    `all_verified` from False to True. So there is no cap, unlike the incident read."""
    rows = [_stored_row(_condition(text=f"Condition number {n} must hold")) for n in range(7)]
    table = FakeTable(rows)
    table.page_size = 2

    resp = _svc(table).get_conditions(_UC)

    assert resp.total == 7
    assert resp.all_verified is False


def test_conditions_are_grouped_by_use_case_and_never_leak_across():
    rows = [
        _stored_row(_condition()),
        _stored_row(_condition(use_case_id=_UC_OTHER, text=_TEXT2)),
    ]
    svc = _svc(FakeTable(rows))

    mine = svc.get_conditions(_UC)
    theirs = svc.get_conditions(_UC_OTHER)

    assert mine.total == 1
    assert theirs.total == 1
    assert mine.conditions[0].text == _TEXT
    assert theirs.conditions[0].text == _TEXT2


def test_the_summary_only_lists_use_cases_that_have_conditions():
    """This store cannot enumerate the registry, so an entry of `{total: 0}` for every other
    use case would be a claim about a population it never saw."""
    svc = _svc(FakeTable([_stored_row(_condition())]))

    summary = svc.summary()

    assert summary.by_use_case == {_UC: {"total": 1, "verified": 0, "unverified": 1}}
    assert summary.use_cases_with_conditions == 1
    assert summary.total_conditions == 1
    assert _UC_OTHER not in summary.by_use_case


def test_the_summary_reports_an_unreadable_store_as_unknown():
    table = FakeTable()
    table.fail_query = True

    summary = _svc(table).summary()

    assert summary.live is False
    assert summary.total_conditions == 0
    assert "because nothing was measured" in (summary.note or "")


def test_a_failed_read_is_never_cached():
    """One transient DynamoDB failure must not pin the whole portfolio to "unreadable" for
    the length of a TTL window."""
    table = FakeTable([_stored_row(_condition())])
    table.fail_query = True
    svc = _svc(table)

    first = svc.all_conditions()
    table.fail_query = False
    second = svc.all_conditions()

    assert first[2] == SOURCE_UNAVAILABLE
    assert second[2] == SOURCE_DYNAMODB


def test_a_successful_read_IS_cached():
    """The positive control: without it the test above would pass over a service that never
    caches anything."""
    table = FakeTable([_stored_row(_condition())])
    svc = _svc(table)

    svc.all_conditions()
    before = len(table.queries)
    svc.all_conditions()

    assert len(table.queries) == before


def test_a_write_invalidates_the_cached_snapshot():
    """Otherwise a condition an operator just recorded is invisible for 30s and they
    conclude the write failed - the exact defect `_invalidate_model_spine` was written for
    one table over."""
    table = FakeTable()
    svc = _svc(table)
    assert svc.get_conditions(_UC).total == 0

    svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")

    assert svc.get_conditions(_UC).total == 1


def test_the_verify_path_does_not_read_through_the_cache():
    """A verification decided from a 30-second-old view can silently replace one somebody
    else recorded 10 seconds ago, and there is no `expected_current_stage` on this request
    for the caller to have been wrong about."""
    table = FakeTable()
    svc = _svc(table)
    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")
    svc.all_conditions()  # warm the snapshot
    before = len(table.queries)

    svc.verify_condition(_UC, cond.condition_id, ConditionVerifyRequest(), "bob@example.com")

    assert len(table.queries) > before
    # And the fresh read was PREFIX-scoped to this use case, not the whole partition.
    assert table.queries[-1]["ExpressionAttributeValues"][":skp"] == f"{_UC}#"


# ===========================================================================
# 6. Through the HTTP surface
# ===========================================================================


def test_getting_conditions_publishes_both_verdicts(monkeypatch):
    svc = _svc(FakeTable())
    client = _client(monkeypatch, svc, role="VIEWER")

    resp = client.get(f"/govern/use-case-portfolio/{_UC}/conditions")

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["documented"] is False
    assert body["all_verified"] is None
    assert body["live"] is True


def test_posting_a_condition_is_a_201(monkeypatch):
    table = FakeTable()
    svc = _svc(table)
    client = _client(monkeypatch, svc, role="OPERATOR")

    resp = client.post(
        f"/govern/use-case-portfolio/{_UC}/conditions", json={"text": _TEXT}
    )

    assert resp.status_code == 201, resp.text
    assert resp.json()["state"] == "unverified"
    assert len(table.puts) == 1


def test_posting_a_condition_is_not_reachable_by_a_viewer(monkeypatch):
    table = FakeTable()
    client = _client(monkeypatch, _svc(table), role="VIEWER")

    resp = client.post(
        f"/govern/use-case-portfolio/{_UC}/conditions", json={"text": _TEXT}
    )

    assert resp.status_code == 403, resp.text
    assert table.puts == []


def test_verifying_is_not_reachable_by_a_viewer(monkeypatch):
    table = FakeTable()
    svc = _svc(table)
    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")
    client = _client(monkeypatch, svc, role="VIEWER")

    resp = client.post(
        f"/govern/use-case-portfolio/{_UC}/conditions/{cond.condition_id}/verify", json={}
    )

    assert resp.status_code == 403, resp.text
    assert svc.get_conditions(_UC).conditions[0].state is ConditionState.UNVERIFIED


def test_a_short_condition_is_a_422(monkeypatch):
    table = FakeTable()
    client = _client(monkeypatch, _svc(table), role="OPERATOR")

    resp = client.post(f"/govern/use-case-portfolio/{_UC}/conditions", json={"text": "TBD"})

    assert resp.status_code == 422, resp.text
    assert table.puts == []


def test_the_four_refusals_are_four_status_codes(monkeypatch):
    """Collapsing them sends the operator to fix the wrong thing. COUNTED as a set, so a
    future change that maps two of them to one code fails here."""
    table = FakeTable()
    svc = _svc(table)
    cond = svc.add_condition(_UC, ConditionCreate(text=_TEXT), "alice@example.com")
    client = _client(monkeypatch, svc, role="OPERATOR")
    base = "/govern/use-case-portfolio"

    # 400: malformed anchor in the path.
    bad_anchor = client.post(f"{base}/kyc_banking/conditions/{cond.condition_id}/verify", json={})
    # 404: no such condition.
    missing = client.post(f"{base}/{_UC}/conditions/ucc-000000000000/verify", json={})
    # 409: already verified.
    client.post(f"{base}/{_UC}/conditions/{cond.condition_id}/verify", json={})
    again = client.post(f"{base}/{_UC}/conditions/{cond.condition_id}/verify", json={})
    # 503: the store cannot be read.
    table.fail_query = True
    clear_all()
    dead = client.post(f"{base}/{_UC}/conditions/{cond.condition_id}/verify", json={})

    codes = [bad_anchor.status_code, missing.status_code, again.status_code, dead.status_code]
    assert codes == [400, 404, 409, 503], codes
    assert len(set(codes)) == 4


def test_the_conditions_summary_route_is_reachable_and_not_shadowed(monkeypatch):
    """FastAPI matches in DECLARATION ORDER, so a static segment declared after
    `/{use_case_id}` at the same depth is unreachable. This one is two segments deep so it
    could not in fact be shadowed - the test exists because the next one added might be."""
    svc = _svc(FakeTable([_stored_row(_condition())]))
    client = _client(monkeypatch, svc, role="VIEWER")

    resp = client.get("/govern/use-case-portfolio/conditions/summary")

    assert resp.status_code == 200, resp.text
    assert resp.json()["use_cases_with_conditions"] == 1


def test_the_two_condition_writes_declare_operator_in_the_source():
    """Parsed, so a future refactor that drops the dependency fails here rather than
    silently opening a write. `test_govern_rbac_write_coverage.py` is the accounting
    identity over the whole tree; this is the per-handler half."""
    tree = ast.parse((SRC / "api" / "routes" / "govern_use_case_portfolio.py").read_text("utf8"))
    found: Dict[str, List[str]] = {}
    for node in ast.walk(tree):
        if not isinstance(node, ast.FunctionDef):
            continue
        if node.name not in ("add_condition", "verify_condition"):
            continue
        found[node.name] = [
            a.attr
            for d in list(node.args.defaults) + list(node.args.kw_defaults or [])
            if d is not None
            for sub in ast.walk(d)
            if isinstance(sub, ast.Call)
            and isinstance(sub.func, ast.Name)
            and sub.func.id == "require_role"
            for a in sub.args
            if isinstance(a, ast.Attribute)
        ]
    assert found == {"add_condition": ["OPERATOR"], "verify_condition": ["OPERATOR"]}


# ===========================================================================
# 7. The SIGNAL CONTRACT a gate evaluator will call
# ===========================================================================
#
# THIS SECTION USED TO PIN THE GATE TABLE'S PROSE as evidence that this workstream had not
# edited `models/govern_use_case_gates.py`. It would have gone RED the moment the gate was
# wired, which is the intended next step - and a test that fails when somebody does the
# thing this work exists to enable either blocks the wiring or gets deleted by whoever hits
# it. "Did this workstream edit that file" is a question for a diff. See the equivalent
# section of `tests/test_approval_use_case_attribution.py` for the full reasoning.
#
# Pinned instead: the METHODS and RESPONSE FIELDS the evaluator reads. A field read through
# `getattr(resp, name, None)` is silently None when it is missing, so a rename here would
# make the gate publish "unmeasurable" for a signal that exists - the exact failure this
# whole workstream was created to remove, reintroduced one layer up.


def test_the_conditions_signal_contract_a_gate_evaluator_calls():
    """Subset, not equality: adding a field is free, removing one is not."""
    for name in ("all_conditions", "get_conditions", "summary", "add_condition", "verify_condition"):
        assert callable(getattr(GovernUseCaseConditionsService, name)), name

    assert {
        "use_case_id",
        "conditions",
        "total",
        "verified",
        "unverified",
        "documented",
        "all_verified",
        "live",
        "source",
        "note",
    } <= set(UseCaseConditionsResponse.model_fields)

    assert {
        "condition_id",
        "use_case_id",
        "text",
        "set_by",
        "set_at",
        "state",
        "verified_by",
        "verified_at",
        "verification_note",
        "source_approval_request_id",
    } <= set(ApprovalCondition.model_fields)


def test_both_verdict_fields_are_three_valued_not_boolean():
    """`Optional[bool]`, and that is the load-bearing type choice of this whole module. A
    `bool` cannot express "nobody measured this", so the only value it could return for an
    unreadable store is the reassuring one - which is the defect
    `models/govern_use_case_gates.py` was written to remove one layer up ("A boolean cannot
    express 'nobody measured this', so the only value those checks could return was the
    reassuring one")."""
    for field in ("documented", "all_verified"):
        annotation = UseCaseConditionsResponse.model_fields[field].annotation
        assert annotation == Optional[bool], (field, annotation)
        # None is the DEFAULT, so a response built without stating a verdict has none.
        assert UseCaseConditionsResponse.model_fields[field].default is None, field


def test_the_three_source_values_a_gate_must_tell_apart_are_exported():
    """A gate switching on a literal it typed itself would silently stop matching if one of
    these is reworded. They are module constants for that reason."""
    assert (SOURCE_DYNAMODB, SOURCE_MEMORY, SOURCE_UNAVAILABLE, SOURCE_INVALID_ID) == (
        "dynamodb",
        "memory",
        "unavailable",
        "invalid-id",
    )
    assert len({SOURCE_DYNAMODB, SOURCE_MEMORY, SOURCE_UNAVAILABLE, SOURCE_INVALID_ID}) == 4

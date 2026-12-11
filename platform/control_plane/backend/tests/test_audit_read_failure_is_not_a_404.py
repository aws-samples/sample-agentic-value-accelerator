"""A failed audit-store read must not answer "Audit event not found".

THE DEFECT, AND WHY IT IS WORSE THAN THE USUAL SHAPE. `GovernAuditService.get` swallowed
every read failure and returned `None`; the route turns `None` into
`404 "Audit event not found"`. So an unreadable table made a POSITIVE CLAIM ABOUT THE
RECORD - to a caller who was asking precisely because they needed to know whether it
existed.

Most instances of this family publish an empty list, which is at least an absence of
information. A 404 is an assertion. On an audit log, told to an auditor, it is the most
consequential version of the error available: *"no such event"* from a broken read is
misinformation, not an outage.

The direction document names it as §6 obligation 1 - *"a failure to EVALUATE must never
render as 'nothing to do'"* - and `list_feed()` in the same service has carried the honest
contract all along (`live` is about the READ, never the row count). The single-item path
simply never got it.

THE BUFFER FALLBACK IS NOT THE DEFECT and is deliberately preserved. During a table outage
an event may legitimately exist only in the in-memory buffer, so a buffer HIT after a failed
read returns a real record. Only a buffer MISS after a failed read is unanswerable.

THREE STATES, AND THE TEST'S JOB IS TO KEEP THEM THREE:

    table answered, no such event   -> None  -> 404   (a measured absence)
    table failed, buffer HIT        -> event -> 200   (a real record, from memory)
    table failed, buffer MISS       -> raise -> 503   (UNKNOWN, retry, do not conclude)
"""

from __future__ import annotations

from typing import Any, Dict, Optional

import pytest

from services.govern_audit_service import AuditEventReadUnavailable, GovernAuditService


class _Boom(Exception):
    """A read failure that is not a 'table absent' case - e.g. throttling or denial."""


class _FailingTable:
    """Every read raises. Records the attempts so "it was asked" is checkable."""

    def __init__(self) -> None:
        self.gets = 0
        self.queries = 0

    def get_item(self, **_kw):  # noqa: ANN003
        self.gets += 1
        raise _Boom("ProvisionedThroughputExceededException")

    def query(self, **_kw):  # noqa: ANN003
        self.queries += 1
        raise _Boom("AccessDeniedException")


class _AnsweringTable:
    """A healthy table holding exactly the items given."""

    def __init__(self, items: Optional[list[Dict[str, Any]]] = None) -> None:
        self._items = list(items or [])

    def get_item(self, Key):  # noqa: N803 - boto3's keyword
        for it in self._items:
            if it.get("pk") == Key.get("pk") and it.get("sk") == Key.get("sk"):
                return {"Item": it}
        return {}

    def query(self, **_kw):  # noqa: ANN003
        return {"Items": list(self._items)}


def _svc(table) -> GovernAuditService:
    """A service whose table is the fake.

    `svc.table` is the attribute the source consults - read out of `get()` rather than
    guessed. This repo's most repeated mistake is patching a plausible accessor name, which
    silently patches nothing and reaches a live table; `tests/conftest.py` blocks that
    traffic but only after the test has stopped testing what it thinks it is.
    """
    s = GovernAuditService(table_name="t")
    s.table = table  # type: ignore[assignment]
    return s


# ───────────────── the state that was being misreported ─────────────────


def test_a_failed_read_with_an_empty_buffer_RAISES_rather_than_returning_None():
    """THE DEFECT. `None` here is what the route turns into 404 'not found'."""
    table = _FailingTable()
    svc = _svc(table)
    with pytest.raises(AuditEventReadUnavailable) as exc:
        svc.get("evt-does-not-matter")
    assert table.queries == 1, "the table must actually have been asked"
    assert exc.value.event_id == "evt-does-not-matter"
    assert "UNKNOWN" in str(exc.value)
    assert "not absent" in str(exc.value), (
        "the message must distinguish unknown from absent, because that distinction IS "
        "the fix - an auditor told 'no such event' by a broken read is misinformed"
    )


def test_the_same_holds_on_the_ts_fast_path_when_the_read_fails():
    """`ts` takes a different branch (GetItem, not Query) and must not be the exception.

    A fix applied to one branch and not the other would leave the defect reachable by
    passing a timestamp - which a caller who HAS the timestamp is especially likely to do.
    """
    table = _FailingTable()
    with pytest.raises(AuditEventReadUnavailable):
        _svc(table).get("evt-1", ts="2026-12-02T00:00:00Z")
    assert table.gets == 1


# ───────────────── and the two states that must NOT raise ─────────────────


def test_a_failed_read_with_the_event_IN_THE_BUFFER_returns_it():
    """The buffer fallback is preserved: during an outage the record is real.

    Without this arm the fix could be "raise whenever the table fails", which would break
    local development and lose events that legitimately exist only in memory.
    """
    table = _FailingTable()
    svc = _svc(table)
    # `_from_buffer` is the lookup the failure branch calls - stubbed to a HIT so the arm
    # under test is the one where the record really exists in memory.
    svc._from_buffer = lambda _id: "A-REAL-EVENT"  # type: ignore[assignment]
    assert svc.get("evt-buffered") == "A-REAL-EVENT"
    assert table.queries == 1, (
        "the table must still have been attempted - returning the buffered copy without "
        "trying the store would make the fallback a cache rather than a degrade"
    )


def test_a_HEALTHY_table_that_does_not_hold_the_event_still_returns_None():
    """THE DISCRIMINATING ARM. A measured absence must stay a 404.

    Without this the fix could be "always raise", which would convert every genuine
    not-found into a 503 and make the endpoint useless for its actual purpose.
    """
    svc = _svc(_AnsweringTable(items=[]))
    svc._from_buffer = lambda _id: None  # type: ignore[assignment]
    assert svc.get("evt-genuinely-absent") is None, (
        "a table that ANSWERED and holds no such event is a measured absence, and None is "
        "the honest value - the route maps it to 404 correctly"
    )


def test_a_healthy_table_that_HOLDS_the_event_returns_it():
    """The plain success path, so the suite is not only about failures."""
    svc = _svc(_AnsweringTable(items=[{"pk": svc_pk(), "sk": "x", "id": "evt-9"}]))
    svc._from_item = lambda item: f"EVENT:{item['id']}"  # type: ignore[assignment]
    assert svc.get("evt-9") == "EVENT:evt-9"


def test_the_ts_FAST_PATH_also_returns_None_for_a_measured_absence():
    """FOUND BY MUTATION, AND IT WAS A COVERAGE GAP RATHER THAN A BUG.

    `get()` has two branches: with `ts` it does a direct `GetItem`, without it a bounded
    `Query`. The healthy-table test above goes through the QUERY branch, so a mutation that
    made the `ts` branch raise on a measured absence SURVIVED the whole suite - the
    endpoint would have answered 503 for every genuine not-found whenever a caller supplied
    a timestamp, which is exactly the caller most likely to supply one.

    That is the recorded "a fixture that does not cross the branch" defect: two arms, one
    tested. The failure arm of the `ts` path IS covered
    (`test_the_same_holds_on_the_ts_fast_path_when_the_read_fails`); its SUCCESS-with-absence
    arm was not.
    """
    svc = _svc(_AnsweringTable(items=[]))
    svc._from_buffer = lambda _id: None  # type: ignore[assignment]
    assert svc.get("evt-absent", ts="2026-12-02T00:00:00Z") is None, (
        "the ts fast path raised for a measured absence; the table ANSWERED and holds no "
        "such key, so None is the honest value and the route maps it to 404"
    )


def svc_pk() -> str:
    """The service's partition key, read off the class rather than hardcoded."""
    return GovernAuditService.PK


# ───────────────── the route maps the two states to different codes ─────────────────


def test_the_route_answers_503_for_an_unreadable_store_and_404_for_an_absence():
    """FOUND BY REASONING ABOUT THE CONSUMER, and only a route test can see a status code.

    Every assertion above drives the SERVICE, so none of them could tell 503 from 404 -
    and the status code is the entire user-visible difference. This repo has already had a
    fix at the wrong layer survive a full service suite.
    """
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes import govern_audit as routes
    from core import rbac
    from core.rbac import Role

    class _Svc:
        def __init__(self, mode: str) -> None:
            self.mode = mode

        def get(self, event_id: str, ts=None):  # noqa: ANN001
            if self.mode == "unreadable":
                raise AuditEventReadUnavailable(event_id, _Boom("AccessDeniedException"))
            return None

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
        app = FastAPI(title="t")
        app.include_router(routes.router, prefix="/api/v1")
        client = TestClient(app)

        mp.setattr(routes, "get_service", lambda: _Svc("unreadable"))
        r = client.get("/api/v1/govern/audit/events/evt-1")
        assert r.status_code == 503, (
            f"an unreadable audit store answered {r.status_code}; 404 would assert the "
            "event does not exist, which is the defect"
        )
        body = r.json()["detail"]
        assert body["refused_by"] == "audit-store-unreadable"
        assert body["event_id"] == "evt-1"
        assert "NOT 'event not found'" in body["note"]

        mp.setattr(routes, "get_service", lambda: _Svc("absent"))
        r = client.get("/api/v1/govern/audit/events/evt-2")
        assert r.status_code == 404, (
            "a measured absence must still be 404 - the fix must not turn every not-found "
            "into a 503"
        )

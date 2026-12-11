"""The audit feed must say WHERE its events came from, and which of them were planted.

TWO DEFECTS, ONE SURFACE.

B3 - "live" meant "the endpoint answered". `GET /govern/audit/events` returns a BARE LIST
with no `live`/`source`/`note`, and when the DynamoDB query throws, the service serves its
in-memory `_mem` buffer at HTTP 200. A frontend whose only available test is "did the fetch
resolve" therefore badges a buffer-served list Live. Measured symptom: three reloads of
/govern/audit over an unchanged data state badged Demo, then Live (Audit API), then Live
(Audit API) - nondeterministic liveness, because the 60s table-retry cool-off decides which
arm each request takes. The service ALREADY knew which arm it had taken (`degraded
["table_read_failed"]`, used to suppress caching) and threw the fact away at the return
statement.

B6 - seeded events came back as measured. `POST /govern/graduation/seed` writes thousands
of dated APPROVAL events with an actor at a reserved example domain and NO marker, so they
were indistinguishable from recorded decisions in the audit API, under a Live badge earned
by a reachable table. `live: true` is an honest answer about the TRANSPORT; it is not an
answer to "is this row a measurement of my estate".

BOTH HALVES OF EACH, because the second is the one that gets forgotten:

  * a failed read     -> live False, a note that names the degrade, and counts that
                         describe the buffer rather than being published as the log's.
  * a measured zero   -> live TRUE with a real empty list and a note saying the zero was
                         measured. An empty live read is data, not a degrade, and it must
                         also still CACHE (a predicate testing `bool(events)` would re-query
                         DynamoDB on every request for exactly the healthy, empty case).
  * a marked event    -> counted in `seeded`.
  * an unmarked event -> counted in `measured`, never upgraded or downgraded by accident.

Wire compatibility is asserted too: `GET /govern/audit/events` still returns a bare array.
"""

from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient

# Match the other Govern service tests: src on the path, no Settings env chain needed.
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), os.pardir, "src")))

from core.ttl_cache import invalidate  # noqa: E402
from models.govern_audit import (  # noqa: E402
    AuditCategory,
    AuditEvent,
    AuditEventCreate,
    AuditSeverity,
)
from services.govern_audit_service import (  # noqa: E402
    DEMO_SEED_MARKER,
    DEMO_TITLE_PREFIX,
    AuditEventFeed,
    GovernAuditService,
    is_seeded_event,
    seed_marker,
)

_TABLE = "fsi-control-plane-govern-audit-test"
_REGION = "us-east-1"

_NOT_FOUND = ClientError(
    {"Error": {"Code": "ResourceNotFoundException", "Message": "Requested resource not found"}},
    "Query",
)


class _MissingTable:
    """A boto3 Table stand-in whose every operation raises as if the table is absent."""

    def put_item(self, **kwargs):
        raise _NOT_FOUND

    def get_item(self, **kwargs):
        raise _NOT_FOUND

    def query(self, **kwargs):
        raise _NOT_FOUND


class _FakeTable:
    """A table that answers. `last_key` simulates a page cut short by the Limit."""

    def __init__(self, items=None, last_key=None):
        self.items = list(items or [])
        self.last_key = last_key
        self.queries = 0
        self.puts = []

    def put_item(self, Item):  # noqa: N803 - boto3's own kwarg name
        self.puts.append(Item)

    def query(self, **kwargs):
        self.queries += 1
        resp = {"Items": list(self.items)}
        if self.last_key is not None:
            resp["LastEvaluatedKey"] = self.last_key
        return resp


def _reset_shared_state():
    """`_mem` and the cool-off are CLASS-level, and collection order is randomized."""
    GovernAuditService._mem = []
    GovernAuditService._table_ok = None
    GovernAuditService._table_failed_at = None
    # The feed caches under `audit:list:<table>:<category>:<limit>`; a leftover entry from
    # another test would answer before the fake table is ever consulted.
    invalidate()


def _service(table, table_name: str = _TABLE) -> GovernAuditService:
    _reset_shared_state()
    svc = GovernAuditService.__new__(GovernAuditService)
    svc.table_name = table_name
    svc.region = _REGION
    svc.table = table
    return svc


def _event(**overrides) -> AuditEvent:
    fields = dict(
        category=AuditCategory.APPROVAL,
        severity=AuditSeverity.LOW,
        actor="alice@example.com",
        summary="Handoff approved",
        action="approve",
        agent="agt-00001",
    )
    fields.update(overrides)
    return AuditEvent(**fields)


def _seeded_event(slug: str = "graduation-backfill-agt-00001") -> AuditEvent:
    """An event marked exactly the way POST /govern/graduation/seed marks them."""
    return _event(
        summary=f"{DEMO_TITLE_PREFIX}Retail-Agent-1: backfilled decision",
        decision_context=f"{seed_marker(slug)} Seeded historical decision for the demo roster.",
        created_by="seed",
    )


# ───────────────────────── B3 (a). The failed-read half ─────────────────────────


def test_a_failed_table_read_is_not_live_and_says_why():
    """The buffer is served at HTTP 200; `live` is what stops that reading as a measurement."""
    svc = _service(_MissingTable())
    svc.append(AuditEventCreate(
        category=AuditCategory.APPROVAL, actor="alice@example.com",
        summary="Handoff approved", action="approve", agent="agt-00001",
    ))

    feed = svc.list_feed()

    assert feed.live is False
    assert feed.source == "memory"
    assert feed.note and "unreachable" in feed.note
    # The buffered event is still returned - and still counted - so the degrade is not
    # paid for by dropping an event that really exists.
    assert feed.total == 1
    assert len(feed.events) == 1
    assert feed.seeded + feed.measured == feed.total


def test_a_failed_read_with_an_empty_buffer_is_not_a_measured_zero():
    """0 events from a failed read must be distinguishable from 0 events in the log."""
    svc = _service(_MissingTable())

    degraded = svc.list_feed()

    assert degraded.total == 0
    assert degraded.live is False
    assert degraded.source == "memory"
    # The note has to carry the distinction the number cannot.
    assert degraded.note and "not a measured zero" in degraded.note

    # The same zero from a table that answered is a DIFFERENT answer, and the payload says
    # so on three fields. This is the pair that was byte-identical before.
    measured = _service(_FakeTable(items=[])).list_feed()
    assert measured.total == 0
    assert (measured.live, measured.source) == (True, "dynamodb")
    assert (degraded.live, degraded.source) != (measured.live, measured.source)


def test_a_failed_read_is_never_cached_so_recovery_is_immediate():
    """A buffer-served payload pinned for the 60s TTL is the degrade outliving its cause."""
    svc = _service(_MissingTable())

    assert svc.list_feed().live is False
    assert svc.list_feed().live is False  # still re-probing, not a cached False

    # Swap in a healthy table: the next read must report live without waiting out a TTL.
    svc.table = _FakeTable(items=[])
    assert svc.list_feed().live is True


# ───────────────────────── B3 (b). The measured half ─────────────────────────


def test_a_table_that_answers_with_rows_is_live():
    table = _FakeTable()
    svc = _service(table)
    table.items = [svc._to_item(_event()), svc._to_item(_event(summary="Handoff rejected", action="reject"))]

    feed = svc.list_feed()

    assert feed.live is True
    assert feed.source == "dynamodb"
    assert feed.total == 2
    assert feed.truncated is False
    # Nothing to caveat: not truncated, not empty, nothing unpersisted.
    assert feed.note is None


def test_an_empty_live_read_is_a_measured_zero_not_a_degrade():
    """THE HALF THAT GETS FORGOTTEN: a real 0 has to survive and render as 0."""
    svc = _service(_FakeTable(items=[]))

    feed = svc.list_feed()

    assert feed.live is True
    assert feed.source == "dynamodb"
    assert feed.events == []
    assert feed.total == 0
    assert feed.seeded == 0
    assert feed.measured == 0
    assert feed.truncated is False
    assert feed.note and "measured zero" in feed.note


def test_a_measured_zero_still_caches():
    """`should_cache` tests provenance, not `bool(events)`.

    A predicate testing the value would refuse to cache a legitimately empty log and
    re-issue the DynamoDB query on every single request - for the healthiest state there
    is - while implying the store was broken.
    """
    table = _FakeTable(items=[])
    svc = _service(table)

    first = svc.list_feed()
    second = svc.list_feed()

    assert table.queries == 1
    assert first.live is second.live is True
    assert second.total == 0


def test_a_capped_page_reports_its_total_as_a_floor():
    table = _FakeTable(last_key={"pk": "AUDIT", "sk": "2026-01-01T00:00:00#ae-x"})
    svc = _service(table)
    table.items = [svc._to_item(_event())]

    feed = svc.list_feed(limit=1)

    assert feed.live is True
    assert feed.truncated is True
    assert feed.total == 1
    assert feed.note and "floor" in feed.note


def test_an_unset_table_name_is_not_reported_as_a_failed_read():
    """Two different causes; a DynamoDB-failure note would name the wrong one."""
    svc = _service(_MissingTable(), table_name="")

    feed = svc.list_feed()

    assert feed.live is False
    assert feed.source == "not-configured"
    assert feed.note and "GOVERN_AUDIT_TABLE_NAME" in feed.note


def test_an_unpersisted_event_is_merged_and_caveated_without_losing_liveness():
    """The read WAS a measurement; the buffered row is the caveat, not the verdict."""
    table = _FakeTable()
    svc = _service(table)
    table.items = [svc._to_item(_event(summary="Recorded in the table"))]
    # A row that reached _mem because a PutItem failed earlier.
    svc._buffer(_event(summary="Never written"))

    feed = svc.list_feed()

    assert feed.live is True
    assert feed.total == 2
    assert feed.note and "never written" in feed.note.lower()


# ───────────────────── B3. Wire compatibility + route wiring ─────────────────────


def test_list_still_returns_a_bare_list_on_both_arms():
    """`GET /govern/audit/events` publishes a bare array and callers parse it as one."""
    live = _service(_FakeTable(items=[]))
    assert live.list() == []

    degraded = _service(_MissingTable())
    degraded.append(AuditEventCreate(
        category=AuditCategory.APPROVAL, actor="alice@example.com",
        summary="Handoff approved", action="approve",
    ))
    rows = degraded.list()
    assert isinstance(rows, list)
    assert len(rows) == 1
    assert isinstance(rows[0], AuditEvent)
    assert rows == degraded.list_feed().events


@pytest.fixture
def wired(monkeypatch):
    """TestClient over just the audit router, with the service faked.

    AUTHORIZATION IS STATED, NOT INHERITED. `core.rbac._extract_role` is what
    `require_role`'s checker consults, looked up as a module global at call time, so
    patching it sits BELOW the dev-auth bypass, the JWKS path and `x-user-role`. These
    cases used to pass only because `USE_DEV_AUTH`'s Field default was True; that default
    was removed on 2026-10-28 and 3 cases here turned 401. Full reasoning in the `_client`
    docstring of tests/test_govern_operations_write_path.py.
    """

    def _wire(table):
        from api.routes import govern_audit as routes
        from core import rbac
        from core.rbac import Role

        monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
        svc = _service(table)
        monkeypatch.setattr(routes, "get_service", lambda: svc)
        app = FastAPI()
        app.include_router(routes.router)
        return TestClient(app), svc

    return _wire


def test_the_bare_list_route_still_answers_with_a_json_array(wired):
    table = _FakeTable()
    client, svc = wired(table)
    table.items = [svc._to_item(_event())]

    resp = client.get("/govern/audit/events")

    assert resp.status_code == 200
    body = resp.json()
    assert isinstance(body, list)
    assert body[0]["action"] == "approve"


def test_the_feed_route_publishes_exactly_the_documented_envelope(wired):
    """This is the shape the frontend client is built against. Pin every key."""
    table = _FakeTable()
    client, svc = wired(table)
    table.items = [svc._to_item(_event()), svc._to_item(_seeded_event())]

    resp = client.get("/govern/audit/events/feed")

    assert resp.status_code == 200
    body = resp.json()
    assert set(body) == {
        "events", "total", "seeded", "measured", "truncated", "live", "source", "note",
    }
    assert body["live"] is True
    assert body["source"] == "dynamodb"
    assert body["total"] == 2
    assert body["seeded"] == 1
    assert body["measured"] == 1
    assert body["truncated"] is False
    assert len(body["events"]) == 2
    # The events are the same DTO the bare list publishes - no re-shaping.
    assert {"id", "ts", "category", "severity", "actor", "summary", "action"} <= set(body["events"][0])


def test_the_feed_route_is_declared_before_the_event_id_route():
    """FastAPI matches in declaration order; the reverse makes /feed a 404 event lookup."""
    from api.routes import govern_audit as routes

    paths = [getattr(r, "path", "") for r in routes.router.routes]
    assert paths.index("/govern/audit/events/feed") < paths.index("/govern/audit/events/{event_id}")


def test_an_invalid_category_is_422_on_both_read_routes(wired):
    client, _svc = wired(_FakeTable(items=[]))

    assert client.get("/govern/audit/events", params={"category": "nope"}).status_code == 422
    assert client.get("/govern/audit/events/feed", params={"category": "nope"}).status_code == 422


# ───────────────────────── B6 (c). Seeded vs recorded ─────────────────────────


def test_is_seeded_event_requires_both_markers():
    """REWRITTEN DELIBERATELY. This test used to assert the opposite.

    It pinned the ANY-one-signal rule - a token in `decision_context` alone, or the
    `[DEMO] ` prefix alone, each sufficient - and `_event()`'s default summary carries no
    prefix, so those two assertions were exactly the token-only shape that
    misclassified 16 genuine `attestation-update` rows. See `is_seeded_event`.

    Both markers together are seeded. Either alone is not.
    """
    both = _event(
        summary=f"{DEMO_TITLE_PREFIX}backfilled decision",
        decision_context=f"{seed_marker('x')} context",
    )
    assert is_seeded_event(both) is True

    # The token may be carried in any of the free-text fields, as long as the prefix is
    # also present - the seeder's haystack is unchanged.
    assert is_seeded_event(_event(
        summary=f"{DEMO_TITLE_PREFIX}backfilled decision",
        evidence=f"{DEMO_SEED_MARKER}:x",
    )) is True

    # Token alone: NOT seeded. This is the attestation-update shape.
    assert is_seeded_event(_event(decision_context=f"{seed_marker('x')} context")) is False
    assert is_seeded_event(_event(evidence=f"{DEMO_SEED_MARKER}:x")) is False

    # Prefix alone: NOT seeded. A summary is user-editable free text.
    assert is_seeded_event(_event(summary=f"{DEMO_TITLE_PREFIX}backfilled decision")) is False

    # Independent third signal, kept for rows written before the marker existed.
    assert is_seeded_event(_event(created_by="seed")) is True


def test_a_genuine_attestation_update_carrying_the_token_is_measured():
    """THE 16 ROWS. The exact shape the attestation route emits.

    `PUT .../attestation` quotes the attestation's `notes` and `owner` into
    `decision_context`, and the demo seeder puts the token in those notes. The resulting
    audit event is a REAL record of a write that really happened, and it composes its own
    summary with no `[DEMO] ` prefix. Measured live on 2026-10-26: 16 of the 21 rows in
    the table have this shape, and the old token-only rule called every one of them a
    plant - which a token-only teardown would then have DELETED.
    """
    genuine = _event(
        action="attestation-update",
        actor="person@example.com",
        created_by="person@example.com",
        summary=(
            "Attestation created for control HKMA-A-1 in HKMA ART: status none -> pass"
        ),
        evidence="attestation:hkma-art#HKMA-A-1",
        decision_context=(
            "Status none -> pass. "
            f"owner={DEMO_TITLE_PREFIX}person@example.com (seeded, not a real control "
            f"owner) [{DEMO_SEED_MARKER}:hkma-a-1-governance-framework], "
            "reviewed_by=unset, auto_detected=False, source=manual. "
            f"Notes: {DEMO_TITLE_PREFIX}HKMA ART Annex C "
            f"[{DEMO_SEED_MARKER}:hkma-a-1-governance-framework]"
        ),
    )
    assert is_seeded_event(genuine) is False, (
        "a genuine attestation-update that merely QUOTES a seeded note is a measurement"
    )


def test_a_recorded_event_is_not_counted_as_seeded():
    """The half that gets forgotten: a real event must not be downgraded by the detector."""
    assert is_seeded_event(_event()) is False
    assert is_seeded_event(_event(
        actor="alice@example.com",
        created_by="alice@example.com",
        decision_context="Approved after reviewing the model card.",
        evidence="https://example.com/ticket/1",
        summary="Handoff approved",
    )) is False


def test_the_graduation_backfill_still_classifies_as_seeded():
    """The fix must not disarm the detector. POST /govern/graduation/seed writes BOTH
    markers (and created_by='seed'), so it is unaffected by the both-markers rule - this
    is pinned because it is the one writer the ANY rule was originally added for."""
    assert is_seeded_event(_seeded_event()) is True


def test_the_feed_counts_seeded_and_recorded_events_separately():
    table = _FakeTable()
    svc = _service(table)
    table.items = [
        svc._to_item(_seeded_event()),
        svc._to_item(_seeded_event("graduation-backfill-agt-00002")),
        svc._to_item(_event()),
    ]

    feed = svc.list_feed()

    assert feed.live is True  # the TABLE answered
    assert feed.total == 3
    assert feed.seeded == 2
    assert feed.measured == 1
    # Three buckets, never two.
    assert feed.seeded + feed.measured == feed.total


def test_a_live_table_full_of_seeded_rows_still_reports_live_true():
    """`live` describes the read; `seeded` describes the rows. Never conflate them.

    The badge rule this enables lives at the call site: `live && seeded == 0`.
    """
    table = _FakeTable()
    svc = _service(table)
    table.items = [svc._to_item(_seeded_event())]

    feed = svc.list_feed()

    assert feed.live is True
    assert feed.seeded == feed.total == 1
    assert feed.measured == 0


# ───────────────── B6. The seed endpoint actually writes the marker ─────────────────


class _StubGraduationService:
    """Only what seed_demo touches: `.audit`, `.upsert`, and a class-level `_mem`."""

    _mem: dict = {}

    def __init__(self, audit):
        self.audit = audit
        self.upserts = []

    def upsert(self, req, created_by=None):
        self.upserts.append((req.agent_id, created_by))
        return req


@pytest.fixture
def seeded_run(monkeypatch):
    """Run POST /graduation/seed against a buffer-backed audit service, 3 events total."""
    from api.routes import govern_graduation as routes

    audit = _service(_MissingTable())
    grad = _StubGraduationService(audit)
    monkeypatch.setattr(routes, "get_service", lambda: grad)
    # A one-agent roster: this pins the MARKING, not the roster's tuned thresholds, and
    # keeps the test to 3 appends instead of ~3,000.
    monkeypatch.setattr(routes, "_DEMO_ROSTER", [{
        "agent_id": "agt-00001", "name": "Retail-Agent-1", "business_unit": "Retail Banking",
        "current_level": 2, "reviewer_hours_per_month": 42,
        "approvals": 2, "rejects": 1, "days": 30,
    }])

    result = routes.seed_demo(routes.SeedRequest(reset=True))
    return result, audit, grad


def test_every_audit_event_the_seed_endpoint_writes_is_marked(seeded_run):
    result, audit, _grad = seeded_run

    assert result["audit_events"] == 3
    assert result["seed_marker"] == DEMO_SEED_MARKER
    assert result["seeded_agents"] == ["agt-00001"]

    events = GovernAuditService._mem
    assert len(events) == 3
    for e in events:
        assert is_seeded_event(e) is True
        # Both halves of the seeder's scheme, so one grep finds them either way.
        assert e.summary.startswith(DEMO_TITLE_PREFIX)
        assert f"{DEMO_SEED_MARKER}:graduation-backfill-agt-00001" in (e.decision_context or "")
    # The decisions themselves are untouched - the agreement rate is still computed off
    # `action`, and marking must not change what was recorded.
    assert sorted(e.action for e in events) == ["approve", "approve", "reject"]


def test_the_feed_reports_the_seeded_backfill_as_seeded_not_measured(seeded_run):
    _result, audit, _grad = seeded_run

    feed = audit.list_feed()

    assert feed.total == 3
    assert feed.seeded == 3
    assert feed.measured == 0
    # Buffer-served here (the stub table is absent), which is its own honest degrade.
    assert feed.live is False


def test_a_recorded_event_beside_the_seeded_backfill_stays_measured(seeded_run):
    """The count must split a mixed log, not fold it to one verdict."""
    _result, audit, _grad = seeded_run
    audit.append(AuditEventCreate(
        category=AuditCategory.APPROVAL, actor="alice@example.com",
        summary="Handoff approved", action="approve", agent="agt-00001",
        decision_context="Approved after reviewing the model card.",
    ), created_by="alice@example.com")

    feed = audit.list_feed()

    assert feed.total == 4
    assert feed.seeded == 3
    assert feed.measured == 1


def test_the_seed_endpoint_keeps_its_original_response_keys(seeded_run):
    """Additive only: an existing caller reading seeded_agents/roster is unaffected."""
    result, _audit, _grad = seeded_run

    assert result["roster"] == 1
    assert "seeded_agents" in result


# ───────────────────────── The feed model's own arithmetic ─────────────────────────


def test_build_cannot_let_the_three_buckets_disagree():
    events = [_seeded_event(), _event(), _event()]

    feed = AuditEventFeed.build(events, live=True, source="dynamodb")

    assert feed.total == 3
    assert feed.seeded == 1
    assert feed.measured == 2
    assert feed.seeded + feed.measured == feed.total
    assert feed.truncated is False
    assert feed.note is None


def test_ordering_is_newest_first_across_the_merge():
    """Dated seeded events must not jump the queue just because they came from the buffer."""
    table = _FakeTable()
    svc = _service(table)
    now = datetime.utcnow()
    table.items = [svc._to_item(_event(summary="Newest", ts=now))]
    svc._buffer(_event(summary="Older", ts=now - timedelta(days=5)))

    feed = svc.list_feed()

    assert [e.summary for e in feed.events] == ["Newest", "Older"]

"""A governance decision must reach the loop that enforces it, and a cached answer must
say how old it is. Those are two halves of ONE defect, and fixing either alone is worse.

WHAT WAS BROKEN, measured against the running stack on 2026-11-12. A real approval for
`amazon.nova-micro-v1:0` was recorded through `POST /api/v1/approval-requests` then
`POST /api/v1/approval-requests/{id}/approve` -- HTTP 201 then 200, and
`GET /approval-requests/{id}` read back `status: "approved"`, `resource_kind: "model"`.
`GET /api/v1/govern/models/onboarding`, re-read seconds later, still reported
`approved=False`, `in_use_unapproved=9`, and the model still inside the deny set. THE
CONCLUSION DRAWN WAS THAT THE WRITE HAD FAILED. It had not: recreating the backend
container -- which clears the in-memory cache and nothing else -- returned `approved=True`
and `in_use_unapproved=8` from the same code against the same table. Both the write path
and the read path were correct. The decision was invisible for up to
`_ONBOARDING_TTL` = 600 seconds, and the response gave no sign that what it showed
predated the operator's own action.

WHY BOTH HALVES. Invalidation alone leaves every OTHER stale read (an evaluation that
finished, a model AWS marked LEGACY, a sibling worker's write) silently claiming to be
current. An age alone leaves the operator reading "Cached 4s ago" beside a value that
contradicts the 201 they just got. Together they make the two indistinguishable cases
distinguishable: a non-zero age says "this predates your action", a zero age says "this
measured your action".

THE FIX IS NOT A SHORTER TTL, and that is a design decision rather than an omission. The
cold spine is ~33s -- it pays for the foundation-model catalog, the evaluation leaderboard
and 30 days of the invocation log group. Shortening the TTL would make every page load pay
that to fix a defect that only ever appears after a write.

HOW THIS FILE IS BUILT, because a cache test is unusually easy to write so that it proves
nothing:

  * EVERY cache assertion OBSERVES A STALE READ FIRST. A test whose TTL never expires and
    whose key is never invalidated passes whether or not any invalidation exists, so each
    write test asserts the pre-write answer is served from cache (load count unchanged,
    content unchanged) BEFORE asserting the write cleared it.
  * THE WRITER AND THE READER SHARE ONE TABLE. The approval route writes to an in-memory
    stand-in and the spine's decision read reads THAT SAME stand-in through the real
    `scan_model_decisions`, so "the write changed the answer" is produced by the code under
    test rather than hand-set by the fixture.
  * EVERY BRANCH IS CROSSED. A `resource_kind="model"` row AND a non-model row; an
    approve, a deny AND a cancel; a fresh load AND an aged one; a measured response AND an
    unmeasured one.
  * NOTHING IS ASSERTED OVER SOURCE TEXT. Every claim here is behavioural -- a load count,
    a field value, a cache store. A `toContain`-style source assertion would be satisfied
    by the comment that describes the line, which this repo has been bitten by three times.
"""

from __future__ import annotations

import time
from typing import Any, Dict, List, Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core import ttl_cache
from models.govern_model_decommission import ModelDecommissionRequest
from models.govern_model_gate_policy import GateThresholdsWriteRequest
from models.govern_model_onboarding import ModelOnboardingResponse
from services import govern_model_onboarding_service as spine_mod
from services.govern_model_decommission_service import (
    DECISION_TYPE_DECOMMISSION,
    GovernModelDecommissionService,
)
from services.govern_model_gate_policy_service import (
    PK,
    GovernModelGatePolicyService,
)
from services.govern_model_onboarding_service import (
    GovernModelOnboardingService,
    invalidate_onboarding_cache,
    stamp_cache_age,
)

#: The model the defect was actually measured on. Kept rather than generalised so the
#: reproduction stays recognisable from the incident.
_M_APPROVED = "amazon.nova-micro-v1:0"
_M_OTHER = "anthropic.claude-3-5-sonnet-20240620-v1:0"

#: Long enough to clear `REASON_MIN_CHARS` on both write paths.
_REASON = "superseded by Nova Micro after the Q4 cost review"
_GATE_REASON = "tightening the quality floor after the Q4 model review board decision"


@pytest.fixture(autouse=True)
def _isolate_cache():
    """`core.ttl_cache._store` is PROCESS-GLOBAL, so without this a neighbouring test that
    reads the spine leaves an entry behind and these tests see a hit they did not cause --
    or, worse, miss one they did. Cleared on the way IN as well as OUT, because the
    pollution can arrive from any file in the suite."""
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


# ══════════════════════════════════════════════════════════════════════════════════════
# The shared store: one in-memory table, written by the real writers, read by the real
# reader. Modelled on tests/test_model_decommission.py's `_FakeTable`.
# ══════════════════════════════════════════════════════════════════════════════════════


class _FakeTable:
    """An in-memory stand-in for `fsi-control-plane-approval-requests`.

    `update_item` APPLIES the status flip to the stored row rather than recording the call,
    which is what makes the spine's later read see the decision. A fake that only recorded
    the call would let this file assert a cache drop while the underlying answer never
    changed -- i.e. it could not tell a working invalidation from a broken one.
    """

    def __init__(self, items: Optional[List[Dict[str, Any]]] = None):
        self.items: List[Dict[str, Any]] = [dict(i) for i in (items or [])]
        self.puts: List[Dict[str, Any]] = []
        #: `scan` returns nothing while `put_item` still sees the stored rows. The only way
        #: to reach the CONDITIONAL put: otherwise `build_plan`'s own read finds the record
        #: and short-circuits before the put is attempted. Borrowed from
        #: tests/test_model_decommission.py, which documents the same need.
        self.hide_from_scan = False

    def scan(self, **_kw):
        if self.hide_from_scan:
            return {"Items": []}
        return {"Items": [dict(i) for i in self.items]}

    def get_item(self, Key=None, **_kw):
        rid = (Key or {}).get("request_id")
        row = next((i for i in self.items if i.get("request_id") == rid), None)
        return {"Item": dict(row)} if row else {}

    def put_item(self, Item, ConditionExpression=None, **_kw):
        if ConditionExpression and any(
            i.get("request_id") == Item.get("request_id") for i in self.items
        ):
            from botocore.exceptions import ClientError

            raise ClientError(
                {"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem"
            )
        self.items.append(dict(Item))
        self.puts.append(dict(Item))
        return {}

    def update_item(self, Key=None, ExpressionAttributeValues=None, **_kw):
        rid = (Key or {}).get("request_id")
        row = next((i for i in self.items if i.get("request_id") == rid), None)
        if row is None:
            return {}
        vals = ExpressionAttributeValues or {}
        if ":st" in vals:
            row["status"] = vals[":st"]
        if ":d" in vals:
            row["decisions"] = vals[":d"]
        if ":u" in vals:
            row["updated_at"] = vals[":u"]
        return {"Attributes": dict(row)}


class _FakeAudit:
    """Captures audit appends. The retirement path appends one; it must not reach AWS."""

    def __init__(self):
        self.events: List[Any] = []

    def append(self, req, created_by=None, ts=None, control_action=None):
        self.events.append((req, created_by))

        class _E:
            id = "ae-000000000001"

        return _E()

    def was_buffered(self, _event_id):
        return False

    def query_events(self, **_kw):
        return []


def _queue_row(
    model_id: str,
    *,
    request_id: str = "req-1",
    status: str = "pending",
    resource_kind: str = "model",
) -> Dict[str, Any]:
    """One approval-QUEUE row. No `decision_type`, which `is_queue_row` reads as a queue
    row -- the shape every row written before the discriminator existed carries."""
    return {
        "request_id": request_id,
        "resource_kind": resource_kind,
        "resource_id": model_id,
        "resource_label": model_id,
        "action": "invoke",
        "status": status,
        "decisions": [],
        "created_at": "2026-11-12T09:00:00+00:00",
        "updated_at": "2026-11-12T09:00:00+00:00",
    }


class _Harness:
    """A spine whose EXPENSIVE reads are stubbed and whose DECISION read is real.

    The catalog, profile, evidence and usage reads are stubbed because they are not what is
    under test and each one is an AWS call. `_fetch_decisions` is left ALONE: it delegates
    to the real `GovernModelDecommissionService.scan_model_decisions`, whose table is the
    same `_FakeTable` the writers write to. So the chain under test is
    writer -> table -> real reader -> real join -> cache, with only the irrelevant legs
    replaced.

    `loads` counts fresh loads. It is the primary observable: a cache hit does not increment
    it, so "the write cleared the cache" and "the read was served stale" are the same
    assertion read in two directions.
    """

    def __init__(self, monkeypatch, table: _FakeTable, *, region: str = "us-east-1",
                 thresholds=None, usage: Optional[Dict[str, int]] = None):
        self.loads = 0
        self.table = table
        self.svc = GovernModelOnboardingService(region=region, thresholds=thresholds)

        monkeypatch.setattr(
            GovernModelDecommissionService, "table_name",
            staticmethod(lambda: "fsi-control-plane-approval-requests"),
        )
        monkeypatch.setattr(
            GovernModelDecommissionService, "table_region", staticmethod(lambda: "us-east-2"),
        )
        monkeypatch.setattr(
            GovernModelDecommissionService, "_table", lambda _self: table,
        )

        catalog = {
            m: {"name": m, "provider": "p", "lifecycle": "ACTIVE", "eol": None,
                "legacy_at": None}
            for m in (_M_APPROVED, _M_OTHER)
        }
        monkeypatch.setattr(self.svc, "_fetch_catalog", lambda: (catalog, True))
        monkeypatch.setattr(self.svc, "_fetch_profile_only", lambda _c: ({}, True))
        monkeypatch.setattr(self.svc, "_fetch_evidence", lambda: ({}, True, 0, 0))
        use = dict(usage if usage is not None else {_M_APPROVED: 12, _M_OTHER: 5})
        monkeypatch.setattr(
            self.svc, "_fetch_usage", lambda: (use, True, False, "cloudwatch-logs"),
        )

        real_fetch = self.svc._fetch_onboarding

        def _counting():
            self.loads += 1
            return real_fetch()

        monkeypatch.setattr(self.svc, "_fetch_onboarding", _counting)

    def read(self) -> ModelOnboardingResponse:
        return self.svc.get_onboarding()

    def row(self, model_id: str):
        resp = self.read()
        return next(r for r in resp.rows if r.model_id == model_id)


def _approval_app(monkeypatch, table: _FakeTable):
    """The real approval router over `table`, with role extraction satisfied.

    `_record_model_approval_change` is stubbed because it constructs a
    `GovernModelChangeService` and attempts a real DynamoDB write. It runs AFTER the
    invalidation in `_record_decision`, so stubbing it cannot mask the behaviour under
    test; leaving it live would reach AWS from a unit test.
    """
    from api.routes import approval_requests as ar
    from core import rbac
    from core.rbac import Role

    monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
    monkeypatch.setattr(
        ar.settings, "APPROVAL_REQUESTS_TABLE_NAME", "fsi-control-plane-approval-requests"
    )
    monkeypatch.setattr(ar, "_table", lambda: table)
    monkeypatch.setattr(
        ar, "_record_model_approval_change", lambda *a, **kw: None,
    )
    app = FastAPI()
    app.include_router(ar.router)
    return TestClient(app)


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. THE STALE READ IS REAL. Without this, nothing below proves anything.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_cache_really_does_serve_a_pre_write_answer(monkeypatch):
    """THE DEFECT, reproduced without any writer involved.

    The underlying decision store changes between two reads and the second read does not
    see it. This is the test that makes every other test in this file meaningful: if the
    cache were a no-op -- a TTL of 0, say -- the invalidation assertions would all pass
    while proving nothing about invalidation.

    CROSSES THE BRANCH THREE WAYS: a miss (load 1), a hit over changed data (still load 1,
    still the old answer), and a miss again after invalidation (load 2, the new answer).
    """
    table = _FakeTable([_queue_row(_M_APPROVED)])
    h = _Harness(monkeypatch, table)

    first = h.read()
    assert h.loads == 1
    assert first.approvals_measured is True
    assert next(r for r in first.rows if r.model_id == _M_APPROVED).approved is False

    # The decision lands in the store, exactly as an approve would leave it.
    table.items[0]["status"] = "approved"

    second = h.read()
    assert h.loads == 1, "a second read inside the TTL must be a cache HIT, or this file tests nothing"
    assert next(r for r in second.rows if r.model_id == _M_APPROVED).approved is False, (
        "THE DEFECT: the store says approved and the cached response says otherwise"
    )

    assert invalidate_onboarding_cache() == 1
    third = h.read()
    assert h.loads == 2
    assert next(r for r in third.rows if r.model_id == _M_APPROVED).approved is True


def test_the_prefix_drop_clears_the_whole_key_FAMILY_a_writer_cannot_enumerate(monkeypatch):
    """ONE invalidation must clear every region and every threshold combination.

    The population is read out of the CACHE STORE itself rather than from the prefix
    constant, so this cannot be satisfied by the prefix agreeing with itself. Four reads
    that differ only in region and thresholds occupy four distinct keys -- which is the
    reason a writer cannot name the key it needs to drop: an approval route knows neither
    the governed region nor the gate policy in force.

    AND THE TRAP IS ASSERTED DIRECTLY: `invalidate()` with the same string drops NOTHING,
    because it matches keys EXACTLY. That is the silent no-op `core/ttl_cache.py` warns
    about, and it is the single likeliest wrong fix for this defect.
    """
    from core.model_onboarding import GateThresholds

    table = _FakeTable([_queue_row(_M_APPROVED)])
    tight = GateThresholds(quality_floor=0.99, safety_ceiling=0.001, min_records=900)
    for region in ("us-east-1", "eu-west-1"):
        for th in (None, tight):
            _Harness(monkeypatch, table, region=region, thresholds=th).read()

    keys = list(ttl_cache._store.keys())
    assert len(keys) == 4, f"expected four distinct keys, got {keys}"

    # The exact-key form, applied to the prefix, matches none of them.
    ttl_cache.invalidate(spine_mod._ONBOARDING_CACHE_PREFIX)
    assert len(ttl_cache._store) == 4, (
        "invalidate() matches a key EXACTLY; using it with the prefix is the silent no-op "
        "that would leave this defect unfixed while looking fixed"
    )

    assert invalidate_onboarding_cache() == 4
    assert ttl_cache._store == {}


def test_the_read_key_and_the_invalidated_prefix_come_from_one_constant(monkeypatch):
    """A regression guard on the SHAPE, not on the constant.

    STATED HONESTLY: while both sides derive from `_ONBOARDING_CACHE_PREFIX`, this
    assertion cannot fail by changing that constant -- the key moves with it. What it DOES
    fail on is either side carrying a LITERAL, which is exactly the shape the code had
    before this fix (`f"model-onboarding:{region}:..."` typed into `get_onboarding`). The
    test above is the one that proves the drop works; this one pins how it stays working.

    The key is captured by spying on `get_or_load`, so it is the string the read actually
    used and not a reconstruction of it.
    """
    captured: Dict[str, str] = {}
    real = spine_mod.get_or_load

    def _spy(key, ttl, loader, should_cache=None):
        captured["key"] = key
        return real(key, ttl, loader, should_cache=should_cache)

    monkeypatch.setattr(spine_mod, "get_or_load", _spy)
    _Harness(monkeypatch, _FakeTable([_queue_row(_M_APPROVED)])).read()

    assert captured["key"].startswith(spine_mod._ONBOARDING_CACHE_PREFIX)
    # And the key is not JUST the prefix: the region and all three thresholds are in it, so
    # two differently-configured services cannot share one entry.
    tail = captured["key"][len(spine_mod._ONBOARDING_CACHE_PREFIX):]
    assert tail.split(":")[0] == "us-east-1"
    assert len(tail.split(":")) == 4, f"region + three thresholds, got {tail!r}"


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. THE WRITES. Each one observes the stale read first, then clears it.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_an_approval_through_the_real_endpoint_is_visible_to_the_very_next_read(monkeypatch):
    """THE INCIDENT, end to end: POST /approve then GET /onboarding.

    `in_use_unapproved` is asserted alongside `approved` because the funnel count is what
    the operator was actually watching when they concluded the write had failed -- it went
    9 -> 8 on the real estate and 2 -> 1 here.
    """
    table = _FakeTable([_queue_row(_M_APPROVED)])
    h = _Harness(monkeypatch, table)
    client = _approval_app(monkeypatch, table)

    before = h.read()
    assert h.loads == 1
    assert next(r for r in before.rows if r.model_id == _M_APPROVED).approved is False
    assert before.funnel.in_use_unapproved == 2

    # The stale read, observed BEFORE the write, so the fixture is known to cache.
    h.read()
    assert h.loads == 1

    resp = client.post("/approval-requests/req-1/approve", json={"comment": "cost review"})
    assert resp.status_code == 200, resp.text
    assert table.items[0]["status"] == "approved"

    after = h.read()
    assert h.loads == 2, (
        "the approval did not invalidate the spine cache, so /govern/models/onboarding "
        "would keep reporting the model unapproved for up to its 600s TTL"
    )
    assert next(r for r in after.rows if r.model_id == _M_APPROVED).approved is True
    assert after.funnel.in_use_unapproved == 1
    # The age says the answer is fresh, which is the second half of the fix: the operator
    # can tell this response measured their action rather than predating it.
    assert after.cached_age_seconds == 0


@pytest.mark.parametrize("verb,expected_status", [
    ("approve", "approved"),
    ("deny", "denied"),
    ("cancel", "cancelled"),
])
def test_every_decision_verb_invalidates_not_just_approve(monkeypatch, verb, expected_status):
    """A deny and a cancel change the same `status` field the spine's decision read tests,
    so all three must clear the cache. `approved` stays False on two of the three, which is
    why the LOAD COUNT is the observable here rather than the field value -- a test that
    only checked `approved` could not tell a deny that invalidated from one that did not.
    """
    table = _FakeTable([_queue_row(_M_APPROVED)])
    h = _Harness(monkeypatch, table)
    client = _approval_app(monkeypatch, table)

    h.read()
    h.read()
    assert h.loads == 1

    resp = client.post(f"/approval-requests/req-1/{verb}", json={"comment": "x"})
    assert resp.status_code == 200, resp.text
    assert table.items[0]["status"] == expected_status

    h.read()
    assert h.loads == 2, f"a {verb} left the spine cache holding the pre-decision answer"


def test_a_batch_decision_invalidates_too(monkeypatch):
    """Both batch endpoints route through `_record_decision`, so they inherit the fix --
    asserted rather than assumed, because "it goes through the same function" is the kind
    of claim that stops being true quietly."""
    table = _FakeTable([
        _queue_row(_M_APPROVED, request_id="req-1"),
        _queue_row(_M_OTHER, request_id="req-2"),
    ])
    h = _Harness(monkeypatch, table)
    client = _approval_app(monkeypatch, table)

    h.read()
    h.read()
    assert h.loads == 1

    resp = client.post(
        "/approval-requests/batch-approve",
        json={"request_ids": ["req-1", "req-2"], "comment": "board decision"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["succeeded"] == ["req-1", "req-2"]

    after = h.read()
    assert h.loads == 2
    assert after.funnel.in_use_unapproved == 0


def test_a_NON_model_decision_must_not_pay_for_a_cold_spine_read(monkeypatch):
    """THE OTHER ARM, and the reason the `resource_kind` test is not decoration.

    A harness / memory / mcp / a2a / identity decision has no row in the spine's key space
    (a canonical model id), so clearing on one would make every approval in the queue pay a
    ~33s cold spine read for data it did not change. Removing the `resource_kind == "model"`
    test turns this test RED while every other test in this file stays green -- which is
    exactly why a fixture of model-only rows would prove nothing here.
    """
    table = _FakeTable([_queue_row("some-harness-id", resource_kind="harness")])
    h = _Harness(monkeypatch, table)
    client = _approval_app(monkeypatch, table)

    h.read()
    h.read()
    assert h.loads == 1

    resp = client.post("/approval-requests/req-1/approve", json={"comment": "ok"})
    assert resp.status_code == 200, resp.text

    h.read()
    assert h.loads == 1, (
        "a non-model decision cleared the model spine cache, so every queue decision now "
        "costs a cold 33s read of a population it cannot have changed"
    )


def test_opening_a_model_request_invalidates_and_opening_a_harness_one_does_not(monkeypatch):
    """`POST /approval-requests` -- the create half of the queue.

    A PENDING row changes no PUBLISHED field today (`scan_model_decisions` admits it via
    `is_queue_row` and ORs `False` into `approvals`, and the population union draws on
    tombstones only), so this is pinned on the load count. It is invalidated anyway because
    the ROW SET the spine reads has changed; the alternative is a per-field dependency
    analysis that every future writer of a `decision_type` would have to redo. The non-model
    arm is here too, so the `resource_kind` test is crossed on this path as well.
    """
    table = _FakeTable()
    h = _Harness(monkeypatch, table)
    client = _approval_app(monkeypatch, table)

    h.read()
    h.read()
    assert h.loads == 1

    harness_req = client.post("/approval-requests", json={
        "resource_kind": "harness", "resource_id": "h-1", "action": "deploy",
    })
    assert harness_req.status_code == 201, harness_req.text
    h.read()
    assert h.loads == 1, "a harness request must not clear the model spine cache"

    model_req = client.post("/approval-requests", json={
        "resource_kind": "model", "resource_id": _M_APPROVED, "action": "invoke",
    })
    assert model_req.status_code == 201, model_req.text
    h.read()
    assert h.loads == 2, "a model request left the spine cache resident"


def test_a_recorded_retirement_is_visible_to_the_very_next_read(monkeypatch):
    """THE WIDEST WRITE. A tombstone is a member of the spine's population UNION, so it
    moves `rows`, `funnel.decommissioned`, `funnel.population_rows` AND `funnel.total` at
    once -- and `/decommissions`, which reads the store directly, disagreed with
    `/onboarding` for the whole TTL.

    Driven through the real `apply`, including its conditional put and its audit append.
    """
    table = _FakeTable()
    h = _Harness(monkeypatch, table)
    audit = _FakeAudit()
    monkeypatch.setattr(
        GovernModelDecommissionService, "_audit_service", staticmethod(lambda: audit),
    )

    before = h.read()
    h.read()
    assert h.loads == 1
    assert before.funnel.total == 2
    assert before.funnel.decommissioned == 0

    svc = GovernModelDecommissionService(region="us-east-1")
    result = svc.apply(
        ModelDecommissionRequest(model_id=_M_OTHER, reason=_REASON),
        actor="carol@example.com",
    )
    assert result.applied is True, result.note
    assert any(i.get("decision_type") == DECISION_TYPE_DECOMMISSION for i in table.items)

    after = h.read()
    assert h.loads == 2, (
        "the retirement did not invalidate the spine, so /onboarding would keep listing a "
        "retired model as a live candidate while /decommissions reported it retired"
    )
    tomb = next(r for r in after.rows if r.model_id == _M_OTHER)
    assert tomb.decommissioned is True
    assert after.funnel.decommissioned == 1
    assert after.funnel.total == 1, "a retirement must leave the live candidate pool"
    assert after.funnel.population_rows == 2


def test_a_CONCURRENT_retirement_invalidates_even_though_this_call_wrote_nothing(monkeypatch):
    """THE BRANCH THAT SURVIVED THE FIRST MUTATION RUN, which is why it is here.

    `apply` has a second exit after the conditional put: another writer got there first, so
    `attribute_not_exists(request_id)` fails and this call writes nothing. The cache still
    has to go -- a tombstone that was absent when `build_plan` read the store IS THERE NOW,
    and the condition failing is proof of it. Returning early without invalidating would
    leave this process serving a spine that predates a retirement it can see exists.

    REACHING THE BRANCH TAKES `hide_from_scan`. Without it `build_plan`'s own read finds
    the record and returns `already_recorded` before any put is attempted, so the test
    would pass while never executing the line it claims to cover -- the "fixture does not
    cross the branch" trap this repo has recorded five times.
    """
    cid = _M_OTHER
    from services.govern_model_decommission_service import decision_id_for

    table = _FakeTable([{
        "request_id": decision_id_for(cid),
        "decision_type": DECISION_TYPE_DECOMMISSION,
        "resource_kind": "model",
        "resource_id": cid,
        "reason": _REASON,
        "decided_at": "2026-11-12T08:00:00+00:00",
        "decided_by": "someone-else@example.com",
    }])
    table.hide_from_scan = True
    h = _Harness(monkeypatch, table)
    audit = _FakeAudit()
    monkeypatch.setattr(
        GovernModelDecommissionService, "_audit_service", staticmethod(lambda: audit),
    )

    h.read()
    h.read()
    assert h.loads == 1

    svc = GovernModelDecommissionService(region="us-east-1")
    result = svc.apply(
        ModelDecommissionRequest(model_id=cid, reason=_REASON), actor="carol@example.com",
    )
    assert result.applied is False
    assert "concurrently" in (result.note or ""), (
        f"this test must reach the conditional-put branch, not the plan's early exit: "
        f"{result.note!r}"
    )
    assert table.puts == [], "the conditional put must have been REJECTED, not applied"

    h.read()
    assert h.loads == 2, (
        "a retirement written by a concurrent caller left this process serving a spine "
        "that predates a tombstone it has just proven exists"
    )


def test_a_threshold_write_reclaims_the_entries_it_orphans(monkeypatch):
    """A DIFFERENT CASE, and the difference is the finding.

    The spine's cache key EMBEDS ALL THREE THRESHOLDS and `effective_gate_thresholds()`
    re-reads its store on every call with no cache of its own, so the next onboarding read
    after a threshold write computes a DIFFERENT key and CANNOT be answered out of an entry
    judged against the old bar. A threshold change was therefore never subject to the stale
    -read defect -- the brief for this work assumed it was.

    What it does do is ORPHAN entries: the keys for the superseded thresholds are
    unreachable by any caller and would squat the process for the rest of the 600s TTL. It
    also closes a flip-flop (A -> B -> A inside one TTL would be served from the pre-B
    entry for A).

    THE ORDER IS ALSO PINNED HERE. `write_thresholds` reads the spine for its re-judge
    preview BEFORE the put, which REPOPULATES the cache; the store being empty afterwards
    is only possible if the invalidation runs after that read.
    """
    table = _FakeTable([_queue_row(_M_APPROVED)])
    h = _Harness(monkeypatch, table)

    class _GateTable:
        def __init__(self):
            self.writes: List[Dict[str, Any]] = []

        def query(self, **_kw):
            return {"Items": [{
                "pk": PK, "sk": "2026-11-09T12:00:00+00:00#deadbeef",
                "decision_type": "model_gate_threshold",
                "quality_floor": 0.90, "safety_ceiling": 0.02, "min_records": 100,
                "set_by": "alice@example.com", "set_at": "2026-11-09T12:00:00+00:00",
                "reason": _GATE_REASON,
            }]}

        def put_item(self, **kwargs):
            self.writes.append(kwargs)
            return {}

    gate_table = _GateTable()
    svc = GovernModelGatePolicyService(
        table_name="fsi-control-plane-govern-enforcement",
        region="us-east-2",
        spine_loader=h.read,
    )
    svc._table = lambda: gate_table  # noqa: SLF001

    h.read()
    assert ttl_cache._store, "the fixture must hold a cached spine or this proves nothing"

    resp = svc.write_thresholds(
        GateThresholdsWriteRequest(
            quality_floor=0.85, safety_ceiling=0.03, min_records=10,
            reason=_GATE_REASON, dry_run=False,
        ),
        actor="carol@example.com",
    )
    assert resp.state == "written", f"{resp.refusals} {resp.refusal_detail}"
    assert len(gate_table.writes) == 1

    assert ttl_cache._store == {}, (
        "the superseded-threshold entries are unreachable by any key and stayed resident"
    )


# ══════════════════════════════════════════════════════════════════════════════════════
# 3. THE AGE. A stale read that says so is a different thing from a failed write.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_a_fresh_load_reports_age_zero_and_carries_no_stamp(monkeypatch):
    """0 means THIS request measured it. The note stamp keeps the repo's `age >= 2`
    threshold so that absence of a stamp still reads as "fresh" to a human, while the
    machine field is always a number a surface can render."""
    h = _Harness(monkeypatch, _FakeTable([_queue_row(_M_APPROVED)]))
    resp = h.read()

    assert resp.cached_age_seconds == 0
    assert "Cached" not in (resp.note or "")


def test_a_cached_answer_reports_its_real_age_in_both_places(monkeypatch):
    """The entry is aged by rewriting its `cached_at` in the store, keeping its expiry --
    which is what a 42-second-old entry inside a 600-second TTL genuinely looks like. The
    alternative (sleeping) would make the suite slower and could not reach 42s at all."""
    h = _Harness(monkeypatch, _FakeTable([_queue_row(_M_APPROVED)]))
    h.read()

    (key,) = list(ttl_cache._store.keys())
    expiry, _cached_at, value = ttl_cache._store[key]
    ttl_cache._store[key] = (expiry, time.time() - 42, value)

    resp = h.read()
    assert h.loads == 1, "this must be a HIT; a reload would report age 0 and prove nothing"
    assert resp.cached_age_seconds == 42
    assert "Cached 42s ago" in (resp.note or "")
    # The loader's own disclosure survives: merged, never replaced.
    assert "gate thresholds are POLICY" in (resp.note or "")


def test_repeat_hits_do_not_grow_the_cached_note(monkeypatch):
    """THE IMMUTABILITY CONTRACT, which `core/ttl_cache.py` documents precisely because the
    natural implementation is wrong: `get_or_load` returns THE OBJECT THE CACHE HOLDS, so
    appending to `result.note` stamps the entry once per hit and the UI shows
    "Cached 3s ago · Cached 61s ago · Cached 119s ago". A leak that only appears under
    repeat traffic and never in a single-request test -- so this is the test."""
    h = _Harness(monkeypatch, _FakeTable([_queue_row(_M_APPROVED)]))
    h.read()

    (key,) = list(ttl_cache._store.keys())
    expiry, _cached_at, value = ttl_cache._store[key]
    original_note = value.note
    ttl_cache._store[key] = (expiry, time.time() - 30, value)

    first = h.read()
    second = h.read()
    assert h.loads == 1

    assert (first.note or "").count("Cached") == 1
    assert (second.note or "").count("Cached") == 1
    # The cache entry itself is untouched, which is the only reason the above can hold.
    assert ttl_cache._store[key][2].note == original_note
    assert ttl_cache._store[key][2].cached_age_seconds is None


@pytest.mark.parametrize("live", [True, False])
def test_the_age_is_published_whether_or_not_the_reads_were_measured(live):
    """`live` IS DELIBERATELY NOT A GATE on the stamp.

    An unmeasured answer served from cache with no age is indistinguishable from a fresh
    failure, and the `live`-gated version of this helper elsewhere in the repo produced
    exactly that defect (tests/test_govern_cache_note_and_guardduty_probe.py). It is moot
    for this service TODAY -- `should_cache=lambda r: r.live` means a non-live response is
    never stored -- which is the point: the guard would be dormant until somebody relaxed
    `should_cache`, and then wrong.

    Driven on the pure helper, because the dormant arm is unreachable through
    `get_onboarding` by construction.
    """
    base = ModelOnboardingResponse(
        live=live, source="s", note="the invocation read did not answer",
    )
    out = stamp_cache_age(base, cached_at=time.time() - 30)

    assert out.cached_age_seconds == 30
    assert "Cached 30s ago" in (out.note or "")
    assert "the invocation read did not answer" in (out.note or "")
    # The input is untouched -- model_copy, not mutation.
    assert base.note == "the invocation read did not answer"
    assert base.cached_age_seconds is None
    assert out is not base


def test_an_unstamped_response_reports_null_and_never_zero():
    """null means NOBODY STAMPED THIS. 0 is the one value that would claim "now", so the
    default must not be 0 -- a consumer meeting a default-constructed response has to be
    able to tell "unknown" from "measured this instant"."""
    assert ModelOnboardingResponse(live=True, source="s").cached_age_seconds is None


def test_a_note_free_response_still_gets_the_age():
    """`note=None` from the loader must not swallow the stamp."""
    out = stamp_cache_age(
        ModelOnboardingResponse(live=True, source="s"), cached_at=time.time() - 7
    )
    assert out.note == "Cached 7s ago"
    assert out.cached_age_seconds == 7


def test_a_clock_that_went_backwards_reports_zero_not_a_negative_age():
    """`cached_at` comes from `time.time()`, which is wall clock and can step backwards
    (NTP, a VM resume). A negative age would render as "measured -3 seconds ago"; 0 is the
    honest floor and still means "treat as fresh"."""
    out = stamp_cache_age(
        ModelOnboardingResponse(live=True, source="s"), cached_at=time.time() + 5
    )
    assert out.cached_age_seconds == 0
    assert "Cached" not in (out.note or "")

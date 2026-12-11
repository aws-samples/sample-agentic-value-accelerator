"""READING by `scope_use_case_id`: the filter, and the four ways it could lie quietly.

`tests/test_govern_operations_scope_attribution.py` pinned the WRITE half of this join key
and said so in its own docstring: "There is deliberately NO user-visible filtering here;
what these tests pin is that the key is trustworthy when a later phase starts joining on
it." This file is that later phase. The key was declared on 13 models and written at ~10
sites, and nothing read it; `GET /operations/incidents`, `/sla` and `/changes` now accept
it.

Every case below corresponds to a way a scope filter can produce a WRONG ANSWER THAT LOOKS
RIGHT, which is the only interesting failure mode here - a filter that crashes gets fixed
the same hour.

  1. A FILTERED ZERO PUBLISHED AS A MEASUREMENT. The attribute is SPARSE and has no
     backfill (`_scope_attrs`: absent, never "" and never NULL), so `matched == 0` means
     EITHER "nothing happened for this initiative" OR "things happened and were never
     attributed to it", and no row can tell the two apart. The Terraform preamble this
     design is quoted from puts the cost plainly: "Rendering '0 incidents' for an initiative
     that has sixteen is worse than rendering nothing." So every filtered response carries
     `scope_filter` - scanned / attributed / unattributed beside matched - and the `note`
     is mandatory the moment `unattributed > 0`.

  2. ONE USE CASE'S ROWS SERVED FOR ANOTHER, via the response cache. These reads go through
     `get_or_load(key, TTL, loader, should_cache=lambda r: r.live)`, and a filtered answer
     from a reachable table IS live and therefore IS cached. A key that ignored the new
     parameter would serve use case A's incidents to a request for B for the whole TTL,
     under a Live badge, with a `scope_filter` block naming A. Two different ids in
     sequence is the only test that can see it.

  3. A MALFORMED ID MATCHING NOTHING INSTEAD OF 422-ING. `normalize_uc_id` RETURNS None for
     a typo rather than raising, so the obvious one-liner turns a bad id into "no filter"
     (every row, under the impression it is one initiative's) or into a confident zero for a
     use case that was never named. "No such use case" and "no rows for this use case" are
     different answers.

  4. AN UNATTRIBUTED ROW MATCHING. `scope_use_case_id` is absent on unattributed rows, so a
     falsy-tolerant comparison hands every un-re-saved row in the table to whichever
     initiative is asked about. That is a fabricated join, and worse than the zero it
     replaces because the response cannot be falsified from its own fields.

Plus the negative property the whole change is gated on: WITH THE PARAMETER ABSENT, nothing
moves. Same cache key, same counts, same JSON keys - `scope_filter` is omitted from the
payload entirely rather than serialised as null.

Faked by hand, reusing `FakeTable` / `_svc` / `_client` from
tests/test_govern_operations_write_path.py - this repo uses neither moto nor responses, and
a second FakeTable would drift from the one the write-path cases depend on.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

import pytest

from core import ttl_cache
from core.ttl_cache import clear_all
from models.govern_operations import (
    ChangeRecord,
    ChangeRecordCreate,
    IncidentCreate,
    SLACompliance,
    SLAStatus,
    SLATarget,
    SLATargetCreate,
)
from services.govern_operations_service import (
    GovernOperationsService,
    ScopeFilterCoverage,
    _scope_attrs,
    _scope_row_matches,
    scope_filter_id,
)

# Imported as top-level modules because tests/ has no __init__.py, so pytest's prepend
# import mode puts tests/ itself on sys.path - `from tests.` would be an ImportError.
from test_govern_operations_write_path import FakeTable, _client, _svc

_TABLE = "ops-scope-filter-table"

# Two syntactically valid registered-use-case ids, shaped by models/prioritization.py's
# generator (`f"uc-{uuid.uuid4().hex[:10]}"`), hence exactly 10 lowercase hex characters.
_UC_A = "uc-a1b2c3d4e5"
_UC_B = "uc-f6a7b8c9d0"

_PATHS = (
    "/govern/operations/incidents",
    "/govern/operations/sla",
    "/govern/operations/changes",
)


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    """The TTL cache is module-level and keyed on table_name, so without this two cases
    using the same fake table name read each other's results - and every cache-key
    assertion below would pass or fail depending on test order."""
    clear_all()
    yield
    clear_all()


# ===========================================================================
# Row builders
#
# `_scope_attrs` is called rather than reimplemented, so an unattributed fixture row is
# unattributed THE WAY THE WRITER MAKES IT: the key is absent from the item, not present
# and empty. A fixture that always wrote the attribute would hide the absent case, which is
# the case that matters.
# ===========================================================================


def _incident_row(idx: int, scope: Optional[str] = None, days_ago: int = 1) -> dict:
    created = datetime.utcnow() - timedelta(days=days_ago, minutes=idx)
    body: Dict[str, Any] = {
        "id": f"inc-{idx}",
        "title": f"incident {idx}",
        "severity": "sev3",
        "status": "open",
        "created_at": created.isoformat(),
        "updated_at": created.isoformat(),
    }
    if scope is not None:
        body["scope_use_case_id"] = scope
    return {
        "pk": "INCIDENT",
        "sk": f"{created.isoformat()}#inc-{idx}",
        "id": f"inc-{idx}",
        **_scope_attrs(scope),
        "data": json.dumps(body),
    }


def _change_row(idx: int, scope: Optional[str] = None, hours_ago: int = 3) -> dict:
    requested = datetime.utcnow() - timedelta(hours=hours_ago, minutes=idx)
    body: Dict[str, Any] = {
        "id": f"chg-{idx}",
        "title": f"change {idx}",
        "change_type": "deployment",
        "status": "approved",
        "risk_level": "low",
        "requested_by": "tester",
        "requested_at": requested.isoformat(),
        "notes": "",
    }
    if scope is not None:
        body["scope_use_case_id"] = scope
    return {
        "pk": "CHANGE",
        "sk": f"{requested.isoformat()}#chg-{idx}",
        "id": f"chg-{idx}",
        **_scope_attrs(scope),
        "data": json.dumps(body),
    }


def _sla_row(idx: int, scope: Optional[str] = None) -> dict:
    sla = SLATarget(
        id=f"sla-{idx}",
        name=f"target {idx}",
        metric_type="availability",
        target_value=99.9,
        target_unit="percent",
        scope_use_case_id=scope,
    )
    return {
        "pk": "SLA",
        "sk": sla.id,
        "id": sla.id,
        **_scope_attrs(sla.scope_use_case_id),
        "data": json.dumps(sla.model_dump(mode="json")),
    }


class CountingTable(FakeTable):
    """FakeTable that counts Query calls, which is how a cache hit is observed.

    The cache-key cases cannot be written as "the second response differs" alone: with the
    filter missing from the key the second response is the FIRST one, so the rows assertion
    catches it - but a key that varied on something irrelevant (a timestamp, say) would also
    pass that, while having silently turned the cache off. Counting queries pins both
    directions: a scoped read must MISS for a new id and HIT for a repeated one.
    """

    def __init__(self, rows: Optional[List[dict]] = None):
        super().__init__(rows)
        self.queries = 0

    def query(self, **kwargs):  # noqa: N803 - boto3's own parameter names
        self.queries += 1
        return super().query(**kwargs)


def _no_model_changes(monkeypatch, svc: GovernOperationsService) -> None:
    """Pin the projected half of the change timeline to "nothing, nothing missing".

    `_fetch_changes` merges rows from the model change log, whose store is unconfigured in
    the suite - so this is what it already returns. Stating it keeps these cases independent
    of that configuration AND of the import of govern_model_change_service, and the one case
    that is ABOUT the projection stubs it the other way instead.
    """
    monkeypatch.setattr(svc, "_fetch_model_changes", lambda: ([], False, None))


def _unevaluatable_slas(monkeypatch, svc: GovernOperationsService) -> None:
    """Every SLA target reports no compliance, without touching CloudWatch.

    `_fetch_slas`'s own fallback reason text documents this substitution
    ("_compute_sla_compliance was substituted, as the tests do"). It leaves
    `targets_defined` as the observable for the scope filter, which is the right one: the
    filter narrows the TARGET population, and whether a surviving target can be measured
    from CloudWatch is a different question with its own tests.
    """
    monkeypatch.setattr(svc, "_compute_sla_compliance", lambda sla: None)


# ===========================================================================
# 1. The boundary: a malformed id is a 422, never a silent empty result
# ===========================================================================


@pytest.mark.parametrize(
    "bad",
    [
        "uc-zzzzzzzzzz",      # right shape, not hex
        "uc-a1b2c3d4",        # 8 hex, not 10
        "uc-a1b2c3d4e5f6",    # 12 hex, not 10
        "a1b2c3d4e5",         # no prefix
        "usecase-a1b2c3d4e5", # wrong prefix
        "uc_a1b2c3d4e5",      # underscore
        "uc-a1b2c3d4e5 OR 1=1",
        "*",
    ],
)
@pytest.mark.parametrize("path", _PATHS)
def test_a_malformed_scope_id_is_a_422_and_returns_no_rows(monkeypatch, path, bad):
    """THE DEFECT THIS EXISTS FOR: `normalize_uc_id` returns None rather than raising.

    Collapsing a typo to None gives one of two wrong answers, and both are plausible: no
    filter at all (every row in the table, read as one initiative's) or a filter against
    None (a confident zero for a use case nobody named). Neither is distinguishable from a
    correct answer by looking at the response.
    """
    table = FakeTable(
        rows=[_incident_row(1, _UC_A), _change_row(1, _UC_A), _sla_row(1, _UC_A)]
    )
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)
    _unevaluatable_slas(monkeypatch, svc)
    client = _client(monkeypatch, svc)

    resp = client.get(path, params={"scope_use_case_id": bad})

    assert resp.status_code == 422, resp.text
    # The refusal must name the value AND the shape, or the caller cannot tell a typo from
    # a use case that does not exist.
    assert "uc-" in resp.json()["detail"]
    assert "scope_use_case_id" in resp.json()["detail"]
    # And it must not have answered the question anyway.
    for leaked in ("inc-1", "chg-1", "sla-1"):
        assert leaked not in resp.text


@pytest.mark.parametrize("path", _PATHS)
def test_a_blank_scope_id_is_no_filter_rather_than_a_422(monkeypatch, path):
    """`?scope_use_case_id=` is a caller who CLEARED the control, not one asking about the
    empty use case - and the write boundary treats a blank the same way
    (`_coerce_scope_use_case_id` returns None for it). A read filter stricter than the
    writer would 422 a UI that round-trips its own empty state."""
    table = FakeTable(rows=[_incident_row(1, _UC_A), _change_row(1, _UC_A)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)
    _unevaluatable_slas(monkeypatch, svc)
    client = _client(monkeypatch, svc)

    resp = client.get(path, params={"scope_use_case_id": "   ", "days": 365})

    assert resp.status_code == 200, resp.text
    assert "scope_filter" not in resp.json(), (
        "a blank value applied no filter, so there is no coverage to report and no block "
        "to publish"
    )


def test_the_service_itself_refuses_a_malformed_id(monkeypatch):
    """The validation is in the SERVICE, not only in the route, because three other
    services read these methods in-process (govern_fleet_service,
    govern_posture_score_service, govern_use_case_gate_service) and would otherwise
    bypass it. The route only maps ValueError onto 422."""
    svc = _svc(monkeypatch, FakeTable(rows=[_incident_row(1, _UC_A)]), table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)
    _unevaluatable_slas(monkeypatch, svc)

    for call in (
        lambda: svc.list_incidents(scope_use_case_id="nope"),
        lambda: svc.list_slas(scope_use_case_id="nope"),
        lambda: svc.list_changes(scope_use_case_id="nope"),
    ):
        with pytest.raises(ValueError, match="registered use case id"):
            call()


def test_a_padded_uppercase_id_normalises_rather_than_failing(monkeypatch):
    """The write boundary strips and lowercases, so the read filter must too, or a stored
    row becomes unreachable by the id that was typed to create it. This is also why the
    parameter is not expressed as `Query(pattern=...)`, which would 422 both of these."""
    assert scope_filter_id("  UC-A1B2C3D4E5  ") == _UC_A

    svc = _svc(monkeypatch, FakeTable(rows=[_incident_row(1, _UC_A)]), table_name=_TABLE)

    resp = svc.list_incidents(days=365, scope_use_case_id="UC-A1B2C3D4E5")

    assert [i.id for i in resp.incidents] == ["inc-1"]


# ===========================================================================
# 2. An absent attribute never matches
# ===========================================================================


def test_an_absent_attribution_never_matches_any_use_case():
    """The predicate, directly. Every falsy-tolerant spelling of this comparison -
    `value in (None, scope)`, `not value or value == scope`, `value != other` - hands every
    unattributed row to whichever initiative was asked about."""
    assert _scope_row_matches(_UC_A, _UC_A) is True
    assert _scope_row_matches("  UC-A1B2C3D4E5 ", _UC_A) is True
    assert _scope_row_matches(_UC_B, _UC_A) is False
    assert _scope_row_matches(None, _UC_A) is False
    assert _scope_row_matches("", _UC_A) is False
    assert _scope_row_matches("not-an-id", _UC_A) is False


def test_unattributed_incidents_are_not_handed_to_the_named_use_case(monkeypatch):
    """The whole-partition version of the case above: three legacy rows, none of which
    carries the attribute at all, and a filter for a real use case. 0 rows, and the response
    must SAY that the zero is about attribution."""
    rows = [_incident_row(i) for i in (1, 2, 3)]
    assert all("scope_use_case_id" not in r for r in rows), "fixture must be sparse"
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)

    resp = svc.list_incidents(days=365, scope_use_case_id=_UC_A)

    assert resp.total == 0
    assert resp.incidents == []
    assert resp.live is True, "the table answered; a filtered zero is still a real read"
    assert resp.scope_filter == ScopeFilterCoverage(
        scope_use_case_id=_UC_A, matched=0, scanned=3, attributed=0, unattributed=3
    )


# ===========================================================================
# 3. The filter narrows, on all three stores
# ===========================================================================


def test_incidents_are_narrowed_to_the_named_use_case(monkeypatch):
    rows = [
        _incident_row(1, _UC_A),
        _incident_row(2, _UC_B),
        _incident_row(3, _UC_A),
        _incident_row(4),
    ]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)

    resp = svc.list_incidents(days=365, scope_use_case_id=_UC_A)

    assert sorted(i.id for i in resp.incidents) == ["inc-1", "inc-3"]
    assert resp.total == 2
    assert resp.scope_filter.matched == 2
    assert resp.scope_filter.scanned == 4
    assert resp.scope_filter.attributed == 3
    assert resp.scope_filter.unattributed == 1


def test_changes_are_narrowed_to_the_named_use_case(monkeypatch):
    rows = [_change_row(1, _UC_A), _change_row(2, _UC_B), _change_row(3)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)

    resp = svc.list_changes(days=365, scope_use_case_id=_UC_B)

    assert [c.id for c in resp.changes] == ["chg-2"]
    assert resp.total == 1
    assert resp.scope_filter.scanned == 3
    assert resp.scope_filter.attributed == 2
    assert resp.scope_filter.unattributed == 1


def test_sla_targets_are_narrowed_before_compliance_is_computed(monkeypatch):
    """`targets_defined` is the observable, and the ORDER is the property: every count in
    this response is derived from the target list, so narrowing after evaluation would
    publish the whole account's compliance percentage as one initiative's."""
    rows = [_sla_row(1, _UC_A), _sla_row(2, _UC_B), _sla_row(3)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)
    evaluated: List[str] = []
    monkeypatch.setattr(
        svc, "_compute_sla_compliance", lambda sla: evaluated.append(sla.id) or None
    )

    resp = svc.list_slas(scope_use_case_id=_UC_A)

    assert resp.targets_defined == 1
    assert evaluated == ["sla-1"], (
        "only the surviving target may be evaluated - the others are CloudWatch reads "
        "paid for and discarded"
    )
    assert resp.scope_filter.scanned == 3
    assert resp.scope_filter.attributed == 2
    assert resp.scope_filter.unattributed == 1


def test_an_sla_filter_that_matches_nothing_does_not_claim_none_are_defined(monkeypatch):
    """"No SLA targets are defined" is a statement about the ACCOUNT. Emitting it for a
    filter that merely matched none of three defined targets reports an unattributed
    estate as an empty one - the exact inversion the coverage block exists to prevent."""
    rows = [_sla_row(1, _UC_B), _sla_row(2), _sla_row(3)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)
    _unevaluatable_slas(monkeypatch, svc)

    resp = svc.list_slas(scope_use_case_id=_UC_A)

    assert resp.targets_defined == 0
    assert "No SLA targets are defined" not in (resp.note or "")
    assert resp.scope_filter.scanned == 3


# ===========================================================================
# 4. The coverage block: a count never travels without its denominator
# ===========================================================================


def test_a_filtered_zero_publishes_the_coverage_and_refuses_to_look_measured(monkeypatch):
    """The case the Terraform preamble is about: "Rendering '0 incidents' for an initiative
    that has sixteen is worse than rendering nothing." Sixteen stored, none attributed, one
    named use case - the response must carry the remainder and must not read as a finding."""
    rows = [_incident_row(i) for i in range(1, 17)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)

    resp = svc.list_incidents(days=365, limit=200, scope_use_case_id=_UC_A)

    assert resp.total == 0
    assert resp.scope_filter.scanned == 16
    assert resp.scope_filter.attributed == 0
    assert resp.scope_filter.unattributed == 16
    note = resp.note or ""
    assert "NOT" in note and "measured zero" in note
    assert "16" in note, "the remainder has to be in the words, not only in the struct"
    assert "not attributed" in note
    # And it must not blame the WINDOW for a zero the window did not cause. All sixteen
    # rows are inside the 365d window; they were excluded by attribution. That sentence is
    # judged on the PRE-scope candidate set for exactly this reason - judged on the
    # post-scope list it would fire here and assert a cause nothing measured.
    assert "none matches the requested window" not in note


def test_a_partial_attribution_marks_the_filtered_count_a_floor(monkeypatch):
    """Non-zero and still incomplete. One row says it belongs to this initiative and nine
    say nothing, so `total == 1` is a FLOOR - and a reader who sees only `total` would act
    on it as a total."""
    rows = [_incident_row(1, _UC_A)] + [_incident_row(i) for i in range(2, 11)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)

    resp = svc.list_incidents(days=365, limit=200, scope_use_case_id=_UC_A)

    assert resp.total == 1
    assert resp.scope_filter.unattributed == 9
    note = resp.note or ""
    assert "FLOOR" in note
    assert "ATTRIBUTION IS INCOMPLETE" in note


def test_complete_attribution_carries_no_caveat_but_still_publishes_the_figures(monkeypatch):
    """The negative case, and the invariant
    tests/test_govern_operations_store_provenance.py already defends: a complete read has
    nothing to caveat. With every candidate row attributed the filtered count is EXACT, so
    the warning must not be emitted - and the numbers must still be, because a reader has
    to be able to establish exactness rather than infer it from a missing sentence."""
    rows = [_change_row(1, _UC_A), _change_row(2, _UC_B)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)

    resp = svc.list_changes(days=365, scope_use_case_id=_UC_A)

    assert resp.total == 1
    assert resp.note is None, f"nothing to disclose, yet it disclosed: {resp.note!r}"
    assert resp.scope_filter == ScopeFilterCoverage(
        scope_use_case_id=_UC_A, matched=1, scanned=2, attributed=2, unattributed=0
    )


def test_a_scoped_zero_on_the_change_log_does_not_blame_the_window(monkeypatch):
    """The same property on the other timeline. `_fetch_changes` emits "stored but none was
    requested within the last N days" and that must stay a statement about TIME: these
    three rows were all requested three hours ago and were excluded by attribution."""
    rows = [_change_row(i) for i in (1, 2, 3)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)

    resp = svc.list_changes(days=365, scope_use_case_id=_UC_A)

    assert resp.total == 0
    assert resp.scope_filter.scanned == 3
    note = resp.note or ""
    assert "none was requested within" not in note
    assert "not attributed" in note


def test_projected_model_changes_are_named_as_permanently_unattributable(monkeypatch):
    """The change timeline is a UNION, and only one half CAN be attributed.
    `project_to_ops_changes` builds its ChangeRecords with no scope and the model change log
    has no field for one, so those rows are not a backfill gap - no backfill can ever reach
    them. Reporting them in `unattributed` without saying so would send an operator looking
    for an update path that does not exist."""
    projected = [
        ChangeRecord(
            id="chg-model-1",
            title="Model swap",
            change_type="model",
            status="deployed",
            requested_by="model-change-log",
            requested_at=datetime.utcnow() - timedelta(hours=1),
        )
    ]
    svc = _svc(monkeypatch, FakeTable(rows=[_change_row(1, _UC_A)]), table_name=_TABLE)
    monkeypatch.setattr(svc, "_fetch_model_changes", lambda: (projected, True, None))

    resp = svc.list_changes(days=365, scope_use_case_id=_UC_A)

    assert resp.total == 1
    assert resp.scope_filter.scanned == 2
    assert resp.scope_filter.unattributed == 1
    note = resp.note or ""
    assert "MODEL changes" in note
    assert "can never become attributed" in note


@pytest.mark.parametrize("path", _PATHS)
def test_the_coverage_block_reaches_the_wire(monkeypatch, path):
    """The struct is useless if FastAPI drops it. These routes declare the base response
    models as subclasses, and a response_model that had not been widened would serialise
    `scope_filter` away silently - a 200 with the honest half missing."""
    table = FakeTable(
        rows=[
            _incident_row(1, _UC_A),
            _incident_row(2),
            _change_row(1, _UC_A),
            _change_row(2),
            _sla_row(1, _UC_A),
            _sla_row(2),
        ]
    )
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)
    _unevaluatable_slas(monkeypatch, svc)
    client = _client(monkeypatch, svc)

    resp = client.get(path, params={"scope_use_case_id": _UC_A, "days": 365})

    assert resp.status_code == 200, resp.text
    block = resp.json()["scope_filter"]
    assert block == {
        "scope_use_case_id": _UC_A,
        "matched": 1,
        "scanned": 2,
        "attributed": 1,
        "unattributed": 1,
    }


# ===========================================================================
# 5. The cache key. The single most likely way to ship a silent data leak here.
# ===========================================================================


def test_two_use_cases_in_sequence_do_not_share_a_cached_incident_list(monkeypatch):
    """A key that ignored the filter would serve A's incidents for a request about B, for
    the whole 30s TTL, under live=True and beside a `scope_filter` block naming A. The
    third call pins the other direction: the key must still CACHE, not merely vary."""
    table = CountingTable(rows=[_incident_row(1, _UC_A), _incident_row(2, _UC_B)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    first = svc.list_incidents(days=365, scope_use_case_id=_UC_A)
    second = svc.list_incidents(days=365, scope_use_case_id=_UC_B)
    repeat = svc.list_incidents(days=365, scope_use_case_id=_UC_A)

    assert first.live is True and second.live is True
    assert [i.id for i in first.incidents] == ["inc-1"]
    assert [i.id for i in second.incidents] == ["inc-2"], (
        "use case B was served use case A's incidents - the filter is missing from the "
        "cache key"
    )
    assert second.scope_filter.scope_use_case_id == _UC_B
    assert table.queries == 2, "a new use case must MISS the cache"
    assert [i.id for i in repeat.incidents] == ["inc-1"]
    assert table.queries == 2, "a repeated use case must HIT the cache"


def test_two_use_cases_in_sequence_do_not_share_a_cached_change_list(monkeypatch):
    table = CountingTable(rows=[_change_row(1, _UC_A), _change_row(2, _UC_B)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)

    first = svc.list_changes(days=365, scope_use_case_id=_UC_A)
    second = svc.list_changes(days=365, scope_use_case_id=_UC_B)

    assert [c.id for c in first.changes] == ["chg-1"]
    assert [c.id for c in second.changes] == ["chg-2"]
    assert second.scope_filter.scope_use_case_id == _UC_B
    assert table.queries == 2


def test_two_use_cases_in_sequence_do_not_share_a_cached_sla_list(monkeypatch):
    """THE TARGETS HAVE TO EVALUATE HERE, and the first version of this case did not cross
    that branch, so it passed over the mutation it exists to catch.

    `_fetch_slas` sets `live = False` whenever targets exist and none of them produced a
    compliance figure, and `get_or_load(..., should_cache=lambda r: r.live)` then refuses to
    cache the payload at all. With `_compute_sla_compliance` stubbed to None - which is what
    every other SLA case here wants - there IS no cache entry, so a cache key that ignored
    the scope filter could not leak anything and the mutation survived (measured:
    `0 failed, 107 passed`). An evaluating stub makes the response live, which makes it
    cacheable, which is the only state in which the defect is reachable.
    """
    now = datetime.utcnow()
    table = CountingTable(rows=[_sla_row(1, _UC_A), _sla_row(2, _UC_B), _sla_row(3, _UC_B)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    monkeypatch.setattr(
        svc,
        "_compute_sla_compliance",
        lambda sla: SLACompliance(
            sla_id=sla.id,
            sla_name=sla.name,
            target_value=sla.target_value,
            current_value=99.95,
            status=SLAStatus.COMPLIANT,
            measurement_start=now - timedelta(days=30),
            measurement_end=now,
        ),
    )

    first = svc.list_slas(scope_use_case_id=_UC_A)
    second = svc.list_slas(scope_use_case_id=_UC_B)
    repeat = svc.list_slas(scope_use_case_id=_UC_A)

    assert first.live is True and second.live is True, (
        "a non-live response is not cached, and this case cannot see the defect without a "
        "cache entry"
    )
    assert first.targets_defined == 1 and first.total == 1
    assert [c.sla_id for c in first.slas] == ["sla-1"]
    assert second.targets_defined == 2, "B was served A's single target from the cache"
    assert sorted(c.sla_id for c in second.slas) == ["sla-2", "sla-3"]
    assert second.scope_filter.scope_use_case_id == _UC_B
    assert table.queries == 2, "a new use case must MISS the cache"
    assert [c.sla_id for c in repeat.slas] == ["sla-1"]
    assert table.queries == 2, "a repeated use case must HIT the cache"


def test_a_filtered_read_does_not_populate_or_consume_the_unfiltered_key(monkeypatch):
    """The two directions of the same property, pinned on the literal key strings.

    The unfiltered keys are read by the Operations hub, by the pre-warmer
    (core/cache_prewarm.py names `ops:incidents:...`) and by three aggregator services, so
    they are asserted BYTE FOR BYTE rather than merely "present": an interpolated `all`
    placeholder for the new parameter would have rewritten every one of them.
    """
    table = CountingTable(rows=[_incident_row(1, _UC_A), _incident_row(2, _UC_B)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    svc.list_incidents(status=None, severity=None, days=30, limit=50, page=1)
    unfiltered_key = f"ops:incidents:{_TABLE}:all:all:30:50:1"
    assert unfiltered_key in ttl_cache._store

    svc.list_incidents(days=30, scope_use_case_id=_UC_A)
    assert f"{unfiltered_key}:scope:{_UC_A}" in ttl_cache._store

    # And the unfiltered entry still holds the unfiltered answer.
    assert len(ttl_cache._store[unfiltered_key][2].incidents) == 2


def test_creating_an_sla_invalidates_the_scoped_entries_too(monkeypatch):
    """`create_sla` dropped `ops:slas:list:<table>` with `invalidate()`, which matches
    EXACTLY. The scoped keys are a FAMILY under that stem, so without the second sweep a
    newly created target stayed invisible to its own use case's view for the full 300s
    TTL - and the unfiltered view would already be showing it, so the two surfaces would
    disagree about whether the SLA exists."""
    table = CountingTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    _unevaluatable_slas(monkeypatch, svc)

    assert svc.list_slas(scope_use_case_id=_UC_A).targets_defined == 0

    svc.create_sla(
        SLATargetCreate(
            name="new target",
            metric_type="availability",
            target_value=99.5,
            target_unit="percent",
            scope_use_case_id=_UC_A,
        )
    )

    assert svc.list_slas(scope_use_case_id=_UC_A).targets_defined == 1


def test_creating_an_incident_invalidates_the_scoped_entries_too(monkeypatch):
    """The incident and change writers use `invalidate_prefix("ops:incidents:<table>:")`,
    which already covers the appended segment. Asserted rather than assumed - the segment
    is appended INSIDE that prefix, and a key built as
    `ops:incidents:scope:<uc>:<table>:...` would have escaped it."""
    svc = _svc(monkeypatch, CountingTable(), table_name=_TABLE)

    assert svc.list_incidents(days=365, scope_use_case_id=_UC_A).total == 0

    svc.create_incident(IncidentCreate(title="new", scope_use_case_id=_UC_A))

    assert svc.list_incidents(days=365, scope_use_case_id=_UC_A).total == 1


def test_creating_a_change_invalidates_the_scoped_entries_too(monkeypatch):
    svc = _svc(monkeypatch, CountingTable(), table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)

    assert svc.list_changes(days=365, scope_use_case_id=_UC_B).total == 0

    svc.create_change(
        ChangeRecordCreate(
            title="new",
            change_type="config",
            requested_by="tester",
            scope_use_case_id=_UC_B,
        )
    )

    assert svc.list_changes(days=365, scope_use_case_id=_UC_B).total == 1


# ===========================================================================
# 6. With the parameter absent, nothing moves
# ===========================================================================


@pytest.mark.parametrize("path", _PATHS)
def test_an_unfiltered_response_carries_no_scope_filter_key_at_all(monkeypatch, path):
    """NOT `"scope_filter": null` - absent. These three responses are read by the
    Operations hub and by other aggregators, and a shape change on a path nobody asked to
    change is still a shape change. `_ScopeFilteredResponse`'s wrap serializer pops the
    key, so an unfiltered payload is byte-identical to the one that shipped."""
    table = FakeTable(
        rows=[_incident_row(1, _UC_A), _change_row(1, _UC_A), _sla_row(1, _UC_A)]
    )
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    _no_model_changes(monkeypatch, svc)
    _unevaluatable_slas(monkeypatch, svc)
    client = _client(monkeypatch, svc)

    resp = client.get(path, params={"days": 365})

    assert resp.status_code == 200, resp.text
    assert "scope_filter" not in resp.json()


def test_the_unfiltered_json_keys_are_exactly_what_shipped(monkeypatch):
    """Spelled out as a literal set, because "no new key" is the property and a set
    comparison is the only assertion that can see a key being ADDED."""
    table = FakeTable(rows=[_incident_row(1, _UC_A), _incident_row(2)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    client = _client(monkeypatch, svc)

    body = client.get("/govern/operations/incidents", params={"days": 365}).json()

    assert set(body) == {
        "incidents",
        "total",
        "page",
        "page_size",
        "mttr_minutes",
        "mttd_minutes",
        "live",
        "source",
        "note",
    }


def test_the_unfiltered_counts_and_notes_are_untouched(monkeypatch):
    """Two rows, one attributed and one not, with no filter: the response must describe the
    whole partition and must not acquire a coverage caveat it was never asked for."""
    rows = [_incident_row(1, _UC_A), _incident_row(2)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)

    resp = svc.list_incidents(days=365)

    assert resp.total == 2
    assert resp.live is True
    assert resp.source == "dynamodb"
    assert resp.note is None
    assert getattr(resp, "scope_filter", None) is None


def test_the_window_note_still_blames_the_window_and_not_the_scope(monkeypatch):
    """`_fetch_incidents`'s "stored but none matches the requested window" sentence is
    evaluated against the PRE-scope candidate set. Evaluating it after the scope filter
    would make it fire for an attribution gap and assert a cause it never measured."""
    rows = [_incident_row(1, _UC_A, days_ago=400), _incident_row(2, days_ago=400)]
    svc = _svc(monkeypatch, FakeTable(rows=rows), table_name=_TABLE)

    scoped = svc.list_incidents(days=30, scope_use_case_id=_UC_A)
    unfiltered = svc.list_incidents(days=30)

    assert "none matches the requested window" in (unfiltered.note or "")
    # Both rows are outside the window, so the candidate set is empty and the scope filter
    # scanned nothing - there is no attribution claim to make.
    assert scoped.scope_filter.scanned == 0
    assert "none matches the requested window" in (scoped.note or "")

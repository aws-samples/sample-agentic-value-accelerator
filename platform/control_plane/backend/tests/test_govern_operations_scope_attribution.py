"""Scope attribution on incidents, changes and SLA targets: the join key, and its silences.

Phase 0 gives the three operational record types a real foreign key onto the single scope
anchor - the `uc-` id of a registered use case - because the only per-record grouping they
had was `tags`, a free-text List[str]. A free-text list cannot be a join key: nothing
constrains its contents, so two operators spelling the same initiative differently produce
two initiatives, and no query can tell them apart. What these tests pin is that the key is
trustworthy when a later phase starts joining on it.

SUPERSEDED, 2026-11-24, and only in its last clause: this file used to add "There is
deliberately NO user-visible filtering here". That phase is over. `GET
/operations/incidents`, `/sla` and `/changes` now take `scope_use_case_id`, and the gate at
the bottom of this file was INVERTED accordingly - it asserted that no route carried a
scope query param, and now asserts that exactly the three that do also publish the
unattributed remainder, which is the precondition its own Phase 0 reason named. The
filtering behaviour is covered in tests/test_govern_operations_scope_filter.py; everything
above that gate is unchanged and still pins the WRITE half.

The assertions cluster around four ways this could go wrong quietly:

  1. A MALFORMED id collapsing to None instead of raising. Downstream, "no initiative" and
     "a broken reference to an initiative" render identically, and only one of them is the
     operator's fault. So a typo is a 422 at the boundary, not a None in the store.

  2. A NULL instead of an omission. `_to_ddb` passes None straight through, so boto3 would
     serialise `scope_use_case_id=None` as a DynamoDB NULL - a stored value asserting the
     record is attributed to nothing in particular, which is a different claim from "not
     attributed". It also breaks harder later: once a GSI is keyed on the attribute, a NULL
     or empty-string key value makes DynamoDB reject the WHOLE PutItem with
     ValidationException, so a plain incident-create would start returning 500 the day the
     index lands. Omission is the only shape correct both before and after that index.

  3. ATTRIBUTION LOST ON UPDATE. Every writer in this service re-puts the entire item, and a
     PutItem replaces rather than merges. An update path that did not re-state the attribute
     would strip the scope off any record that was edited after being scoped - and it would
     strip it at exactly the moment the record becomes interesting (resolution, approval).
     There are four such paths: update_incident, add_timeline_event, update_change_status,
     and the in-memory fallback each writer falls back to.

  4. LEGACY ROWS BREAKING ON READ. The table holds 14 seeded demo rows plus 2 real
     pre-existing ALERT_SILENCE rows, none of which carry the field. All three record types
     hydrate from the `data` JSON blob, so an absent key must simply leave the Optional at
     None - never a KeyError, never a crash in the list endpoints.

Faked by hand, reusing the FakeTable from tests/test_govern_operations_write_path.py, since
this repo uses neither moto nor responses.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core.ttl_cache import clear_all
from models.govern_operations import (
    ChangeRecord,
    ChangeRecordCreate,
    ChangeStatus,
    ChangeStatusUpdate,
    Incident,
    IncidentCreate,
    IncidentStatus,
    IncidentUpdate,
    SLATarget,
    SLATargetCreate,
    TimelineEventCreate,
)
from services.govern_operations_service import GovernOperationsService, _scope_attrs

# Reusing the write-path fakes rather than cloning them: a second FakeTable would drift, and
# the read-back semantics (a put REPLACES an existing (pk, sk)) are exactly what the
# "attribution survives an update" cases below depend on. Imported as a top-level module
# because tests/ has no __init__.py, so pytest's prepend import mode puts tests/ itself on
# sys.path - `from tests.` would be an ImportError here.
from test_govern_operations_write_path import FakeTable, _svc

_TABLE = "ops-scope-table"

# A syntactically valid registered-use-case id. Shaped by models/prioritization.py's
# generator - `f"uc-{uuid.uuid4().hex[:10]}"` - hence exactly 10 lowercase hex characters.
_UC = "uc-a1b2c3d4e5"
_UC_OTHER = "uc-f6a7b8c9d0"


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    """The TTL cache is module-level and keyed on table_name; without this the list
    assertions below read a neighbouring test's result."""
    clear_all()
    yield
    clear_all()


# ===========================================================================
# Row builders for LEGACY rows - written before the field existed
# ===========================================================================


def _legacy_incident_row(idx: int) -> dict:
    """An incident row exactly as the seeder wrote it: no scope key in `data`, and no
    top-level scope attribute either."""
    created = datetime.utcnow() - timedelta(days=1, minutes=idx)
    body: Dict[str, Any] = {
        "id": f"inc-legacy-{idx}",
        "title": f"legacy incident {idx}",
        "description": "",
        "severity": "sev3",
        "status": "open",
        "affected_agents": [],
        "affected_services": [],
        "owner": None,
        "tags": ["kyc_banking"],  # free text, and NOT the scope key
        "created_at": created.isoformat(),
        "updated_at": created.isoformat(),
        "timeline": [],
    }
    return {
        "pk": "INCIDENT",
        "sk": f"{created.isoformat()}#inc-legacy-{idx}",
        "id": f"inc-legacy-{idx}",
        "data": json.dumps(body),
    }


def _legacy_change_row(idx: int) -> dict:
    requested = datetime.utcnow() - timedelta(days=1, minutes=idx)
    body = {
        "id": f"chg-legacy-{idx}",
        "title": f"legacy change {idx}",
        "description": "",
        "change_type": "deployment",
        "status": "pending",
        "risk_level": "low",
        "requested_by": "seeder",
        "requested_at": requested.isoformat(),
        "notes": "",
    }
    return {
        "pk": "CHANGE",
        "sk": f"{requested.isoformat()}#chg-legacy-{idx}",
        "id": f"chg-legacy-{idx}",
        "data": json.dumps(body),
    }


def _legacy_sla_row(idx: int) -> dict:
    now = datetime.utcnow()
    body = {
        "id": f"sla-legacy-{idx}",
        "name": f"legacy sla {idx}",
        "description": "",
        "metric_type": "availability",
        "target_value": 99.9,
        "target_unit": "percent",
        "measurement_window": "monthly",
        "services": [],
        "agents": [],
        "created_at": now.isoformat(),
        "updated_at": now.isoformat(),
    }
    return {
        "pk": "SLA",
        "sk": f"sla-legacy-{idx}",
        "id": f"sla-legacy-{idx}",
        "data": json.dumps(body),
    }


def _legacy_alert_silence_row(idx: int) -> dict:
    """One of the 2 REAL pre-existing rows. AlertSilence has no scope field at all, so this
    exists to prove the new attribute did not become load-bearing for an unrelated
    partition's reads."""
    now = datetime.utcnow()
    body = {
        "id": f"sil-{idx}",
        "alarm_name_pattern": f"kyc-*-{idx}",
        "reason": "planned maintenance",
        "created_by": "operator@example.com",
        "created_at": now.isoformat(),
        "starts_at": now.isoformat(),
        "ends_at": (now + timedelta(hours=2)).isoformat(),
    }
    return {
        "pk": "ALERT_SILENCE",
        "sk": f"{now.isoformat()}#sil-{idx}",
        "id": f"sil-{idx}",
        "data": json.dumps(body),
    }


def _put_of(table: FakeTable, pk: str) -> dict:
    """The single item written to `pk` during a test, asserted to be exactly one."""
    matches = [p for p in table.puts if p.get("pk") == pk]
    assert len(matches) == 1, f"expected exactly one put to {pk}, got {len(matches)}"
    return matches[0]


def _client(monkeypatch, svc: GovernOperationsService) -> TestClient:
    """TestClient over just the operations router, bound to `svc`.

    AUTHORIZATION IS STATED, NOT INHERITED. `core.rbac._extract_role` is what
    `require_role`'s checker consults, looked up as a module global at call time, so
    patching it sits BELOW the dev-auth bypass, the JWKS path and `x-user-role`. These
    cases used to pass only because `USE_DEV_AUTH`'s Field default was True; that default
    was removed on 2026-10-28 and 3 cases here turned 401. Full reasoning in the `_client`
    docstring of tests/test_govern_operations_write_path.py.
    """
    from api.routes import govern_operations as routes
    from core import rbac
    from core.rbac import Role

    monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
    monkeypatch.setattr(routes, "get_service", lambda: svc)
    app = FastAPI()
    app.include_router(routes.router)
    return TestClient(app)


# ===========================================================================
# 1. The field exists, normalises, and refuses a broken reference
# ===========================================================================


@pytest.mark.parametrize(
    "model, kwargs",
    [
        (IncidentCreate, {"title": "t"}),
        (Incident, {"title": "t"}),
        (ChangeRecordCreate, {"title": "t", "change_type": "config", "requested_by": "me"}),
        (ChangeRecord, {"title": "t", "change_type": "config", "requested_by": "me"}),
        (
            SLATargetCreate,
            {"name": "n", "metric_type": "availability", "target_value": 99.9},
        ),
        (
            SLATarget,
            {
                "name": "n",
                "metric_type": "availability",
                "target_value": 99.9,
                "target_unit": "percent",
            },
        ),
        (IncidentUpdate, {}),
    ],
)
def test_every_scoped_model_accepts_a_use_case_id(model, kwargs):
    """The record types and their create payloads all carry the SAME field name. A create
    model that silently dropped it would accept the caller's attribution and store nothing,
    which is the failure mode with no error message anywhere."""
    obj = model(**kwargs, scope_use_case_id=_UC)
    assert obj.scope_use_case_id == _UC


@pytest.mark.parametrize(
    "model, kwargs",
    [
        (IncidentCreate, {"title": "t"}),
        (ChangeRecordCreate, {"title": "t", "change_type": "config", "requested_by": "me"}),
        (
            SLATargetCreate,
            {"name": "n", "metric_type": "availability", "target_value": 99.9},
        ),
    ],
)
def test_an_unattributed_record_leaves_the_field_none(model, kwargs):
    """Not attributed is the default and is a legitimate state, not an error. Every record
    that exists today is in it."""
    assert model(**kwargs).scope_use_case_id is None


@pytest.mark.parametrize("raw", ["  UC-A1B2C3D4E5  ", "UC-A1B2C3D4E5", "uc-A1B2C3D4E5"])
def test_the_id_is_stripped_and_lowercased(raw):
    """The stored form has to be exactly the form the prioritization table's
    `pk = USECASE#<id>` uses, or the join resolves to nothing while looking fine."""
    assert IncidentCreate(title="t", scope_use_case_id=raw).scope_use_case_id == _UC


@pytest.mark.parametrize("blank", ["", "   ", "\t"])
def test_a_blank_id_becomes_none_rather_than_an_empty_string(blank):
    """An empty string in a join key is a sentinel, and a sentinel is a fabricated join. It
    is also the value that makes DynamoDB reject the whole PutItem once a GSI is keyed on
    the attribute, so it must never reach the store."""
    assert IncidentCreate(title="t", scope_use_case_id=blank).scope_use_case_id is None


@pytest.mark.parametrize(
    "bad",
    [
        "kyc_banking",  # a Foundry slug: the right idea, the wrong namespace
        "bc-a1b2c3d4e5",  # a business case id
        "uc-a1b2c3d4",  # 8 hex, too short
        "uc-a1b2c3d4e5f",  # 11 hex, too long
        "uc-A1B2C3D4EZ",  # 'z' is not hex
        "uc-a1b2c3d4e5 extra",
        "USECASE#uc-a1b2c3d4e5",  # the DynamoDB pk, not the id
        "uc-",
        123,
        ["uc-a1b2c3d4e5"],
    ],
)
def test_a_malformed_reference_is_refused_not_quietly_dropped(bad):
    """The central honesty case. Collapsing a typo to None would make a broken reference
    indistinguishable from an unattributed record - and the caller would get a 201 telling
    them it worked. A 422 is the only outcome the caller can act on."""
    with pytest.raises(ValidationError):
        IncidentCreate(title="t", scope_use_case_id=bad)


def test_the_error_names_the_expected_shape_and_the_value_received():
    """An operator has to be able to tell a wrong-namespace id from a typo. "Invalid
    scope_use_case_id" would not let them."""
    with pytest.raises(ValidationError) as exc:
        ChangeRecordCreate(
            title="t", change_type="config", requested_by="me", scope_use_case_id="kyc_banking"
        )
    message = str(exc.value)
    assert "uc-" in message
    assert "kyc_banking" in message


def test_tags_are_not_the_scope_key():
    """`tags` keeps its existing free-text meaning. A uc- id sitting in tags confers no
    attribution, and nothing parses it back out - the two fields are independent."""
    incident = IncidentCreate(title="t", tags=[_UC, "kyc_banking"])
    assert incident.scope_use_case_id is None
    assert incident.tags == [_UC, "kyc_banking"]


# ===========================================================================
# 2. Persistence: promoted when attributed, ABSENT (not null) when not
# ===========================================================================


def test_the_scope_helper_omits_rather_than_nulls():
    """Directly, because this is the rule the GSI will enforce with a 400 rather than a
    warning: no key, not a None value and not an empty string."""
    assert _scope_attrs(None) == {}
    assert _scope_attrs("") == {}
    assert _scope_attrs(_UC) == {"scope_use_case_id": _UC}


def test_a_scoped_incident_is_stored_with_a_top_level_attribute(monkeypatch):
    """Top-level, not merely inside `data`: a scope filter has to be answerable by DynamoDB,
    and an attribute buried in the JSON blob can only be reached by reading and parsing the
    whole partition."""
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    incident = svc.create_incident(IncidentCreate(title="kyc latency", scope_use_case_id=_UC))

    assert incident.scope_use_case_id == _UC
    item = _put_of(table, "INCIDENT")
    assert item["scope_use_case_id"] == _UC
    # And still inside the blob, because _from_item hydrates from `data` alone - the promoted
    # copy is a write-only duplicate for querying, never the authority on read.
    assert json.loads(item["data"])["scope_use_case_id"] == _UC


def test_an_unattributed_incident_stores_no_scope_attribute_at_all(monkeypatch):
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    svc.create_incident(IncidentCreate(title="unattributed"))

    item = _put_of(table, "INCIDENT")
    assert "scope_use_case_id" not in item, (
        "a null or empty scope attribute is a stored value asserting attribution to nothing, "
        "and once a GSI is keyed on it, it fails the entire PutItem"
    )


def test_a_scoped_change_is_stored_with_a_top_level_attribute(monkeypatch):
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    change = svc.create_change(
        ChangeRecordCreate(
            title="raise concurrency", change_type="config", requested_by="me",
            scope_use_case_id=_UC,
        )
    )

    assert change.scope_use_case_id == _UC
    assert _put_of(table, "CHANGE")["scope_use_case_id"] == _UC


def test_an_unattributed_change_stores_no_scope_attribute(monkeypatch):
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    svc.create_change(
        ChangeRecordCreate(title="t", change_type="config", requested_by="me")
    )

    assert "scope_use_case_id" not in _put_of(table, "CHANGE")


def test_a_scoped_sla_target_is_stored_with_a_top_level_attribute(monkeypatch):
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    sla = svc.create_sla(
        SLATargetCreate(
            name="kyc availability", metric_type="availability", target_value=99.9,
            scope_use_case_id=_UC,
        )
    )

    assert sla.scope_use_case_id == _UC
    assert _put_of(table, "SLA")["scope_use_case_id"] == _UC


def test_an_unattributed_sla_target_stores_no_scope_attribute(monkeypatch):
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    svc.create_sla(
        SLATargetCreate(name="n", metric_type="availability", target_value=99.9)
    )

    assert "scope_use_case_id" not in _put_of(table, "SLA")


# ===========================================================================
# 3. Attribution survives every path that re-writes the item
# ===========================================================================


def test_updating_an_incident_does_not_strip_its_attribution(monkeypatch):
    """A PutItem REPLACES the item. An update that omitted the promoted attribute would
    un-scope the incident at the moment it was resolved - i.e. every incident would lose its
    attribution precisely when it became worth counting."""
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    incident = svc.create_incident(IncidentCreate(title="t", scope_use_case_id=_UC))

    svc.update_incident(incident.id, IncidentUpdate(status=IncidentStatus.RESOLVED))

    latest = [p for p in table.puts if p.get("pk") == "INCIDENT"][-1]
    assert latest["scope_use_case_id"] == _UC
    assert json.loads(latest["data"])["status"] == "resolved"


def test_an_update_can_attribute_an_incident_filed_before_the_field_existed(monkeypatch):
    """The only path by which the rows already in the table gain a scope. Without it a
    Phase 1 filter has nothing to match and would render every existing incident as
    belonging to no initiative."""
    table = FakeTable(rows=[_legacy_incident_row(1)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    updated = svc.update_incident("inc-legacy-1", IncidentUpdate(scope_use_case_id=_UC))

    assert updated is not None
    assert updated.scope_use_case_id == _UC
    assert _put_of(table, "INCIDENT")["scope_use_case_id"] == _UC


def test_adding_a_timeline_event_does_not_strip_the_attribution(monkeypatch):
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    incident = svc.create_incident(IncidentCreate(title="t", scope_use_case_id=_UC))

    svc.add_timeline_event(
        incident.id, TimelineEventCreate(event_type="note", actor="me", description="looking")
    )

    latest = [p for p in table.puts if p.get("pk") == "INCIDENT"][-1]
    assert latest["scope_use_case_id"] == _UC


def test_a_change_status_transition_does_not_strip_the_attribution(monkeypatch):
    """Same replace-semantics hazard on the change side, and the transition is the write
    that matters most: rolled_back is the numerator of the change-failure rate, so losing
    scope here would drop the failure off its initiative's dashboard while leaving the
    denominator behind."""
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    change = svc.create_change(
        ChangeRecordCreate(
            title="t", change_type="config", requested_by="me", scope_use_case_id=_UC
        )
    )

    svc.update_change_status(
        change.id, ChangeStatusUpdate(status=ChangeStatus.APPROVED, reason="ok")
    )

    latest = [p for p in table.puts if p.get("pk") == "CHANGE"][-1]
    assert latest["scope_use_case_id"] == _UC
    assert json.loads(latest["data"])["status"] == "approved"


@pytest.mark.parametrize(
    "make, mem_attr",
    [
        (
            lambda svc: svc.create_incident(
                IncidentCreate(title="t", scope_use_case_id=_UC)
            ),
            "_mem_incidents",
        ),
        (
            lambda svc: svc.create_change(
                ChangeRecordCreate(
                    title="t", change_type="config", requested_by="me",
                    scope_use_case_id=_UC,
                )
            ),
            "_mem_changes",
        ),
        (
            lambda svc: svc.create_sla(
                SLATargetCreate(
                    name="n", metric_type="availability", target_value=99.9,
                    scope_use_case_id=_UC,
                )
            ),
            "_mem_slas",
        ),
    ],
)
def test_the_in_memory_fallback_keeps_the_attribution(monkeypatch, make, mem_attr):
    """When _put_item returns False the OBJECT is pushed onto the in-memory list, not the
    item dict. That is why the scope has to be a field on the pydantic model and not merely
    injected into the item - scope that lived only in the dict would vanish on exactly the
    path taken when DynamoDB is unreachable."""
    svc = _svc(monkeypatch, FakeTable(), table_name=_TABLE)
    monkeypatch.setattr(svc, "_put_item", lambda item: False)

    make(svc)

    held = getattr(svc, mem_attr)
    assert len(held) == 1
    assert held[0].scope_use_case_id == _UC


# ===========================================================================
# 4. Legacy rows read cleanly - none of them carry the field
# ===========================================================================


def test_legacy_incidents_read_back_unattributed_rather_than_failing(monkeypatch):
    """14 seeded rows predate the field. They hydrate from the `data` blob, so the absent key
    must land as None - which means "not attributed", and is exactly what these rows are."""
    table = FakeTable(rows=[_legacy_incident_row(i) for i in range(1, 4)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    resp = svc.list_incidents(days=365)

    assert resp.total == 3
    assert all(i.scope_use_case_id is None for i in resp.incidents)


def test_legacy_changes_read_back_unattributed_rather_than_failing(monkeypatch):
    table = FakeTable(rows=[_legacy_change_row(i) for i in range(1, 4)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    resp = svc.list_changes(days=365)

    assert resp.total == 3
    assert all(c.scope_use_case_id is None for c in resp.changes)


def test_legacy_sla_targets_read_back_unattributed_rather_than_failing(monkeypatch):
    table = FakeTable(rows=[_legacy_sla_row(i) for i in range(1, 3)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    targets, live, _source, _note = svc._load_sla_targets()

    assert len(targets) == 2
    assert live is True
    assert all(t.scope_use_case_id is None for t in targets)


def test_the_two_real_alert_silence_rows_are_untouched_by_the_new_field(monkeypatch):
    """AlertSilence has no scope field, and adding one to three neighbouring models must not
    have made the attribute load-bearing for an unrelated partition's read."""
    table = FakeTable(rows=[_legacy_alert_silence_row(i) for i in (1, 2)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)

    # (silences, ddb_sort_keys, live, note) - the sort keys are positional with the silences.
    silences, _keys, live, _note = svc._load_silences()

    assert len(silences) == 2, "a malformed-row skip would silently shrink this to 0"
    assert live is True
    assert not hasattr(silences[0], "scope_use_case_id")


def test_a_mixed_partition_reports_both_attributed_and_unattributed(monkeypatch):
    """The state the table will actually be in for a long time: some rows re-saved with an
    attribution, most not. Both must survive the same read, because the count of the
    UNATTRIBUTED remainder is what a later phase has to publish alongside any scoped figure -
    a sparse index alone returns an empty set with a 200, indistinguishable from "this
    initiative has no incidents"."""
    table = FakeTable(rows=[_legacy_incident_row(1), _legacy_incident_row(2)])
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    svc.create_incident(IncidentCreate(title="scoped", scope_use_case_id=_UC))
    svc.create_incident(IncidentCreate(title="other scope", scope_use_case_id=_UC_OTHER))

    resp = svc.list_incidents(days=365)

    assert resp.total == 4
    by_scope = sorted(i.scope_use_case_id or "" for i in resp.incidents)
    assert by_scope == ["", "", _UC, _UC_OTHER]
    # And on the raw rows: only the two new ones are in a sparse index's domain.
    indexed = [r for r in table.rows if "scope_use_case_id" in r]
    assert len(indexed) == 2


# ===========================================================================
# 5. Through the HTTP surface
# ===========================================================================


def test_posting_an_incident_with_a_scope_records_it(monkeypatch):
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    client = _client(monkeypatch, svc)

    resp = client.post(
        "/govern/operations/incidents",
        json={"title": "kyc latency", "scope_use_case_id": _UC},
    )

    assert resp.status_code == 201, resp.text
    assert resp.json()["scope_use_case_id"] == _UC
    assert _put_of(table, "INCIDENT")["scope_use_case_id"] == _UC


def test_posting_an_incident_with_a_malformed_scope_is_a_422(monkeypatch):
    """And nothing is written. A 201 with the reference silently dropped is the outcome this
    whole field exists to prevent."""
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    client = _client(monkeypatch, svc)

    resp = client.post(
        "/govern/operations/incidents",
        json={"title": "kyc latency", "scope_use_case_id": "kyc_banking"},
    )

    assert resp.status_code == 422, resp.text
    assert table.puts == []


def test_posting_a_change_and_an_sla_with_a_scope_records_it(monkeypatch):
    table = FakeTable()
    svc = _svc(monkeypatch, table, table_name=_TABLE)
    client = _client(monkeypatch, svc)

    change = client.post(
        "/govern/operations/changes",
        json={
            "title": "raise concurrency",
            "change_type": "config",
            "requested_by": "me",
            "scope_use_case_id": _UC,
        },
    )
    sla = client.post(
        "/govern/operations/sla",
        json={
            "name": "kyc availability",
            "metric_type": "availability",
            "target_value": 99.9,
            "scope_use_case_id": _UC,
        },
    )

    assert change.status_code == 201, change.text
    assert sla.status_code == 201, sla.text
    assert change.json()["scope_use_case_id"] == _UC
    assert sla.json()["scope_use_case_id"] == _UC
    assert _put_of(table, "CHANGE")["scope_use_case_id"] == _UC
    assert _put_of(table, "SLA")["scope_use_case_id"] == _UC


#: The read routes that are allowed to accept a scope filter, and the response model each
#: one must answer with. SUPERSEDES the Phase 0 form of this gate, which asserted that NO
#: route carried a scope query param at all; see the test below for why it was replaced
#: rather than deleted.
_SCOPE_FILTERED_READ_ROUTES = {
    "/govern/operations/incidents": "IncidentsListScopedResponse",
    "/govern/operations/sla": "SLAListScopedResponse",
    "/govern/operations/changes": "ChangesListScopedResponse",
}


def test_only_the_three_coverage_publishing_reads_carry_a_scope_filter(monkeypatch):
    """A scope query param is allowed ONLY on a route that publishes its own coverage.

    THIS GATE USED TO BE ITS OWN INVERSE, and the supersession is the point.
    Phase 0 asserted `offenders == []` - no route may carry a scope query param - with the
    reason: "A scope query param shipped now would read off a sparse index holding 0 of the
    16 existing rows and answer 'no incidents' with a 200 - the exact overclaim Phase 1 has
    to solve properly, with the unattributed remainder published alongside."

    Phase 1 has now shipped the filter, and it did the thing that sentence demanded: it does
    NOT read a sparse index (none exists on this table - see the preamble above
    `scope_filter_id` in the service, quoting infrastructure/modules/dynamodb/main.tf), and
    every filtered response publishes the unattributed remainder in a `scope_filter` block.
    So the condition has been met, and a gate that still said "no route may have one" would
    be pinning a phase boundary that has moved.

    Deleting it was the wrong move though: its real content is the PRECONDITION, not the
    prohibition. Kept, inverted, and tightened - a FOURTH route gaining a scope filter, or
    any of these three being narrowed back to a response model that cannot carry
    `scope_filter`, both fail here. The second half is the one that matters: FastAPI
    silently drops a field the declared response_model does not have, so a narrowed
    response_model would serve a filtered 200 with the honesty half missing and no error
    anywhere. The behavioural coverage lives in
    tests/test_govern_operations_scope_filter.py.
    """
    from api.routes import govern_operations as routes

    found: Dict[str, List[str]] = {}
    for route in routes.router.routes:
        dependant = getattr(route, "dependant", None)
        if dependant is None:
            continue
        for param in dependant.query_params:
            lowered = param.name.lower()
            if "scope" in lowered or "use_case" in lowered:
                found.setdefault(route.path, []).append(param.name)

    assert {path: sorted(names) for path, names in found.items()} == {
        path: ["scope_use_case_id"] for path in _SCOPE_FILTERED_READ_ROUTES
    }, f"unexpected scope query params: {found}"

    for route in routes.router.routes:
        expected = _SCOPE_FILTERED_READ_ROUTES.get(getattr(route, "path", ""))
        if expected is None or "GET" not in (getattr(route, "methods", set()) or set()):
            continue
        model = getattr(route, "response_model", None)
        assert model is not None and model.__name__ == expected, (
            f"{route.path} answers with {getattr(model, '__name__', model)!r}, not "
            f"{expected!r}"
        )
        assert "scope_filter" in model.model_fields, (
            f"{model.__name__} cannot carry the coverage block, so a filtered response "
            f"from {route.path} would publish a count with no denominator"
        )

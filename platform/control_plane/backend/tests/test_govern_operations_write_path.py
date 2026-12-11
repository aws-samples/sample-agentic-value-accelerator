"""The Operations WRITE path: what a POST/PATCH records, and what it invalidates.

Every assertion here corresponds to a defect that actually shipped in
govern_operations_service.py / govern_operations.py. They are grouped by the defect
rather than by the method, because several of them are the same mistake made twice.

  1. `if i.resolved_at and i.ttr_minutes` at two sites (~:1172, ~:2663), plus
     `round(mttr, 1) if mttr` at ~:1203. All three are truthiness tests on a quantity
     whose measured value can be 0.0, so an incident resolved inside the same minute it
     was detected DISAPPEARED from the MTTR population - and if it was the only resolved
     incident, MTTR reported "not measured" for something that was measured. The failure
     is silent and it moves the number in the flattering direction: dropping the fastest
     resolution raises the mean. Measured-ness is `is not None`, never truthiness.

  2. `Incident.ttd_minutes` had NO writer anywhere, which is the sole reason
     `OperationsMetricsSummary.mttd_minutes` could never be non-null. The fix populates it
     from an externally supplied `detected_at` - and must NOT substitute `created_at`,
     because created_at is when the API call arrived, so ttd would be ~0 by construction:
     a fabricated perfect detection time.

  3. A change record could be created but never moved. `ChangeStatus.ROLLED_BACK` was
     unreachable through the API, so `cfr_pct` - which counts rolled-back changes - was
     structurally pinned at 0.0 or None. A change-failure rate that can only ever read
     "perfect" is worse than no change-failure rate.

  4. `SLAListResponse.total` counts rows the caller can trust (SLAs that EVALUATED).
     With 2 targets defined and 0 evaluable, every field in the response read 0, so a
     reader could not tell "nobody defined an SLA" from "two SLAs are defined and neither
     is being measured". Those demand opposite actions. Hence `targets_defined`.

  5. `_compute_sla_compliance` returned None for every metric_type. Latency IS measurable
     today from `AWS/Bedrock-AgentCore`, and the test below also pins the dimension
     filter: that namespace publishes each runtime metric under BOTH
     `Name|Operation|Resource` and `ComputeType|Name|Operation|Resource`, both carrying
     `Name`, so querying both double-counts. That exact bug was just fixed in
     govern_agentcore_service.py (measured: 73 invocations shipped against a true 44) and
     must not be reintroduced here. A target whose agents returned no datapoints stays
     None - a missing measurement is never COMPLIANT.

  6. Only `create_sla` invalidated `ops:metrics:summary:<table>`. create_incident,
     update_incident, add_timeline_event and create_change each dropped their own prefix
     and left the metrics summary stale for its full 300s TTL. That is what made demo
     seeding look broken: the incident appeared in the incidents list immediately and the
     MTTR tile beside it kept reading "not measured" for five minutes.

Faked by hand, following tests/test_govern_operations_store_provenance.py - this repo
uses neither moto nor responses.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core import ttl_cache
from core.ttl_cache import clear_all, get_or_load
from models.govern_operations import (
    ActiveAlertsResponse,
    ChangeRecordCreate,
    ChangeStatus,
    FleetStatusResponse,
    FleetStatusSummary,
    IncidentCreate,
    IncidentStatus,
    IncidentUpdate,
    SLACompliance,
    SLAStatus,
    SLATarget,
    SLATargetCreate,
)
from services.govern_operations_service import GovernOperationsService

_TABLE = "ops-write-table"


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    """The TTL cache is module-level and keyed on table_name, so without this two tests
    using the same fake table name read each other's results - and every invalidation
    assertion below would pass or fail depending on test order."""
    clear_all()
    yield
    clear_all()


# ===========================================================================
# Fakes
# ===========================================================================


class FakeTable:
    """A Table that accepts put_item and serves it back from query.

    Honours `Limit` / `ExclusiveStartKey` / `ScanIndexForward` the way DynamoDB does,
    including setting `LastEvaluatedKey` whenever it stopped on `Limit`. The write path
    needs read-back because almost every assertion here is "write, then read what a
    reader would see" - a write-only fake would let a lost write pass.
    """

    def __init__(self, rows: Optional[List[dict]] = None):
        self.rows: List[dict] = list(rows or [])
        self.puts: List[dict] = []

    # --- writes ----------------------------------------------------------
    def put_item(self, Item: dict):  # noqa: N803 - boto3's own parameter name
        self.puts.append(Item)
        # A put on an existing (pk, sk) REPLACES it. Appending instead would let a status
        # transition read back as two rows, one of them the pre-transition copy.
        key = (Item.get("pk"), Item.get("sk"))
        self.rows = [r for r in self.rows if (r.get("pk"), r.get("sk")) != key]
        self.rows.append(Item)
        return {}

    # --- reads -----------------------------------------------------------
    def _partition(self, pk: str) -> List[dict]:
        rows = [r for r in self.rows if r.get("pk") == pk]
        # The service always queries ScanIndexForward=False, so newest sort key first.
        return sorted(rows, key=lambda r: str(r.get("sk", "")), reverse=True)

    def query(self, **kwargs) -> Dict[str, Any]:
        # The service builds KeyConditionExpression from boto3's Key() helper; the
        # partition it names is recoverable from the expression's own operand rather than
        # re-parsed out of a string.
        pk = _pk_of(kwargs["KeyConditionExpression"])
        rows = self._partition(pk)
        limit = kwargs["Limit"]
        start = kwargs.get("ExclusiveStartKey", {}).get("i", 0)
        page = rows[start : start + limit]
        resp: Dict[str, Any] = {"Items": page}
        if page and len(page) == limit:
            resp["LastEvaluatedKey"] = {"i": start + len(page)}
        return resp

    def get_item(self, Key: dict):  # noqa: N803
        for r in self.rows:
            if r.get("pk") == Key.get("pk") and r.get("sk") == Key.get("sk"):
                return {"Item": r}
        return {}


def _pk_of(condition) -> str:
    """Pull the partition-key value out of a boto3 Key("pk").eq(...) condition.

    Also handles the `& Key("sk").begins_with(...)` form _query_read builds when a sort-key
    prefix is passed, by walking the operand tree rather than assuming a shape.
    """
    # An And node's `_values` are conditions; a Key comparison's are (Key, value). Only the
    # node whose key is named "pk" is read - a begins_with on "sk" contributes a string
    # operand too, so matching on "first string found" would pick up the sort-key prefix.
    def walk(node):
        vals = getattr(node, "_values", None)
        if vals is None:
            return None
        name = getattr(vals[0], "name", None)
        if name == "pk":
            return vals[1]
        for v in vals:
            found = walk(v)
            if found is not None:
                return found
        return None

    pk = walk(condition)
    assert pk is not None, "could not recover the partition key from the query condition"
    return pk


class FakeCloudWatch:
    """CloudWatch stand-in for the latency-SLA path.

    Answers both the discovery call (`list_metrics`, paginated or not) and both shapes a
    metric read can take (`get_metric_data` and `get_metric_statistics`), recording the
    dimension NAME SET of every series actually asked about. That recording is the point:
    the assertion this fake exists to support is "no query carried ComputeType", and that
    is a property of what was asked, not of what came back.
    """

    def __init__(self, series: List[Dict[str, str]], datapoints: bool = True):
        self.series = series
        self.datapoints = datapoints
        self.queried_dimensions: List[frozenset] = []
        self.calls: List[str] = []

    # --- discovery -------------------------------------------------------
    def _page(self, **kwargs) -> Dict[str, Any]:
        return {
            "Metrics": [
                {
                    "Namespace": kwargs.get("Namespace", "AWS/Bedrock-AgentCore"),
                    "MetricName": kwargs.get("MetricName", "Latency"),
                    "Dimensions": [{"Name": k, "Value": v} for k, v in dims.items()],
                }
                for dims in self.series
            ]
        }

    def list_metrics(self, **kwargs):
        self.calls.append("list_metrics")
        return self._page(**kwargs)

    def get_paginator(self, name: str):
        assert name == "list_metrics", f"unexpected paginator {name!r}"
        outer = self

        class _Paginator:
            def paginate(self, **kwargs):
                outer.calls.append("list_metrics")
                yield outer._page(**kwargs)

        return _Paginator()

    # --- metric reads ----------------------------------------------------
    def _record(self, dimensions: List[dict]) -> None:
        self.queried_dimensions.append(frozenset(d["Name"] for d in dimensions))

    def get_metric_data(self, **kwargs):
        self.calls.append("get_metric_data")
        results = []
        for q in kwargs.get("MetricDataQueries", []):
            stat = q.get("MetricStat", {})
            self._record(stat.get("Metric", {}).get("Dimensions", []))
            results.append(
                {
                    "Id": q.get("Id", "q0"),
                    "Label": "Latency",
                    "Values": [1450.0, 1600.0] if self.datapoints else [],
                    "Timestamps": (
                        [datetime.utcnow() - timedelta(hours=2), datetime.utcnow()]
                        if self.datapoints
                        else []
                    ),
                }
            )
        return {"MetricDataResults": results}

    def get_metric_statistics(self, **kwargs):
        self.calls.append("get_metric_statistics")
        self._record(kwargs.get("Dimensions", []))
        if not self.datapoints:
            return {"Datapoints": []}
        return {
            "Datapoints": [
                {
                    "Timestamp": datetime.utcnow() - timedelta(hours=1),
                    "p99": 1450.0,
                    "p50": 900.0,
                    "Average": 1100.0,
                    "Maximum": 1600.0,
                    "Minimum": 800.0,
                    "Sum": 2200.0,
                    "SampleCount": 2.0,
                }
            ]
        }


def _svc(monkeypatch, table: FakeTable, table_name: str = _TABLE) -> GovernOperationsService:
    svc = GovernOperationsService(
        table_name=table_name, region="us-east-2", govern_region="us-east-1"
    )
    monkeypatch.setattr(svc, "_get_table", lambda: table)
    return svc


def _client(monkeypatch, svc: GovernOperationsService) -> TestClient:
    """A TestClient over just the operations router, bound to `svc`.

    The router holds its service in a module-level `_svc` singleton, so replacing that is
    the whole injection.

    AUTHORIZATION IS STATED HERE, NOT INHERITED. This fixture used to say "auth is the
    process default (dev bypass grants ADMIN with no Authorization header)". That default
    was `USE_DEV_AUTH`'s Field default of True, and it was removed on 2026-10-28 because a
    deployment that merely FORGOT the variable served an unauthenticated admin API. The
    moment it flipped, 36 cases in this file returned 401 and read as feature failures.

    `core.rbac._extract_role` is the single function `require_role`'s checker consults, and
    `require_role` looks it up as a module global at call time, so patching it sits BELOW
    the dev bypass, the Cognito JWKS path and the `x-user-role` header. These cases
    therefore hold regardless of `USE_DEV_AUTH`, `ENVIRONMENT`, `DEBUG` or a token - which
    is the property that was missing, not the grant itself. Same pattern and same reason as
    `_as_role` in tests/test_govern_agent_killswitch_routes.py.

    `monkeypatch.setattr` without `raising=False` is deliberate: a rename of
    `_extract_role` breaks this loudly instead of silently falling back to whatever the
    ambient auth configuration grants.

    WHAT THIS DOES NOT COVER, said plainly: nothing here asserts which role each route
    requires. It did not before either - the bypass granted ADMIN unconditionally - so no
    coverage is lost, but a route whose requirement was LOWERED would still pass, because
    an ADMIN caller clears every bar. `api/routes/govern_operations.py` declares 25 VIEWER,
    10 OPERATOR and 2 ADMIN gates, and none of those 37 choices is pinned by a test in this
    file. The equivalent coverage for the kill-switch router - a role test per endpoint,
    driving `_extract_role` directly - lives in test_govern_agent_killswitch_routes.py.

    ADMIN rather than the minimum each route declares, for one reason: it is byte-identical
    to what the dev bypass supplied, so these 36 cases assert exactly what they asserted
    before, and this change cannot be the thing that altered one of them. Mutation-proven
    both ways: with this grant lowered to VIEWER, exactly the same 36 cases go red (403)
    that were red at 401 before the fix - so `require_role` is genuinely consulted below
    this patch, and the fixture states a role rather than removing the gate.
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
# Row builders
# ===========================================================================


def _incident_row(
    idx: int,
    *,
    ttr_minutes: Optional[float] = None,
    resolved: bool = False,
    ttd_minutes: Optional[float] = None,
) -> dict:
    created = datetime.utcnow() - timedelta(days=1, minutes=idx)
    body: Dict[str, Any] = {
        "id": f"inc-{idx}",
        "title": f"incident {idx}",
        "severity": "sev3",
        "status": "resolved" if resolved else "open",
        "created_at": created.isoformat(),
        "updated_at": created.isoformat(),
        "detected_at": created.isoformat(),
        "ttr_minutes": ttr_minutes,
        "ttd_minutes": ttd_minutes,
    }
    if resolved:
        body["resolved_at"] = (created + timedelta(minutes=ttr_minutes or 0.0)).isoformat()
    return {
        "pk": "INCIDENT",
        "sk": f"{created.isoformat()}#inc-{idx}",
        "id": f"inc-{idx}",
        "data": json.dumps(body),
    }


def _change_row(change_id: str, status: str) -> dict:
    requested = datetime.utcnow() - timedelta(hours=3)
    return {
        "pk": "CHANGE",
        "sk": f"{requested.isoformat()}#{change_id}",
        "id": change_id,
        "data": json.dumps(
            {
                "id": change_id,
                "title": f"change {change_id}",
                "change_type": "deployment",
                "status": status,
                "risk_level": "low",
                "requested_by": "tester",
                "requested_at": requested.isoformat(),
                "notes": "",
            }
        ),
    }


def _sla_row(sla: SLATarget) -> dict:
    return {
        "pk": "SLA",
        "sk": sla.id,
        "id": sla.id,
        "data": json.dumps(sla.model_dump(mode="json")),
    }


def _stub_non_store_inputs(monkeypatch, svc: GovernOperationsService) -> None:
    """Pin the two non-DynamoDB inputs to _compute_metrics_summary.

    It also reads CloudWatch alarms and the Bedrock/AgentCore fleet. Neither is under test
    in this file and both would reach for real boto3 clients, so they answer as reachable
    and empty. Fleet health stays None (unmeasured), which is the current real state and
    keeps fleet_health_pct out of these assertions.
    """
    monkeypatch.setattr(
        svc,
        "get_active_alerts",
        lambda: ActiveAlertsResponse(alerts=[], total=0, live=True, source="cloudwatch"),
    )
    monkeypatch.setattr(
        svc,
        "_fetch_fleet_status",
        lambda: FleetStatusResponse(
            summary=FleetStatusSummary(), live=True, source="aggregation"
        ),
    )


# ===========================================================================
# 1. A measured ttr of 0.0 is measured
# ===========================================================================


def test_an_instantly_resolved_incident_counts_as_zero_not_as_absent(monkeypatch):
    """The defect: `if i.resolved_at and i.ttr_minutes` drops ttr_minutes == 0.0.

    Two resolved incidents, 0.0 and 10.0 minutes. The honest mean is 5.0. The truthiness
    filter drops the 0.0 and reports 10.0 - double the truth, and in the direction that
    makes the team look slower, while the same bug in the single-incident case below makes
    it look unmeasured. An unresolved incident must still stay out of the population.
    """
    table = FakeTable(
        rows=[
            _incident_row(1, ttr_minutes=0.0, resolved=True),
            _incident_row(2, ttr_minutes=10.0, resolved=True),
            _incident_row(3),  # still open: no resolved_at, no ttr
        ]
    )
    svc = _svc(monkeypatch, table)

    resp = svc.list_incidents(days=365)

    assert resp.total == 3
    assert resp.mttr_minutes == 5.0, (
        "a measured ttr_minutes of 0.0 must participate in the mean; 10.0 here means the "
        "truthiness filter dropped it"
    )


def test_a_lone_zero_minute_resolution_is_not_reported_as_unmeasured(monkeypatch):
    """The sharper half of the same bug, and the one with two places to go wrong.

    With 0.0 as the only resolved incident, the filter drops it AND
    `round(mttr, 1) if mttr` at the response site would turn a surviving 0.0 into None.
    Either one on its own reports "MTTR not measured" for an incident that was measured,
    so both have to be `is not None`.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[_incident_row(1, ttr_minutes=0.0, resolved=True)]))

    resp = svc.list_incidents(days=365)

    assert resp.mttr_minutes is not None, "0.0 is a measurement, not an absence"
    assert resp.mttr_minutes == 0.0


def test_an_unresolved_incident_alone_leaves_mttr_unmeasured(monkeypatch):
    """The negative case. Fixing the truthiness test must not turn "nothing resolved" into
    a confident 0-minute MTTR - that is the failure the Optional field exists to prevent."""
    svc = _svc(monkeypatch, FakeTable(rows=[_incident_row(1)]))

    resp = svc.list_incidents(days=365)

    assert resp.total == 1
    assert resp.mttr_minutes is None


def test_the_metrics_summary_counts_a_zero_minute_resolution_too(monkeypatch):
    """The second copy of the filter, at ~:2663 in _compute_metrics_summary. The two sites
    had to be fixed together: the incidents list and the MTTR tile read the same rows, so
    fixing one would have left them disagreeing about the same incident."""
    table = FakeTable(
        rows=[
            _incident_row(1, ttr_minutes=0.0, resolved=True),
            _incident_row(2, ttr_minutes=10.0, resolved=True),
        ]
    )
    svc = _svc(monkeypatch, table)
    _stub_non_store_inputs(monkeypatch, svc)

    summary = svc.get_metrics_summary().summary

    assert summary.mttr_minutes == 5.0


# ===========================================================================
# 2. ttd_minutes gets a writer, and only when an onset was actually supplied
# ===========================================================================


def test_a_supplied_onset_produces_a_detection_latency(monkeypatch):
    """`detected_at` is the external onset - when the condition STARTED. ttd_minutes is
    the gap from there to when the record was filed, and it had no writer at all, which is
    why mttd_minutes could never be non-null."""
    svc = _svc(monkeypatch, FakeTable())
    onset = datetime.utcnow() - timedelta(minutes=12)

    incident = svc.create_incident(IncidentCreate(title="latency spike", detected_at=onset))

    assert incident.detected_at is not None
    assert incident.ttd_minutes is not None, "a supplied onset must produce a ttd"
    assert 11.0 <= incident.ttd_minutes <= 14.0, (
        f"ttd should be ~12 minutes (created_at - detected_at), got {incident.ttd_minutes}"
    )


def test_no_onset_leaves_detection_latency_null_rather_than_zero(monkeypatch):
    """The trap. `detected_at` is stamped with utcnow() when nothing is supplied, so
    `created_at - detected_at` is ~0 by construction - a fabricated INSTANT detection for
    a condition nobody observed the start of. None is the only honest value."""
    svc = _svc(monkeypatch, FakeTable())

    incident = svc.create_incident(IncidentCreate(title="filed by hand"))

    assert incident.ttd_minutes is None, (
        "created_at must never stand in for an onset - a ~0 ttd here is invented"
    )


def test_the_timestamp_source_says_whether_the_onset_was_observed(monkeypatch):
    """`timestamp_source` exists so an MTTR can never be presented as measured when it is
    really the wall-clock gap between two API calls. A stamped onset is not evidence."""
    svc = _svc(monkeypatch, FakeTable())

    stamped = svc.create_incident(IncidentCreate(title="no onset"))
    supplied = svc.create_incident(
        IncidentCreate(title="alarm onset", detected_at=datetime.utcnow() - timedelta(minutes=5))
    )

    assert stamped.timestamp_source == "stamped"
    assert supplied.timestamp_source in ("observed", "asserted"), (
        "a supplied onset is either observed (external system) or asserted (operator), "
        "never 'stamped'"
    )


# ===========================================================================
# 3. mttd_minutes on the summary becomes reachable
# ===========================================================================


def test_mttd_is_null_while_no_incident_carries_a_detection_latency(monkeypatch):
    """Where the field started: always None, because nothing wrote ttd_minutes."""
    svc = _svc(monkeypatch, FakeTable(rows=[_incident_row(1), _incident_row(2)]))
    _stub_non_store_inputs(monkeypatch, svc)

    summary = svc.get_metrics_summary().summary

    assert summary.mttd_minutes is None


def test_mttd_becomes_measured_once_one_incident_carries_a_detection_latency(monkeypatch):
    """The whole point of giving ttd_minutes a writer: the derived mean has to be able to
    leave None. A metric that is structurally incapable of ever being populated is not a
    metric, and the dashboard rendered it beside real ones."""
    table = FakeTable(
        rows=[
            _incident_row(1, ttd_minutes=8.0),
            _incident_row(2),  # no onset recorded: must not be averaged in as 0
        ]
    )
    svc = _svc(monkeypatch, table)
    _stub_non_store_inputs(monkeypatch, svc)

    summary = svc.get_metrics_summary().summary

    assert summary.mttd_minutes == 8.0, (
        "the mean must be over incidents that carry a ttd only; 4.0 would mean the "
        "incident with no onset was counted as a zero"
    )


# ===========================================================================
# 4. Change status transitions
# ===========================================================================

_LEGAL = [
    ("pending", "approved"),
    ("pending", "rejected"),
    ("approved", "deployed"),
    ("approved", "rejected"),
    ("deployed", "rolled_back"),
]

# Every ordered pair that is NOT in _LEGAL, including self-transitions and every move out
# of a terminal state. Enumerated rather than hand-picked so a transition added to the
# service without being added to _LEGAL fails here instead of shipping unnoticed.
_ILLEGAL = [
    (a.value, b.value)
    for a in ChangeStatus
    for b in ChangeStatus
    if (a.value, b.value) not in _LEGAL
]


@pytest.mark.parametrize("start,target", _LEGAL)
def test_a_legal_transition_is_accepted(monkeypatch, start, target):
    table = FakeTable(rows=[_change_row("chg-1", start)])
    svc = _svc(monkeypatch, table)
    client = _client(monkeypatch, svc)

    resp = client.patch(
        "/govern/operations/changes/chg-1",
        json={"status": target, "reason": "change advisory board decision"},
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["status"] == target


@pytest.mark.parametrize("start,target", _ILLEGAL)
def test_an_illegal_transition_is_refused_and_names_both_states(monkeypatch, start, target):
    """409, and the body has to name BOTH statuses.

    "Invalid transition" alone is unactionable: the caller sent the target it wanted and
    does not know what the record currently holds, which is usually the entire cause (a
    stale UI, or two operators acting at once).
    """
    table = FakeTable(rows=[_change_row("chg-1", start)])
    svc = _svc(monkeypatch, table)
    client = _client(monkeypatch, svc)

    resp = client.patch(
        "/govern/operations/changes/chg-1",
        json={"status": target, "reason": "attempted anyway"},
    )

    assert resp.status_code == 409, f"{start} -> {target} should be refused: {resp.text}"
    body = resp.text.lower()
    assert start in body, f"the refusal must name the current status ({start}): {resp.text}"
    assert target in body, f"the refusal must name the attempted status ({target}): {resp.text}"


def test_an_unknown_change_is_a_not_found_rather_than_a_conflict(monkeypatch):
    """404 and 409 mean different things to a caller: retry with the right id, versus
    re-read the record. Collapsing them sends the caller looking in the wrong place."""
    svc = _svc(monkeypatch, FakeTable(rows=[_change_row("chg-1", "pending")]))
    client = _client(monkeypatch, svc)

    resp = client.patch(
        "/govern/operations/changes/chg-nope",
        json={"status": "approved", "reason": "n/a"},
    )

    assert resp.status_code == 404, resp.text


@pytest.mark.parametrize("target", ["rejected", "rolled_back"])
def test_a_rejection_or_rollback_without_a_reason_is_refused(monkeypatch, target):
    """These two are the entries an auditor reads first, and an unexplained one is the
    least useful record the system can hold. The approve/deploy path does not need a
    reason; these two do."""
    start = "pending" if target == "rejected" else "deployed"
    svc = _svc(monkeypatch, FakeTable(rows=[_change_row("chg-1", start)]))
    client = _client(monkeypatch, svc)

    resp = client.patch(
        "/govern/operations/changes/chg-1", json={"status": target, "reason": ""}
    )

    assert resp.status_code in (400, 409, 422), (
        f"an unexplained {target} must be refused, got {resp.status_code}: {resp.text}"
    )


def test_a_rejection_or_rollback_reason_is_not_satisfied_by_whitespace(monkeypatch):
    """`reason.strip()`, not `if reason`. A single space passes a truthiness check and
    records nothing, which is the same audit hole with one more keystroke."""
    svc = _svc(monkeypatch, FakeTable(rows=[_change_row("chg-1", "pending")]))
    client = _client(monkeypatch, svc)

    resp = client.patch(
        "/govern/operations/changes/chg-1", json={"status": "rejected", "reason": "   "}
    )

    assert resp.status_code in (400, 409, 422), resp.text


def test_the_transition_appends_an_audit_line_naming_actor_and_reason(monkeypatch):
    """The transition itself is not the record; the audit line is. It has to carry all
    four facts, because `status` alone cannot answer "who, from what, and why"."""
    svc = _svc(monkeypatch, FakeTable(rows=[_change_row("chg-1", "approved")]))
    client = _client(monkeypatch, svc)

    resp = client.patch(
        "/govern/operations/changes/chg-1",
        json={"status": "deployed", "reason": "CAB approved window 02:00Z"},
        headers={"x-user-email": "ops@example.com"},
    )

    assert resp.status_code == 200, resp.text
    notes = resp.json()["notes"]
    assert "ops@example.com" in notes, f"the actor must be named: {notes!r}"
    assert "approved" in notes and "deployed" in notes, f"both statuses: {notes!r}"
    assert "CAB approved window 02:00Z" in notes, f"the reason must survive: {notes!r}"


def test_the_actor_falls_back_to_unknown_rather_than_being_dropped(monkeypatch):
    """A header-less server-to-server caller still produces an audit line. Attribution
    that silently disappears is worse than one that says "unknown"."""
    svc = _svc(monkeypatch, FakeTable(rows=[_change_row("chg-1", "pending")]))
    client = _client(monkeypatch, svc)

    resp = client.patch(
        "/govern/operations/changes/chg-1",
        json={"status": "rejected", "reason": "superseded"},
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["notes"].strip(), "an audit line is mandatory, even with no actor"


def test_the_existing_notes_are_kept_not_overwritten(monkeypatch):
    """Appending, per the contract. Overwriting would erase the request's own context at
    exactly the moment somebody is asking what happened to it."""
    row = _change_row("chg-1", "pending")
    body = json.loads(row["data"])
    body["notes"] = "original request context"
    row["data"] = json.dumps(body)
    svc = _svc(monkeypatch, FakeTable(rows=[row]))
    client = _client(monkeypatch, svc)

    resp = client.patch(
        "/govern/operations/changes/chg-1", json={"status": "approved", "reason": "ok"}
    )

    assert resp.status_code == 200, resp.text
    assert "original request context" in resp.json()["notes"]


def test_a_rolled_back_change_makes_the_change_failure_rate_non_zero(monkeypatch):
    """The metric that was structurally unreachable.

    ROLLED_BACK could not be reached through the API at all, so `cfr_pct` counted
    rolled-back changes out of a population that could never contain one: it was pinned at
    0.0 (or None) whatever happened in production. A change-failure rate capable of only
    ever reading "perfect" is not a measurement, and it sat on the dashboard next to ones
    that were.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[_change_row("chg-1", "deployed")]))
    _stub_non_store_inputs(monkeypatch, svc)
    client = _client(monkeypatch, svc)

    before = svc.get_metrics_summary().summary
    assert before.cfr_pct == 0.0, (
        "one deployed change, none rolled back, is a genuine measured 0% failure rate"
    )

    resp = client.patch(
        "/govern/operations/changes/chg-1",
        json={"status": "rolled_back", "reason": "p99 latency regression"},
    )
    assert resp.status_code == 200, resp.text

    after = svc.get_metrics_summary().summary
    assert after.cfr_pct == 100.0, (
        "the sole tracked change was rolled back, so the failure rate is 100% - a "
        "still-zero value means either the transition or the invalidation was lost"
    )


# ===========================================================================
# 5. Timestamp validation
# ===========================================================================


def test_an_onset_in_the_future_is_refused():
    """A future onset makes ttd_minutes negative, which no consumer checks for, and it
    would pull an MTTD mean downward without ever looking wrong on its own."""
    with pytest.raises(ValidationError):
        IncidentCreate(title="from the future", detected_at=datetime.utcnow() + timedelta(hours=1))


def test_an_onset_older_than_ninety_days_is_refused():
    """The fat-finger guard: a mistyped year produces a plausible-looking timestamp and a
    ttd measured in years, which silently destroys every mean it enters."""
    with pytest.raises(ValidationError):
        IncidentCreate(title="typo", detected_at=datetime.utcnow() - timedelta(days=91))


def test_a_recent_onset_is_accepted():
    """The negative case - the validator must not refuse the ordinary alarm onset, which
    is the entire reason the field exists."""
    onset = datetime.utcnow() - timedelta(minutes=30)
    assert IncidentCreate(title="alarm", detected_at=onset).detected_at == onset


def test_a_resolution_in_the_future_is_refused():
    """resolved_at drives ttr_minutes. A future one inflates it without bound."""
    with pytest.raises(ValidationError):
        IncidentUpdate(resolved_at=datetime.utcnow() + timedelta(hours=1))


def test_a_resolution_earlier_than_the_onset_is_refused(monkeypatch):
    """A negative TTR, and the one bound a field validator cannot enforce.

    The comparison needs the STORED incident's onset, which a pydantic validator never
    sees, so it is made by the PATCH route - which is therefore where it has to be tested.
    Left unchecked it does not look like bad input: a negative duration averaged into MTTR
    silently pulls the presented mean below anything any incident actually took.
    """
    svc = _svc(monkeypatch, FakeTable())
    client = _client(monkeypatch, svc)
    onset = datetime.utcnow() - timedelta(hours=2)

    created = client.post(
        "/govern/operations/incidents",
        json={"title": "ordering", "detected_at": onset.isoformat()},
    )
    assert created.status_code == 201, created.text
    incident_id = created.json()["id"]

    resp = client.patch(
        f"/govern/operations/incidents/{incident_id}",
        json={
            "status": "resolved",
            "resolved_at": (onset - timedelta(minutes=30)).isoformat(),
        },
    )

    assert resp.status_code == 422, resp.text
    assert "detected_at" in resp.text, (
        f"the refusal must name which baseline it compared against: {resp.text}"
    )


def test_a_resolution_after_the_onset_is_accepted_and_measures_the_gap(monkeypatch):
    """The negative case, and the reason the field exists: ttr_minutes has to measure the
    incident, not the gap between two of our own API calls."""
    svc = _svc(monkeypatch, FakeTable())
    client = _client(monkeypatch, svc)
    onset = datetime.utcnow() - timedelta(hours=3)

    created = client.post(
        "/govern/operations/incidents",
        json={"title": "resolved overnight", "detected_at": onset.isoformat()},
    )
    assert created.status_code == 201, created.text

    resp = client.patch(
        f"/govern/operations/incidents/{created.json()['id']}",
        json={
            "status": "resolved",
            "resolved_at": (onset + timedelta(minutes=45)).isoformat(),
        },
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["ttr_minutes"] == pytest.approx(45.0, abs=0.5), (
        "ttr must be measured from the supplied resolution time, not from when the "
        f"PATCH arrived: {resp.json()['ttr_minutes']}"
    )


# ===========================================================================
# 6. targets_defined
# ===========================================================================


def test_defined_but_unevaluable_sla_targets_are_still_counted(monkeypatch):
    """`total` counts SLAs the caller can trust, so with 2 targets defined and neither
    measurable it read 0 - byte-identical to "nobody has defined an SLA". Those two states
    demand opposite actions: connect a measurement pipeline, versus define an SLA.
    """
    targets = [
        SLATarget(
            name="fleet availability",
            metric_type="availability",
            target_value=99.9,
            target_unit="percent",
        ),
        SLATarget(
            name="error rate", metric_type="error_rate", target_value=1.0, target_unit="percent"
        ),
    ]
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(t) for t in targets]))

    resp = svc.list_slas()

    assert resp.total == 0, "neither target is evaluable, so no row is trustworthy"
    assert resp.targets_defined == 2, (
        "the reader has to be able to see that two SLAs exist and neither is measured"
    )
    assert resp.overall_compliance_pct is None


def test_no_targets_at_all_reports_zero_defined(monkeypatch):
    """The negative case, and the state the field has to be able to distinguish from the
    one above."""
    svc = _svc(monkeypatch, FakeTable())

    resp = svc.list_slas()

    assert resp.total == 0
    assert resp.targets_defined == 0


def test_a_newly_created_target_is_counted(monkeypatch):
    """create_sla invalidates the SLA list, so the count must move on the next read rather
    than after the 300s TTL."""
    svc = _svc(monkeypatch, FakeTable())
    assert svc.list_slas().targets_defined == 0

    svc.create_sla(
        SLATargetCreate(
            name="availability", metric_type="availability", target_value=99.5,
            target_unit="percent",
        )
    )

    assert svc.list_slas().targets_defined == 1


# ===========================================================================
# 7. Latency SLA evaluation, and the dimension set it must query
# ===========================================================================

# The narrow, per-runtime combo. `Name` is '<runtime>::DEFAULT' in this namespace; the
# bare form is published too so the test does not depend on which of the two the
# implementation matches an SLA's `agents` entry against.
_NARROW_SERIES = [
    {"Name": "rt-a::DEFAULT", "Operation": "InvokeAgentRuntime", "Resource": "rt-a"},
    {"Name": "rt-a", "Operation": "InvokeAgentRuntime", "Resource": "rt-a"},
]
# The wider twin. It ALSO carries `Name`, which is exactly why the old filter
# (`if "Name" not in dims: continue`) admitted both and double-counted.
_COMPUTETYPE_TWIN = [
    {
        "ComputeType": "Default",
        "Name": "rt-a::DEFAULT",
        "Operation": "InvokeAgentRuntime",
        "Resource": "rt-a",
    }
]


def _latency_target() -> SLATarget:
    return SLATarget(
        name="invocation latency",
        metric_type="latency",
        target_value=2000.0,
        target_unit="ms",
        measurement_window="daily",
        agents=["rt-a"],
    )


def _compliance(svc, sla):
    """The evaluation verdict for one SLA: an SLACompliance, or None when unmeasured.

    The REASON that accompanies a None does not ride this return value - it reaches the
    caller through the response note - so every reason assertion below goes through
    `list_slas().note`, which is the surface a reader actually sees.
    """
    return svc._compute_sla_compliance(sla)


def test_a_latency_sla_with_real_datapoints_evaluates_to_a_status(monkeypatch):
    """Latency was evaluatable the whole time - AWS/Bedrock-AgentCore publishes a real
    per-runtime Latency metric and this service already holds a cloudwatch client on
    govern_region - and _compute_sla_compliance returned None for it anyway."""
    sla = _latency_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCloudWatch(series=_NARROW_SERIES + _COMPUTETYPE_TWIN, datapoints=True)
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    compliance = _compliance(svc, sla)

    assert compliance is not None, "a latency SLA with datapoints must evaluate"
    assert compliance.status in (SLAStatus.COMPLIANT, SLAStatus.AT_RISK, SLAStatus.BREACHED)
    assert compliance.current_value > 0, "the value has to come from the datapoints"
    assert compliance.sla_id == sla.id


def test_the_latency_query_carries_only_the_narrow_dimension_set(monkeypatch):
    """The double-count guard.

    `Name|Operation|Resource` (29 series) and `ComputeType|Name|Operation|Resource` (16)
    both carry `Name`, so a filter of `"Name" in dims` admits both and the rollup adds the
    same runtime twice. Measured against live CloudWatch when that bug was fixed in
    govern_agentcore_service.py: 73 invocations shipped against a true 44. A latency
    percentile built the same way would be averaged over duplicated series.
    """
    sla = _latency_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCloudWatch(series=_NARROW_SERIES + _COMPUTETYPE_TWIN, datapoints=True)
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    _compliance(svc, sla)

    assert cw.queried_dimensions, "no CloudWatch metric read was issued at all"
    for dims in cw.queried_dimensions:
        assert "ComputeType" not in dims, (
            f"a query carried ComputeType ({sorted(dims)}) - that series is a twin of the "
            "narrow one and summing both double-counts"
        )
    assert frozenset({"Name", "Operation", "Resource"}) in cw.queried_dimensions, (
        "the per-runtime identity lives only on Name|Operation|Resource; "
        f"queried instead: {[sorted(d) for d in cw.queried_dimensions]}"
    )


def test_the_computetype_twin_alone_is_not_a_measurement(monkeypatch):
    """The sharpest form of the same guard, stated as behaviour rather than as a call shape.

    With the wider twin as the ONLY published series there is nothing the narrow filter can
    query, so the SLA must come back unmeasured. A service that evaluated it anyway is one
    that admits the twin - and would therefore also double-count whenever both are present,
    which is the normal case. Verified against the filter: 0 CloudWatch reads are issued.
    """
    sla = _latency_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCloudWatch(series=_COMPUTETYPE_TWIN, datapoints=True)
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    assert _compliance(svc, sla) is None
    assert cw.queried_dimensions == [], (
        f"the twin must not be queried at all, got {[sorted(d) for d in cw.queried_dimensions]}"
    )


def test_a_latency_sla_with_no_datapoints_stays_unmeasured(monkeypatch):
    """A missing measurement is never COMPLIANT. This is the whole honesty rule in one
    case: the SLA's agents emitted nothing, and the tempting arm - treat an empty series
    as 0ms, which clears every latency target - reports perfect latency for a runtime that
    was never invoked."""
    sla = _latency_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCloudWatch(series=_NARROW_SERIES, datapoints=False)
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    compliance = _compliance(svc, sla)

    assert compliance is None, "no datapoints means not measured"

    resp = svc.list_slas()
    assert resp.compliant_count == 0, "an unmeasured SLA must never be counted compliant"
    assert resp.total == 0, "it is omitted from `slas` rather than emitted with a stand-in"
    assert resp.targets_defined == 1
    assert resp.note and "invocation latency" in resp.note, (
        f"the reason must name the target that could not be evaluated: {resp.note!r}"
    )


def test_a_latency_sla_whose_agents_publish_nothing_stays_unmeasured(monkeypatch):
    """The other empty shape: CloudWatch knows of no series for these agents at all, so
    there is nothing even to query. Same verdict, and it must not fall through to a
    default."""
    sla = _latency_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCloudWatch(series=[], datapoints=True)
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    compliance = _compliance(svc, sla)

    assert compliance is None


def _create_req(agents, metric_type="latency", unit="ms", value=1000.0):
    return SLATargetCreate(
        name="t",
        metric_type=metric_type,
        target_value=value,
        target_unit=unit,
        agents=agents,
    )


def test_creating_an_sla_on_a_classic_bedrock_agent_is_refused_at_authoring_time(
    monkeypatch,
):
    """A target that could NEVER be evaluated must not be storable.

    `agents` was free-form and unchecked until 2026-11-23, so a target naming a classic
    Bedrock Agent was accepted, persisted, and then reported unevaluated forever -- and the
    operator found out by waiting for a compliance figure that was never coming. AWS
    dimensions Bedrock Agents' runtime metrics by Operation and Operation+ModelId with no
    agent identifier, so this is impossible for anyone, not unwired here.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[]))
    monkeypatch.setattr(
        svc,
        "_sla_known_agent_platforms",
        lambda: ({"soc-triage": "bedrock-agent", "rt-live": "agentcore-runtime"}, True),
    )

    with pytest.raises(ValueError) as caught:
        svc.create_sla(_create_req(["soc-triage"]))
    msg = str(caught.value)
    assert "classic Bedrock Agent" in msg, msg
    assert "Operation" in msg, f"the refusal must say WHY it is impossible: {msg!r}"
    assert "AgentCore runtime instead" in msg, (
        f"a refusal that does not say what to do instead is half a message: {msg!r}"
    )


def test_an_sla_naming_an_unknown_agent_is_allowed_because_authoring_precedes_deploying(
    monkeypatch,
):
    """The validation must not block legitimate work to prevent a typo.

    Authoring an SLA before the agent it governs exists is a real workflow, so a name that
    matches nothing is ALLOWED and surfaces later as an unevaluated target naming its own
    cause. Rejecting it would make this validation worse than the gap it closes -- and a
    typo surfaces in exactly the same place either way.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[]))
    monkeypatch.setattr(
        svc, "_sla_known_agent_platforms", lambda: ({"rt-live": "agentcore-runtime"}, True)
    )

    created = svc.create_sla(_create_req(["not-deployed-yet"]))
    assert created.agents == ["not-deployed-yet"]

    # And an existing AgentCore runtime with no series yet is likewise fine: a newly
    # governed runtime that has not been invoked is the normal state, not an error.
    assert svc.create_sla(_create_req(["rt-live"])).agents == ["rt-live"]


def test_a_failed_agent_inventory_read_does_not_block_creating_an_sla(monkeypatch):
    """An unproven classification must not deny a legitimate target.

    If the inventory lookup failed, no agent can be PROVEN to be a classic Bedrock Agent.
    Refusing on that basis would turn a transient list-call failure into a create outage,
    which is the same confident-wrong-answer shape the reason text guards against -- just
    pointed at the write path.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[]))
    monkeypatch.setattr(svc, "_sla_known_agent_platforms", lambda: ({}, False))

    created = svc.create_sla(_create_req(["soc-triage"]))
    assert created.agents == ["soc-triage"], (
        "a failed inventory read must not be treated as proof of the platform"
    )


def test_no_series_reason_separates_the_three_causes_that_look_identical(monkeypatch):
    """"No series" has three causes, and only one of them is the operator's to fix.

    THE TEXT THIS REPLACES ASSERTED ONE CAUSE FOR ALL THREE: "Only runtimes that have
    actually been invoked publish one, and the names must match the AgentCore runtime
    names". Measured 2026-11-23 against the demo account, that was wrong for the live
    [DEMO] SOC targets in both available ways at once -- the five agents they named were
    classic Bedrock Agents, AND they had been deleted -- so the surface told a reader to
    go invoke something that did not exist and could not have been measured if it had.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[]))
    monkeypatch.setattr(
        svc,
        "_sla_known_agent_platforms",
        lambda: (
            {
                "rt-live": "agentcore-runtime",
                "soc-triage": "bedrock-agent",
            },
            True,
        ),
    )

    # (c) AgentCore runtime, exists, no series -> invoking it is the fix.
    reason = svc._sla_no_series_reason({"rt-live"}, "a Latency series")
    assert "invoking it is what closes this" in reason, reason
    assert "cannot be measured per agent" not in reason

    # (b) Classic Bedrock Agent -> permanent, upstream, and NOT an invocation gap.
    reason = svc._sla_no_series_reason({"soc-triage"}, "a Latency series")
    assert "CLASSIC BEDROCK AGENT" in reason, reason
    assert "cannot be measured per agent" in reason, reason
    assert "Operation" in reason, (
        "the reason must name WHY it is impossible -- AWS dimensions these metrics by "
        f"Operation with no agent identifier: {reason!r}"
    )
    assert "invoking the agent does not help" in reason, (
        "the one thing an operator must not be sent to do is the thing the old text told "
        f"them to do: {reason!r}"
    )

    # (a) Matches nothing in the account -> deleted or mistyped.
    reason = svc._sla_no_series_reason({"ghost-agent"}, "a Latency series")
    assert "no agent in this account at all" in reason, reason
    assert "deleted or mistyped" in reason, reason

    # All three at once, each named -- a mixed target must not be reduced to one story.
    reason = svc._sla_no_series_reason(
        {"rt-live", "soc-triage", "ghost-agent"}, "a Latency series"
    )
    for name in ("rt-live", "soc-triage", "ghost-agent"):
        assert name in reason, f"{name} unnamed in a mixed reason: {reason!r}"


def test_a_failed_agent_inventory_read_is_not_reported_as_the_agent_not_existing(
    monkeypatch,
):
    """An empty map from a FAILED read must not classify every agent as nonexistent.

    This is the most misleading of the three verdicts: "matches no agent in this account"
    reads as a definitive negative an operator will act on by editing the target, when the
    truth is that the lookup broke. Same shape as the repo's standing rule that a DENIED
    read must not be counted as an absent resource.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[]))
    monkeypatch.setattr(svc, "_sla_known_agent_platforms", lambda: ({}, False))

    reason = svc._sla_no_series_reason({"rt-a"}, "a Latency series")
    assert "incomplete rather than negative" in reason, (
        f"a failed inventory read must say so: {reason!r}"
    )

    # And the complete case must NOT carry the caveat, or it is noise that trains readers
    # to ignore it.
    monkeypatch.setattr(
        svc, "_sla_known_agent_platforms", lambda: ({"rt-a": "agentcore-runtime"}, True)
    )
    reason = svc._sla_no_series_reason({"rt-a"}, "a Latency series")
    assert "incomplete rather than negative" not in reason, (
        f"a complete read must not claim incompleteness: {reason!r}"
    )


def test_agent_platform_lookup_reports_a_partial_read_as_partial(monkeypatch):
    """The loader's boolean is False when either inventory call fails.

    Exercises the real loader rather than a patched map, because the boolean is the thing
    the reason above depends on and a loader that always returned True would make that
    guard vacuous.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[]))

    class _Runtimes:
        def list_agent_runtimes(self, **kw):
            return {"agentRuntimes": [{"agentRuntimeName": "rt-ok"}]}

    class _BrokenBedrockAgent:
        def get_paginator(self, _name):
            raise RuntimeError("list_agents denied")

    monkeypatch.setattr(svc, "_agentcore_client", lambda: _Runtimes())
    monkeypatch.setattr(svc, "_bedrock_agent_client", lambda: _BrokenBedrockAgent())
    # Unique region key so the module-level TTL cache cannot serve another test's value.
    monkeypatch.setattr(svc, "govern_region", "us-partial-read-1", raising=False)

    platforms, complete = svc._sla_known_agent_platforms()
    assert platforms == {"rt-ok": "agentcore-runtime"}, platforms
    assert complete is False, (
        "one inventory call raised, so the classification is partial and must say so"
    )


def _availability_target(target_value: float = 99.0, unit: str = "percent") -> SLATarget:
    return SLATarget(
        name="availability target",
        metric_type="availability",
        target_value=target_value,
        target_unit=unit,
        agents=["rt-a"],
    )


def test_availability_is_measured_from_invocations_and_system_errors(monkeypatch):
    """availability = (Invocations - SystemErrors) / Invocations, for real.

    SUPERSEDES test_availability_has_no_pipeline_and_says_so, which asserted the opposite
    and whose docstring read "The one metric type that is still deliberately None ...
    availability forwards fleet health, which is null while all 36 agents resolve to
    UNKNOWN - so it is not reachable by any amount of seeding". That was true of the old
    DEFINITION, not of availability: measuring invocation outcomes answers the question an
    SLA asks without any new pipeline. The old test is replaced rather than deleted because
    deleting it would leave no record that the claim was ever made.
    """
    sla = _availability_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 1000.0, "SystemErrors": 1.0, "UserErrors": 0.0},
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    result = _compliance(svc, sla)
    assert result is not None, "availability is evaluatable now and must not return None"
    assert result.current_value == pytest.approx(99.9), (
        f"999 served of 1000 is 99.9% available, got {result.current_value}"
    )
    assert result.status == SLAStatus.COMPLIANT, (
        f"99.9% clears a 99.0% floor, got {result.status}"
    )


def test_availability_excludes_user_errors_so_a_broken_caller_is_not_an_outage(monkeypatch):
    """A caller's own malformed requests must not read as a service outage.

    THIS IS THE DEFINITION TEST. error_rate counts UserErrors + SystemErrors, because an
    error budget is spent by any failure. Availability is a claim about whether the SERVICE
    was up, so 4xx-shaped caller errors are excluded -- otherwise a customer pointing a
    broken client at AVA would generate an availability breach in AVA's own governance
    surface, and the first instinct would be to go looking for an AVA outage that never
    happened.

    The numbers are deliberately lopsided: 500 UserErrors against 1000 invocations would
    report 50% available if the wrong metric were counted, which is unmissable rather than
    subtle.
    """
    sla = _availability_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 1000.0, "SystemErrors": 0.0, "UserErrors": 500.0},
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    result = _compliance(svc, sla)
    assert result is not None
    assert result.current_value == pytest.approx(100.0), (
        "500 UserErrors against 1000 invocations and zero SystemErrors is 100% AVAILABLE "
        f"-- the service served every call it was asked to. Got {result.current_value}, "
        "which means UserErrors are being counted against availability."
    )
    assert result.status == SLAStatus.COMPLIANT


def test_availability_over_zero_invocations_is_unevaluated_not_a_perfect_score(monkeypatch):
    """0/0 is undefined, and 100% would be the most flattering fabrication available.

    A service nobody called has not met its availability SLA; it has not been tested
    against it. This mirrors the error-rate arm's 0-invocation refusal, and matters more
    here because the plausible wrong answer is a GREEN one.
    """
    sla = _availability_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 0.0, "SystemErrors": 0.0, "UserErrors": 0.0},
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    assert _compliance(svc, sla) is None, (
        "zero invocations must not report 100% available"
    )
    reason = svc._sla_unevaluated_reason(sla)
    assert "0/0" in reason and "not 100%" in reason, (
        f"the reason must say why a perfect score was withheld: {reason!r}"
    )


def test_availability_with_no_system_error_series_is_unevaluated_not_fully_available(
    monkeypatch,
):
    """An ABSENT SystemErrors series is not a measured zero.

    `sums[...] = None` means the metric publishes no series at all. With invocations
    measured and the failure count unmeasured, the numerator is unknown -- and "100%
    available, COMPLIANT" asserted from an absent series is the false green this evaluator
    exists to prevent. Distinct from the case above, where the series exists and reports 0.
    """
    sla = _availability_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 1000.0, "SystemErrors": None, "UserErrors": None},
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    assert _compliance(svc, sla) is None, (
        "an absent SystemErrors series must not be read as zero failures"
    )
    reason = svc._sla_unevaluated_reason(sla)
    assert "unmeasured" in reason.lower(), (
        f"the reason must say the failure count was unmeasured: {reason!r}"
    )


def test_availability_verdict_does_not_inherit_the_throughput_ceiling_bug(monkeypatch):
    """A perfect window must read COMPLIANT with a FULL budget, not AT_RISK with 0.1%.

    THE REGRESSION THIS PINS IS A REUSE, NOT A TYPO. `_sla_verdict_higher_is_better` marks
    AT_RISK below `target * at_risk_multiple`; with the throughput multiple of 1.1 and a
    99.9% floor that boundary is 109.89, which availability can never reach, so EVERY
    window -- including a flawless 100% -- would have reported AT_RISK and COMPLIANT would
    have been unreachable. Its budget formula is wrong here too: (100 - 99.9)/99.9 is 0.1%
    remaining for a window that spent none of its allowance.

    Asserted BOTH WAYS, and the second way was added because the first is not enough.
    Checking the verdict function directly keeps the arithmetic independent of the
    CloudWatch fakes -- but it says nothing about whether the evaluator CALLS it. Mutation
    proved that gap real: swapping the call site in _evaluate_availability_sla back to
    `_sla_verdict_higher_is_better(..., _SLA_THROUGHPUT_AT_RISK_MULTIPLE)` left this test
    GREEN, because every assertion below bypassed the evaluator. The end-to-end case at the
    bottom is what actually pins the wiring.
    """
    svc = _svc(monkeypatch, FakeTable(rows=[]))

    status, budget = svc._sla_verdict_availability(100.0, 99.9)
    assert status == SLAStatus.COMPLIANT, (
        f"a perfect 100% against a 99.9% floor is COMPLIANT, got {status} -- this is the "
        "throughput at-risk multiple leaking into availability"
    )
    assert budget == pytest.approx(100.0), (
        f"none of the allowed 0.1% unavailability was spent, so the budget is 100% "
        f"remaining, got {budget}"
    )

    # Half the allowance spent: floor 99.0 permits 1.0% down, observed 0.5% down.
    status, budget = svc._sla_verdict_availability(99.5, 99.0)
    assert status == SLAStatus.COMPLIANT
    assert budget == pytest.approx(50.0), (
        f"0.5 of a 1.0 allowance spent is 50% remaining, got {budget} -- the budget must "
        "be a fraction of the permitted unavailability, not of the target"
    )

    # 95% of the allowance spent -> under the 10% at-risk threshold.
    status, budget = svc._sla_verdict_availability(99.05, 99.0)
    assert status == SLAStatus.AT_RISK, (
        f"with 5% of the error budget left this is AT_RISK, got {status}"
    )

    # Below the floor.
    status, budget = svc._sla_verdict_availability(98.0, 99.0)
    assert status == SLAStatus.BREACHED
    assert budget == 0.0, (
        f"a breached budget is exhausted, reported as 0 rather than negative, got {budget}"
    )

    # A 100% floor permits no unavailability, so there is no allowance to divide by.
    status, budget = svc._sla_verdict_availability(100.0, 100.0)
    assert status == SLAStatus.COMPLIANT and budget == pytest.approx(100.0), (
        f"a perfect window against a 100% floor must not divide by a zero allowance: "
        f"got {status}, {budget}"
    )

    # ── END TO END, through the evaluator, so the CALL SITE is pinned too ──
    #
    # A flawless window against a 99.9% floor. Under the throughput verdict this reads
    # AT_RISK with a ~0.1% budget; under the availability verdict it reads COMPLIANT with a
    # full one. Nothing above would notice the difference.
    sla = _availability_target(target_value=99.9)
    svc2 = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 1000.0, "SystemErrors": 0.0, "UserErrors": 0.0},
    )
    monkeypatch.setattr(svc2, "_cw", lambda: cw)

    result = _compliance(svc2, sla)
    assert result is not None
    assert result.current_value == pytest.approx(100.0)
    assert result.status == SLAStatus.COMPLIANT, (
        f"a flawless window must be COMPLIANT end to end, got {result.status} -- the "
        "evaluator is not calling _sla_verdict_availability"
    )
    assert result.error_budget_remaining_pct == pytest.approx(100.0), (
        f"a flawless window has spent none of its allowance, so the budget is 100% "
        f"remaining; got {result.error_budget_remaining_pct}, which is the throughput "
        "budget formula ((current-target)/target) leaking in"
    )


def test_availability_publishes_the_denominator_and_flags_an_unexpressible_target(
    monkeypatch,
):
    """A true 100% over a tiny sample must not read like a strong one.

    MEASURED LIVE 2026-11-23, which is why this exists: four real AgentCore runtimes over a
    monthly window gave `100.000% (38 served of 38 Invocations, 0 SystemErrors)` against a
    99.9% floor. Every figure correct, and the reading is far stronger than 38 calls
    support -- one failure is 1/38 = 2.63%, so the target can only ever report 100% or
    97.37%. There is no value in between, and a 99.9% floor permits 0.1 points, so
    expressing it needs >=1000 invocations. The error budget is all-or-nothing rather than
    something to burn down.

    THE VALUE IS STILL PUBLISHED. It is correctly measured, and withholding a true number
    would be its own dishonesty -- the fix is to publish what it rests on. Same shape as
    the error-rate arm refusing a 0% ceiling because "the smallest meaningful ceiling is
    one error's worth of the window's invocation count".
    """
    # 38 invocations against a 99.9% floor: allowance 0.1 points, finest step 2.63.
    sla = _availability_target(target_value=99.9)
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 38.0, "SystemErrors": 0.0, "UserErrors": 0.0},
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    result = _compliance(svc, sla)
    assert result is not None and result.current_value == pytest.approx(100.0)
    assert result.sample_size == 38, (
        f"the denominator must travel with the ratio, got {result.sample_size}"
    )
    assert result.finest_resolvable_pct == pytest.approx(2.6316, abs=1e-3), (
        f"100/38 is 2.63 points, got {result.finest_resolvable_pct}"
    )
    assert result.precision_note, (
        "a 99.9% floor over 38 invocations is unexpressible and must say so"
    )
    assert "all-or-nothing" in result.precision_note, result.precision_note
    assert "1000" in result.precision_note, (
        f"the note must say how many invocations the target WOULD need: "
        f"{result.precision_note!r}"
    )

    # ── AND THE NOTE MUST STAY SILENT WHEN THE SAMPLE IS ADEQUATE ──
    #
    # Otherwise it is noise on every row and readers learn to skip it, which costs more
    # than it saves. 2000 invocations resolve 0.05 points, finer than the 0.1 allowed.
    cw2 = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 2000.0, "SystemErrors": 0.0, "UserErrors": 0.0},
    )
    svc2 = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    monkeypatch.setattr(svc2, "_cw", lambda: cw2)
    ok = _compliance(svc2, sla)
    assert ok is not None and ok.sample_size == 2000
    assert ok.precision_note is None, (
        f"2000 invocations express a 99.9% floor, so there is nothing to caveat: "
        f"{ok.precision_note!r}"
    )

    # Latency is not a ratio, so it must carry no denominator rather than a padded one.
    lat = SLATarget(
        name="latency target", metric_type="latency", target_value=1000.0,
        target_unit="ms", agents=["rt-a"],
    )
    svc3 = _svc(monkeypatch, FakeTable(rows=[_sla_row(lat)]))
    monkeypatch.setattr(svc3, "_cw", lambda: FakeCloudWatch(series=_NARROW_SERIES, datapoints=True))
    lat_result = _compliance(svc3, lat)
    assert lat_result is not None
    assert lat_result.sample_size is None and lat_result.precision_note is None, (
        "a percentile has no invocation denominator; padding one would invent a sample"
    )


def test_error_rate_publishes_its_denominator_too_and_the_allowance_runs_the_other_way(
    monkeypatch,
):
    """error_rate is the OTHER ratio over the invocation count, so it gets the same caveat.

    THIS CLOSED A CLAIM THE SCHEMA WAS ALREADY MAKING. SLACompliance.sample_size was
    documented as populated "for availability and error_rate" when it was recorded in the
    availability arm only, so an error_rate row came back with a null denominator while the
    OpenAPI description promised one.

    THE ALLOWANCE RUNS THE OPPOSITE WAY, which is the whole reason the shared helper is
    parameterised rather than copied. Availability is a FLOOR permitting
    `100 - target_value` of unavailability; error_rate is a CEILING permitting
    `target_value` of errors. A 0.1% ceiling over 38 invocations is unexpressible for the
    same arithmetic reason a 99.9% floor is: one error is 2.63%, i.e. 26x the ceiling, and
    the only readings are 0% or 2.63%.
    """
    sla = _error_rate_target(target_value=0.1)
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 38.0, "SystemErrors": 0.0, "UserErrors": 0.0},
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    result = _compliance(svc, sla)
    assert result is not None
    assert result.current_value == pytest.approx(0.0), (
        "0 errors over 38 measured invocations is a real 0% error rate"
    )
    assert result.sample_size == 38, (
        f"the schema promises a denominator for error_rate; got {result.sample_size}"
    )
    assert result.finest_resolvable_pct == pytest.approx(2.6316, abs=1e-3)
    assert result.precision_note, "a 0.1% ceiling over 38 invocations must be caveated"
    # The ceiling wording, not the floor wording: a copy-paste from the availability arm
    # would say "unavailability" and "floor" here.
    assert "errors" in result.precision_note, result.precision_note
    assert "ceiling" in result.precision_note, result.precision_note
    assert "0%" in result.precision_note, result.precision_note
    assert "1000" in result.precision_note, (
        f"0.1% needs 1000 invocations to express: {result.precision_note!r}"
    )

    # A 5% ceiling IS expressible at 38 invocations (2.63 < 5), so no caveat.
    loose = _error_rate_target(target_value=5.0)
    svc2 = _svc(monkeypatch, FakeTable(rows=[_sla_row(loose)]))
    monkeypatch.setattr(
        svc2,
        "_cw",
        lambda: FakeCountCloudWatch(
            series=_ONE_NARROW_SERIES,
            sums={"Invocations": 38.0, "SystemErrors": 0.0, "UserErrors": 0.0},
        ),
    )
    ok = _compliance(svc2, loose)
    assert ok is not None and ok.sample_size == 38
    assert ok.precision_note is None, (
        f"38 invocations resolve 2.63 points, which expresses a 5% ceiling: "
        f"{ok.precision_note!r}"
    )


def test_availability_budget_minutes_agree_with_the_verdict_that_feeds_them(monkeypatch):
    """The downtime-minutes burn-down and the verdict's budget % must mean the same thing.

    TWO COMPUTATIONS COUPLED BY AN UNSTATED CONTRACT, and nothing asserted they agree.
    get_sla_error_budgets derives minutes as:

        total_minutes = window * (100 - target) / 100      # the allowed downtime
        consumed_pct  = 100 - error_budget_remaining_pct
        used_minutes  = total_minutes * consumed_pct / 100

    That arithmetic is only correct if remaining_pct is a fraction OF THE ALLOWANCE, which
    is what _sla_verdict_availability returns and what _sla_verdict_higher_is_better does
    NOT. This path was unreachable while availability had no evaluator, so it has never
    been exercised; implementing availability made it live.

    THE COUNTERFACTUAL IS WHY THIS TEST EXISTS. Under the throughput verdict a window
    measured at 99.5% against a 99.0% floor reports (99.5-99.0)/99.0 = 0.505% remaining,
    so consumed_pct is 99.49% and the burn-down charts 14.33 of 14.4 minutes consumed --
    a nearly exhausted budget for a service that spent exactly half of it. Specific,
    plottable, and wrong, which is the precise failure this method's docstring says it was
    rewritten to eliminate.

    Daily window for arithmetic that can be checked by hand: 1440 minutes, a 99.0% floor
    allows 14.4, and 5 SystemErrors in 1000 invocations is 99.5% -- half the allowance.
    """
    sla = SLATarget(
        name="availability target",
        metric_type="availability",
        target_value=99.0,
        target_unit="percent",
        measurement_window="daily",
        agents=["rt-a"],
    )
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 1000.0, "SystemErrors": 5.0, "UserErrors": 0.0},
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    resp = svc.get_sla_error_budgets()
    assert len(resp.budgets) == 1, (
        f"a measured availability target must produce a budget row: {resp.notes}"
    )
    row = resp.budgets[0]

    assert row.current_value == pytest.approx(99.5), row.current_value
    assert row.remaining_pct == pytest.approx(50.0), (
        f"0.5 of a 1.0-point allowance spent is 50% remaining, got {row.remaining_pct}"
    )
    assert row.total_budget_minutes == pytest.approx(14.4), (
        f"a 99.0% floor over 1440 minutes allows 14.4 minutes of downtime, got "
        f"{row.total_budget_minutes}"
    )
    assert row.used_budget_minutes == pytest.approx(7.2), (
        f"half the allowance consumed is 7.2 of 14.4 minutes, got "
        f"{row.used_budget_minutes}. Near 14.33 means remaining_pct is being computed as a "
        "fraction of the TARGET rather than of the allowance -- the throughput verdict "
        "leaking in, which charts an exhausted budget for a service that spent half"
    )
    # The identity the two computations have to satisfy, asserted directly so a future
    # change to either side cannot quietly drift from the other.
    assert row.used_budget_minutes == pytest.approx(
        row.total_budget_minutes * (100 - row.remaining_pct) / 100
    )


def test_availability_rejects_a_unit_that_does_not_say_percent(monkeypatch):
    """99.9 and 0.999 express the same floor and differ by 100x in the unit.

    Same strictness as error_rate, and for the same reason: guessing turns a breach into a
    pass. A ratio-declared target read as a percentage would compare 0.999 against a
    measured 99.9 and report a wild pass.
    """
    sla = _availability_target(target_value=0.999, unit="ratio")
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_ONE_NARROW_SERIES,
        sums={"Invocations": 1000.0, "SystemErrors": 1.0, "UserErrors": 0.0},
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    assert _compliance(svc, sla) is None
    assert cw.queried_dimensions == [], (
        "a target whose unit cannot be interpreted must be refused BEFORE paying for a "
        f"CloudWatch read: {[sorted(d) for d in cw.queried_dimensions]}"
    )
    reason = svc._sla_unevaluated_reason(sla)
    assert "target_unit" in reason, f"the reason must name the unit: {reason!r}"


# ===========================================================================
# 7b. error_rate and throughput - the two types wired to real counts
# ===========================================================================

# One series, so the Sum the fake reports for a metric IS the figure the service divides
# with and the arithmetic below needs no arithmetic of its own. _NARROW_SERIES has two
# entries that both resolve to rt-a, which is right for the dedup tests and wrong for a
# test about a ratio.
_ONE_NARROW_SERIES = [
    {"Name": "rt-a::DEFAULT", "Operation": "InvokeAgentRuntime", "Resource": "rt-a"},
]


class FakeCountCloudWatch(FakeCloudWatch):
    """FakeCloudWatch with a per-metric Sum, which a ratio BETWEEN metrics needs.

    The base fake answers every query with the same two latency-shaped values. That is
    fine for a percentile over one metric and actively misleading for error_rate: it makes
    UserErrors equal Invocations and reports a 200% error rate, so a test built on it would
    pass against arithmetic that is wrong.

    `sums[name] = None` means that metric publishes no series at all - which is how the
    "the numerator was never measured" case is set up, and it is NOT the same as 0.0.
    """

    def __init__(self, series, sums):
        super().__init__(series=series, datapoints=True)
        self.sums = sums

    def _page(self, **kwargs):
        if self.sums.get(kwargs.get("MetricName", "Latency")) is None:
            return {"Metrics": []}
        return super()._page(**kwargs)

    def get_metric_data(self, **kwargs):
        self.calls.append("get_metric_data")
        results = []
        for q in kwargs.get("MetricDataQueries", []):
            stat = q.get("MetricStat", {})
            metric = stat.get("Metric", {})
            self._record(metric.get("Dimensions", []))
            assert stat.get("Stat") == "Sum", (
                "a count metric read at anything but Sum is not a count: "
                f"{metric.get('MetricName')} was read at {stat.get('Stat')!r}"
            )
            total = self.sums.get(metric.get("MetricName"))
            results.append(
                {
                    "Id": q.get("Id", "q0"),
                    "Label": metric.get("MetricName", "?"),
                    "Values": [] if total is None else [float(total)],
                    "Timestamps": [] if total is None else [datetime.utcnow()],
                }
            )
        return {"MetricDataResults": results}


def _error_rate_target(target_value: float = 5.0, unit: str = "percent") -> SLATarget:
    return SLATarget(
        name="invocation error rate",
        metric_type="error_rate",
        target_value=target_value,
        target_unit=unit,
        measurement_window="hourly",
        agents=["rt-a"],
    )


def _throughput_target(target_value: float = 100.0, unit: str = "hour") -> SLATarget:
    return SLATarget(
        name="invocation throughput",
        metric_type="throughput",
        target_value=target_value,
        target_unit=unit,
        measurement_window="hourly",
        agents=["rt-a"],
    )


def _count_svc(monkeypatch, sla, sums):
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(series=_ONE_NARROW_SERIES, sums=sums)
    monkeypatch.setattr(svc, "_cw", lambda: cw)
    return svc, cw


def test_an_error_rate_sla_counts_both_error_families(monkeypatch):
    """25 errors of 1000 invocations is 2.5%, and the 5 SystemErrors are part of the 25.

    Splitting the families matters for diagnosis - every measured failure on this fleet to
    date is caller-side UserErrors - but an error budget is spent by either kind, so an
    evaluator that counted only one would under-report the rate.
    """
    sla = _error_rate_target(target_value=5.0)
    svc, _ = _count_svc(
        monkeypatch,
        sla,
        {"Invocations": 1000.0, "UserErrors": 20.0, "SystemErrors": 5.0},
    )

    compliance = _compliance(svc, sla)

    assert compliance is not None, "invocations and errors were both measured"
    assert compliance.current_value == 2.5, (
        f"(20 + 5) / 1000 is 2.5%, got {compliance.current_value}"
    )
    assert compliance.status == SLAStatus.COMPLIANT
    assert compliance.error_budget_remaining_pct == 50.0, (
        "2.5% against a 5% ceiling leaves half the budget, got "
        f"{compliance.error_budget_remaining_pct}"
    )


def test_an_error_rate_sla_breaches_above_the_ceiling(monkeypatch):
    """Lower is better, so the breach is on the high side and the budget is gone."""
    sla = _error_rate_target(target_value=5.0)
    svc, _ = _count_svc(
        monkeypatch,
        sla,
        {"Invocations": 1000.0, "UserErrors": 80.0, "SystemErrors": 0.0},
    )

    compliance = _compliance(svc, sla)

    assert compliance is not None
    assert compliance.current_value == 8.0
    assert compliance.status == SLAStatus.BREACHED
    assert compliance.error_budget_remaining_pct == 0.0, (
        "a rate above the ceiling has no budget left, not a negative one"
    )


def test_a_zero_invocation_window_is_not_a_zero_error_rate(monkeypatch):
    """The trap this arm exists for, and the reason _get_agent_metrics was refused.

    0 errors over 0 invocations is 0/0 - undefined, not 0%. The tempting arm reports a
    COMPLIANT error-rate SLA for an agent that was never invoked, which is the single
    worst thing this dashboard can say: it is a green badge on an untested agent.
    Note the counts here are MEASURED zeros, not absent series.
    """
    sla = _error_rate_target(target_value=5.0)
    svc, _ = _count_svc(
        monkeypatch,
        sla,
        {"Invocations": 0.0, "UserErrors": 0.0, "SystemErrors": 0.0},
    )

    assert _compliance(svc, sla) is None, "0/0 is not 0%"

    resp = svc.list_slas()
    assert resp.compliant_count == 0
    assert resp.total == 0, "it is omitted rather than emitted with a stand-in"
    assert resp.note and "invocation error rate" in resp.note
    assert "0/0" in resp.note, (
        f"the reason must say why 0 errors is not 0%: {resp.note!r}"
    )


def test_an_absent_error_series_is_not_a_zero_error_rate(monkeypatch):
    """1000 invocations and no error series at all means the numerator is unmeasured.

    Defaulting the missing numerator to 0 would publish "0% errors, COMPLIANT" from an
    absence - the same false green as the 0/0 case, arrived at from the other direction.
    """
    sla = _error_rate_target(target_value=5.0)
    svc, _ = _count_svc(
        monkeypatch,
        sla,
        {"Invocations": 1000.0, "UserErrors": None, "SystemErrors": None},
    )

    assert _compliance(svc, sla) is None

    resp = svc.list_slas()
    assert resp.note and "invocation error rate" in resp.note
    assert "unmeasured" in resp.note, (
        f"the reason must name the unmeasured numerator: {resp.note!r}"
    )


def test_an_error_rate_target_with_an_ambiguous_unit_is_refused(monkeypatch):
    """A percentage (1.0 = 1%) and a ratio (0.01 = 1%) differ by 100x, in the direction
    that turns a breach into a pass. Guessing is the defect; naming it is the fix."""
    sla = _error_rate_target(target_value=5.0, unit="count")
    svc, cw = _count_svc(
        monkeypatch,
        sla,
        {"Invocations": 1000.0, "UserErrors": 20.0, "SystemErrors": 5.0},
    )

    assert _compliance(svc, sla) is None
    assert cw.queried_dimensions == [], (
        "the unit is checked before the measurement, so no CloudWatch call is spent"
    )
    resp = svc.list_slas()
    assert resp.note and "target_unit='count'" in resp.note, (
        f"the reason must name the unit it rejected: {resp.note!r}"
    )


def test_a_throughput_sla_is_a_rate_in_the_unit_the_target_declares(monkeypatch):
    """500 invocations in a one-hour window is 500 per hour, measured against a floor.

    The window is exactly 3600s (an 'hourly' measurement_window is now-minus-one-hour), so
    the conversion is checkable to the digit rather than approximately.
    """
    sla = _throughput_target(target_value=100.0, unit="hour")
    svc, _ = _count_svc(monkeypatch, sla, {"Invocations": 500.0})

    compliance = _compliance(svc, sla)

    assert compliance is not None
    assert compliance.current_value == 500.0, (
        f"500 invocations in 3600s is 500/hour, got {compliance.current_value}"
    )
    assert compliance.status == SLAStatus.COMPLIANT


def test_the_throughput_denominator_actually_divides(monkeypatch):
    """Same 500 invocations, declared per minute: 500 over 60 one-minute slices is 8.33.

    Without the conversion a "100 per minute" floor would be compared against an hourly
    count and read as compliant by 60x - and a throughput floor is the metric an operator
    uses to notice a silent agent.
    """
    sla = _throughput_target(target_value=100.0, unit="minute")
    svc, _ = _count_svc(monkeypatch, sla, {"Invocations": 500.0})

    compliance = _compliance(svc, sla)

    assert compliance is not None
    assert compliance.current_value == 8.33, (
        f"500 / (3600s / 60s) is 8.33 per minute, got {compliance.current_value}"
    )
    assert compliance.status == SLAStatus.BREACHED, (
        "8.33 per minute is below a 100 per minute floor"
    )


def test_a_throughput_floor_breaches_from_below(monkeypatch):
    """The direction guard. A throughput target is a FLOOR, so the comparisons invert.

    If this ran the same way round as latency, a silent runtime - the one most likely to
    be broken - would score as comfortably compliant.
    """
    sla = _throughput_target(target_value=100.0, unit="hour")
    svc, _ = _count_svc(monkeypatch, sla, {"Invocations": 50.0})

    compliance = _compliance(svc, sla)

    assert compliance is not None
    assert compliance.current_value == 50.0
    assert compliance.status == SLAStatus.BREACHED, (
        "50/hour is half of a 100/hour floor; only an inverted comparison calls that "
        "compliant"
    )
    assert compliance.error_budget_remaining_pct == 0.0


def test_a_measured_zero_throughput_breaches_rather_than_going_unevaluated(monkeypatch):
    """The asymmetry with error_rate, stated as behaviour.

    A measured zero throughput is real information and genuinely breaches a positive
    floor. A measured zero error count over zero invocations is 0/0 and is not. Both
    arrive here as a 0.0 from CloudWatch, and they must not get the same verdict.
    """
    sla = _throughput_target(target_value=100.0, unit="hour")
    svc, _ = _count_svc(monkeypatch, sla, {"Invocations": 0.0})

    compliance = _compliance(svc, sla)

    assert compliance is not None, (
        "CloudWatch reported a zero; that is a measurement, not an absence"
    )
    assert compliance.current_value == 0.0
    assert compliance.status == SLAStatus.BREACHED


def test_a_throughput_target_without_a_time_denominator_is_refused(monkeypatch):
    """`count` is what the SLATarget schema suggests, and it names no denominator. A bare
    count is not a rate, so it is refused with the recognised units listed."""
    sla = _throughput_target(target_value=100.0, unit="count")
    svc, cw = _count_svc(monkeypatch, sla, {"Invocations": 500.0})

    assert _compliance(svc, sla) is None
    assert cw.queried_dimensions == []
    resp = svc.list_slas()
    assert resp.note and "target_unit='count'" in resp.note


def test_the_count_queries_carry_only_the_narrow_dimension_set(monkeypatch):
    """The double-count guard on the new path, and here it is sharper than for latency.

    A duplicated series cannot move a max-of-p99, but it DOUBLES a Sum. That is the exact
    bug that reported 73 invocations and 47 errors when the truth was 44 and 31, so the
    count path has to apply the same narrow filter.
    """
    sla = _throughput_target(target_value=100.0, unit="hour")
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    cw = FakeCountCloudWatch(
        series=_NARROW_SERIES + _COMPUTETYPE_TWIN, sums={"Invocations": 500.0}
    )
    monkeypatch.setattr(svc, "_cw", lambda: cw)

    _compliance(svc, sla)

    assert cw.queried_dimensions, "no CloudWatch read was issued at all"
    for dims in cw.queried_dimensions:
        assert "ComputeType" not in dims, (
            f"a count query carried ComputeType ({sorted(dims)}) - summing the twin "
            "alongside the narrow series doubles the count"
        )


# ===========================================================================
# 8. Every write invalidates the metrics summary
# ===========================================================================

_SUMMARY_KEY = f"ops:metrics:summary:{_TABLE}"


def _prime_summary() -> None:
    """Park a sentinel under the metrics-summary key.

    A sentinel rather than a real summary on purpose: what each write must do is DROP that
    key, and building a genuine summary first would drag CloudWatch alarms and the fleet
    into a test about cache invalidation. test_the_summary_read_uses_the_key_the_writes_
    invalidate below is what ties this literal to the key the read path actually uses, so
    the two cannot drift apart.
    """
    get_or_load(_SUMMARY_KEY, 300, lambda: "stale-summary")
    assert _SUMMARY_KEY in ttl_cache._store


def _summary_is_cached() -> bool:
    return _SUMMARY_KEY in ttl_cache._store


def test_the_summary_read_uses_the_key_the_writes_invalidate(monkeypatch):
    """Anchors the literal above. An invalidation that drops a key nothing reads is a
    no-op that looks exactly like a fix."""
    svc = _svc(monkeypatch, FakeTable(rows=[_incident_row(1)]))
    _stub_non_store_inputs(monkeypatch, svc)

    svc.get_metrics_summary()

    assert _summary_is_cached(), (
        "the metrics summary did not cache under the expected key; every invalidation "
        "assertion in this section is keyed off it"
    )


def test_creating_an_incident_invalidates_the_metrics_summary(monkeypatch):
    """The one that made seeding look broken: the incident showed up in the list at once
    and the MTTR tile beside it kept reading "not measured" for the full 300s TTL."""
    svc = _svc(monkeypatch, FakeTable())
    _prime_summary()

    svc.create_incident(IncidentCreate(title="seeded"))

    assert not _summary_is_cached()


def test_resolving_an_incident_invalidates_the_metrics_summary(monkeypatch):
    """update_incident is the write that MOVES mttr_minutes, so a stale summary here is
    the most misleading of the set."""
    svc = _svc(monkeypatch, FakeTable())
    incident = svc.create_incident(
        IncidentCreate(title="to resolve", detected_at=datetime.utcnow() - timedelta(minutes=20))
    )
    _prime_summary()

    svc.update_incident(incident.id, IncidentUpdate(status=IncidentStatus.RESOLVED))

    assert not _summary_is_cached()


def test_adding_a_timeline_event_invalidates_the_metrics_summary(monkeypatch):
    """The third incident writer. It shares the incidents-prefix invalidation with the
    other two and was missing the summary one for the same reason."""
    svc = _svc(monkeypatch, FakeTable())
    incident = svc.create_incident(IncidentCreate(title="to annotate"))
    _prime_summary()

    from models.govern_operations import TimelineEventCreate

    svc.add_timeline_event(
        incident.id,
        TimelineEventCreate(event_type="note", actor="tester", description="looking at it"),
    )

    assert not _summary_is_cached()


def test_creating_a_change_invalidates_the_metrics_summary(monkeypatch):
    """create_change moves change_count_30d and the cfr_pct denominator."""
    svc = _svc(monkeypatch, FakeTable())
    _prime_summary()

    svc.create_change(
        ChangeRecordCreate(title="deploy", change_type="deployment", requested_by="tester")
    )

    assert not _summary_is_cached()


def test_creating_an_sla_invalidates_the_metrics_summary(monkeypatch):
    """The one site that already did it, pinned so it is not lost while the others are
    brought into line."""
    svc = _svc(monkeypatch, FakeTable())
    _prime_summary()

    svc.create_sla(
        SLATargetCreate(
            name="availability", metric_type="availability", target_value=99.9,
            target_unit="percent",
        )
    )

    assert not _summary_is_cached()


def test_a_change_status_transition_invalidates_the_metrics_summary(monkeypatch):
    """The new writer, and the only one that can move cfr_pct's NUMERATOR. Without this
    a rollback recorded at 12:00 would leave a 0% change-failure rate on screen until
    12:05."""
    svc = _svc(monkeypatch, FakeTable(rows=[_change_row("chg-1", "deployed")]))
    client = _client(monkeypatch, svc)
    _prime_summary()

    resp = client.patch(
        "/govern/operations/changes/chg-1",
        json={"status": "rolled_back", "reason": "regression"},
    )

    assert resp.status_code == 200, resp.text
    assert not _summary_is_cached()


def test_a_write_also_still_drops_its_own_prefix(monkeypatch):
    """Adding the summary invalidation must not replace the per-resource one. Both are
    needed: the list caches under a family of parameterized keys, the summary under one
    exact key, and dropping only one of the two leaves a different view stale."""
    svc = _svc(monkeypatch, FakeTable())
    first = svc.list_incidents(days=30)
    assert first.total == 0

    svc.create_incident(IncidentCreate(title="brand new"))

    assert svc.list_incidents(days=30).total == 1, (
        "the incidents list served a stale cached page after a write"
    )


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))


def test_the_first_sentence_of_the_sla_note_is_readable_by_an_operator(monkeypatch):
    """This note renders THROUGH A TRUNCATION, so sentence ORDER is the whole defect.

    Observed on the live demo 2026-11-24: the note reaches the executive Command Center and
    AI Ops inside a `truncate` / `line-clamp-2` box with the full text in a title tooltip.
    That presentation is right -- detail on demand -- but it means the reader sees whatever
    comes FIRST, and the note used to open:

        "2 of 2 SLA target(s) could not be evaluated and are omitted from `slas`:
         [DEMO] SOC runtime availability (availability): availability would forward fleet
         health (FleetStatusSummary.pct_healthy), which is null: ..."

    So the visible portion was an API field name followed by a per-target implementation
    trace, on a GRC dashboard. Truncating harder would not have helped; the fix is to say
    the actionable thing first, in the reader's language, and let the detail fall behind the
    clamp into the tooltip where it is still published verbatim.

    THIS GATE IS ABOUT THE FIRST NOTE ONLY. The technical detail is deliberately still in
    the response -- withholding it would be the opposite mistake, and the per-target reasons
    are what tell an operator whether the cause is theirs or the platform's.
    """
    slas = [
        SLATarget(name="[DEMO] a", metric_type="availability", target_value=99.0,
                  target_unit="percent", agents=["ghost-1"]),
        SLATarget(name="[DEMO] b", metric_type="latency", target_value=1000.0,
                  target_unit="ms", agents=["ghost-2"]),
    ]
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(s) for s in slas]))
    monkeypatch.setattr(svc, "_cw", lambda: FakeCloudWatch(series=[], datapoints=False))

    resp = svc.list_slas()
    assert resp.note, "two unevaluatable targets must produce a note"
    first = resp.note.split(". ")[0] + "."

    # No API field names in the sentence a dashboard shows.
    assert "`" not in first, f"no backticked identifiers in the lead sentence: {first!r}"
    assert "slas" not in first, f"'slas' is a wire field, not operator language: {first!r}"
    for internal in ("FleetStatusSummary", "pct_healthy", "_fetch_", "SLATarget"):
        assert internal not in first, f"{internal} must not lead the note: {first!r}"

    # It must still SAY the thing: how many, and the consequence.
    assert "2 of 2" in first, first
    assert "not counted" in first, (
        f"the lead sentence must state the consequence, not just the count: {first!r}"
    )

    # And the detail must still be published -- just later.
    assert "Why each one could not be evaluated" in resp.note
    assert "[DEMO] a" in resp.note and "[DEMO] b" in resp.note, (
        "per-target reasons are what distinguish a config mistake from a platform gap; "
        "they must survive the reordering"
    )


# ═══════════════════════════════════════════════════════════════════════════════
# SLACompliance must say WHAT its two numbers are
# ═══════════════════════════════════════════════════════════════════════════════
#
# Added 2026-11-24 after driving the deployed demo. SLACompliance published
# `target_value` and `current_value` with NOTHING saying what unit they were in, and the
# SLA Center therefore treated every row as a percentage: a 201,826.9ms p99 rendered as
# "201826.90%", the header averaged three millisecond values across metric types into
# "Overall Compliance 98147.13%" under a LIVE badge, and the compliance bar - width
# `min(value, 100)%`, colour `value >= 99.5 ? emerald` - painted every breached latency
# target a full-width GREEN bar beside a "Breached" badge.
#
# The client was right to refuse to GUESS the unit (its own comment said so: labelling a
# latency value 'ms' when the target was declared in 's' is a 1000x misstatement on the
# number a breach is read from). It simply had nothing to read. These three fields are what
# it reads.


def test_compliance_publishes_the_metric_type_unit_and_agents(monkeypatch):
    """Without these a consumer cannot tell 99.9 percent from 99.9 milliseconds."""
    sla = _latency_target()
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    monkeypatch.setattr(
        svc, "_cw", lambda: FakeCloudWatch(series=_NARROW_SERIES, datapoints=True)
    )

    compliance = _compliance(svc, sla)

    assert compliance is not None
    assert compliance.metric_type == "latency"
    assert compliance.target_unit == "ms"
    assert compliance.agents == ["rt-a"], (
        "the evaluated runtime names must travel with the verdict - the UI asserted "
        "'No agent assigned' on every row because it had no field to read"
    )


def test_the_published_metric_type_is_normalised_not_the_raw_string(monkeypatch):
    """A stored ' Latency ' must not reach a consumer as something its switch cannot match.

    The consumer branches on this value to decide whether to render a percent sign. If the
    raw string travelled, a target saved with stray whitespace or capitals would fall
    through to the consumer's default - which is the percentage path, i.e. exactly the
    defect these fields were added to fix, reintroduced by a space.
    """
    sla = _latency_target()
    sla.metric_type = "  LATENCY  "
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    monkeypatch.setattr(
        svc, "_cw", lambda: FakeCloudWatch(series=_NARROW_SERIES, datapoints=True)
    )

    compliance = _compliance(svc, sla)

    assert compliance is not None, "a capitalised metric type must still evaluate"
    assert compliance.metric_type == "latency", (
        f"published {compliance.metric_type!r} - a consumer switching on this would miss"
    )


def test_the_unit_travels_unconverted_for_a_target_declared_in_seconds(monkeypatch):
    """The unit must describe the value AS RETURNED, not the unit CloudWatch measured in.

    _evaluate_latency_sla multiplies the p99 by `per_ms`, so a target declared in seconds
    gets SECONDS back. Publishing 'ms' here while returning seconds would be the same 1000x
    misstatement from the other direction - and it is the plausible mistake, because the
    namespace does publish milliseconds.
    """
    sla = _latency_target()
    sla.target_unit = "s"
    sla.target_value = 2.0
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    monkeypatch.setattr(
        svc, "_cw", lambda: FakeCloudWatch(series=_NARROW_SERIES, datapoints=True)
    )

    compliance = _compliance(svc, sla)

    assert compliance is not None
    assert compliance.target_unit == "s", (
        "the target was declared in seconds and the evaluator converts to seconds, so the "
        f"published unit must be 's', not {compliance.target_unit!r}"
    )
    # And the value must be on the seconds scale, which is what makes the unit meaningful.
    # _NARROW_SERIES datapoints are in ms, so a seconds value is 1000x smaller.
    assert compliance.current_value < 1000, (
        f"current_value {compliance.current_value} looks like milliseconds under a 's' unit"
    )


def test_agents_is_the_DECLARED_scope_not_the_measured_subset(monkeypatch):
    """What `agents` means, pinned - because the obvious reading of it is wrong.

    THIS REPLACED A TEST THAT COULD NOT FAIL. The deleted version appended to
    `compliance.agents` and asserted the SLA target was unchanged, to prove the list was
    copied rather than aliased. Probed against the installed pydantic 2.13.4: a `List[str]`
    field is COPIED on validation (`m.agents is src` -> False), and even a shared
    `default=[]` is copied per instance. So `list(sla.agents or [])` and `sla.agents` are
    behaviourally identical here and the mutation of one into the other survived - the test
    was asserting a framework guarantee, not a decision in this code.

    Chasing that equivalent mutant found a real inaccuracy: the field was DESCRIBED as "the
    runtime names this target was evaluated over", which is false on a partial match. The
    evaluator measures only the runtimes that publish a series; a target naming five where
    two publish still reports all five. The list is SCOPE, not COVERAGE, and reading it as
    coverage would overstate what was graded. That is the property worth a test.
    """
    sla = _latency_target()
    sla.agents = ["rt-a", "rt-absent-from-cloudwatch"]
    svc = _svc(monkeypatch, FakeTable(rows=[_sla_row(sla)]))
    # _NARROW_SERIES carries rt-a only, so exactly one of the two named runtimes is
    # measurable - the partial-match case.
    monkeypatch.setattr(
        svc, "_cw", lambda: FakeCloudWatch(series=_NARROW_SERIES, datapoints=True)
    )

    compliance = _compliance(svc, sla)

    assert compliance is not None, (
        "a target where SOME named runtime has a series must still evaluate - refusing "
        "would make one undeployed agent dark the whole cohort"
    )
    assert compliance.agents == ["rt-a", "rt-absent-from-cloudwatch"], (
        "the declared scope must travel in full; silently shrinking it to the measured "
        f"subset would hide the coverage gap instead of exposing it. got {compliance.agents}"
    )
    # And the model's own description must keep saying so, or the next reader takes the
    # list for coverage. Asserted on the field description because that is what a consumer
    # reads from the OpenAPI schema.
    desc = SLACompliance.model_fields["agents"].description or ""
    assert "DECLARES" in desc and "coverage" in desc, (
        "the agents field description no longer warns that it is scope, not coverage"
    )

"""The liveness contract the AI Ops census tiles are built on.

The new census UI renders one tile per fleet/SLA/on-call/MTTR figure and has to decide,
per tile, between three renderings that look nothing alike:

  * a number             -> render it, badge it Live
  * `null`               -> render "not measured", no badge, no colour
  * `0` / `0.0`          -> render it, badge it Live, colour it as a BAD measurement

So `null` has to mean "nobody measured this" and ONLY that, and a measured zero has to
survive the trip to the wire intact. The two are one character apart in JSON and opposite
in meaning: `pct_healthy: 0` is a total fleet outage a reader must page on, while
`pct_healthy: null` is a health probe that returned no datapoints - operationally
uneventful, and the account's actual state today.

Every assertion here is paired with its own negative case for that reason. A tempting
`value or None` / `if not value` anywhere on these paths satisfies the null half and
silently erases the outage half; only the pair can tell the two fixes apart.

`shifts_defined` is the same distinction expressed as an int rather than a percentage:
`0` means no rotation was ever configured (not an incident), `None` would mean the rota
store could not be counted, and the UI paints a red coverage alarm for one and not the
other. It must therefore be an int, not a falsy-equivalent None, whenever the store was
actually read.

Sibling files: test_govern_operations_store_provenance.py (which of the four store states
a read landed in) and test_govern_operations_unmeasured_percentages.py (how those states
reach the percentage fields). This file pins the subset the census UI depends on, and is
deliberately redundant with them where the UI's contract is narrower than the service's.
"""

import json
from datetime import datetime, timedelta

import pytest
from botocore.exceptions import ClientError

from core.ttl_cache import clear_all
from models.govern_operations import (
    AgentHealthRecord,
    AgentHealthStatus,
    FleetStatusResponse,
    FleetStatusSummary,
    Incident,
    IncidentsListResponse,
)
from services.govern_operations_service import GovernOperationsService


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    """get_or_load is module-level and keyed on region/table name, so without this two
    tests sharing the fake table name would read each other's payloads and the results
    would depend on collection order."""
    clear_all()
    yield
    clear_all()


class EmptyTable:
    """Reachable, zero rows: a MEASURED zero, and the live account's actual state."""

    def query(self, **kwargs):
        return {"Items": []}


class ExplodingTable:
    """Unreadable: missing, denied or throttled. Not a measurement of anything."""

    def query(self, **kwargs):
        raise ClientError(
            {"Error": {"Code": "ResourceNotFoundException", "Message": "no such table"}},
            "Query",
        )


def _svc(monkeypatch, table=None) -> GovernOperationsService:
    svc = GovernOperationsService(table_name="ops-table", region="us-east-2")
    monkeypatch.setattr(svc, "_get_table", lambda: table if table is not None else EmptyTable())
    return svc


def _agent(idx: int, status: AgentHealthStatus, score: int = 0) -> AgentHealthRecord:
    return AgentHealthRecord(
        agent_id=f"agent-{idx}",
        agent_name=f"agent {idx}",
        platform="agentcore",
        status=status,
        health_score=score,
    )


def _with_agents(monkeypatch, svc, agents, live=True, source="cloudwatch"):
    """_fetch_all_agents_health reaches Bedrock, AgentCore and CloudWatch; the fleet
    aggregation under test is pure once the roster is supplied."""
    monkeypatch.setattr(svc, "_fetch_all_agents_health", lambda: (agents, live, source))


class _FakeAlerts:
    """get_active_alerts hits CloudWatch DescribeAlarms; _compute_metrics_summary reads
    only `.total` off it."""

    total = 0
    live = True
    note = None


# --- 1 + 2: the pair. A null fleet ratio and a measured zero are different facts. -----


def test_an_all_unknown_fleet_publishes_a_null_ratio_not_a_zero(monkeypatch):
    """The census "Fleet healthy" tile. Every discovered agent resolves to UNKNOWN (the
    CloudWatch health probe returns no datapoints), so `healthy` is 0 and a `total > 0`
    guard alone published 0% healthy - a fabricated total outage."""
    svc = _svc(monkeypatch)
    _with_agents(monkeypatch, svc, [_agent(i, AgentHealthStatus.UNKNOWN) for i in range(29)])

    resp = svc._fetch_fleet_status()

    assert resp.summary.total == 29
    assert resp.summary.unknown == 29, "the whole roster must land in `unknown`"
    assert resp.summary.unknown == resp.summary.total
    assert resp.summary.pct_healthy is None
    assert resp.summary.pct_healthy != 0.0, "0.0 here would read as a total fleet outage"
    # The roster itself WAS measured, so the response stays live - which is exactly why
    # the percentage could not be allowed to remain a number.
    assert resp.live is True
    assert "UNKNOWN health" in resp.note


def test_a_genuinely_all_down_fleet_still_publishes_a_measured_zero(monkeypatch):
    """The negative case, and the reason the null above cannot be implemented as
    `pct_healthy or None`. This fleet WAS measured and the answer is 0% - the one number
    on the tile a reader has to act on. Erasing it would be a worse bug than the one the
    null fixes."""
    svc = _svc(monkeypatch)
    _with_agents(monkeypatch, svc, [_agent(i, AgentHealthStatus.DOWN) for i in range(4)])

    resp = svc._fetch_fleet_status()

    assert resp.summary.down == 4
    assert resp.summary.unknown == 0
    assert resp.summary.pct_healthy == 0.0
    assert resp.summary.pct_healthy is not None, "a measured outage must not be nulled out"
    assert isinstance(resp.summary.pct_healthy, float)
    # Nothing to disclose: this was measured, and the measurement is bad news.
    assert resp.note is None
    # The consumer gate therefore has to be `is not None` / `typeof === 'number'`. Pinned
    # as an explicit key on the wire so a captured response documents the state.
    payload = resp.model_dump(mode="json")
    assert payload["summary"]["pct_healthy"] == 0.0
    assert "pct_healthy" in payload["summary"]


# --- 3: SLA compliance, the same distinction one model over ---------------------------


def test_an_empty_sla_store_publishes_a_null_compliance_rate(monkeypatch):
    """Zero SLA targets defined is the account's state. 0% compliance is the most alarming
    value in the range and it would be published for "there is nothing to comply with"."""
    svc = _svc(monkeypatch)

    resp = svc.list_slas()

    assert resp.slas == []
    assert resp.overall_compliance_pct is None
    assert resp.overall_compliance_pct != 0.0
    # A reachable store with no rows measured something, so the badge stays Live and the
    # number beside it therefore has to be honest.
    assert resp.live is True
    assert "nothing to evaluate" in resp.note
    assert "overall_compliance_pct" in resp.model_dump(mode="json")


def test_an_evaluated_sla_still_publishes_a_number(monkeypatch):
    """Negative case for the null above: a real compliance rate must reach the tile.

    The target row goes through the real loader; only _compute_sla_compliance is faked,
    because that is the arm that reaches CloudWatch. So `overall_compliance_pct` below is
    computed by the code under test rather than handed to it.
    """
    from models.govern_operations import SLACompliance, SLAStatus

    now = datetime.utcnow()
    row = {
        "pk": "SLA_TARGET",
        "sk": "2026-09-01T00:00:00#sla-1",
        "id": "sla-1",
        "data": json.dumps(
            {
                "id": "sla-1",
                "name": "availability",
                "metric_type": "availability",
                "target_value": 99.9,
                "target_unit": "percent",
            }
        ),
    }

    class Table:
        def query(self, **kwargs):
            return {"Items": [row]}

    svc = _svc(monkeypatch, Table())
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

    resp = svc._fetch_slas()

    assert resp.total == 1
    assert resp.overall_compliance_pct == 100.0
    assert resp.live is True


# --- 4: shifts_defined is an int, because 0 and None mean opposite things -------------


def test_a_reachable_empty_rota_publishes_a_counted_zero(monkeypatch):
    """"Never configured" vs "cannot count". The census on-call tile paints a red coverage
    alarm only for the second, and previously had to parse `note` prose to tell them apart
    - so it alarmed on both and told tenants with no rotation that they had an uncovered
    shift."""
    svc = _svc(monkeypatch)

    resp = svc._fetch_current_oncall()

    assert resp.shifts_defined == 0
    assert resp.shifts_defined is not None, "None would mean the rota could not be counted"
    assert isinstance(resp.shifts_defined, int)
    assert not isinstance(resp.shifts_defined, bool), "a bool would compare == 0 and mislead"
    assert resp.primary is None
    # The store answered, so this is a measurement of an empty rota.
    assert resp.live is True
    assert resp.source == "dynamodb"
    assert "shifts_defined" in resp.model_dump(mode="json")


def test_a_stored_rota_with_a_coverage_gap_counts_its_shifts(monkeypatch):
    """The negative case that makes the count load-bearing: shifts exist, none covers this
    hour. `shifts_defined > 0` with `primary is None` is the real coverage gap."""
    past_start = (datetime.utcnow() - timedelta(days=9)).isoformat()
    past_end = (datetime.utcnow() - timedelta(days=8)).isoformat()
    rows = [
        {
            "pk": "ONCALL",
            "sk": f"2026-09-01T00:00:00#shift-{i}",
            "id": f"shift-{i}",
            "data": json.dumps(
                {
                    "id": f"shift-{i}",
                    "schedule_name": "primary rotation",
                    "person": {
                        "id": f"user-{i}",
                        "name": f"person {i}",
                        "email": f"person{i}@example.com",
                    },
                    "start_time": past_start,
                    "end_time": past_end,
                }
            ),
        }
        for i in range(3)
    ]

    class Table:
        def query(self, **kwargs):
            return {"Items": rows}

    svc = _svc(monkeypatch, Table())

    resp = svc._fetch_current_oncall()

    assert resp.shifts_defined == 3
    assert resp.primary is None, "none of the stored shifts covers now"
    assert "nobody is on call right now" in resp.note


def test_an_unreadable_rota_disqualifies_its_own_zero_via_provenance(monkeypatch):
    """The other half of the int contract, and a sharp edge for the UI.

    `shifts_defined` does NOT go None when the store is unreachable - it counts the
    post-fallback list, which is empty, so a failed read publishes the same `0` as a
    genuinely empty rota. The distinction is carried by `live` / `source`, not by the int,
    so the census tile must gate on BOTH: `0` means "never configured" only when
    `live is True`. Pinned here because reading `shifts_defined === 0` alone would tell a
    tenant with an unreadable rota that they never configured one.
    """
    svc = _svc(monkeypatch, ExplodingTable())

    resp = svc._fetch_current_oncall()

    assert resp.shifts_defined == 0, "documents the edge: the int alone cannot be trusted"
    assert resp.live is False, "a failed read is not a measurement of an empty rota"
    assert resp.source == "memory"
    assert "unreachable" in resp.note


# --- 5: MTTR. "No incident was ever resolved" is not a 0-minute recovery. -------------


def test_mttr_is_null_when_nothing_has_been_resolved(monkeypatch):
    """0.0 rendered "0m" in success green under a Live badge - the most flattering possible
    reading of "no incident has ever been resolved"."""
    svc = _svc(monkeypatch)
    open_incident = Incident(title="still open")
    monkeypatch.setattr(
        svc,
        "_fetch_incidents",
        lambda **kw: IncidentsListResponse(
            incidents=[open_incident], total=1, live=True, source="dynamodb"
        ),
    )
    monkeypatch.setattr(svc, "get_active_alerts", lambda: _FakeAlerts())
    _with_agents(monkeypatch, svc, [])

    resp = svc._compute_metrics_summary()

    assert resp.summary.incident_count_30d == 1, "the incident exists; only its TTR does not"
    assert resp.summary.mttr_minutes is None
    assert resp.summary.mttr_minutes != 0.0
    assert "mttr_minutes" in resp.model_dump(mode="json")["summary"]


def test_a_resolved_incident_still_produces_a_measured_mttr(monkeypatch):
    """Negative case. The null must come from an empty set of resolved incidents, not from
    a falsy average - a genuine 0-minute TTR is a number, and so is a small one."""
    svc = _svc(monkeypatch)
    now = datetime.utcnow()
    resolved = Incident(title="fixed", resolved_at=now, ttr_minutes=42.0)
    monkeypatch.setattr(
        svc,
        "_fetch_incidents",
        lambda **kw: IncidentsListResponse(
            incidents=[resolved], total=1, live=True, source="dynamodb"
        ),
    )
    monkeypatch.setattr(svc, "get_active_alerts", lambda: _FakeAlerts())
    _with_agents(monkeypatch, svc, [])

    resp = svc._compute_metrics_summary()

    assert resp.summary.mttr_minutes == 42.0


# --- 6: avg_health_score, which an UNKNOWN agent drags to a confident 0/100 -----------


def test_an_all_unknown_fleet_publishes_a_null_health_score(monkeypatch):
    """An UNKNOWN agent scores 0, so the mean over an all-UNKNOWN roster was a confident
    0/100 - "we graded your fleet and it failed" - rather than "we never graded it"."""
    svc = _svc(monkeypatch)
    _with_agents(monkeypatch, svc, [_agent(i, AgentHealthStatus.UNKNOWN, score=0) for i in range(29)])

    resp = svc._fetch_fleet_status()

    assert resp.summary.avg_health_score is None
    assert resp.summary.avg_health_score != 0
    assert "avg_health_score" in resp.model_dump(mode="json")["summary"]
    assert "null rather than 0" in resp.note


def test_one_measured_agent_is_enough_of_a_denominator(monkeypatch):
    """The gate is `unknown >= total`, not `unknown > 0`. One agent with a determined
    status is a denominator, so both figures are reported rather than withheld - the
    scored mean still divides by the FULL roster, which is a deliberate choice this pins."""
    svc = _svc(monkeypatch)
    _with_agents(
        monkeypatch,
        svc,
        [
            _agent(0, AgentHealthStatus.HEALTHY, score=90),
            _agent(1, AgentHealthStatus.UNKNOWN, score=0),
            _agent(2, AgentHealthStatus.UNKNOWN, score=0),
            _agent(3, AgentHealthStatus.UNKNOWN, score=0),
        ],
    )

    resp = svc._fetch_fleet_status()

    assert resp.summary.pct_healthy == 25.0
    assert resp.summary.avg_health_score == 22.5
    assert resp.note is None


# --- the derived metric must forward the null, not re-grade it ------------------------


def test_availability_forwards_the_fleet_null_rather_than_re_deriving_it(monkeypatch):
    """The census reads fleet_health_pct from a second endpoint. It must not be possible
    for the fleet card to say "not measured" and the metrics card to print a number for
    the same quantity at the same moment."""
    svc = _svc(monkeypatch)
    monkeypatch.setattr(
        svc,
        "_fetch_fleet_status",
        lambda: FleetStatusResponse(
            summary=FleetStatusSummary(total=29, unknown=29, pct_healthy=None),
            live=True,
            source="cloudwatch",
        ),
    )
    monkeypatch.setattr(svc, "get_active_alerts", lambda: _FakeAlerts())

    resp = svc._compute_metrics_summary()

    # round(None) raises, so a missing guard 500s the endpoint rather than lying.
    assert resp.summary.fleet_health_pct is None
    assert resp.summary.sla_compliance_pct is None


def test_a_measured_outage_reaches_availability_too(monkeypatch):
    """And the paired negative: the 0.0 has to survive the same hop."""
    svc = _svc(monkeypatch)
    monkeypatch.setattr(
        svc,
        "_fetch_fleet_status",
        lambda: FleetStatusResponse(
            summary=FleetStatusSummary(total=4, healthy=0, down=4, pct_healthy=0.0),
            live=True,
            source="cloudwatch",
        ),
    )
    monkeypatch.setattr(svc, "get_active_alerts", lambda: _FakeAlerts())

    resp = svc._compute_metrics_summary()

    assert resp.summary.fleet_health_pct == 0.0
    assert resp.summary.fleet_health_pct is not None


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))

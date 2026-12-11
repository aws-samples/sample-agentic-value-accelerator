"""The last two Operations percentages that could not say "not measured".

`OperationsMetricsSummary` had five metrics converted to `Optional[float] = None` -
`mttr_minutes`, `mttd_minutes`, `cfr_pct`, `fleet_health_pct`, `sla_compliance_pct` - but the
two fields those last two are *derived from* were left as plain floats, so the lie was only
moved one hop upstream:

  * `FleetStatusSummary.pct_healthy` was `float = 0.0` and `_fetch_fleet_status` guarded only
    on `total > 0`. Every one of the account's discovered agents resolves to UNKNOWN health
    (the CloudWatch health probe returns no datapoints), so `healthy` is 0 and the field
    published **0% healthy - a total fleet outage** for a fleet whose health was never
    determined. `fleet_health_pct` was correct only because `_compute_metrics_summary`
    re-applied the gate by hand; anything reading `/operations/fleet/status` got the 0.0.

  * `SLAListResponse.overall_compliance_pct` was `float = 0.0`, so with nothing evaluated it
    published **0% compliance** - the most alarming value in the range - for "there is
    nothing to comply with". The response note said in words that the number was a
    schema-required placeholder, and a note beside a number does not stop the number being
    read.

The two negative cases are the point of this file:

  * `test_a_fleet_that_is_genuinely_all_down_reports_a_measured_zero` - 0.0 must survive when
    it IS the measurement. A `None if not pct_healthy` shortcut would erase a real outage,
    and every consumer gate therefore has to be `is not None` / `typeof === 'number'`, never
    truthiness.
  * `test_the_compliance_report_forwards_the_null_instead_of_rejecting_it` - the report
    forwards the list's value verbatim, so making only the list Optional would have made
    `GET /operations/sla/compliance` raise a pydantic ValidationError on the None. Two
    models had to move together.
"""

import pytest

from core.ttl_cache import clear_all
from models.govern_operations import (
    AgentHealthRecord,
    AgentHealthStatus,
    FleetStatusResponse,
    FleetStatusSummary,
)
from services.govern_operations_service import GovernOperationsService


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    """get_or_load is module-level and keyed on region/table, so two tests using the same
    fake table name would otherwise read each other's fleet payloads."""
    clear_all()
    yield
    clear_all()


class EmptyTable:
    """Reachable, zero rows - a measured zero, which is the live account's state."""

    def query(self, **kwargs):
        return {"Items": []}


def _svc(monkeypatch, table=None) -> GovernOperationsService:
    svc = GovernOperationsService(table_name="ops-table", region="us-east-2")
    monkeypatch.setattr(svc, "_get_table", lambda: table or EmptyTable())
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
    monkeypatch.setattr(svc, "_fetch_all_agents_health", lambda: (agents, live, source))


# --- fleet health: the two unmeasured states -----------------------------------------


def test_an_all_unknown_fleet_reports_null_health_not_a_total_outage(monkeypatch):
    """The live state. 36 agents exist, nothing measured any of their health."""
    svc = _svc(monkeypatch)
    _with_agents(monkeypatch, svc, [_agent(i, AgentHealthStatus.UNKNOWN) for i in range(36)])

    resp = svc._fetch_fleet_status()

    assert resp.summary.total == 36
    assert resp.summary.unknown == 36
    assert resp.summary.pct_healthy is None
    assert resp.summary.avg_health_score is None
    # The reader has to be told WHICH unmeasured state this is - "no agents" and "agents
    # whose health nobody could determine" are different facts about the account.
    assert "36 discovered agent(s) report UNKNOWN health" in resp.note
    assert "null rather than 0" in resp.note
    # Still a measurement of the fleet ROSTER, so the response stays live.
    assert resp.live is True


def test_a_fleet_with_no_agents_says_there_is_no_denominator(monkeypatch):
    svc = _svc(monkeypatch)
    _with_agents(monkeypatch, svc, [])

    resp = svc._fetch_fleet_status()

    assert resp.summary.total == 0
    assert resp.summary.pct_healthy is None
    assert resp.summary.avg_health_score is None
    assert "No agents were discovered" in resp.note
    assert "no denominator" in resp.note


# --- fleet health: the negative cases, which is where a lazy fix breaks --------------


def test_a_fleet_that_is_genuinely_all_down_reports_a_measured_zero(monkeypatch):
    """0.0 is the truth here and must survive. `None if not pct_healthy` would erase a real
    total outage - the one number on this card a reader must act on."""
    svc = _svc(monkeypatch)
    _with_agents(monkeypatch, svc, [_agent(i, AgentHealthStatus.DOWN) for i in range(4)])

    resp = svc._fetch_fleet_status()

    assert resp.summary.down == 4
    assert resp.summary.unknown == 0
    assert resp.summary.pct_healthy == 0.0
    assert resp.summary.pct_healthy is not None
    assert resp.summary.avg_health_score == 0.0
    # Nothing to disclose: this fleet was measured, and the answer is bad.
    assert resp.note is None


def test_a_partly_unknown_fleet_is_still_measured(monkeypatch):
    """`unknown >= total` is the gate, not `unknown > 0`. One agent with a determined health
    status is a denominator, so the ratio is reported rather than withheld."""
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


def test_the_wire_carries_an_explicit_null_rather_than_omitting_the_field(monkeypatch):
    """The frontend types these `number | null` and gates on `typeof === 'number'`. A missing
    key and an explicit null both satisfy that, but the null is what documents the state in
    a captured response, so exclude_none must not be in play on this path."""
    svc = _svc(monkeypatch)
    _with_agents(monkeypatch, svc, [_agent(0, AgentHealthStatus.UNKNOWN)])

    payload = svc.get_fleet_status().model_dump(mode="json")

    assert payload["summary"]["pct_healthy"] is None
    assert payload["summary"]["avg_health_score"] is None
    assert "pct_healthy" in payload["summary"]


# --- the derived metric now forwards rather than re-deriving -------------------------


def test_fleet_health_pct_forwards_the_fleet_null_without_re_deriving_it(monkeypatch):
    """_compute_metrics_summary used to re-apply `total == 0 or unknown >= total` itself,
    which is the same rule written twice and free to drift. It reads pct_healthy now, so a
    fleet payload that says "not measured" cannot be graded into a number downstream."""
    svc = _svc(monkeypatch)
    monkeypatch.setattr(
        svc,
        "_fetch_fleet_status",
        lambda: FleetStatusResponse(
            summary=FleetStatusSummary(total=36, unknown=36, pct_healthy=None),
            live=True,
            source="cloudwatch",
        ),
    )
    # get_active_alerts reaches CloudWatch; only `.total` is read here.
    monkeypatch.setattr(svc, "get_active_alerts", lambda: _FakeAlerts())

    resp = svc._compute_metrics_summary()

    assert resp.summary.fleet_health_pct is None
    # round(None) raises, so a missing guard here would 500 the endpoint rather than lie.
    assert resp.summary.sla_compliance_pct is None


def test_a_measured_fleet_ratio_still_reaches_fleet_health_pct(monkeypatch):
    """Negative case for the forward: the value must not be dropped along with the null."""
    svc = _svc(monkeypatch)
    monkeypatch.setattr(
        svc,
        "_fetch_fleet_status",
        lambda: FleetStatusResponse(
            summary=FleetStatusSummary(total=4, healthy=1, unknown=3, pct_healthy=25.0),
            live=True,
            source="cloudwatch",
        ),
    )
    monkeypatch.setattr(svc, "get_active_alerts", lambda: _FakeAlerts())

    resp = svc._compute_metrics_summary()

    assert resp.summary.fleet_health_pct == 25.0


class _FakeAlerts:
    total = 0
    live = True
    note = None


# --- SLA compliance: 0% is not "nothing to comply with" ------------------------------


def test_no_sla_targets_yields_a_null_compliance_rate_not_zero_percent(monkeypatch):
    """The live account's state: zero SLA targets defined."""
    svc = _svc(monkeypatch)

    resp = svc.list_slas()

    assert resp.slas == []
    assert resp.overall_compliance_pct is None
    assert "nothing to evaluate" in resp.note
    assert "null rather than 0%" in resp.note
    # A reachable store with no rows measured something, so this stays live - which is
    # precisely why the percentage could not be allowed to stay 0.0.
    assert resp.live is True


def test_the_note_no_longer_excuses_a_placeholder_number(monkeypatch):
    """The old note read "overall_compliance_pct=0.0 ... placeholders required by the
    response schema". The schema no longer requires it, so the excuse must be gone."""
    svc = _svc(monkeypatch)

    resp = svc.list_slas()

    assert "overall_compliance_pct=0.0" not in resp.note


def test_the_compliance_report_forwards_the_null_instead_of_rejecting_it(monkeypatch):
    """get_sla_compliance_report passes list_slas' value straight through, so leaving
    SLAComplianceReportResponse.overall_compliance_pct a non-Optional float would have
    turned this into a pydantic ValidationError - a 500 on GET /operations/sla/compliance."""
    svc = _svc(monkeypatch)

    resp = svc.get_sla_compliance_report(days=30)

    assert resp.overall_compliance_pct is None
    assert resp.avg_error_budget_remaining_pct is None
    assert "both null rather than stand-in values" in resp.note


def test_the_report_and_the_list_cannot_disagree_about_compliance(monkeypatch):
    """One value, two endpoints. The report forwards rather than recomputing, so the two
    have to be byte-identical including in the unmeasured case."""
    svc = _svc(monkeypatch)

    listed = svc.list_slas()
    report = svc.get_sla_compliance_report(days=30)

    assert report.overall_compliance_pct == listed.overall_compliance_pct

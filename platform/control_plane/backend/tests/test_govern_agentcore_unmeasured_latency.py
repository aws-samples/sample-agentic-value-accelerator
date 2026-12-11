"""AN UNMEASURED LATENCY IS NOT 0ms, AND "81 of 81 MEASURED" MUST BE ABLE TO BE FALSE.

`GatewayMetric` / `MemoryMetric` / `ResourceUsageMetric` declared their latency, duration,
target-execution and usage-hour families as non-Optional `float = 0.0`, and all three
fetchers coerced an empty CloudWatch series the same way (`sum(vals) if vals else 0.0`).
Two DIFFERENT paths reached the fabricated zero and both are exercised below, because
fixing only the empty-series arm leaves the dominant one in place:

  1. MODEL DEFAULT — the gateway key was discovered through some OTHER metric, so no query
     for this family was ever built and the field kept `0.0`.
  2. QUERIED AND EMPTY — the query ran and CloudWatch returned no datapoints.

BOTH paths are live, measured by me 2026-11-02 in us-east-1, each read named:

  * paginated `list_metrics` (which series EXIST): 81 gateway-dimensioned keys; 81 carry
    Latency, 37 Duration, 6 TargetExecutionTime. 75 keys could therefore only ever hold
    the model default for target-exec — path 1 is the dominant one, not the edge case.
  * `_fetch_gateway_metrics(days=7)` against live CloudWatch (which series hold a
    DATAPOINT in the rendered window): latency 73 of 81, duration 29 of 81, target-exec
    0 of 81.

So "Avg Target Exec" rendered a literal 0.0 ms under a `LiveDataBadge source="CloudWatch"`
and the mean duration computed 3364.86 ms where the 29 gateways that answered averaged
9398.39 ms. Worse, the frontend's measured/total disclosure (`avgMeasured`,
AgentCoreObservability.tsx) filters on `typeof v === 'number'`, which 0.0 passes, so
`measured === total` by construction and the coverage line could only ever say "81 of 81
gateways measured". A disclosure that cannot report a shortfall is the same defect class
as a gate that cannot fail.

WHAT IS DELIBERATELY *NOT* CHANGED, so nobody "fixes" it later: the COUNT families
(Invocations / Throttles / SystemErrors / UserErrors / CreationCount / TargetType) keep
`int = 0`. They are `Sum` statistics over metrics AWS emits once per event, and CloudWatch
only creates a series once something is published to it, so an absent series is an absence
of events. `test_an_absent_count_series_stays_a_measured_zero` pins that half, and the two
halves are asserted against the SAME fixture so a blanket "make everything Optional"
change fails too.

The arithmetic is pinned, not just the shape: the fixture is built so the old `|| 0`
denominator produces 20.0ms where the honest mean is 80.0ms, and both numbers are asserted.

Hand-rolled fakes, matching test_govern_agentcore_dedup.py — this repo uses neither moto
nor responses.
"""

from typing import Any, Dict, List, Optional, Sequence, Tuple

import pytest

from core.ttl_cache import clear_all
from models.govern_agentcore import GatewayMetric, MemoryMetric, ResourceUsageMetric
from services.govern_agentcore_service import GovernAgentCoreService

# (metric name, dimensions, {stat: datapoint values})
Series = Tuple[str, List[dict], Dict[str, List[float]]]


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    clear_all()
    yield
    clear_all()


def _fingerprint(dims: Sequence[dict]) -> tuple:
    return tuple(sorted((d["Name"], d["Value"]) for d in dims))


class _FakePaginator:
    def __init__(self, series: List[Series]):
        self.series = series

    def paginate(self, Namespace: str, MetricName: str):
        yield {
            "Metrics": [
                {"Namespace": Namespace, "MetricName": MetricName, "Dimensions": dims}
                for (name, dims, _vals) in self.series
                if name == MetricName
            ]
        }


class FakeCloudWatch:
    """list_metrics from a fixture; get_metric_data answers PER STAT from the same fixture.

    Per-stat is load-bearing: the gateway fetcher issues Average/p50/p90/p99 for every
    latency family, and a dimension set that publishes an Average but no p99 is ordinary.
    A stat with no entry answers `[]`, exactly as CloudWatch does.
    """

    def __init__(self, series: List[Series]):
        self.series = series
        self.queries: List[dict] = []

    def get_paginator(self, operation_name: str) -> _FakePaginator:
        assert operation_name == "list_metrics", operation_name
        return _FakePaginator(self.series)

    def get_metric_data(self, MetricDataQueries, StartTime, EndTime) -> Dict[str, Any]:
        self.queries.extend(MetricDataQueries)
        out = []
        for q in MetricDataQueries:
            ms = q["MetricStat"]
            out.append({
                "Id": q["Id"],
                "Values": list(self._values(
                    ms["Metric"]["MetricName"], ms["Metric"]["Dimensions"], ms["Stat"],
                )),
            })
        return {"MetricDataResults": out}

    def _values(self, metric_name: str, dims: Sequence[dict], stat: str) -> List[float]:
        want = _fingerprint(dims)
        for (name, series_dims, by_stat) in self.series:
            if name == metric_name and _fingerprint(series_dims) == want:
                return by_stat.get(stat, [])
        return []


def _svc(monkeypatch, cw: FakeCloudWatch) -> GovernAgentCoreService:
    svc = GovernAgentCoreService(region="us-east-1")
    monkeypatch.setattr(svc, "_cloudwatch", lambda: cw)
    return svc


# ───────────────────────── gateway fixture ─────────────────────────
#
# Four keys, one per reachable state. Shaped so the OLD code and the NEW code disagree on a
# printed number, not just on a type.
#
#   alpha  every family measured                      target-exec 80ms
#   beta   NO Duration and NO TargetExecutionTime series at all   -> model-default path
#   gamma  TargetExecutionTime series present and EMPTY           -> queried-empty path
#   delta  Invocations series present and EMPTY (count stays 0),
#          Latency MEASURED at exactly 0.0 (must survive as 0.0, not become None)

_OP = "InvokeTool"


def _dims(gateway: str) -> List[dict]:
    return [
        {"Name": "Operation", "Value": _OP},
        {"Name": "Name", "Value": gateway},
    ]


def _gateway_fixture() -> List[Series]:
    return [
        # alpha — fully measured
        ("Invocations", _dims("gw-alpha"), {"Sum": [100.0]}),
        ("Latency", _dims("gw-alpha"), {"Average": [120.0], "p99": [400.0]}),
        ("Duration", _dims("gw-alpha"), {"Average": [90.0]}),
        ("TargetExecutionTime", _dims("gw-alpha"), {"Average": [80.0]}),
        # beta — Latency only. No Duration / TargetExecutionTime series EXISTS, so no query
        # is built for them and the field can only be whatever the model defaults to.
        ("Invocations", _dims("gw-beta"), {"Sum": [50.0]}),
        ("Latency", _dims("gw-beta"), {"Average": [360.0]}),
        # gamma — the series exist and hold nothing.
        ("Invocations", _dims("gw-gamma"), {"Sum": [30.0]}),
        ("Latency", _dims("gw-gamma"), {}),
        ("TargetExecutionTime", _dims("gw-gamma"), {}),
        # delta — empty count series, and a MEASURED zero latency.
        ("Invocations", _dims("gw-delta"), {}),
        ("Throttles", _dims("gw-delta"), {"Sum": [0.0]}),
        ("Latency", _dims("gw-delta"), {"Average": [0.0]}),
    ]


def _gw(resp) -> Dict[str, Any]:
    return {g.name: g for g in resp.by_gateway}


# ───────────────────────── the model declarations ─────────────────────────


def test_the_models_default_the_latency_families_to_none_not_zero():
    """The model default IS the live path (75 of 81 gateway keys on this estate), so a
    revert of the model alone — with the fetchers left correct — must still fail."""
    gm = GatewayMetric(operation=_OP)
    for field in (
        "latency_avg_ms", "latency_p50_ms", "latency_p90_ms", "latency_p99_ms",
        "duration_avg_ms", "duration_p50_ms", "duration_p90_ms", "duration_p99_ms",
        "target_execution_time_avg_ms", "target_execution_time_p50_ms",
        "target_execution_time_p90_ms", "target_execution_time_p99_ms",
    ):
        assert getattr(gm, field) is None, f"GatewayMetric.{field} defaults to a fabricated value"

    mm = MemoryMetric()
    for field in ("latency_avg_ms", "latency_p50_ms", "latency_p90_ms", "latency_p99_ms"):
        assert getattr(mm, field) is None, f"MemoryMetric.{field} defaults to a fabricated value"

    ru = ResourceUsageMetric(service="s", resource="r", name="n")
    assert ru.cpu_vcpu_hours is None
    assert ru.memory_gb_hours is None


def test_the_count_families_still_default_to_zero():
    """The other half of the contract, asserted so a blanket Optional sweep fails here.
    An absent `Sum` series over an event metric is an absence of events."""
    gm = GatewayMetric(operation=_OP)
    assert (gm.invocations, gm.throttles, gm.system_errors, gm.user_errors, gm.target_type_count) \
        == (0, 0, 0, 0, 0)
    mm = MemoryMetric()
    assert (mm.invocations, mm.system_errors, mm.user_errors, mm.creation_count) == (0, 0, 0, 0)


# ───────────────────────── gateway: the two paths ─────────────────────────


def test_a_family_with_no_series_at_all_is_none(monkeypatch):
    """PATH 1, the dominant live one. beta publishes Latency and nothing else, so no
    Duration or TargetExecutionTime query is ever built for it."""
    cw = FakeCloudWatch(_gateway_fixture())
    resp = _svc(monkeypatch, cw)._fetch_gateway_metrics(days=7)

    beta = _gw(resp)["gw-beta"]
    assert beta.latency_avg_ms == 360.0, "beta's own measurement must survive"
    assert beta.duration_avg_ms is None, "no Duration series exists; 0.0ms is not a reading"
    assert beta.target_execution_time_avg_ms is None, (
        "no TargetExecutionTime series exists; 0.0ms claims the fastest target on earth"
    )
    # And nothing queried it, which is what makes the model default the only possible source.
    queried = {
        (q["MetricStat"]["Metric"]["MetricName"],
         _fingerprint(q["MetricStat"]["Metric"]["Dimensions"]))
        for q in cw.queries
    }
    assert ("TargetExecutionTime", _fingerprint(_dims("gw-beta"))) not in queried


def test_a_queried_and_empty_series_is_none(monkeypatch):
    """PATH 2. gamma's Latency and TargetExecutionTime series exist and hold nothing."""
    resp = _svc(monkeypatch, FakeCloudWatch(_gateway_fixture()))._fetch_gateway_metrics(days=7)

    gamma = _gw(resp)["gw-gamma"]
    assert gamma.invocations == 30, "the key is per-family, not all-or-nothing"
    assert gamma.latency_avg_ms is None
    assert gamma.target_execution_time_avg_ms is None


def test_a_measured_zero_latency_stays_zero(monkeypatch):
    """The mirror image, and the reason measured-ness can never be truthiness. delta's
    Average Latency of 0.0 is a real datapoint; flattening it to None is the same class of
    error pointed the other way."""
    delta = _gw(_svc(monkeypatch, FakeCloudWatch(_gateway_fixture()))._fetch_gateway_metrics(days=7))["gw-delta"]
    assert delta.latency_avg_ms == 0.0
    assert delta.latency_avg_ms is not None


def test_an_absent_count_series_stays_a_measured_zero(monkeypatch):
    """delta's Invocations series answered with nothing, and for a `Sum` over an event
    metric that is a zero event count, not an unknown one. Throttles [0.0] is the
    explicitly-measured twin."""
    delta = _gw(_svc(monkeypatch, FakeCloudWatch(_gateway_fixture()))._fetch_gateway_metrics(days=7))["gw-delta"]
    assert delta.invocations == 0
    assert delta.throttles == 0


def test_the_honest_target_exec_mean_is_80_not_20(monkeypatch):
    """THE NUMBER. One of four keys published a TargetExecutionTime datapoint, at 80ms.

    Old code: (80 + 0 + 0 + 0) / 4 = 20.0ms, under a Live badge, with the coverage line
    reading "4 of 4 gateways measured". New: 80.0ms over a disclosed 1 of 4.
    """
    resp = _svc(monkeypatch, FakeCloudWatch(_gateway_fixture()))._fetch_gateway_metrics(days=7)

    vals = [g.target_execution_time_avg_ms for g in resp.by_gateway]
    assert len(vals) == 4, "fixture drifted; the denominator below is meaningless"
    measured = [v for v in vals if v is not None]

    assert measured == [80.0]
    assert sum(measured) / len(measured) == 80.0, "the honest mean"
    # The defect, stated as the arithmetic it produced. `v or 0` is exactly what the old
    # float-defaulted model handed every consumer.
    assert sum((v or 0.0) for v in vals) / len(vals) == 20.0
    assert 20.0 != 80.0  # degenerate-fixture guard: the two arms must actually differ


def test_the_note_discloses_the_per_family_shortfall(monkeypatch):
    """The envelope has to be able to SAY the coverage is partial — the half of this defect
    that no type change fixes."""
    resp = _svc(monkeypatch, FakeCloudWatch(_gateway_fixture()))._fetch_gateway_metrics(days=7)

    assert resp.live is True
    assert "4 gateway operation(s)" in resp.note
    assert "3 of 4 published a Latency datapoint" in resp.note
    assert "1 of 4 published a Duration datapoint" in resp.note
    assert "1 of 4 published a TargetExecutionTime datapoint" in resp.note
    assert "not measured rather than as 0ms" in resp.note


def test_a_fully_measured_gateway_set_carries_no_shortfall_caveat(monkeypatch):
    """Negative case: a caveat that does not apply is its own dishonesty."""
    series = [
        ("Invocations", _dims("gw-only"), {"Sum": [7.0]}),
        ("Latency", _dims("gw-only"), {"Average": [11.0]}),
        ("Duration", _dims("gw-only"), {"Average": [12.0]}),
        ("TargetExecutionTime", _dims("gw-only"), {"Average": [13.0]}),
    ]
    resp = _svc(monkeypatch, FakeCloudWatch(series))._fetch_gateway_metrics(days=7)
    assert resp.note == "1 gateway operation(s) with traffic."
    assert "not measured" not in resp.note


# ───────────────────────── memory ─────────────────────────


def _memory_fixture() -> List[Series]:
    def d(name: str) -> List[dict]:
        return [{"Name": "Name", "Value": name}]
    return [
        ("Invocations", d("mem-alpha"), {"Sum": [10.0]}),
        ("Latency", d("mem-alpha"), {"Average": [25.0]}),
        ("Invocations", d("mem-beta"), {"Sum": [5.0]}),
        ("Latency", d("mem-beta"), {}),                      # queried, empty
        ("Invocations", d("mem-gamma"), {}),                 # count -> measured 0
        ("Latency", d("mem-gamma"), {"Average": [0.0]}),     # measured zero survives
    ]


def test_memory_latency_is_none_when_nothing_was_published(monkeypatch):
    resp = _svc(monkeypatch, FakeCloudWatch(_memory_fixture()))._fetch_memory_metrics(days=7)
    by_name = {m.name: m for m in resp.by_memory}

    assert by_name["mem-alpha"].latency_avg_ms == 25.0
    assert by_name["mem-beta"].latency_avg_ms is None, "0ms under an AgentCore Live badge"
    assert by_name["mem-gamma"].latency_avg_ms == 0.0, "a measured zero is a measurement"
    assert by_name["mem-gamma"].invocations == 0, "count families keep their zero"

    vals = [m.latency_avg_ms for m in resp.by_memory]
    measured = [v for v in vals if v is not None]
    assert sum(measured) / len(measured) == 12.5, "the honest mean over the two that answered"
    assert sum((v or 0.0) for v in vals) / len(vals) == pytest.approx(8.3333, abs=1e-4)
    assert "2 of 3 published a Latency datapoint" in resp.note


# ───────────────────────── resource usage ─────────────────────────


def _resource_fixture() -> List[Series]:
    def d(res: str, name: str) -> List[dict]:
        return [
            {"Name": "Service", "Value": "AgentCore.Runtime"},
            {"Name": "Resource", "Value": res},
            {"Name": "Name", "Value": name},
        ]
    return [
        ("CPUUsed-vCPUHours", d("r-a", "n-a"), {"Sum": [1.5]}),
        ("MemoryUsed-GBHours", d("r-a", "n-a"), {"Sum": [3.0]}),
        # No MemoryUsed series at all for r-b. A container that burned 2 vCPU-hours did not
        # burn zero GB-hours, so 0.0 here is not merely unmeasured, it is impossible.
        ("CPUUsed-vCPUHours", d("r-b", "n-b"), {"Sum": [2.0]}),
        ("CPUUsed-vCPUHours", d("r-c", "n-c"), {}),           # queried, empty
        ("MemoryUsed-GBHours", d("r-c", "n-c"), {"Sum": [0.0]}),  # measured zero
    ]


def test_resource_usage_hours_are_none_when_unmeasured(monkeypatch):
    resp = _svc(monkeypatch, FakeCloudWatch(_resource_fixture()))._fetch_resource_usage(days=7)
    by_name = {r.name: r for r in resp.by_resource}

    assert (by_name["n-a"].cpu_vcpu_hours, by_name["n-a"].memory_gb_hours) == (1.5, 3.0)
    assert by_name["n-b"].cpu_vcpu_hours == 2.0
    assert by_name["n-b"].memory_gb_hours is None, "no GB-hours series exists for r-b"
    assert by_name["n-c"].cpu_vcpu_hours is None, "the vCPU-hours series held nothing"
    assert by_name["n-c"].memory_gb_hours == 0.0, "a measured zero survives"

    assert "2 of 3 published a vCPU-hours datapoint" in resp.note
    assert "2 published a GB-hours datapoint" in resp.note
    assert "not measured rather than as zero usage" in resp.note


def test_the_resource_ranking_survives_unmeasured_hours(monkeypatch):
    """`key=lambda x: x.cpu_vcpu_hours + x.memory_gb_hours` raises TypeError the moment one
    is None, so the null-safe ranking is load-bearing, not cosmetic."""
    resp = _svc(monkeypatch, FakeCloudWatch(_resource_fixture()))._fetch_resource_usage(days=7)
    assert [r.name for r in resp.by_resource] == ["n-a", "n-b", "n-c"]


def test_a_wholly_unmeasured_resource_ranks_last_not_as_idle(monkeypatch):
    def d(res: str, name: str) -> List[dict]:
        return [
            {"Name": "Service", "Value": "AgentCore.Runtime"},
            {"Name": "Resource", "Value": res},
            {"Name": "Name", "Value": name},
        ]
    series: List[Series] = [
        ("CPUUsed-vCPUHours", d("r-empty", "n-empty"), {}),
        ("MemoryUsed-GBHours", d("r-empty", "n-empty"), {}),
        ("CPUUsed-vCPUHours", d("r-small", "n-small"), {"Sum": [0.01]}),
    ]
    resp = _svc(monkeypatch, FakeCloudWatch(series))._fetch_resource_usage(days=7)
    assert [r.name for r in resp.by_resource] == ["n-small", "n-empty"]
    empty = resp.by_resource[-1]
    assert empty.cpu_vcpu_hours is None and empty.memory_gb_hours is None


# ───────────────────────── frontend coverage disclosure, in miniature ─────────────────────


def _avg_measured(values: List[Optional[float]]) -> Dict[str, Any]:
    """A faithful port of `avgMeasured` (AgentCoreObservability.tsx), which is the consumer
    the backend change exists to unblock. Asserting it HERE as well pins the end-to-end
    claim in one place: with `0.0` on the wire this function cannot report a shortfall.
    The TypeScript original is gated separately in
    frontend/src/tests/test_agentcore_unmeasured_latency.test.ts.
    """
    pop = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)]
    return {
        "value": (sum(pop) / len(pop)) if pop else None,
        "measured": len(pop),
        "total": len(values),
        "missing": len(values) - len(pop),
    }


def test_the_coverage_disclosure_can_now_report_a_shortfall(monkeypatch):
    """The second half of the title: before this change `measured == total` always, so
    "N of M measured" could only ever say "M of M"."""
    resp = _svc(monkeypatch, FakeCloudWatch(_gateway_fixture()))._fetch_gateway_metrics(days=7)
    a = _avg_measured([g.target_execution_time_avg_ms for g in resp.by_gateway])

    assert a == {"value": 80.0, "measured": 1, "total": 4, "missing": 3}
    assert a["missing"] > 0, "a disclosure that cannot report a shortfall is not a disclosure"


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))

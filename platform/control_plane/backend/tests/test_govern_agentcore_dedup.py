"""CloudWatch publishes each AgentCore runtime metric under TWO dimension sets.

    Name|Operation|Resource                 <- the per-runtime series
    ComputeType|Name|Operation|Resource     <- the same traffic, sliced by compute type

Both carry `Name`, so the collector's filter — `if "Name" not in dims: continue` — passed
both, gave each its own query id, and the rollup added both into the SAME runtime bucket.
Every runtime that publishes a ComputeType twin was counted twice.

Measured against live CloudWatch over a 7-day window, 29 runtimes:

    Invocations   29 narrow series + 16 twins   shipped 73  ->  true 44
    Errors                                      shipped 47  ->  true 31
                                                error rate 64%  ->  70.5%
    SystemErrors / Throttles                    0 either way (measured zeros)

Four downstream features divide by that denominator, so the fixture below reproduces the
same arithmetic in miniature: the narrow series sum to 44 invocations / 31 errors and the
twins add the 29 / 16 that used to be double-counted. Both numbers are asserted, so a
regression shows up as a WRONG NUMBER rather than as a shape change nobody notices.

The second defect covered here is one line down: `results[r["Id"]] = sum(vals) if vals
else 0.0`. A series that was queried and answered with no datapoints became a confident
0.0 — and for `errors` that is the most reassuring value available for the least
informative state. It is None now, and `beta` in the fixture holds a MEASURED zero to pin
the other half: 0 and None must not collapse into each other in either direction.

Hand-rolled fakes, matching test_govern_operations_store_provenance.py — this repo uses
neither moto nor responses.
"""

from typing import Any, Dict, List, Sequence, Tuple

import pytest

from core.ttl_cache import clear_all
from services.govern_agentcore_service import GovernAgentCoreService, _AGENT_METRICS

Series = Tuple[str, List[dict], List[float]]  # (metric name, dimensions, datapoint values)

_OP = "InvokeAgentRuntime"


@pytest.fixture(autouse=True)
def _no_cross_test_cache():
    """get_agent_metrics caches on (region, days) at module scope, so two tests using the
    same region would otherwise read each other's results."""
    clear_all()
    yield
    clear_all()


def _narrow(runtime: str) -> List[dict]:
    """The per-runtime dimension set — the only one that should ever be queried."""
    return [
        {"Name": "Name", "Value": f"{runtime}::DEFAULT"},
        {"Name": "Operation", "Value": _OP},
        {"Name": "Resource", "Value": f"{runtime}-endpoint"},
    ]


def _twin(runtime: str) -> List[dict]:
    """The ComputeType-sliced duplicate of the same traffic."""
    return [{"Name": "ComputeType", "Value": "ON_DEMAND"}] + _narrow(runtime)


def _fingerprint(dims: Sequence[dict]) -> tuple:
    return tuple(sorted((d["Name"], d["Value"]) for d in dims))


class _FakePaginator:
    def __init__(self, series: List[Series], repeat_pages: int = 1):
        self.series = series
        self.repeat_pages = repeat_pages

    def paginate(self, Namespace: str, MetricName: str):
        metrics = [
            {"Namespace": Namespace, "MetricName": MetricName, "Dimensions": dims}
            for (name, dims, _vals) in self.series
            if name == MetricName
        ]
        # repeat_pages > 1 replays the identical page, which is how a paginator can hand
        # back the same dimension set twice. Summing it twice is the same double-count
        # arriving by a different road.
        for _ in range(self.repeat_pages):
            yield {"Metrics": metrics}


class FakeCloudWatch:
    """A CloudWatch client that answers list_metrics from a series fixture and returns each
    series' datapoints from the SAME fixture — so a query built against the wrong dimension
    set gets the twin's values, exactly as the live API would.
    """

    def __init__(self, series: List[Series], repeat_pages: int = 1):
        self.series = series
        self.repeat_pages = repeat_pages
        self.queries: List[dict] = []  # every MetricDataQueries entry we were handed
        self.get_metric_data_calls = 0

    def get_paginator(self, operation_name: str) -> _FakePaginator:
        assert operation_name == "list_metrics", operation_name
        return _FakePaginator(self.series, self.repeat_pages)

    def get_metric_data(self, MetricDataQueries, StartTime, EndTime) -> Dict[str, Any]:
        self.get_metric_data_calls += 1
        self.queries.extend(MetricDataQueries)
        results = []
        for q in MetricDataQueries:
            metric = q["MetricStat"]["Metric"]
            results.append({
                "Id": q["Id"],
                "Values": list(self._values(metric["MetricName"], metric["Dimensions"])),
            })
        return {"MetricDataResults": results}

    def _values(self, metric_name: str, dims: Sequence[dict]) -> List[float]:
        want = _fingerprint(dims)
        for (name, series_dims, vals) in self.series:
            if name == metric_name and _fingerprint(series_dims) == want:
                return vals
        return []  # queried, and CloudWatch held nothing for it


# --- the fixture, scaled from the live measurement -------------------------------------
#
# alpha / beta publish a ComputeType twin; gamma / delta do not. delta publishes a full set
# of series and not one datapoint in any of them — a runtime that exists, is monitored, and
# has never been invoked in the window.

_NARROW_INVOCATIONS = {"alpha": 20.0, "beta": 15.0, "gamma": 9.0}   # sums to 44
_TWIN_INVOCATIONS = {"alpha": 20.0, "beta": 9.0}                    # the 29 that got added
_NARROW_ERRORS = {"alpha": 20.0, "beta": 8.0, "gamma": 3.0}         # sums to 31
_TWIN_ERRORS = {"alpha": 12.0, "beta": 4.0}                         # the 16 that got added


def _fleet_fixture() -> List[Series]:
    series: List[Series] = []
    for rt, val in _NARROW_INVOCATIONS.items():
        series.append(("Invocations", _narrow(rt), [val]))
    for rt, val in _TWIN_INVOCATIONS.items():
        series.append(("Invocations", _twin(rt), [val]))
    for rt, val in _NARROW_ERRORS.items():
        series.append(("Errors", _narrow(rt), [val]))
    for rt, val in _TWIN_ERRORS.items():
        series.append(("Errors", _twin(rt), [val]))
    # Latency: the twins carry DIFFERENT values, so a double-count does not just double the
    # average — it moves it. alpha would have read (1000+3000)/2 = 2000.
    series.append(("Latency", _narrow("alpha"), [1000.0]))
    series.append(("Latency", _twin("alpha"), [3000.0]))
    series.append(("Latency", _narrow("beta"), [2000.0]))
    series.append(("Latency", _twin("beta"), [4000.0]))
    series.append(("Latency", _narrow("gamma"), []))
    # Sessions: beta's zero is MEASURED. gamma's series answered with nothing.
    series.append(("Sessions", _narrow("alpha"), [4.0]))
    series.append(("Sessions", _narrow("beta"), [0.0]))
    series.append(("Sessions", _narrow("gamma"), []))
    # delta: present in every metric's list_metrics output, empty everywhere.
    for metric in _AGENT_METRICS:
        series.append((metric, _narrow("delta"), []))
        series.append((metric, _twin("delta"), []))
    return series


def _svc(monkeypatch, cw: FakeCloudWatch) -> GovernAgentCoreService:
    svc = GovernAgentCoreService(region="us-east-1")
    monkeypatch.setattr(svc, "_cloudwatch", lambda: cw)
    return svc


def _by_name(resp) -> Dict[str, Any]:
    return {a.runtime_name: a for a in resp.by_agent}


# --- the query list ---------------------------------------------------------------------


def test_no_query_carries_a_computetype_dimension(monkeypatch):
    """The fix itself. A ComputeType-dimensioned series must never be fetched at all."""
    cw = FakeCloudWatch(_fleet_fixture())
    _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    assert cw.queries, "nothing was queried, so this asserts nothing"
    for q in cw.queries:
        dim_names = {d["Name"] for d in q["MetricStat"]["Metric"]["Dimensions"]}
        assert "ComputeType" not in dim_names, (
            f"query {q['Id']} fetched the ComputeType twin: {dim_names}"
        )


def test_at_most_one_query_per_runtime_and_metric(monkeypatch):
    """The invariant the double-count broke. Two queries for one (runtime, metric) both
    land in the same bucket and are added, which is the whole defect."""
    cw = FakeCloudWatch(_fleet_fixture())
    _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    seen: Dict[Tuple[str, str], int] = {}
    for q in cw.queries:
        metric = q["MetricStat"]["Metric"]["MetricName"]
        dims = {d["Name"]: d["Value"] for d in q["MetricStat"]["Metric"]["Dimensions"]}
        runtime = dims["Name"].split("::", 1)[0]
        seen[(runtime, metric)] = seen.get((runtime, metric), 0) + 1

    duplicated = {k: n for k, n in seen.items() if n > 1}
    assert duplicated == {}, f"duplicate (runtime, metric) queries: {duplicated}"
    # Four runtimes, and every one of them publishes a narrow series for each of the four
    # metrics in _AGENT_METRICS. The ComputeType twins add nothing to this count.
    assert len(cw.queries) == 4 * len(_AGENT_METRICS) == 16


def test_an_identical_dimension_set_repeated_across_pages_is_queried_once(monkeypatch):
    """Same double-count, different road: a paginator replaying a page."""
    cw = FakeCloudWatch(_fleet_fixture(), repeat_pages=2)
    resp = _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    ids_per_key: Dict[Tuple[str, str], int] = {}
    for q in cw.queries:
        metric = q["MetricStat"]["Metric"]["MetricName"]
        dims = {d["Name"]: d["Value"] for d in q["MetricStat"]["Metric"]["Dimensions"]}
        key = (dims["Name"].split("::", 1)[0], metric)
        ids_per_key[key] = ids_per_key.get(key, 0) + 1
    assert set(ids_per_key.values()) == {1}
    assert _by_name(resp)["alpha"].invocations == 20


# --- the numbers -----------------------------------------------------------------------


def test_the_fixture_reproduces_the_shipped_double_count(monkeypatch):
    """Pins the FIXTURE, not the code: the twins have to carry the 29 / 16 that the old
    filter added, or the two tests below would pass against a fixture with nothing to
    double-count."""
    assert sum(_NARROW_INVOCATIONS.values()) == 44
    assert sum(_NARROW_INVOCATIONS.values()) + sum(_TWIN_INVOCATIONS.values()) == 73
    assert sum(_NARROW_ERRORS.values()) == 31
    assert sum(_NARROW_ERRORS.values()) + sum(_TWIN_ERRORS.values()) == 47


def test_the_deduplicated_per_runtime_totals_are_the_narrow_series(monkeypatch):
    cw = FakeCloudWatch(_fleet_fixture())
    resp = _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    agents = _by_name(resp)
    assert resp.live is True
    assert resp.source == "cloudwatch-agentcore"
    assert agents["alpha"].invocations == 20, "20 + the 20-invocation twin would be 40"
    assert agents["beta"].invocations == 15, "15 + the 9-invocation twin would be 24"
    assert agents["gamma"].invocations == 9, "gamma has no twin and never moved"
    assert agents["alpha"].errors == 20
    assert agents["beta"].errors == 8
    assert agents["gamma"].errors == 3


def test_the_fleet_denominator_is_44_not_73(monkeypatch):
    """The number four Tier 1 features divide by, and the error rate that falls out of it."""
    cw = FakeCloudWatch(_fleet_fixture())
    resp = _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    invocations = sum(a.invocations for a in resp.by_agent if a.invocations is not None)
    errors = sum(a.errors for a in resp.by_agent if a.errors is not None)

    assert invocations == 44, "73 means the ComputeType twins are being summed again"
    assert errors == 31, "47 means the same"
    assert round(errors / invocations * 100, 1) == 70.5, "64% was the double-counted rate"


def test_latency_is_averaged_over_measured_series_only(monkeypatch):
    cw = FakeCloudWatch(_fleet_fixture())
    resp = _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    agents = _by_name(resp)
    assert agents["alpha"].avg_latency_ms == 1000.0, (
        "2000.0 is (1000 + the 3000ms twin) / 2 — the twin pulling the average up"
    )
    assert agents["beta"].avg_latency_ms == 2000.0, "3000.0 would be the 4000ms twin again"
    assert agents["gamma"].avg_latency_ms is None, (
        "gamma's only latency series was empty; a 0ms average is not a measurement"
    )


# --- unmeasured is not zero -------------------------------------------------------------


def test_an_empty_series_is_none_not_zero(monkeypatch):
    """`sum(vals) if vals else 0.0` published a fabricated zero for every series CloudWatch
    answered with no datapoints — including `errors`, where zero reads as good news."""
    cw = FakeCloudWatch(_fleet_fixture())
    resp = _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    delta = _by_name(resp)["delta"]
    assert delta.invocations is None
    assert delta.errors is None
    assert delta.sessions is None
    assert delta.avg_latency_ms is None

    gamma = _by_name(resp)["gamma"]
    assert gamma.invocations == 9, "a runtime is per-metric, not all-or-nothing"
    assert gamma.sessions is None
    assert gamma.avg_latency_ms is None


def test_a_measured_zero_stays_zero(monkeypatch):
    """The mirror image, and the reason measured-ness can never be truthiness: beta's
    0 sessions is a real datapoint and must not be flattened into None."""
    cw = FakeCloudWatch(_fleet_fixture())
    resp = _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    beta = _by_name(resp)["beta"]
    assert beta.sessions == 0
    assert beta.sessions is not None


def test_the_sort_survives_unmeasured_invocations(monkeypatch):
    """`sort(key=lambda x: x.invocations, reverse=True)` raises TypeError the moment one of
    them is None, so the null-safe ordering is load-bearing, not cosmetic."""
    cw = FakeCloudWatch(_fleet_fixture())
    resp = _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    order = [a.runtime_name for a in resp.by_agent]
    assert order == ["alpha", "beta", "gamma", "delta"], (
        "measured runtimes descending, unmeasured last — never ranked as if they were 0"
    )


def test_the_note_counts_the_measured_runtimes(monkeypatch):
    """Counting beats ORing: the note says how many of the runtimes actually reported."""
    cw = FakeCloudWatch(_fleet_fixture())
    resp = _svc(monkeypatch, cw)._fetch_agent_metrics(days=7)

    assert "4 agent(s)" in resp.note
    assert "3 of 4" in resp.note
    assert "not measured" in resp.note


def test_a_fully_measured_fleet_carries_no_unmeasured_caveat(monkeypatch):
    """Negative case: a caveat that does not apply is its own dishonesty."""
    series = [("Invocations", _narrow("alpha"), [20.0]), ("Invocations", _twin("alpha"), [20.0])]
    resp = _svc(monkeypatch, FakeCloudWatch(series))._fetch_agent_metrics(days=7)

    assert _by_name(resp)["alpha"].invocations == 20
    assert "not measured" not in resp.note


def test_an_account_publishing_only_twins_reports_no_data(monkeypatch):
    """Edge of the filter: if every series is a twin there is nothing legitimate to query,
    and the honest answer is no-data — not a fleet of fabricated zeros."""
    series = [("Invocations", _twin("alpha"), [20.0]), ("Errors", _twin("alpha"), [12.0])]
    resp = _svc(monkeypatch, FakeCloudWatch(series))._fetch_agent_metrics(days=7)

    assert resp.by_agent == []
    assert resp.live is False
    assert resp.source == "no-data"


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))

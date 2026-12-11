"""The unit mismatch that put a FALSE RED CRITICAL on /govern/capacity/quotas.

── WHAT WENT WRONG ───────────────────────────────────────────────────────────────────

`_get_quota_usage` read every quota's usage metric at a hardcoded `Period=3600`, and
`_fetch_quotas` then divided the result by the quota's limit. For a `Maximum`-recommended
gauge like Lambda concurrent executions that is correct. For a `Sum`-recommended rate
quota it is not a percentage of anything: `AWS/Usage` `CallCount` accumulates over
whatever period you ask for, so the number is an hour of traffic, and the limit it was
divided by is per SECOND.

Measured against us-east-1 on 2026-10-26, on the live endpoint:

    L-B83CA9E3  "ListAgents requests per second"      usage 118  value 10  -> 1180%  critical
    L-21CB40A4  "Rate of DescribeAlarms requests"     usage  27  value  9  ->  300%  critical

Those two were the ENTIRE `critical_count` of 2 on the capacity dashboard. Both were
artefacts of the period, not findings about the account.

── WHAT AWS ACTUALLY TELLS YOU, AND WHERE ────────────────────────────────────────────

Both halves arrive on the SAME `ListServiceQuotas` page, so honouring them costs zero
extra API calls (verified: `list_service_quotas` returned a `Period` field on 46 of
`monitoring`'s 57 quotas):

  * `UsageMetric.MetricStatisticRecommendation` - the metric's shape. Measured values for
    the 25 metric-bearing quotas in the monitored set: `Sum`/`CallCount` on 5,
    `Maximum`/`ResourceCount` on 19, `Maximum`/`ConcurrentExecutions` on 1.
  * `Period` on the quota - the limit's denominator, e.g. `{PeriodValue: 1, PeriodUnit:
    SECOND}`. 4 of the 5 rate quotas declare 1 SECOND; L-B83CA9E3 declares no Period at
    all and is per-second only by name, which is prose and is not relied on.

A `Sum` metric is comparable to its limit only when the CloudWatch period EQUALS the
quota's period.

── WHY PER-SECOND RATE QUOTAS ARE NOT ASSESSED RATHER THAN NORMALISED ────────────────

Because the per-second peak is not observable. Measured, not assumed: requesting
`Period=1` for `AWS/Usage` `CallCount` over a 10-minute window returns datapoints stamped
on exact MINUTE boundaries (:52:00, :55:00, :59:00) with values identical to the same
window at `Period=60`. Three calls in one bucket cannot be told apart from one call in
each of three seconds. (Over an hour, `Period=1` does not even return - 3599 datapoints
exceeds GetMetricStatistics' 1440 cap.)

So dividing a 60s Sum by a per-second limit yields an AVERAGE rate, which cannot detect
the burst the quota is actually enforced on - a reassuring number in place of an alarming
one. The row is reported with its measured peak, its window, and `usage_pct=None`.

The sound inference that IS available - a 60s peak at or below the per-second limit proves
no single second breached it - is carried in `not_assessed_reason` as prose and
deliberately does NOT become an `ok` status. A proof of non-breach is not a utilisation,
and the column it would have coloured is a percentage.

── THE FIXTURES BELOW CROSS EVERY BRANCH ─────────────────────────────────────────────

The existing fixtures in test_govern_capacity_quota_throttle.py carry no UsageMetric at
all (its `svc` fixture stubs `_get_quota_usage` to None), so every row there lands on one
side of this classification. These fixtures put rows on BOTH sides of each boundary the
code branches on: Sum vs Maximum, a quota period below vs at/above CloudWatch's 60s floor,
a declared vs absent Period, a datapoint present vs absent, a measured zero vs an
unmeasured one, and a limit above vs at zero.
"""

from __future__ import annotations

import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import aws_paging  # noqa: E402
from core import ttl_cache  # noqa: E402
from services import govern_capacity_service as caps  # noqa: E402
from services.govern_capacity_service import (  # noqa: E402
    _CW_MIN_PERIOD_S,
    _GAUGE_PERIOD_S,
    GovernCapacityService,
    _quota_period_seconds,
    _usage_basis,
)

ACCOUNT = "123456789012"


# ── fixture builders ─────────────────────────────────────────────────────────────────


def _rate_quota(code: str, name: str, value: float, period: dict | None) -> dict:
    """A `Sum`/CallCount rate quota, the shape AWS returns for "X requests per second"."""
    q = {
        "QuotaCode": code,
        "QuotaName": name,
        "Value": value,
        "Unit": "None",
        "Adjustable": True,
        "GlobalQuota": False,
        "QuotaArn": f"arn:aws:servicequotas:us-east-1:{ACCOUNT}:bedrock/{code}",
        "UsageMetric": {
            "MetricNamespace": "AWS/Usage",
            "MetricName": "CallCount",
            "MetricDimensions": {
                "Class": "None",
                "Resource": name.split()[0],
                "Service": "Bedrock",
                "Type": "API",
            },
            "MetricStatisticRecommendation": "Sum",
        },
    }
    if period is not None:
        q["Period"] = period
    return q


def _gauge_quota(code: str, name: str, value: float, period: dict | None = None) -> dict:
    """A `Maximum`/ResourceCount point-in-time quota - the arm that stays normalised."""
    q = {
        "QuotaCode": code,
        "QuotaName": name,
        "Value": value,
        "Unit": "None",
        "Adjustable": True,
        "GlobalQuota": False,
        "QuotaArn": f"arn:aws:servicequotas::{ACCOUNT}:iam/{code}",
        "UsageMetric": {
            "MetricNamespace": "AWS/Usage",
            "MetricName": "ResourceCount",
            "MetricDimensions": {
                "Class": "None", "Resource": "Role", "Service": "IAM", "Type": "Resource",
            },
            "MetricStatisticRecommendation": "Maximum",
        },
    }
    if period is not None:
        q["Period"] = period
    return q


def _bare_quota(code: str, name: str, value: float = 100.0) -> dict:
    """No UsageMetric at all - 67 of the 92 monitored quotas in us-east-1."""
    return {
        "QuotaCode": code,
        "QuotaName": name,
        "Value": value,
        "Unit": "Count",
        "Adjustable": True,
        "GlobalQuota": False,
    }


class _FakeCloudWatch:
    """A CloudWatch that records the Period/Statistic it was asked for.

    Returns datapoints keyed by metric dimension `Resource`, so one fake serves rows that
    have data and rows that do not - the second of which is a distinct not-assessed cause
    and had no coverage at all before.
    """

    def __init__(self, by_resource: dict):
        self.by_resource = by_resource
        self.calls: list[dict] = []

    def get_metric_statistics(self, **kw):
        self.calls.append(kw)
        resource = next(
            (d["Value"] for d in kw.get("Dimensions", []) if d["Name"] == "Resource"), None
        )
        values = self.by_resource.get(resource)
        if values is None:
            return {"Datapoints": []}
        stat = kw["Statistics"][0]
        return {
            "Datapoints": [
                {"Timestamp": datetime.now(timezone.utc), stat: v} for v in values
            ]
        }


@pytest.fixture
def svc(monkeypatch):
    # The TTL cache is MODULE-LEVEL and `should_cache=lambda r: r.live` means every
    # complete read in this file would be pinned under `capacity:quotas:us-east-1` for
    # 900s - visible to `_fetch_alerts`/`_fetch_history` (which deliberately read through
    # `get_quotas()`) in this file AND in every other test file. Cleared on both sides.
    ttl_cache.clear_all()
    monkeypatch.setattr(caps.settings, "GOVERN_AWS_REGION", "us-east-1", raising=False)
    # SERVICE_QUOTA_FOCUS filters rows by quota NAME, which is an unrelated concern that
    # would otherwise silently drop most of these fixtures (bedrock's list is
    # "Concurrent model invocations"/"Provisioned throughput"/.../"Agents", so a quota
    # called "Roles per account" never reaches the code under test). An empty map disables
    # the filter, because `_fetch_quotas` treats a falsy focus list as "no filter".
    monkeypatch.setattr(caps, "SERVICE_QUOTA_FOCUS", {}, raising=False)
    s = GovernCapacityService()
    monkeypatch.setattr(s, "_sq", lambda: pytest.fail("no Service Quotas client expected"))
    yield s
    ttl_cache.clear_all()


def _wire(svc, monkeypatch, bedrock_rows, cw_data):
    """Point the service at canned quota rows and a recording fake CloudWatch."""
    cw = _FakeCloudWatch(cw_data)
    monkeypatch.setattr(svc, "_cw", lambda: cw)
    per_service = {s["code"]: aws_paging.PageResult(items=[], op="list_service_quotas")
                   for s in caps.AI_SERVICES}
    per_service["bedrock"] = aws_paging.PageResult(
        items=bedrock_rows, op="list_service_quotas"
    )
    monkeypatch.setattr(svc, "_read_service_quotas", lambda code: per_service[code])
    return cw


def _by_code(resp):
    return {q.quota_code: q for q in resp.quotas}


# ── the classifier, on the shapes AWS actually returns ───────────────────────────────


def test_the_period_unit_table_is_the_complete_aws_enum():
    """All seven `PeriodUnit` values, from botocore's own service model.

    A unit this table does not know must fall into the not-assessed arm rather than
    silently becoming a comparable number, so the table being complete is what makes the
    fallback rare rather than routine.
    """
    assert set(caps._PERIOD_UNIT_SECONDS) == {
        "MICROSECOND", "MILLISECOND", "SECOND", "MINUTE", "HOUR", "DAY", "WEEK",
    }
    assert _quota_period_seconds({"PeriodValue": 1, "PeriodUnit": "SECOND"}) == 1.0
    assert _quota_period_seconds({"PeriodValue": 5, "PeriodUnit": "MINUTE"}) == 300.0
    assert _quota_period_seconds({"PeriodValue": 1, "PeriodUnit": "HOUR"}) == 3600.0


def test_an_unrecognised_or_absent_period_is_None_not_a_guess():
    assert _quota_period_seconds(None) is None
    assert _quota_period_seconds({}) is None
    assert _quota_period_seconds({"PeriodValue": 1, "PeriodUnit": "FORTNIGHT"}) is None
    # A non-positive or non-numeric PeriodValue cannot be a denominator.
    assert _quota_period_seconds({"PeriodValue": 0, "PeriodUnit": "SECOND"}) is None
    assert _quota_period_seconds({"PeriodValue": "1", "PeriodUnit": "SECOND"}) is None


def test_a_SUM_rate_quota_below_cloudwatch_resolution_is_NOT_comparable():
    """Both sides of the 60s boundary, which is the branch the whole fix turns on."""
    below = _usage_basis(
        {"MetricStatisticRecommendation": "Sum", "MetricName": "CallCount"},
        {"PeriodValue": 1, "PeriodUnit": "SECOND"},
    )
    assert below.comparable is False
    assert below.period_s == _CW_MIN_PERIOD_S
    assert "60s resolution" in below.reason

    at_or_above = _usage_basis(
        {"MetricStatisticRecommendation": "Sum", "MetricName": "CallCount"},
        {"PeriodValue": 1, "PeriodUnit": "MINUTE"},
    )
    assert at_or_above.comparable is True
    assert at_or_above.period_s == 60
    assert at_or_above.basis and "share a denominator" in at_or_above.basis


def test_a_SUM_rate_quota_with_NO_declared_period_is_not_assumed_per_second():
    """L-B83CA9E3's real shape: Sum, and no Period field at all.

    Its NAME says "requests per second" and its Description says so too. Neither is a
    field, so neither is relied on - the row is not assessed, and the reason says the
    Period is missing rather than asserting a denominator the API did not supply.
    """
    basis = _usage_basis(
        {"MetricStatisticRecommendation": "Sum", "MetricName": "CallCount"}, None
    )
    assert basis.comparable is False
    assert "no Period field at all" in basis.reason


def test_a_MAXIMUM_gauge_stays_comparable_at_the_hourly_window():
    for period in (None, {"PeriodValue": 5, "PeriodUnit": "MINUTE"},
                   {"PeriodValue": 1, "PeriodUnit": "HOUR"}):
        basis = _usage_basis(
            {"MetricStatisticRecommendation": "Maximum", "MetricName": "ResourceCount"},
            period,
        )
        assert basis.comparable is True, period
        assert basis.period_s == _GAUGE_PERIOD_S
        assert basis.statistic == "Maximum"


def test_a_statistic_that_is_neither_Sum_nor_Maximum_is_not_guessed_at():
    basis = _usage_basis(
        {"MetricStatisticRecommendation": "Average", "MetricName": "CallCount"},
        {"PeriodValue": 1, "PeriodUnit": "HOUR"},
    )
    assert basis.comparable is False
    assert "Average" in basis.reason


# ── the false red, end to end ────────────────────────────────────────────────────────


def test_the_rate_quota_that_rendered_1180_PERCENT_CRITICAL_is_now_not_assessed(
    svc, monkeypatch
):
    """The exact defect, with the exact measured numbers.

    118 ListAgents calls in an hour against a 10-per-SECOND ceiling. The old code read the
    hour as one bucket and divided: 1180%, `critical`. The peak minute was 18.
    """
    rows = [_rate_quota("L-B83CA9E3", "ListAgents requests per second", 10.0, None)]
    _wire(svc, monkeypatch, rows, {"ListAgents": [1, 18, 4, 2]})

    r = svc._fetch_quotas()
    q = _by_code(r)["L-B83CA9E3"]

    # The row is still THERE - silently dropping it would turn a known problem into an
    # invisible one.
    assert len(r.quotas) == 1
    assert q.status == "not_assessed"
    assert q.usage_pct is None
    assert r.critical_count == 0
    assert r.at_risk_count == 0
    # The measurement survives, with the window that makes it readable.
    assert q.usage == 18.0
    assert q.usage_window_seconds == _CW_MIN_PERIOD_S
    assert q.usage_basis is None
    # 18 in a 60s window against a 10/s ceiling: the burst cannot be ruled out.
    assert "cannot be determined" in q.not_assessed_reason


def test_a_rate_quota_whose_peak_PROVES_no_breach_still_does_not_get_an_ok_status(
    svc, monkeypatch
):
    """The other side of the bound. DescribeAlarms: peak minute 3, limit 9/s.

    3 calls in a whole minute cannot have exceeded 9 in any second, so no breach is
    possible - and that sound inference is stated in the reason. It deliberately does NOT
    become `ok`: a proof of non-breach is not a utilisation, and `usage_pct` stays None so
    nothing colours a percentage that was never computed.
    """
    rows = [_rate_quota("L-21CB40A4", "DescribeAlarms rate", 9.0,
                        {"PeriodValue": 1, "PeriodUnit": "SECOND"})]
    _wire(svc, monkeypatch, rows, {"DescribeAlarms": [1, 3, 1]})

    r = svc._fetch_quotas()
    q = _by_code(r)["L-21CB40A4"]

    assert q.status == "not_assessed"
    assert q.usage_pct is None
    assert q.usage == 3.0
    assert "proof of non-breach, not a utilisation" in q.not_assessed_reason
    assert r.critical_count == 0


def test_a_SUM_quota_at_a_resolvable_period_IS_normalised_and_says_how(svc, monkeypatch):
    """The normalise arm (Honest A), which must not be collateral damage of the fix.

    600 requests per MINUTE is a rate CloudWatch can resolve exactly, so the peak 60s Sum
    divided by 600 is a true utilisation - and the normalisation is stated on the wire
    rather than left for a reader to assume.
    """
    rows = [_rate_quota("L-PERMIN", "Retrieve requests per minute", 600.0,
                        {"PeriodValue": 1, "PeriodUnit": "MINUTE"})]
    cw = _wire(svc, monkeypatch, rows, {"Retrieve": [120, 540, 60]})

    r = svc._fetch_quotas()
    q = _by_code(r)["L-PERMIN"]

    # Peak 60s Sum is 540 of a 600-per-minute ceiling: 90%, which is a REAL critical. The
    # fix must not have made the surface unable to report one.
    assert q.usage_pct == 90.0
    assert q.status == "critical"
    assert q.usage == 540.0
    assert q.usage_window_seconds == 60
    assert q.usage_basis and "share a denominator" in q.usage_basis
    assert q.not_assessed_reason is None
    assert r.critical_count == 1 and r.at_risk_count == 1
    # CloudWatch was asked for the quota's OWN period, not the old hardcoded 3600.
    assert cw.calls[0]["Period"] == 60
    assert cw.calls[0]["Statistics"] == ["Sum"]


def test_a_gauge_is_read_at_3600_with_Maximum_and_normalised(svc, monkeypatch):
    """IAM Roles per account, the real passing case: 344 of 1000 = 34.4%."""
    rows = [_gauge_quota("L-FE177D64", "Roles per account", 1000.0,
                         {"PeriodValue": 5, "PeriodUnit": "MINUTE"})]
    cw = _wire(svc, monkeypatch, rows, {"Role": [340, 344, 341]})

    r = svc._fetch_quotas()
    q = _by_code(r)["L-FE177D64"]

    assert q.usage_pct == 34.4
    assert q.usage == 344.0
    assert q.status == "ok"
    assert q.usage_window_seconds == _GAUGE_PERIOD_S
    assert q.usage_basis and "point-in-time gauge" in q.usage_basis
    assert cw.calls[0]["Period"] == _GAUGE_PERIOD_S
    assert cw.calls[0]["Statistics"] == ["Maximum"]


# ── a measured zero is not an unmeasured one ─────────────────────────────────────────


def test_a_MEASURED_zero_usage_survives_as_zero_and_is_ASSESSED(svc, monkeypatch):
    """The arm that must not be swept into not_assessed.

    A datapoint that exists and reads 0 is a real measurement of an idle quota. It keeps
    `usage=0.0`, `usage_pct=0.0`, `status="ok"`, and counts toward
    `quotas_usage_assessed`.
    """
    rows = [_gauge_quota("L-IDLE", "Roles per account", 1000.0)]
    _wire(svc, monkeypatch, rows, {"Role": [0.0]})

    r = svc._fetch_quotas()
    q = _by_code(r)["L-IDLE"]

    assert q.usage == 0.0
    assert q.usage_pct == 0.0
    assert q.status == "ok"
    assert q.not_assessed_reason is None
    assert r.quotas_usage_assessed == 1
    assert r.quotas_usage_not_assessed == 0


def test_a_metric_that_returned_NO_datapoint_is_a_DIFFERENT_cause_from_no_metric(
    svc, monkeypatch
):
    """Two not-assessed causes that the old note stated as one.

    The old sentence said all the 0% rows "show 0% because AWS publishes no CloudWatch
    usage metric for them". For 19 of 88 rows in us-east-1 that was false - AWS names a
    metric and CloudWatch simply returned nothing for it. An operator does something
    different about each, so they are reported separately.
    """
    rows = [
        _gauge_quota("L-NODATA", "Roles per account", 1000.0),      # metric, no datapoint
        _bare_quota("L-NOMETRIC", "Agents", 50.0),                  # no metric at all
    ]
    _wire(svc, monkeypatch, rows, {})       # CloudWatch answers with no datapoints

    r = svc._fetch_quotas()
    rows_by_code = _by_code(r)

    nodata = rows_by_code["L-NODATA"]
    nometric = rows_by_code["L-NOMETRIC"]

    for q in (nodata, nometric):
        assert q.status == "not_assessed"
        assert q.usage is None
        assert q.usage_pct is None

    assert "no CloudWatch usage metric" in nometric.not_assessed_reason
    assert "AWS/Usage/ResourceCount" in nodata.not_assessed_reason
    assert "returned no Maximum datapoint" in nodata.not_assessed_reason
    assert nodata.not_assessed_reason != nometric.not_assessed_reason
    # And the response-level breakdown counts them as two causes, not one.
    assert "1 with no CloudWatch usage metric published by AWS" in r.note
    assert "1 with a usage metric that returned no CloudWatch datapoint" in r.note
    # Neither is reported as idle.
    assert "not zero" in nodata.not_assessed_reason
    assert "not zero" in nometric.not_assessed_reason


def test_a_limit_of_zero_yields_no_percentage_even_with_measured_usage(svc, monkeypatch):
    """L-07D0651D's real shape: a published limit of 0.

    `(usage / value * 100) if value > 0 else 0` fabricated a 0% here. A share of a zero
    ceiling is undefined, and the usage beside it is still a measurement.
    """
    rows = [_gauge_quota("L-ZEROLIMIT", "Roles per account", 0.0)]
    _wire(svc, monkeypatch, rows, {"Role": [0.0]})

    r = svc._fetch_quotas()
    q = _by_code(r)["L-ZEROLIMIT"]

    assert q.value == 0.0
    assert q.usage == 0.0                  # measured, and it survives
    assert q.usage_pct is None             # but the share of 0 does not exist
    assert q.status == "not_assessed"
    assert "limit of 0" in q.not_assessed_reason


# ── the counts, the partition and the sort ───────────────────────────────────────────


def test_the_row_partition_holds_and_the_counts_use_the_assessed_denominator(
    svc, monkeypatch
):
    """assessed + not_assessed == total_monitored, over a mixed fixture.

    Five rows, deliberately one per arm, so no two rows are equal by construction and a
    miscount in any single arm moves a number this test reads.
    """
    rows = [
        _gauge_quota("L-OK", "Roles per account", 1000.0),                      # assessed 34.4%
        _gauge_quota("L-HOT", "Users per account", 10.0),                       # assessed 90%
        _rate_quota("L-RATE", "ListAgents requests per second", 10.0, None),    # not assessed
        _gauge_quota("L-ZERO", "Instance profiles per account", 0.0),           # not assessed
        _bare_quota("L-BARE", "Agents", 50.0),                                  # not assessed
    ]
    # Distinct dimension Resources so each row gets its own series.
    rows[1]["UsageMetric"]["MetricDimensions"]["Resource"] = "User"
    rows[3]["UsageMetric"]["MetricDimensions"]["Resource"] = "Profile"
    _wire(svc, monkeypatch, rows, {
        "Role": [344], "User": [9], "ListAgents": [18], "Profile": [0],
    })

    r = svc._fetch_quotas()

    assert r.total_monitored == 5
    assert r.quotas_usage_assessed == 2
    assert r.quotas_usage_not_assessed == 3
    assert r.quotas_usage_assessed + r.quotas_usage_not_assessed == r.total_monitored
    # Counted over the ASSESSED rows only. The 3 unassessed are in neither bucket.
    assert r.at_risk_count == 1
    assert r.critical_count == 1
    assert "3 of 5 quotas are NOT ASSESSED" in r.note
    # All three distinct causes are named in the breakdown, each with its own count, not
    # collapsed into one sentence. The old note stated a SINGLE cause ("AWS publishes no
    # CloudWatch usage metric for them") for every 0% row, and it was the wrong cause for
    # most of them.
    assert "1 with no CloudWatch usage metric published by AWS" in r.note
    assert "1 with a published limit of 0" in r.note
    assert "1 with a rate limit whose period is finer than CloudWatch's 60s resolution" in r.note
    assert "counted over 2 quota(s)" in r.note


def test_unassessed_rows_sort_AFTER_assessed_ones_not_as_the_healthiest(svc, monkeypatch):
    """The old sort put a fabricated 0.0 at the TOP of a worst-first list.

    `sort(key=usage_pct, reverse=True)` with 0.0 standing in for "unknown" meant an
    unassessed quota was the healthiest row on the page, and a 1180% artefact was the
    worst. Assessed rows now come first, worst-first; unassessed rows follow, by name.

    THE FIXTURE HAS TO CONTAIN A MEASURED ZERO, or this test cannot fail. An earlier
    version used assessed rows at 90% and 1% only - and because both are above zero, a
    mutant sort of `key=(usage_pct or 0.0), reverse=True` produced the IDENTICAL order and
    the test passed 41/41 against it. The row that separates the two sorts is an assessed
    row whose percentage is genuinely 0.0: the correct sort puts it ahead of every
    unassessed row, while the coalescing sort ties it with them and Python's stable sort
    then leaves it BEHIND them. It is listed last in the input for exactly that reason.
    """
    rows = [
        _bare_quota("L-BARE", "Agents", 50.0),                                  # unassessed
        _rate_quota("L-RATE", "ListAgents requests per second", 10.0, None),    # unassessed
        _gauge_quota("L-HIGH", "Users per account", 10.0),                      # 90%
        _gauge_quota("L-ZEROUSE", "Roles per account", 1000.0),                 # measured 0%
    ]
    rows[2]["UsageMetric"]["MetricDimensions"]["Resource"] = "User"
    _wire(svc, monkeypatch, rows, {"User": [9], "Role": [0.0], "ListAgents": [18]})

    r = svc._fetch_quotas()
    order = [q.quota_code for q in r.quotas]

    # Assessed first, worst-first. The measured 0% is still an ASSESSED row and outranks
    # every row whose usage is unknown.
    assert order == ["L-HIGH", "L-ZEROUSE", "L-BARE", "L-RATE"], order
    assert r.quotas[1].usage_pct == 0.0
    assert all(q.usage_pct is None for q in r.quotas[2:])
    # And the top row is a real finding, not an artefact.
    assert r.quotas[0].usage_pct == 90.0


# ── the derived surfaces ─────────────────────────────────────────────────────────────


def test_alerts_skip_unassessed_rows_and_refuse_to_count_them_as_an_all_clear(
    svc, monkeypatch
):
    """`None < 70` is a TypeError; `(None or 0) < 70` is a silent all-clear.

    Both are wrong and the second is worse. The alert note's denominator is the ASSESSED
    count, and the remainder is named rather than absorbed into "all N are below 70%".
    """
    rows = [
        _gauge_quota("L-LOW", "Roles per account", 1000.0),                     # 1%, assessed
        _rate_quota("L-RATE", "ListAgents requests per second", 10.0, None),    # unassessed
        _bare_quota("L-BARE", "Agents", 50.0),                                  # unassessed
    ]
    _wire(svc, monkeypatch, rows, {"Role": [10], "ListAgents": [18]})

    a = svc._fetch_alerts()

    assert a.alerts == []
    assert a.live is True
    assert "All 1 ASSESSED quotas" in a.note
    assert "The other 2 of 3 monitored quotas" in a.note
    assert "not an all-clear over them" in a.note
    # The old wording claimed every monitored quota was below 70%.
    assert "All 3 monitored quotas" not in a.note


def test_alerts_still_fire_for_a_genuinely_assessed_breach(svc, monkeypatch):
    """The fix must not make the alert path unable to alarm at all."""
    rows = [_gauge_quota("L-HOT", "Roles per account", 10.0)]
    _wire(svc, monkeypatch, rows, {"Role": [10]})

    a = svc._fetch_alerts()

    assert len(a.alerts) == 1
    assert a.alerts[0].severity == "critical"
    assert a.alerts[0].usage_pct == 100.0
    assert a.critical_count == 1


def test_history_picks_a_primary_quota_without_tripping_over_None(svc, monkeypatch):
    """`max(rows, key=lambda q: q.usage_pct)` raises TypeError on an unassessed row.

    In us-east-1 that is 88 of 92 rows, so this is the common path, not an edge case. When
    nothing is assessed the choice is deterministic and the note says it was not made on
    usage.
    """
    rows = [
        _bare_quota("L-AAA", "Agents", 50.0),
        _bare_quota("L-ZZZ", "Agents concurrent", 60.0),
    ]
    _wire(svc, monkeypatch, rows, {})
    monkeypatch.setattr(svc, "_describe_quota", lambda c, q: ({"UsageMetric": {}}, None, True))

    h = svc._fetch_history("bedrock", days=7)

    assert h.source == "no-usage-metric"
    assert h.current_limit == 50.0                 # L-AAA, chosen by quota code
    assert h.current_usage is None                 # not 0.0
    assert "current usage is not measured" in h.note
    assert "chosen by quota code, not because it is the highest-usage one" in h.note


def test_history_prefers_the_highest_ASSESSED_quota_when_one_exists(svc, monkeypatch):
    """Both sides of the "is anything assessed" branch."""
    rows = [
        _bare_quota("L-AAA", "Agents", 50.0),                     # sorts first by code
        _gauge_quota("L-ZZZ", "Roles per account", 1000.0),       # but this one is assessed
    ]
    _wire(svc, monkeypatch, rows, {"Role": [344]})
    monkeypatch.setattr(svc, "_describe_quota", lambda c, q: ({"UsageMetric": {}}, None, True))

    h = svc._fetch_history("bedrock", days=7)

    assert h.current_limit == 1000.0
    assert h.current_usage == 344.0
    assert "chosen by quota code" not in h.note


# ── the call budget, which the fix must not grow ─────────────────────────────────────


def test_the_fix_costs_exactly_one_cloudwatch_call_per_metric_bearing_quota(
    svc, monkeypatch
):
    """Constraint: the period changes, the call count does not.

    Quotas with no UsageMetric are not called for - they never were. Everything else gets
    exactly one `get_metric_statistics`, same as before, and `Period` now varies per quota
    instead of being 3600 for all of them.
    """
    rows = [
        _gauge_quota("L-G1", "Roles per account", 1000.0),
        _rate_quota("L-R1", "ListAgents requests per second", 10.0, None),
        _rate_quota("L-R2", "Retrieve requests per minute", 600.0,
                    {"PeriodValue": 1, "PeriodUnit": "MINUTE"}),
        _bare_quota("L-B1", "Agents", 50.0),
        _bare_quota("L-B2", "Agents concurrent", 60.0),
    ]
    cw = _wire(svc, monkeypatch, rows, {"Role": [1], "ListAgents": [1], "Retrieve": [1]})

    svc._fetch_quotas()

    assert len(cw.calls) == 3, "one call per metric-bearing quota, none for the other two"
    periods = sorted(c["Period"] for c in cw.calls)
    # Both sides of the period branch are exercised: 60 for each rate quota, 3600 gauge.
    assert periods == [60, 60, _GAUGE_PERIOD_S]

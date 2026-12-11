"""Two fabrications in `govern_models_service`, and the boundary each one hid behind.

DEFECT 1 - error_rate_pct was a FABRICATED 0.00% on every model.
`cloudwatch:GetMetricData` answers for a metric that was never published with an empty
`Values` list, which is indistinguishable from a series that genuinely summed to zero.
The old parse coerced both to 0.0. Measured in us-east-1 on 2026-11-02 by paginating
`cloudwatch:ListMetrics(Namespace="AWS/Bedrock")`: `Invocations`, `InvocationLatency` and
`InputTokenCount` carry 5 ModelId series each, while `InvocationClientErrors`,
`InvocationServerErrors` and `InvocationThrottles` carry ZERO and are absent from the
namespace entirely. So all five models published `error_rate_pct: 0.00` - and because an
error rate is INVERTED, 0 is the most flattering value the field can take, which made the
never-measured answer and the flawless answer byte-identical.

BOTH HALVES ARE GATED HERE, because a fix that only produces None has traded one lie for
another: an error series that EXISTS and sums to zero must still report 0.

DEFECT 2 - /lifecycle-exposure asked a 14-day question about deprecation.
`_fetch_lifecycle_exposure` fed `_invoked_model_dimensions()` (`cloudwatch:ListMetrics`)
into the join. That API only surfaces recently-active series: 5 ModelId dimensions in
us-east-1, where the `/aws/bedrock/model-invocations` log group (120-day retention)
returns 16 raw rows / 9 canonical models over 720h.
`anthropic.claude-sonnet-4-5-20250929-v1:0` is LEGACY (legacyTime 2026-10-08, EOL
2027-04-08) and was invoked 10 times in that window - 8 via `global.`, 1 via `us.`, 1 via
a profile ARN - and appears in NONE of the 5 dimensions. `at_risk_in_use: 0` was therefore
a FALSE ALL-CLEAR, and no denominator on the response would have revealed it: "0 of 5
invoked, catalog of 124" was self-consistent and wrong. Verified live after the fix:
exposure_count 0 -> 1, naming that model.

WHY THE FIXTURES LOOK THE WAY THEY DO. CLAUDE.md records five unfailable gates written
here in one night, every one a fixture that never crossed the branch the code turns on.
So:
  * the error fixtures always set `invocations > 0`, because the old expression was
    `round(errs / inv * 100, 2) if inv > 0 else 0.0` and a zero-invocation fixture takes
    the `else` arm in BOTH versions;
  * the exposure fixture makes the two predicates DISAGREE - the ListMetrics fake returns
    an ACTIVE model and only the log-group fake carries the LEGACY one - so reinstating
    `_invoked_model_dimensions()` drops exposure_count to 0 rather than merely reordering
    a list;
  * the `unalarmable` fixture is the only place a masked-ARN-only model exists, since the
    live account always also publishes a bare `global.`/`us.` form.
Mutation results are recorded at the bottom of this file.
"""

from __future__ import annotations

import pytest

from core import ttl_cache
from services import govern_models_service as gms
from services.govern_models_service import GovernModelsService

REGION = "us-east-1"

LEGACY_CATALOG_ID = "anthropic.claude-sonnet-4-5-20250929-v1:0"
LEGACY_EOL = "2027-04-08T08:00:00+00:00"
ACTIVE_CATALOG_ID = "amazon.nova-pro-v1:0"

#: The exact masked shape `core.security_utils.mask_account_id` produces inside an ARN.
#: Not a real account id - twelve asterisks, which is the point: it can never match a
#: CloudWatch dimension exactly.
MASKED_PROFILE_ARN = (
    "arn:aws:bedrock:us-east-1:************:inference-profile/"
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0"
)


# --------------------------------------------------------------------------
# Fakes. Deliberately dumb: they answer exactly what AWS answers, including
# the empty-Values case that is the entire subject of defect 1.
# --------------------------------------------------------------------------


class _Paginator:
    def __init__(self, pages):
        self._pages = pages

    def paginate(self, **_kw):
        return list(self._pages)


class FakeCloudWatch:
    """`list_metrics` + `get_metric_data` + `describe_alarms`, from a declared table.

    `series` maps (metric_name, model_id) -> list of datapoint values. A KEY THAT IS
    ABSENT RETURNS AN EMPTY `Values` LIST, which is what CloudWatch does for a metric it
    has never published - and `[0.0]` is the genuinely-measured zero. Those two cases are
    what this file exists to keep apart.
    """

    def __init__(self, *, invoked_dimensions, series, alarms=None):
        self._invoked = list(invoked_dimensions)
        self._series = dict(series)
        self._alarms = list(alarms or [])
        self.list_metrics_calls = 0
        self.put_metric_alarm_calls: list[dict] = []

    def get_paginator(self, op):
        if op == "list_metrics":
            self.list_metrics_calls += 1
            return _Paginator([{
                "Metrics": [
                    {"MetricName": "Invocations",
                     "Dimensions": [{"Name": "ModelId", "Value": d}]}
                    for d in self._invoked
                ]
            }])
        if op == "describe_alarms":
            return _Paginator([{"MetricAlarms": self._alarms}])
        raise AssertionError(f"unexpected paginator {op}")

    def get_metric_data(self, *, MetricDataQueries, StartTime, EndTime):  # noqa: N803
        out = []
        for q in MetricDataQueries:
            stat = q["MetricStat"]["Metric"]
            name = stat["MetricName"]
            mid = stat["Dimensions"][0]["Value"]
            out.append({"Id": q["Id"], "Values": list(self._series.get((name, mid), []))})
        return {"MetricDataResults": out}

    def put_metric_alarm(self, **kwargs):
        self.put_metric_alarm_calls.append(kwargs)
        return {}


class FakeBedrock:
    """`list_foundation_models`, with the lifecycle block AWS actually returns."""

    def __init__(self, summaries):
        self._summaries = list(summaries)

    def list_foundation_models(self, **_kw):
        return {"modelSummaries": self._summaries}


class _FakeDatetime:
    """`endOfLifeTime` arrives from botocore as a datetime; the parse calls isoformat."""

    def __init__(self, value):
        self._value = value

    def isoformat(self):
        return self._value


def _catalog_summary(model_id, status, eol=None):
    lifecycle = {}
    if status is not None:
        lifecycle["status"] = status
    if eol is not None:
        lifecycle["endOfLifeTime"] = _FakeDatetime(eol)
    row = {"modelId": model_id, "modelName": model_id, "providerName": "Anthropic"}
    if lifecycle:
        row["modelLifecycle"] = lifecycle
    return row


class _Row:
    """One `ModelInvocationBreakdown`-shaped row (the service reads two attributes)."""

    def __init__(self, model_id, invocations):
        self.model_id = model_id
        self.invocations = invocations


class FakeAggregates:
    def __init__(self, *, live=True, per_model=(), source="cloudwatch-logs-insights:"
                 "/aws/bedrock/model-invocations", models_truncated=False):
        self.live = live
        self.per_model = list(per_model)
        self.source = source
        self.models_truncated = models_truncated


class FakeInvocationsService:
    """Stands in for `GovernInvocationsService`, recording the window it was asked for."""

    last_hours: list[int] = []

    def __init__(self, *, result=None, raises=None):
        self._result = result
        self._raises = raises

    def __call__(self, region=None):  # the service instantiates it with region=
        return self

    def get_invocation_aggregates(self, hours=24):
        FakeInvocationsService.last_hours.append(hours)
        if self._raises is not None:
            raise self._raises
        return self._result


@pytest.fixture(autouse=True)
def _clean_cache():
    """Both endpoints are read-through cached, so a stale entry would fake a pass."""
    ttl_cache.clear_all()
    FakeInvocationsService.last_hours = []
    yield
    ttl_cache.clear_all()


def _svc(*, cw=None, bedrock=None) -> GovernModelsService:
    s = GovernModelsService(region=REGION)
    if cw is not None:
        s._cw = cw
    if bedrock is not None:
        s._bedrock = bedrock
    return s


def _install_usage(monkeypatch, fake):
    """Point the service's lazy import at `fake` instead of the real AWS reader."""
    import services.govern_invocations_service as gis

    monkeypatch.setattr(gis, "GovernInvocationsService", fake, raising=True)


# ==========================================================================
# DEFECT 1 - the error rate must be tri-state
# ==========================================================================


class TestErrorRateIsNotFabricated:
    """Absent error series -> None. Measured zero -> 0. Both halves, or it is not a fix."""

    def test_absent_error_series_reports_none_not_zero(self):
        """THE LIVE STATE: no AWS/Bedrock error metric publishes a ModelId series.

        `invocations` is deliberately non-zero (2151, the measured figure for
        amazon.nova-pro-v1:0) so the old expression took its `inv > 0` arm and produced
        `0.0`. A zero-invocation fixture would have passed against the defect.
        """
        cw = FakeCloudWatch(
            invoked_dimensions=["us.amazon.nova-pro-v1:0"],
            series={
                ("Invocations", "us.amazon.nova-pro-v1:0"): [2151.0],
                ("InvocationLatency", "us.amazon.nova-pro-v1:0"): [812.0],
                ("InputTokenCount", "us.amazon.nova-pro-v1:0"): [900000.0],
                # InvocationClientErrors / InvocationServerErrors: ABSENT, exactly as
                # us-east-1 publishes them.
            },
        )
        resp = _svc(cw=cw)._fetch_runtime_metrics(days=7)

        assert resp.live is True
        (row,) = resp.by_model
        assert row.invocations == 2151, "fixture must cross the inv > 0 branch"
        assert row.error_rate_pct is None
        assert row.client_errors is None
        assert row.server_errors is None
        assert (row.error_reads_measured, row.error_reads_attempted) == (0, 2)
        assert resp.fleet_error_rate_pct is None
        assert (resp.error_reads_measured, resp.error_reads_attempted) == (0, 2)
        assert "NOT MEASURED" in (resp.note or "")

    def test_measured_zero_still_reports_zero(self):
        """THE OTHER HALF. A series that exists and sums to 0 is a real 0%.

        Without this, "make it None" would pass the test above while destroying the
        ability to ever report a clean error rate.
        """
        cw = FakeCloudWatch(
            invoked_dimensions=["us.anthropic.claude-sonnet-5"],
            series={
                ("Invocations", "us.anthropic.claude-sonnet-5"): [400.0],
                ("InvocationClientErrors", "us.anthropic.claude-sonnet-5"): [0.0],
                ("InvocationServerErrors", "us.anthropic.claude-sonnet-5"): [0.0],
            },
        )
        resp = _svc(cw=cw)._fetch_runtime_metrics(days=7)

        (row,) = resp.by_model
        assert row.error_rate_pct == 0.0
        assert row.client_errors == 0
        assert row.server_errors == 0
        assert (row.error_reads_measured, row.error_reads_attempted) == (2, 2)
        assert resp.fleet_error_rate_pct == 0.0

    def test_measured_non_zero_rate_is_computed(self):
        cw = FakeCloudWatch(
            invoked_dimensions=["us.anthropic.claude-sonnet-5"],
            series={
                ("Invocations", "us.anthropic.claude-sonnet-5"): [200.0],
                ("InvocationClientErrors", "us.anthropic.claude-sonnet-5"): [3.0],
                ("InvocationServerErrors", "us.anthropic.claude-sonnet-5"): [7.0],
            },
        )
        resp = _svc(cw=cw)._fetch_runtime_metrics(days=7)

        (row,) = resp.by_model
        assert (row.client_errors, row.server_errors) == (3, 7)
        assert row.error_rate_pct == 5.0
        assert resp.fleet_error_rate_pct == 5.0

    def test_one_error_series_present_is_a_disclosed_floor(self):
        """Client errors published, server errors not. The rate is a FLOOR and says so.

        Summing the absent series as 0 would understate the rate while looking complete.
        """
        cw = FakeCloudWatch(
            invoked_dimensions=["us.anthropic.claude-sonnet-5"],
            series={
                ("Invocations", "us.anthropic.claude-sonnet-5"): [100.0],
                ("InvocationClientErrors", "us.anthropic.claude-sonnet-5"): [4.0],
            },
        )
        resp = _svc(cw=cw)._fetch_runtime_metrics(days=7)

        (row,) = resp.by_model
        assert row.client_errors == 4
        assert row.server_errors is None
        assert row.error_rate_pct == 4.0
        assert (row.error_reads_measured, row.error_reads_attempted) == (1, 2)
        assert "FLOOR" in (resp.note or "")

    def test_zero_invocations_is_undefined_not_zero_percent(self):
        """A rate over a zero denominator is undefined.

        The old code returned 0.0 here too. Same convention as
        `InvocationOriginSplit.fleet_share_pct`: "a share of nothing is not 0%".
        """
        cw = FakeCloudWatch(
            invoked_dimensions=["us.anthropic.claude-opus-4-8"],
            series={
                # Dimension listed by ListMetrics from an older window, no datapoints now.
                ("InvocationClientErrors", "us.anthropic.claude-opus-4-8"): [0.0],
                ("InvocationServerErrors", "us.anthropic.claude-opus-4-8"): [0.0],
            },
        )
        resp = _svc(cw=cw)._fetch_runtime_metrics(days=7)

        (row,) = resp.by_model
        assert row.invocations == 0
        assert row.error_rate_pct is None
        assert row.active_regions == []
        assert resp.fleet_error_rate_pct is None

    def test_per_model_measurement_does_not_leak_across_models(self):
        """One model's measured errors must not make another model's absence look measured.

        The `measured` map is keyed by canonical model id; a bug keying it globally would
        publish a 0.00% for the unmeasured model and pass every single-model test above.
        """
        cw = FakeCloudWatch(
            invoked_dimensions=["us.anthropic.claude-sonnet-5", "us.amazon.nova-pro-v1:0"],
            series={
                ("Invocations", "us.anthropic.claude-sonnet-5"): [100.0],
                ("InvocationClientErrors", "us.anthropic.claude-sonnet-5"): [2.0],
                ("InvocationServerErrors", "us.anthropic.claude-sonnet-5"): [0.0],
                ("Invocations", "us.amazon.nova-pro-v1:0"): [500.0],
            },
        )
        resp = _svc(cw=cw)._fetch_runtime_metrics(days=7)

        by_id = {r.model_id: r for r in resp.by_model}
        assert by_id["anthropic.claude-sonnet-5"].error_rate_pct == 2.0
        assert by_id["amazon.nova-pro-v1:0"].error_rate_pct is None
        assert by_id["amazon.nova-pro-v1:0"].client_errors is None
        # Fleet rate is a floor over the FULL denominator, and the counters say so.
        assert resp.fleet_error_rate_pct == round(2 / 600 * 100, 2)
        assert (resp.error_reads_measured, resp.error_reads_attempted) == (2, 4)
        assert "FLOOR" in (resp.note or "")

    def test_failed_read_publishes_no_error_rate_at_all(self):
        """A dead CloudWatch must not produce a 0% either. Covers the fallback arm."""
        from botocore.exceptions import BotoCoreError

        class Dead:
            def get_paginator(self, _op):
                raise BotoCoreError()

        resp = _svc(cw=Dead())._fetch_runtime_metrics(days=7)
        assert resp.live is False
        assert resp.fleet_error_rate_pct is None
        assert resp.by_model == []


# ==========================================================================
# DEFECT 2 - the usage predicate behind /lifecycle-exposure
# ==========================================================================


def _exposure_catalog():
    """A catalog where exactly one model is LEGACY, matching the live us-east-1 shape."""
    return FakeBedrock([
        _catalog_summary(LEGACY_CATALOG_ID, "LEGACY", eol=LEGACY_EOL),
        _catalog_summary(ACTIVE_CATALOG_ID, "ACTIVE"),
        _catalog_summary("anthropic.claude-sonnet-5", "ACTIVE"),
        # A deprecated model nobody calls: context, never exposure.
        _catalog_summary("ai21.j2-ultra-v1", "LEGACY", eol="2026-12-01T00:00:00+00:00"),
    ])


def _listmetrics_only_sees_active():
    """The ListMetrics fake, which must NOT be able to see the LEGACY model.

    This is the disagreement that makes the gate failable: with the old predicate the
    exposure is 0 because the 14-day horizon hid the LEGACY traffic.
    """
    return FakeCloudWatch(
        invoked_dimensions=["us." + ACTIVE_CATALOG_ID],
        series={},
        alarms=[],
    )


def _legacy_usage(**over):
    """The log group's real answer: one LEGACY model under three call forms."""
    per_model = over.pop("per_model", [
        _Row("global." + LEGACY_CATALOG_ID, 8),
        _Row("us." + LEGACY_CATALOG_ID, 1),
        _Row(MASKED_PROFILE_ARN, 1),
        _Row("us." + ACTIVE_CATALOG_ID, 8961),
    ])
    return FakeInvocationsService(result=FakeAggregates(per_model=per_model, **over))


class TestLifecycleExposureUsesTheLogGroup:
    def test_legacy_model_invisible_to_listmetrics_is_still_exposure(self, monkeypatch):
        """THE DEFECT. ListMetrics sees only an ACTIVE model; the log group sees the LEGACY one.

        Reinstating `_invoked_model_dimensions()` as the predicate makes
        `exposure_count` 0 here, which is the false all-clear this gate exists to catch.
        """
        _install_usage(monkeypatch, _legacy_usage())
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        resp = svc._fetch_lifecycle_exposure()

        assert resp.live is True
        assert resp.exposure_count == 1
        (row,) = resp.at_risk_in_use
        assert row.metric_model_id == LEGACY_CATALOG_ID
        assert row.status == "LEGACY"
        assert row.end_of_life_date == LEGACY_EOL
        # The window is published, not inferred, and it is the long one.
        assert resp.usage_window_hours == 720
        assert FakeInvocationsService.last_hours == [720]
        assert "/aws/bedrock/model-invocations" in (resp.usage_predicate or "")
        assert "ListMetrics" in (resp.usage_predicate or "")
        assert resp.usage_source == "cloudwatch-logs-insights:/aws/bedrock/model-invocations"

    def test_the_two_predicates_genuinely_disagree_on_this_fixture(self, monkeypatch):
        """Proves the fixture crosses the boundary, rather than asserting it in prose.

        If `_invoked_model_dimensions()` could see the LEGACY model, the test above would
        pass against the defect and mean nothing.
        """
        _install_usage(monkeypatch, _legacy_usage())
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        from core.model_lifecycle import join_usage_to_lifecycle

        catalog = svc._catalog_lifecycle_rows()
        old = join_usage_to_lifecycle(
            catalog=catalog,
            invoked_metric_model_ids=sorted(svc._invoked_model_dimensions()),
        )
        new = join_usage_to_lifecycle(
            catalog=catalog,
            invoked_metric_model_ids=sorted(svc._invoked_models_from_log_group().forms),
        )
        assert old.exposure_count == 0, "the old predicate must be the reassuring one"
        assert new.exposure_count == 1

    def test_three_call_forms_roll_up_to_one_row_and_are_published(self, monkeypatch):
        """One model, not three. And the verbatim forms are carried for the alarm.

        Feeding the raw log-group ids straight into the join would report 3 deprecated
        models in use where 1 was called.
        """
        _install_usage(monkeypatch, _legacy_usage())
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        resp = svc._fetch_lifecycle_exposure()
        (row,) = resp.at_risk_in_use
        assert row.observed_forms == sorted([
            "global." + LEGACY_CATALOG_ID,
            "us." + LEGACY_CATALOG_ID,
            MASKED_PROFILE_ARN,
        ])
        assert row.invocations_in_window == 10
        # Denominator published beside the numerator: 2 canonical models were invoked.
        assert resp.invoked_total == 2
        assert resp.catalog_total == 4
        # The uncalled LEGACY model stays context, never exposure.
        assert [m.model_id for m in resp.at_risk_available] == ["ai21.j2-ultra-v1"]

    def test_unattributed_invocations_are_disclosed_not_bucketed(self, monkeypatch):
        """A record with no modelId is a missing field, not a model called "unknown"."""
        _install_usage(monkeypatch, _legacy_usage(per_model=[
            _Row("us." + ACTIVE_CATALOG_ID, 100),
            _Row("unknown", 3),
            _Row("", 2),
        ]))
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        resp = svc._fetch_lifecycle_exposure()
        assert resp.unattributed_invocations == 5
        assert resp.invoked_total == 1
        ids = [r.metric_model_id for r in resp.active_in_use + resp.unresolved_in_use]
        assert "unknown" not in ids
        assert "unknowable, not ACTIVE" in (resp.note or "")

    def test_truncated_usage_makes_every_count_a_floor(self, monkeypatch):
        _install_usage(monkeypatch, _legacy_usage(models_truncated=True))
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        resp = svc._fetch_lifecycle_exposure()
        assert resp.usage_truncated is True
        assert "FLOOR" in (resp.note or "")

    def test_measured_empty_usage_is_a_real_zero(self, monkeypatch):
        """Nothing called Bedrock. Exposure is genuinely 0 and the response stays live."""
        _install_usage(monkeypatch, _legacy_usage(per_model=[]))
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        resp = svc._fetch_lifecycle_exposure()
        assert resp.live is True
        assert resp.exposure_count == 0
        assert resp.invoked_total == 0
        assert resp.catalog_total == 4


class TestLifecycleExposureDegradesToUnknown:
    """A failed usage read must never become "nothing is deprecated"."""

    @pytest.mark.parametrize("fake,label", [
        (FakeInvocationsService(raises=RuntimeError("AccessDeniedException")), "raised"),
        (FakeInvocationsService(result=FakeAggregates(live=False, source="denied")),
         "answered live=False"),
    ])
    def test_failed_usage_read_is_not_a_clean_bill_of_health(self, monkeypatch, fake, label):
        _install_usage(monkeypatch, fake)
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        resp = svc._fetch_lifecycle_exposure()

        assert resp.live is False, label
        assert resp.at_risk_in_use == []
        # The catalog half is real, so it is still published - that is the whole reason
        # the two reads are not in one `try`.
        assert [m.model_id for m in resp.at_risk_available] == sorted(
            ["ai21.j2-ultra-v1", LEGACY_CATALOG_ID]
        )
        assert resp.catalog_total == 4
        assert "NOT" in (resp.note or "") and "not zero" in (resp.note or "")
        # The predicate is still named, so a reader knows what failed.
        assert resp.usage_window_hours == 720
        assert resp.usage_source is None

    def test_failed_catalog_read_asserts_nothing_either_way(self, monkeypatch):
        from botocore.exceptions import BotoCoreError

        class DeadBedrock:
            def list_foundation_models(self, **_kw):
                raise BotoCoreError()

        _install_usage(monkeypatch, _legacy_usage())
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=DeadBedrock())

        resp = svc._fetch_lifecycle_exposure()
        assert resp.live is False
        assert resp.exposure_count == 0
        assert resp.catalog_total == 0
        assert "NOT ASSESSED" in (resp.note or "")


# ==========================================================================
# The act: POST /govern/models/eol-alarms inherits the predicate
# ==========================================================================


class TestEolAlarmPlanFollowsTheSamePredicate:
    def test_plan_is_non_empty_and_names_the_raw_call_forms(self, monkeypatch):
        """An alarm must name a CloudWatch dimension, never the canonical id.

        The canonical `anthropic.claude-sonnet-4-5-20250929-v1:0` has no series; the
        traffic is under `global.…` and `us.…`, so one model needs two alarms.
        """
        _install_usage(monkeypatch, _legacy_usage())
        cw = _listmetrics_only_sees_active()
        svc = _svc(cw=cw, bedrock=_exposure_catalog())

        plan = svc.plan_eol_model_alarms(apply=False)

        assert plan.dry_run is True
        assert plan.applied == []
        assert cw.put_metric_alarm_calls == []
        assert plan.exposure_count == 1
        dims = sorted(d["Value"] for s in plan.specs for d in s["dimensions"])
        assert dims == sorted(["global." + LEGACY_CATALOG_ID, "us." + LEGACY_CATALOG_ID])
        # The masked ARN is not alarmable and must not reach a spec.
        assert all("*" not in d for d in dims)
        assert plan.unalarmable == []
        assert len(plan.to_create) == 2
        assert "INSUFFICIENT_DATA" in (plan.note or "")

    def test_model_seen_only_as_a_masked_arn_is_named_as_uncovered(self, monkeypatch):
        """REAL EXPOSURE WITH NO ALARM. Named, not dropped into the specs/count gap.

        The live account always also publishes a bare form, so this branch exists only
        in a fixture - which is exactly why it needs one.
        """
        _install_usage(monkeypatch, _legacy_usage(per_model=[
            _Row(MASKED_PROFILE_ARN, 10),
        ]))
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        plan = svc.plan_eol_model_alarms(apply=False)

        assert plan.exposure_count == 1
        assert plan.specs == []
        assert plan.to_create == []
        assert plan.unalarmable == [LEGACY_CATALOG_ID]
        assert "NO alarmable CloudWatch dimension" in (plan.note or "")

    def test_unmeasured_exposure_plans_nothing_and_says_unknown(self, monkeypatch):
        _install_usage(
            monkeypatch,
            FakeInvocationsService(raises=RuntimeError("AccessDeniedException")),
        )
        svc = _svc(cw=_listmetrics_only_sees_active(), bedrock=_exposure_catalog())

        plan = svc.plan_eol_model_alarms(apply=False)

        assert plan.live is False
        assert plan.to_create == []
        assert plan.specs == []
        assert "UNKNOWN rather than empty" in (plan.note or "")

    def test_apply_writes_one_alarm_per_observed_form(self, monkeypatch):
        """The only test here that writes, and it writes to a fake."""
        _install_usage(monkeypatch, _legacy_usage())
        cw = _listmetrics_only_sees_active()
        svc = _svc(cw=cw, bedrock=_exposure_catalog())

        plan = svc.plan_eol_model_alarms(apply=True, sns_topic_arn=None)

        assert plan.dry_run is False
        assert len(plan.applied) == 2
        assert plan.apply_errors == []
        written = sorted(
            k["Dimensions"][0]["Value"] for k in cw.put_metric_alarm_calls
        )
        assert written == sorted(["global." + LEGACY_CATALOG_ID, "us." + LEGACY_CATALOG_ID])
        # No destination supplied, so the alarms notify nobody and the plan says so.
        assert all(k["ActionsEnabled"] is False for k in cw.put_metric_alarm_calls)
        assert "notify NOBODY" in (plan.note or "")


class TestAlarmableDimensionPredicate:
    @pytest.mark.parametrize("value,expected", [
        ("global." + LEGACY_CATALOG_ID, True),
        ("us." + LEGACY_CATALOG_ID, True),
        ("arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0", True),
        (MASKED_PROFILE_ARN, False),
        ("", False),
    ])
    def test_masked_values_are_never_alarmable(self, value, expected):
        """A real foundation-model ARN IS a dimension value; a masked one never is."""
        assert gms._is_alarmable_dimension(value) is expected


# ==========================================================================
# MUTATION PROOF - run 2026-11-02 against this file's 25 tests. 8 mutations run, 8 KILLED,
# 0 survivors. Every mutation was restored and the restore verified by SHA-256 of
# `services/govern_models_service.py` (d4dc78a9d108...), not by eye.
#
# Each entry is a source edit that reinstates a defect, and the tests it actually turned
# RED. These are the observed results, not predictions - two of them differed from what I
# expected, and both differences are recorded because they say something about the gate.
#
# 1. error_rate_pct back to `round(((cerr or 0) + (serr or 0)) / inv * 100, 2)
#    if inv > 0 else 0.0`                                            -> 3 failed
#      absent_error_series_reports_none_not_zero
#      zero_invocations_is_undefined_not_zero_percent
#      per_model_measurement_does_not_leak_across_models
#    NOTE one_error_series_present_is_a_disclosed_floor stays GREEN here, because `(4 or
#    0) + (None or 0)` is also 4.0 and the FLOOR disclosure comes from the read counters
#    this mutation leaves alone. That line is killed by mutation 2 instead. Written down
#    rather than papered over: one test is not a gate on one expression.
# 2. client_errors/server_errors back to `int(b.get(..., 0))`, dropping the `measured`
#    guard                                                            -> 3 failed
#      absent_error_series_reports_none_not_zero
#      one_error_series_present_is_a_disclosed_floor
#      per_model_measurement_does_not_leak_across_models
# 3. `total_err = 0` + fleet rate back to `... if total_inv > 0 else 0.0`
#                                                                     -> 2 failed
#      absent_error_series_reports_none_not_zero
#      zero_invocations_is_undefined_not_zero_percent
# 4. usage predicate back to `_invoked_model_dimensions()` (the original defect)
#                                                                     -> 11 failed
#      legacy_model_invisible_to_listmetrics_is_still_exposure - exposure_count 1 -> 0,
#      which IS the false all-clear - plus every roll-up, degrade and alarm test.
# 5. `_UsageReadFailed` swallowed; a failed usage read returns an empty mapping
#                                                                     -> 3 failed
#      both failed_usage_read_is_not_a_clean_bill_of_health cases
#      unmeasured_exposure_plans_nothing_and_says_unknown
# 6. `_is_alarmable_dimension` always True                             -> 5 failed
#      plan_is_non_empty_and_names_the_raw_call_forms
#      model_seen_only_as_a_masked_arn_is_named_as_uncovered
#      apply_writes_one_alarm_per_observed_form
#      masked_values_are_never_alarmable (masked-ARN and empty-string cases)
# 7. error_rate_pct hard-coded to None - i.e. "fix" the lie by never answering
#                                                                     -> 4 failed
#      measured_zero_still_reports_zero, measured_non_zero_rate_is_computed,
#      one_error_series_present_is_a_disclosed_floor,
#      per_model_measurement_does_not_leak_across_models
#    THIS IS THE MUTATION THAT MATTERS MOST. A fix that always returns None passes
#    mutations 1-3's tests and is still dishonest - it has destroyed the ability to ever
#    report a clean error rate. Both halves are gated.
# 8. `observed_forms=[]` on every exposure row                         -> 4 failed
#      three_call_forms_roll_up_to_one_row_and_are_published, and all three alarm tests -
#      the planner falls back to the canonical id, which is NOT a CloudWatch dimension,
#      so it would create an alarm that can never fire.
# ==========================================================================

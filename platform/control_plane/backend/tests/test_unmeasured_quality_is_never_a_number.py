"""An unmeasured quality dimension must reach the wire as an ABSENCE, never as a number.

Covers the two reads that `AIQualityMonitor` and `ModelMonitoring` render, and the two
defects found by driving them against the running stack on 2026-11-16.

══════════════════════════════════════════════════════════════════════════════════════════
DEFECT 1 — `live: true` OVER FIVE INVENTED NUMBERS (govern_llm_quality_service)
══════════════════════════════════════════════════════════════════════════════════════════
`_fetch_current_metrics` looped all eight `LlmQualityDimension` members, and for any
dimension CloudWatch returned no datapoint for it did:

    if value is None:
        value = _MOCK_VALUES.get(dim, 0.0)

appending the result to `metrics` beside the genuinely measured ones. `live` was a SINGLE
`has_real_data` boolean over all eight, so ONE real datapoint stamped `live: true` on the
whole snapshot.

Measured by driving `GET /api/v1/govern/llm-quality/metrics`: the response carried
`live: true` and EIGHT dimensions, while `aws cloudwatch list-metrics --namespace
AVA/LLMQuality --region us-east-1` returns FOUR metrics, of which two were publishing. So
`relevance: 92.3` and `coherence: 89.1` -- both verbatim `_MOCK_VALUES` entries, against
real CloudWatch values of 98.74 and 98.62 -- reached the UI under a Live badge. The only
tell on the wire was the timestamp SHAPE: measured dimensions carried a CloudWatch bucket
boundary, invented ones carried `utcnow()` to the microsecond.

The same read now returns `3 of 8 quality dimensions measured` with the other five named
in `unmeasured_dimensions` and ABSENT from `metrics`.

══════════════════════════════════════════════════════════════════════════════════════════
DEFECT 2 — A REAL BASELINE READ AND DISCARDED (govern_sagemaker_service)
══════════════════════════════════════════════════════════════════════════════════════════
`_compute_feature_stats` emitted a row only for features present in BOTH the baseline and
a monitor-run `statistics.json`. `monitor-results/` in this account holds ONLY
`constraint_violations.json` -- the service's own log says `NoSuchKey` for
`monitor-results/statistics.json` on every read -- so the intersection was always empty,
`feature_stats` came back `[]` on a `live: true` response, and the 13,568 bytes of real
per-feature statistics SageMaker computed over 300 records were thrown away.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THESE ARE BEHAVIOURAL TESTS AND NOT SOURCE GREPS
══════════════════════════════════════════════════════════════════════════════════════════
Both defects are about what the FUNCTION RETURNS for a given AWS response, so the gate
drives the function with a stubbed client. A source assertion that `_MOCK_VALUES` is gone
would pass the moment someone renamed it; these fail unless the VALUES stay out of the
payload, whatever the table is called.

The fixtures cross the branch deliberately: `test_a_partially_publishing_namespace...`
feeds a namespace where SOME metrics answer and others do not, which is the exact state
that made `has_real_data` wrong. A fixture where everything answers, or nothing does,
would pass against the old code too.
"""

import json
from datetime import datetime, timedelta, timezone

import pytest

from models.govern_llm_quality import LlmQualityDimension
from services.govern_llm_quality_service import GovernLlmQualityService
from services.govern_sagemaker_service import DATASET_CAVEAT, GovernSageMakerService

# The four metric names that really exist in AVA/LLMQuality, measured 2026-11-16 by
# `aws cloudwatch list-metrics --namespace AVA/LLMQuality --region us-east-1`. Each carries
# `Dimensions: []` -- no ModelId breakdown, which is why no per-model quality value exists.
REAL_NAMESPACE_METRICS = {
    "groundedness_score",
    "relevance_score",
    "coherence_score",
    "harmful_rate",
}

# The values the deleted `_MOCK_VALUES` table published. If any of these appears in a
# payload for a dimension that was not measured, the defect is back. Kept as the NUMBERS
# rather than as an import, so deleting the constant cannot make this gate vacuous.
RETIRED_MOCK_VALUES = {
    LlmQualityDimension.GROUNDEDNESS: 87.5,
    LlmQualityDimension.RELEVANCE: 92.3,
    LlmQualityDimension.COHERENCE: 89.1,
    LlmQualityDimension.HARMFUL_RATE: 0.3,
    LlmQualityDimension.REFUSAL_RATE: 2.1,
    LlmQualityDimension.LATENCY_P99: 1250.0,
    LlmQualityDimension.TOKENS_PER_RESPONSE: 412.0,
    LlmQualityDimension.CITATION_ACCURACY: 78.9,
}


class _FakeCloudWatch:
    """Answers `get_metric_statistics` for a named set of metrics and nothing else.

    Mirrors the real API's behaviour on a metric with no data: a 200 with an EMPTY
    `Datapoints` list, NOT an error. That distinction is the whole point -- the old code
    read "no datapoints" and substituted a number.
    """

    def __init__(self, answering, value=98.74, age_seconds=120):
        self.answering = set(answering)
        self.value = value
        self.age_seconds = age_seconds
        self.asked = []

    def get_metric_statistics(self, **kw):
        name = kw.get("MetricName")
        self.asked.append(name)
        if name not in self.answering:
            return {"Datapoints": []}
        ts = datetime.now(timezone.utc) - timedelta(seconds=self.age_seconds)
        return {"Datapoints": [{"Timestamp": ts, "Average": self.value, "Unit": "Percent"}]}


def _service(answering, **kw):
    svc = GovernLlmQualityService(region="us-east-1")
    svc._cw = _FakeCloudWatch(answering, **kw)
    # The latency arm reads AWS/Bedrock through the same client in this service, so the
    # fake above covers it: `InvocationLatency` is not in `answering` unless asked for.
    svc._bedrock = object()
    return svc


# --- defect 1: the snapshot ------------------------------------------------------------


def test_a_partially_publishing_namespace_omits_the_silent_dimensions():
    """THE BRANCH-CROSSING FIXTURE: two metrics answer, six do not.

    This is the state the old `has_real_data` boolean got wrong. A fixture where all
    eight answered, or none did, would pass against the old code.
    """
    svc = _service({"groundedness_score", "harmful_rate"})
    snap = svc._fetch_current_metrics(period_minutes=5)

    assert snap.live is True, "two real datapoints is a live read"
    got = {m.dimension for m in snap.metrics}
    assert got == {LlmQualityDimension.GROUNDEDNESS, LlmQualityDimension.HARMFUL_RATE}
    # The six silent dimensions are NAMED, and carry no metric at all.
    assert len(snap.metrics) == 2
    assert set(snap.unmeasured_dimensions) == set(LlmQualityDimension) - got
    assert set(snap.measured_dimensions) == got


def test_the_accounting_identity_holds_measured_plus_unmeasured_is_total():
    """Every dimension asked for lands in exactly one bucket, and never in both.

    Without this a dimension could be dropped from BOTH lists -- silently reducing the
    denominator the surface renders, which is the hand-maintained-list failure this repo
    has hit repeatedly.
    """
    for answering in [set(), {"harmful_rate"}, REAL_NAMESPACE_METRICS]:
        snap = _service(answering)._fetch_current_metrics(period_minutes=5)
        measured = set(snap.measured_dimensions)
        unmeasured = set(snap.unmeasured_dimensions)
        assert measured | unmeasured == set(LlmQualityDimension), answering
        assert measured & unmeasured == set(), answering
        # `metrics` is exactly the measured bucket -- the invariant the frontend relies on
        # when it treats a `.find()` miss as "not measured".
        assert {m.dimension for m in snap.metrics} == measured, answering
        # Stale is a SUBSET of measured, not a third bucket.
        assert set(snap.stale_dimensions) <= measured, answering


@pytest.mark.parametrize("dim,retired", sorted(RETIRED_MOCK_VALUES.items(), key=lambda kv: kv[0].value))
def test_no_retired_mock_value_reaches_the_payload_for_an_unmeasured_dimension(dim, retired):
    """The numbers themselves, one test per dimension.

    Asserts on VALUES rather than on the absence of a constant named `_MOCK_VALUES`, so
    reintroducing the table under any name fails here.
    """
    # Nothing answers, so every dimension is unmeasured and no value is defensible.
    snap = _service(set())._fetch_current_metrics(period_minutes=5)
    assert snap.metrics == [], "a namespace with no datapoints yields NO metrics"
    assert retired not in [m.value for m in snap.metrics]
    assert dim in snap.unmeasured_dimensions


def test_an_unreachable_cloudwatch_returns_no_metrics_rather_than_eight():
    """The failure arm. It used to return all eight stand-in values with `live: false`.

    `live: false` is supposed to be badged, but it meant an unreachable CloudWatch and a
    healthy one produced the SAME eight numbers, differing only in a boolean a consumer
    had to remember to read. Now the failure arm carries nothing to render.
    """
    from botocore.exceptions import BotoCoreError

    class _Boom:
        def get_metric_statistics(self, **kw):
            raise BotoCoreError()

    svc = GovernLlmQualityService(region="us-east-1")
    svc._cw = _Boom()
    svc._bedrock = object()
    snap = svc._fetch_current_metrics(period_minutes=5)

    assert snap.live is False
    assert snap.metrics == []
    assert set(snap.unmeasured_dimensions) == set(LlmQualityDimension)
    assert snap.note and "no dimension was measured" in snap.note


def test_a_failed_read_is_unknown_and_not_published_as_a_measured_absence():
    """A FAILED read and an EMPTY one are different claims, and the inner `except`
    collapsed them.

    FOUND BY THIS GATE, not by inspection. `_fetch_current_metrics` catches
    ClientError/BotoCoreError PER DIMENSION, so a total CloudWatch outage never reached
    the outer handler: every dimension fell through the inner `except`, and the snapshot
    published `source: "no-datapoints"` with "No datapoint for any of the 8 quality
    dimensions in the window." That sentence asserts an OBSERVATION -- CloudWatch was
    asked and said there is nothing -- when in fact it was never successfully asked. It
    is the same conflation this whole file exists to prevent, one level down.
    """
    from botocore.exceptions import BotoCoreError

    class _AllReadsFail:
        def get_metric_statistics(self, **kw):
            raise BotoCoreError()

    svc = GovernLlmQualityService(region="us-east-1")
    svc._cw = _AllReadsFail()
    svc._bedrock = object()
    snap = svc._fetch_current_metrics(period_minutes=5)

    assert snap.live is False
    assert snap.metrics == []
    assert snap.source == "unavailable-fallback", "a failed read is not 'no-datapoints'"
    assert snap.note is not None
    assert "UNKNOWN rather than empty" in snap.note
    # The sentence that would assert a measured absence must NOT appear.
    assert "No datapoint for any of the" not in snap.note


def test_a_partial_failure_names_the_failed_reads_separately_from_the_empty_ones():
    """Mixed state: one metric answers, one read raises, the rest are genuinely empty."""
    from botocore.exceptions import BotoCoreError

    class _OneAnswersOneFails:
        def get_metric_statistics(self, **kw):
            name = kw.get("MetricName")
            if name == "harmful_rate":
                return {"Datapoints": [
                    {"Timestamp": datetime.now(timezone.utc), "Average": 5.12, "Unit": "Percent"}]}
            if name == "coherence_score":
                raise BotoCoreError()
            return {"Datapoints": []}

    svc = GovernLlmQualityService(region="us-east-1")
    svc._cw = _OneAnswersOneFails()
    svc._bedrock = object()
    snap = svc._fetch_current_metrics(period_minutes=5)

    assert snap.live is True
    assert {m.dimension for m in snap.metrics} == {LlmQualityDimension.HARMFUL_RATE}
    assert LlmQualityDimension.COHERENCE in snap.unmeasured_dimensions
    assert snap.note and "FAILED" in snap.note
    assert "coherence" in snap.note
    # `coherence` must not ALSO be listed in the "no datapoint for" clause -- that would
    # claim an observation that never happened.
    empty_clause = snap.note.split("no datapoint for")[-1]
    assert "coherence" not in empty_clause
    assert "relevance" in empty_clause


def test_a_measured_zero_survives_and_is_not_treated_as_absent():
    """0.0 is a MEASURED NEGATIVE, and the guard is `is None`, not falsiness.

    A harmful rate of 0.0 is the single most valuable measurement on this surface and the
    easiest to lose: `if not value:` would discard it and report the dimension unmeasured,
    turning a clean result into an unknown one.
    """
    svc = _service({"harmful_rate"}, value=0.0)
    snap = svc._fetch_current_metrics(period_minutes=5)
    harmful = [m for m in snap.metrics if m.dimension == LlmQualityDimension.HARMFUL_RATE]
    assert len(harmful) == 1, "a measured 0.0 must still be emitted"
    assert harmful[0].value == 0.0
    assert LlmQualityDimension.HARMFUL_RATE in snap.measured_dimensions
    assert LlmQualityDimension.HARMFUL_RATE not in snap.unmeasured_dimensions


def test_a_measured_but_old_datapoint_is_reported_stale_and_still_measured():
    """Measured and stale are INDEPENDENT claims, and both must survive.

    Measured 2026-11-16: `relevance_score` / `coherence_score` last published ~31h before
    `groundedness_score` / `harmful_rate`, and all four were real. Collapsing staleness
    into unmeasured would throw away a real value; ignoring it would present a day-old
    number as current.
    """
    svc = _service({"harmful_rate"}, age_seconds=9 * 3600)
    snap = svc._fetch_current_metrics(period_minutes=5)
    assert LlmQualityDimension.HARMFUL_RATE in snap.measured_dimensions
    assert LlmQualityDimension.HARMFUL_RATE in snap.stale_dimensions
    m = next(m for m in snap.metrics if m.dimension == LlmQualityDimension.HARMFUL_RATE)
    assert m.age_seconds is not None and m.age_seconds > 3600
    assert m.metric_name == "harmful_rate"


def test_the_note_carries_the_denominator_not_just_a_count():
    """"3 of 8" rather than "3". A coverage count with no denominator is not quotable."""
    snap = _service({"groundedness_score", "harmful_rate"})._fetch_current_metrics(period_minutes=5)
    assert snap.note is not None
    assert "of 8" in snap.note, snap.note
    # The unmeasured dimensions are named, and the note says what null means.
    assert "relevance" in snap.note and "coherence" in snap.note
    assert "NOT as 0" in snap.note


# --- defect 1b: the trend --------------------------------------------------------------


def test_an_absent_series_is_empty_and_names_the_metric_it_looked_for():
    """No generated series. The old `_generate_mock_trend` used `random.uniform`, so two
    reads of the same window returned different "history" -- not merely unmeasured, not
    even reproducible. An empty list means a caller that forgets `live` draws a BLANK
    chart rather than a plausible one.
    """
    svc = _service(set())
    trend = svc._fetch_metric_trend(LlmQualityDimension.LATENCY_P99, hours=24)
    assert trend.live is False
    assert trend.datapoints == []
    assert trend.metric_name == "latency_p99_ms"
    assert trend.note and "latency_p99_ms" in trend.note


def test_an_absent_series_is_reproducible():
    """Two identical reads agree. Pins the property the random generator violated."""
    a = _service(set())._fetch_metric_trend(LlmQualityDimension.COHERENCE, hours=24)
    b = _service(set())._fetch_metric_trend(LlmQualityDimension.COHERENCE, hours=24)
    assert a.datapoints == b.datapoints == []
    assert a.source == b.source


def test_a_real_series_is_live_and_discloses_its_gaps():
    """CloudWatch omits empty periods instead of zero-filling, so a short series over a
    long window has real gaps and must not be read as contiguous. Measured on this
    namespace: `groundedness_score` returned 6 points for a 24h/1h window, not 24.
    """
    svc = _service({"harmful_rate"})
    trend = svc._fetch_metric_trend(LlmQualityDimension.HARMFUL_RATE, hours=24)
    assert trend.live is True
    assert len(trend.datapoints) == 1
    assert trend.note and "gaps" in trend.note


# --- defect 2: the Model Monitor baseline ----------------------------------------------

# The REAL baseline, read from s3://sagemaker-us-east-1-<account>/ava-govern-seed/
# baseline-results/statistics.json on 2026-11-16. f1 mean 24.5 over range 0-49 is the
# midpoint of a plain integer sequence -- which is exactly why DATASET_CAVEAT exists.
REAL_BASELINE_DOC = {
    "version": 0.0,
    "dataset": {"item_count": 300},
    "features": [
        {"name": "f1", "inferred_type": "Integral",
         "numerical_statistics": {"mean": 24.5, "std_dev": 14.430869689661812, "min": 0.0, "max": 49.0}},
        {"name": "f2", "inferred_type": "Integral",
         "numerical_statistics": {"mean": 14.5, "std_dev": 8.655445287177576, "min": 0.0, "max": 29.0}},
        {"name": "f3", "inferred_type": "Integral",
         "numerical_statistics": {"mean": 9.5, "std_dev": 5.766281297335398, "min": 0.0, "max": 19.0}},
        {"name": "f4", "inferred_type": "Integral",
         "numerical_statistics": {"mean": 6.0, "std_dev": 4.242640687119285, "min": 0.0, "max": 12.0}},
    ],
}


def _stats(doc):
    return GovernSageMakerService(region="us-east-1")._compute_feature_stats(doc, None)


def test_the_real_baseline_is_published_when_there_is_no_current_run():
    """THE BRANCH-CROSSING FIXTURE: a baseline doc and `None` for the current run.

    This is the live state (`monitor-results/statistics.json` -> `NoSuchKey`). The old
    code returned `[]` here, so this fixture is the one that fails against it. Passing a
    current doc as well would pass against both.
    """
    stats = _stats(REAL_BASELINE_DOC)
    assert [s.feature for s in stats] == ["f1", "f2", "f3", "f4"]
    f1 = next(s for s in stats if s.feature == "f1")
    assert f1.baseline == 24.5
    assert f1.baseline_std_dev == pytest.approx(14.4309, abs=1e-4)
    assert f1.baseline_min == 0.0 and f1.baseline_max == 49.0
    assert f1.inferred_type == "Integral"


def test_drift_is_null_not_zero_when_no_current_statistics_exist():
    """`drift_pct: None` means NOT COMPUTED. A 0.0 would assert a measured match between
    a baseline and a current run that does not exist -- and 0% drift is the flattering
    reading, so this is the direction that matters.
    """
    for s in _stats(REAL_BASELINE_DOC):
        assert s.current is None, s.feature
        assert s.drift_pct is None, s.feature


def test_drift_is_computed_when_a_current_run_does_exist():
    """The other side of the branch, so the null above is a real condition rather than
    the only thing this function can produce.
    """
    current = json.loads(json.dumps(REAL_BASELINE_DOC))
    current["features"][0]["numerical_statistics"]["mean"] = 49.0  # f1: 24.5 -> 49.0
    stats = GovernSageMakerService(region="us-east-1")._compute_feature_stats(
        REAL_BASELINE_DOC, current
    )
    f1 = next(s for s in stats if s.feature == "f1")
    assert f1.current == 49.0
    assert f1.drift_pct == pytest.approx(100.0, abs=0.01)
    # Unchanged features report a MEASURED 0.0, which is not the same as None.
    f2 = next(s for s in stats if s.feature == "f2")
    assert f2.drift_pct == 0.0
    assert f2.current == 14.5


def test_a_zero_baseline_mean_yields_null_drift_rather_than_a_division_error():
    """The guard that was already correct, kept pinned."""
    doc = {"dataset": {"item_count": 10}, "features": [
        {"name": "z", "inferred_type": "Integral",
         "numerical_statistics": {"mean": 0.0, "std_dev": 0.0, "min": 0.0, "max": 0.0}}]}
    cur = {"features": [{"name": "z", "numerical_statistics": {"mean": 5.0}}]}
    stats = GovernSageMakerService(region="us-east-1")._compute_feature_stats(doc, cur)
    assert stats[0].baseline == 0.0
    assert stats[0].drift_pct is None


def test_the_dataset_caveat_states_both_halves_of_the_claim():
    """The caveat must say the computation IS real AND the data is NOT production.

    Either half alone is misleading in a different direction: "synthetic" alone discards a
    real SageMaker measurement, and "real" alone invites quoting `f1 mean 24.5` as a
    production fact. `24.5` is named in the caveat because that specific number is the one
    a reader would otherwise quote.
    """
    assert "SYNTHETIC" in DATASET_CAVEAT
    assert "really computed" in DATASET_CAVEAT
    assert "NOT evidence about a production model" in DATASET_CAVEAT
    assert "24.5" in DATASET_CAVEAT
    assert "f1-f4" in DATASET_CAVEAT


# --- defect 2b: the ASSEMBLED response, not just the helpers --------------------------
#
# ADDED AFTER MUTATION TESTING, which is the only reason these exist. Three mutations
# SURVIVED the first version of this file:
#   `baseline_record_count=None`, `dataset_caveat=None`, `current_statistics_present=True`
# Every one is a field ASSIGNMENT in `_fetch_model_monitor`, and the tests above only
# exercised the helpers it calls. So the caveat's CONTENT was pinned while whether the
# response actually carried it was not -- a gate on the constant, not on the wire. That is
# the same shape as asserting a constant against itself.


class _FakeS3:
    """Serves the real S3 layout: a baseline, violations, and NO monitor-run statistics."""

    def __init__(self, objects):
        self.objects = objects

    def get_object(self, Bucket, Key):  # noqa: N803 - boto3's own parameter names
        if Key not in self.objects:
            from botocore.exceptions import ClientError
            raise ClientError(
                {"Error": {"Code": "NoSuchKey", "Message": "The specified key does not exist."}},
                "GetObject",
            )

        class _Body:
            def __init__(self, raw):
                self._raw = raw

            def read(self):
                return self._raw

        return {"Body": _Body(json.dumps(self.objects[Key]).encode())}


def _monitor_service(objects):
    svc = GovernSageMakerService(region="us-east-1")
    svc._sts = type("S", (), {"get_caller_identity": lambda self: {"Account": "123456789012"}})()
    svc._s3 = _FakeS3(objects)
    svc._sagemaker = type("M", (), {
        "describe_processing_job": lambda self, ProcessingJobName: {  # noqa: N803
            "ProcessingJobStatus": "Completed",
            "ProcessingEndTime": datetime(2026, 9, 1, 18, 53, 20, tzinfo=timezone.utc),
        }
    })()
    return svc


REAL_VIOLATIONS_DOC = {
    "violations": [{
        "feature_name": "Extra columns",
        "constraint_check_type": "extra_column_check",
        "description": (
            "There are extra columns in current dataset. Number of columns in current "
            "dataset: 5, Number of columns in baseline constraints: 4"
        ),
    }]
}
REAL_CONSTRAINTS_DOC = {"features": [{"name": n} for n in ["f1", "f2", "f3", "f4"]]}

_B = "ava-govern-seed/baseline-results/"
_R = "ava-govern-seed/monitor-results/"

# The LIVE S3 layout, measured 2026-11-16: note the DELIBERATE absence of
# f"{_R}statistics.json". That absence is the fixture's whole point.
LIVE_LAYOUT = {
    f"{_B}statistics.json": REAL_BASELINE_DOC,
    f"{_B}constraints.json": REAL_CONSTRAINTS_DOC,
    f"{_R}constraint_violations.json": REAL_VIOLATIONS_DOC,
}


def test_the_assembled_response_carries_the_caveat_the_record_count_and_the_flag():
    """The three fields whose assignment survived mutation."""
    resp = _monitor_service(LIVE_LAYOUT)._fetch_model_monitor()

    assert resp.live is True
    assert resp.dataset_caveat == DATASET_CAVEAT, "the caveat must be ON the response"
    assert resp.baseline_record_count == 300, "the denominator of every mean"
    assert resp.current_statistics_present is False, (
        "no monitor-run statistics.json exists in this layout, so nothing was compared"
    )
    # And the real baseline reached the payload rather than being discarded.
    assert [s.feature for s in resp.feature_stats] == ["f1", "f2", "f3", "f4"]
    assert resp.violations_count == 1
    assert resp.violations[0].check_type == "extra_column_check"
    # The one real finding is not padded.
    assert len(resp.violations) == 1


def test_the_flag_flips_when_a_monitor_run_statistics_file_does_exist():
    """The other side of the branch, so `False` above is a measurement and not a constant."""
    layout = dict(LIVE_LAYOUT)
    layout[f"{_R}statistics.json"] = REAL_BASELINE_DOC
    resp = _monitor_service(layout)._fetch_model_monitor()
    assert resp.current_statistics_present is True
    # With a real current run, drift IS computed -- here against an identical doc, so 0.0.
    assert all(s.drift_pct == 0.0 for s in resp.feature_stats)
    assert resp.note and "NOT COMPUTED" not in resp.note


def test_a_baseline_with_no_analyzer_output_is_still_live():
    """A readable baseline is live data on its own.

    `data_present` used to require the violations file or a current statistics file, so an
    account with a real baseline and no analyzer output reported live=False while holding
    genuine SageMaker statistics.
    """
    resp = _monitor_service({f"{_B}statistics.json": REAL_BASELINE_DOC})._fetch_model_monitor()
    assert resp.live is True
    assert len(resp.feature_stats) == 4
    assert resp.violations == []
    assert resp.baseline_record_count == 300


def test_an_empty_bucket_is_not_live_and_carries_no_caveat_to_quote():
    """Nothing readable means nothing to caveat, and `live: false`."""
    resp = _monitor_service({})._fetch_model_monitor()
    assert resp.live is False
    assert resp.feature_stats == []
    assert resp.baseline_record_count is None
    assert resp.violations == []


def test_the_monitor_note_refuses_to_claim_an_unperformed_comparison():
    """The old note said "No data-quality drift violations detected against the baseline."
    whenever `violations` was empty -- reachable with no current statistics at all, which
    credited the model with passing a check that never ran. `constraints.json` has
    `distribution_constraints.perform_comparison: Enabled`, so the config alone suggests
    the comparison happened; only the absent output shows it did not.
    """
    svc = GovernSageMakerService(region="us-east-1")
    stats = _stats(REAL_BASELINE_DOC)

    no_current = svc._monitor_note(
        violations=[], feature_stats=stats, current_present=False, record_count=300
    )
    assert "NOT COMPUTED" in no_current
    assert "no distribution comparison" in no_current
    assert "300 records" in no_current
    # The sentence that would be false here must NOT appear.
    assert "No data-quality drift violations detected" not in no_current

    # With a real current run, the positive statement IS allowed.
    with_current = svc._monitor_note(
        violations=[], feature_stats=stats, current_present=True, record_count=300
    )
    assert "No data-quality drift violations detected" in with_current
    assert "NOT COMPUTED" not in with_current

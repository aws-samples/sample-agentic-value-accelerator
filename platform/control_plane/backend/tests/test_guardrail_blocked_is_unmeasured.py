"""Guardrail refusals are UNMEASURED, not zero, and must never render as a refusal count.

THE DEFECT, measured 2026-11-01 in us-east-1. `AWS/Bedrock/Guardrails` publishes 128
metrics across exactly FOUR names:

    InvocationsIntervened  39      Invocations        25
    TextUnitCount          39      InvocationLatency  25

There is NO `InvocationsBlocked` series. The service queried it anyway and collapsed the
empty result with `sum(vals) if vals else 0.0`, so `total_blocked` was 0 forever and
shipped with `live=true` and `note=None` - no degrade statement of any kind.

Three consumers then built contradictory stories on that 0, which is the part that makes
this critical rather than cosmetic:

    ConfigGuardrailsSideBySide  labelled INTERVENTIONS "blocked" and derived "allowed" by
                                subtraction -> "9,500 blocked / 160 allowed", a 98.3%
                                refusal rate on an estate with no measured refusals
    TrustStack3Layer            "0 were outright refusals - the rest are masking", which
                                asserts BOTH halves of a split it cannot measure
    guardrailTelemetryMetrics   `g.blocked ?? 0` -> every template reported 0 blocked and
                                a 0% block rate, i.e. the OPPOSITE claim to the first one

Two surfaces reporting 0% and 98.3% from the same payload, both wrong, from one coerced
default. The live measured figures are 9,660 invocations / 9,500 interventions, of which
8,050 are SensitiveInformationPolicy (predominantly PII masking that returns a response).

WHY THE QUERY IS KEPT. `get_metric_data` is billed per metric queried whether or not a
series exists, and AWS may begin emitting it - at which point this starts reporting a real
number with no code change. What was wrong was never the query; it was publishing its
empty result as zero refusals.
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from services.govern_guardrails_service import (
    BLOCKED_UNMEASURED_NOTE,
    GovernGuardrailsService,
    _telemetry_note,
)

REGION = "us-east-1"

#: The four metric names AWS really publishes in this namespace, measured 2026-11-01.
#: `InvocationsBlocked` is deliberately absent - that absence IS the fixture.
REAL_METRIC_NAMES = (
    "Invocations",
    "InvocationsIntervened",
    "TextUnitCount",
    "InvocationLatency",
)


def _guardrail(gid: str = "gr1", name: str = "g", version: str = "DRAFT") -> dict:
    return {
        "id": gid,
        "arn": f"arn:aws:bedrock:{REGION}::guardrail/{gid}",
        "name": name,
        "status": "READY",
        "version": version,
        "description": "",
        "createdAt": datetime(2026, 1, 1, tzinfo=timezone.utc),
    }


class _FakeClients:
    """Bedrock + CloudWatch doubles that reproduce AWS's real metric availability.

    `get_metric_data` answers for every metric name in `emit` and returns an EMPTY
    `Values` list for anything else - which is exactly what AWS does for
    InvocationsBlocked.
    """

    def __init__(self, guardrails, emit=REAL_METRIC_NAMES, per_metric=None):
        self._guardrails = guardrails
        self._emit = set(emit)
        self._per_metric = per_metric or {}

    # --- bedrock ---
    def list_guardrails(self, **_kw):
        return {"guardrails": self._guardrails}

    # --- cloudwatch ---
    def get_metric_data(self, MetricDataQueries, **_kw):
        out = []
        for q in MetricDataQueries:
            metric = q["MetricStat"]["Metric"]["MetricName"]
            if metric in self._emit:
                out.append({"Id": q["Id"], "Values": [float(self._per_metric.get(metric, 10))]})
            else:
                # AWS returns the query id with NO datapoints for a series it does not
                # publish. The old code turned this into 0.0.
                out.append({"Id": q["Id"], "Values": []})
        return {"MetricDataResults": out}

    def get_paginator(self, _name):
        raise AssertionError("no paginator expected in this path")


def _service(clients, monkeypatch) -> GovernGuardrailsService:
    svc = GovernGuardrailsService(region=REGION)
    monkeypatch.setattr(svc, "_bedrock_client", lambda: clients)
    monkeypatch.setattr(svc, "_cw_client", lambda: clients)
    return svc


class TestBlockedIsNoneWhenAwsPublishesNoSeries:
    def test_total_blocked_is_None_not_zero(self, monkeypatch):
        """THE regression. `sum(vals) if vals else 0.0` is what this forbids."""
        svc = _service(_FakeClients([_guardrail()]), monkeypatch)
        r = svc._fetch_telemetry(days=30)
        assert r.total_blocked is None

    def test_every_guardrail_reports_blocked_None(self, monkeypatch):
        svc = _service(_FakeClients([_guardrail("a"), _guardrail("b")]), monkeypatch)
        r = svc._fetch_telemetry(days=30)
        assert [g.blocked for g in r.guardrails] == [None, None]

    def test_the_measured_metrics_are_unaffected(self, monkeypatch):
        """The fix must not turn the metrics AWS DOES publish into nulls."""
        svc = _service(
            _FakeClients(
                [_guardrail()],
                per_metric={"Invocations": 9660, "InvocationsIntervened": 9500},
            ),
            monkeypatch,
        )
        r = svc._fetch_telemetry(days=30)
        assert r.total_invocations == 9660
        assert r.total_interventions == 9500
        assert r.guardrails[0].has_metrics is True

    def test_the_response_EXPLAINS_the_null(self, monkeypatch):
        """A null with no note is the same dead end as a fabricated zero: the surface
        cannot tell the reader why. `note` was None here before this fix."""
        svc = _service(_FakeClients([_guardrail()]), monkeypatch)
        r = svc._fetch_telemetry(days=30)
        assert r.note is not None
        assert "NOT MEASURED" in r.note
        assert "InvocationsBlocked" in r.note

    def test_it_is_still_live(self, monkeypatch):
        """An unmeasured sub-field must not drag the whole response to live=false:
        invocations and interventions WERE measured."""
        svc = _service(_FakeClients([_guardrail()]), monkeypatch)
        assert svc._fetch_telemetry(days=30).live is True

    def test_intervention_rate_still_computes(self, monkeypatch):
        svc = _service(
            _FakeClients(
                [_guardrail()],
                per_metric={"Invocations": 100, "InvocationsIntervened": 25},
            ),
            monkeypatch,
        )
        assert svc._fetch_telemetry(days=30).intervention_rate_pct == 25.0


class TestAQueryIdMissingFromTheResponseIsAlsoUnmeasured:
    """The branch the first mutation run did NOT cover, and finding that is the point.

    `_per_guardrail_metrics` reads `results.get(qid)` with no default. Mutating that to
    `results.get(qid, 0.0)` SURVIVED the first pass, because every fixture returned one
    MetricDataResult per query - so the default could never fire and the mutation was
    invisible. CloudWatch is not obliged to echo every query id back, so this is a real
    path, and a 0.0 default on it would resurrect the fabricated zero for a metric that
    IS published whenever AWS simply omits it.

    (For contrast: mutating `m.get("InvocationsBlocked")` to `m.get(..., 0)` also
    survived, but that one is provably an EQUIVALENT mutation - the dict comprehension
    emits all three keys of `_PER_GUARDRAIL_METRICS` unconditionally, so the default is
    unreachable and the two forms cannot differ. No test can kill it and none should try.)
    """

    class _OmittingClients(_FakeClients):
        """Answers Invocations/Intervened but omits those query ids from the response."""

        def get_metric_data(self, MetricDataQueries, **_kw):
            out = []
            for q in MetricDataQueries:
                metric = q["MetricStat"]["Metric"]["MetricName"]
                if metric == "Invocations":
                    out.append({"Id": q["Id"], "Values": [50.0]})
                # Everything else: the query id is simply not echoed back at all.
            return {"MetricDataResults": out}

    def test_an_omitted_query_id_is_None_not_zero(self, monkeypatch):
        svc = _service(self._OmittingClients([_guardrail()]), monkeypatch)
        r = svc._fetch_telemetry(days=30)
        assert r.total_blocked is None
        assert r.guardrails[0].blocked is None

    def test_an_omitted_measured_metric_still_falls_back_to_zero_traffic(self, monkeypatch):
        """Invocations/Intervened ARE published by AWS, so an omitted one genuinely means
        no traffic and 0 is the right reading for them - unlike `blocked`."""
        svc = _service(self._OmittingClients([_guardrail()]), monkeypatch)
        r = svc._fetch_telemetry(days=30)
        assert r.total_invocations == 50
        assert r.total_interventions == 0

    def test_the_note_still_explains_the_null(self, monkeypatch):
        svc = _service(self._OmittingClients([_guardrail()]), monkeypatch)
        note = svc._fetch_telemetry(days=30).note
        assert note is not None and "InvocationsBlocked" in note


class TestBlockedIsReportedWhenAwsDoesPublishIt:
    """The other arm. If AWS starts emitting the series, the number must come through -
    otherwise the fix has simply replaced a wrong number with a permanent null."""

    def test_a_published_series_is_summed(self, monkeypatch):
        svc = _service(
            _FakeClients(
                [_guardrail()],
                emit=(*REAL_METRIC_NAMES, "InvocationsBlocked"),
                per_metric={"Invocations": 100, "InvocationsIntervened": 40, "InvocationsBlocked": 7},
            ),
            monkeypatch,
        )
        r = svc._fetch_telemetry(days=30)
        assert r.total_blocked == 7
        assert r.guardrails[0].blocked == 7

    def test_no_unmeasured_note_when_it_is_measured(self, monkeypatch):
        svc = _service(
            _FakeClients(
                [_guardrail()],
                emit=(*REAL_METRIC_NAMES, "InvocationsBlocked"),
                per_metric={"Invocations": 100, "InvocationsIntervened": 40, "InvocationsBlocked": 7},
            ),
            monkeypatch,
        )
        assert svc._fetch_telemetry(days=30).note is None

    def test_a_measured_zero_is_kept_as_zero(self, monkeypatch):
        """If AWS publishes the series and it really is 0, that IS a finding - "no
        refusals occurred" - and must not be flattened back to null."""
        svc = _service(
            _FakeClients(
                [_guardrail()],
                emit=(*REAL_METRIC_NAMES, "InvocationsBlocked"),
                per_metric={"Invocations": 100, "InvocationsIntervened": 40, "InvocationsBlocked": 0},
            ),
            monkeypatch,
        )
        r = svc._fetch_telemetry(days=30)
        assert r.total_blocked == 0
        assert r.note is None

    def test_a_partial_fleet_sums_only_the_reported_values(self, monkeypatch):
        """One guardrail reporting and one not must total the reported one, not null and
        not a sum that silently counted the unreported one as 0."""
        clients = _FakeClients(
            [_guardrail("a"), _guardrail("b")],
            emit=(*REAL_METRIC_NAMES, "InvocationsBlocked"),
            per_metric={"Invocations": 10, "InvocationsIntervened": 5, "InvocationsBlocked": 3},
        )
        real = clients.get_metric_data

        def _only_a_reports_blocked(MetricDataQueries, **kw):
            resp = real(MetricDataQueries, **kw)
            by_id = {q["Id"]: q for q in MetricDataQueries}
            for r in resp["MetricDataResults"]:
                q = by_id[r["Id"]]
                arn = q["MetricStat"]["Metric"]["Dimensions"][0]["Value"]
                if q["MetricStat"]["Metric"]["MetricName"] == "InvocationsBlocked" and arn.endswith("/b"):
                    r["Values"] = []
            return resp

        clients.get_metric_data = _only_a_reports_blocked
        svc = _service(clients, monkeypatch)
        r = svc._fetch_telemetry(days=30)
        assert r.total_blocked == 3
        assert sorted((g.blocked is None) for g in r.guardrails) == [False, True]


class TestTheNoteHelper:
    def test_names_the_missing_metric_when_blocked_is_none(self):
        note = _telemetry_note(9660, None)
        assert note is not None and "InvocationsBlocked" in note

    def test_silent_when_everything_was_measured(self):
        assert _telemetry_note(9660, 7) is None

    def test_reports_no_traffic_on_its_own(self):
        note = _telemetry_note(0, 7)
        assert note is not None and "no invocations recorded" in note

    def test_reports_BOTH_conditions_when_both_hold(self):
        """The previous note returned as soon as it found traffic, so a null
        `total_blocked` on a busy account shipped with no explanation at all."""
        note = _telemetry_note(0, None)
        assert note is not None
        assert "no invocations recorded" in note
        assert "InvocationsBlocked" in note

    def test_the_note_says_not_zero_in_those_words(self):
        """The distinction a reader has to come away with."""
        assert "not zero" in BLOCKED_UNMEASURED_NOTE

    def test_the_note_points_at_interventions_as_the_usable_figure(self):
        assert "Interventions are measured" in BLOCKED_UNMEASURED_NOTE


class TestTheMergeAcrossRegionsPreservesNull:
    def _payload(self, *, blocked, invocations=100, interventions=40):
        return {
            "guardrails": [],
            "by_policy": [],
            "total_guardrails": 1,
            "total_invocations": invocations,
            "total_interventions": interventions,
            "total_blocked": blocked,
            "intervention_rate_pct": 40.0,
            "guardrails_with_metrics": 1,
            "live": True,
            "source": "x",
        }

    def test_all_regions_unmeasured_merges_to_None(self):
        from api.routes.govern_guardrails import _merge

        merged = _merge([
            (REGION, self._payload(blocked=None)),
            ("us-east-2", self._payload(blocked=None)),
        ], 30)
        assert merged.total_blocked is None

    def test_one_region_reporting_makes_the_total_that_region(self):
        """`total_blocked = 0; total_blocked += d.get(..., 0)` would have reported 5 too,
        so this alone does not prove the fix - the test above is the one that does."""
        from api.routes.govern_guardrails import _merge

        merged = _merge([
            (REGION, self._payload(blocked=5)),
            ("us-east-2", self._payload(blocked=None)),
        ], 30)
        assert merged.total_blocked == 5

    def test_two_reporting_regions_sum(self):
        from api.routes.govern_guardrails import _merge

        merged = _merge([
            (REGION, self._payload(blocked=5)),
            ("us-east-2", self._payload(blocked=2)),
        ], 30)
        assert merged.total_blocked == 7

    def test_the_measured_totals_still_sum(self):
        from api.routes.govern_guardrails import _merge

        merged = _merge([
            (REGION, self._payload(blocked=None, invocations=100, interventions=40)),
            ("us-east-2", self._payload(blocked=None, invocations=50, interventions=10)),
        ], 30)
        assert merged.total_invocations == 150
        assert merged.total_interventions == 50


class TestInterventionsAreNotRefusals:
    """The semantic confusion that produced the 98.3% figure, pinned in the model docs so
    the next consumer does not rediscover it by shipping it."""

    def test_the_model_warns_against_deriving_allowed_by_subtraction(self):
        from models.govern_guardrails import GuardrailTelemetryResponse

        desc = GuardrailTelemetryResponse.model_fields["total_blocked"].description or ""
        assert "subtract" in desc.lower()

    def test_the_model_states_null_is_the_live_state(self):
        from models.govern_guardrails import GuardrailTelemetryResponse

        desc = GuardrailTelemetryResponse.model_fields["total_blocked"].description or ""
        assert "NULL IS THE LIVE STATE" in desc

    def test_blocked_defaults_to_None_on_the_summary_model(self):
        from models.govern_guardrails import GuardrailSummary

        assert GuardrailSummary(guardrail_id="x", name="y", status="READY", version="1").blocked is None

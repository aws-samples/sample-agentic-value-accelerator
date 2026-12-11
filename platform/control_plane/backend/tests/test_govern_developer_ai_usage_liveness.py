"""The usage totals must carry THEIR OWN liveness, not the shadow block's.

`_fetch_usage` computed

    live = len(by_user) > 0 or shadow_ai.total_shadow_events > 0

so the CloudTrail shadow block earned the flag and the OpenTelemetry usage totals
inherited it. Measured against the live backend on 2026-10-23: `live: true`,
`source: cloudwatch+cloudtrail`, 2,280 measured shadow events — and `total_tokens: 0`,
`total_cost_usd: 0.0`, `active_users: 0`, `by_user: []`, with no OTel export in the
account at all. A Live badge over a number nobody measured.

What is pinned here:

  * usage liveness NO LONGER depends on the shadow block. The same 2,280-event shadow
    payload is attached in every case below and never moves `live`.
  * a MEASURED ZERO SURVIVES. A namespace carrying metric streams whose sums are all
    zero publishes `0`, `live=True` — a quiet week is a measurement.
  * an UNREADABLE stream is UNMEASURED: every total is None, never 0, so a failed read
    cannot be mistaken for an idle one.
  * the census counts agree: `usage_metrics_measured` / `usage_metrics_total` /
    `usage_metric_streams`, the `categories_measured` / `categories_total` shape from
    models/govern_agentcore.py.
  * the mojibake byte sequence is absent from `recommended_action`. The em dash in that
    field must survive as UTF-8 (E2 80 94) and must never be the cp1252 double-encoding
    (C3 A2 E2 82 AC), in the Python str, in the model, or in the serialised JSON.

Stubber validates fixtures against the response shape, so a fixture missing a required
member fails the TEST rather than revealing a code bug. Account ids are always
123456789012 - never a real one.
"""

import json

import boto3
import pytest
from botocore.stub import Stubber

from models.govern_developer_ai import (
    ShadowAiDetection,
    ShadowAiUnapprovedUser,
)
from services.govern_developer_ai_service import (
    _USAGE_METRIC_NAMES,
    GovernDeveloperAIService,
    _UsageTelemetry,
)

ACCOUNT = "123456789012"
NAMESPACE = "claude_code"

# The cp1252 double-encoding of U+2014, as it would be stored in a UTF-8 payload.
# U+2014 is e2 80 94 in UTF-8; read back as cp1252 those bytes become
# U+00E2 U+20AC U+201D, which is the three-character string below.
MOJIBAKE = "â€”"
# DERIVED, never hand-typed. The literal that used to live here was
# b"\xc3\xa2\xe2\x82\xac" -- only the first five of these eight bytes, because the
# third character's encoding (e2 80 9d) was missing. A short needle is a STRICTER
# search, so it never produced a false pass, but a byte literal that disagrees with
# its own string constant is a trap waiting for the next reader.
MOJIBAKE_BYTES = MOJIBAKE.encode("utf-8")
EM_DASH_BYTES = "—".encode("utf-8")


def _cw_client():
    return boto3.client(
        "cloudwatch",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(cw=None):
    svc = GovernDeveloperAIService(region="us-east-1", namespace=NAMESPACE)
    if cw is not None:
        svc._client = cw
    return svc


def _shadow(events: int = 2280) -> ShadowAiDetection:
    """A LIVE shadow block, exactly the payload that used to lend out its flag."""
    return ShadowAiDetection(
        unapproved_users=[
            ShadowAiUnapprovedUser(
                email="ai-trust-hallucination-eval",
                first_seen="2026-10-17T06:00:29+00:00",
                tokens=145493,
                input_tokens=127127,
                output_tokens=18366,
                source="cloudtrail (Boto3)",
                recommended_action="Review user — using: Boto3",
            )
        ],
        total_shadow_events=events,
        shadow_cost_estimate=0.22,
        live=True,
        source="cloudtrail+bedrock-invocation-logs",
        note="counts are a floor, not a total",
    )


def _metric(user_id: str, name: str = "token.usage"):
    return {
        "Namespace": NAMESPACE,
        "MetricName": name,
        "Dimensions": [{"Name": "user.id", "Value": user_id}],
    }


# ─────────────────────── the borrowed flag is gone ───────────────────────


def test_an_unreadable_otel_stream_is_unmeasured_despite_2280_shadow_events():
    """The defect, pinned. Live shadow block, unreadable usage stream, None totals."""
    resp = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(
            names_measured=0, names_total=3, streams=0, namespace=NAMESPACE,
        ),
        period_start="2026-10-16",
        period_end="2026-10-23",
        shadow_ai=_shadow(2280),
        measured_totals=None,
    )

    assert resp.live is False
    # The shadow block is still attached, still live, and still says 2280.
    assert resp.shadow_ai is not None
    assert resp.shadow_ai.live is True
    assert resp.shadow_ai.total_shadow_events == 2280

    # Every total is None. Not 0 — that is the whole point.
    for field in (
        "total_input_tokens",
        "total_output_tokens",
        "total_tokens",
        "total_cost_usd",
        "total_sessions",
        "active_users",
    ):
        assert getattr(resp, field) is None, field
        assert getattr(resp, field) != 0, field

    assert resp.source == "unavailable-fallback"
    assert resp.note and "UNMEASURED rather than zero" in resp.note


def test_shadow_events_cannot_raise_usage_liveness_at_any_volume():
    """Sweep the flag that used to be borrowed: no event count may set `live`."""
    for events in (0, 1, 2280, 10**6):
        resp = GovernDeveloperAIService._usage_response(
            telemetry=_UsageTelemetry(
                names_measured=3, names_total=3, streams=0, namespace=NAMESPACE,
            ),
            period_start="2026-10-16",
            period_end="2026-10-23",
            shadow_ai=_shadow(events),
            measured_totals=None,
        )
        assert resp.live is False, events
        assert resp.total_tokens is None, events


def test_a_measured_zero_survives():
    """A namespace WITH streams whose sums are all zero is a measurement of zero."""
    resp = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(
            names_measured=3, names_total=3, streams=4, namespace=NAMESPACE,
        ),
        period_start="2026-10-16",
        period_end="2026-10-23",
        shadow_ai=_shadow(0),
        measured_totals=(0, 0, 0.0, 0),
        by_user=[],
    )

    assert resp.live is True
    assert resp.total_input_tokens == 0
    assert resp.total_output_tokens == 0
    assert resp.total_tokens == 0
    assert resp.total_cost_usd == 0.0
    assert resp.total_sessions == 0
    assert resp.active_users == 0
    assert resp.source == "cloudwatch"
    # Nothing to disclose about the probe: it answered and found streams.
    assert resp.note is None or "UNMEASURED" not in resp.note


def test_a_measured_zero_and_an_unreadable_stream_are_different_payloads():
    """The two must never serialise identically — the house rule, as an assertion."""
    common = dict(
        period_start="2026-10-16",
        period_end="2026-10-23",
        shadow_ai=_shadow(2280),
    )
    measured_zero = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(3, 3, 4, NAMESPACE),
        measured_totals=(0, 0, 0.0, 0),
        by_user=[],
        **common,
    )
    unreadable = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(0, 3, 0, NAMESPACE),
        measured_totals=None,
        **common,
    )
    assert measured_zero.model_dump() != unreadable.model_dump()
    assert (measured_zero.live, measured_zero.total_tokens) == (True, 0)
    assert (unreadable.live, unreadable.total_tokens) == (False, None)


# ─────────────────────────── the census counts ───────────────────────────


def test_the_census_counts_match_the_probe():
    resp = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(
            names_measured=2, names_total=3, streams=0, namespace=NAMESPACE,
        ),
        period_start="2026-10-16",
        period_end="2026-10-23",
        shadow_ai=None,
        measured_totals=None,
    )
    assert resp.usage_metrics_measured == 2
    assert resp.usage_metrics_total == 3
    assert resp.usage_metric_streams == 0
    assert resp.live is False
    # A PARTIAL probe is not a measurement of emptiness, so it is not the
    # "no telemetry" source either.
    assert resp.source == "unavailable-fallback"
    assert resp.note and "Only 2 of 3" in resp.note


def test_a_conclusively_empty_namespace_says_so_and_is_cacheable():
    """All names answered, nothing there: a measurement of ABSENCE, not of zero."""
    resp = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(
            names_measured=3, names_total=3, streams=0, namespace=NAMESPACE,
        ),
        period_start="2026-10-16",
        period_end="2026-10-23",
        shadow_ai=None,
        measured_totals=None,
    )
    assert resp.live is False
    assert resp.total_tokens is None
    assert resp.source == "cloudwatch-no-telemetry"
    # The predicate get_usage() caches on. A conclusive probe is an answer.
    assert resp.usage_metrics_measured == resp.usage_metrics_total
    assert resp.note and NAMESPACE in resp.note


def test_the_cache_predicate_accepts_an_answer_and_refuses_a_failure():
    """Mirrors get_usage()'s should_cache, so the two cannot drift apart."""

    def should_cache(r):
        return r.live or r.usage_metrics_measured == r.usage_metrics_total

    common = dict(
        period_start="2026-10-16", period_end="2026-10-23", shadow_ai=None,
    )
    live = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(3, 3, 4, NAMESPACE),
        measured_totals=(10, 5, 1.5, 2),
        by_user=[],
        **common,
    )
    conclusive_empty = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(3, 3, 0, NAMESPACE), measured_totals=None, **common,
    )
    partial = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(1, 3, 0, NAMESPACE), measured_totals=None, **common,
    )
    assert should_cache(live) is True
    assert should_cache(conclusive_empty) is True
    assert should_cache(partial) is False


# ─────────────── the probe itself, against a stubbed CloudWatch ───────────────


def test_the_probe_reports_streams_when_the_namespace_answers():
    cw = _cw_client()
    stub = Stubber(cw)
    for name in _USAGE_METRIC_NAMES:
        stub.add_response(
            "list_metrics",
            {"Metrics": [_metric("alice", name), _metric("bob", name)]},
            {"Namespace": NAMESPACE, "MetricName": name},
        )
    stub.activate()
    svc = _service(cw)
    telemetry = svc._probe_usage_telemetry()
    stub.assert_no_pending_responses()

    assert telemetry.names_measured == 3
    assert telemetry.names_total == 3
    assert telemetry.streams == 6
    assert telemetry.measured is True
    assert telemetry.conclusive is True


def test_the_probe_reports_an_empty_namespace_as_conclusive_but_unmeasured():
    cw = _cw_client()
    stub = Stubber(cw)
    for name in _USAGE_METRIC_NAMES:
        stub.add_response(
            "list_metrics", {"Metrics": []},
            {"Namespace": NAMESPACE, "MetricName": name},
        )
    stub.activate()
    telemetry = _service(cw)._probe_usage_telemetry()
    stub.assert_no_pending_responses()

    assert telemetry.streams == 0
    assert telemetry.measured is False     # nothing to total
    assert telemetry.conclusive is True    # but we definitely looked
    assert "does not provision" in telemetry.reason


def test_an_access_denied_probe_is_not_an_empty_namespace():
    """The distinction the old code could not express: denied != clean."""
    cw = _cw_client()
    stub = Stubber(cw)
    for name in _USAGE_METRIC_NAMES:
        stub.add_client_error(
            "list_metrics",
            service_error_code="AccessDenied",
            service_message="not authorized to perform cloudwatch:ListMetrics",
            http_status_code=403,
            expected_params={"Namespace": NAMESPACE, "MetricName": name},
        )
    stub.activate()
    telemetry = _service(cw)._probe_usage_telemetry()
    stub.assert_no_pending_responses()

    assert telemetry.names_measured == 0
    assert telemetry.streams == 0
    assert telemetry.measured is False
    assert telemetry.conclusive is False
    assert "could be listed" in telemetry.reason


def test_a_partially_denied_probe_is_neither_measured_nor_conclusive():
    cw = _cw_client()
    stub = Stubber(cw)
    stub.add_response(
        "list_metrics", {"Metrics": []},
        {"Namespace": NAMESPACE, "MetricName": _USAGE_METRIC_NAMES[0]},
    )
    for name in _USAGE_METRIC_NAMES[1:]:
        stub.add_client_error(
            "list_metrics",
            service_error_code="AccessDenied",
            service_message="denied",
            http_status_code=403,
            expected_params={"Namespace": NAMESPACE, "MetricName": name},
        )
    stub.activate()
    telemetry = _service(cw)._probe_usage_telemetry()
    stub.assert_no_pending_responses()

    assert (telemetry.names_measured, telemetry.names_total) == (1, 3)
    assert telemetry.measured is False
    assert telemetry.conclusive is False
    # measured + unreadable == total. No bucket is lost.
    assert telemetry.names_total - telemetry.names_measured == 2


def test_the_probe_carries_the_configured_namespace_not_the_default():
    """A note naming the wrong namespace sends a reader to the wrong place."""
    cw = _cw_client()
    stub = Stubber(cw)
    for name in _USAGE_METRIC_NAMES:
        stub.add_response(
            "list_metrics", {"Metrics": []},
            {"Namespace": "acme_coding", "MetricName": name},
        )
    stub.activate()
    svc = GovernDeveloperAIService(region="us-east-1", namespace="acme_coding")
    svc._client = cw
    telemetry = svc._probe_usage_telemetry()
    stub.assert_no_pending_responses()
    assert telemetry.namespace == "acme_coding"
    assert "acme_coding" in telemetry.reason


# ─────────────────────────── the mojibake field ───────────────────────────


@pytest.mark.parametrize("hop", ["python", "model", "json"])
def test_the_mojibake_sequence_is_absent_from_recommended_action(hop):
    """The em dash must stay UTF-8 at every hop out of the backend."""
    resp = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(0, 3, 0, NAMESPACE),
        period_start="2026-10-16",
        period_end="2026-10-23",
        shadow_ai=_shadow(),
        measured_totals=None,
    )
    action = resp.shadow_ai.unapproved_users[0].recommended_action

    if hop == "python":
        payload = action
    elif hop == "model":
        payload = json.dumps(resp.model_dump(), ensure_ascii=False)
    else:
        payload = resp.model_dump_json()

    assert MOJIBAKE not in payload, hop
    assert MOJIBAKE_BYTES not in payload.encode("utf-8"), hop
    # And the real character is still there, as the correct three bytes.
    assert "—" in action
    assert EM_DASH_BYTES in action.encode("utf-8")


def test_the_whole_envelope_round_trips_through_utf8_json():
    """A full encode/decode, which is what the HTTP layer actually does."""
    resp = GovernDeveloperAIService._usage_response(
        telemetry=_UsageTelemetry(0, 3, 0, NAMESPACE),
        period_start="2026-10-16",
        period_end="2026-10-23",
        shadow_ai=_shadow(),
        measured_totals=None,
    )
    raw = resp.model_dump_json().encode("utf-8")
    assert MOJIBAKE_BYTES not in raw
    assert EM_DASH_BYTES in raw
    back = json.loads(raw.decode("utf-8"))
    assert back["shadow_ai"]["unapproved_users"][0]["recommended_action"] == (
        "Review user — using: Boto3"
    )
    # Liveness survives the round trip as the usage block's own fact.
    assert back["live"] is False
    assert back["total_tokens"] is None
    assert back["shadow_ai"]["live"] is True

"""Tests for the CloudWatch Coding Agent Insights PromQL reader.

The failure this file exists to prevent is the one the previous attempt at this
surface already made: assume a producer shape, query the wrong thing, get an
empty-but-successful response, and render it as data. So the assertions are
mostly about (a) not claiming `live` without an observed series, and (b) keeping
the three PromQL syntax forms the live endpoint REJECTED from coming back.

Run: python -m pytest tests/test_govern_coding_agent_insights.py -q
"""

from __future__ import annotations

import json
import os
import sys

import pytest
import requests

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from services.govern_coding_agent_insights import (  # noqa: E402
    RESOURCE_LABELS,
    CodingAgentInsightsClient,
    selector,
)


class _Resp:
    def __init__(self, status=200, payload=None, text=""):
        self.status_code = status
        self._payload = payload
        self.text = text

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


def _ok(series):
    return _Resp(200, {"status": "success", "data": {"result": series}})


def _series(name="claude_code.session.count", **labels):
    return {"metric": {"__name__": name, **labels}, "value": [0, "1"]}


class _Creds:
    # Deliberately NOT AWS's canonical documentation placeholder access key. That value is
    # documentation-safe, but its SHAPE is still what every credential
    # scanner looks for (the four-letter key prefix followed by uppercase alphanumerics),
    # so it blocks the pre-push hook. SigV4Auth never validates the key
    # format - it only HMACs the string - so a clearly-fake value signs identically.
    access_key = "test-access-key-id-not-a-credential"
    secret_key = "secret"  # noqa: S105 - test stub, not a real credential
    token = None

    def get_frozen_credentials(self):
        return self


class _Session:
    def __init__(self, creds=_Creds()):
        self._creds = creds

    def get_credentials(self):
        return self._creds


def _client(monkeypatch, responses, region="us-east-1", session=None):
    """Client whose HTTP layer returns queued responses in order."""
    queue = list(responses)
    calls = []

    def fake_post(url, data=None, headers=None, timeout=None):
        calls.append({"url": url, "body": data})
        return queue.pop(0) if queue else _ok([])

    monkeypatch.setattr(requests, "post", fake_post)
    c = CodingAgentInsightsClient(region=region, session=session or _Session())
    c._calls = calls
    return c


# ──────────────────────────────────────────────────────────────────────────────
# Selector syntax — three forms the live endpoint rejected
# ──────────────────────────────────────────────────────────────────────────────

def test_selector_wraps_the_quoted_name_in_braces():
    """The only form the endpoint accepts for a dotted UTF-8 metric name."""
    assert selector("claude_code.session.count") == '{"claude_code.session.count"}'


def test_selector_is_not_a_bare_quoted_string():
    """Measured: a bare quoted name returns 400 'String literal queries are not
    supported' — quoting alone makes it a literal, not a selector."""
    s = selector("claude_code.session.count")

    assert not s.startswith('"'), "a bare quoted name is a string literal, not a selector"
    assert s.startswith("{") and s.endswith("}")


def test_selector_carries_label_matchers_inside_the_braces():
    s = selector("claude_code.token.usage", **{"@resource.team.id": "platform"})

    assert s == '{"claude_code.token.usage", "@resource.team.id"="platform"}'


def test_identity_labels_all_use_the_resource_prefix():
    """Identity attributes are OTel RESOURCE attributes. A bare `user.email` is a
    datapoint attribute and never matches — the precise mismatch that left the
    previous implementation reading nothing."""
    assert RESOURCE_LABELS
    for key, label in RESOURCE_LABELS.items():
        assert label.startswith("@resource."), f"{key} must be a resource label, got {label}"


# ──────────────────────────────────────────────────────────────────────────────
# The core honesty rule: success + empty is NOT live
# ──────────────────────────────────────────────────────────────────────────────

def test_successful_but_empty_query_is_not_live(monkeypatch):
    c = _client(monkeypatch, [_ok([])])

    r = c.query(selector("claude_code.session.count"))

    assert r.live is False, "HTTP 200 with zero series must never read as live"
    assert r.source == "cloudwatch-promql-no-data"


def test_empty_query_note_says_absence_of_telemetry_not_of_usage(monkeypatch):
    c = _client(monkeypatch, [_ok([])])

    note = (c.query(selector("x.y")).note or "").lower()

    assert "not evidence that c" in note or "absence of telemetry" in note
    assert "/v1/metrics" in note, "should name the endpoint an agent must export to"


def test_observed_series_is_live(monkeypatch):
    c = _client(monkeypatch, [_ok([_series(), _series(name="claude_code.token.usage")])])

    r = c.query(selector("claude_code.session.count"))

    assert r.live is True
    assert r.source == "cloudwatch-promql"
    assert r.count == 2


# ──────────────────────────────────────────────────────────────────────────────
# Failure modes must be distinguishable from each other and from empty
# ──────────────────────────────────────────────────────────────────────────────

def test_unsupported_region_is_named_as_a_region_limit(monkeypatch):
    """Otherwise an operator debugs their agent config instead of their Region."""
    c = _client(monkeypatch, [], region="il-central-1")

    r = c.query(selector("claude_code.session.count"))

    assert r.live is False
    assert r.source == "region-unsupported"
    assert "il-central-1" in (r.note or "")


def test_missing_credentials_is_unknown_not_absent(monkeypatch):
    c = _client(monkeypatch, [], session=_Session(creds=None))

    r = c.query(selector("x.y"))

    assert r.live is False
    assert r.source == "not-configured"
    assert "unknown rather than absent" in (r.note or "")


def test_access_denied_names_the_required_iam_actions(monkeypatch):
    c = _client(monkeypatch, [_Resp(403, {"error": "denied"})])

    r = c.query(selector("x.y"))

    assert r.source == "access-denied"
    assert "cloudwatch:GetMetricData" in (r.note or "")
    assert "cloudwatch:ListMetrics" in (r.note or "")


def test_404_means_otlp_ingestion_not_enabled(monkeypatch):
    c = _client(monkeypatch, [_Resp(404, {"error": "not found"})])

    r = c.query(selector("x.y"))

    assert r.source == "not-configured"
    assert "not an absence of agent usage" in (r.note or "")


def test_400_is_reported_as_our_defect_not_missing_data(monkeypatch):
    """A non-compiling query is an AVA bug. Calling it 'no data' would hide it —
    both 400s hit during development were exactly this."""
    c = _client(monkeypatch, [_Resp(400, {"error": "Selector must have a metric name"})])

    r = c.query("group by (__name__) ({__name__!=\"\"})")

    assert r.live is False
    assert r.source == "query-error"
    assert "defect in AVA" in (r.note or "")
    assert "Selector must have a metric name" in (r.note or "")


def test_service_error_is_unknown_not_absent(monkeypatch):
    c = _client(monkeypatch, [_Resp(503, {"error": "unavailable"})])

    r = c.query(selector("x.y"))

    assert r.source == "unavailable-fallback"
    assert "unknown rather than absent" in (r.note or "")


def test_transport_failure_is_unknown_not_absent(monkeypatch):
    def boom(*_a, **_k):
        raise requests.ConnectionError("no route")

    monkeypatch.setattr(requests, "post", boom)
    c = CodingAgentInsightsClient(region="us-east-1", session=_Session())

    r = c.query(selector("x.y"))

    assert r.live is False
    assert "unknown rather than absent" in (r.note or "")


def test_status_not_success_is_a_query_failure(monkeypatch):
    c = _client(monkeypatch, [_Resp(200, {"status": "error", "error": "boom"})])

    r = c.query(selector("x.y"))

    assert r.live is False
    assert r.source == "unavailable-fallback"


# ──────────────────────────────────────────────────────────────────────────────
# Agent detection
# ──────────────────────────────────────────────────────────────────────────────

def test_no_observed_agents_distinguishes_pipeline_from_usage(monkeypatch):
    """The whole point: 'nobody wired Copilot telemetry' != 'nobody uses Copilot'."""
    c = _client(monkeypatch, [_ok([]) for _ in range(40)])

    r = c.detect_agents()

    assert r.live is False
    assert r.source == "cloudwatch-promql-no-coding-agents"
    note = r.note or ""
    assert "absence of instrumentation, NOT absence of coding-agent usage" in note
    assert "candidate" in note, "must disclose the names are candidates, not a schema"


def test_unreachable_endpoint_is_not_reported_as_every_agent_absent(monkeypatch):
    """A reachability probe runs first so a 403 cannot masquerade as zero adoption."""
    c = _client(monkeypatch, [_Resp(403, {"error": "denied"})])

    r = c.detect_agents()

    assert r.source == "access-denied", "must surface the access failure, not 'no agents'"
    assert r.source != "cloudwatch-promql-no-coding-agents"


def test_observed_agent_is_reported_with_its_metric_names(monkeypatch):
    # reachability probe, then Claude Code's 8 candidates (first two present),
    # then the remaining agents' candidates all empty.
    responses = [_ok([_series()])]
    responses += [_ok([_series()]), _ok([_series()])] + [_ok([]) for _ in range(6)]
    responses += [_ok([]) for _ in range(20)]
    c = _client(monkeypatch, responses)

    r = c.detect_agents()

    assert r.live is True
    assert r.source == "cloudwatch-promql"
    agents = {row["agent"] for row in r.series}
    assert "Claude Code" in agents
    assert "adoption of the telemetry pipeline and not adoption of the tools" in (r.note or "")


def test_probe_metrics_reports_true_only_for_observed(monkeypatch):
    c = _client(monkeypatch, [_ok([_series()]), _ok([])])

    seen = c.probe_metrics(["a.b", "c.d"])

    assert seen == {"a.b": True, "c.d": False}


def test_probe_metrics_records_inconclusive_as_false_not_true(monkeypatch):
    """An errored probe must not be optimistically counted as present."""
    c = _client(monkeypatch, [_Resp(503, {"error": "x"})])

    assert c.probe_metrics(["a.b"]) == {"a.b": False}


# ──────────────────────────────────────────────────────────────────────────────
# Request shaping
# ──────────────────────────────────────────────────────────────────────────────

def test_query_posts_form_encoded_body_to_the_promql_path(monkeypatch):
    c = _client(monkeypatch, [_ok([])])

    c.query(selector("claude_code.session.count"))

    call = c._calls[0]
    assert call["url"] == "https://monitoring.us-east-1.amazonaws.com/api/v1/query"
    assert call["body"].startswith("query="), "PromQL goes in a form-encoded body"
    assert "%7B" in call["body"], "the brace selector must be percent-encoded"


def test_group_by_label_builds_a_sum_by_query(monkeypatch):
    c = _client(monkeypatch, [_ok([])])

    c.group_by_label("claude_code.token.usage", "@resource.team.id")

    body = requests.utils.unquote(c._calls[0]["body"])
    assert body == 'query=sum by ("@resource.team.id") ({"claude_code.token.usage"})'


def test_endpoint_is_the_regional_monitoring_host():
    c = CodingAgentInsightsClient(region="eu-west-1", session=_Session())

    assert c.endpoint == "https://monitoring.eu-west-1.amazonaws.com"

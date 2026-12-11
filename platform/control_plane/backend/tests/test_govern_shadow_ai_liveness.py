"""Tests for the liveness contract of GovernDeveloperAIService._detect_shadow_ai.

This detector reads `session.count` metric streams emitted by an OpenTelemetry
exporter inside the coding tool. Nothing in this repo provisions that export, so
in most deployments the namespace is simply absent.

Before the fix these tests cover, the success path returned `live=True,
source="cloudwatch", note=None` unconditionally — so "the namespace does not
exist and we examined nothing" was indistinguishable from "we examined your
fleet and you are clean". A green Live badge over a structurally empty result is
the one claim a governance product must never make, so most assertions below are
about what must NOT happen rather than the happy path.

Run: python -m pytest tests/test_govern_shadow_ai_liveness.py -q
"""

from __future__ import annotations

import os
import sys

import pytest
from botocore.exceptions import ClientError

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from services.govern_developer_ai_service import GovernDeveloperAIService  # noqa: E402


def _stream(tool: str, user_id: str = "u-1", email: str | None = None) -> dict:
    """One CloudWatch metric stream shaped like a real session.count dimension set."""
    dims = [{"Name": "tool", "Value": tool}, {"Name": "user.id", "Value": user_id}]
    if email:
        dims.append({"Name": "user.email", "Value": email})
    return {"Namespace": "claude_code", "MetricName": "session.count", "Dimensions": dims}


class _FakeCw:
    """Minimal CloudWatch stand-in. `raise_with` simulates an unreachable API."""

    def __init__(self, metrics: list[dict] | None = None, raise_with: Exception | None = None):
        self._metrics = metrics or []
        self._raise = raise_with
        self.calls = 0

    def list_metrics(self, **_kwargs):
        self.calls += 1
        if self._raise:
            raise self._raise
        return {"Metrics": self._metrics}


@pytest.fixture
def svc(monkeypatch):
    """Service with AWS construction stubbed out — these tests never touch AWS."""
    monkeypatch.setattr(GovernDeveloperAIService, "__init__", lambda self: None)
    s = GovernDeveloperAIService()
    s.region = "us-east-2"
    s.namespace = "claude_code"
    s.approved_tools = ["claude-code"]
    s.approved_user_domains = ["example.com"]
    return s


def _wire(svc, monkeypatch, cw):
    monkeypatch.setattr(svc, "_cw", lambda: cw)
    return cw


# ──────────────────────────────────────────────────────────────────────────────
# The bug this file exists for: empty namespace must not read as live
# ──────────────────────────────────────────────────────────────────────────────

def test_empty_namespace_is_not_live(svc, monkeypatch):
    """No metric streams means we could not look. That is never `live`."""
    _wire(svc, monkeypatch, _FakeCw(metrics=[]))

    r = svc._detect_shadow_ai(30)

    assert r.live is False, "an unprovisioned namespace must not be reported as live"
    assert r.source == "cloudwatch-no-telemetry"
    assert r.total_count == 0


def test_empty_namespace_discloses_that_zero_is_not_a_clean_bill(svc, monkeypatch):
    """The note must say absence of telemetry, not absence of shadow AI."""
    _wire(svc, monkeypatch, _FakeCw(metrics=[]))

    note = (svc._detect_shadow_ai(30).note or "").lower()

    assert note, "an empty result must carry a note explaining why"
    assert "not absence of shadow ai" in note
    assert "provenance" in note, "should point at the agent-free CloudTrail detector"


# ──────────────────────────────────────────────────────────────────────────────
# Unreachable API is a third, distinct outcome
# ──────────────────────────────────────────────────────────────────────────────

def test_unreachable_cloudwatch_is_not_live_and_is_distinguishable(svc, monkeypatch):
    err = ClientError({"Error": {"Code": "AccessDenied", "Message": "nope"}}, "ListMetrics")
    _wire(svc, monkeypatch, _FakeCw(raise_with=err))

    r = svc._detect_shadow_ai(30)

    assert r.live is False
    assert r.source == "unavailable-fallback", "must not be confused with an empty namespace"
    assert r.total_count == 0


# ──────────────────────────────────────────────────────────────────────────────
# A genuinely observed, genuinely clean estate IS live
# ──────────────────────────────────────────────────────────────────────────────

def test_observed_and_clean_is_live_with_a_count(svc, monkeypatch):
    """Zero findings over real streams is a real all-clear, and may say so."""
    _wire(svc, monkeypatch, _FakeCw(metrics=[
        _stream("claude-code", "u-1", "dev@example.com"),
        _stream("claude-code", "u-2", "dev2@example.com"),
    ]))

    r = svc._detect_shadow_ai(30)

    assert r.live is True
    assert r.source == "cloudwatch"
    assert r.total_count == 0
    assert "2" in (r.note or ""), "an all-clear must state the denominator it examined"


def test_unapproved_tool_is_found_and_live(svc, monkeypatch):
    _wire(svc, monkeypatch, _FakeCw(metrics=[
        _stream("claude-code", "u-1", "dev@example.com"),
        _stream("some-rogue-tool", "u-2", "dev2@example.com"),
    ]))

    r = svc._detect_shadow_ai(30)

    assert r.live is True
    assert r.total_count == 1
    assert r.findings[0].finding_type == "unapproved-tool"
    assert r.findings[0].tool == "some-rogue-tool"


def test_out_of_domain_user_is_found(svc, monkeypatch):
    _wire(svc, monkeypatch, _FakeCw(metrics=[
        _stream("claude-code", "u-9", "contractor@not-approved.example"),
    ]))

    types = {f.finding_type for f in svc._detect_shadow_ai(30).findings}

    assert "unknown-user" in types


# ──────────────────────────────────────────────────────────────────────────────
# Disabled sub-checks must be disclosed, not silently pass
# ──────────────────────────────────────────────────────────────────────────────

def test_no_approved_domain_list_is_disclosed_rather_than_passing_silently(svc, monkeypatch):
    """With no domain list the user check does nothing; the note must admit it."""
    svc.approved_user_domains = []
    _wire(svc, monkeypatch, _FakeCw(metrics=[
        _stream("claude-code", "u-1", "anyone@anywhere.example"),
    ]))

    r = svc._detect_shadow_ai(30)

    assert r.live is True
    assert "approved-domain" in (r.note or "").lower()


# ──────────────────────────────────────────────────────────────────────────────
# Malformed payloads are unknown, not zero
# ──────────────────────────────────────────────────────────────────────────────

def test_malformed_dimensions_do_not_report_a_confident_zero(svc, monkeypatch):
    """A dimension without "Name" raises KeyError; findings are unknown, not clean."""
    _wire(svc, monkeypatch, _FakeCw(metrics=[
        {"Dimensions": [{"NoName": "tool", "Value": "x"}]},
    ]))

    r = svc._detect_shadow_ai(30)

    assert r.live is False, "unparseable telemetry must not read as a clean live result"
    assert r.total_count == 0


# ──────────────────────────────────────────────────────────────────────────────
# The probe is shared, not issued twice
# ──────────────────────────────────────────────────────────────────────────────

def test_metric_streams_are_fetched_once_for_both_finders(svc, monkeypatch):
    """Both finders previously issued the same list_metrics call independently."""
    cw = _wire(svc, monkeypatch, _FakeCw(metrics=[
        _stream("claude-code", "u-1", "dev@example.com"),
    ]))

    svc._detect_shadow_ai(30)

    assert cw.calls == 1, f"expected a single shared probe, got {cw.calls}"

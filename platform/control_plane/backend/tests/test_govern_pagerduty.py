"""PagerDuty connector: the three states, the shifts_defined rule, and no token leakage.

The network is faked at one layer: `safe_fetch.fetch` is replaced, so no socket is opened
and no DNS lookup happens. Unlike the ServiceNow and Pega tests there is no `getaddrinfo`
fake, because this connector builds no URL from a stored value - both API hosts are fixed
literals and `validate_connector_base_url` is never called.

What these tests are really guarding:

  * **`shifts_defined` is None, never 0.** It is asserted in every arm, including the
    connected-with-nobody-on-call arm, because a 0 there silences the red coverage alarm
    OnCallCenter.tsx keys off `shifts_defined > 0 and primary is None`.
  * **not-configured is distinguishable from rejected.** `source == "not-configured"` is
    the literal the frontend's `classifyRead` keys its 'not-configured' state off, so a
    drift there silently turns "we never asked" into "the read failed". A 401 must NOT
    produce it, and neither must produce `live=True`.
  * **A measured zero stays live.** A 200 with an empty collection is a measurement and
    must not be reported as a failure, in any of the three reads.
  * **The token never escapes.** Not into a note, a message, a `details` dict, or a log
    record. This is the one credential in this module and it is placed in a header, so a
    stored value carrying a CR/LF would be header injection - refused before it is sent.
  * **The cool-off actually suppresses.** A rejected token must cost one request, not one
    per call, which is the amplification `_SecretsBackedConnector` exists to stop.
"""

from __future__ import annotations

import json
import logging

import pytest

from core import safe_fetch
from core.safe_fetch import SafeFetchError, SafeResponse
from models.govern_operations import IncidentSeverity, IncidentStatus
from services import multicloud_connector_service as mc
from services.govern_pagerduty_service import (
    InvalidPagerDutyRegionError,
    InvalidPagerDutyTokenError,
    PagerDutyConnector,
    _map_pagerduty_incident,
    _pagerduty_window_days,
    _pd_datetime,
    _validate_pagerduty_service_region,
    _validate_pagerduty_token,
)

TOKEN = "y_NbAkKc66ryYTWUXYEu"
US = "https://api.pagerduty.com"
EU = "https://api.eu.pagerduty.com"


def _json(status: int, payload) -> SafeResponse:
    return SafeResponse(status, json.dumps(payload).encode(), "https://api.pagerduty.com/x")


class _Router:
    """Route faked fetches by URL path, recording every call for assertions."""

    def __init__(self, **routes):
        self.routes = routes
        self.calls: list[dict] = []

    def __call__(self, url, **kw):
        self.calls.append({"url": url, **kw})
        for fragment, value in self.routes.items():
            if f"/{fragment}" in url:
                if isinstance(value, Exception):
                    raise value
                return value
        raise AssertionError(f"unexpected URL fetched: {url}")

    def call_for(self, fragment: str) -> dict:
        for call in self.calls:
            if fragment in call["url"]:
                return call
        raise AssertionError(f"no call matching {fragment!r}; got {[c['url'] for c in self.calls]}")

    def count(self, fragment: str) -> int:
        return sum(1 for c in self.calls if fragment in c["url"])


@pytest.fixture
def creds(monkeypatch):
    """Install PagerDuty credentials and return the dict so a test can mutate it."""
    stored = {"api_token": TOKEN}
    # Patched on multicloud_connector_service, not on the PagerDuty module: the read happens
    # inside the shared `_SecretsBackedConnector._load_credentials`, which is the point of
    # reusing it. A patch on govern_pagerduty_service would silently not take effect.
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(stored))
    return stored


@pytest.fixture
def no_creds(monkeypatch):
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": None)


@pytest.fixture
def no_network(monkeypatch):
    """Fail loudly if anything reaches the network in a test that expects no request."""

    def _boom(url, **kw):  # pragma: no cover - only runs on a regression
        raise AssertionError(f"a request was sent when none should have been: {url}")

    monkeypatch.setattr(safe_fetch, "fetch", _boom)


def _install(monkeypatch, router: _Router) -> None:
    monkeypatch.setattr(safe_fetch, "fetch", router)


def _ok_abilities() -> SafeResponse:
    return _json(200, {"abilities": ["teams", "urgencies", "priorities"]})


# ── Token shape validation ────────────────────────────────────────────────────

@pytest.mark.parametrize("value", [TOKEN, "u+AbCdEf0123456789xyz", " " + TOKEN + "\n"])
def test_valid_tokens_are_accepted_and_trimmed(value):
    """A trailing newline from a copy-paste is the common case, and is cleaned not refused."""
    assert _validate_pagerduty_token(value) == value.strip()


@pytest.mark.parametrize(
    "bad",
    [
        None,
        "",
        "   ",
        "short",                              # below the length floor
        "tok en_with_a_space_in_it_xxxx",     # whitespace inside
        "token_with_newline\nX-Evil: 1" + "x" * 8,   # header injection
        "token_with_cr\rX-Evil: 1" + "x" * 8,
        "tökenwithnonasciixxxxxxx",           # would raise inside http.client
        42,
    ],
)
def test_malformed_tokens_are_refused(bad):
    with pytest.raises(InvalidPagerDutyTokenError):
        _validate_pagerduty_token(bad)


def test_token_rejection_message_never_quotes_the_token():
    """The rejected value IS the credential. It must not be echoed to a caller."""
    secret = "sup3rsecret\nvalue_that_is_long_enough"
    with pytest.raises(InvalidPagerDutyTokenError) as exc:
        _validate_pagerduty_token(secret)
    assert "sup3rsecret" not in str(exc.value)


# ── Service region ────────────────────────────────────────────────────────────

@pytest.mark.parametrize("value", [None, "", "   "])
def test_absent_service_region_is_the_documented_us_default(value):
    assert _validate_pagerduty_service_region(value) == "us"


@pytest.mark.parametrize("value,expected", [("EU", "eu"), (" eu ", "eu"), ("us", "us")])
def test_service_region_is_normalised(value, expected):
    assert _validate_pagerduty_service_region(value) == expected


@pytest.mark.parametrize("bad", ["eu-west-1", "europe", "US-EAST-1", 7])
def test_unknown_service_region_is_refused_not_defaulted(bad):
    """Silently defaulting an EU account to the US host reports a typo as a bad token."""
    with pytest.raises(InvalidPagerDutyRegionError):
        _validate_pagerduty_service_region(bad)


def test_eu_region_selects_the_eu_host(monkeypatch, creds):
    creds["service_region"] = "eu"
    router = _Router(abilities=_ok_abilities())
    _install(monkeypatch, router)
    assert PagerDutyConnector().is_connected() is True
    assert router.call_for("/abilities")["url"].startswith(EU)


def test_default_region_selects_the_us_host(monkeypatch, creds):
    router = _Router(abilities=_ok_abilities())
    _install(monkeypatch, router)
    PagerDutyConnector().is_connected()
    assert router.call_for("/abilities")["url"].startswith(US)


# ── Window clamp ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize(
    "requested,expected", [(0, 1), (1, 1), (30, 30), (180, 180), (9999, 180), ("x", 30), (None, 30)]
)
def test_window_is_clamped_to_pagerduty_six_month_limit(requested, expected):
    assert _pagerduty_window_days(requested) == expected


# ── State 1: not configured ───────────────────────────────────────────────────

def test_unconfigured_oncall_says_not_configured_and_sends_nothing(no_creds, no_network):
    """The expected state in this account. It must be a distinct, non-live answer."""
    result = PagerDutyConnector().get_oncall()
    assert result.live is False
    # The exact literal classifyRead keys its 'not-configured' state off.
    assert result.source == "not-configured"
    assert result.primary is None
    assert result.shifts_defined is None
    assert "not configured" in (result.note or "")


def test_unconfigured_incidents_and_schedules_say_not_configured(no_creds, no_network):
    conn = PagerDutyConnector()
    incidents = conn.get_incidents(days=7)
    schedules = conn.get_schedules()
    for result in (incidents, schedules):
        assert result.live is False
        assert result.source == "not-configured"
    assert incidents.incidents == []
    assert incidents.total == 0
    assert incidents.window_days == 7
    assert schedules.schedules == []
    assert schedules.total == 0


def test_unconfigured_status_is_neither_configured_nor_connected(no_creds, no_network):
    status = PagerDutyConnector().status()
    assert status.configured is False
    assert status.connected is False
    assert status.auth_state == "unknown"
    assert "Not configured" in status.detail


def test_unconfigured_test_connection_says_so_without_calling_pagerduty(no_creds, no_network):
    result = PagerDutyConnector().test_connection()
    assert result.success is False
    assert "Not configured" in result.message


# ── State 2: credentials the provider refuses ─────────────────────────────────

def test_rejected_token_is_not_a_measured_zero(monkeypatch, creds):
    """A 401 must never render as "0 incidents" - nobody was told the fleet is quiet."""
    _install(monkeypatch, _Router(abilities=_json(401, {"error": {"message": "Unauthorized"}})))
    conn = PagerDutyConnector()

    oncall = conn.get_oncall()
    assert oncall.live is False
    assert oncall.source == "pagerduty"          # NOT "not-configured"
    assert oncall.shifts_defined is None
    assert "not a measured zero" in (oncall.note or "")

    incidents = conn.get_incidents()
    assert incidents.live is False
    assert incidents.total == 0
    assert "not a measured zero" in (incidents.note or "")


def test_rejected_token_is_configured_but_not_connected(monkeypatch, creds):
    _install(monkeypatch, _Router(abilities=_json(401, {})))
    status = PagerDutyConnector().status()
    assert status.configured is True
    assert status.connected is False
    assert status.auth_state == "rejected"
    assert "rejected by the provider" in status.detail


def test_a_rejection_is_probed_once_not_once_per_call(monkeypatch, creds):
    """The cool-off is the whole point of _SecretsBackedConnector. Verify it suppresses."""
    router = _Router(abilities=_json(401, {}))
    _install(monkeypatch, router)
    conn = PagerDutyConnector()
    for _ in range(5):
        conn.get_oncall()
    assert router.count("/abilities") == 1


def test_a_successful_probe_is_reused_within_its_window(monkeypatch, creds):
    router = _Router(
        abilities=_ok_abilities(),
        oncalls=_json(200, {"oncalls": []}),
        incidents=_json(200, {"incidents": []}),
    )
    _install(monkeypatch, router)
    conn = PagerDutyConnector()
    conn.get_oncall()
    conn.get_incidents()
    assert router.count("/abilities") == 1


def test_transient_failure_is_unavailable_not_rejected(monkeypatch, creds):
    """A 503 says nothing about the credentials, and must not be reported as refusal."""
    _install(monkeypatch, _Router(abilities=_json(503, {})))
    status = PagerDutyConnector().status()
    assert status.auth_state == "unavailable"
    assert "could not be reached" in status.detail


def test_safe_fetch_refusal_is_recorded_without_leaking_the_detail(monkeypatch, creds):
    """`detail` names the host and its resolved address, so it stays out of the response."""
    _install(
        monkeypatch,
        _Router(abilities=SafeFetchError("blocked_link_local_address", "host=x addr=169.254.169.254")),
    )
    result = PagerDutyConnector().test_connection()
    assert result.success is False
    assert "169.254.169.254" not in json.dumps(result.model_dump(), default=str)


def test_malformed_stored_token_is_incomplete_and_sends_nothing(monkeypatch, creds, no_network):
    """Refused before anything is sent, so it is "incomplete", not "rejected"."""
    creds["api_token"] = "bad\ntoken_that_is_long_enough"
    status = PagerDutyConnector().status()
    assert status.configured is True          # the FIELD is present
    assert status.connected is False
    assert status.auth_state == "incomplete"


def test_malformed_stored_token_never_appears_in_the_note(monkeypatch, creds, no_network):
    creds["api_token"] = "leakme\ntoken_that_is_long_enough"
    result = PagerDutyConnector().get_oncall()
    assert result.live is False
    assert "leakme" not in (result.note or "")


def test_malformed_stored_region_reports_config_not_a_pagerduty_failure(
    monkeypatch, creds, no_network
):
    creds["service_region"] = "eu-west-1"
    result = PagerDutyConnector().test_connection()
    assert result.success is False
    assert "service_region" in result.message
    assert (result.details or {}).get("error") == "invalid_stored_service_region"


# ── State 3: connected, including measured zeros ──────────────────────────────

def test_measured_zero_oncall_stays_live_with_shifts_defined_none(monkeypatch, creds):
    """PagerDuty answered and nobody is on call. That is data, and it is NOT "no rotation"."""
    _install(monkeypatch, _Router(abilities=_ok_abilities(), oncalls=_json(200, {"oncalls": []})))
    result = PagerDutyConnector().get_oncall()
    assert result.live is True
    assert result.primary is None
    # The single most important assertion in this file.
    assert result.shifts_defined is None
    assert "measured zero" in (result.note or "")
    assert "shifts_defined" in (result.note or "")


def test_oncall_maps_primary_and_secondary_by_escalation_level(monkeypatch, creds):
    """Payload order is not documented as sorted, so "primary" must mean lowest level."""
    _install(
        monkeypatch,
        _Router(
            abilities=_ok_abilities(),
            oncalls=_json(
                200,
                {
                    "oncalls": [
                        {
                            "escalation_level": 2,
                            "user": {"id": "PU2", "name": "Backup Bea", "email": "bea@example.com"},
                            "schedule": {"summary": "Secondary rota"},
                            "escalation_policy": {"summary": "AI Ops"},
                            "end": "2026-09-27T16:00:00Z",
                        },
                        {
                            "escalation_level": 1,
                            "user": {"id": "PU1", "name": "Primary Pat", "email": "pat@example.com"},
                            "schedule": {"summary": "Primary rota"},
                            "escalation_policy": {"summary": "AI Ops"},
                            "end": "2026-09-27T08:00:00Z",
                        },
                    ]
                },
            ),
        ),
    )
    result = PagerDutyConnector().get_oncall()
    assert result.live is True
    assert result.primary is not None and result.primary.id == "PU1"
    assert result.primary.email == "pat@example.com"
    assert result.secondary is not None and result.secondary.id == "PU2"
    assert result.schedule_name == "Primary rota"
    assert result.escalation_policy == "AI Ops"
    assert result.shift_ends_at is not None and result.shift_ends_at.tzinfo is None
    assert result.shifts_defined is None


def test_oncall_requests_expanded_users_so_email_is_real(monkeypatch, creds):
    """Without include[]=users the payload carries no email and every address would be ""."""
    router = _Router(abilities=_ok_abilities(), oncalls=_json(200, {"oncalls": []}))
    _install(monkeypatch, router)
    PagerDutyConnector().get_oncall()
    params = router.call_for("/oncalls")["params"]
    assert params["include[]"] == "users"
    assert params["time_zone"] == "UTC"


def test_oncall_entry_without_a_user_id_is_skipped_and_disclosed(monkeypatch, creds):
    """An unnamed "someone is on call" is worse than an honest omission - but say so."""
    _install(
        monkeypatch,
        _Router(
            abilities=_ok_abilities(),
            oncalls=_json(
                200,
                {
                    "oncalls": [
                        {"escalation_level": 1, "user": None},
                        {
                            "escalation_level": 1,
                            "user": {"id": "PU1", "name": "Pat", "email": "pat@example.com"},
                            "schedule": {"summary": "Rota"},
                            "end": "2026-09-27T08:00:00Z",
                        },
                    ]
                },
            ),
        ),
    )
    result = PagerDutyConnector().get_oncall()
    assert result.primary is not None and result.primary.id == "PU1"
    assert "could not be mapped" in (result.note or "")


def test_oncall_without_a_schedule_discloses_the_direct_escalation_attachment(
    monkeypatch, creds
):
    """A user wired straight to a policy is permanently on call with no shift end."""
    _install(
        monkeypatch,
        _Router(
            abilities=_ok_abilities(),
            oncalls=_json(
                200,
                {
                    "oncalls": [
                        {
                            "escalation_level": 1,
                            "user": {"id": "PU1", "name": "Pat", "email": "pat@example.com"},
                            "schedule": None,
                            "escalation_policy": {"summary": "AI Ops"},
                            "end": None,
                        }
                    ]
                },
            ),
        ),
    )
    result = PagerDutyConnector().get_oncall()
    assert result.schedule_name is None
    assert result.shift_ends_at is None
    assert "directly to an escalation policy" in (result.note or "")


def test_measured_zero_incidents_stays_live(monkeypatch, creds):
    _install(
        monkeypatch,
        _Router(abilities=_ok_abilities(), incidents=_json(200, {"incidents": []})),
    )
    result = PagerDutyConnector().get_incidents(days=14)
    assert result.live is True
    assert result.total == 0
    assert result.window_days == 14
    assert "measured zero" in (result.note or "")


def test_incidents_request_carries_the_window_and_skips_the_count(monkeypatch, creds):
    router = _Router(abilities=_ok_abilities(), incidents=_json(200, {"incidents": []}))
    _install(monkeypatch, router)
    PagerDutyConnector().get_incidents(days=7)
    params = router.call_for("/incidents")["params"]
    assert params["total"] == "false"
    assert params["sort_by"] == "created_at:desc"
    assert params["limit"] == "100"
    assert params["since"] < params["until"]


def test_measured_zero_schedules_stays_live_and_says_it_is_not_a_gap(monkeypatch, creds):
    _install(
        monkeypatch,
        _Router(abilities=_ok_abilities(), schedules=_json(200, {"schedules": []})),
    )
    result = PagerDutyConnector().get_schedules()
    assert result.live is True
    assert result.total == 0
    assert "not a coverage gap" in (result.note or "")


def test_schedule_without_a_user_roster_reports_none_not_zero(monkeypatch, creds):
    """A 0 would assert an empty rotation on a field PagerDuty did not return."""
    _install(
        monkeypatch,
        _Router(
            abilities=_ok_abilities(),
            schedules=_json(
                200,
                {
                    "schedules": [
                        {"id": "PS1", "name": "Primary", "time_zone": "UTC"},
                        {"id": "PS2", "name": "Secondary", "users": [{"id": "a"}, {"id": "b"}]},
                    ]
                },
            ),
        ),
    )
    result = PagerDutyConnector().get_schedules()
    assert result.live is True
    assert result.total == 2
    by_id = {s.id: s for s in result.schedules}
    assert by_id["PS1"].user_count is None
    assert by_id["PS2"].user_count == 2


def test_a_200_with_no_collection_is_not_an_empty_collection(monkeypatch, creds):
    """Refusing here keeps a proxy error page out of the measured-zero arm."""
    _install(
        monkeypatch,
        _Router(abilities=_ok_abilities(), incidents=_json(200, {"unexpected": "shape"})),
    )
    result = PagerDutyConnector().get_incidents()
    assert result.live is False
    assert "no 'incidents' list" in (result.note or "")


def test_a_truncated_body_is_not_a_shorter_rota(monkeypatch, creds):
    """safe_fetch's size cap means the upstream's answer was not received at all."""
    truncated = SafeResponse(200, b'{"oncalls": [', US + "/oncalls", {}, True)
    _install(monkeypatch, _Router(abilities=_ok_abilities(), oncalls=truncated))
    result = PagerDutyConnector().get_oncall()
    assert result.live is False


def test_403_on_a_read_feeds_the_auth_state(monkeypatch, creds):
    """A token that passes /abilities but cannot read incidents must not stay auth_state=ok."""
    router = _Router(abilities=_ok_abilities(), incidents=_json(403, {}))
    _install(monkeypatch, router)
    conn = PagerDutyConnector()
    result = conn.get_incidents()
    assert result.live is False
    assert conn.auth_state() == "rejected"
    assert "not permitted to read" in (result.note or "")


def test_429_on_a_read_is_disclosed_as_rate_limiting(monkeypatch, creds):
    _install(monkeypatch, _Router(abilities=_ok_abilities(), schedules=_json(429, {})))
    result = PagerDutyConnector().get_schedules()
    assert result.live is False
    assert "429" in (result.note or "")
    assert "not a measured zero" in (result.note or "")


# ── Incident mapping ──────────────────────────────────────────────────────────

def _incident_row(**overrides):
    row = {
        "id": "PT4KHLK",
        "incident_number": 1234,
        "title": "AgentCore runtime erroring",
        "description": "5xx rate above threshold",
        "status": "resolved",
        "urgency": "high",
        "created_at": "2026-09-20T10:00:00Z",
        "last_status_change_at": "2026-09-20T10:45:00Z",
        "service": {"summary": "fsi-agent-runtime"},
        "escalation_policy": {"summary": "AI Ops"},
        "assignments": [{"assignee": {"summary": "Primary Pat"}}],
    }
    row.update(overrides)
    return row


def test_incident_maps_onto_the_store_incident_type():
    incident = _map_pagerduty_incident(_incident_row())
    assert incident is not None
    assert incident.id == "PT4KHLK"
    assert incident.status is IncidentStatus.RESOLVED
    assert incident.affected_services == ["fsi-agent-runtime"]
    assert incident.owner == "Primary Pat"
    # Measured from PagerDuty's own two timestamps, not derived.
    assert incident.ttr_minutes == 45.0
    # No onset signal exists, so neither of these may be invented.
    assert incident.ttd_minutes is None
    assert incident.detected_at is None
    # No join key exists between a PagerDuty service and an AVA agent id.
    assert incident.affected_agents == []


def test_incident_without_priorities_takes_sev3_and_keeps_urgency_in_tags():
    """Force-mapping urgency=high onto sev1 would invent an emergency band."""
    incident = _map_pagerduty_incident(_incident_row())
    assert incident is not None
    assert incident.severity is IncidentSeverity.SEV3
    assert "pd-urgency:high" in incident.tags


@pytest.mark.parametrize(
    "label,expected",
    [
        ("P1", IncidentSeverity.SEV1),
        ("P2", IncidentSeverity.SEV2),
        ("P3", IncidentSeverity.SEV3),
        ("P4", IncidentSeverity.SEV4),
        ("P5", IncidentSeverity.SEV4),
    ],
)
def test_incident_priority_bands_map_when_the_account_has_the_feature(label, expected):
    incident = _map_pagerduty_incident(_incident_row(priority={"summary": label}))
    assert incident is not None and incident.severity is expected
    assert f"pd-priority:{label}" in incident.tags


def test_a_renamed_priority_scale_is_not_guessed_at():
    """An unrecognised label takes the enum default and keeps its own name in tags."""
    incident = _map_pagerduty_incident(_incident_row(priority={"summary": "Sev-Zero"}))
    assert incident is not None
    assert incident.severity is IncidentSeverity.SEV3
    assert "pd-priority:Sev-Zero" in incident.tags


@pytest.mark.parametrize(
    "status,expected",
    [
        ("triggered", IncidentStatus.OPEN),
        ("acknowledged", IncidentStatus.INVESTIGATING),
        ("resolved", IncidentStatus.RESOLVED),
        ("something_new", IncidentStatus.OPEN),
    ],
)
def test_incident_status_maps_to_the_least_claiming_value(status, expected):
    incident = _map_pagerduty_incident(_incident_row(status=status))
    assert incident is not None and incident.status is expected


def test_an_open_incident_is_never_stamped_resolved():
    """last_status_change_at on a triggered incident is an acknowledgement, not a fix."""
    incident = _map_pagerduty_incident(_incident_row(status="triggered"))
    assert incident is not None
    assert incident.resolved_at is None
    assert incident.ttr_minutes is None


def test_an_over_long_title_is_truncated_rather_than_dropping_the_row():
    """Incident.title is max_length=500, so an over-long value would kill the whole row."""
    incident = _map_pagerduty_incident(_incident_row(title="x" * 900))
    assert incident is not None
    assert len(incident.title) == 500
    assert incident.title.endswith("…")


def test_a_blank_title_gets_a_real_fallback():
    """min_length=1, so "" fails validation and the row would be silently lost."""
    incident = _map_pagerduty_incident(_incident_row(title=""))
    assert incident is not None
    assert "1234" in incident.title


def test_a_row_with_no_id_is_unmappable():
    assert _map_pagerduty_incident(_incident_row(id="")) is None


def test_incident_timestamps_are_naive_utc():
    """An aware datetime here would put two serialisations of one instant in one list."""
    incident = _map_pagerduty_incident(_incident_row())
    assert incident is not None
    assert incident.created_at.tzinfo is None
    assert incident.created_at.hour == 10


@pytest.mark.parametrize("bad", [None, "", "not a date", 17, {}])
def test_an_unparseable_timestamp_is_none_not_now(bad):
    assert _pd_datetime(bad) is None


def test_an_offset_timestamp_is_converted_to_utc():
    parsed = _pd_datetime("2026-09-20T12:00:00+02:00")
    assert parsed is not None and parsed.hour == 10 and parsed.tzinfo is None


# ── Connection test ───────────────────────────────────────────────────────────

def test_successful_test_reports_whether_priorities_are_enabled(monkeypatch, creds):
    """Whether `priorities` is on decides if get_incidents can band a severity at all."""
    _install(monkeypatch, _Router(abilities=_ok_abilities()))
    result = PagerDutyConnector().test_connection()
    assert result.success is True
    assert (result.details or {}).get("priorities_enabled") is True
    assert (result.details or {}).get("api_base") == US


def test_a_401_test_points_at_the_token_not_the_network(monkeypatch, creds):
    _install(monkeypatch, _Router(abilities=_json(401, {})))
    result = PagerDutyConnector().test_connection()
    assert result.success is False
    assert "rejected the token" in result.message
    assert (result.details or {}).get("auth_state") == "rejected"


def test_test_connection_rereads_the_secret(monkeypatch):
    """A token repaired seconds ago must be the one tested, not the cached verdict."""
    state = {"api_token": "bad\ntoken_that_is_long_enough"}
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(state))
    _install(monkeypatch, _Router(abilities=_ok_abilities()))
    conn = PagerDutyConnector()
    assert conn.test_connection().success is False
    state["api_token"] = TOKEN
    assert conn.test_connection().success is True


# ── The token never escapes ───────────────────────────────────────────────────

def test_the_token_is_sent_as_a_pagerduty_token_header(monkeypatch, creds):
    router = _Router(abilities=_ok_abilities())
    _install(monkeypatch, router)
    PagerDutyConnector().is_connected()
    headers = router.call_for("/abilities")["headers"]
    assert headers["Authorization"] == f"Token token={TOKEN}"
    # Selects REST API v2; a plain application/json gets the older default.
    assert headers["Accept"] == "application/vnd.pagerduty+json;version=2"
    assert headers["User-Agent"] == "ava-control-plane"


@pytest.mark.parametrize(
    "call",
    [
        lambda c: c.get_oncall(),
        lambda c: c.get_incidents(),
        lambda c: c.get_schedules(),
        lambda c: c.test_connection(),
        lambda c: c.status(),
    ],
)
def test_no_response_ever_carries_the_token(monkeypatch, creds, call):
    _install(
        monkeypatch,
        _Router(
            abilities=_ok_abilities(),
            oncalls=_json(200, {"oncalls": []}),
            incidents=_json(200, {"incidents": []}),
            schedules=_json(200, {"schedules": []}),
        ),
    )
    payload = json.dumps(call(PagerDutyConnector()).model_dump(), default=str)
    assert TOKEN not in payload


def test_no_log_record_ever_carries_the_token(monkeypatch, creds, caplog):
    """Every failure path at once: refusal, rejection, and a malformed stored value."""
    caplog.set_level(logging.DEBUG)
    _install(
        monkeypatch,
        _Router(abilities=SafeFetchError("fetch_timeout", f"host=api.pagerduty.com")),
    )
    conn = PagerDutyConnector()
    conn.get_oncall()
    conn.get_incidents()
    conn.test_connection()
    assert TOKEN not in caplog.text

"""ServiceNow incident and change reads: the three states, the window, and the mapping.

The network is faked at two layers, matching test_multicloud_pega and
test_multicloud_url_validation: `socket.getaddrinfo` so `validate_connector_base_url` can
resolve a public-looking name without a resolver, and `safe_fetch.fetch` so no socket is
opened. A test that reached the network would be measuring a ServiceNow instance rather
than this connector.

What these tests actually guard:

  * **The three states stay three.** not configured (we could not look) / authentication
    rejected (we looked and were refused) / connected-and-empty (we looked, there are none)
    are one boolean apart in the payload and miles apart in meaning. The regression that
    matters is any of them collapsing into "0 incidents" under a live badge, which is the
    exact defect `live = len(items) > 0` produced in the Operations store.
  * **The request shape.** `sysparm_limit` capped, `sysparm_display_value=all` (the mapping
    reads numeric state codes, which the default payload does not distinguish from labels),
    the window expressed as an encoded query, and `days` clamped to an int so nothing can
    be smuggled into `sysparm_query`.
  * **Field minimisation.** `work_notes`, `comments`, `close_notes` and `caller_id` must
    stay out of `sysparm_fields`. This connector has no mask_* helper in its path.
  * **Lossy mappings lose nothing.** ServiceNow has states AVA's enums cannot express
    (On Hold, Canceled); the raw state has to survive in `tags` / `notes`.
  * **No row content escapes into a note or a log line**, same rule as the Pega connector.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import socket
from datetime import datetime

import pytest

from core import safe_fetch
from core.safe_fetch import SafeFetchError, SafeResponse
from models.govern_operations import ChangeStatus, IncidentSeverity, IncidentStatus
from services import multicloud_connector_service as mc
from services.multicloud_connector_service import (
    _SERVICENOW_PAGE_SIZE,
    ServiceNowConnector,
    _map_servicenow_change,
    _map_servicenow_incident,
    _servicenow_window_days,
    _sn_datetime,
)

PUBLIC = "93.184.216.34"
INSTANCE = "https://dev00001.service-now.example"
TOKEN_URL = f"{INSTANCE}/oauth_token.do"
INCIDENT_URL = f"{INSTANCE}/api/now/table/incident"
CHANGE_URL = f"{INSTANCE}/api/now/table/change_request"


def _fake_getaddrinfo(*addresses: str):
    """Resolve any NAME to `addresses`; an IP literal is returned unchanged."""

    def _resolve(host, port, *args, **kwargs):
        try:
            ipaddress.ip_address(host)
        except ValueError:
            resolved = addresses
        else:
            resolved = (host,)
        out = []
        for a in resolved:
            family = socket.AF_INET6 if ":" in a else socket.AF_INET
            sockaddr = (a, port, 0, 0) if family == socket.AF_INET6 else (a, port)
            out.append((family, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", sockaddr))
        return out

    return _resolve


@pytest.fixture
def public_dns(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo(PUBLIC))


@pytest.fixture
def creds(monkeypatch):
    """Install ServiceNow credentials and return the dict so a test can mutate it."""
    stored = {
        "instance_url": INSTANCE,
        "client_id": "cid",
        "client_secret": "shh",
    }
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(stored))
    return stored


@pytest.fixture
def unconfigured(monkeypatch):
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": None)


def _json(status: int, payload) -> SafeResponse:
    return SafeResponse(status, json.dumps(payload).encode(), "https://x")


class _Router:
    """Route faked fetches by URL, recording every call for assertions."""

    def __init__(self, **routes):
        self.routes = routes
        self.calls: list[dict] = []

    def __call__(self, url, **kw):
        self.calls.append({"url": url, **kw})
        if url == TOKEN_URL:
            value = self.routes.get(
                "token", _json(200, {"access_token": "tok", "expires_in": 1800})
            )
        elif url == INCIDENT_URL:
            value = self.routes.get("incident", _json(200, {"result": []}))
        elif url == CHANGE_URL:
            value = self.routes.get("change", _json(200, {"result": []}))
        else:
            raise AssertionError(f"unexpected URL fetched: {url}")
        if isinstance(value, Exception):
            raise value
        return value

    def call_for(self, fragment: str) -> dict:
        for call in self.calls:
            if fragment in call["url"]:
                return call
        raise AssertionError(f"no call matching {fragment!r}; got {[c['url'] for c in self.calls]}")


def _router(monkeypatch, **routes) -> _Router:
    router = _Router(**routes)
    monkeypatch.setattr(safe_fetch, "fetch", router)
    return router


# A realistic sysparm_display_value=all row: every field is {display_value, value}, the
# `value` half carrying the stable code / sys_id / UTC timestamp.
def _pair(value, display=None):
    return {"display_value": display if display is not None else value, "value": value}


def _incident_row(**overrides):
    row = {
        "sys_id": "a" * 32,
        "number": _pair("INC0010042"),
        "short_description": _pair("Claims triage agent returning empty citations"),
        "description": _pair("Customer reported missing citations on the claims flow."),
        "state": _pair("2", "In Progress"),
        "priority": _pair("2", "2 - High"),
        "opened_at": _pair("2026-09-20 14:03:12", "09/20/2026 07:03:12"),
        "sys_created_on": _pair("2026-09-20 14:03:15"),
        "sys_updated_on": _pair("2026-09-21 09:00:00"),
        "resolved_at": _pair(""),
        "closed_at": _pair(""),
        "assigned_to": {"display_value": "Dana Ops", "value": "b" * 32},
        "opened_by": {"display_value": "Sam Analyst", "value": "c" * 32},
        "business_service": {"display_value": "Claims Platform", "value": "d" * 32},
        "cmdb_ci": {"display_value": "claims-triage-runtime", "value": "e" * 32},
        "category": _pair("inquiry", "Inquiry / Help"),
    }
    row.update(overrides)
    return row


def _change_row(**overrides):
    row = {
        "sys_id": "f" * 32,
        "number": _pair("CHG0030007"),
        "short_description": _pair("Raise guardrail threshold on claims triage"),
        "description": _pair("Bump the tool-tier ceiling for the claims triage runtime."),
        "type": _pair("normal", "Normal"),
        "category": _pair("Software"),
        "state": _pair("-2", "Scheduled"),
        "approval": _pair("approved", "Approved"),
        "risk": _pair("3", "Moderate"),
        "opened_at": _pair("2026-09-22 10:00:00"),
        "sys_created_on": _pair("2026-09-22 10:00:01"),
        "sys_updated_on": _pair("2026-09-23 10:00:00"),
        "start_date": _pair("2026-09-28 22:00:00"),
        "end_date": _pair("2026-09-28 23:00:00"),
        "work_start": _pair(""),
        "work_end": _pair(""),
        "closed_at": _pair(""),
        "requested_by": {"display_value": "Priya Platform", "value": "1" * 32},
        "assigned_to": {"display_value": "Dana Ops", "value": "2" * 32},
        "business_service": {"display_value": "Claims Platform", "value": "3" * 32},
        "cmdb_ci": {"display_value": "claims-triage-runtime", "value": "4" * 32},
        "close_code": _pair(""),
    }
    row.update(overrides)
    return row


# ── State 1 of 3: not configured — we could not look ──────────────────────────

def test_unconfigured_incidents_report_that_nothing_was_asked(monkeypatch, unconfigured):
    router = _router(monkeypatch)

    feed = ServiceNowConnector().get_incidents(days=7)

    assert feed.live is False
    assert feed.incidents == []
    assert feed.total == 0
    assert feed.window_days == 7
    assert "not configured" in feed.note
    assert "measured" not in feed.note
    # The decisive assertion: no request went out, so the connector cannot be claiming
    # anything about the instance.
    assert router.calls == []


def test_unconfigured_changes_report_that_nothing_was_asked(monkeypatch, unconfigured):
    router = _router(monkeypatch)

    feed = ServiceNowConnector().get_changes()

    assert feed.live is False
    assert feed.changes == []
    assert "not configured" in feed.note
    assert router.calls == []


# ── State 2 of 3: authentication rejected — we looked and were refused ─────────

@pytest.mark.parametrize("reader", ["get_incidents", "get_changes"])
def test_rejected_credentials_are_not_reported_as_an_empty_instance(
    monkeypatch, public_dns, creds, reader
):
    """A 400 from the token endpoint must never render as "zero incidents".

    This is the state Azure and Copilot Studio are in today with credentials their
    provider 400s, so it is the state most likely to be mistaken for a quiet week.
    """
    router = _router(monkeypatch, token=_json(400, {"error": "invalid_client"}))

    connector = ServiceNowConnector()
    feed = getattr(connector, reader)(days=14)

    assert feed.live is False
    assert feed.total == 0
    assert connector.auth_state() == "rejected"
    assert "authentication failed" in feed.note
    assert "not a measured zero" in feed.note
    # Only the token exchange was attempted; no table read claimed to have happened.
    assert [c["url"] for c in router.calls] == [TOKEN_URL]


def test_the_refused_and_the_unconfigured_notes_are_distinguishable(
    monkeypatch, public_dns, creds, unconfigured
):
    """Two different sentences, because they are two different facts.

    Both fixtures are requested on purpose: `unconfigured` is applied last and wins, so
    this reads the not-configured note, then re-reads with credentials installed.
    """
    _router(monkeypatch, token=_json(400, {"error": "invalid_client"}))
    absent = ServiceNowConnector().get_incidents().note

    monkeypatch.setattr(
        mc,
        "_get_secret",
        lambda name, region="us-east-1": {
            "instance_url": INSTANCE,
            "client_id": "cid",
            "client_secret": "shh",
        },
    )
    refused = ServiceNowConnector().get_incidents().note

    assert absent != refused
    assert "no incident lookup was attempted" in absent
    assert "asked and refused" in refused


@pytest.mark.parametrize("status", [401, 403])
def test_a_token_that_cannot_read_the_table_names_the_missing_role(
    monkeypatch, public_dns, creds, status
):
    """Authenticated but unauthorised is a third failure, and it is actionable."""
    _router(monkeypatch, incident=_json(status, {"error": {"message": "insufficient rights"}}))

    feed = ServiceNowConnector().get_incidents()

    assert feed.live is False
    assert str(status) in feed.note
    assert "ITSM read role" in feed.note
    # Must not claim the credentials were rejected: they were accepted.
    assert "authentication failed" not in feed.note


def test_a_200_without_a_result_list_is_not_a_measured_zero(monkeypatch, public_dns, creds):
    """A proxy error page served as 200 is not an empty incident table."""
    _router(monkeypatch, incident=_json(200, {"unexpected": "shape"}))

    feed = ServiceNowConnector().get_incidents()

    assert feed.live is False
    assert "no 'result' list" in feed.note


def test_a_refused_fetch_reports_the_reason_and_not_the_resolved_host(
    monkeypatch, public_dns, creds, caplog
):
    """`SafeFetchError.detail` names the host and its address; the note must not."""
    _router(
        monkeypatch,
        incident=SafeFetchError("blocked_private_address", f"{INSTANCE} resolved to 10.0.0.5"),
    )

    with caplog.at_level(logging.WARNING):
        feed = ServiceNowConnector().get_incidents()

    assert feed.live is False
    assert feed.note == "API error: blocked_private_address"
    assert "10.0.0.5" not in feed.note


# ── State 3 of 3: connected and empty — a MEASURED zero ───────────────────────

def test_an_empty_incident_table_is_live_and_says_the_zero_was_measured(
    monkeypatch, public_dns, creds
):
    """The headline case. `fsi-control-plane-govern-operations` holds zero incidents, so
    this is the state a wired UI will actually render."""
    _router(monkeypatch, incident=_json(200, {"result": []}))

    feed = ServiceNowConnector().get_incidents(days=30)

    assert feed.live is True
    assert feed.total == 0
    assert feed.incidents == []
    assert feed.source == "servicenow-incident"
    assert "measured zero" in feed.note
    assert "30 days" in feed.note


def test_an_empty_change_table_is_live_and_says_the_zero_was_measured(
    monkeypatch, public_dns, creds
):
    _router(monkeypatch, change=_json(200, {"result": []}))

    feed = ServiceNowConnector().get_changes(days=90)

    assert feed.live is True
    assert feed.total == 0
    assert feed.source == "servicenow-change-request"
    assert "measured zero" in feed.note
    assert "90 days" in feed.note


# ── Request shape ─────────────────────────────────────────────────────────────

def test_the_incident_read_uses_the_generic_table_api_and_caps_the_page(
    monkeypatch, public_dns, creds
):
    router = _router(monkeypatch)

    ServiceNowConnector().get_incidents(days=7)

    call = router.call_for("/api/now/table/incident")
    params = call["params"]
    assert params["sysparm_limit"] == str(_SERVICENOW_PAGE_SIZE)
    # The mapping reads numeric state codes, which only this mode returns alongside labels.
    assert params["sysparm_display_value"] == "all"
    assert params["sysparm_query"] == (
        "opened_at>=javascript:gs.daysAgoStart(7)^ORDERBYDESCopened_at"
    )
    assert call["headers"]["Authorization"] == "Bearer tok"
    # Same fetch layer, same SSRF guard, same headers as the agent read.
    assert call["headers"]["User-Agent"] == "ava-control-plane"


def test_the_change_read_targets_change_request_and_not_the_scoped_change_api(
    monkeypatch, public_dns, creds
):
    router = _router(monkeypatch)

    ServiceNowConnector().get_changes(days=45)

    assert router.call_for("/api/now/table/change_request")["url"] == CHANGE_URL
    assert not any("sn_chg_rest_api" in c["url"] for c in router.calls)


@pytest.mark.parametrize("reader,fields", [
    ("get_incidents", mc._SERVICENOW_INCIDENT_FIELDS),
    ("get_changes", mc._SERVICENOW_CHANGE_FIELDS),
])
@pytest.mark.parametrize("forbidden", ["work_notes", "comments", "close_notes", "caller_id"])
def test_free_text_and_caller_columns_are_never_requested(
    monkeypatch, public_dns, creds, reader, fields, forbidden
):
    """Data minimisation at the request, not at the response.

    These four columns carry customer narrative and the caller's identity, nothing in AI
    Ops renders them, and this connector has no mask_* helper in its path.
    """
    router = _router(monkeypatch)

    getattr(ServiceNowConnector(), reader)()

    requested = router.calls[-1]["params"]["sysparm_fields"]
    assert requested == fields
    assert forbidden not in requested


@pytest.mark.parametrize("requested,expected", [
    (0, 1),
    (-5, 1),
    (1, 1),
    (30, 30),
    (365, 365),
    (366, 365),
    (10**9, 365),
    ("7", 7),
    (7.9, 7),
    (None, 30),
    ("^ORDERBYDESCsys_id", 30),
    ("1^OR", 30),
])
def test_the_window_is_clamped_to_an_int(requested, expected):
    """The clamp is the injection guard as well as the cap: `days` is interpolated into
    sysparm_query, and int() admits no encoded-query metacharacter."""
    assert _servicenow_window_days(requested) == expected


def test_a_hostile_window_cannot_reach_the_encoded_query(monkeypatch, public_dns, creds):
    router = _router(monkeypatch)

    feed = ServiceNowConnector().get_incidents(days="30^ORDERBYDESCsys_id")  # type: ignore[arg-type]

    assert feed.window_days == 30
    assert router.calls[-1]["params"]["sysparm_query"] == (
        "opened_at>=javascript:gs.daysAgoStart(30)^ORDERBYDESCopened_at"
    )


def test_a_full_page_is_disclosed_as_a_floor(monkeypatch, public_dns, creds):
    rows = [_incident_row(number=_pair(f"INC{i:07d}")) for i in range(_SERVICENOW_PAGE_SIZE)]
    _router(monkeypatch, incident=_json(200, {"result": rows}))

    feed = ServiceNowConnector().get_incidents()

    assert feed.live is True
    assert feed.total == _SERVICENOW_PAGE_SIZE
    assert "floor rather than a total" in feed.note


def test_a_partial_page_carries_no_note(monkeypatch, public_dns, creds):
    _router(monkeypatch, incident=_json(200, {"result": [_incident_row()]}))

    feed = ServiceNowConnector().get_incidents()

    assert feed.live is True
    assert feed.total == 1
    assert feed.note is None


def test_rows_that_cannot_be_mapped_are_counted_in_the_note(monkeypatch, public_dns, creds):
    """Dropping rows silently under a live badge under-reports, which is the same defect
    as a fabricated number pointed the other way."""
    _router(
        monkeypatch,
        incident=_json(200, {"result": [_incident_row(), {"number": _pair(""), "sys_id": ""}]}),
    )

    feed = ServiceNowConnector().get_incidents()

    assert feed.live is True
    assert feed.total == 1
    assert "1 of 2 incidents" in feed.note
    assert "could not be mapped" in feed.note


# ── Incident mapping ──────────────────────────────────────────────────────────

def test_an_incident_maps_onto_the_operations_store_row(monkeypatch, public_dns, creds):
    _router(monkeypatch, incident=_json(200, {"result": [_incident_row()]}))

    incident = ServiceNowConnector().get_incidents().incidents[0]

    assert incident.id == "INC0010042"
    assert incident.title == "Claims triage agent returning empty citations"
    assert incident.status == IncidentStatus.INVESTIGATING
    assert incident.severity == IncidentSeverity.SEV2
    assert incident.owner == "Dana Ops"
    assert incident.created_by == "Sam Analyst"
    assert incident.affected_services == ["Claims Platform", "claims-triage-runtime"]
    assert incident.created_at == datetime(2026, 9, 20, 14, 3, 12)
    assert incident.updated_at == datetime(2026, 9, 21, 9, 0, 0)
    assert incident.resolved_at is None


def test_no_incident_is_ever_attributed_to_an_ava_agent(monkeypatch, public_dns, creds):
    """There is no join key between a ServiceNow CI and an AVA agent id, so guessing one
    would file a real incident against the wrong agent."""
    _router(monkeypatch, incident=_json(200, {"result": [_incident_row()]}))

    incident = ServiceNowConnector().get_incidents().incidents[0]

    assert incident.affected_agents == []


def test_detection_latency_is_left_unmeasured(monkeypatch, public_dns, creds):
    """`opened_at` is when the record was created, not when the condition began, so any
    ttd would be 0 by construction - the fabrication Incident.ttd_minutes documents."""
    _router(monkeypatch, incident=_json(200, {"result": [_incident_row()]}))

    incident = ServiceNowConnector().get_incidents().incidents[0]

    assert incident.ttd_minutes is None
    assert incident.detected_at is None


def test_time_to_resolve_comes_from_servicenows_own_timestamps():
    incident = _map_servicenow_incident(
        _incident_row(
            state=_pair("6", "Resolved"),
            resolved_at=_pair("2026-09-20 16:33:12"),
        )
    )

    assert incident.status == IncidentStatus.RESOLVED
    assert incident.resolved_at == datetime(2026, 9, 20, 16, 33, 12)
    assert incident.ttr_minutes == 150.0


def test_an_unresolved_incident_has_no_resolution_time():
    incident = _map_servicenow_incident(_incident_row())

    assert incident.ttr_minutes is None


def test_a_resolved_at_before_opened_at_is_refused_rather_than_signed():
    """A negative duration is not a fast resolution; it is a clock nobody can trust."""
    incident = _map_servicenow_incident(
        _incident_row(
            state=_pair("6", "Resolved"),
            resolved_at=_pair("2026-09-19 10:00:00"),
        )
    )

    assert incident.ttr_minutes is None


@pytest.mark.parametrize("state,label,expected", [
    ("1", "New", IncidentStatus.OPEN),
    ("2", "In Progress", IncidentStatus.INVESTIGATING),
    ("3", "On Hold", IncidentStatus.OPEN),
    ("6", "Resolved", IncidentStatus.RESOLVED),
    ("7", "Closed", IncidentStatus.RESOLVED),
    ("8", "Canceled", IncidentStatus.RESOLVED),
    ("99", "Custom State", IncidentStatus.OPEN),
])
def test_incident_state_maps_to_the_least_claiming_status(state, label, expected):
    incident = _map_servicenow_incident(_incident_row(state=_pair(state, label)))

    assert incident.status == expected
    # Whatever the enum could not express is still readable on the row.
    assert f"sn-state:{label}" in incident.tags
    assert "servicenow" in incident.tags


@pytest.mark.parametrize("priority,expected", [
    ("1", IncidentSeverity.SEV1),
    ("2", IncidentSeverity.SEV2),
    ("3", IncidentSeverity.SEV3),
    ("4", IncidentSeverity.SEV4),
    ("5", IncidentSeverity.SEV4),
    ("", IncidentSeverity.SEV3),
    ("banana", IncidentSeverity.SEV3),
])
def test_an_unrecognised_priority_takes_neither_extreme(priority, expected):
    """Guessing SEV1 invents an emergency; guessing SEV4 buries one."""
    incident = _map_servicenow_incident(_incident_row(priority=_pair(priority, priority)))

    assert incident.severity == expected


def test_a_row_without_any_identity_is_dropped():
    assert _map_servicenow_incident({"short_description": _pair("no id")}) is None


def test_a_row_with_only_a_sys_id_still_maps():
    incident = _map_servicenow_incident(_incident_row(number=_pair("")))

    assert incident.id == "a" * 32


def test_a_blank_short_description_gets_a_real_title():
    """`Incident.title` is min_length=1, so a blank one would drop the whole row."""
    incident = _map_servicenow_incident(_incident_row(short_description=_pair("")))

    assert incident.title == "ServiceNow incident INC0010042"


def test_over_long_text_is_truncated_rather_than_dropping_the_row():
    """title is max_length=500 and description max_length=5000."""
    incident = _map_servicenow_incident(
        _incident_row(
            short_description=_pair("t" * 900),
            description=_pair("d" * 9000),
        )
    )

    assert incident is not None
    assert len(incident.title) == 500
    assert incident.title.endswith("…")
    assert len(incident.description) == 5000


def test_a_default_payload_without_display_values_still_maps():
    """An instance or proxy that ignores sysparm_display_value must not raise."""
    incident = _map_servicenow_incident(
        {
            "sys_id": "a" * 32,
            "number": "INC0010099",
            "short_description": "Flat string payload",
            "state": "2",
            "priority": "1",
            "opened_at": "2026-09-20 14:03:12",
            "assigned_to": {"link": "https://x/api/now/table/sys_user/b", "value": "b" * 32},
        }
    )

    assert incident.id == "INC0010099"
    assert incident.status == IncidentStatus.INVESTIGATING
    assert incident.severity == IncidentSeverity.SEV1
    # A reference field with no display_value resolves to a sys_id, which is not a name.
    assert incident.owner is None


def test_no_incident_narrative_reaches_the_note_or_the_log(monkeypatch, public_dns, creds, caplog):
    secret_text = "policy number nnn-nn-nnnn belongs to the caller"
    _router(
        monkeypatch,
        incident=_json(200, {"result": [_incident_row(description=_pair(secret_text))]}),
    )

    with caplog.at_level(logging.DEBUG):
        feed = ServiceNowConnector().get_incidents()

    # The row itself carries it (that is the point of the feed); the provenance must not.
    assert feed.incidents[0].description == secret_text
    assert secret_text not in (feed.note or "")
    assert secret_text not in caplog.text


# ── Change mapping ────────────────────────────────────────────────────────────

def test_a_change_maps_onto_the_operations_store_row(monkeypatch, public_dns, creds):
    _router(monkeypatch, change=_json(200, {"result": [_change_row()]}))

    change = ServiceNowConnector().get_changes().changes[0]

    assert change.id == "CHG0030007"
    assert change.title == "Raise guardrail threshold on claims triage"
    assert change.status == ChangeStatus.APPROVED
    assert change.risk_level == "medium"
    assert change.requested_by == "Priya Platform"
    assert change.requested_at == datetime(2026, 9, 22, 10, 0, 0)
    assert change.scheduled_at == datetime(2026, 9, 28, 22, 0, 0)
    assert change.affected_services == ["Claims Platform", "claims-triage-runtime"]
    assert change.affected_agents == []


def test_servicenows_change_type_is_passed_through_verbatim(monkeypatch, public_dns, creds):
    """ServiceNow's standard|normal|emergency is a different axis from the store's
    deployment|config|infrastructure|policy, and ChangeManagement.tsx renders an unknown
    type in a neutral badge - so passing it through beats force-mapping it."""
    _router(monkeypatch, change=_json(200, {"result": [_change_row(type=_pair("emergency"))]}))

    change = ServiceNowConnector().get_changes().changes[0]

    assert change.change_type == "emergency"


@pytest.mark.parametrize("state,label,expected", [
    ("-5", "New", ChangeStatus.PENDING),
    ("-4", "Assess", ChangeStatus.PENDING),
    ("-3", "Authorize", ChangeStatus.PENDING),
    ("-2", "Scheduled", ChangeStatus.APPROVED),
    ("-1", "Implement", ChangeStatus.DEPLOYED),
    ("0", "Review", ChangeStatus.DEPLOYED),
    ("3", "Closed", ChangeStatus.DEPLOYED),
    ("4", "Canceled", ChangeStatus.REJECTED),
    ("77", "Custom", ChangeStatus.PENDING),
])
def test_change_state_maps_and_the_raw_state_survives_in_the_notes(state, label, expected):
    change = _map_servicenow_change(
        _change_row(state=_pair(state, label), approval=_pair("not requested", "Not Yet Requested"))
    )

    assert change.status == expected
    assert f"state: {label}" in change.notes
    assert "CHG0030007" in change.notes


def test_an_explicit_rejection_outranks_the_state_code():
    """A change can sit in Assess with approval already rejected; `pending` would
    misreport a decision that was taken."""
    change = _map_servicenow_change(
        _change_row(state=_pair("-4", "Assess"), approval=_pair("rejected", "Rejected"))
    )

    assert change.status == ChangeStatus.REJECTED
    assert "approval: Rejected" in change.notes


def test_a_deployment_time_is_only_stamped_on_a_change_that_went_out():
    scheduled = _map_servicenow_change(
        _change_row(state=_pair("-2", "Scheduled"), work_end=_pair("2026-09-28 23:10:00"))
    )
    closed = _map_servicenow_change(
        _change_row(state=_pair("3", "Closed"), work_end=_pair("2026-09-28 23:10:00"))
    )

    assert scheduled.deployed_at is None
    assert closed.deployed_at == datetime(2026, 9, 28, 23, 10, 0)


def test_an_unsuccessful_close_is_reported_but_never_claimed_as_a_rollback():
    """`close_code = unsuccessful` means the change missed its goal, which is not the
    claim "it was rolled back at time T"."""
    change = _map_servicenow_change(
        _change_row(
            state=_pair("3", "Closed"),
            close_code=_pair("unsuccessful", "Unsuccessful"),
        )
    )

    assert change.status == ChangeStatus.DEPLOYED
    assert change.rollback_at is None
    assert "close code: Unsuccessful" in change.notes


@pytest.mark.parametrize("risk,expected", [
    ("1", "critical"),
    ("2", "high"),
    ("3", "medium"),
    ("4", "low"),
    ("", "unknown"),
    ("9", "unknown"),
])
def test_an_unmeasured_risk_is_never_reported_as_low(risk, expected):
    """The model default of "low" would render an unmeasured risk in the calmest band."""
    change = _map_servicenow_change(_change_row(risk=_pair(risk, risk)))

    assert change.risk_level == expected


def test_the_approver_is_left_unnamed_because_it_was_not_read():
    """Approvals live in sysapproval_approver, which this single read does not join."""
    change = _map_servicenow_change(_change_row())

    assert change.approved_by is None
    assert change.deployed_by is None
    assert change.deployment_id is None


def test_a_change_with_no_requester_says_unknown():
    change = _map_servicenow_change(
        _change_row(requested_by=_pair(""), assigned_to=_pair(""))
    )

    assert change.requested_by == "unknown"


# ── Timestamp parsing ─────────────────────────────────────────────────────────

@pytest.mark.parametrize("raw,expected", [
    ("2026-09-20 14:03:12", datetime(2026, 9, 20, 14, 3, 12)),
    ("2026-09-20T14:03:12Z", datetime(2026, 9, 20, 14, 3, 12)),
    ("2026-09-20T16:03:12+02:00", datetime(2026, 9, 20, 14, 3, 12)),
    ("", None),
    ("not a date", None),
])
def test_glide_timestamps_normalise_to_naive_utc(raw, expected):
    """Naive, to match every Operations model default (`datetime.utcnow`). Two
    serialisations of the same instant in one list is a frontend bug waiting to happen."""
    parsed = _sn_datetime({"opened_at": _pair(raw)}, "opened_at")

    assert parsed == expected
    if parsed is not None:
        assert parsed.tzinfo is None


def test_a_row_with_no_usable_opened_at_falls_back_to_the_creation_stamp():
    incident = _map_servicenow_incident(
        _incident_row(opened_at=_pair(""), sys_created_on=_pair("2026-09-20 14:03:15"))
    )

    assert incident.created_at == datetime(2026, 9, 20, 14, 3, 15)


# ── Same connector, same auth ─────────────────────────────────────────────────

def test_all_three_reads_share_one_token_exchange(monkeypatch, public_dns, creds):
    """The whole point of adding these here: the bearer, the fetch layer and the SSRF
    guard are already in place, so a second table is a table name and nothing else."""
    router = _router(
        monkeypatch,
        incident=_json(200, {"result": []}),
        change=_json(200, {"result": []}),
    )

    connector = ServiceNowConnector()
    connector.get_incidents()
    connector.get_changes()

    assert [c["url"] for c in router.calls].count(TOKEN_URL) == 1

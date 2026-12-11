"""Pega connector: token path validation, the two agent sources, and honest degrade.

The network is faked at two layers on purpose, matching test_multicloud_url_validation:
`socket.getaddrinfo` so `validate_connector_base_url` can resolve a public-looking name
without a resolver, and `safe_fetch.fetch` so no socket is opened at all. A test that
reached the network would be measuring a Pega tenant, not this connector.

What these tests are really guarding:

  * The **payload shape** and the **HTTP verb**. Pega returns 422 for a list data view
    fetched with GET, and `client_credentials` is the only grant Pega will accept for
    inbound REST from '26 onward. Both are easy to regress silently because a wrong verb
    or grant still produces a well-formed response object.
  * That `source` distinguishes the two reads. The ai-agents namespace is verified but its
    list behaviour is not, so a fallback that reported itself as ai-agents would make an
    unconfirmed endpoint look confirmed.
  * That **no row content escapes** into a note or a log line. A customer data view can
    expose arbitrary application data and this connector has no mask_* helper in its path.
"""

from __future__ import annotations

import ipaddress
import json
import socket

import pytest

from core import safe_fetch
from core.safe_fetch import SafeFetchError, SafeResponse
from services import multicloud_connector_service as mc
from services.multicloud_connector_service import (
    InvalidConnectorIdentifierError,
    PegaConnector,
    _validate_pega_dx_path,
    _validate_pega_token_path,
)

PUBLIC = "93.184.216.34"
INSTANCE = "https://tenant.pega.example"
TOKEN_URL = f"{INSTANCE}/prweb/PRRestService/oauth2/v1/token"
DX = f"{INSTANCE}/prweb/api/application/v2"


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
    """Install Pega credentials and return the dict so a test can mutate it."""
    stored = {
        "instance_url": INSTANCE,
        "client_id": "cid",
        "client_secret": "shh",
    }
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(stored))
    return stored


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
            return self.routes.get(
                "token", _json(200, {"access_token": "tok", "expires_in": 1800})
            )
        if url == f"{DX}/ai-agents":
            value = self.routes.get("ai_agents")
            if isinstance(value, Exception):
                raise value
            return value if value is not None else _json(404, {})
        if url.startswith(f"{DX}/data_views/"):
            return self.routes.get("data_view", _json(200, {"data": {"pxResults": []}}))
        if url == f"{DX}/data_objects":
            return self.routes.get("data_objects", _json(200, {}))
        raise AssertionError(f"unexpected URL fetched: {url}")

    def call_for(self, fragment: str) -> dict:
        for call in self.calls:
            if fragment in call["url"]:
                return call
        raise AssertionError(f"no call matching {fragment!r}; got {[c['url'] for c in self.calls]}")


# ── token_path validation ─────────────────────────────────────────────────────

@pytest.mark.parametrize("value", [None, ""])
def test_absent_token_path_selects_the_documented_default(value):
    """Absent means "standard /prweb deployment", not "unset"."""
    assert _validate_pega_token_path(value) == "/prweb/PRRestService/oauth2/v1/token"


def test_alias_routed_token_path_is_preserved():
    """A multitenant or alias-routed instance has a different prefix, same credentials."""
    path = "/prweb/tenant1/app/myalias/api/oauth2/v1/token"
    assert _validate_pega_token_path(path) == path


@pytest.mark.parametrize(
    "bad",
    [
        "prweb/token",          # not absolute
        "/prweb/../../etc",     # traversal
        "/prweb/token?x=1",     # would smuggle a query onto the token request
        "/prweb/token#frag",
        "/prweb/to ken",
        "/prweb/tok%65n",       # percent-encoding is not decoded here, so refuse it
        42,
    ],
)
def test_malformed_token_path_is_refused(bad):
    with pytest.raises(InvalidConnectorIdentifierError):
        _validate_pega_token_path(bad)


@pytest.mark.parametrize("value", [None, ""])
def test_absent_dx_path_selects_the_infinity_default(value):
    assert _validate_pega_dx_path(value) == "/prweb/api/application/v2"


def test_dx_path_override_is_preserved():
    """Pega Launchpad is a different product and documents its DX API separately."""
    assert _validate_pega_dx_path("/api/application/v2") == "/api/application/v2"


@pytest.mark.parametrize("bad", ["api/v2", "/api/../etc", "/api/v2?x=1", "/api/v 2"])
def test_malformed_dx_path_is_refused(bad):
    with pytest.raises(InvalidConnectorIdentifierError):
        _validate_pega_dx_path(bad)


def test_token_path_error_never_names_the_value():
    """The message has to be safe to return to the operator who supplied it."""
    with pytest.raises(InvalidConnectorIdentifierError) as exc:
        _validate_pega_token_path("/prweb/token?secret=hunter2")
    assert "hunter2" not in str(exc.value)


# ── auth ──────────────────────────────────────────────────────────────────────

def test_token_request_uses_client_credentials_grant(monkeypatch, public_dns, creds):
    """Pega deprecated Basic for inbound REST in '26; client_credentials is the only grant."""
    router = _Router()
    monkeypatch.setattr(safe_fetch, "fetch", router)

    assert PegaConnector().is_connected() is True
    call = router.call_for("/oauth2/v1/token")
    assert call["method"] == "POST"
    assert call["data"]["grant_type"] == "client_credentials"
    assert call["data"]["client_id"] == "cid"


def test_missing_fields_report_incomplete_without_sending_anything(monkeypatch, public_dns, creds):
    creds.pop("client_secret")
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(creds))
    router = _Router()
    monkeypatch.setattr(safe_fetch, "fetch", router)

    connector = PegaConnector()
    assert connector.is_configured() is False
    assert connector._get_access_token() is None
    assert connector.auth_state() == "incomplete"
    assert router.calls == []


def test_a_200_with_no_access_token_is_rejected_not_retried(monkeypatch, public_dns, creds):
    router = _Router(token=_json(200, {"no": "token"}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    connector = PegaConnector()
    assert connector._get_access_token() is None
    assert connector.auth_state() == "rejected"


def test_a_short_expiry_still_yields_a_future_token_window(monkeypatch, public_dns, creds):
    """expires_in=30 must not produce an already-expired token that re-exchanges per call."""
    router = _Router(token=_json(200, {"access_token": "tok", "expires_in": 30}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    connector = PegaConnector()
    assert connector._get_access_token() == "tok"
    assert connector._cached_token() == "tok"


def test_a_stored_token_path_that_is_invalid_reports_incomplete(monkeypatch, public_dns, creds):
    """A secret edited directly in the console is still what this reads."""
    creds["token_path"] = "/prweb/token?x=1"
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(creds))
    router = _Router()
    monkeypatch.setattr(safe_fetch, "fetch", router)

    connector = PegaConnector()
    assert connector._get_access_token() is None
    assert connector.auth_state() == "incomplete"
    assert router.calls == []


# ── agent inventory: the two sources ──────────────────────────────────────────

def test_ai_agents_endpoint_is_preferred_and_named_as_the_source(monkeypatch, public_dns, creds):
    router = _Router(
        ai_agents=_json(200, {"pxResults": [{"pyID": "A-1", "pyLabel": "Triage"}]})
    )
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.live is True
    assert inventory.source == "pega-ai-agents"
    assert inventory.total == 1
    assert inventory.agents[0].agent_id == "A-1"
    assert inventory.agents[0].name == "Triage"
    assert inventory.agents[0].provider == "pega"


@pytest.mark.parametrize("status", [404, 405])
def test_a_tenant_without_ai_agents_falls_back_to_the_data_view(
    monkeypatch, public_dns, creds, status
):
    creds["agent_data_view"] = "D_AgentList"
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(creds))
    router = _Router(
        ai_agents=_json(status, {}),
        data_view=_json(200, {"data": {"pxResults": [{"pyID": "B-2", "pyLabel": "Router"}]}}),
    )
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.live is True
    # The distinction that stops an unverified endpoint looking confirmed.
    assert inventory.source == "pega-data-view"
    assert inventory.total == 1


def test_the_data_view_is_queried_with_post_not_get(monkeypatch, public_dns, creds):
    """Pega returns 422 Pagelist_Type_Dataview for a list data view fetched with GET."""
    creds["agent_data_view"] = "D_AgentList"
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(creds))
    router = _Router(ai_agents=_json(404, {}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    PegaConnector().get_agents()
    call = router.call_for("/data_views/D_AgentList")
    assert call["method"] == "POST"
    assert json.loads(call["body"])["paging"]["pageSize"] == mc._PEGA_PAGE_SIZE


def test_a_stored_dx_path_override_is_actually_used(monkeypatch, public_dns, creds):
    """A Launchpad or alias-routed tenant is unreachable if this override is ignored."""
    creds["dx_api_path"] = "/api/application/v2"
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(creds))
    seen: list[str] = []

    def _fetch(url, **kw):
        seen.append(url)
        if "/oauth2/v1/token" in url:
            return _json(200, {"access_token": "tok", "expires_in": 1800})
        return _json(200, {"pxResults": []})

    monkeypatch.setattr(safe_fetch, "fetch", _fetch)

    assert PegaConnector().get_agents().live is True
    assert f"{INSTANCE}/api/application/v2/ai-agents" in seen
    assert not any("/prweb/api/application/v2/" in u for u in seen)


def test_an_invalid_stored_dx_path_degrades_instead_of_raising(monkeypatch, public_dns, creds):
    """A secret edited in the console is still what this reads."""
    creds["dx_api_path"] = "/api/v2?inject=1"
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(creds))
    router = _Router()
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.live is False
    assert "dx_api_path" in (inventory.note or "")
    assert "inject" not in (inventory.note or "")


def test_no_ai_agents_and_no_data_view_degrades_honestly(monkeypatch, public_dns, creds):
    router = _Router(ai_agents=_json(404, {}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.live is False
    assert inventory.total == 0
    assert "agent_data_view" in (inventory.note or "")


def test_a_full_page_is_disclosed_as_a_floor(monkeypatch, public_dns, creds):
    """Pega ships no cursor, so a full page cannot honestly be reported as a total."""
    rows = [{"pyID": f"A-{i}"} for i in range(mc._PEGA_PAGE_SIZE)]
    router = _Router(ai_agents=_json(200, {"pxResults": rows}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.live is True
    assert "floor" in (inventory.note or "")


def test_a_partial_page_carries_no_floor_caveat(monkeypatch, public_dns, creds):
    router = _Router(ai_agents=_json(200, {"pxResults": [{"pyID": "A-1"}]}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    assert PegaConnector().get_agents().note is None


@pytest.mark.parametrize("status", [401, 403])
def test_a_refused_read_names_the_access_roles_not_the_credentials(
    monkeypatch, public_dns, creds, status
):
    """The usual cause is an unprepared access group, so the note has to say so."""
    router = _Router(ai_agents=_json(status, {}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.live is False
    assert "PegaRULES:PegaAPI" in (inventory.note or "")


def test_a_422_explains_the_data_view_must_be_a_queryable_list(monkeypatch, public_dns, creds):
    creds["agent_data_view"] = "D_NotAList"
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": dict(creds))
    router = _Router(ai_agents=_json(404, {}), data_view=_json(422, {}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.live is False
    assert "read-only" in (inventory.note or "")


def test_an_unrecognised_envelope_yields_no_rows_rather_than_raising(
    monkeypatch, public_dns, creds
):
    router = _Router(ai_agents=_json(200, {"somethingElse": {"nested": 1}}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.total == 0
    assert inventory.live is True


def test_row_content_never_reaches_the_note(monkeypatch, public_dns, creds, caplog):
    """A customer data view can carry application data; none of it is ours to echo."""
    secret_ish = "Policy-4431-Claimant-Surname"
    router = _Router(
        ai_agents=_json(200, {"pxResults": [{"pyID": secret_ish, "pyNote": secret_ish}]})
    )
    monkeypatch.setattr(safe_fetch, "fetch", router)

    with caplog.at_level("WARNING"):
        inventory = PegaConnector().get_agents()
    assert secret_ish not in (inventory.note or "")
    assert secret_ish not in caplog.text


def test_a_safe_fetch_refusal_surfaces_only_the_reason(monkeypatch, public_dns, creds):
    """e.detail names the host and its resolved address; that is not returned."""
    router = _Router(ai_agents=SafeFetchError("blocked_private_address", "10.0.0.5"))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    inventory = PegaConnector().get_agents()
    assert inventory.live is False
    assert "blocked_private_address" in (inventory.note or "")
    assert "10.0.0.5" not in (inventory.note or "")


def test_agents_without_credentials_reports_not_configured(monkeypatch):
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": None)
    inventory = PegaConnector().get_agents()
    assert inventory.live is False
    assert "not configured" in (inventory.note or "").lower()


# ── connection test ───────────────────────────────────────────────────────────

def test_test_connection_probes_data_objects_and_succeeds(monkeypatch, public_dns, creds):
    """data_objects is the cheapest v2 GET that proves both token and access roles."""
    router = _Router()
    monkeypatch.setattr(safe_fetch, "fetch", router)

    result = PegaConnector().test_connection()
    assert result.success is True
    assert result.provider == "pega"
    router.call_for("/data_objects")


@pytest.mark.parametrize("status", [401, 403])
def test_test_connection_401_points_at_the_access_group(monkeypatch, public_dns, creds, status):
    router = _Router(data_objects=_json(status, {}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    result = PegaConnector().test_connection()
    assert result.success is False
    assert "PegaRULES:PegaAPIDX" in result.message


def test_test_connection_404_points_at_the_api_prefix(monkeypatch, public_dns, creds):
    """404 on the DX base means an alias-routed or multitenant prefix, not bad credentials."""
    router = _Router(data_objects=_json(404, {}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    result = PegaConnector().test_connection()
    assert result.success is False
    assert "application alias" in result.message


def test_test_connection_reports_the_token_path_on_auth_failure(monkeypatch, public_dns, creds):
    """The token path is the most common misconfiguration, and it is config not a secret."""
    router = _Router(token=_json(401, {}))
    monkeypatch.setattr(safe_fetch, "fetch", router)

    result = PegaConnector().test_connection()
    assert result.success is False
    assert result.details["token_path"] == "/prweb/PRRestService/oauth2/v1/token"
    assert "shh" not in json.dumps(result.details)


def test_test_connection_without_credentials_does_not_claim_a_verdict(monkeypatch):
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": None)
    result = PegaConnector().test_connection()
    assert result.success is False
    assert "Not configured" in result.message


# ── configure ─────────────────────────────────────────────────────────────────

def test_configure_normalises_absent_optionals_to_absent(monkeypatch, public_dns):
    """Empty strings would make "use the default" indistinguishable from a misconfiguration."""
    written: dict = {}
    monkeypatch.setattr(
        mc, "_save_secret", lambda name, data, region="us-east-1": written.update(data) or True
    )
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": None)

    result = mc.MultiCloudConnectorService().configure_pega(
        instance_url=INSTANCE, client_id="cid", client_secret="shh",
        token_path="", dx_api_path="", agent_data_view="",
    )
    assert result.saved is True
    assert "token_path" not in written
    assert "dx_api_path" not in written
    assert "agent_data_view" not in written


def test_configure_refuses_a_data_view_that_is_not_one_path_segment(monkeypatch, public_dns):
    monkeypatch.setattr(mc, "_save_secret", lambda *a, **k: True)
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": None)

    with pytest.raises(InvalidConnectorIdentifierError):
        mc.MultiCloudConnectorService().configure_pega(
            instance_url=INSTANCE, client_id="cid", client_secret="shh",
            agent_data_view="D_Agents/../../etc",
        )


def test_configure_stores_a_valid_override_pair(monkeypatch, public_dns):
    written: dict = {}
    monkeypatch.setattr(
        mc, "_save_secret", lambda name, data, region="us-east-1": written.update(data) or True
    )
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": None)

    mc.MultiCloudConnectorService().configure_pega(
        instance_url=INSTANCE, client_id="cid", client_secret="shh",
        token_path="/prweb/t1/app/x/api/oauth2/v1/token",
        dx_api_path="/api/application/v2",
        agent_data_view="D_AgentList",
    )
    assert written["token_path"] == "/prweb/t1/app/x/api/oauth2/v1/token"
    assert written["dx_api_path"] == "/api/application/v2"
    assert written["agent_data_view"] == "D_AgentList"


# ── registration ──────────────────────────────────────────────────────────────

def test_pega_is_registered_in_every_dispatch_surface(monkeypatch):
    """A connector wired into some dispatches but not others fails partially and quietly."""
    monkeypatch.setattr(mc, "_get_secret", lambda name, region="us-east-1": None)
    service = mc.MultiCloudConnectorService()

    assert "pega" in service.get_all_costs(30)
    assert "pega" in service.get_all_agents()
    assert service.test_connection("pega").provider == "pega"
    providers = {c.provider for c in service.get_connector_status().connectors}
    assert "pega" in providers

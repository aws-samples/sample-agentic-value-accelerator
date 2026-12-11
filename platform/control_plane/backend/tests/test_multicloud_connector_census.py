"""Tests for the multi-cloud connector envelope: counted, never ORed.

`GET /api/v1/govern/multicloud/status` used to answer
`live=any(c.connected for c in connectors)` over six independent providers. That is the
multi-provider form of the defect `live = len(items) > 0` was fixed for in
govern_operations_service: one working connector badged the whole surface live, and the other
five - rejected credentials, unconfigured, never probed - vanished into the OR with nothing in
the payload to distinguish them.

The measured state of the demo account on 2026-09-26 is the case that matters most: 0 of 6
connected, with Azure and Copilot Studio holding credentials the provider REJECTS (HTTP 400)
and GCP, ServiceNow, Salesforce and Pega unconfigured. "0 connected" and "4 not configured"
are different remediations, and an operator must be able to tell them apart from the envelope
alone.

What is asserted here:
  * the counts partition the fleet, so no provider is double-counted or dropped;
  * `live` is true only when at least one provider actually returned data, and is never
    asserted to be the whole answer - the counts carry the split;
  * the note names the split in words, including which providers are in which bucket;
  * the per-provider `detail` strings reach the response unmodified - the envelope was the
    only thing wrong;
  * GCP's `connected`, which is a local service-account-key load rather than a response from
    Google, is not silently reported as a provider that answered.

No network and no boto3: the six connectors are replaced with fakes that answer the four
probes `_connector_status` makes.
"""

from __future__ import annotations

import pytest

from services.multicloud_connector_service import (
    ConnectorStatus,
    MultiCloudConnectorService,
    connector_fleet_provenance,
)

PARTITION_FIELDS = (
    "connected",
    "unconfigured",
    "rejected",
    "unavailable",
    "incomplete",
    "unmeasured",
)


class _FakeConnector:
    """Answers exactly the four probes `_connector_status` calls, and nothing else."""

    def __init__(
        self,
        *,
        configured: bool,
        connected: bool,
        auth_state: str = "unknown",
        auth_detail: str | None = None,
    ):
        self._configured = configured
        self._connected = connected
        self._auth_state = auth_state
        self._auth_detail = auth_detail

    def is_configured(self) -> bool:
        return self._configured

    def is_connected(self) -> bool:
        return self._connected

    def auth_state(self) -> str:
        return self._auth_state

    def auth_detail(self):
        return self._auth_detail


def _status(
    provider: str,
    *,
    configured: bool,
    connected: bool,
    auth_state: str = "unknown",
    detail: str = "detail",
) -> ConnectorStatus:
    return ConnectorStatus(
        provider=provider,
        label=provider,
        connected=connected,
        configured=configured,
        source=f"{provider}-source",
        detail=detail,
        auth_state=auth_state,
    )


def _service(**fakes: _FakeConnector) -> MultiCloudConnectorService:
    """A service whose six connectors are fakes. __init__ opens no client, so this is cheap."""
    service = MultiCloudConnectorService(region="us-east-1")
    for attr, fake in fakes.items():
        setattr(service, attr, fake)
    return service


def _measured_account_service() -> MultiCloudConnectorService:
    """The state measured against the demo account: 0 of 6 connected, 2 of those rejected."""
    return _service(
        _azure=_FakeConnector(
            configured=True, connected=False, auth_state="rejected", auth_detail="HTTP 400"
        ),
        _copilot_studio=_FakeConnector(
            configured=True, connected=False, auth_state="rejected", auth_detail="HTTP 400"
        ),
        _gcp=_FakeConnector(configured=False, connected=False),
        _servicenow=_FakeConnector(configured=False, connected=False),
        _salesforce=_FakeConnector(configured=False, connected=False),
        _pega=_FakeConnector(configured=False, connected=False),
    )


# ─── The measured state ────────────────────────────────────────────────────────

def test_zero_of_six_connected_is_not_live():
    """Two providers rejecting credentials is not a live multi-cloud surface."""
    response = _measured_account_service().get_connector_status()

    assert response.live is False
    assert response.counts.total == 6
    assert response.counts.connected == 0
    assert response.counts.configured == 2
    assert response.counts.rejected == 2
    assert response.counts.unconfigured == 4


def test_note_splits_rejected_from_unconfigured():
    """The two remediations are different, so the envelope has to name both."""
    response = _measured_account_service().get_connector_status()

    assert response.note.startswith("0 of 6 multi-cloud providers returned data")
    assert "2 configured with credentials the provider rejected (azure, copilot_studio)" in (
        response.note
    )
    assert "4 not configured (gcp, servicenow, salesforce, pega)" in response.note


def test_per_provider_details_are_untouched():
    """The envelope was the only thing wrong; the per-connector sentences already split
    "not configured" from "authentication failed" correctly and must arrive intact."""
    response = _measured_account_service().get_connector_status()
    by_provider = {c.provider: c for c in response.connectors}

    assert "rejected by the provider" in by_provider["azure"].detail
    assert "HTTP 400" in by_provider["azure"].detail
    assert by_provider["azure"].auth_state == "rejected"
    assert by_provider["gcp"].detail.startswith("Not configured.")
    assert "GCP service account credentials" in by_provider["gcp"].detail
    assert by_provider["pega"].detail.startswith("Not configured.")
    # All six still reported, with the provider ids the UI looks them up by.
    assert set(by_provider) == {
        "azure", "gcp", "servicenow", "salesforce", "copilot_studio", "pega",
    }


# ─── One provider must not speak for six ───────────────────────────────────────

def test_one_connected_provider_does_not_badge_the_fleet():
    """The regression this file exists for: `any(c.connected)` said exactly this much and
    stopped, so 1 of 6 and 6 of 6 were indistinguishable in the response."""
    service = _measured_account_service()
    service._servicenow = _FakeConnector(configured=True, connected=True, auth_state="ok")

    response = service.get_connector_status()

    assert response.live is True
    assert response.counts.connected == 1
    assert response.counts.total == 6
    assert response.note.startswith("1 of 6 multi-cloud providers returned data (servicenow)")
    # Still says what is wrong with the other five, which the OR could not.
    assert "rejected" in response.note
    assert "not configured" in response.note


def test_all_six_connected_says_six_of_six():
    service = _service(**{
        attr: _FakeConnector(configured=True, connected=True, auth_state="ok")
        for attr in ("_azure", "_gcp", "_servicenow", "_salesforce", "_copilot_studio", "_pega")
    })

    response = service.get_connector_status()

    assert response.live is True
    assert response.counts.connected == 6
    assert response.note.startswith("6 of 6 multi-cloud providers returned data")
    # Nothing to remediate, so no failure clause is invented.
    assert "not configured" not in response.note
    assert "rejected" not in response.note


# ─── Counts are a partition ────────────────────────────────────────────────────

def test_every_measured_state_lands_in_exactly_one_bucket():
    connectors = [
        _status("a", configured=True, connected=True, auth_state="ok"),
        _status("b", configured=False, connected=False),
        _status("c", configured=True, connected=False, auth_state="rejected"),
        _status("d", configured=True, connected=False, auth_state="unavailable"),
        _status("e", configured=True, connected=False, auth_state="incomplete"),
        _status("f", configured=True, connected=False, auth_state="unknown"),
    ]

    census, live, note = connector_fleet_provenance(connectors)

    assert [getattr(census, f) for f in PARTITION_FIELDS] == [1, 1, 1, 1, 1, 1]
    assert sum(getattr(census, f) for f in PARTITION_FIELDS) == census.total == 6
    assert live is True
    for fragment in (
        "1 of 6",
        "credentials the provider rejected (c)",
        "could not use as stored, so nothing was sent (e)",
        "unreachable right now, retried automatically (d)",
        "no authentication measured yet (f)",
        "not configured (b)",
    ):
        assert fragment in note


def test_configured_is_not_part_of_the_partition():
    """`configured` answers the presence question and overlaps the failure buckets on
    purpose - collapsing the two is how a permanently rejected connector gets labelled
    "configured" and left alone."""
    connectors = [
        _status("a", configured=True, connected=False, auth_state="rejected"),
        _status("b", configured=True, connected=False, auth_state="unavailable"),
        _status("c", configured=False, connected=False),
    ]

    census, live, _note = connector_fleet_provenance(connectors)

    assert census.configured == 2
    assert census.connected == 0
    assert sum(getattr(census, f) for f in PARTITION_FIELDS) == census.total == 3
    assert live is False


def test_a_provider_that_answered_counts_as_connected_even_if_a_field_is_missing():
    """Azure can hold a usable token while `subscription_id` is absent, so `connected` and
    `configured` are not nested. Tested because the bucket order is what keeps the partition
    exact in that case."""
    census, live, note = connector_fleet_provenance([
        _status("azure", configured=False, connected=True, auth_state="ok"),
    ])

    assert census.connected == 1
    assert census.unconfigured == 0
    assert census.configured == 0
    assert sum(getattr(census, f) for f in PARTITION_FIELDS) == census.total == 1
    assert live is True
    assert note.startswith("1 of 1 multi-cloud providers returned data (azure)")


@pytest.mark.parametrize("state", ["rejected", "unavailable", "incomplete", "unknown"])
def test_no_failure_state_is_ever_live(state):
    census, live, note = connector_fleet_provenance([
        _status("x", configured=True, connected=False, auth_state=state),
    ])

    assert live is False
    assert census.connected == 0
    assert note.startswith("0 of 1 multi-cloud providers returned data.")


def test_an_unknown_auth_state_is_unmeasured_not_a_verdict():
    """A state string this module does not recognise must not be silently counted as a
    failure it is not. It lands in `unmeasured`, which says "we have not looked"."""
    census, live, note = connector_fleet_provenance([
        _status("x", configured=True, connected=False, auth_state="something-new"),
    ])

    assert census.unmeasured == 1
    assert census.rejected == 0
    assert live is False
    assert "no authentication measured yet (x)" in note


# ─── GCP's weaker "connected" ──────────────────────────────────────────────────

def test_gcp_connected_says_the_key_loaded_not_that_google_answered():
    """GCPConnector.is_connected() parses the service account key locally and opens no
    socket. Folding that into "returned data" with no qualifier would overstate it."""
    census, live, note = connector_fleet_provenance([
        _status("gcp", configured=True, connected=True),
        _status("pega", configured=False, connected=False),
    ])

    assert census.connected == 1
    assert live is True
    assert "service account key loaded" in note
    assert "not a response from Google" in note


def test_the_caveat_is_only_added_for_gcp():
    _census, _live, note = connector_fleet_provenance([
        _status("servicenow", configured=True, connected=True, auth_state="ok"),
    ])

    assert "service account key" not in note


# ─── Degenerate input ──────────────────────────────────────────────────────────

def test_no_providers_is_not_live_and_says_so():
    """Unreachable from get_connector_status, which builds a fixed six - answered rather
    than dividing by a zero denominator and calling the result live."""
    census, live, note = connector_fleet_provenance([])

    assert live is False
    assert census.total == 0
    assert sum(getattr(census, f) for f in PARTITION_FIELDS) == 0
    assert note == "No multi-cloud providers are defined, so nothing was measured."

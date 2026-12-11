"""Tests for the Amazon Quick cloud-side collector.

The failure this file exists to prevent: reporting "no connector action happened"
when the truth is "connector auditing was never switched on". Those are opposite
conclusions and only one is a finding about the customer's estate.

Run: python -m pytest tests/test_govern_euc_quick.py -q
"""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timedelta, timezone

from botocore.exceptions import ClientError

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from models.govern_euc import (  # noqa: E402
    CollectorSource,
    EucCapability,
    IdentityConfidence,
    PermissionState,
    SdlcProvenance,
)
from services.govern_euc_quick import (  # noqa: E402
    DATA_RESOURCE_TYPES,
    EVENT_CAPABILITY,
    QuickCloudTrailCollector,
)

NOW = datetime(2026, 9, 25, 12, 0, tzinfo=timezone.utc)


def _event(name, *, on_behalf=None, ident_type=None, username=None, when=None):
    """A LookupEvents row, shaped as CloudTrail really returns it."""
    identity = {}
    if on_behalf:
        identity["onBehalfOf"] = {"userId": on_behalf}
    if ident_type:
        identity["type"] = ident_type
    inner = {
        "eventSource": "quicksight.amazonaws.com",
        "eventName": name,
        "userIdentity": identity,
    }
    row = {"EventName": name, "EventTime": when or NOW, "CloudTrailEvent": json.dumps(inner)}
    if username:
        row["Username"] = username
    return row


class _FakeCt:
    def __init__(self, trails=None, selectors=None, describe_error=None):
        self._trails = trails if trails is not None else []
        self._selectors = selectors or {}
        self._describe_error = describe_error

    def describe_trails(self, **_kw):
        if self._describe_error:
            raise self._describe_error
        return {"trailList": [{"Name": n} for n in self._trails]}

    def get_event_selectors(self, TrailName=None, **_kw):
        return self._selectors.get(TrailName, {})


def _collector(monkeypatch, fake):
    c = QuickCloudTrailCollector("us-east-1")
    monkeypatch.setattr(c, "_ct", lambda: fake)
    return c


def _adv(resource_type):
    return {
        "AdvancedEventSelectors": [
            {"Name": "quick data", "FieldSelectors": [
                {"Field": "eventCategory", "Equals": ["Data"]},
                {"Field": "resources.type", "Equals": [resource_type]},
            ]}
        ]
    }


# ──────────────────────────────────────────────────────────────────────────────
# The data-event probe — the honest-zero guard
# ──────────────────────────────────────────────────────────────────────────────

def test_no_trail_at_all_is_not_configured_and_says_management_still_works(monkeypatch):
    c = _collector(monkeypatch, _FakeCt(trails=[]))

    ok, prose = c.probe_data_events()

    assert ok is False
    assert "No CloudTrail trail exists" in prose
    assert "always-on 90-day Event history" in prose, (
        "must not imply the management channel is also unavailable"
    )


def test_trail_without_quick_selectors_is_not_configured(monkeypatch):
    fake = _FakeCt(trails=["t1"], selectors={"t1": _adv("AWS::S3::Object")})
    c = _collector(monkeypatch, fake)

    ok, prose = c.probe_data_events()

    assert ok is False
    assert "absence of auditing, not absence of the action" in prose
    assert "AWS::Quicksight::ActionConnector" in prose, "must name what to enable"


def test_trail_with_action_connector_selector_is_configured(monkeypatch):
    fake = _FakeCt(trails=["t1"], selectors={"t1": _adv("AWS::Quicksight::ActionConnector")})
    c = _collector(monkeypatch, fake)

    ok, prose = c.probe_data_events()

    assert ok is True
    assert "t1" in prose
    assert "LookupEvents cannot return data events" in prose, (
        "the reader must be told where the events actually live"
    )


def test_probe_scans_every_trail_not_just_the_first(monkeypatch):
    fake = _FakeCt(
        trails=["noise", "real"],
        selectors={
            "noise": _adv("AWS::Lambda::Function"),
            "real": _adv("AWS::Quicksight::ActionConnector"),
        },
    )
    c = _collector(monkeypatch, fake)

    ok, _ = c.probe_data_events()

    assert ok is True, "a matching selector on a later trail must still be found"


def test_describe_trails_failure_is_unknown_not_disabled(monkeypatch):
    err = ClientError({"Error": {"Code": "AccessDenied", "Message": "no"}}, "DescribeTrails")
    c = _collector(monkeypatch, _FakeCt(describe_error=err))

    ok, prose = c.probe_data_events()

    assert ok is False
    assert "unknown rather than disabled" in prose


def test_all_documented_data_resource_types_are_recognised(monkeypatch):
    """Casing differs per type in AWS's docs on purpose; all three must match."""
    for rtype in DATA_RESOURCE_TYPES:
        fake = _FakeCt(trails=["t"], selectors={"t": _adv(rtype)})
        ok, _ = _collector(monkeypatch, fake).probe_data_events()
        assert ok is True, f"{rtype} should be recognised as Quick data-event coverage"


# ──────────────────────────────────────────────────────────────────────────────
# Event → capability mapping
# ──────────────────────────────────────────────────────────────────────────────

def test_sharing_event_maps_to_agent_publishing():
    """The capability the DEVICE collector deliberately never emits."""
    recs = QuickCloudTrailCollector.records_from_events(
        [_event("UpdateDashboardAccess", on_behalf="u-1")]
    )

    assert len(recs) == 1
    caps = {c.capability for c in recs[0].capabilities}
    assert EucCapability.AGENT_PUBLISHING in caps


def test_flow_and_agent_events_map_to_automation_authoring():
    recs = QuickCloudTrailCollector.records_from_events(
        [_event("CreateFlow", on_behalf="u-1"), _event("UpdateAgent", on_behalf="u-1")]
    )

    caps = {c.capability for c in recs[0].capabilities}
    assert caps == {EucCapability.AUTOMATION_AUTHORING}, "both are one capability, deduped"


def test_data_source_events_map_to_data_source_binding():
    recs = QuickCloudTrailCollector.records_from_events(
        [_event("CreateDataSource", on_behalf="u-1")]
    )

    caps = {c.capability for c in recs[0].capabilities}
    assert EucCapability.DATA_SOURCE_BINDING in caps


def test_unmapped_quick_event_is_ignored_not_guessed():
    recs = QuickCloudTrailCollector.records_from_events(
        [_event("GetDashboard", on_behalf="u-1")]
    )

    assert recs == [], "a read with no capability meaning must not invent a record"


def test_non_quick_event_source_is_skipped():
    row = _event("CreateFlow", on_behalf="u-1")
    inner = json.loads(row["CloudTrailEvent"])
    inner["eventSource"] = "bedrock.amazonaws.com"
    row["CloudTrailEvent"] = json.dumps(inner)

    assert QuickCloudTrailCollector.records_from_events([row]) == []


# ──────────────────────────────────────────────────────────────────────────────
# Identity — Quick yields both shapes in one tenant
# ──────────────────────────────────────────────────────────────────────────────

def test_identity_center_user_is_federated():
    rec = QuickCloudTrailCollector.records_from_events(
        [_event("CreateFlow", on_behalf="a1b2c3d4")]
    )[0]

    assert rec.identity_confidence is IdentityConfidence.FEDERATED
    assert rec.principal is not None


def test_legacy_quick_provisioned_user_is_unattributable_not_guessed():
    """Documented: users provisioned directly by Quick log as type Unknown."""
    rec = QuickCloudTrailCollector.records_from_events(
        [_event("CreateFlow", ident_type="Unknown", username="someone")]
    )[0]

    assert rec.identity_confidence is IdentityConfidence.UNATTRIBUTABLE
    assert rec.principal is None, (
        "an Unknown identity must not be back-filled from Username — that would "
        "manufacture an attribution the event does not support"
    )


def test_username_without_on_behalf_is_inferred_not_federated():
    rec = QuickCloudTrailCollector.records_from_events(
        [_event("CreateFlow", username="jdoe")]
    )[0]

    assert rec.identity_confidence is IdentityConfidence.INFERRED


def test_unattributable_records_are_kept_separate_from_named_ones():
    recs = QuickCloudTrailCollector.records_from_events([
        _event("CreateFlow", on_behalf="u-1"),
        _event("CreateFlow", ident_type="Unknown"),
    ])

    assert len(recs) == 2, "unattributable activity must never fold into a named user"


# ──────────────────────────────────────────────────────────────────────────────
# Record shape
# ──────────────────────────────────────────────────────────────────────────────

def test_cloud_record_carries_no_endpoint():
    """Tenant-side activity cannot support a device attribution."""
    rec = QuickCloudTrailCollector.records_from_events(
        [_event("CreateFlow", on_behalf="u-1")]
    )[0]

    assert rec.endpoint is None
    assert rec.collectors == [CollectorSource.CLOUDTRAIL]


def test_sdlc_provenance_is_unknown_not_none():
    """CloudTrail cannot prove a Flow passed review; UNKNOWN, never NONE."""
    rec = QuickCloudTrailCollector.records_from_events(
        [_event("CreateFlow", on_behalf="u-1")]
    )[0]

    assert rec.sdlc_provenance is SdlcProvenance.UNKNOWN


def test_permission_stays_unknown_despite_an_observed_action():
    """One occurrence proves it happened, not that a grant permits it in future."""
    rec = QuickCloudTrailCollector.records_from_events(
        [_event("CreateFlow", on_behalf="u-1")]
    )[0]

    assert rec.capabilities[0].permission is PermissionState.UNKNOWN


def test_last_exercised_is_a_real_measurement_here():
    """Unlike the device channel, this IS observed usage."""
    rec = QuickCloudTrailCollector.records_from_events(
        [_event("CreateFlow", on_behalf="u-1", when=NOW)]
    )[0]

    assert rec.capabilities[0].last_exercised == NOW


def test_last_exercised_advances_to_the_most_recent_occurrence():
    older = NOW - timedelta(days=5)
    recs = QuickCloudTrailCollector.records_from_events([
        _event("CreateFlow", on_behalf="u-1", when=older),
        _event("CreateFlow", on_behalf="u-1", when=NOW),
    ])

    assert recs[0].capabilities[0].last_exercised == NOW
    assert recs[0].first_seen == older, "first_seen must keep the earliest, not the last"


def test_malformed_cloudtrail_event_json_is_skipped(monkeypatch):
    bad = {"EventName": "CreateFlow", "EventTime": NOW, "CloudTrailEvent": "not json"}

    # eventSource defaults to Quick when the blob is unparseable, so the row still
    # maps — what must NOT happen is a crash or an invented identity.
    recs = QuickCloudTrailCollector.records_from_events([bad])

    assert len(recs) == 1
    assert recs[0].identity_confidence is IdentityConfidence.UNATTRIBUTABLE


# ──────────────────────────────────────────────────────────────────────────────
# collect(): reachability semantics differ per channel
# ──────────────────────────────────────────────────────────────────────────────

def test_empty_management_read_is_reachable_because_history_is_always_on(monkeypatch):
    fake = _FakeCt(trails=[])
    c = _collector(monkeypatch, fake)
    monkeypatch.setattr(
        "core.cloudtrail_paging.lookup_events_paged",
        lambda *a, **k: type("R", (), {"events": [], "note": None})(),
    )

    r = c.collect(NOW - timedelta(days=30), NOW)

    assert r.reachable is True, (
        "management-event history needs no setup, so an empty read is a measurement"
    )
    assert r.records == []
    assert "not an exhaustive enumeration" in r.detail, (
        "must disclose that the candidate event-name list could be missing a new event"
    )


def test_lookup_failure_is_unreachable(monkeypatch):
    err = ClientError({"Error": {"Code": "ThrottlingException", "Message": "x"}}, "LookupEvents")

    def boom(*_a, **_k):
        raise err

    c = _collector(monkeypatch, _FakeCt(trails=[]))
    monkeypatch.setattr("core.cloudtrail_paging.lookup_events_paged", boom)

    r = c.collect(NOW - timedelta(days=30), NOW)

    assert r.reachable is False
    assert "unknown rather than absent" in r.detail


def test_collect_detail_always_states_the_data_event_position(monkeypatch):
    """Whether or not management events were found, the reader learns about the gap."""
    c = _collector(monkeypatch, _FakeCt(trails=["t"], selectors={"t": _adv("AWS::S3::Object")}))
    monkeypatch.setattr(
        "core.cloudtrail_paging.lookup_events_paged",
        lambda *a, **k: type("R", (), {
            "events": [_event("CreateFlow", on_behalf="u-1")], "note": None,
        })(),
    )

    r = c.collect(NOW - timedelta(days=30), NOW)

    assert len(r.records) == 1
    assert "NOT recorded anywhere" in r.detail


def test_paging_note_is_appended_so_truncation_is_never_silent(monkeypatch):
    c = _collector(monkeypatch, _FakeCt(trails=[]))
    monkeypatch.setattr(
        "core.cloudtrail_paging.lookup_events_paged",
        lambda *a, **k: type("R", (), {
            "events": [_event("CreateFlow", on_behalf="u-1")],
            "note": "stopped at the page cap",
        })(),
    )

    r = c.collect(NOW - timedelta(days=30), NOW)

    assert "stopped at the page cap" in r.detail


def test_candidate_event_map_covers_all_three_capability_kinds():
    kinds = set(EVENT_CAPABILITY.values())

    assert kinds == {
        EucCapability.AUTOMATION_AUTHORING,
        EucCapability.AGENT_PUBLISHING,
        EucCapability.DATA_SOURCE_BINDING,
    }, "mail_send/saas_connector are data-event-only and must NOT be claimed here"

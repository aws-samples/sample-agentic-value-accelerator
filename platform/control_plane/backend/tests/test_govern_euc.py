"""Tests for EUC (End User Computing) agentic-tool governance.

This surface has no collector in the reference deployment, so the failure mode it
must never exhibit is looking clean. Most assertions below are therefore about
what must NOT happen: no `live` without a reporting collector, no `0` risk score
where nothing was collected, no `0%` coverage where the denominator is unknown.

Run: python -m pytest tests/test_govern_euc.py -q
"""

from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta, timezone

import pytest
from botocore.exceptions import ClientError

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from models.govern_euc import (  # noqa: E402
    CollectorSource,
    EucAgentCapability,
    EucAgentRecord,
    EucCapability,
    EucEndpoint,
    IdentityConfidence,
    PermissionState,
    SanctionState,
    SdlcProvenance,
)
from services.govern_euc_collectors import CollectorResult  # noqa: E402
from services.govern_euc_service import GovernEucService  # noqa: E402


def _result(
    source: CollectorSource = CollectorSource.CLOUDWATCH_LOGS,
    records=None,
    reachable: bool = True,
    detail: str = "test channel",
) -> CollectorResult:
    return CollectorResult(source, list(records or []), reachable, detail)


def _gather(svc, monkeypatch, *results: CollectorResult):
    """Stub the collector fan-out. Every test drives the three channels from here."""
    monkeypatch.setattr(svc, "_gather", lambda days: list(results))


def _all_unreachable(detail="not configured"):
    return (
        _result(CollectorSource.CLOUDWATCH_LOGS, [], False, detail),
        _result(CollectorSource.SSM_INVENTORY, [], False, detail),
        _result(CollectorSource.MANUAL, [], False, detail),
    )


@pytest.fixture
def svc():
    return GovernEucService(region="us-east-2", table_name="test-euc-agents")


def _cap(
    capability: EucCapability,
    permission: PermissionState = PermissionState.ALWAYS_ALLOW,
) -> EucAgentCapability:
    return EucAgentCapability(
        capability=capability, permission=permission, evidence="test fixture"
    )


def _record(**kw) -> EucAgentRecord:
    base = dict(
        tool="Amazon Quick on desktop",
        identity_confidence=IdentityConfidence.FEDERATED,
        capabilities=[_cap(EucCapability.LOCAL_FILE_READ)],
    )
    base.update(kw)
    return EucAgentRecord(**base)


def _endpoint(managed: bool = True) -> EucEndpoint:
    return EucEndpoint(
        endpoint_id="device-1",
        collector=CollectorSource.SSM_INVENTORY,
        managed=managed,
        identity_confidence=IdentityConfidence.FEDERATED,
    )


# ──────────────────────────────────────────────────────────────────────────────
# Liveness: an absent or empty store is never live
# ──────────────────────────────────────────────────────────────────────────────

def test_no_channel_configured_is_not_live(svc, monkeypatch):
    """No collector wired anywhere. That is never `live`."""
    _gather(svc, monkeypatch, *_all_unreachable())

    r = svc._build_inventory(30, 0)

    assert r.live is False, "no provisioned collector must never read as live"
    assert r.source == "no-collector"
    assert r.total_records == 0


def test_empty_note_says_absence_of_collection_not_of_risk(svc, monkeypatch):
    _gather(svc, monkeypatch, *_all_unreachable())

    note = (svc._build_inventory(30, 0).note or "").lower()

    assert "not evidence that your workforce runs no agentic tooling" in note
    assert "ingest" in note, "the note should name the integration seam"


def test_every_channel_reports_its_own_outcome_in_the_note(svc, monkeypatch):
    """A working channel must not hide a broken one, and vice versa."""
    _gather(
        svc, monkeypatch,
        _result(CollectorSource.CLOUDWATCH_LOGS, [], False, "log group does not exist"),
        _result(CollectorSource.SSM_INVENTORY, [], True, "type registered, nothing reported"),
        _result(CollectorSource.MANUAL, [], False, "ingest table absent"),
    )

    note = svc._build_inventory(30, 0).note or ""

    assert "log group does not exist" in note
    assert "type registered, nothing reported" in note
    assert "ingest table absent" in note


def test_reachable_but_empty_is_distinguishable_from_unconfigured(svc, monkeypatch):
    """One channel readable and genuinely empty is a different fact from none wired."""
    _gather(
        svc, monkeypatch,
        _result(CollectorSource.SSM_INVENTORY, [], True, "no node reported"),
    )

    r = svc._build_inventory(30, 0)

    assert r.live is False
    assert r.source == "no-collector-data", "must differ from the nothing-wired source"


def test_one_broken_channel_does_not_suppress_a_working_one(svc, monkeypatch):
    now = datetime.now(timezone.utc)
    good = _record(last_seen=now, capabilities=[_cap(EucCapability.LOCAL_EXEC)])
    _gather(
        svc, monkeypatch,
        _result(CollectorSource.CLOUDWATCH_LOGS, [], False, "logs:StartQuery denied"),
        _result(CollectorSource.SSM_INVENTORY, [good], True, "1 node reported"),
    )

    r = svc._build_inventory(30, 0)

    assert r.live is True, "a working channel must still produce a live answer"
    assert r.total_records == 1
    assert "logs:StartQuery denied" in (r.note or ""), "the broken channel is still disclosed"


def test_source_names_only_contributing_channels(svc, monkeypatch):
    now = datetime.now(timezone.utc)
    _gather(
        svc, monkeypatch,
        _result(CollectorSource.CLOUDWATCH_LOGS, [_record(last_seen=now)], True, "ok"),
        _result(CollectorSource.SSM_INVENTORY, [], True, "nothing reported"),
    )

    r = svc._build_inventory(30, 0)

    assert r.source == "cloudwatch_logs", f"unexpected source {r.source}"


# ──────────────────────────────────────────────────────────────────────────────
# Scoring honesty
# ──────────────────────────────────────────────────────────────────────────────

def test_no_capabilities_scores_none_not_zero(svc):
    """An unscored agent is not a safe agent; 0 would sort it to the bottom."""
    r = svc.score_record(_record(capabilities=[]))

    assert r.risk_score is None
    assert r.needs_attention is True
    assert "cannot be risk-scored" in (r.attention_reason or "")


def test_local_exec_outranks_a_read_only_agent(svc):
    exec_agent = svc.score_record(_record(capabilities=[_cap(EucCapability.LOCAL_EXEC)]))
    read_agent = svc.score_record(_record(capabilities=[_cap(EucCapability.LOCAL_FILE_READ)]))

    assert exec_agent.risk_score > read_agent.risk_score
    assert exec_agent.needs_attention is True
    assert "no cloud audit record" in (exec_agent.attention_reason or "")


def test_always_deny_does_not_contribute_risk(svc):
    denied = svc.score_record(_record(
        capabilities=[_cap(EucCapability.LOCAL_EXEC, PermissionState.ALWAYS_DENY)]
    ))
    allowed = svc.score_record(_record(
        capabilities=[_cap(EucCapability.LOCAL_EXEC, PermissionState.ALWAYS_ALLOW)]
    ))

    assert denied.risk_score < allowed.risk_score


def test_unknown_permission_is_not_scored_as_safe(svc):
    """An uncollected permission must not be treated as a denial."""
    unknown = svc.score_record(_record(
        capabilities=[_cap(EucCapability.LOCAL_EXEC, PermissionState.UNKNOWN)]
    ))
    denied = svc.score_record(_record(
        capabilities=[_cap(EucCapability.LOCAL_EXEC, PermissionState.ALWAYS_DENY)]
    ))

    assert unknown.risk_score > denied.risk_score


def test_unattributable_identity_escalates_the_same_capability(svc):
    named = svc.score_record(_record(
        capabilities=[_cap(EucCapability.MAIL_SEND)],
        identity_confidence=IdentityConfidence.FEDERATED,
    ))
    anon = svc.score_record(_record(
        capabilities=[_cap(EucCapability.MAIL_SEND)],
        identity_confidence=IdentityConfidence.UNATTRIBUTABLE,
    ))

    assert anon.risk_score > named.risk_score
    assert "cannot be attributed" in (anon.attention_reason or "")


def test_unmanaged_device_escalates(svc):
    managed = svc.score_record(_record(
        capabilities=[_cap(EucCapability.SAAS_CONNECTOR)], endpoint=_endpoint(managed=True)
    ))
    unmanaged = svc.score_record(_record(
        capabilities=[_cap(EucCapability.SAAS_CONNECTOR)], endpoint=_endpoint(managed=False)
    ))

    assert unmanaged.risk_score > managed.risk_score
    assert "not under endpoint management" in (unmanaged.attention_reason or "")


def test_unsanctioned_tool_escalates_and_is_flagged(svc):
    r = svc.score_record(_record(
        capabilities=[_cap(EucCapability.LOCAL_FILE_READ)],
        sanction=SanctionState.UNSANCTIONED,
    ))

    assert r.needs_attention is True
    assert "not sanctioned" in (r.attention_reason or "")


def test_score_is_clamped_to_100(svc):
    r = svc.score_record(_record(
        capabilities=[_cap(c) for c in EucCapability],
        identity_confidence=IdentityConfidence.UNATTRIBUTABLE,
        endpoint=_endpoint(managed=False),
        sanction=SanctionState.UNSANCTIONED,
    ))

    assert r.risk_score == 100


# ──────────────────────────────────────────────────────────────────────────────
# Coverage keeps its denominators
# ──────────────────────────────────────────────────────────────────────────────

def test_unknown_device_denominator_yields_null_pct_not_zero(svc):
    cov = svc._build_coverage([_record(endpoint=_endpoint())], known_devices=0)

    assert cov.endpoints.pct is None, "0% would invent a failing control"
    assert cov.endpoints.complete is False
    assert "denominator" in (cov.endpoints.note or "").lower()


def test_supplied_denominator_yields_a_real_percentage(svc):
    cov = svc._build_coverage([_record(endpoint=_endpoint())], known_devices=4)

    assert cov.endpoints.covered == 1
    assert cov.endpoints.total == 4
    assert cov.endpoints.pct == 25.0


def test_blind_spots_are_populated_even_with_records(svc):
    """An empty blind-spot list is itself a claim, so it must never be empty."""
    cov = svc._build_coverage([_record(endpoint=_endpoint())], known_devices=1)

    assert cov.blind_spots, "must state what this answer cannot see"
    assert any("saas" in b.lower() or "connector" in b.lower() for b in cov.blind_spots)


def test_missing_cloud_audit_is_called_out(svc):
    """No cloud-side audit contributing must be stated, and stated PRECISELY.

    This assertion was originally "cloudtrail" and "off by default", which was the
    wrong shape. Quick's cloud side is TWO channels with different setup costs, and
    the distinction is load-bearing:

      - MANAGEMENT events (CreateFlow, UpdateAgent, …) need no setup at all —
        Event history is always on and holds 90 days.
      - Connector ACTIONS arrive as `InvokeAction`, which is a DATA event, and data
        events are categorically ABSENT from cloudtrail:LookupEvents. Enabling the
        selector is necessary but not sufficient: they must be read from the trail's
        S3 or CloudWatch Logs destination instead.

    Collapsing those into one "enable CloudTrail" sentence is what makes an
    unaudited tenant look merely unconfigured rather than unreadable, so the blind
    spot has to name which half is missing.
    """
    cov = svc._build_coverage([_record(endpoint=_endpoint())], known_devices=1)

    joined = " ".join(cov.blind_spots).lower()
    assert "management" in joined, "must name the zero-setup half"
    assert "data event" in joined, "must name the half that needs a selector"
    assert "invokeaction" in joined, "must name the actual event a reviewer will search for"


def test_unattributable_actions_are_counted(svc):
    cov = svc._build_coverage(
        [
            _record(identity_confidence=IdentityConfidence.UNATTRIBUTABLE),
            _record(identity_confidence=IdentityConfidence.FEDERATED),
        ],
        known_devices=2,
    )

    assert cov.unattributable_actions == 1


# ──────────────────────────────────────────────────────────────────────────────
# Window and assembly
# ──────────────────────────────────────────────────────────────────────────────

def test_records_outside_the_window_are_excluded(svc, monkeypatch):
    old = datetime.now(timezone.utc) - timedelta(days=90)
    _gather(svc, monkeypatch, _result(
        CollectorSource.SSM_INVENTORY, [_record(last_seen=old)], True, "1 stale node"
    ))

    r = svc._build_inventory(30, 0)

    assert r.total_records == 0
    assert r.live is False, "aged-out records leave nothing observed, so not live"


def test_live_inventory_reports_and_sorts_by_risk(svc, monkeypatch):
    now = datetime.now(timezone.utc)
    low = _record(tool="Low risk tool", last_seen=now,
                  capabilities=[_cap(EucCapability.REMOTE_MCP, PermissionState.ASK_EACH_TIME)])
    high = _record(tool="Amazon Quick on desktop", last_seen=now,
                   capabilities=[_cap(EucCapability.LOCAL_EXEC)])
    _gather(svc, monkeypatch, _result(CollectorSource.CLOUDWATCH_LOGS, [low, high], True, "2 events"))

    r = svc._build_inventory(30, 0)

    assert r.live is True
    assert r.total_records == 2
    assert r.records[0].tool == "Amazon Quick on desktop", "highest risk must sort first"
    assert r.by_capability["local_exec"] == 1
    assert "coverage" in (r.note or "").lower()


def test_records_seen_by_two_channels_merge_rather_than_double_count(svc, monkeypatch):
    """Corroboration, not duplication — and both collectors are retained."""
    now = datetime.now(timezone.utc)
    ep = _endpoint()
    from_logs = _record(last_seen=now, endpoint=ep,
                        capabilities=[_cap(EucCapability.LOCAL_EXEC)])
    from_ssm = _record(last_seen=now, endpoint=_endpoint(),
                       capabilities=[_cap(EucCapability.CODE_AUTHORING)])
    from_logs.collectors = [CollectorSource.CLOUDWATCH_LOGS]
    from_ssm.collectors = [CollectorSource.SSM_INVENTORY]

    _gather(
        svc, monkeypatch,
        _result(CollectorSource.CLOUDWATCH_LOGS, [from_logs], True, "1 event"),
        _result(CollectorSource.SSM_INVENTORY, [from_ssm], True, "1 node"),
    )

    r = svc._build_inventory(30, 0)

    assert r.total_records == 1, "same (device, tool, principal) must merge"
    merged = r.records[0]
    assert set(merged.collectors) == {
        CollectorSource.CLOUDWATCH_LOGS, CollectorSource.SSM_INVENTORY
    }, "both contributing channels must be retained as corroboration"
    caps = {c.capability for c in merged.capabilities}
    assert EucCapability.LOCAL_EXEC in caps and EucCapability.CODE_AUTHORING in caps, (
        "the merged record must carry the UNION of capabilities — a channel that cannot "
        "see a capability must never remove one that can"
    )


def test_merge_prefers_the_more_severe_reading(svc, monkeypatch):
    """An unmanaged sighting and a named identity both win over their opposites."""
    now = datetime.now(timezone.utc)
    managed = _record(last_seen=now, endpoint=_endpoint(managed=True),
                      identity_confidence=IdentityConfidence.UNATTRIBUTABLE)
    unmanaged = _record(last_seen=now, endpoint=_endpoint(managed=False),
                        identity_confidence=IdentityConfidence.FEDERATED)

    _gather(
        svc, monkeypatch,
        _result(CollectorSource.SSM_INVENTORY, [managed], True, "managed"),
        _result(CollectorSource.CLOUDWATCH_LOGS, [unmanaged], True, "unmanaged"),
    )

    merged = svc._build_inventory(30, 0).records[0]

    assert merged.endpoint.managed is False, "the unmanaged sighting is more severe and wins"
    assert merged.identity_confidence is IdentityConfidence.FEDERATED, (
        "a real identity must win over an unattributable one, never the reverse"
    )


def test_sdlc_rollup_counts_authoring_agents_only(svc, monkeypatch):
    now = datetime.now(timezone.utc)
    authors_no_control = _record(
        tool="Claude Cowork", last_seen=now, sdlc_provenance=SdlcProvenance.NONE,
        capabilities=[_cap(EucCapability.CODE_AUTHORING)],
    )
    authors_uncollected = _record(
        tool="Quick desktop", last_seen=now, sdlc_provenance=SdlcProvenance.UNKNOWN,
        capabilities=[_cap(EucCapability.AUTOMATION_AUTHORING)],
    )
    authors_nothing = _record(
        tool="Read-only helper", last_seen=now, sdlc_provenance=SdlcProvenance.NONE,
        capabilities=[_cap(EucCapability.LOCAL_FILE_READ)],
    )
    _gather(svc, monkeypatch, _result(
        CollectorSource.CLOUDWATCH_LOGS,
        [authors_no_control, authors_uncollected, authors_nothing], True, "3 events",
    ))

    r = svc._build_inventory(30, 0)

    assert r.authoring_agents == 2, "the read-only tool must not count as authoring"
    assert r.by_sdlc_provenance == {"none": 1, "unknown": 1}
    assert r.authoring_without_sdlc_control == 1, (
        "must count NONE only — an uncollected provenance is a collection gap, "
        "not a finding, and conflating them misreports both"
    )


# ──────────────────────────────────────────────────────────────────────────────
# Citizen developer: authoring software outside the SDLC
# ──────────────────────────────────────────────────────────────────────────────

def test_authoring_with_no_sdlc_control_outranks_the_same_authoring_governed(svc):
    """The headline risk: software running that no engineering process saw."""
    governed = svc.score_record(_record(
        capabilities=[_cap(EucCapability.CODE_AUTHORING)],
        sdlc_provenance=SdlcProvenance.GOVERNED,
    ))
    ungoverned = svc.score_record(_record(
        capabilities=[_cap(EucCapability.CODE_AUTHORING)],
        sdlc_provenance=SdlcProvenance.NONE,
    ))

    assert ungoverned.risk_score > governed.risk_score
    assert "no engineering control in the path" in (ungoverned.attention_reason or "")


def test_unknown_sdlc_provenance_is_not_treated_as_governed(svc):
    """An uncollected provenance is not a clean one."""
    unknown = svc.score_record(_record(
        capabilities=[_cap(EucCapability.AUTOMATION_AUTHORING)],
        sdlc_provenance=SdlcProvenance.UNKNOWN,
    ))
    governed = svc.score_record(_record(
        capabilities=[_cap(EucCapability.AUTOMATION_AUTHORING)],
        sdlc_provenance=SdlcProvenance.GOVERNED,
    ))

    assert unknown.risk_score > governed.risk_score
    assert "unknown rather than satisfied" in (unknown.attention_reason or "")


def test_partial_sdlc_control_sits_between_none_and_governed(svc):
    def score(prov):
        return svc.score_record(_record(
            capabilities=[_cap(EucCapability.CODE_AUTHORING)], sdlc_provenance=prov
        )).risk_score

    assert score(SdlcProvenance.GOVERNED) < score(SdlcProvenance.PARTIAL) < score(SdlcProvenance.NONE)


def test_non_authoring_agent_is_not_penalised_for_sdlc_provenance(svc):
    """A read-only productivity tool authors nothing, so the question must not apply."""
    a = svc.score_record(_record(
        capabilities=[_cap(EucCapability.LOCAL_FILE_READ)],
        sdlc_provenance=SdlcProvenance.NONE,
    ))
    b = svc.score_record(_record(
        capabilities=[_cap(EucCapability.LOCAL_FILE_READ)],
        sdlc_provenance=SdlcProvenance.GOVERNED,
    ))

    assert a.risk_score == b.risk_score
    assert "engineering control" not in (a.attention_reason or "")


def test_denied_authoring_capability_does_not_trigger_the_sdlc_penalty(svc):
    denied = svc.score_record(_record(
        capabilities=[_cap(EucCapability.CODE_AUTHORING, PermissionState.ALWAYS_DENY)],
        sdlc_provenance=SdlcProvenance.NONE,
    ))

    assert "engineering control" not in (denied.attention_reason or "")


def test_production_data_binding_outranks_plain_code_authoring(svc):
    """Authoring against a system of record is a change outside change management."""
    code = svc.score_record(_record(capabilities=[_cap(EucCapability.CODE_AUTHORING)]))
    bound = svc.score_record(_record(capabilities=[_cap(EucCapability.DATA_SOURCE_BINDING)]))

    assert bound.risk_score > code.risk_score

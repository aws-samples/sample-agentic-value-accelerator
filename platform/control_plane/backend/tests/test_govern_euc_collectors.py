"""Tests for the three EUC telemetry collectors.

Each collector reads a channel the customer already runs. The failure these tests
exist to prevent is a channel that is unconfigured or broken being reported as a
channel that looked and found nothing — because those lead to opposite actions
("go wire it up" versus "your fleet is clean").

So almost every assertion below is about `reachable` and about the prose in
`detail`, not about happy-path parsing.

Run: python -m pytest tests/test_govern_euc_collectors.py -q
"""

from __future__ import annotations

import json
import os
import sys

from botocore.exceptions import ClientError

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from models.govern_euc import (  # noqa: E402
    CollectorSource,
    EucCapability,
    IdentityConfidence,
    PermissionState,
    SdlcProvenance,
)
from services.govern_euc_collectors import (  # noqa: E402
    CloudWatchLogsCollector,
    DynamoDbCollector,
    SsmInventoryCollector,
)


def _client_error(code: str, op: str = "Op") -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": code}}, op)


def _digest(tool="Amazon Quick on desktop", device="device-1", cap="local_exec", **extra) -> str:
    obj = {
        "tool": tool,
        "principal": "jdoe@example.com",
        "identity_confidence": "federated",
        "endpoint": {"endpoint_id": device, "os_platform": "windows", "managed": True,
                     "identity_confidence": "federated"},
        "capabilities": [{
            "capability": cap, "permission": "always_allow",
            "evidence": "mcp.json defines a local server",
            "detail": "npx @example/db-mcp; env: 2 variables",
        }],
    }
    obj.update(extra)
    return json.dumps(obj)


# ──────────────────────────────────────────────────────────────────────────────
# CloudWatch Logs
# ──────────────────────────────────────────────────────────────────────────────

class _FakeLogs:
    def __init__(self, rows=None, start_error=None, status="Complete"):
        self._rows = rows or []
        self._start_error = start_error
        self._status = status
        self.stopped = False

    def start_query(self, **_kw):
        if self._start_error:
            raise self._start_error
        return {"queryId": "q-1"}

    def get_query_results(self, **_kw):
        return {"status": self._status, "results": self._rows}

    def stop_query(self, **_kw):
        self.stopped = True


def _logs_collector(monkeypatch, fake) -> CloudWatchLogsCollector:
    c = CloudWatchLogsCollector("us-east-2", "/ava/govern/euc/agent-digest")
    monkeypatch.setattr(c, "_logs", lambda: fake)
    return c


def _rows(*messages):
    return [[{"field": "@message", "value": m}] for m in messages]


def test_absent_log_group_is_unreachable_not_empty(monkeypatch):
    """No log group means no CloudWatch agent is shipping. Not a clean fleet."""
    c = _logs_collector(monkeypatch, _FakeLogs(start_error=_client_error("ResourceNotFoundException")))

    r = c.collect(0, 1000)

    assert r.reachable is False
    assert r.records == []
    assert "does not exist" in r.detail
    assert "Nothing was read" in r.detail


def test_denied_start_query_is_unreachable_and_names_the_permission(monkeypatch):
    c = _logs_collector(monkeypatch, _FakeLogs(start_error=_client_error("AccessDeniedException")))

    r = c.collect(0, 1000)

    assert r.reachable is False
    assert "logs:StartQuery" in r.detail, "the detail should tell an operator what to grant"
    assert "unknown rather than absent" in r.detail


def test_query_timeout_stops_our_own_query(monkeypatch):
    """A leaked Insights query keeps costing after we stopped waiting for it."""
    fake = _FakeLogs(status="Running")
    c = _logs_collector(monkeypatch, fake)
    monkeypatch.setattr("services.govern_euc_collectors._INSIGHTS_TIMEOUT_S", 0.01)
    monkeypatch.setattr("services.govern_euc_collectors._INSIGHTS_POLL_S", 0.001)

    r = c.collect(0, 1000)

    assert r.reachable is False
    assert fake.stopped is True, "our own timed-out query must be stopped"


def test_empty_log_group_is_reachable_but_reports_zero_honestly(monkeypatch):
    c = _logs_collector(monkeypatch, _FakeLogs(rows=[]))

    r = c.collect(0, 1000)

    assert r.reachable is True, "the group exists and was read"
    assert r.records == []
    assert "no agent digest events" in r.detail
    assert "Verify the device-side script is running" in r.detail


def test_digest_events_parse_into_records(monkeypatch):
    c = _logs_collector(monkeypatch, _FakeLogs(rows=_rows(_digest(), _digest(device="device-2"))))

    r = c.collect(0, 1000)

    assert r.reachable is True
    assert len(r.records) == 2
    rec = r.records[0]
    assert rec.tool == "Amazon Quick on desktop"
    assert rec.identity_confidence is IdentityConfidence.FEDERATED
    assert rec.capabilities[0].capability is EucCapability.LOCAL_EXEC
    assert rec.collectors == [CollectorSource.CLOUDWATCH_LOGS]


def test_malformed_digest_lines_are_skipped_and_disclosed(monkeypatch):
    c = _logs_collector(monkeypatch, _FakeLogs(rows=_rows(_digest(), "not json at all")))

    r = c.collect(0, 1000)

    assert len(r.records) == 1, "the good event still lands"
    assert "could not be parsed" in r.detail, "the skipped event must be disclosed, not hidden"


def test_unknown_capability_value_is_dropped_rather_than_guessed(monkeypatch):
    c = _logs_collector(monkeypatch, _FakeLogs(rows=_rows(_digest(cap="not_a_capability"))))

    r = c.collect(0, 1000)

    assert len(r.records) == 1
    assert r.records[0].capabilities == [], "an unknown capability must not be coerced"


def test_dropped_capability_is_disclosed_and_not_only_dropped(monkeypatch):
    """The drop keeps the record, so it never counts as malformed.

    Without this the risk signal shrinks in silence: the event parses, the record
    lands, and an agent that reported local_exec — the highest weight in the enum —
    is scored as if it had reported nothing. The record count in the detail would
    still read as a clean collection.
    """
    c = _logs_collector(monkeypatch, _FakeLogs(rows=_rows(
        _digest(cap="local_exec"), _digest(device="device-2", cap="file_read"),
    )))

    r = c.collect(0, 1000)

    assert len(r.records) == 2, "a bad capability drops the entry, never the record"
    assert "could not be parsed" not in r.detail, "these events are valid, not malformed"
    assert "1 capability entr" in r.detail
    assert "outside the enum" in r.detail
    assert "fix the producer's vocabulary" in r.detail


def test_capabilities_serialised_as_an_object_is_disclosed(monkeypatch):
    """The PowerShell 5.1 single-element-array collapse, seen from the backend.

    `"capabilities":{...}` makes the parser iterate the dict's KEYS and hand a bare
    string to `_capability`, so the record arrives with zero capabilities and the
    whole risk signal is gone. The event is not malformed, so only this counter
    tells an operator the producer's serialiser is wrong.
    """
    obj = json.loads(_digest())
    obj["capabilities"] = obj["capabilities"][0]  # the array collapsed to one object
    c = _logs_collector(monkeypatch, _FakeLogs(rows=_rows(json.dumps(obj))))

    r = c.collect(0, 1000)

    assert len(r.records) == 1
    assert r.records[0].capabilities == []
    assert "capability entr" in r.detail, (
        "a collapsed capabilities array must not read as a clean collection"
    )


# ── Cross-account centralisation ──────────────────────────────────────────────

class _CapturingLogs(_FakeLogs):
    """Records the StartQuery kwargs so the log-group selector can be asserted."""

    def __init__(self, rows=None):
        super().__init__(rows=rows)
        self.kwargs = None

    def start_query(self, **kw):
        self.kwargs = kw
        return super().start_query(**kw)


def test_single_account_uses_log_group_name(monkeypatch):
    fake = _CapturingLogs(rows=[])
    c = CloudWatchLogsCollector("us-east-2", "/ava/govern/euc/agent-digest")
    monkeypatch.setattr(c, "_logs", lambda: fake)

    c.collect(0, 1000)

    assert fake.kwargs["logGroupName"] == "/ava/govern/euc/agent-digest"
    assert "logGroupIdentifiers" not in fake.kwargs, (
        "StartQuery accepts exactly one log-group selector; sending both is an error"
    )


def test_cross_account_uses_log_group_identifiers_only(monkeypatch):
    """From an OAM monitoring account the selector must be ARNs, and ONLY ARNs."""
    arns = [
        "arn:aws:logs:us-east-1:111122223333:log-group:/ava/govern/euc/agent-digest",
        "arn:aws:logs:us-east-1:444455556666:log-group:/ava/govern/euc/agent-digest",
    ]
    fake = _CapturingLogs(rows=[])
    c = CloudWatchLogsCollector("us-east-1", "/ava/govern/euc/agent-digest", arns)
    monkeypatch.setattr(c, "_logs", lambda: fake)

    c.collect(0, 1000)

    assert fake.kwargs["logGroupIdentifiers"] == arns
    assert "logGroupName" not in fake.kwargs, (
        "passing both selectors is rejected by StartQuery"
    )


def test_cross_account_detail_names_the_topology_not_a_single_group(monkeypatch):
    """An operator reading the note should see it queried N accounts, not one group."""
    arns = ["arn:aws:logs:us-east-1:111122223333:log-group:/ava/govern/euc/agent-digest"]
    fake = _CapturingLogs(rows=[])
    c = CloudWatchLogsCollector("us-east-1", "/ava/govern/euc/agent-digest", arns)
    monkeypatch.setattr(c, "_logs", lambda: fake)

    r = c.collect(0, 1000)

    assert "cross-account" in r.detail
    assert "1 cross-account log group" in r.detail


def test_blank_arn_entries_are_ignored(monkeypatch):
    """A trailing comma in the env var must not produce an empty ARN selector."""
    fake = _CapturingLogs(rows=[])
    c = CloudWatchLogsCollector("us-east-1", "/g", ["", "  "])
    monkeypatch.setattr(c, "_logs", lambda: fake)

    c.collect(0, 1000)

    assert fake.kwargs["logGroupName"] == "/g", (
        "an all-blank ARN list must fall back to single-account, not query nothing"
    )


# ──────────────────────────────────────────────────────────────────────────────
# SSM Inventory
# ──────────────────────────────────────────────────────────────────────────────

class _FakeSsm:
    def __init__(self, entities=None, error=None):
        self._entities = entities or []
        self._error = error

    def get_inventory(self, **_kw):
        if self._error:
            raise self._error
        return {"Entities": self._entities}


def _ssm_collector(monkeypatch, fake) -> SsmInventoryCollector:
    c = SsmInventoryCollector("us-east-2", "Custom:AvaEucAgents")
    monkeypatch.setattr(c, "_ssm", lambda: fake)
    return c


def _entity(device="device-1", rows=None):
    return {"Id": device, "Data": {"Custom:AvaEucAgents": {"Content": rows or []}}}


def test_unregistered_inventory_type_is_unreachable(monkeypatch):
    c = _ssm_collector(monkeypatch, _FakeSsm(error=_client_error("InvalidTypeNameException")))

    r = c.collect()

    assert r.reachable is False
    assert "not registered" in r.detail
    assert "not a clean fleet" in r.detail, "must not read as an all-clear"


def test_invalid_result_attribute_is_the_real_unregistered_type_error(monkeypatch):
    """Measured against a real account: an unregistered custom inventory type comes
    back as InvalidResultAttributeException, not InvalidTypeNameException. Treating
    it as a generic failure sends an operator to debug permissions instead of
    registering the type."""
    c = _ssm_collector(
        monkeypatch, _FakeSsm(error=_client_error("InvalidResultAttributeException"))
    )

    r = c.collect()

    assert r.reachable is False
    assert "not registered" in r.detail, (
        "must be reported as an unconfigured collector, not as a broken one"
    )
    assert "unknown rather than absent" not in r.detail


def test_ssm_flat_rows_group_into_one_record_per_tool(monkeypatch):
    """Custom inventory is flat strings only, so capabilities arrive as separate rows."""
    rows = [
        {"tool": "Claude Cowork", "principal": "jdoe@example.com",
         "identity_confidence": "federated", "capability": "code_authoring",
         "permission": "always_allow", "sdlc_provenance": "none"},
        {"tool": "Claude Cowork", "principal": "jdoe@example.com",
         "identity_confidence": "federated", "capability": "local_exec",
         "permission": "ask_each_time", "sdlc_provenance": "none"},
    ]
    c = _ssm_collector(monkeypatch, _FakeSsm([_entity(rows=rows)]))

    r = c.collect()

    assert len(r.records) == 1, "two capability rows for one tool must group into one record"
    rec = r.records[0]
    caps = {c_.capability for c_ in rec.capabilities}
    assert caps == {EucCapability.CODE_AUTHORING, EucCapability.LOCAL_EXEC}
    assert rec.sdlc_provenance is SdlcProvenance.NONE


def test_ssm_reporting_node_is_managed_by_definition(monkeypatch):
    """A node only appears here by running an association, so it IS managed."""
    rows = [{"tool": "Quick desktop", "capability": "local_file_read"}]
    c = _ssm_collector(monkeypatch, _FakeSsm([_entity(rows=rows)]))

    rec = c.collect().records[0]

    assert rec.endpoint is not None
    assert rec.endpoint.managed is True


def test_ssm_missing_permission_defaults_to_unknown_not_deny(monkeypatch):
    rows = [{"tool": "Quick desktop", "capability": "local_exec"}]
    c = _ssm_collector(monkeypatch, _FakeSsm([_entity(rows=rows)]))

    cap = c.collect().records[0].capabilities[0]

    assert cap.permission is PermissionState.UNKNOWN, (
        "an uncollected permission must never be coerced to a denial"
    )


def test_ssm_empty_fleet_warns_about_the_two_association_trap(monkeypatch):
    """Assigning a node two inventory associations makes NEITHER run, silently."""
    c = _ssm_collector(monkeypatch, _FakeSsm([]))

    r = c.collect()

    assert r.reachable is True
    assert r.records == []
    assert "runs NEITHER" in r.detail


def test_ssm_row_without_a_tool_is_skipped_and_disclosed(monkeypatch):
    rows = [{"capability": "local_exec"}, {"tool": "Quick desktop", "capability": "local_exec"}]
    c = _ssm_collector(monkeypatch, _FakeSsm([_entity(rows=rows)]))

    r = c.collect()

    assert len(r.records) == 1
    assert "skipped as unparseable" in r.detail


# ──────────────────────────────────────────────────────────────────────────────
# DynamoDB ingest store
# ──────────────────────────────────────────────────────────────────────────────

class _FakeTable:
    def __init__(self, items=None, error=None):
        self._items = items or []
        self._error = error

    def scan(self, **_kw):
        if self._error:
            raise self._error
        return {"Items": self._items}


def _ddb_collector(monkeypatch, fake) -> DynamoDbCollector:
    c = DynamoDbCollector("us-east-2", "test-euc-agents")
    monkeypatch.setattr(
        "services.govern_euc_collectors.boto3.resource",
        lambda *_a, **_k: type("R", (), {"Table": staticmethod(lambda _n: fake)})(),
    )
    return c


def test_absent_ingest_table_is_unreachable_and_names_the_endpoint(monkeypatch):
    c = _ddb_collector(monkeypatch, _FakeTable(error=_client_error("ResourceNotFoundException")))

    r = c.collect()

    assert r.reachable is False
    assert "does not exist" in r.detail
    assert "/api/v1/govern/euc/ingest" in r.detail


def test_empty_ingest_table_is_reachable_and_says_absence_of_collection(monkeypatch):
    c = _ddb_collector(monkeypatch, _FakeTable([]))

    r = c.collect()

    assert r.reachable is True
    assert "absence of collection, not a clean estate" in r.detail


def test_pushed_item_keeps_its_declared_collector(monkeypatch):
    """An EDR-sourced push should not be relabelled as manual."""
    item = json.loads(_digest())
    item["collector"] = "edr"
    c = _ddb_collector(monkeypatch, _FakeTable([item]))

    rec = c.collect().records[0]

    assert rec.collectors == [CollectorSource.EDR]


def test_unrecognised_declared_collector_falls_back_to_manual(monkeypatch):
    item = json.loads(_digest())
    item["collector"] = "some-future-tool"
    c = _ddb_collector(monkeypatch, _FakeTable([item]))

    rec = c.collect().records[0]

    assert rec.collectors == [CollectorSource.MANUAL], "unknown source must not be invented"

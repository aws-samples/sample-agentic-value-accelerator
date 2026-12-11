"""Trace fidelity, log-group currency, window honesty, content redaction, span coverage.

Five verified defects in govern_agentcore_service / models.govern_agentcore, each with a
test class below. They are grouped in one file because fixing #2 is what made #4
dangerous, and the pair has to stay fixed together.

1. THE MAPPER DISCARDED THE CORRELATION KEYS (TestSpanCorrelationFieldsSurvive)
   `session_id`, `request_id` and `error_type` were hard-coded to None while the spans
   carried all three, so all 43 rows shipped with session_id empty and an assessment
   concluded session grouping was impossible. It is not: `session.id` is byte-identical
   to the session segment in the per-runtime log stream name, which makes it the one
   non-inferential multi-hop join in the telemetry. Verified live:
       span   attributes["session.id"] = 760174a3-ca88-4853-8712-308a7432d347
       stream 2026/09/21/[runtime-logs-760174a3-ca88-4853-8712-308a7432d347]<uuid>
   (Both uuids are infrastructure identifiers from a non-production reference account,
   not personal data.)

2. A STALE LOG GROUP (TestActiveInvocationLogGroup)
   `bedrock-invocation-logging` stopped receiving events 2026-08-27. The active
   destination is `/aws/bedrock/model-invocations`, confirmed from
   `bedrock get-model-invocation-logging-configuration`, not inferred.

3. A LIVE-BADGED MEASURED ZERO (TestEmptyWindowIsNotAMeasuredZero)
   Measured live: days=7 -> 0 rows, days=10 -> 41, days=30 -> 43, because the newest
   span is ~2026-09-21. The endpoint answered source="no-data" / "No AgentCore traces
   found in CloudWatch Logs." for an empty window, a failed query and an exception
   alike, so "nothing happened" and "we never found out" were indistinguishable.

4. RAW PROMPT AND COMPLETION TEXT (TestNoModelContentEverLeavesTheBackend)
   500 chars of verbatim prompt AND response behind nothing but `mask_account_id`,
   inert only because of defect 2. Removed outright rather than filtered.

5. HALF THE SPANS WERE IN A GROUP NOBODY QUERIED (TestSpanSweepCoversBothGroupKinds)
   `_fetch_traces` read `aws/spans` and nothing else, while the comment above the constant
   claimed a fallback to agentcore-specific groups that was never implemented. A traced
   AgentCore runtime delivers its spans to its OWN group,
   `/aws/bedrock-agentcore/runtimes/<agentRuntimeId>-DEFAULT` stream `spans` - AgentCore
   injects the OTLP log-group header itself, with no opt-in - so a correctly traced runtime
   was invisible in the Govern UI. Measured live on the reference account 2026-10-01 over a
   30-day window: shared group 43 spans, 32 per-runtime groups 55 MORE spans that the shared
   group does not hold at all.

   Reading the per-runtime groups exposed two further defects in the query, both verified
   live and both covered here:
     - `'"name":"*"'` returned the OpenTelemetry instrumentation SCOPE name, not the span
       name, because an OTel record spells `"scope":{"name":...}` before its own `"name"`
       and Insights binds a glob to the FIRST match. 1 of the 43 shared-group spans is
       mislabelled by it today. Fixed with a regex, which cannot cross a quote.
     - the per-runtime groups also hold the runtime's APPLICATION LOG records, which repeat
       the same resource attributes (and sometimes the span's own traceId/spanId) while
       carrying no `kind`. 73 rows matched, 5 were spans.

NO PII-SHAPED LITERAL APPEARS IN THIS FILE. Defect 4's tests use the sentinel
`_CONTENT_SENTINEL` for message content and assert on SHAPE — that the sentinel is
absent from the serialised response and that no content-shaped key exists. A test for a
PII leak must not itself be a place a PII value can be pasted; this repo has a
documented history of a real value being reintroduced by the very text describing its
removal.

Fakes rather than Stubber here: these assertions are about which log group a call names
and how a zero-row answer is reported, so the test needs to CAPTURE call kwargs and
script the Insights poll status. Stubber enforces response shape, which the sibling
tests (test_govern_agentcore_paging / _scope_tags) already cover for the inventory APIs.
"""

import json
import pathlib
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Optional

import pytest
from botocore.exceptions import ClientError

import services.govern_agentcore_service as mod
from core import ttl_cache
from models.govern_agentcore import (
    SPAN_GROUPS_ABSENT,
    SPAN_GROUPS_DENIED,
    SPAN_GROUPS_INCOMPLETE,
    SPAN_GROUPS_NONE_TO_READ,
    SPAN_GROUPS_NOT_DISCOVERED,
    SPAN_GROUPS_PER_RUNTIME,
    SPAN_GROUPS_READ,
    SPAN_GROUPS_SHARED,
    TRACE_SOURCE_EMPTY_WINDOW,
    TRACE_SOURCE_INSIGHTS,
    TRACE_SOURCE_INSIGHTS_PARTIAL,
    TRACE_SOURCE_PARTIAL_COVERAGE,
    TRACE_SOURCE_QUERY_INCOMPLETE,
    TRACE_SOURCE_UNAVAILABLE,
)
from services.govern_agentcore_service import (
    GovernAgentCoreService,
    map_insights_span_row,
)

# Documentation-only account id, matching the sibling agentcore tests. Used solely to
# prove the masker ran — an unmasked 12-digit run in the output fails the assertion.
_FAKE_ACCOUNT = "123456789012"

# Infrastructure identifiers shaped like the real ones. Not personal data.
_SESSION_ID = "760174a3-ca88-4853-8712-308a7432d347"
_REQUEST_ID = "62bb30dc-c19a-4e05-8d0e-0d09f592f327"
_TRACE_ID = "6ab133076885405a35c094612b139ee4"
_SPAN_ID = "1db08bfaf5fd51a6"
_RUNTIME = "socremediation_socremediation"
_RESOURCE_ARN = (
    f"arn:aws:bedrock-agentcore:us-east-1:{_FAKE_ACCOUNT}:runtime/"
    f"{_RUNTIME}-Sf0X2xH2BH/runtime-endpoint/DEFAULT:DEFAULT"
)

# Stands in for prompt/completion text. Deliberately NOT PII-shaped: the assertion is
# "no message content reaches the response", and any string proves that equally well.
_CONTENT_SENTINEL = "ZZQQ-MODEL-CONTENT-MUST-NOT-BE-EMITTED-ZZQQ"

# Key substrings that imply message content. A response key containing any of these is
# a content leak unless it is in _CONTENT_KEY_ALLOWLIST.
_CONTENT_KEY_MARKERS = (
    "prompt", "response", "completion", "text", "message", "content", "body", "input_body",
)
# `content_redacted` is a boolean policy flag, not content. `request_id`/`request` style
# keys do not match any marker. Nothing else is exempt.
_CONTENT_KEY_ALLOWLIST = {"content_redacted"}


def _insights_row(**fields) -> list:
    """A `get_query_results` row: the field/value pair list CloudWatch actually returns.

    Fields passed as None are OMITTED, which is what Logs Insights does to a `parse`
    whose glob did not match — it does not return the field as "". Reproducing that
    exactly is the point: the mapper has to behave for a span that carries no session.
    """
    return [{"field": k, "value": v} for k, v in fields.items() if v is not None]


# A per-runtime span log group, shaped exactly like the live ones:
#   /aws/bedrock-agentcore/runtimes/<agentRuntimeName>-<suffix>-DEFAULT
# No account id appears in an AgentCore log-group name — the runtime id is all it carries.
_PROBE_RUNTIME = "ava_tracetest_ctr"
_PROBE_GROUP = f"/aws/bedrock-agentcore/runtimes/{_PROBE_RUNTIME}-9W05SW2QlI-DEFAULT"


def _per_runtime_group(name: str, suffix: str = "AAAAAAAAAA") -> str:
    return f"/aws/bedrock-agentcore/runtimes/{name}-{suffix}-DEFAULT"


def _representative_span_row(**overrides) -> list:
    """One row as Insights returns it for a real AgentCore span in the SHARED group.

    Field names and values mirror a verified `aws/spans` record: `session.id`,
    `aws.request.id` and `status.code` parsed out alongside the ids the mapper already
    handled. Pass a field as None to drop it.

    `@log` is what Insights returns for the originating group, `<account id>:<group name>`.
    The account half is a documentation-only id here precisely so the mapper's discarding of
    it is observable.
    """
    fields = {
        "@timestamp": "2026-09-21 13:37:19.397",
        "@log": f"{_FAKE_ACCOUNT}:{mod._SPANS_LOG_GROUP}",
        "trace_id": _TRACE_ID,
        "span_id": _SPAN_ID,
        "operation_name": "AgentCore.Runtime.Invoke",
        "service_name": f"{_RUNTIME}.DEFAULT",
        "resource_arn": _RESOURCE_ARN,
        "duration_nano": "7927000000",
        "span_kind": "SERVER",
        "platform": "aws_bedrock_agentcore",
        "session_id": _SESSION_ID,
        "request_id": _REQUEST_ID,
        "status_code": "OK",
    }
    fields.update(overrides)
    return _insights_row(**fields)


# The live probe trace, read back from
# /aws/bedrock-agentcore/runtimes/ava_tracetest_ctr-9W05SW2QlI-DEFAULT on 2026-10-01.
# Five spans, one trace, every span parented — the shape the shared group does NOT hold.
# Reproduced here as the rows Insights returns for it so the sweep can be tested offline.
_PROBE_TRACE_ID = "6abe9eb63af0f1162320e1ae2ad9f72f"
_PROBE_SESSION = "ava-tracetest-d005d6a1b1cc406b8165517f8f426960"
_PROBE_SPANS = (
    # (span_id, parent_span_id, operation_name, kind, durationNano)
    ("f23596233ac6f6cc", "e3e4856e79076f05", "POST /invocations", "SERVER", "571176505"),
    ("4198b3c6e310a5aa", "f23596233ac6f6cc", "tracetest.handler", "INTERNAL", "522456055"),
    ("b636c8ffec870fb1", "4198b3c6e310a5aa", "chat us.amazon.nova-pro-v1:0", "CLIENT", "464252406"),
    ("61e7d8c0ded4ab21", "4198b3c6e310a5aa", "tracetest.manual_child", "INTERNAL", "114512"),
    ("ce3ef0dd59ec90a0", "61e7d8c0ded4ab21", "tracetest.manual_grandchild", "INTERNAL", "23297"),
)


def _probe_span_row(index: int = 0, **overrides) -> list:
    span_id, parent, op, kind, duration = _PROBE_SPANS[index]
    fields = {
        "@timestamp": f"2026-10-01 17:56:12.{840 + index}",
        "@log": f"{_FAKE_ACCOUNT}:{_PROBE_GROUP}",
        "trace_id": _PROBE_TRACE_ID,
        "span_id": span_id,
        "parent_span_id": parent,
        "operation_name": op,
        "span_kind": kind,
        "service_name": f"{_PROBE_RUNTIME}.DEFAULT",
        "duration_nano": duration,
        "platform": "aws_bedrock_agentcore",
        "session_id": _PROBE_SESSION,
        "status_code": "UNSET",
    }
    fields.update(overrides)
    return _insights_row(**fields)


def _application_log_row(**overrides) -> list:
    """A runtime APPLICATION LOG record as the per-runtime group's query returns it.

    Not a span, but it matches the AgentCore content filter because it repeats the same
    `resource.attributes` block, and OTel log correlation can put the span's own traceId and
    spanId on it. What it never has is a span `kind`, a duration or a parent. Measured live:
    73 such rows vs 5 real spans over one day on the probe runtime.
    """
    fields = {
        "@timestamp": "2026-10-01 18:45:20.898",
        "@log": f"{_FAKE_ACCOUNT}:{_PROBE_GROUP}",
        "trace_id": _PROBE_TRACE_ID,
        "span_id": "f23596233ac6f6cc",
        # The old glob resolved operation_name to this — the instrumentation SCOPE name.
        "operation_name": "botocore.credentials",
        "service_name": f"{_PROBE_RUNTIME}.DEFAULT",
        "platform": "aws_bedrock_agentcore",
    }
    fields.update(overrides)
    return _insights_row(**fields)


@dataclass
class _LegScript:
    """How the fake answers the Insights query over ONE kind of span log group.

    One per kind so a test can deny the shared group while the per-runtime groups answer -
    the asymmetry the two-query sweep exists to make expressible, and which a single
    all-groups query could not represent at all.
    """

    status: str = "Complete"
    rows: list = field(default_factory=list)
    start_error: Optional[Exception] = None
    results_error: Optional[Exception] = None


class _FakeLogsClient:
    """Scripted CloudWatch Logs client that records what it was asked for.

    Only the calls these paths make. Every call appends to `self.calls` so a test can assert
    on the LOG GROUPS that were used — the stale-group and missing-group defects were both
    invisible from the response, so the call itself is the only place to catch them.

    The span sweep issues one `start_query` per group KIND, distinguished here by whether
    `logGroupNames` is exactly the shared group. `logGroupName` (singular) means the
    invocations path, which is unrelated and unchanged.
    """

    def __init__(
        self,
        *,
        query_status="Complete",
        rows=None,
        newest_event_ms=None,
        streams_error=None,
        filter_events=None,
        filter_error=None,
        start_query_error=None,
        count_rows=None,
        log_groups=(),
        discovery_error=None,
        discovery_truncated=False,
        per_runtime=None,
        newest_event_by_group=None,
        streams_errors=None,
    ):
        self.query_status = query_status
        self.rows = rows if rows is not None else []
        self.newest_event_ms = newest_event_ms
        self.newest_event_by_group = newest_event_by_group or {}
        self.streams_error = streams_error
        # Per-group probe failures, so a partially probed recency answer is testable.
        self.streams_errors = streams_errors or {}
        self.filter_events = filter_events or []
        self.filter_error = filter_error
        self.start_query_error = start_query_error
        self.count_rows = count_rows
        # Per-runtime groups DescribeLogGroups will report. Empty by default so the existing
        # single-group expectations stay exactly what they were.
        self.log_groups = list(log_groups)
        self.discovery_error = discovery_error
        self.discovery_truncated = discovery_truncated
        self.per_runtime = per_runtime
        self.calls: list[tuple[str, dict]] = []
        self._legs: dict[str, _LegScript] = {}

    # ── introspection ──

    def _record(self, op, kwargs):
        self.calls.append((op, kwargs))

    def groups_for(self, op) -> list[str]:
        """Every log group named by `op`, flattened across singular and plural spellings."""
        out: list[str] = []
        for name, kw in self.calls:
            if name != op:
                continue
            if kw.get("logGroupNames") is not None:
                out.extend(kw["logGroupNames"])
            elif kw.get("logGroupName") is not None:
                out.append(kw["logGroupName"])
            else:
                out.append(None)
        return out

    def group_sets_for(self, op) -> list[list[str]]:
        """One entry per call, so a two-query sweep stays distinguishable from one query."""
        sets: list[list[str]] = []
        for name, kw in self.calls:
            if name != op:
                continue
            if kw.get("logGroupNames") is not None:
                sets.append(list(kw["logGroupNames"]))
            elif kw.get("logGroupName") is not None:
                sets.append([kw["logGroupName"]])
        return sets

    def count_of(self, op) -> int:
        return sum(1 for name, _ in self.calls if name == op)

    # ── Logs Insights ──

    def _shared_script(self) -> _LegScript:
        return _LegScript(
            status=self.query_status, rows=self.rows, start_error=self.start_query_error
        )

    def start_query(self, **kwargs):
        self._record("start_query", kwargs)
        names = kwargs.get("logGroupNames")
        if names is None:
            # The invocations window-count query. Unchanged.
            if self.start_query_error:
                raise self.start_query_error
            self._last_query = kwargs.get("queryString", "")
            return {"queryId": "qid-count"}
        kind = (
            SPAN_GROUPS_SHARED if list(names) == [mod._SPANS_LOG_GROUP]
            else SPAN_GROUPS_PER_RUNTIME
        )
        script = (
            self._shared_script() if kind == SPAN_GROUPS_SHARED
            else (self.per_runtime or self._shared_script())
        )
        if script.start_error:
            raise script.start_error
        qid = f"qid-{kind}"
        self._legs[qid] = script
        return {"queryId": qid}

    def get_query_results(self, **kwargs):
        self._record("get_query_results", kwargs)
        script = self._legs.get(kwargs.get("queryId"))
        if script is not None:
            if script.results_error:
                raise script.results_error
            return {
                "status": script.status,
                "results": script.rows if script.status == "Complete" else [],
            }
        if "stats count(*)" in getattr(self, "_last_query", ""):
            return {"status": "Complete", "results": self.count_rows or []}
        return {"status": self.query_status, "results": self.rows}

    # ── log group discovery ──

    def can_paginate(self, op) -> bool:
        return op == "describe_log_groups"

    def get_paginator(self, op):
        assert op == "describe_log_groups", f"unexpected paginator: {op}"
        return _FakeDescribeLogGroupsPaginator(self)

    # ── streams / events ──

    def describe_log_streams(self, **kwargs):
        self._record("describe_log_streams", kwargs)
        group = kwargs.get("logGroupName")
        if group in self.streams_errors:
            raise self.streams_errors[group]
        if self.streams_error:
            raise self.streams_error
        ms = self.newest_event_by_group.get(group, self.newest_event_ms)
        if ms is None:
            return {"logStreams": []}
        return {"logStreams": [{"logStreamName": "spans", "lastEventTimestamp": ms}]}

    def filter_log_events(self, **kwargs):
        self._record("filter_log_events", kwargs)
        if self.filter_error:
            raise self.filter_error
        return {"events": self.filter_events}


class _FakeDescribeLogGroupsPaginator:
    def __init__(self, client):
        self._client = client

    def paginate(self, **kwargs):
        self._client._record("describe_log_groups", kwargs)
        return _FakeLogGroupPages(self._client)


class _FakeLogGroupPages:
    """One page of log groups, with `resume_token` the way botocore exposes truncation.

    `resume_token` is read by paginate_bounded AFTER the loop, and it is the only honest
    signal that more groups existed than the walk collected — see core/aws_paging.
    """

    def __init__(self, client):
        self._client = client
        self.resume_token = "more-groups" if client.discovery_truncated else None

    def __iter__(self):
        if self._client.discovery_error:
            raise self._client.discovery_error
        yield {"logGroups": [{"logGroupName": n} for n in self._client.log_groups]}


def _client_error(code, op="Op"):
    return ClientError({"Error": {"Code": code, "Message": "x"}}, op)


@pytest.fixture(autouse=True)
def _isolate_caches():
    """The span log-group discovery is cached process-wide; tests must not inherit it.

    The cache key is the region + prefix + group cap, so it is IDENTICAL for every test in
    this file. Without this one test's discovered groups would be served to the next for the
    whole 300s TTL, and the resulting failures would depend on test ordering.
    """
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


@pytest.fixture
def svc():
    return GovernAgentCoreService(region="us-east-1")


@pytest.fixture
def env_ceilings(monkeypatch):
    """Set (or clear) the four ceiling env vars for one test.

    Clears ALL four on every call, including the ones the test does not set: these are read
    from `os.environ` at call time, so a value left over from the ambient environment would
    silently configure a ceiling the test did not ask for and change its verdict.
    """
    def _apply(token_default=None, cost_default=None, token_per_agent=None, cost_per_agent=None):
        for key, value in (
            ("GOVERN_TOKEN_CEILING_DEFAULT", token_default),
            ("GOVERN_COST_CEILING_USD_DEFAULT", cost_default),
            ("GOVERN_TOKEN_CEILINGS", token_per_agent),
            ("GOVERN_COST_CEILINGS_USD", cost_per_agent),
        ):
            if value is None:
                monkeypatch.delenv(key, raising=False)
            else:
                monkeypatch.setenv(key, value)
    return _apply


@pytest.fixture
def fake_logs(monkeypatch):
    """Install a _FakeLogsClient for every aws_clients.client('logs') in the service.

    Patched on `core.aws_clients`, not on `boto3`, because the service builds its clients
    through the scoped-role factory now: with no AVA_GOVERN_ROLE_ARN set the factory is a
    pass-through to the same `boto3.client` call, but it is the seam the code actually
    goes through, so it is the seam the test has to take.
    """
    holder = {}

    def install(client):
        holder["client"] = client

        def _factory_client(name, region=None, **kwargs):
            assert name == "logs", f"unexpected AWS client: {name}"
            return client

        monkeypatch.setattr(mod.aws_clients, "client", _factory_client)
        # Each empty-window poll sleeps a second otherwise; nothing here asserts timing.
        monkeypatch.setattr(mod.time, "sleep", lambda _s: None)
        # A second client replaces the first mid-test (see the caching tests), and the
        # discovery cache would otherwise keep serving the previous one's groups.
        ttl_cache.clear_all()
        return client

    return install


# ───────────────────────── Defect 1 ─────────────────────────


class TestSpanCorrelationFieldsSurvive:
    """session_id, request_id and error_type must reach the response intact."""

    def test_all_three_correlation_fields_survive_mapping(self):
        trace = map_insights_span_row(_representative_span_row())
        assert trace is not None
        # Byte-identical, not merely truthy: session_id's whole value is that it joins to
        # a log stream name by exact prefix. A trimmed or re-cased value joins to nothing.
        assert trace.session_id == _SESSION_ID
        assert trace.request_id == _REQUEST_ID

    def test_session_id_is_the_log_stream_join_key(self):
        """The join the old mapper destroyed: span session -> runtime log stream.

        AgentCore names each runtime log stream `<YYYY/MM/DD>/[runtime-logs-<session>]...`,
        so the mapped session_id has to be substitutable into that prefix verbatim.
        """
        trace = map_insights_span_row(_representative_span_row())
        stream_name = f"2026/09/21/[runtime-logs-{_SESSION_ID}]d2b4a1c0-0000-4000-8000-000000000000"
        assert trace.session_id in stream_name
        assert stream_name.startswith(f"2026/09/21/[runtime-logs-{trace.session_id}]")

    def test_other_identifiers_still_map(self):
        trace = map_insights_span_row(_representative_span_row())
        assert trace.trace_id == _TRACE_ID
        assert trace.span_id == _SPAN_ID
        assert trace.operation_name == "AgentCore.Runtime.Invoke"
        assert trace.agent_id == _RUNTIME
        assert trace.endpoint_name == f"{_RUNTIME}.DEFAULT"
        assert trace.latency_ms == pytest.approx(7927.0)
        assert trace.timestamp == "2026-09-21 13:37:19.397"

    def test_resource_arn_is_account_masked(self):
        trace = map_insights_span_row(_representative_span_row())
        assert _FAKE_ACCOUNT not in (trace.resource_arn or "")
        assert "************" in (trace.resource_arn or "")

    @pytest.mark.parametrize("status", ["OK", "UNSET", "ok", None])
    def test_healthy_span_has_no_error_type(self, status):
        """A status code is not an error type.

        The frontend paints any truthy error_type as a red failure badge and filters on
        it, so writing "OK" through would invent failures. Measured on the reference
        account: 11 spans report OK, 1 UNSET, 31 omit the status, 0 report ERROR.
        """
        trace = map_insights_span_row(_representative_span_row(status_code=status))
        assert trace.error_type is None

    def test_failed_span_reports_an_error_type(self):
        trace = map_insights_span_row(_representative_span_row(status_code="ERROR"))
        assert trace.error_type == "ERROR"

    @pytest.mark.parametrize("missing", ["session_id", "request_id"])
    def test_absent_correlation_field_is_none_not_empty_string(self, missing):
        """An absent key and an empty capture both have to become None.

        "" is not a missing correlation key — it is a key that groups every
        unattributed span into one fictitious session.
        """
        assert getattr(map_insights_span_row(_representative_span_row(**{missing: None})), missing) is None
        assert getattr(map_insights_span_row(_representative_span_row(**{missing: ""})), missing) is None
        assert getattr(map_insights_span_row(_representative_span_row(**{missing: "   "})), missing) is None

    def test_a_span_without_a_session_still_maps(self):
        """28 of 43 spans carry a session; the other 15 are still real spans."""
        trace = map_insights_span_row(_representative_span_row(session_id=None))
        assert trace is not None
        assert trace.trace_id == _TRACE_ID
        assert trace.session_id is None

    def test_non_span_row_is_dropped(self):
        assert map_insights_span_row(_insights_row(**{"@timestamp": "2026-09-21 00:00:00"})) is None

    def test_unparseable_duration_does_not_raise(self):
        trace = map_insights_span_row(_representative_span_row(duration_nano="not-a-number"))
        assert trace.latency_ms == 0.0

    def test_query_actually_parses_the_three_fields(self, svc):
        """The mapper cannot map what the query never selects.

        This is the half of the defect a mapper-only test would miss: the Insights query
        had no `session.id` / `aws.request.id` / `status.code` parse at all, so the row
        reaching the mapper genuinely had nothing in it.
        """
        query = svc._trace_query(100)
        assert '"session.id":"*"' in query
        assert '"aws.request.id":"*"' in query
        assert '"status":{"code":"*"' in query
        assert "as session_id" in query
        assert "as request_id" in query
        assert "as status_code" in query

    def test_fetch_traces_returns_populated_correlation_keys(self, svc, fake_logs):
        """End to end through _fetch_traces, not just the pure mapper."""
        fake_logs(_FakeLogsClient(rows=[_representative_span_row()]))
        resp = svc._fetch_traces(days=30, limit=100)
        assert resp.live is True
        assert resp.source == TRACE_SOURCE_INSIGHTS
        assert resp.window_queried is True
        assert resp.total_count == 1
        assert resp.traces[0].session_id == _SESSION_ID
        assert resp.traces[0].request_id == _REQUEST_ID

    def test_regression_no_row_ships_all_three_keys_empty(self, svc, fake_logs):
        """The exact shipped symptom: 43 rows, every session_id null.

        Two spans, one with a session and one without. If the mapper regresses to
        hard-coded Nones this fails, while a test using only the fully-populated row
        would not notice a mapper that drops the field for everyone.
        """
        fake_logs(_FakeLogsClient(rows=[
            _representative_span_row(),
            _representative_span_row(session_id=None, status_code=None),
        ]))
        resp = svc._fetch_traces(days=30, limit=100)
        assert len(resp.traces) == 2
        assert any(t.session_id for t in resp.traces), "no row carries a session id"
        assert all(t.request_id for t in resp.traces), "request_id lost on some row"


# ───────────────────────── Defect 2 ─────────────────────────


class TestActiveInvocationLogGroup:
    """Reads must target the group Bedrock is actually delivering to."""

    def test_default_group_is_the_active_destination(self):
        """Confirmed from the service configuration, not inferred:

        aws bedrock get-model-invocation-logging-configuration --region us-east-1
          -> loggingConfig.cloudWatchConfig.logGroupName = /aws/bedrock/model-invocations
        """
        assert mod._INVOCATION_LOG_GROUP == "/aws/bedrock/model-invocations"

    def test_default_group_agrees_with_the_aggregates_service(self):
        """Two services reading the same records must not name different groups.

        govern_invocations_service is the source of truth for invocation aggregates;
        this service holds the detail list. They drifted once, which is the defect.
        """
        from services.govern_invocations_service import LOG_GROUP

        assert mod._INVOCATION_LOG_GROUP == LOG_GROUP

    def test_legacy_group_is_still_reachable_but_is_not_the_default(self):
        """Not deleted: it holds ~223 MB of genuine pre-2026-08-27 history.

        On a 60-day retention, so it empties itself around 2026-10-26 — reachable by
        name for historical reads, never the default.
        """
        assert mod._INVOCATION_LOG_GROUP_LEGACY == "bedrock-invocation-logging"
        assert mod._INVOCATION_LOG_GROUP_LEGACY != mod._INVOCATION_LOG_GROUP

    def test_fetch_reads_the_active_group(self, svc, fake_logs):
        client = fake_logs(_FakeLogsClient(filter_events=[]))
        result = svc._fetch_model_invocations(hours=24, limit=50)
        assert client.groups_for("filter_log_events") == [mod._INVOCATION_LOG_GROUP]
        assert mod._INVOCATION_LOG_GROUP_LEGACY not in client.groups_for("filter_log_events")
        assert result["log_group"] == mod._INVOCATION_LOG_GROUP

    def test_window_count_query_uses_the_same_group_as_the_detail_list(self, svc, fake_logs):
        """A total counted over a different group than the rows is not that window's total."""
        client = fake_logs(_FakeLogsClient(filter_events=[], count_rows=[]))
        svc._fetch_model_invocations(hours=24, limit=50)
        assert client.groups_for("start_query") == client.groups_for("filter_log_events")

    def test_legacy_group_can_be_read_explicitly(self, svc, fake_logs):
        client = fake_logs(_FakeLogsClient(filter_events=[], count_rows=[]))
        result = svc._fetch_model_invocations(
            hours=24, limit=50, log_group=mod._INVOCATION_LOG_GROUP_LEGACY,
        )
        assert client.groups_for("filter_log_events") == [mod._INVOCATION_LOG_GROUP_LEGACY]
        assert result["log_group"] == mod._INVOCATION_LOG_GROUP_LEGACY
        # A historical read must announce itself, or a stale total reads as current.
        assert "LEGACY" in result["note"]
        assert "60-day retention" in result["note"]

    def test_source_names_the_group_actually_read(self, svc, fake_logs):
        """`source` used to be a hard-coded literal, which is how the stale group hid.

        The response named `bedrock-invocation-logging` whatever it had read, so it
        looked self-consistent and correct while querying a dead group.
        """
        fake_logs(_FakeLogsClient(filter_events=[], count_rows=[]))
        assert svc._fetch_model_invocations(hours=1, limit=1)["source"] == mod._INVOCATION_LOG_GROUP

    def test_missing_group_is_reported_as_unread_not_as_zero(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(filter_error=_client_error("ResourceNotFoundException")))
        result = svc._fetch_model_invocations(hours=24, limit=50)
        assert result["live"] is False
        assert result["source"] == "not-configured"
        assert "not zero invocations" in result["note"]

    def test_shared_spans_group_is_named_once(self, svc, fake_logs):
        """The spans group is a constant so the query and the recency probe cannot drift.

        It is named ONCE across the whole sweep: it has its own leg, and it must not also be
        folded into the per-runtime leg, or its rows would be counted twice.
        """
        client = fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        svc._fetch_traces(days=30, limit=100)
        named = client.groups_for("start_query")
        assert named.count(mod._SPANS_LOG_GROUP) == 1, named
        assert [mod._SPANS_LOG_GROUP] in client.group_sets_for("start_query")


# ───────────────────────── Defect 3 ─────────────────────────


def _ms(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


def _at_ms(dt: datetime) -> str:
    """`dt` as the service will report it: CloudWatch timestamps are MILLISECOND precision.

    Comparing against `dt.isoformat()` would fail on the microseconds the round-trip through
    `lastEventTimestamp` legitimately drops.
    """
    return datetime.fromtimestamp(_ms(dt) / 1000, timezone.utc).isoformat()


class TestEmptyWindowIsNotAMeasuredZero:
    """"Nothing in this window" and "we never found out" are different facts."""

    # The old note, kept verbatim as a tripwire. It was returned for all three states.
    _OLD_NOTE = "No AgentCore traces found in CloudWatch Logs."

    def test_empty_window_with_older_data_says_so(self, svc, fake_logs):
        """The live case: days=7 is empty only because the newest span is ~2026-09-21.

        Measured on the reference account — days=7 -> 0, days=10 -> 41, days=30 -> 43.
        Nothing was wrong except the window, and the response has to say that rather
        than report zero agent activity.
        """
        newest = datetime.now(timezone.utc) - timedelta(days=10)
        fake_logs(_FakeLogsClient(rows=[], newest_event_ms=_ms(newest)))
        resp = svc._fetch_traces(days=7, limit=100)

        assert resp.total_count == 0
        assert resp.live is False, "an empty list must not be badged live"
        assert resp.source == TRACE_SOURCE_EMPTY_WINDOW
        # The query DID complete — that is the fact the old response threw away.
        assert resp.window_queried is True
        assert resp.latest_span_at is not None
        assert resp.note != self._OLD_NOTE
        assert "completed" in resp.note
        assert "PREDATES" in resp.note
        assert "7" in resp.note, "the note must name the window it is talking about"

    def test_incomplete_query_is_not_reported_as_an_empty_window(self, svc, fake_logs):
        """The worst conflation: a query that never finished read as 'no traces found'."""
        fake_logs(_FakeLogsClient(query_status="Failed", rows=[]))
        resp = svc._fetch_traces(days=30, limit=100)

        assert resp.live is False
        assert resp.source == TRACE_SOURCE_QUERY_INCOMPLETE
        assert resp.window_queried is False, "nothing was measured, so nothing was queried"
        assert resp.latest_span_at is None
        assert "NOT a measured zero" in resp.note
        assert "Failed" in resp.note
        assert resp.note != self._OLD_NOTE

    def test_a_timed_out_poll_is_not_an_empty_window(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(query_status="Running", rows=[]))
        resp = svc._fetch_traces(days=30, limit=100)
        assert resp.source == TRACE_SOURCE_QUERY_INCOMPLETE
        assert resp.window_queried is False

    def test_denied_query_is_not_an_empty_window(self, svc, fake_logs):
        """A permission failure is a fact about our IAM, not about the fleet."""
        fake_logs(_FakeLogsClient(start_query_error=_client_error("AccessDeniedException")))
        resp = svc._fetch_traces(days=30, limit=100)

        assert resp.live is False
        assert resp.source == TRACE_SOURCE_UNAVAILABLE
        assert resp.window_queried is False
        assert "AccessDeniedException" in resp.note
        assert "not zero agent activity" in resp.note

    def test_genuinely_empty_log_group_is_distinguished(self, svc, fake_logs):
        """No events at all is a third fact again — and it is actionable."""
        fake_logs(_FakeLogsClient(rows=[], newest_event_ms=None))
        resp = svc._fetch_traces(days=7, limit=100)

        assert resp.source == TRACE_SOURCE_EMPTY_WINDOW
        assert resp.window_queried is True
        assert resp.latest_span_at is None
        assert "no events at all" in resp.note
        assert "Transaction Search" in resp.note

    def test_unestablished_recency_is_admitted_not_assumed(self, svc, fake_logs):
        """If the probe fails we do not know whether data exists outside the window.

        The note has to say so and name the error code, rather than letting an
        unanswered question look like an answered one.
        """
        fake_logs(_FakeLogsClient(
            rows=[], streams_error=_client_error("AccessDeniedException", "DescribeLogStreams"),
        ))
        resp = svc._fetch_traces(days=7, limit=100)

        assert resp.source == TRACE_SOURCE_EMPTY_WINDOW
        assert resp.latest_span_at is None
        assert "not established" in resp.note
        assert "AccessDeniedException" in resp.note

    def test_recent_events_but_no_agent_spans_is_a_measured_absence(self, svc, fake_logs):
        """The one zero that IS about the agents — and it still is not badged live."""
        newest = datetime.now(timezone.utc) - timedelta(hours=1)
        fake_logs(_FakeLogsClient(rows=[], newest_event_ms=_ms(newest)))
        resp = svc._fetch_traces(days=7, limit=100)

        assert resp.source == TRACE_SOURCE_EMPTY_WINDOW
        assert resp.window_queried is True
        assert resp.live is False
        assert "measured absence of agent spans" in resp.note

    def test_the_four_empty_states_do_not_share_a_note(self, svc, fake_logs, monkeypatch):
        """The regression guard: all four used to produce one indistinguishable answer."""
        newest = datetime.now(timezone.utc) - timedelta(days=10)
        cases = [
            _FakeLogsClient(rows=[], newest_event_ms=_ms(newest)),
            _FakeLogsClient(rows=[], newest_event_ms=None),
            _FakeLogsClient(query_status="Failed", rows=[]),
            _FakeLogsClient(start_query_error=_client_error("AccessDeniedException")),
        ]
        notes, sources = [], []
        for client in cases:
            fake_logs(client)
            resp = svc._fetch_traces(days=7, limit=100)
            assert resp.total_count == 0
            notes.append(resp.note)
            sources.append(resp.source)
        assert len(set(notes)) == 4, f"empty states share a note: {notes}"
        # Three distinct sources: two empty-window variants differ by note, not by source.
        assert len(set(sources)) == 3, sources

    def test_rows_present_is_the_only_live_true(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(rows=[_representative_span_row()]))
        resp = svc._fetch_traces(days=30, limit=100)
        assert resp.live is True
        assert resp.window_queried is True
        assert "span(s) in the last 30 day(s)" in resp.note

    def test_window_days_is_echoed_so_a_zero_is_never_contextless(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(rows=[], newest_event_ms=None))
        assert svc._fetch_traces(days=3, limit=10).window_days == 3

    def test_degraded_results_are_not_cached(self, svc, fake_logs):
        """Caching an empty window would freeze it past the point data arrives."""
        fake_logs(_FakeLogsClient(rows=[], newest_event_ms=None))
        first = svc.get_traces(days=29, limit=7)
        assert first.live is False
        fake_logs(_FakeLogsClient(rows=[_representative_span_row()]))
        second = svc.get_traces(days=29, limit=7)
        assert second.live is True, "a degraded answer was cached and served again"


# ───────────────────────── Defect 4 ─────────────────────────


def _invocation_record(**overrides) -> dict:
    """A Bedrock ModelInvocationLog record WITH message content in it.

    The content is `_CONTENT_SENTINEL`, present precisely so the test can prove it does
    not come back out. Shape per the verified schema (schemaType=ModelInvocationLog):
    top-level normalised token counts plus a schema-specific nested `usage`.
    """
    record = {
        "timestamp": "2026-10-01T09:56:31Z",
        "accountId": _FAKE_ACCOUNT,
        "region": "us-east-1",
        "requestId": _REQUEST_ID,
        "operation": "Converse",
        "modelId": (
            f"arn:aws:bedrock:us-east-1:{_FAKE_ACCOUNT}:inference-profile/"
            "us.anthropic.claude-sonnet-4-5-20250929-v1:0"
        ),
        "identity": {
            "arn": f"arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/AgentRole/session-9f3a21"
        },
        "input": {
            "inputTokenCount": 1234,
            "inputBodyJson": {
                "messages": [{"role": "user", "content": [{"text": _CONTENT_SENTINEL}]}],
                "system": [{"text": _CONTENT_SENTINEL}],
            },
        },
        "output": {
            "outputTokenCount": 567,
            "outputBodyJson": {
                "output": {"message": {"content": [{"text": _CONTENT_SENTINEL}]}},
                "stopReason": "end_turn",
                "usage": {"inputTokens": 1234, "outputTokens": 567, "totalTokens": 1801},
                "metrics": {"latencyMs": 2480},
            },
        },
    }
    record.update(overrides)
    return record


def _event(record: dict) -> dict:
    return {"message": json.dumps(record), "timestamp": 1790848591000}


def _content_shaped_keys(payload) -> list[str]:
    """Every key anywhere in `payload` whose name implies message content."""
    found = []
    if isinstance(payload, dict):
        for key, value in payload.items():
            lowered = str(key).lower()
            if key not in _CONTENT_KEY_ALLOWLIST and any(m in lowered for m in _CONTENT_KEY_MARKERS):
                found.append(str(key))
            found.extend(_content_shaped_keys(value))
    elif isinstance(payload, list):
        for item in payload:
            found.extend(_content_shaped_keys(item))
    return found


class TestNoModelContentEverLeavesTheBackend:
    """No prompt or completion text, in any field, by any name.

    Asserted on SHAPE — the sentinel's absence and the absence of content-shaped keys —
    so this file never has to contain a realistic prompt to test against. The records on
    this account carry applicant-shaped content, there is no CloudWatch data protection
    policy on either invocation group or at account scope, and `mask_account_id` (all the
    old code had) only substitutes a 12-digit account id.
    """

    def test_sentinel_content_is_absent_from_the_whole_response(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(filter_events=[_event(_invocation_record())], count_rows=[]))
        result = svc._fetch_model_invocations(hours=24, limit=50)
        assert result["invocations"], "the record must have been parsed, or this proves nothing"
        assert _CONTENT_SENTINEL not in json.dumps(result)

    def test_no_content_shaped_key_exists_anywhere_in_the_response(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(filter_events=[_event(_invocation_record())], count_rows=[]))
        result = svc._fetch_model_invocations(hours=24, limit=50)
        assert _content_shaped_keys(result) == []

    def test_the_removed_fields_are_gone_by_name(self, svc, fake_logs):
        """Named explicitly so a reintroduction under the old key fails loudly."""
        fake_logs(_FakeLogsClient(filter_events=[_event(_invocation_record())], count_rows=[]))
        row = svc._fetch_model_invocations(hours=24, limit=50)["invocations"][0]
        assert "prompt_preview" not in row
        assert "response_preview" not in row

    def test_redaction_is_declared_not_silent(self, svc, fake_logs):
        """A consumer must be able to tell "redacted" from "the model said nothing"."""
        fake_logs(_FakeLogsClient(filter_events=[_event(_invocation_record())], count_rows=[]))
        result = svc._fetch_model_invocations(hours=24, limit=50)
        assert result["content_redacted"] is True
        assert result["invocations"][0]["content_redacted"] is True
        assert "Metadata only" in result["note"]

    def test_the_metadata_that_replaces_it_is_actually_there(self, svc, fake_logs):
        """Removing content must not remove the governance signal with it."""
        fake_logs(_FakeLogsClient(filter_events=[_event(_invocation_record())], count_rows=[]))
        row = svc._fetch_model_invocations(hours=24, limit=50)["invocations"][0]
        assert row["input_tokens"] == 1234
        assert row["output_tokens"] == 567
        assert row["total_tokens"] == 1801
        assert row["latency_ms"] == 2480
        assert row["stop_reason"] == "end_turn"
        assert row["operation"] == "Converse"
        assert row["request_id"] == _REQUEST_ID
        assert row["timestamp"] == "2026-10-01T09:56:31Z"
        assert row["guardrail_intervened"] is False

    def test_model_id_and_caller_are_masked(self, svc, fake_logs):
        """Both embed the 12-digit account id; neither may ship raw."""
        fake_logs(_FakeLogsClient(filter_events=[_event(_invocation_record())], count_rows=[]))
        row = svc._fetch_model_invocations(hours=24, limit=50)["invocations"][0]
        assert _FAKE_ACCOUNT not in json.dumps(row)
        assert "claude-sonnet" in row["model_id"], "masking must not destroy the model name"
        assert not row["caller"].startswith("arn:")

    def test_token_counts_read_the_normalised_top_level_fields(self, svc, fake_logs):
        """A record whose nested `usage` uses the Anthropic spelling still reports tokens.

        The old code read only `usage.inputTokens`, so an Anthropic InvokeModel record
        (`usage.input_tokens`) reported 0 tokens — a fabricated zero that four downstream
        denominators would divide by.
        """
        record = _invocation_record()
        record["output"]["outputBodyJson"]["usage"] = {"input_tokens": 11, "output_tokens": 22}
        record["output"]["outputBodyJson"].pop("stopReason")
        record["output"]["outputBodyJson"]["stop_reason"] = "max_tokens"
        fake_logs(_FakeLogsClient(filter_events=[_event(record)], count_rows=[]))
        row = svc._fetch_model_invocations(hours=24, limit=50)["invocations"][0]
        assert row["input_tokens"] == 1234   # top-level, normalised
        assert row["output_tokens"] == 567
        assert row["stop_reason"] == "max_tokens"

    def test_absent_token_counts_stay_none_rather_than_zero(self, svc, fake_logs):
        record = _invocation_record()
        record["input"].pop("inputTokenCount")
        record["output"].pop("outputTokenCount")
        record["output"]["outputBodyJson"].pop("usage")
        record["output"]["outputBodyJson"].pop("metrics")
        fake_logs(_FakeLogsClient(filter_events=[_event(record)], count_rows=[]))
        row = svc._fetch_model_invocations(hours=24, limit=50)["invocations"][0]
        assert row["input_tokens"] is None
        assert row["output_tokens"] is None
        assert row["total_tokens"] is None
        assert row["latency_ms"] is None

    def test_guardrail_intervention_is_still_detected(self, svc, fake_logs):
        record = _invocation_record()
        record["output"]["outputBodyJson"]["stopReason"] = "guardrail_intervened"
        fake_logs(_FakeLogsClient(filter_events=[_event(record)], count_rows=[]))
        row = svc._fetch_model_invocations(hours=24, limit=50)["invocations"][0]
        assert row["guardrail_intervened"] is True

    def test_content_in_an_unexpected_place_still_does_not_escape(self, svc, fake_logs):
        """A record shaped differently must not open a path for content.

        The emission is an allowlist of metadata keys, not a denylist of content keys, so
        content arriving somewhere new has nowhere to land. This asserts that property
        rather than the shape of any one record.
        """
        record = _invocation_record()
        record["input"]["inputBodyJson"]["prompt"] = _CONTENT_SENTINEL
        record["output"]["outputBodyJson"]["completion"] = _CONTENT_SENTINEL
        record["output"]["outputBodyJson"]["generated_text"] = _CONTENT_SENTINEL
        record["errorMessage"] = _CONTENT_SENTINEL
        fake_logs(_FakeLogsClient(filter_events=[_event(record)], count_rows=[]))
        result = svc._fetch_model_invocations(hours=24, limit=50)
        assert _CONTENT_SENTINEL not in json.dumps(result)
        assert _content_shaped_keys(result) == []

    def test_a_malformed_record_is_skipped_without_leaking_it(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(
            filter_events=[{"message": "{not json" + _CONTENT_SENTINEL}], count_rows=[],
        ))
        result = svc._fetch_model_invocations(hours=24, limit=50)
        assert result["invocations"] == []
        assert _CONTENT_SENTINEL not in json.dumps(result)

    def test_error_notes_carry_a_code_not_an_exception_string(self, svc, fake_logs):
        """An exception message is free text; only the contractual code is forwarded."""
        fake_logs(_FakeLogsClient(
            filter_error=ClientError(
                {"Error": {"Code": "ThrottlingException", "Message": _CONTENT_SENTINEL}},
                "FilterLogEvents",
            ),
        ))
        result = svc._fetch_model_invocations(hours=24, limit=50)
        assert result["live"] is False
        assert "ThrottlingException" in result["note"]
        assert _CONTENT_SENTINEL not in json.dumps(result)

    def test_traces_responses_are_content_free_too(self, svc, fake_logs):
        """The other CloudWatch-backed path: spans carry a status message as well."""
        fake_logs(_FakeLogsClient(rows=[_representative_span_row(status_code="ERROR")]))
        resp = svc._fetch_traces(days=30, limit=100)
        assert _content_shaped_keys(resp.model_dump()) == []

    def test_the_coverage_disclosure_is_content_free_too(self, svc, fake_logs):
        """New fields, same rule — and log-group names must not smuggle an account id."""
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=30, limit=100)
        payload = resp.model_dump()
        assert _content_shaped_keys(payload) == []
        assert _FAKE_ACCOUNT not in json.dumps(payload)


# ───────────────────────── Defect 5 ─────────────────────────


class TestSpanSweepCoversBothGroupKinds:
    """Spans live in TWO kinds of log group; reading one and reporting a total is the defect.

    Every count in this class comes from a live read of the reference account on 2026-10-01
    (us-east-1): 32 per-runtime groups exist, the shared group holds 43 spans over 30 days,
    the per-runtime groups hold 55 more that the shared group does not hold at all, and the
    probe runtime's trace is 5 spans deep with a parent on every one.
    """

    def test_both_group_kinds_are_queried(self, svc, fake_logs):
        """The whole defect in one assertion: two legs, not one."""
        groups = [_per_runtime_group("alpha"), _per_runtime_group("beta")]
        client = fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            log_groups=groups,
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        svc._fetch_traces(days=30, limit=100)

        sets = client.group_sets_for("start_query")
        assert len(sets) == 2, f"expected one query per group kind, got {sets}"
        assert [mod._SPANS_LOG_GROUP] in sets
        assert sorted(groups) in [sorted(s) for s in sets]

    def test_the_two_kinds_are_separate_queries_not_one_merged_query(self, svc, fake_logs):
        """Merged, one group's denial would take the readable half down with it.

        That is the only reason this costs two StartQuery calls instead of one, so it is
        asserted structurally rather than left to the comment.
        """
        client = fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            log_groups=[_per_runtime_group("alpha")],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        svc._fetch_traces(days=30, limit=100)
        for group_set in client.group_sets_for("start_query"):
            assert not (
                mod._SPANS_LOG_GROUP in group_set and len(group_set) > 1
            ), f"shared and per-runtime groups merged into one query: {group_set}"

    def test_per_runtime_groups_are_discovered_not_hardcoded(self, svc, fake_logs):
        """DescribeLogGroups under the AgentCore prefix — a hardcoded list goes stale."""
        client = fake_logs(_FakeLogsClient(
            rows=[], newest_event_ms=None,
            log_groups=[_per_runtime_group("alpha")],
            per_runtime=_LegScript(rows=[]),
        ))
        svc._fetch_traces(days=30, limit=100)
        discovery = [kw for name, kw in client.calls if name == "describe_log_groups"]
        assert discovery, "no DescribeLogGroups call was made"
        assert discovery[0]["logGroupNamePrefix"] == mod._AGENTCORE_SPAN_GROUP_PREFIX
        assert mod._AGENTCORE_SPAN_GROUP_PREFIX == "/aws/bedrock-agentcore/runtimes/"

    def test_a_newly_created_runtime_group_is_picked_up(self, svc, fake_logs):
        """The point of discovery: the set changes whenever a runtime is created."""
        client = fake_logs(_FakeLogsClient(
            rows=[], newest_event_ms=None,
            log_groups=[_per_runtime_group("brand_new")],
            per_runtime=_LegScript(rows=[]),
        ))
        svc._fetch_traces(days=30, limit=100)
        assert _per_runtime_group("brand_new") in client.groups_for("start_query")

    def test_discovery_is_cached_rather_than_repeated_per_request(self, svc, fake_logs):
        """Through ttl_cache, so a dashboard reload does not re-enumerate the fleet."""
        client = fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            log_groups=[_per_runtime_group("alpha")],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        svc.get_traces(days=11, limit=13)
        svc.get_traces(days=12, limit=14)   # different cache key for the traces themselves
        assert client.count_of("describe_log_groups") == 1, (
            "log-group discovery ran once per request instead of being cached"
        )

    def test_the_discovery_cache_key_carries_every_parameter(self):
        """Region, prefix and group cap all change the answer, so all three are in the key."""
        a = GovernAgentCoreService(region="us-east-1")
        b = GovernAgentCoreService(region="eu-west-1")
        assert a.region != b.region
        # The key is built in _span_log_groups; assert on its shape rather than re-deriving.
        import inspect

        source = inspect.getsource(mod.GovernAgentCoreService._span_log_groups)
        assert "{self.region}" in source
        assert "_AGENTCORE_SPAN_GROUP_PREFIX" in source
        assert "_INSIGHTS_MAX_LOG_GROUPS" in source

    def test_a_cache_hit_cannot_be_mutated_in_place(self, svc, fake_logs):
        """ttl_cache returns the object it holds; this one has no mutable surface.

        The IMMUTABILITY CONTRACT in core/ttl_cache is satisfied structurally rather than by
        remembering not to touch it: frozen dataclass, tuple of names.
        """
        import dataclasses

        fake_logs(_FakeLogsClient(log_groups=[_per_runtime_group("alpha")]))

        found = svc._span_log_groups(mod.aws_clients.client("logs", "us-east-1"))
        assert isinstance(found.groups, tuple)
        assert dataclasses.fields(found)  # it IS a dataclass
        with pytest.raises(dataclasses.FrozenInstanceError):
            found.live = False

    # ── the per-query group limit ──

    def test_group_limit_is_the_documented_aws_limit(self):
        """50, from the StartQuery contract — not a guess and not a remembered number.

        API_StartQuery: logGroupNames and logGroupIdentifiers are each documented as "You
        can include up to 50 log groups".
        """
        assert mod._INSIGHTS_MAX_LOG_GROUPS == 50

    def test_sweep_over_the_group_limit_is_capped_at_the_limit(self, svc, fake_logs):
        groups = [_per_runtime_group(f"rt{i:03d}") for i in range(60)]
        client = fake_logs(_FakeLogsClient(
            rows=[], log_groups=groups, per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        svc._fetch_traces(days=30, limit=100)
        per_runtime_set = next(
            s for s in client.group_sets_for("start_query") if s != [mod._SPANS_LOG_GROUP]
        )
        assert len(per_runtime_set) == mod._INSIGHTS_MAX_LOG_GROUPS

    def test_truncation_is_disclosed_rather_than_silently_capped(self, svc, fake_logs):
        """A capped sweep that reads as complete is the defect this module exists to stop."""
        groups = [_per_runtime_group(f"rt{i:03d}") for i in range(60)]
        fake_logs(_FakeLogsClient(
            rows=[], log_groups=groups, per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=30, limit=100)

        assert resp.coverage is not None
        assert resp.coverage.groups_skipped == 10
        assert resp.coverage.complete is False
        assert resp.source == TRACE_SOURCE_INSIGHTS_PARTIAL, (
            "a truncated sweep reported itself as a complete one"
        )
        assert "10 per-runtime span group(s) that EXIST were not queried" in resp.note
        assert "floor, not a total" in resp.note
        assert str(mod._INSIGHTS_MAX_LOG_GROUPS) in resp.note

    def test_a_sweep_inside_the_limit_carries_no_truncation_caveat(self, svc, fake_logs):
        """A reflexive caveat is unfalsifiable; an exact sweep must say it is exact."""
        groups = [_per_runtime_group(f"rt{i:03d}") for i in range(32)]
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()], log_groups=groups,
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=30, limit=100)
        assert resp.coverage.groups_skipped == 0
        assert resp.coverage.complete is True
        assert resp.source == TRACE_SOURCE_INSIGHTS
        assert "were not queried" not in resp.note
        assert "Every span log group that exists was queried and read." in resp.note

    def test_an_unfinished_discovery_walk_makes_even_the_group_count_a_floor(
        self, svc, fake_logs
    ):
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            log_groups=[_per_runtime_group("alpha")],
            discovery_truncated=True,
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=30, limit=100)
        assert resp.coverage.complete is False
        assert resp.source == TRACE_SOURCE_INSIGHTS_PARTIAL
        assert "DescribeLogGroups could not be walked to the end" in resp.note

    # ── denied and absent are not "no spans" ──

    def test_denied_group_is_not_reported_as_no_spans(self, svc, fake_logs):
        """The shared group is refused; the per-runtime groups answer with real spans.

        Rows DID come back, so this is live — but it is not the same answer as a sweep that
        read everything, and the response has to be able to say which one it is.
        """
        fake_logs(_FakeLogsClient(
            start_query_error=_client_error("AccessDeniedException", "StartQuery"),
            log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(i) for i in range(5)]),
        ))
        resp = svc._fetch_traces(days=1, limit=100)

        assert resp.live is True
        assert resp.source == TRACE_SOURCE_INSIGHTS_PARTIAL
        assert resp.total_count == 5
        assert resp.coverage.complete is False

        shared = next(l for l in resp.coverage.legs if l.kind == SPAN_GROUPS_SHARED)
        assert shared.status == SPAN_GROUPS_DENIED
        assert shared.error_code == "AccessDeniedException"
        assert shared.spans_found is None, (
            "a denied group reported a measured zero; denied and empty are different facts"
        )
        assert "AccessDeniedException" in resp.note
        assert "a fact about our IAM" in resp.note

    def test_denied_group_with_no_rows_is_not_an_empty_window(self, svc, fake_logs):
        """The dangerous half: a zero from a half-swept estate is NOT a measured zero."""
        fake_logs(_FakeLogsClient(
            start_query_error=_client_error("AccessDeniedException", "StartQuery"),
            log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[]),
            newest_event_ms=None,
        ))
        resp = svc._fetch_traces(days=7, limit=100)

        assert resp.total_count == 0
        assert resp.live is False
        assert resp.source == TRACE_SOURCE_PARTIAL_COVERAGE
        assert resp.source != TRACE_SOURCE_EMPTY_WINDOW
        assert resp.window_queried is False, (
            "a partial sweep claimed the window was queried, making its zero look measured"
        )
        assert resp.coverage.complete is False
        assert "AccessDeniedException" in resp.note

    def test_absent_group_is_distinguished_from_a_denied_one(self, svc, fake_logs):
        """Two different fixes: create/enable the group, versus grant the permission."""
        fake_logs(_FakeLogsClient(
            start_query_error=_client_error("ResourceNotFoundException", "StartQuery"),
            log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=1, limit=100)

        shared = next(l for l in resp.coverage.legs if l.kind == SPAN_GROUPS_SHARED)
        assert shared.status == SPAN_GROUPS_ABSENT
        assert shared.spans_found is None
        assert "does not exist" in resp.note
        assert "Absent is not empty" in resp.note

    def test_an_incomplete_leg_is_not_a_zero_for_that_leg(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(
            query_status="Timeout",
            log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=1, limit=100)

        shared = next(l for l in resp.coverage.legs if l.kind == SPAN_GROUPS_SHARED)
        assert shared.status == SPAN_GROUPS_INCOMPLETE
        assert shared.error_code == "Timeout"
        assert shared.spans_found is None
        assert resp.source == TRACE_SOURCE_INSIGHTS_PARTIAL
        assert "did not complete" in resp.note

    def test_failed_discovery_is_not_a_complete_sweep(self, svc, fake_logs):
        """Discovery denied means the per-runtime group SET is unknown, not empty.

        `groups_discovered` stays None rather than 0 — a discovery that was refused did not
        find out that zero groups exist.
        """
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            discovery_error=_client_error("AccessDeniedException", "DescribeLogGroups"),
        ))
        resp = svc._fetch_traces(days=30, limit=100)

        per_runtime = next(
            l for l in resp.coverage.legs if l.kind == SPAN_GROUPS_PER_RUNTIME
        )
        assert per_runtime.status == SPAN_GROUPS_NOT_DISCOVERED
        assert per_runtime.groups_discovered is None
        assert per_runtime.groups_queried == 0
        assert per_runtime.spans_found is None
        assert resp.coverage.complete is False
        assert resp.source == TRACE_SOURCE_INSIGHTS_PARTIAL
        assert "could not be discovered" in resp.note
        assert "UNKNOWN, not measured" in resp.note
        # The contractual code, not a stringified exception.
        assert per_runtime.error_code == "AccessDeniedException"

    def test_failed_discovery_is_not_cached(self, svc, fake_logs):
        """Caching it would pin the sweep to a half-known estate past the fix."""
        client = fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            discovery_error=_client_error("AccessDeniedException", "DescribeLogGroups"),
        ))
        svc._fetch_traces(days=30, limit=100)
        svc._fetch_traces(days=30, limit=100)
        assert client.count_of("describe_log_groups") == 2

    def test_no_per_runtime_groups_is_not_a_coverage_gap(self, svc, fake_logs):
        """Discovery succeeded and found none: that IS complete coverage of what exists."""
        fake_logs(_FakeLogsClient(rows=[_representative_span_row()], log_groups=[]))
        resp = svc._fetch_traces(days=30, limit=100)

        per_runtime = next(
            l for l in resp.coverage.legs if l.kind == SPAN_GROUPS_PER_RUNTIME
        )
        assert per_runtime.status == SPAN_GROUPS_NONE_TO_READ
        assert per_runtime.groups_discovered == 0
        assert per_runtime.spans_found is None
        assert resp.coverage.complete is True
        assert resp.source == TRACE_SOURCE_INSIGHTS

    # ── the probe runtime's trace, which the old query could not see ──

    def test_the_probe_trace_surfaces_with_its_full_hierarchy(self, svc, fake_logs):
        """Verified live: 5 spans, one traceId, a parentSpanId on every one.

        This trace exists ONLY in the runtime's own log group. Under the old
        shared-group-only query the response was zero rows.
        """
        fake_logs(_FakeLogsClient(
            rows=[], log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(i) for i in range(5)]),
        ))
        resp = svc._fetch_traces(days=1, limit=100)

        assert resp.live is True
        assert resp.total_count == 5
        assert {t.trace_id for t in resp.traces} == {_PROBE_TRACE_ID}
        assert all(t.parent_span_id for t in resp.traces), "a parent was dropped"
        by_span = {t.span_id: t for t in resp.traces}
        # The exact hierarchy read off the live group.
        assert by_span["4198b3c6e310a5aa"].parent_span_id == "f23596233ac6f6cc"
        assert by_span["b636c8ffec870fb1"].parent_span_id == "4198b3c6e310a5aa"
        assert by_span["61e7d8c0ded4ab21"].parent_span_id == "4198b3c6e310a5aa"
        assert by_span["ce3ef0dd59ec90a0"].parent_span_id == "61e7d8c0ded4ab21"
        assert by_span["f23596233ac6f6cc"].operation_name == "POST /invocations"
        assert by_span["b636c8ffec870fb1"].operation_name == "chat us.amazon.nova-pro-v1:0"
        assert by_span["b636c8ffec870fb1"].span_kind == "CLIENT"
        # UNSET on every probe span: no fabricated failures.
        assert all(t.error_type is None for t in resp.traces)

    def test_a_root_span_reports_no_parent_rather_than_an_empty_one(self, svc, fake_logs):
        """None means ROOT, a fact about the span. "" would join every root to every root."""
        fake_logs(_FakeLogsClient(rows=[_representative_span_row()]))
        resp = svc._fetch_traces(days=30, limit=100)
        assert resp.traces[0].parent_span_id is None

    def test_row_provenance_names_the_group_without_the_account_id(self, svc, fake_logs):
        """`@log` is `<account id>:<group>`; the account half is DISCARDED, not masked."""
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()], log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=30, limit=100)

        groups = {t.log_group for t in resp.traces}
        assert groups == {mod._SPANS_LOG_GROUP, _PROBE_GROUP}
        assert _FAKE_ACCOUNT not in json.dumps([t.log_group for t in resp.traces])
        assert all("*" not in (t.log_group or "") for t in resp.traces)

    def test_the_note_says_how_many_rows_came_from_which_kind(self, svc, fake_logs):
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()], log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(i) for i in range(5)]),
        ))
        resp = svc._fetch_traces(days=30, limit=100)
        assert "5 came from per-runtime group(s)" in resp.note
        assert f"1 from {mod._SPANS_LOG_GROUP}" in resp.note

    def test_rows_are_merged_newest_first_across_both_legs(self, svc, fake_logs):
        """Each leg sorts only its own rows, so `limit` would otherwise keep the wrong ones."""
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],            # 2026-09-21
            log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),  # 2026-10-01
        ))
        resp = svc._fetch_traces(days=30, limit=100)
        assert [t.timestamp for t in resp.traces] == sorted(
            [t.timestamp for t in resp.traces], reverse=True
        )
        assert resp.traces[0].log_group == _PROBE_GROUP

    def test_a_leg_at_the_row_limit_is_disclosed_as_a_floor(self, svc, fake_logs):
        """`limit` applies per leg inside the query, so a full leg was cut off by it."""
        fake_logs(_FakeLogsClient(
            rows=[], log_groups=[_PROBE_GROUP],
            per_runtime=_LegScript(rows=[_probe_span_row(i) for i in range(3)]),
        ))
        resp = svc._fetch_traces(days=1, limit=3)
        assert "floor" in resp.note
        assert "raise `limit`" in resp.note

    # ── the query itself ──

    def test_query_gates_on_trace_id_and_span_kind(self, svc):
        """Without the gate the per-runtime groups ship application logs as traces."""
        query = svc._trace_query(100)
        assert 'ispresent(trace_id) and trace_id != "" and ispresent(span_kind)' in query

    def test_query_parses_the_span_name_not_the_instrumentation_scope_name(self, svc):
        """The glob bound to `scope.name`; only a quote-bounded regex can reach the span's.

        Measured live: `'"name":"*"'` returned `opentelemetry.instrumentation.starlette` for
        a span actually named `POST /invocations`.
        """
        query = svc._trace_query(100)
        assert '"name":"(?<operation_name>[^"]*)","kind":"(?<span_kind>[^"]*)"' in query
        assert "'\"name\":\"*\"' as operation_name" not in query

    def test_query_parses_the_parent_span_id(self, svc):
        query = svc._trace_query(100)
        assert '"parentSpanId":"*"' in query
        assert "as parent_span_id" in query

    def test_query_selects_the_originating_log_group(self, svc):
        query = svc._trace_query(100)
        assert "@log" in query

    def test_application_log_record_is_never_mapped_as_a_trace(self):
        """73 rows matched on the probe runtime over one day; 5 were spans.

        The log record repeats the span's traceId and spanId, so an id check alone does not
        reject it. The absence of a span `kind` does.
        """
        assert map_insights_span_row(_application_log_row()) is None

    def test_a_row_with_only_a_service_name_is_not_a_trace(self):
        """The old guard accepted this, which is how 73 non-spans became 73 traces."""
        row = _insights_row(**{
            "@timestamp": "2026-10-01 18:45:20.898",
            "service_name": f"{_PROBE_RUNTIME}.DEFAULT",
        })
        assert map_insights_span_row(row) is None

    def test_application_log_records_do_not_inflate_the_sweep(self, svc, fake_logs):
        """End to end: a leg returning mostly log records reports only the spans."""
        rows = [_probe_span_row(i) for i in range(5)] + [_application_log_row()] * 68
        fake_logs(_FakeLogsClient(
            rows=[], log_groups=[_PROBE_GROUP], per_runtime=_LegScript(rows=rows),
        ))
        resp = svc._fetch_traces(days=1, limit=100)
        assert resp.total_count == 5, "application log records were counted as spans"
        assert all(t.trace_id for t in resp.traces)
        assert all(t.span_kind for t in resp.traces)

    # ── the recency probe, now across groups ──

    def test_recency_probe_covers_every_group_that_was_read(self, svc, fake_logs):
        """A maximum over one group published as the fleet's newest event is a fabrication."""
        groups = [_per_runtime_group("alpha"), _per_runtime_group("beta")]
        newest = datetime.now(timezone.utc) - timedelta(days=10)
        older = datetime.now(timezone.utc) - timedelta(days=20)
        client = fake_logs(_FakeLogsClient(
            rows=[], log_groups=groups, per_runtime=_LegScript(rows=[]),
            newest_event_by_group={
                mod._SPANS_LOG_GROUP: _ms(older),
                groups[0]: _ms(newest),
                groups[1]: _ms(older),
            },
        ))
        resp = svc._fetch_traces(days=7, limit=100)

        probed = client.groups_for("describe_log_streams")
        assert set(probed) == {mod._SPANS_LOG_GROUP, *groups}
        # The MAXIMUM, not whichever group answered first.
        assert resp.latest_span_at == _at_ms(newest)
        assert resp.source == TRACE_SOURCE_EMPTY_WINDOW
        assert "PREDATES" in resp.note

    def test_an_unread_leg_is_not_recency_probed(self, svc, fake_logs):
        """Probing a group the query could not read would invite a conclusion about it."""
        client = fake_logs(_FakeLogsClient(
            start_query_error=_client_error("AccessDeniedException", "StartQuery"),
            log_groups=[_PROBE_GROUP], per_runtime=_LegScript(rows=[]),
            newest_event_ms=None,
        ))
        svc._fetch_traces(days=7, limit=100)
        assert client.groups_for("describe_log_streams") == [_PROBE_GROUP]

    def test_a_partially_probed_recency_answer_is_called_a_floor(self, svc, fake_logs):
        """One probe failing makes the maximum a floor, and PREDATES would mislead."""
        groups = [_per_runtime_group("alpha"), _per_runtime_group("beta")]
        older = datetime.now(timezone.utc) - timedelta(days=20)
        fake_logs(_FakeLogsClient(
            rows=[], log_groups=groups, per_runtime=_LegScript(rows=[]),
            newest_event_by_group={mod._SPANS_LOG_GROUP: _ms(older), groups[0]: _ms(older)},
            streams_errors={groups[1]: _client_error("ThrottlingException", "DescribeLogStreams")},
        ))
        resp = svc._fetch_traces(days=7, limit=100)

        assert resp.latest_span_at == _at_ms(older)
        assert "timestamp is a floor" in resp.note
        assert "ThrottlingException" in resp.note
        assert "2 of 3 group(s)" in resp.note

    # ── the original four states, with per-runtime groups in play ──

    def test_the_four_state_semantics_hold_with_per_runtime_groups_present(
        self, svc, fake_logs
    ):
        """Defect 3's contract must survive the sweep becoming multi-group."""
        groups = [_per_runtime_group("alpha")]
        newest = datetime.now(timezone.utc) - timedelta(days=10)
        cases = {
            TRACE_SOURCE_INSIGHTS: _FakeLogsClient(
                rows=[_representative_span_row()], log_groups=groups,
                per_runtime=_LegScript(rows=[_probe_span_row(0)]),
            ),
            TRACE_SOURCE_EMPTY_WINDOW: _FakeLogsClient(
                rows=[], log_groups=groups, per_runtime=_LegScript(rows=[]),
                newest_event_ms=_ms(newest),
            ),
            TRACE_SOURCE_QUERY_INCOMPLETE: _FakeLogsClient(
                query_status="Failed", rows=[], log_groups=groups,
                per_runtime=_LegScript(status="Failed", rows=[]),
            ),
            TRACE_SOURCE_UNAVAILABLE: _FakeLogsClient(
                start_query_error=_client_error("AccessDeniedException", "StartQuery"),
                log_groups=groups,
                per_runtime=_LegScript(
                    start_error=_client_error("AccessDeniedException", "StartQuery")
                ),
            ),
        }
        expectations = {
            TRACE_SOURCE_INSIGHTS: (True, True),
            TRACE_SOURCE_EMPTY_WINDOW: (False, True),
            TRACE_SOURCE_QUERY_INCOMPLETE: (False, False),
            TRACE_SOURCE_UNAVAILABLE: (False, False),
        }
        for expected_source, client in cases.items():
            fake_logs(client)
            resp = svc._fetch_traces(days=7, limit=100)
            assert resp.source == expected_source, resp.note
            live, queried = expectations[expected_source]
            assert resp.live is live, expected_source
            assert resp.window_queried is queried, expected_source

    def test_every_coverage_state_carries_a_distinct_note(self, svc, fake_logs):
        """Six states now, and an auditor must be able to tell them apart from the prose."""
        groups = [_per_runtime_group("alpha")]
        many = [_per_runtime_group(f"rt{i:03d}") for i in range(60)]
        newest = datetime.now(timezone.utc) - timedelta(days=10)
        cases = [
            # complete, rows
            _FakeLogsClient(rows=[_representative_span_row()], log_groups=groups,
                            per_runtime=_LegScript(rows=[_probe_span_row(0)])),
            # complete, empty
            _FakeLogsClient(rows=[], log_groups=groups, per_runtime=_LegScript(rows=[]),
                            newest_event_ms=_ms(newest)),
            # partial by truncation, rows
            _FakeLogsClient(rows=[], log_groups=many,
                            per_runtime=_LegScript(rows=[_probe_span_row(0)])),
            # partial by denial, rows
            _FakeLogsClient(start_query_error=_client_error("AccessDeniedException"),
                            log_groups=groups,
                            per_runtime=_LegScript(rows=[_probe_span_row(0)])),
            # partial by denial, empty
            _FakeLogsClient(start_query_error=_client_error("AccessDeniedException"),
                            log_groups=groups, per_runtime=_LegScript(rows=[]),
                            newest_event_ms=None),
            # nothing read at all
            _FakeLogsClient(query_status="Failed", rows=[], log_groups=groups,
                            per_runtime=_LegScript(status="Failed", rows=[])),
        ]
        notes = []
        for client in cases:
            fake_logs(client)
            notes.append(svc._fetch_traces(days=7, limit=100).note)
        assert len(set(notes)) == len(cases), f"coverage states share a note: {notes}"

    def test_the_coverage_note_always_says_what_was_swept(self, svc, fake_logs):
        """Loud on failure and silent on success is how the old defect stayed invisible."""
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()],
            log_groups=[_per_runtime_group("alpha"), _per_runtime_group("beta")],
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=30, limit=100)
        assert "Swept 3 span log group(s)" in resp.note
        assert mod._SPANS_LOG_GROUP in resp.note
        assert mod._AGENTCORE_SPAN_GROUP_PREFIX in resp.note
        assert "2 per-runtime group(s)" in resp.note

    def test_the_coverage_note_never_lists_individual_runtime_groups(self, svc, fake_logs):
        """Counted, not listed: 50 names in a note is not a disclosure, it is a wall."""
        groups = [_per_runtime_group(f"rt{i:03d}") for i in range(40)]
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()], log_groups=groups,
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        resp = svc._fetch_traces(days=30, limit=100)
        assert "rt000" not in resp.note
        assert "rt039" not in resp.note
        assert len(resp.note) < 1200

    def test_coverage_totals_add_up_across_the_legs(self, svc, fake_logs):
        groups = [_per_runtime_group(f"rt{i:03d}") for i in range(60)]
        fake_logs(_FakeLogsClient(
            rows=[_representative_span_row()], log_groups=groups,
            per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        cov = svc._fetch_traces(days=30, limit=100).coverage
        assert cov.groups_queried == sum(l.groups_queried for l in cov.legs)
        assert cov.groups_skipped == sum(l.groups_skipped for l in cov.legs)
        assert cov.groups_queried == 1 + mod._INSIGHTS_MAX_LOG_GROUPS
        assert cov.group_limit == mod._INSIGHTS_MAX_LOG_GROUPS

    def test_spans_found_is_a_measurement_only_on_a_read_leg(self, svc, fake_logs):
        """0 under any other status is the fabricated zero this whole file is about."""
        fake_logs(_FakeLogsClient(
            start_query_error=_client_error("AccessDeniedException"),
            log_groups=[_PROBE_GROUP], per_runtime=_LegScript(rows=[_probe_span_row(0)]),
        ))
        cov = svc._fetch_traces(days=1, limit=100).coverage
        for leg in cov.legs:
            if leg.status == SPAN_GROUPS_READ:
                assert leg.spans_found is not None
            else:
                assert leg.spans_found is None, (
                    f"{leg.kind} reported spans_found={leg.spans_found} under "
                    f"status={leg.status}"
                )

    def test_coverage_is_none_only_when_it_was_not_computed(self, svc, fake_logs, monkeypatch):
        """None must not be readable as "coverage was fine"."""
        def _boom(*_a, **_k):
            raise ValueError("planning blew up")

        fake_logs(_FakeLogsClient(rows=[_representative_span_row()]))
        monkeypatch.setattr(mod.GovernAgentCoreService, "_plan_span_legs", _boom)
        resp = svc._fetch_traces(days=7, limit=100)
        assert resp.coverage is None
        assert resp.live is False
        assert resp.source == TRACE_SOURCE_UNAVAILABLE


class TestToolRungAndTokenAttribution:
    """The tool and token rungs: `execute_tool <name>` and `gen_ai.usage.*`.

    Both arrive on spans the reader already fetched and were silently discarded before
    2026-10-30. Shapes here are taken from live fleet spans measured that day (113 spans
    over 9 runtimes, 22 distinct tool spans, 43 carrying token counts).

    The boundary every test below has to cross is **0 vs None**. A span that reported no
    token count and a model call that genuinely consumed zero tokens are different facts,
    and `int(x or 0)` collapses them into the second one — which then sums into a total
    that looks measured. Testing only the "absent" side would leave that collapse passing.
    """

    # ── _span_tool_name: the prefix branch, crossed in both directions ──

    @pytest.mark.parametrize(
        "operation_name,expected",
        [
            ("execute_tool check_kms_encryption", "check_kms_encryption"),
            ("execute_tool get_platform_compliance_status", "get_platform_compliance_status"),
            # Trailing/leading whitespace inside the name is stripped, because the name is
            # used as a grouping key and " x" and "x" must not be two tools.
            ("execute_tool   spaced_out  ", "spaced_out"),
            # A bare prefix names no tool. None, never "": an empty string would group every
            # unnamed tool span under one fictitious tool.
            ("execute_tool", None),
            ("execute_tool ", None),
            ("execute_tool    ", None),
            # Model and framework spans are not tool executions.
            ("chat us.amazon.nova-pro-v1:0", None),
            ("chat", None),
            ("invoke_agent Strands Agents", None),
            ("execute_event_loop_cycle", None),
            ("POST /invocations", None),
            ("AgentCore.Runtime.Invoke", None),
            # The double-count guard. These are ADOT botocore spans sitting one level BELOW
            # an execute_tool span - they are what the tool DID, not the tool. Calling them
            # tools would report one invocation as two and put an AWS API name in a field
            # meant to hold a name the agent declared.
            ("Bedrock Agent Runtime.Retrieve", None),
            ("KMS.ListKeys", None),
            ("SecurityHub.GetFindings", None),
            ("CloudTrail.LookupEvents", None),
            # Not a prefix match: the marker has to start the string.
            ("wrapped execute_tool inner", None),
            ("", None),
            (None, None),
        ],
    )
    def test_span_tool_name_recognises_exactly_the_framework_prefix(self, operation_name, expected):
        assert mod._span_tool_name(operation_name) == expected

    def test_tool_span_maps_tool_name_and_keeps_the_operation_name_intact(self):
        """`tool_name` is additive. The raw span name stays readable verbatim."""
        trace = map_insights_span_row(
            _representative_span_row(
                operation_name="execute_tool check_guardduty_findings", span_kind="INTERNAL"
            )
        )
        assert trace is not None
        assert trace.tool_name == "check_guardduty_findings"
        assert trace.operation_name == "execute_tool check_guardduty_findings"

    def test_row_log_group_handles_an_absent_and_a_colonless_value(self):
        """The two branches of `_row_log_group` that the span fixtures never reach.

        Added after coverage flagged the absent-`@log` return as unexecuted. Both branches
        are behavioural promises in that function's docstring: an absent value yields None
        rather than "", and a value with no colon is passed through rather than emptied by
        `rpartition`, which returns ('', '', whole) when the separator is missing.
        """
        assert mod._row_log_group({}) is None
        assert mod._row_log_group({"@log": None}) is None
        assert mod._row_log_group({"@log": "   "}) is None
        # No colon: passed through whole, not silently emptied.
        assert mod._row_log_group({"@log": "aws/spans"}) == "aws/spans"
        # With an account id: the account half is DISCARDED, not masked.
        assert mod._row_log_group({"@log": "123456789012:aws/spans"}) == "aws/spans"

    def test_aws_sdk_child_of_a_tool_is_not_itself_counted_as_a_tool(self):
        """The span that would double-count a tool invocation if the prefix were loosened."""
        trace = map_insights_span_row(
            _representative_span_row(operation_name="KMS.ListKeys", span_kind="CLIENT")
        )
        assert trace is not None
        assert trace.tool_name is None

    # ── tokens: absent is None, reported-zero is 0 ──

    def test_token_counts_and_model_are_mapped_off_a_model_span(self):
        trace = map_insights_span_row(
            _representative_span_row(
                operation_name="chat us.amazon.nova-pro-v1:0",
                span_kind="CLIENT",
                input_tokens="1467",
                output_tokens="474",
                request_model="us.amazon.nova-pro-v1:0",
            )
        )
        assert trace is not None
        assert trace.input_tokens == 1467
        assert trace.output_tokens == 474
        assert trace.request_model == "us.amazon.nova-pro-v1:0"

    def test_a_span_that_reported_no_tokens_is_none_and_not_zero(self):
        """`is None`, not `== 0` - and asserted with `is`, because `0 == None` is False but
        `assert not trace.input_tokens` would pass for both and prove nothing."""
        trace = map_insights_span_row(
            _representative_span_row(
                operation_name="execute_event_loop_cycle",
                span_kind="INTERNAL",
                input_tokens=None,
                output_tokens=None,
                request_model=None,
            )
        )
        assert trace is not None
        assert trace.input_tokens is None
        assert trace.output_tokens is None
        assert trace.request_model is None

    def test_a_span_that_reported_zero_tokens_is_zero_and_not_none(self):
        """The other side of the boundary, and the one a `x or 0` / `x or None` slip breaks.

        Without this case, collapsing absent-to-0 would still pass the test above's sibling
        and the whole distinction would be unguarded in one direction.
        """
        trace = map_insights_span_row(
            _representative_span_row(
                operation_name="chat us.amazon.nova-pro-v1:0",
                span_kind="CLIENT",
                input_tokens="0",
                output_tokens="0",
            )
        )
        assert trace is not None
        assert trace.input_tokens == 0
        assert trace.input_tokens is not None
        assert trace.output_tokens == 0
        assert trace.output_tokens is not None

    def test_an_unparseable_token_value_is_none_rather_than_zero(self):
        """Insights can return an empty capture. That is "not reported", not "zero"."""
        for bad in ("", "   ", "not-a-number"):
            trace = map_insights_span_row(_representative_span_row(input_tokens=bad))
            assert trace is not None
            assert trace.input_tokens is None, f"{bad!r} became {trace.input_tokens!r}"

    def test_request_model_is_read_from_its_own_attribute_not_the_span_name(self):
        """Measured live: `chat` spans carry `gen_ai.request.model` while their NAME carries
        no model at all, so parsing the operation name would have missed 50% of model spans.
        """
        trace = map_insights_span_row(
            _representative_span_row(
                operation_name="chat",                       # no model id in the name
                span_kind="INTERNAL",
                request_model="us.amazon.nova-pro-v1:0",
                input_tokens="735",
            )
        )
        assert trace is not None
        assert "nova" not in trace.operation_name
        assert trace.request_model == "us.amazon.nova-pro-v1:0"
        assert trace.input_tokens == 735

    # ── the query has to actually ask for these fields ──

    def test_trace_query_requests_the_token_and_model_attributes(self):
        """Guards the parses themselves: the mapper cannot map a field nobody queried.

        Asserted against the rendered query STRING, so the explanatory comments above
        `_TRACE_QUERY` (which also name these attributes) cannot satisfy it.
        """
        query = mod.GovernAgentCoreService(region="us-east-1")._trace_query(100)
        # Each attribute is asserted in the form the query ACTUALLY uses: the two numeric
        # ones inside a regex, where the dots are escaped, and the model one as a
        # quote-delimited glob, where they are not. Asserting the bare dotted names here
        # fails against correct code - which is how this test first ran.
        assert r'"gen_ai\.usage\.input_tokens"' in query
        assert r'"gen_ai\.usage\.output_tokens"' in query
        assert '"gen_ai.request.model":"*"' in query
        # Named captures, not globs, for the two numeric ones - a glob would have to anchor
        # on a trailing comma and so depend on JSON key ordering.
        assert "(?<input_tokens>[0-9]+)" in query
        assert "(?<output_tokens>[0-9]+)" in query

    def test_token_regex_is_not_over_escaped(self):
        r"""Catches the plausible "fix" for the SyntaxWarning: writing `\\.` instead of `\.`.

        That doubles the backslash in the VALUE, and Logs Insights then looks for a literal
        backslash before each dot and matches nothing - a silent return to zero token
        coverage. Note what this test does NOT catch: dropping the `r` prefix from the
        literal, because Python leaves an unrecognised escape alone, so `"\."` and `r"\."`
        are the same string and differ only by a warning. That half is guarded at source
        level by the next test, deliberately, rather than pretended at here.
        """
        query = mod.GovernAgentCoreService(region="us-east-1")._trace_query(100)
        assert r"gen_ai\.usage\.input_tokens" in query
        assert r"gen_ai\.usage\.output_tokens" in query
        assert r"gen_ai\\." not in query, "token regex is double-escaped; it will match nothing"

    # ── the span's own tool attribute, preferred over the name split ──

    def test_the_tool_name_attribute_wins_over_the_operation_name(self):
        """Better provenance: a value the instrumentation published, not one inferred from
        a naming convention. Measured on 30 live spans, the two agreed every time, so this
        is an upgrade rather than a correction — but the attribute is authoritative."""
        assert mod._span_tool_name("execute_tool parsed_name", "attribute_name") == "attribute_name"

    def test_the_operation_name_split_is_the_fallback(self):
        """Still needed: older fleet spans carry no `gen_ai.tool.name` at all."""
        for absent in (None, "", "   "):
            assert mod._span_tool_name("execute_tool check_kms_encryption", absent) == "check_kms_encryption"

    def test_the_attribute_alone_identifies_a_tool_span(self):
        """A span carrying the attribute is a tool call even if its name is not
        `execute_tool ...` — which is exactly the case the name split cannot see."""
        assert mod._span_tool_name("some.other.span", "check_cloudtrail") == "check_cloudtrail"

    def test_neither_source_yields_none(self):
        assert mod._span_tool_name("chat us.amazon.nova-pro-v1:0", None) is None
        assert mod._span_tool_name(None, None) is None

    # ── cache tokens ──

    def test_cache_tokens_are_mapped_and_absent_is_none(self):
        measured = map_insights_span_row(_representative_span_row(
            cache_read_tokens="4096", cache_write_tokens="512"))
        assert measured is not None
        assert measured.cache_read_tokens == 4096
        assert measured.cache_write_tokens == 512

        absent = map_insights_span_row(_representative_span_row())
        assert absent is not None
        assert absent.cache_read_tokens is None
        assert absent.cache_write_tokens is None

    def test_a_measured_zero_cache_count_is_zero_not_none(self):
        """The governed fleet's ACTUAL state: 13 of 332 spans report cache attributes and
        every value is 0 — caching instrumented and unused. If that mapped to None the
        fleet would be indistinguishable from one with no cache instrumentation at all."""
        trace = map_insights_span_row(_representative_span_row(
            cache_read_tokens="0", cache_write_tokens="0"))
        assert trace is not None
        assert trace.cache_read_tokens == 0
        assert trace.cache_write_tokens == 0
        assert trace.cache_read_tokens is not None

    def test_trace_query_parses_both_cache_spellings_and_the_tool_attribute(self):
        """FOUR cache spellings are in live use, from different instrumentation versions:

            gen_ai.usage.cache_read.input_tokens      gen_ai.usage.cache_read_input_tokens
            gen_ai.usage.cache_creation.input_tokens  gen_ai.usage.cache_write_input_tokens

        The read pair differs by one character, so a class covers it. The write pair has
        two different STEMS and needs a real alternation. Pinning one spelling would read
        as "no caching" on any fleet using the other.
        """
        query = mod.GovernAgentCoreService(region="us-east-1")._trace_query(100)
        assert r"cache_read[._]input_tokens" in query
        assert r"(?:cache_creation\.|cache_write_)input_tokens" in query
        assert "(?<cache_read_tokens>[0-9]+)" in query
        assert "(?<cache_write_tokens>[0-9]+)" in query
        assert '"gen_ai.tool.name":"*"' in query

    def test_trace_query_literal_is_declared_raw(self):
        r"""Asserted against the module SOURCE, which is the only place the `r` prefix is
        observable: by the time the string exists, `"\."` and `r"\."` are indistinguishable.

        Worth guarding even though the two values agree today, because the warning is slated
        to become a SyntaxError - at which point a non-raw literal stops the module importing
        at all.
        """
        source = pathlib.Path(mod.__file__).read_text(encoding="utf-8")
        assert '_TRACE_QUERY = r"""' in source, (
            "_TRACE_QUERY must stay a raw literal: it contains regex escapes that are not "
            "valid Python escapes"
        )


def _span(**overrides):
    """One mapped AgentTrace, for rollup tests. Defaults to a plain parented INTERNAL span."""
    from models.govern_agentcore import AgentTrace

    base = dict(
        trace_id=_TRACE_ID,
        span_id="aaaaaaaaaaaaaaaa",
        parent_span_id="bbbbbbbbbbbbbbbb",
        operation_name="execute_event_loop_cycle",
        span_kind="INTERNAL",
        agent_id=_RUNTIME,
        session_id=_SESSION_ID,
        latency_ms=10.0,
        timestamp="2026-10-30 15:14:00.000",
    )
    base.update(overrides)
    return AgentTrace(**base)


class TestSessionRollupDoesNotDoubleCountTokens:
    """The session rung, and the arithmetic trap at the centre of it.

    Token counts NEST. Measured live on 2026-10-30 across 10 sessions: summing
    `input_tokens` over every span returns **111,648** for traffic that actually consumed
    **37,216** - exactly 3.00x. The framework span reports the whole-invocation total and
    the INTERNAL `chat` wrapper duplicates the CLIENT span beneath it, so the only correct
    sum is over ONE layer.

    The independent check that this layer is the right one: for all 10 live sessions, the
    summed CLIENT total equalled the framework's own reported total. That is what
    `token_totals_agree` exposes.
    """

    def _nested_model_session(self):
        """The exact live shape: framework total, two wrapper/client pairs beneath it."""
        return [
            _span(operation_name="AgentCore.Runtime.Invoke", span_kind="SERVER",
                  parent_span_id=None, span_id="root000000000000", latency_ms=11717.0),
            _span(operation_name="POST /invocations", span_kind="SERVER", span_id="srv0000000000000"),
            _span(operation_name="invoke_agent Strands Agents", span_id="fw00000000000000",
                  input_tokens=2202, output_tokens=542, request_model="us.amazon.nova-pro-v1:0"),
            # pair 1: INTERNAL wrapper + the CLIENT call it wraps, same counts
            _span(operation_name="chat", span_id="wrap100000000000",
                  input_tokens=1467, output_tokens=474, request_model="us.amazon.nova-pro-v1:0"),
            _span(operation_name="chat us.amazon.nova-pro-v1:0", span_kind="CLIENT",
                  span_id="cli100000000000", input_tokens=1467, output_tokens=474,
                  request_model="us.amazon.nova-pro-v1:0"),
            # pair 2
            _span(operation_name="chat", span_id="wrap200000000000",
                  input_tokens=735, output_tokens=68, request_model="us.amazon.nova-pro-v1:0"),
            _span(operation_name="chat us.amazon.nova-pro-v1:0", span_kind="CLIENT",
                  span_id="cli200000000000", input_tokens=735, output_tokens=68,
                  request_model="us.amazon.nova-pro-v1:0"),
        ]

    def test_only_the_client_model_layer_is_summed(self):
        sessions = mod.roll_up_sessions(self._nested_model_session())
        assert len(sessions) == 1
        session = sessions[0]
        # 1467 + 735, NOT 2202+1467+1467+735+735 == 6606.
        assert session.model_input_tokens == 2202
        assert session.model_output_tokens == 542
        assert session.model_call_count == 2

    def test_the_naive_sum_is_what_this_guards_against(self):
        """States the wrong answer explicitly, so the gate cannot be satisfied by accident."""
        spans = self._nested_model_session()
        naive = sum(s.input_tokens for s in spans if s.input_tokens is not None)
        assert naive == 6606
        session = mod.roll_up_sessions(spans)[0]
        assert session.model_input_tokens == 2202
        assert naive == 3 * session.model_input_tokens

    def test_the_framework_total_is_carried_as_an_independent_cross_check(self):
        session = mod.roll_up_sessions(self._nested_model_session())[0]
        assert session.framework_reported_input_tokens == 2202
        assert session.token_totals_agree is True

    def test_disagreement_is_reported_rather_than_reconciled(self):
        """A truncated session is the realistic cause. It must surface, not be smoothed."""
        spans = [s for s in self._nested_model_session()
                 if s.span_id != "cli200000000000"]          # drop one CLIENT call
        session = mod.roll_up_sessions(spans)[0]
        assert session.model_input_tokens == 1467
        assert session.framework_reported_input_tokens == 2202
        assert session.token_totals_agree is False

    def test_agreement_is_none_when_either_side_is_missing(self):
        """None must not be readable as agreement."""
        no_framework = [s for s in self._nested_model_session()
                        if not s.operation_name.startswith("invoke_agent")]
        assert mod.roll_up_sessions(no_framework)[0].token_totals_agree is None

        no_client = [s for s in self._nested_model_session() if s.span_kind != "CLIENT"]
        assert mod.roll_up_sessions(no_client)[0].token_totals_agree is None

    # ── the 0 / None boundary, again, at the sum level ──

    def test_a_session_whose_model_spans_reported_nothing_sums_to_none(self):
        """`sum([])` is 0 and would read as a measured zero-token session."""
        spans = [_span(operation_name="chat us.amazon.nova-pro-v1:0", span_kind="CLIENT",
                       input_tokens=None, output_tokens=None)]
        session = mod.roll_up_sessions(spans)[0]
        assert session.model_call_count == 1
        assert session.model_input_tokens is None
        assert session.model_output_tokens is None
        assert session.spans_reporting_tokens == 0

    def test_a_session_whose_model_span_reported_zero_sums_to_zero(self):
        spans = [_span(operation_name="chat us.amazon.nova-pro-v1:0", span_kind="CLIENT",
                       input_tokens=0, output_tokens=0)]
        session = mod.roll_up_sessions(spans)[0]
        assert session.model_input_tokens == 0
        assert session.model_input_tokens is not None
        assert session.spans_reporting_tokens == 1

    def test_partial_token_coverage_is_visible_as_a_floor(self):
        spans = [
            _span(operation_name="chat x", span_kind="CLIENT", span_id="c1", input_tokens=100),
            _span(operation_name="chat x", span_kind="CLIENT", span_id="c2", input_tokens=None),
        ]
        session = mod.roll_up_sessions(spans)[0]
        assert session.model_call_count == 2
        assert session.spans_reporting_tokens == 1
        assert session.model_input_tokens == 100      # a floor, and the two fields say so

    # ── grouping, and the spans that must not be grouped ──

    def test_spans_without_a_session_id_are_dropped_not_grouped(self):
        spans = [
            _span(session_id=None, span_id="n1"),
            _span(session_id="", span_id="n2"),
            _span(session_id="   ", span_id="n3"),
            _span(session_id="real-session", span_id="r1"),
        ]
        sessions = mod.roll_up_sessions(spans)
        assert [s.session_id for s in sessions] == ["real-session"]
        assert sessions[0].span_count == 1

    def test_a_session_spanning_two_agents_keeps_both(self):
        """Cross-agent hops are proven: a traceId survives InvokeAgentRuntime."""
        spans = [_span(agent_id="universal_router", span_id="a1"),
                 _span(agent_id="dora_specialist", span_id="a2")]
        session = mod.roll_up_sessions(spans)[0]
        assert session.agent_ids == ["dora_specialist", "universal_router"]

    def test_tool_calls_are_counted_and_named_distinctly(self):
        spans = [
            _span(operation_name="execute_tool check_kms_encryption", tool_name="check_kms_encryption", span_id="t1"),
            _span(operation_name="execute_tool check_kms_encryption", tool_name="check_kms_encryption", span_id="t2"),
            _span(operation_name="execute_tool check_cloudtrail", tool_name="check_cloudtrail", span_id="t3"),
            _span(operation_name="KMS.ListKeys", span_kind="CLIENT", tool_name=None, span_id="t4"),
        ]
        session = mod.roll_up_sessions(spans)[0]
        assert session.tool_invocations == 3          # calls, so the repeat counts
        assert session.tool_names == ["check_cloudtrail", "check_kms_encryption"]

    def test_root_latency_comes_from_a_root_and_is_none_without_one(self):
        with_root = mod.roll_up_sessions([
            _span(parent_span_id=None, span_id="r", latency_ms=11717.0),
            _span(span_id="c", latency_ms=99999.0),   # a child, however long, is not it
        ])[0]
        assert with_root.root_latency_ms == 11717.0

        # No root returned is NOT a zero-duration session.
        assert mod.roll_up_sessions([_span(span_id="c", latency_ms=50.0)])[0].root_latency_ms is None


class _FakeCloudWatch:
    """Records every call, so a test can assert that NO write happened."""

    def __init__(self, existing=None, describe_raises=None, put_raises=None):
        self._existing = existing or []
        self._describe_raises = describe_raises
        self._put_raises = put_raises
        self.put_calls = []
        self.describe_calls = 0

    def get_paginator(self, name):
        assert name == "describe_alarms"
        fake = self

        class _P:
            def paginate(self, **_kw):
                fake.describe_calls += 1
                if fake._describe_raises:
                    raise fake._describe_raises
                return [{"MetricAlarms": fake._existing}]

        return _P()

    def put_metric_alarm(self, **kwargs):
        self.put_calls.append(kwargs)
        if self._put_raises:
            raise self._put_raises
        return {}


class TestCeilingAlarmsAreDryRunByDefault:
    """The posture that makes this safe to ship: an action that changes an account states
    what it would do first, and the caller opts in. Matches the kill switch in this module.

    The load-bearing assertion in most of these is `fake.put_calls == []` - not just that
    the response SAYS dry_run, but that no write was attempted.
    """

    NOVA = "us.amazon.nova-pro-v1:0"

    def _wire(self, svc, monkeypatch, spans, cw):
        monkeypatch.setattr(
            type(svc), "get_traces",
            lambda self, days=7, limit=100: _traces_response(spans),
        )
        monkeypatch.setattr(type(svc), "_cloudwatch", lambda self: cw)
        return svc

    def test_a_dry_run_writes_nothing(self, svc, monkeypatch, env_ceilings):
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch()
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw)

        out = svc.plan_ceiling_alarms(days=7, limit=100)
        assert out.dry_run is True
        assert out.applied == []
        assert len(out.to_create) == 2            # warn + critical
        assert cw.put_calls == [], "a dry run must not call put_metric_alarm"
        assert cw.describe_calls == 1             # the one read needed to diff

    def test_apply_true_writes_exactly_the_planned_alarms(self, svc, monkeypatch, env_ceilings):
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch()
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw)

        out = svc.plan_ceiling_alarms(days=7, limit=100, apply=True)
        assert out.dry_run is False
        assert len(cw.put_calls) == 2
        assert sorted(out.applied) == sorted(c["AlarmName"] for c in cw.put_calls)

    def test_an_alarm_created_without_a_topic_cannot_claim_to_notify(self, svc, monkeypatch, env_ceilings):
        """An alarm firing into nothing is the shape that makes a control look satisfied
        while no human is told, so the response says so explicitly."""
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch()
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw)

        out = svc.plan_ceiling_alarms(days=7, limit=100, apply=True)
        assert all(c["ActionsEnabled"] is False for c in cw.put_calls)
        assert "notify nobody" in (out.note or "")

    def test_a_topic_arms_the_alarms(self, svc, monkeypatch, env_ceilings):
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch()
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw)

        topic = "arn:aws:sns:us-east-1:123456789012:govern"
        out = svc.plan_ceiling_alarms(days=7, limit=100, apply=True, sns_topic_arn=topic)
        assert all(c["ActionsEnabled"] is True for c in cw.put_calls)
        assert all(c["AlarmActions"] == [topic] for c in cw.put_calls)
        assert "notify nobody" not in (out.note or "")

    def test_nothing_is_proposed_without_a_configured_ceiling(self, svc, monkeypatch, env_ceilings):
        """No default anywhere in this path: an alarm threshold nobody chose is worse than
        no alarm, so an unconfigured deployment gets an empty plan and the variable names."""
        env_ceilings()
        monkeypatch.delenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", raising=False)
        monkeypatch.delenv("GOVERN_TOKEN_CEILINGS_BY_MODEL", raising=False)
        monkeypatch.delenv("GOVERN_INVOCATION_CEILING_DEFAULT", raising=False)
        monkeypatch.delenv("GOVERN_INVOCATION_CEILINGS", raising=False)
        cw = _FakeCloudWatch()
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10, agent_id="a1")], cw)

        out = svc.plan_ceiling_alarms(days=7, limit=100, apply=True)
        assert out.specs == []
        assert out.to_create == []
        assert cw.put_calls == []
        assert any("GOVERN_TOKEN_CEILINGS_BY_MODEL" in s for s in out.subjects_without_ceilings)
        assert any("GOVERN_INVOCATION_CEILINGS" in s for s in out.subjects_without_ceilings)

    def test_a_failed_describe_blocks_apply_and_is_disclosed(self, svc, monkeypatch, env_ceilings):
        """Without the existing set the diff is against nothing, so it would propose
        creating alarms that may already exist. Refuse to write rather than duplicate."""
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch(describe_raises=RuntimeError("AccessDenied"))
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw)

        out = svc.plan_ceiling_alarms(days=7, limit=100, apply=True)
        assert cw.put_calls == []
        assert out.live is False
        assert "describe_alarms failed" in (out.note or "")
        assert "Nothing was applied" in (out.note or "")

    def test_a_partial_apply_reports_both_halves(self, svc, monkeypatch, env_ceilings):
        """A half-created alarm set is still better evidence than none, and discarding the
        successes would hide what the account now contains."""
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch(put_raises=RuntimeError("LimitExceeded"))
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw)

        out = svc.plan_ceiling_alarms(days=7, limit=100, apply=True)
        assert out.applied == []
        assert len(out.apply_errors) == 2
        assert all(":" in e for e in out.apply_errors)   # name: code

    def test_an_existing_identical_alarm_is_not_rewritten(self, svc, monkeypatch, env_ceilings):
        """Idempotence: a second run must be a no-op, not a second write."""
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch()
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw)
        planned = svc.plan_ceiling_alarms(days=7, limit=100)

        from core.ceiling_alarms import token_alarm_specs
        existing = [
            {"AlarmName": s.name, "Threshold": s.threshold,
             "ComparisonOperator": s.comparison, "Period": s.period_seconds}
            for s in token_alarm_specs(self.NOVA, 100000)
        ]
        cw2 = _FakeCloudWatch(existing=existing)
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw2)
        again = svc.plan_ceiling_alarms(days=7, limit=100, apply=True)

        assert len(planned.to_create) == 2
        assert again.to_create == []
        assert len(again.unchanged) == 2
        assert cw2.put_calls == []

    def test_subjects_come_from_what_was_measured(self, svc, monkeypatch, env_ceilings):
        """A model nobody called needs no alarm, and a hardcoded list fails in the
        direction that leaves a live model unwatched."""
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch()
        self._wire(svc, monkeypatch, [
            _model_span("model.a", span_id="m1", input_tokens=1),
            _model_span("model.b", span_id="m2", input_tokens=1),
        ], cw)
        out = svc.plan_ceiling_alarms(days=7, limit=100)
        subjects = {s["subject"] for s in out.specs}
        assert subjects == {"model.a", "model.b"}

    def test_every_proposed_spec_carries_its_limitation(self, svc, monkeypatch, env_ceilings):
        """Rendered for approval: a reader sees what the alarm cannot tell them BEFORE
        agreeing to create it."""
        monkeypatch.setenv("GOVERN_TOKEN_CEILING_MODEL_DEFAULT", "100000")
        cw = _FakeCloudWatch()
        self._wire(svc, monkeypatch, [_model_span(self.NOVA, input_tokens=10)], cw)
        out = svc.plan_ceiling_alarms(days=7, limit=100)
        assert out.specs
        for spec in out.specs:
            assert spec["limitation"].strip()
            assert "not per agent" in spec["limitation"]


class TestSessionLogStreamJoin:
    """The session -> runtime-log join, and the stale format that made it match nothing.

    TWO naming formats coexist in one log group, verified live on 2026-10-30. Only the
    legacy one was documented here, and building just that returned 0 streams for all 10
    live sessions while `runtime-logs-<session>` matched 1 each.
    """

    def test_modern_prefix_comes_first(self):
        prefixes = mod._log_stream_prefixes("sess-abc", "2026-10-30 15:14:00.000")
        assert prefixes[0] == "runtime-logs-sess-abc"

    def test_legacy_prefix_is_still_offered_with_its_date(self):
        prefixes = mod._log_stream_prefixes("sess-abc", "2026-10-30 15:14:00.000")
        assert "2026/10/30/[runtime-logs-sess-abc]" in prefixes

    def test_the_bare_session_id_is_never_offered(self):
        """Checked live: it matches neither format, because both prefix `runtime-logs-`."""
        prefixes = mod._log_stream_prefixes("sess-abc", "2026-10-30 15:14:00.000")
        assert "sess-abc" not in prefixes

    def test_a_dateless_session_still_gets_the_modern_prefix(self):
        """The modern form needs no date, so a missing timestamp must not lose the join."""
        for stamp in (None, "", "not-a-date", "2026/10/30"):
            prefixes = mod._log_stream_prefixes("sess-abc", stamp)
            assert prefixes == ["runtime-logs-sess-abc"], f"{stamp!r} gave {prefixes}"

    def test_no_session_id_yields_no_prefix(self):
        assert mod._log_stream_prefixes("", "2026-10-30 15:14:00.000") == []

    def test_the_rollup_attaches_both_prefixes(self):
        session = mod.roll_up_sessions([_span(session_id="sess-xyz")])[0]
        assert session.log_stream_prefixes[0] == "runtime-logs-sess-xyz"
        assert len(session.log_stream_prefixes) == 2


def _model_span(model, **overrides):
    """A CLIENT model span, the only layer the cost sums over."""
    base = dict(operation_name=f"chat {model}", span_kind="CLIENT", request_model=model)
    base.update(overrides)
    return _span(**base)


def _traces_response(spans, **overrides):
    """An AgentTracesResponse, for testing the methods that CONSUME one.

    `get_sessions` and `get_token_ceilings` are pure transformations of this object, so
    patching `get_traces` is the right unit boundary: it isolates the passthrough and the
    arithmetic from the span query entirely.
    """
    from models.govern_agentcore import AgentTracesResponse

    base = dict(
        traces=list(spans),
        total_count=len(spans),
        window_days=7,
        live=True,
        source="cloudwatch-logs-insights",
        note="base note",
        window_queried=True,
    )
    base.update(overrides)
    return AgentTracesResponse(**base)


class TestGetSessionsPassesThroughWhatItCannotRemeasure:
    """`get_sessions` adds no measurement, so it must not launder the span read's caveats.

    Covered here rather than only through `roll_up_sessions`: the pure function had full
    coverage while this method had NONE, so the passthrough, the truncation flag and the
    note composition were all unguarded. Found by running coverage rather than by reading.
    """

    def _svc_with(self, svc, monkeypatch, response):
        monkeypatch.setattr(type(svc), "get_traces", lambda self, days=7, limit=100: response)
        return svc

    def test_honesty_fields_are_passed_through_unchanged(self, svc, monkeypatch):
        from models.govern_agentcore import SpanLogGroupCoverage

        coverage = SpanLogGroupCoverage(legs=[], groups_queried=3, groups_skipped=1,
                                        group_limit=50, complete=False)
        self._svc_with(svc, monkeypatch, _traces_response(
            [_span()], live=False, source="partial-coverage", window_queried=False,
            coverage=coverage, window_days=14,
        ))
        out = svc.get_sessions(days=14, limit=100)
        # A rollup of a partial read is a partial rollup. None of these may be improved.
        assert out.live is False
        assert out.source == "partial-coverage"
        assert out.window_queried is False
        assert out.coverage is coverage
        assert out.window_days == 14

    def test_truncated_is_set_when_the_row_limit_was_reached(self, svc, monkeypatch):
        """`>=`, not `==`: a backend returning one extra row must still count as truncated."""
        self._svc_with(svc, monkeypatch, _traces_response([_span(span_id=f"s{i}") for i in range(5)]))
        assert svc.get_sessions(days=7, limit=5).truncated is True
        assert svc.get_sessions(days=7, limit=6).truncated is False

    def test_truncation_is_disclosed_in_the_note_as_a_floor(self, svc, monkeypatch):
        self._svc_with(svc, monkeypatch, _traces_response([_span(span_id=f"s{i}") for i in range(3)]))
        note = svc.get_sessions(days=7, limit=3).note
        assert "base note" in note          # the original caveat survives
        assert "floor" in note

    def test_spans_without_a_session_are_counted_and_disclosed(self, svc, monkeypatch):
        self._svc_with(svc, monkeypatch, _traces_response([
            _span(span_id="a", session_id="s1"),
            _span(span_id="b", session_id=None),
            _span(span_id="c", session_id="   "),
        ]))
        out = svc.get_sessions(days=7, limit=100)
        assert out.spans_without_session == 2
        assert out.total_count == 1                 # only the real session
        assert "no session id" in out.note
        assert "trace view" in out.note             # says where they are still visible

    def test_a_clean_read_adds_no_warning(self, svc, monkeypatch):
        self._svc_with(svc, monkeypatch, _traces_response([_span()]))
        out = svc.get_sessions(days=7, limit=100)
        assert out.note == "base note"
        assert out.spans_without_session == 0
        assert out.truncated is False

    def test_spans_considered_is_the_denominator(self, svc, monkeypatch):
        self._svc_with(svc, monkeypatch, _traces_response([_span(span_id=f"s{i}") for i in range(4)]))
        assert svc.get_sessions(days=7, limit=100).spans_considered == 4


class TestGetTokenCeilingsArithmetic:
    """Per-agent bucketing and the window scaling, which had no coverage at all.

    THE SCALING IS THE POINT. Ceilings are configured PER DAY and the measured figure
    covers the whole window, so the ceiling must be multiplied by the window before the
    comparison. Comparing a 7-day total against a daily ceiling is the obvious way to get
    this wrong, and nothing tested that it did not happen.
    """

    NOVA = "us.amazon.nova-pro-v1:0"

    def _svc_with(self, svc, monkeypatch, spans, **overrides):
        monkeypatch.setattr(
            type(svc), "get_traces",
            lambda self, days=7, limit=100: _traces_response(spans, **overrides),
        )
        return svc

    def test_the_daily_ceiling_is_scaled_to_the_window(self, svc, monkeypatch, env_ceilings):
        env_ceilings(token_default="1000")
        spans = [_model_span(self.NOVA, session_id="s1", input_tokens=5000, output_tokens=0)]
        self._svc_with(svc, monkeypatch, spans, window_days=7)

        out = svc.get_token_ceilings(days=7, limit=100)
        row = out.rows[0]
        # 1000/day over 7 days == 7000, so 5000 measured is 71% and WARN-free, not a breach.
        assert row.token_ceiling == 7000
        assert row.token_fraction == pytest.approx(5000 / 7000)
        assert row.token_status == "ok"

        # The same usage against a ONE-day window is a breach, which is what proves the
        # scaling is actually applied rather than the daily figure being used verbatim.
        out1 = svc.get_token_ceilings(days=1, limit=100)
        assert out1.rows[0].token_ceiling == 1000
        assert out1.rows[0].token_status == "breached"

    def test_the_daily_COST_ceiling_is_also_scaled_to_the_window(self, svc, monkeypatch, env_ceilings):
        """The cost twin of the scaling test, and it was genuinely unguarded.

        Mutation-found: removing `* days` from the COST evaluation left the whole suite
        green, because the only other cost test uses a ceiling so small that it breaches
        either way. Token and cost are two separate `evaluate` calls, so one scaling test
        does not cover both.

        1000 in + 100 out of nova-pro is $0.00112. Against $0.001/day scaled over 7 days
        ($0.007) that is 16% and OK; against the unscaled daily figure it would be 112%
        and a breach, so this case cannot pass if the scaling is dropped.
        """
        env_ceilings(token_default="1000000", cost_default="0.001")
        self._svc_with(svc, monkeypatch, [
            _model_span(self.NOVA, session_id="s1", input_tokens=1000, output_tokens=100),
        ])
        row = svc.get_token_ceilings(days=7, limit=100).rows[0]
        assert row.cost_ceiling == pytest.approx(0.007)
        assert row.measured_cost_usd == pytest.approx(0.00112)
        assert row.cost_status == "ok"

        row1 = svc.get_token_ceilings(days=1, limit=100).rows[0]
        assert row1.cost_ceiling == pytest.approx(0.001)
        assert row1.cost_status == "breached"

    def test_usage_is_bucketed_per_agent(self, svc, monkeypatch, env_ceilings):
        env_ceilings(token_default="100000")
        self._svc_with(svc, monkeypatch, [
            _model_span(self.NOVA, session_id="s1", agent_id="agent_a", span_id="m1", input_tokens=100),
            _model_span(self.NOVA, session_id="s2", agent_id="agent_a", span_id="m2", input_tokens=200),
            _model_span(self.NOVA, session_id="s3", agent_id="agent_b", span_id="m3", input_tokens=900),
        ])
        rows = {r.agent_id: r for r in svc.get_token_ceilings(days=7, limit=100).rows}
        assert rows["agent_a"].measured_input_tokens == 300
        assert rows["agent_a"].session_count == 2
        assert rows["agent_b"].measured_input_tokens == 900
        assert rows["agent_b"].session_count == 1

    def test_a_cross_agent_session_counts_toward_both_agents(self, svc, monkeypatch, env_ceilings):
        """Over-attribution is the deliberate choice: the tokens were genuinely spent on
        behalf of both, and no span-level split exists to divide them by. Dropping the
        session from one agent would understate it instead."""
        env_ceilings(token_default="100000")
        self._svc_with(svc, monkeypatch, [
            _model_span(self.NOVA, session_id="s1", agent_id="router", span_id="m1", input_tokens=500),
            _span(session_id="s1", agent_id="specialist", span_id="x1"),
        ])
        rows = {r.agent_id: r for r in svc.get_token_ceilings(days=7, limit=100).rows}
        assert set(rows) == {"router", "specialist"}
        assert rows["router"].measured_input_tokens == 500
        assert rows["specialist"].measured_input_tokens == 500

    def test_a_truncated_span_read_makes_every_row_incomplete(self, svc, monkeypatch, env_ceilings):
        """A floor at the span layer is a floor at the agent layer, so no row may claim
        completeness just because its own sessions looked whole."""
        env_ceilings(token_default="100000")
        spans = [_model_span(self.NOVA, session_id="s1", input_tokens=100, output_tokens=10)]
        self._svc_with(svc, monkeypatch, spans)
        assert svc.get_token_ceilings(days=7, limit=100).rows[0].measurement_is_complete is True
        # Same spans, but the read hit its limit.
        assert svc.get_token_ceilings(days=7, limit=1).rows[0].measurement_is_complete is False
        assert svc.get_token_ceilings(days=7, limit=1).rows[0].token_claim_is_sound is False

    def test_unconfigured_agents_are_counted_and_named_in_the_note(self, svc, monkeypatch, env_ceilings):
        env_ceilings()          # nothing configured
        self._svc_with(svc, monkeypatch, [
            _model_span(self.NOVA, session_id="s1", agent_id="agent_a", input_tokens=100),
        ])
        out = svc.get_token_ceilings(days=7, limit=100)
        assert out.agents_with_ceilings == 0
        assert out.agents_without_ceilings == 1
        assert out.rows[0].token_status == "unconfigured"
        assert "NO ceiling is configured" in out.note
        # The note must name the knobs, or the operator cannot act on it.
        assert "GOVERN_TOKEN_CEILING_DEFAULT" in out.note

    def test_breached_rows_are_counted(self, svc, monkeypatch, env_ceilings):
        env_ceilings(token_default="10")        # 70 over a 7-day window
        self._svc_with(svc, monkeypatch, [
            _model_span(self.NOVA, session_id="s1", agent_id="over", span_id="m1", input_tokens=5000),
            _model_span(self.NOVA, session_id="s2", agent_id="under", span_id="m2", input_tokens=5),
        ])
        out = svc.get_token_ceilings(days=7, limit=100)
        rows = {r.agent_id: r for r in out.rows}
        assert rows["over"].token_status == "breached"
        assert rows["under"].token_status == "ok"
        assert out.breached == 1

    def test_enforcement_is_reported_as_unavailable_with_a_reason(self, svc, monkeypatch, env_ceilings):
        """Hardcoded false, and that is the honest value: nothing in this product can cap
        an AgentCore agent's Bedrock spend. True would claim a control that does not exist."""
        env_ceilings(token_default="1000")
        self._svc_with(svc, monkeypatch, [_model_span(self.NOVA, session_id="s1", input_tokens=1)])
        out = svc.get_token_ceilings(days=7, limit=100)
        assert out.enforcement_available is False
        assert "bedrock-runtime directly" in out.enforcement_note
        assert "kill switch stops an agent, not its spend" in out.enforcement_note

    def test_token_and_cost_ceilings_are_evaluated_separately(self, svc, monkeypatch, env_ceilings):
        """A token breach must not drag the cost verdict with it, or vice versa."""
        env_ceilings(token_default="1000000", cost_default="0.0000001")
        self._svc_with(svc, monkeypatch, [
            _model_span(self.NOVA, session_id="s1", input_tokens=1000, output_tokens=100),
        ])
        row = svc.get_token_ceilings(days=7, limit=100).rows[0]
        assert row.token_status == "ok"
        assert row.cost_status == "breached"


class TestSessionCostIsPricedHonestly:
    """Per-session USD, and the four ways a cost figure lies if it is not qualified.

    Rates come from `core/model_pricing`, the single rate table for the backend — a second
    table here would restart the three-disagreeing-tables problem that module was built to
    end. The governed fleet's `us.amazon.nova-pro-v1:0` is VERIFIED against the AWS Price
    List API at $0.0008 / $0.0032 per 1K, which is what makes the arithmetic below checkable
    by hand rather than only against itself.
    """

    NOVA = "us.amazon.nova-pro-v1:0"
    # Marketplace-billed, absent from the Price List API -> BEST_KNOWN in the rate table.
    UNVERIFIED = "claude-opus-4-8"

    def test_cost_matches_a_hand_computed_figure(self):
        """Checked against arithmetic done outside the code, not against the code itself."""
        session = mod.roll_up_sessions(
            [_model_span(self.NOVA, input_tokens=2202, output_tokens=542)]
        )[0]
        expected = 2202 / 1000 * 0.0008 + 542 / 1000 * 0.0032
        assert session.estimated_cost_usd == pytest.approx(expected)
        assert session.estimated_cost_usd == pytest.approx(0.003496)
        assert session.cost_rate_provenance == "verified"
        assert session.cost_is_floor is False
        assert session.unpriced_model_ids == []

    def test_nothing_priceable_is_none_not_zero(self):
        """`None` means "could not be priced". Rendering it as $0.00 asserts it was free."""
        session = mod.roll_up_sessions([_span(operation_name="execute_event_loop_cycle")])[0]
        assert session.estimated_cost_usd is None
        assert session.cost_rate_provenance is None

    def test_a_measured_zero_prices_to_zero_not_none(self):
        """The other side of the boundary: a guardrail-blocked call really did cost $0.00."""
        session = mod.roll_up_sessions(
            [_model_span(self.NOVA, input_tokens=0, output_tokens=0)]
        )[0]
        assert session.estimated_cost_usd == 0.0
        assert session.estimated_cost_usd is not None
        assert session.cost_is_floor is False

    def test_one_unverifiable_rate_makes_the_whole_total_an_estimate(self):
        """Pessimistic on purpose: a total is no more trustworthy than its weakest input."""
        session = mod.roll_up_sessions([
            _model_span(self.NOVA, span_id="v1", input_tokens=1000, output_tokens=100),
            _model_span(self.UNVERIFIED, span_id="b1", input_tokens=1000, output_tokens=100),
        ])[0]
        assert session.cost_rate_provenance == "best_known"

    def test_all_verified_rates_report_verified(self):
        session = mod.roll_up_sessions([
            _model_span(self.NOVA, span_id="v1", input_tokens=1000, output_tokens=100),
            _model_span(self.NOVA, span_id="v2", input_tokens=500, output_tokens=50),
        ])[0]
        assert session.cost_rate_provenance == "verified"

    def test_each_span_is_priced_at_its_own_model_rate(self):
        """A session may call two models whose rates differ severalfold. One session-level
        model guess would misprice every span that did not use it."""
        both = mod.roll_up_sessions([
            _model_span(self.NOVA, span_id="n1", input_tokens=10000, output_tokens=0),
            _model_span(self.UNVERIFIED, span_id="o1", input_tokens=10000, output_tokens=0),
        ])[0]
        nova_only = mod.roll_up_sessions([
            _model_span(self.NOVA, span_id="n1", input_tokens=10000, output_tokens=0),
        ])[0]
        # 10k nova input is $0.008; 10k opus-4-8 input is $0.05 — if one rate were applied
        # to both spans the total would be 2x one of these, never their sum.
        assert both.estimated_cost_usd == pytest.approx(0.008 + 0.05)
        assert nova_only.estimated_cost_usd == pytest.approx(0.008)
        assert both.estimated_cost_usd != pytest.approx(2 * nova_only.estimated_cost_usd)

    def test_an_unmeasured_priced_leg_makes_the_cost_a_floor(self):
        """Output priced at $0.00 because nothing reported it is indistinguishable, in the
        number alone, from a measured zero. The flag is the only thing that separates them."""
        session = mod.roll_up_sessions(
            [_model_span(self.NOVA, input_tokens=2000, output_tokens=None)]
        )[0]
        assert session.estimated_cost_usd == pytest.approx(0.0016)
        assert session.cost_is_floor is True

    def test_partial_token_coverage_also_makes_the_cost_a_floor(self):
        """Otherwise a session whose TOKEN sums are explicitly a floor could still show a
        cost presented as a total.

        NOTE on what this case does and does not prove. For a PRICED model, a span with no
        token counts already trips `unmeasured_priced_legs` (it returns
        `['input', 'output']`), so this assertion passes through that clause and would
        still pass if the coverage clause were deleted. The coverage clause is crossed only
        by the sibling test below, and that distinction was found by mutation rather than
        by reading the code.
        """
        session = mod.roll_up_sessions([
            _model_span(self.NOVA, span_id="m1", input_tokens=1000, output_tokens=100),
            _model_span(self.NOVA, span_id="m2", input_tokens=None, output_tokens=None),
        ])[0]
        assert session.model_call_count == 2
        assert session.spans_reporting_tokens == 1
        assert session.cost_is_floor is True

    def test_an_unpriced_model_call_with_no_tokens_still_makes_the_cost_a_floor(self):
        """The case ONLY the coverage clause catches, and the reason it is not redundant.

        A model with no rate returns NO unmeasured legs (`unmeasured_priced_legs` is empty
        when there is no rate, because `price_tokens` already returns None and the caller
        discloses that separately). So for an unpriced model that also reported no tokens,
        `unmeasured_priced_legs` says nothing and only
        `spans_reporting_tokens < model_call_count` establishes that this session's cost
        covers fewer calls than it made.

        Verified empirically before writing this: `unmeasured_priced_legs('some.unknown-v9:0',
        None, None)` returns `[]`.
        """
        session = mod.roll_up_sessions([
            _model_span(self.NOVA, span_id="p1", input_tokens=1000, output_tokens=100),
            _model_span("some.unknown-model-v9:0", span_id="u1",
                        input_tokens=None, output_tokens=None),
        ])[0]
        assert session.model_call_count == 2
        assert session.spans_reporting_tokens == 1
        assert session.unpriced_model_ids == ["some.unknown-model-v9:0"]
        # The priced leg is fully measured, so the unmeasured-legs path contributes nothing.
        assert session.cost_is_floor is True

    def test_a_model_with_no_rate_is_named_rather_than_silently_dropped(self):
        session = mod.roll_up_sessions([
            _model_span(self.NOVA, span_id="k1", input_tokens=1000, output_tokens=100),
            _model_span("some.unknown-model-v9:0", span_id="u1", input_tokens=9_999_999),
        ])[0]
        assert session.unpriced_model_ids == ["some.unknown-model-v9:0"]
        # The priced leg is still priced — the unknown model does not poison the figure,
        # it is disclosed beside it.
        assert session.estimated_cost_usd == pytest.approx(0.0008 + 0.00032)

    def test_a_model_call_naming_no_model_is_not_guessed_at(self):
        """Filling in the fleet's usual model here is exactly the fabrication to avoid."""
        session = mod.roll_up_sessions(
            [_span(operation_name="chat", span_kind="CLIENT", request_model=None,
                   input_tokens=5000, output_tokens=500)]
        )[0]
        assert session.estimated_cost_usd is None
        assert session.cost_is_floor is True      # tokens were measured and went unpriced

    def test_cache_legs_are_added_to_the_session_cost(self):
        """Added 2026-10-30. The cache rates had always been in the table and nothing
        composed them, so a cached workload's cache legs cost $0.00 product-wide."""
        with_cache = mod.roll_up_sessions([
            _model_span(self.NOVA, input_tokens=1000, output_tokens=100,
                        cache_read_tokens=10_000, cache_write_tokens=10_000),
        ])[0]
        without = mod.roll_up_sessions([
            _model_span(self.NOVA, input_tokens=1000, output_tokens=100),
        ])[0]
        # nova reads cache at $0.0002/1K and writes FREE, so 10k read = $0.002 extra.
        assert with_cache.estimated_cost_usd == pytest.approx(without.estimated_cost_usd + 0.002)
        assert with_cache.estimated_cost_usd > without.estimated_cost_usd

    def test_a_measured_zero_cache_adds_nothing_and_is_not_a_floor(self):
        """The fleet's real shape, so this is the case that must not regress into a floor."""
        zero_cache = mod.roll_up_sessions([
            _model_span(self.NOVA, input_tokens=1000, output_tokens=100,
                        cache_read_tokens=0, cache_write_tokens=0),
        ])[0]
        plain = mod.roll_up_sessions([
            _model_span(self.NOVA, input_tokens=1000, output_tokens=100),
        ])[0]
        assert zero_cache.estimated_cost_usd == pytest.approx(plain.estimated_cost_usd)
        assert zero_cache.cost_is_floor is False

    def test_measured_cache_tokens_with_no_cache_rate_make_the_cost_a_floor(self):
        """titan-embed has no cache rates, so its measured cache usage is real spend the
        figure cannot account for. Disclosed as a floor rather than priced at zero."""
        session = mod.roll_up_sessions([
            _model_span("titan-embed", input_tokens=1000, output_tokens=None,
                        cache_read_tokens=5000, cache_write_tokens=5000),
        ])[0]
        assert session.cost_is_floor is True

    def test_the_internal_wrapper_is_not_priced_twice(self):
        """The cost sums the same ONE layer the token sums do. Pricing the INTERNAL wrapper
        as well would double every session's cost, the same 3x-class error as the tokens."""
        with_wrapper = mod.roll_up_sessions([
            _span(operation_name="chat", span_kind="INTERNAL", request_model=self.NOVA,
                  span_id="w1", input_tokens=1000, output_tokens=100),
            _model_span(self.NOVA, span_id="c1", input_tokens=1000, output_tokens=100),
        ])[0]
        client_only = mod.roll_up_sessions([
            _model_span(self.NOVA, span_id="c1", input_tokens=1000, output_tokens=100),
        ])[0]
        assert with_wrapper.estimated_cost_usd == client_only.estimated_cost_usd

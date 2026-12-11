"""Cedar policy observability must not publish zeros it never measured - nor hide a real zero.

THE DEFECT. `/api/v1/policies/observability/events` returned
`{"deny_count": 0, "allow_count": 0, "invocations": 0, "errors": 0}` at HTTP 200 from
EVERY failure path, with no `live` field anywhere on the payload. A denied CloudWatch call,
a wrong-region `aws/spans` read, a Logs Insights query still running at its 5s budget and
an account that genuinely recorded no policy decisions were all the same four zeros on the
wire. `govern/PolicyObservability.tsx` badges anything that does not throw as live, so
`/govern/audit` rendered `0 allowed / 0 denied / 0 invocations / 0 ERRORS` next to a
`Live (Policy API)` badge.

It is worse here than almost anywhere else in this product, for a reason outside the
module: **no request path currently evaluates Cedar at all.** A confident zero therefore
reads as "enforcement ran and there was nothing to report" when nothing was measured AND
nothing is enforced.

Two sibling payloads carried the same class of defect and are pinned here too:

  * `/policies/audit/all` returned a bare `List[PolicyAuditEvent]`, and
    `PolicyService.get_audit_events` returns `[]` for an unconfigured table, a failed
    DynamoDB call, unparseable rows AND a genuinely empty trail. The array shape had
    nowhere to say which.
  * `/policies/gateways` returned a hand-built `{"status": "ACTIVE", "name":
    "fsi-agent-kit-gateway"}` row from its `except Exception` - one healthy gateway that
    AWS had never confirmed, invented at the moment AWS could not be asked.

EVERY CASE IS TESTED IN BOTH DIRECTIONS. The failed-read half (`None`, never `0`) is the
obvious one; the MEASURED-ZERO half - a real `0` with `live: True` that must survive the
fix - is the one that gets forgotten, so it has its own test for each payload.
"""

from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

# Never a real AWS account id in a test.
FAKE_ACCOUNT = "123456789012"

DENIED_MESSAGE = (
    f"User: arn:aws:sts::{FAKE_ACCOUNT}:assumed-role/ava-govern-reader/sess-1 is not "
    f"authorized to perform this action on account {FAKE_ACCOUNT}"
)

ENGINE_ID = "pe-test-engine"
GATEWAY_ID = "gw-test-gateway"


def _denied(op: str, code: str = "AccessDeniedException") -> ClientError:
    return ClientError(
        {
            "Error": {"Code": code, "Message": DENIED_MESSAGE},
            "ResponseMetadata": {"HTTPStatusCode": 400},
        },
        op,
    )


# ── doubles ───────────────────────────────────────────────────────────────────────────


class _PageIter:
    """A botocore PageIterator double.

    `core.aws_paging.paginate_bounded` reads `resume_token` AFTER the loop, so a plain
    list or generator fails the walk with an AttributeError instead of exercising the code
    under test. None means "this was every page".
    """

    def __init__(self, pages, resume_token=None):
        self._pages = list(pages)
        self.resume_token = resume_token

    def __iter__(self):
        yield from self._pages


def _pages(pages, resume_token=None):
    return _PageIter(pages, resume_token=resume_token)


class _FakeLogs:
    """A CloudWatch Logs double with scripted Insights outcomes, one per query issued.

    Each entry of `script` is either an exception to raise from `start_query`, or a
    `(status, rows)` pair returned from `get_query_results`. `rows` uses the real
    `[{"field": ..., "value": ...}]` wire shape.
    """

    def __init__(self, script):
        self._script = list(script)
        self.started = 0
        self.queries: list[str] = []

    def start_query(self, **kwargs):
        self.queries.append(kwargs.get("queryString", ""))
        outcome = self._script[self.started]
        self.started += 1
        if isinstance(outcome, BaseException):
            raise outcome
        return {"queryId": f"q-{self.started}"}

    def get_query_results(self, queryId):
        status, rows = self._script[int(queryId.split("-")[1]) - 1]
        return {"status": status, "results": rows}


def _row(**fields):
    return [{"field": k, "value": v} for k, v in fields.items()]


class _FakeCloudWatch:
    """A CloudWatch double for `list_metrics` (paginated) + `get_metric_data`."""

    def __init__(self, series=(), values_by_id=None, list_error=None,
                 data_error=None, resume_token=None):
        self._series = list(series)
        self._values = values_by_id or {}
        self._list_error = list_error
        self._data_error = data_error
        self._resume_token = resume_token
        self.data_calls = 0

    def can_paginate(self, op):
        return True

    def get_paginator(self, op):
        assert op == "list_metrics"
        paginator = MagicMock()
        if self._list_error is not None:
            paginator.paginate.side_effect = self._list_error
        else:
            # Filters on MetricName like the real ListMetrics does. Returning every series
            # for both calls would double-count each one, which is a property of the double
            # rather than of the code under test.
            def _paginate(PaginationConfig=None, Namespace=None, MetricName=None):
                return _pages(
                    [{"Metrics": [m for m in self._series
                                  if m["MetricName"] == MetricName]}],
                    resume_token=self._resume_token,
                )

            paginator.paginate.side_effect = _paginate
        return paginator

    @property
    def meta(self):
        model = MagicMock()
        model.service_name = "cloudwatch"
        client_meta = MagicMock()
        client_meta.service_model = model
        client_meta.method_to_api_mapping = {"list_metrics": "ListMetrics"}
        return client_meta

    def get_metric_data(self, MetricDataQueries, StartTime, EndTime):
        self.data_calls += 1
        if self._data_error is not None:
            raise self._data_error
        return {
            "MetricDataResults": [
                {"Id": q["Id"], "Values": self._values.get(q["Id"], []), "Timestamps": []}
                for q in MetricDataQueries
            ]
        }


def _metric(metric_name, *, engine=ENGINE_ID, policy="deny-pii", tool="lookup"):
    return {
        "Namespace": "AWS/Bedrock-AgentCore",
        "MetricName": metric_name,
        "Dimensions": [
            {"Name": "PolicyEngine", "Value": engine},
            {"Name": "Policy", "Value": policy},
            {"Name": "ToolName", "Value": tool},
            {"Name": "TargetResource", "Value": GATEWAY_ID},
        ],
    }


@pytest.fixture
def pol(monkeypatch):
    """The route module with configuration pinned and the Insights poll sleep removed."""
    from api.routes import policies as module

    monkeypatch.setattr(module.settings, "POLICY_ENGINE_ID", ENGINE_ID)
    monkeypatch.setattr(module.settings, "GATEWAY_ID", GATEWAY_ID)
    monkeypatch.setattr(module.settings, "GATEWAY_ARN", "")
    monkeypatch.setattr(module.settings, "GOVERN_AWS_REGION", "us-east-1")
    # 10 polls x 0.5s per query would make this file take half a minute.
    monkeypatch.setattr(module.time, "sleep", lambda _s: None)
    return module


def _wire(pol, monkeypatch, logs, cw):
    def _client(service, region=None, **kwargs):
        return {"logs": logs, "cloudwatch": cw}[service]

    monkeypatch.setattr(pol.aws_clients, "client", _client)


def _observe(pol, hours=24, limit=50):
    return pol.get_observability_events(hours=hours, limit=limit)


# ══════════════════════════════════════════════════════════════════════════════════════
# /api/v1/policies/observability/events
# ══════════════════════════════════════════════════════════════════════════════════════


def test_observability_failed_reads_report_null_counts_not_zero(pol, monkeypatch):
    """(a) THE FAILED-READ HALF. Every read fails -> live False and every count is None.

    This is the exact payload that used to ship four zeros at HTTP 200 with no liveness
    flag at all. Nothing in it may now be a number: a denied read has no count.
    """
    logs = _FakeLogs([_denied("StartQuery"), _denied("StartQuery")])
    cw = _FakeCloudWatch(list_error=_denied("ListMetrics"))
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    # EXCLUDED, not zeroed - all four, including the `errors` field that never had a source.
    assert result["metrics"] == {
        "deny_count": None,
        "allow_count": None,
        "invocations": None,
        "errors": None,
    }
    assert result["metrics_measured"] == {
        "deny_count": False, "allow_count": False,
        "invocations": False, "errors": False,
    }
    # Three independent reads attempted, none answered. Honest denominator.
    assert result["attempted"] == 3
    assert result["measured"] == 0
    assert result["unmeasured"] == 3
    assert result["skipped"] == 0
    assert result["measured"] + result["unmeasured"] == result["attempted"]
    assert [r["name"] for r in result["reads"]] == [
        "policy_spans", "tool_spans", "decision_metrics",
    ]
    assert all(r["status"] == "unmeasured" for r in result["reads"])
    assert result["events"] == []
    # The actionable part survives; the AWS message tail does not.
    assert "AccessDeniedException" in result["note"]
    assert FAKE_ACCOUNT not in str(result)
    assert "assumed-role" not in str(result)


def test_observability_measured_zero_survives_as_a_real_zero(pol, monkeypatch):
    """(b) THE MEASURED-ZERO HALF - the assertion that gets forgotten.

    All three reads ANSWER and genuinely find nothing. The counts must be real `0`s, not
    None, `live` must be True, and the note must say that zero means zero DECISIONS rather
    than a clean enforcement record - because no request path in this product evaluates
    Cedar, so neither a reassuring nor an alarming reading is supported.
    """
    logs = _FakeLogs([("Complete", []), ("Complete", [])])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is True
    assert result["metrics"] == {
        "deny_count": 0,
        "allow_count": 0,
        "invocations": 0,
        # Still None: no source publishes it even on a fully successful read.
        "errors": None,
    }
    assert result["metrics_measured"]["deny_count"] is True
    assert result["metrics_measured"]["allow_count"] is True
    assert result["metrics_measured"]["invocations"] is True
    assert result["metrics_measured"]["errors"] is False
    # A real zero, of the right type - not None, and not a string.
    assert result["metrics"]["deny_count"] == 0
    assert isinstance(result["metrics"]["deny_count"], int)
    assert result["attempted"] == 3
    assert result["measured"] == 3
    assert result["unmeasured"] == 0
    assert result["skipped"] == 0
    assert "measured zero DECISIONS" in result["note"]
    assert "not evidence that enforcement ran and allowed everything" in result["note"]


def test_observability_zero_valued_metric_series_is_still_a_measured_zero(pol, monkeypatch):
    """A series that EXISTS and sums to zero over the window is a measured zero too.

    EXISTENCE IS NOT COVERAGE, and neither is absence: the series being present says
    nothing, and the 0 it sums to is a measurement that must come back as 0.
    """
    logs = _FakeLogs([("Complete", []), ("Complete", [])])
    cw = _FakeCloudWatch(
        series=[_metric("DenyDecisions")],
        values_by_id={"q1": [0.0]},
    )
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is True
    assert result["metrics"]["deny_count"] == 0
    assert result["metrics"]["allow_count"] == 0
    assert result["metrics"]["invocations"] == 0
    assert result["metrics_measured"]["deny_count"] is True
    # A zero-valued series produces no decision row to show.
    assert result["events"] == []


def test_observability_one_failed_read_of_three_is_a_floor_not_a_total(pol, monkeypatch):
    """(c) THE PARTIAL HALF. Spans answer, metrics do not -> live False, counts None.

    `live` is a FLOOR across independent sources, so one refused read drops it even though
    two answered - and the succeeded/attempted counts say exactly how far the floor is from
    the total.
    """
    logs = _FakeLogs([("Complete", []), ("Complete", [])])
    cw = _FakeCloudWatch(list_error=_denied("ListMetrics"))
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["attempted"] == 3
    assert result["measured"] == 2
    assert result["unmeasured"] == 1
    assert result["measured"] + result["unmeasured"] == result["attempted"]
    # The two reads that answered are named as measured; the one that did not carries why.
    statuses = {r["name"]: r["status"] for r in result["reads"]}
    assert statuses == {
        "policy_spans": "measured",
        "tool_spans": "measured",
        "decision_metrics": "unmeasured",
    }
    reasons = {r["name"]: r["reason"] for r in result["reads"]}
    assert reasons["policy_spans"] is None
    assert "AccessDeniedException" in reasons["decision_metrics"]
    # The unmeasured counts are excluded rather than zeroed.
    assert result["metrics"]["deny_count"] is None
    assert result["metrics"]["invocations"] is None


def test_observability_measured_counts_survive_an_unmeasured_span_read(pol, monkeypatch):
    """(c) THE OTHER PARTIAL. A failed span read must NOT null out counts that were measured.

    The counts come from CloudWatch and the events from `aws/spans`: borrowing one read's
    liveness for the other is exactly the mistake the doctrine forbids. So the real 7 and 2
    survive, flagged measured, while the payload as a whole still reads as a floor.
    """
    logs = _FakeLogs([_denied("StartQuery"), _denied("StartQuery")])
    cw = _FakeCloudWatch(
        series=[_metric("DenyDecisions"), _metric("AllowDecisions")],
        values_by_id={"q1": [7.0], "q2": [2.0]},
    )
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["metrics"]["deny_count"] == 7
    assert result["metrics"]["allow_count"] == 2
    assert result["metrics"]["invocations"] == 9
    assert result["metrics_measured"]["deny_count"] is True
    assert result["attempted"] == 3
    assert result["measured"] == 1
    assert result["unmeasured"] == 2
    # The CloudWatch-derived rows are published because span events were unavailable.
    assert [e["source"] for e in result["events"]] == ["cloudwatch", "cloudwatch"]


def test_observability_insights_query_still_running_is_unmeasured_not_empty(pol, monkeypatch):
    """A query that never reaches Complete is UNMEASURED, not a zero.

    The old loop polled ten times and then tested `status == "Complete" and results`, with
    no else: a still-`Running` query fell through to the same empty-handed path as a query
    that genuinely matched nothing.
    """
    logs = _FakeLogs([("Running", []), ("Running", [])])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["measured"] == 1      # the CloudWatch read answered
    assert result["unmeasured"] == 2    # both span reads did not
    assert "status Running" in result["note"]
    assert result["events"] == []


@pytest.mark.parametrize("status", ["Failed", "Cancelled", "Timeout"])
def test_observability_terminal_insights_failure_is_unmeasured(pol, monkeypatch, status):
    """Failed / Cancelled / Timeout are failures, not empty result sets."""
    logs = _FakeLogs([(status, []), (status, [])])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["unmeasured"] == 2
    assert f"status {status}" in result["note"]


def test_observability_missing_log_group_is_not_a_measured_zero(pol, monkeypatch):
    """A WRONG-REGION read raises the same exception as an absent log group.

    Three region settings disagree in this deployment, so ResourceNotFoundException is the
    single most likely way to read an empty `aws/spans` that is full in the region next
    door. Reporting it as a measured zero would turn a region mistake into a clean bill of
    health.
    """
    missing = _denied("StartQuery", code="ResourceNotFoundException")
    logs = _FakeLogs([missing, missing])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["unmeasured"] == 2
    assert "does not exist in this region" in result["note"]
    assert "not a count of zero" in result["note"]
    # The region is named so the reader can check it against the fleet's region.
    assert result["region"] == "us-east-1"


def test_observability_codeless_transport_failure_is_unmeasured(pol, monkeypatch):
    """A BotoCoreError never reached AWS, so it has no code - and still is not a zero."""
    boom = EndpointConnectionError(endpoint_url="https://logs.example.invalid")
    logs = _FakeLogs([boom, boom])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["unmeasured"] == 2
    assert "EndpointConnectionError" in result["note"]
    # The endpoint URL from the botocore message must not reach the response body.
    assert "logs.example.invalid" not in str(result["metrics"])


def test_observability_unconfigured_engine_skips_rather_than_zeroes(pol, monkeypatch):
    """An empty POLICY_ENGINE_ID must not produce a confident zero, in either direction.

    Two separate traps, both of which used to be silent:

    * The span filter interpolates the id into ``like /{id}/``; with an empty id that is
      ``like //``, which matches EVERY record in the account-wide `aws/spans` log group.
    * The metric discovery filters on the `PolicyEngine` dimension, which an empty id can
      never match - so the counts came back 0 from a configuration gap.
    """
    monkeypatch.setattr(pol.settings, "POLICY_ENGINE_ID", "")
    logs = _FakeLogs([("Complete", [])])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["metrics"]["deny_count"] is None
    assert result["metrics"]["invocations"] is None
    # Only the gateway tool-span fallback was attempted; the other two were SKIPPED, and a
    # skip stays outside the measured/unmeasured partition.
    assert result["attempted"] == 1
    assert result["measured"] == 1
    assert result["unmeasured"] == 0
    assert result["skipped"] == 2
    assert result["measured"] + result["unmeasured"] == result["attempted"]
    assert "POLICY_ENGINE_ID is not configured" in result["note"]
    # The dangerous query was never issued at all.
    assert not any("like //" in q for q in logs.queries)
    assert logs.started == 1


def test_observability_unconfigured_gateway_skips_the_tool_span_fallback(pol, monkeypatch):
    """With no gateway id, account-wide tool spans cannot be attributed to us - so skip."""
    monkeypatch.setattr(pol.settings, "GATEWAY_ID", "")
    monkeypatch.setattr(pol.settings, "GATEWAY_ARN", "")
    logs = _FakeLogs([("Complete", [])])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["attempted"] == 2
    assert result["measured"] == 2
    assert result["skipped"] == 1
    # A disclosed gap does not round up to live.
    assert result["live"] is False
    assert "cannot be attributed to this gateway" in result["note"]
    assert logs.started == 1


def test_observability_a_needless_fallback_is_not_counted_as_a_gap(pol, monkeypatch):
    """Policy spans answered WITH rows, so the tool-span fallback was never needed.

    That is not a skip and must not drag `live` down - otherwise a completely measured
    read would report itself as partial.
    """
    logs = _FakeLogs([
        ("Complete", [_row(**{
            "@timestamp": "2026-10-26 00:00:00.000",
            "decision": "deny",
            "reason": "blocked by policy",
            "policies": "deny-pii",
            "traceId": "abcdef0123456789",
        })]),
    ])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is True
    assert result["attempted"] == 2
    assert result["measured"] == 2
    assert result["skipped"] == 0
    assert [r["name"] for r in result["reads"]] == ["policy_spans", "decision_metrics"]
    assert result["events"][0]["decision"] == "DENY"
    assert result["events"][0]["source"] == "spans"


def test_observability_span_attributes_are_masked_before_they_reach_the_response(
    pol, monkeypatch,
):
    """`determining_policies` is a Cedar policy reference and can arrive as a full ARN."""
    logs = _FakeLogs([
        ("Complete", [_row(**{
            "@timestamp": "2026-10-26 00:00:00.000",
            "decision": "allow",
            "reason": f"matched arn:aws:bedrock-agentcore:us-east-1:{FAKE_ACCOUNT}:policy/p-1",
            "policies": f"arn:aws:bedrock-agentcore:us-east-1:{FAKE_ACCOUNT}:policy/p-1",
            "traceId": "abcdef0123456789",
        })]),
    ])
    cw = _FakeCloudWatch(series=[])
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert FAKE_ACCOUNT not in str(result)
    event = result["events"][0]
    # The ARN collapses to its resource tail, which keeps the policy identifiable.
    assert event["determining_policies"] == "[ARN:p-1]"
    assert "[ARN:p-1]" in event["reason"]


def test_observability_metric_dimensions_are_masked(pol, monkeypatch):
    """CloudWatch dimension values are AWS free text too - `TargetResource` can be an ARN."""
    logs = _FakeLogs([("Complete", []), ("Complete", [])])
    series = [_metric("DenyDecisions", policy=(
        f"arn:aws:bedrock-agentcore:us-east-1:{FAKE_ACCOUNT}:policy/deny-pii"
    ))]
    series[0]["Dimensions"][3]["Value"] = (
        f"arn:aws:bedrock-agentcore:us-east-1:{FAKE_ACCOUNT}:gateway/{GATEWAY_ID}"
    )
    cw = _FakeCloudWatch(series=series, values_by_id={"q1": [4.0]})
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["metrics"]["deny_count"] == 4
    assert FAKE_ACCOUNT not in str(result)
    assert result["events"][0]["gateway_id"] == f"[ARN:{GATEWAY_ID}]"
    assert result["events"][0]["determining_policies"] == "[ARN:deny-pii]"


def test_observability_truncated_metric_discovery_is_not_a_total(pol, monkeypatch):
    """A metric walk that hit its bound is a FLOOR, and must not be misreported as denied.

    `denial_note` asserts "permissions or enablement", which is the wrong sentence for a
    walk that merely stopped at its bound - a misattribution a reader cannot see through.
    """
    logs = _FakeLogs([("Complete", []), ("Complete", [])])
    cw = _FakeCloudWatch(series=[_metric("DenyDecisions")], resume_token="more")
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["metrics"]["deny_count"] is None
    assert result["unmeasured"] == 1
    assert "floor rather than a total" in result["note"]
    assert "permissions or enablement" not in result["note"]


def test_observability_partial_metric_data_batch_keeps_rows_but_nulls_the_count(
    pol, monkeypatch,
):
    """(c) A failed GetMetricData nulls the COUNT while the rows already read stay as a floor.

    The distinction `core.aws_paging` already draws: a short LIST is a floor and can be
    disclosed as one; a short COUNT is simply wrong.
    """
    logs = _FakeLogs([("Complete", []), ("Complete", [])])
    cw = _FakeCloudWatch(
        series=[_metric("DenyDecisions")],
        data_error=_denied("GetMetricData"),
    )
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    assert result["live"] is False
    assert result["metrics"]["deny_count"] is None
    assert result["metrics"]["allow_count"] is None
    assert result["metrics"]["invocations"] is None
    assert result["unmeasured"] == 1
    assert "AccessDeniedException on cloudwatch:GetMetricData" in result["note"]
    assert FAKE_ACCOUNT not in str(result)


def test_observability_errors_is_never_a_number(pol, monkeypatch):
    """`errors` had no source and never did, so it ships null on EVERY path.

    `0 ERRORS` under a Live badge was a literal that no read ever wrote to.
    """
    logs = _FakeLogs([("Complete", []), ("Complete", [])])
    cw = _FakeCloudWatch(series=[_metric("DenyDecisions")], values_by_id={"q1": [5.0]})
    _wire(pol, monkeypatch, logs, cw)

    result = _observe(pol)

    # Fully live read, real non-zero counts - and `errors` is STILL not a number.
    assert result["live"] is True
    assert result["metrics"]["deny_count"] == 5
    assert result["metrics"]["errors"] is None
    assert result["metrics_measured"]["errors"] is False
    assert "`errors` is not measured" in result["note"]


def test_observability_never_zeroes_a_count_on_any_path(pol, monkeypatch):
    """A sweep of the failure shapes: none of them may put a 0 in `metrics`.

    The defect was that EVERY failure path produced the same four zeros, so the regression
    gate is the negative across all of them rather than one case at a time.
    """
    failures = [
        ("denied", _denied("StartQuery"), _denied("ListMetrics")),
        ("throttled", _denied("StartQuery", code="ThrottlingException"),
         _denied("ListMetrics", code="ThrottlingException")),
        ("missing-group", _denied("StartQuery", code="ResourceNotFoundException"),
         _denied("ListMetrics", code="ResourceNotFoundException")),
        ("transport", EndpointConnectionError(endpoint_url="https://x.invalid"),
         EndpointConnectionError(endpoint_url="https://y.invalid")),
    ]
    for label, log_exc, cw_exc in failures:
        logs = _FakeLogs([log_exc, log_exc])
        cw = _FakeCloudWatch(list_error=cw_exc)
        _wire(pol, monkeypatch, logs, cw)

        result = _observe(pol)

        assert result["live"] is False, label
        assert all(v is None for v in result["metrics"].values()), label
        assert 0 not in result["metrics"].values(), label
        assert result["unmeasured"] == 3, label
        assert FAKE_ACCOUNT not in str(result), label


# ══════════════════════════════════════════════════════════════════════════════════════
# /api/v1/policies/audit/all
# ══════════════════════════════════════════════════════════════════════════════════════


class _FakeAuditStore:
    """A PolicyService double exposing only what `_audit_envelope` reads.

    `_table_ok` / `_audit_truncated` are the service's own disclosure flags, set by
    `_mark_table_ok` / `_mark_table_failed` and by the bounded sweep. They are the only
    signal that survives `get_audit_events` swallowing its exception and returning `[]`.
    """

    def __init__(self, *, table_name="fsi-control-plane-policies", table_ok=True,
                 truncated=False, events=()):
        self.table_name = table_name
        self._table_ok = table_ok
        self._audit_truncated = truncated
        self._events = list(events)

    def get_audit_events(self, policy_id=None, action_filter=None, limit=50):
        return self._events[:limit]


def _audit_event(pol, policy_id="pol-1"):
    from models.policy import AuditActionTaken, PolicyAuditEvent, ResourceType, RuleType

    return PolicyAuditEvent(
        policy_id=policy_id,
        policy_name="deny-pii",
        resource_type=ResourceType.GATEWAY,
        resource_id=GATEWAY_ID,
        rule_type=RuleType.DENY,
        action_taken=AuditActionTaken.ENFORCED,
        target="lookup",
        details="blocked",
    )


def test_audit_all_failed_store_read_reports_unknown_not_empty(pol, monkeypatch):
    """(a) THE FAILED-READ HALF. The store did not answer -> live False, count None.

    `get_audit_events` returns `[]` for a failed DynamoDB call, and the bare-array wire
    shape had nowhere to say so - which is how "we could not read the audit trail" came to
    render as "there is no audit trail" under a `Live (Policy API)` badge.
    """
    store = _FakeAuditStore(table_ok=False)
    monkeypatch.setattr(pol, "get_service", lambda: store)

    result = pol.get_all_audit_events(action=None, limit=50)

    assert result["live"] is False
    assert result["count"] is None          # UNKNOWN, not zero
    assert result["events"] == []
    assert result["attempted"] == 1
    assert result["measured"] == 0
    assert result["unmeasured"] == 1
    assert result["measured"] + result["unmeasured"] == result["attempted"]
    assert result["source"] == "unavailable-fallback"
    assert "not an empty trail, and not a count of zero" in result["note"]


def test_audit_all_measured_zero_survives_as_a_real_zero(pol, monkeypatch):
    """(b) THE MEASURED-ZERO HALF. The store answered and holds nothing -> 0, live True."""
    store = _FakeAuditStore(table_ok=True, events=[])
    monkeypatch.setattr(pol, "get_service", lambda: store)

    result = pol.get_all_audit_events(action=None, limit=50)

    assert result["live"] is True
    assert result["count"] == 0
    assert isinstance(result["count"], int)
    assert result["count_is_floor"] is False
    assert result["measured"] == 1
    assert result["unmeasured"] == 0
    assert "measured zero, not a failed read" in result["note"]


def test_audit_all_truncated_sweep_is_a_floor(pol, monkeypatch):
    """(c) THE PARTIAL HALF. The sweep stopped at its page cap -> live False, count a floor."""
    store = _FakeAuditStore(table_ok=True, truncated=True,
                            events=[_audit_event(pol), _audit_event(pol, "pol-2")])
    monkeypatch.setattr(pol, "get_service", lambda: store)

    result = pol.get_all_audit_events(action=None, limit=50)

    assert result["live"] is False
    assert result["count"] == 2
    assert result["count_is_floor"] is True
    assert result["attempted"] == 1
    assert result["measured"] == 0
    assert result["unmeasured"] == 1
    assert "NOT necessarily the newest that exist" in result["note"]
    # The rows themselves are kept: a short LIST is a floor, unlike a short count.
    assert len(result["events"]) == 2


def test_audit_all_unconfigured_table_was_never_attempted(pol, monkeypatch):
    """No table configured means NO read was made, so there is no denominator at all."""
    store = _FakeAuditStore(table_name="", table_ok=None)
    monkeypatch.setattr(pol, "get_service", lambda: store)

    result = pol.get_all_audit_events(action=None, limit=50)

    assert result["live"] is False
    assert result["count"] is None
    assert result["attempted"] == 0
    assert result["measured"] == 0
    assert result["unmeasured"] == 0
    assert "POLICIES_TABLE_NAME is not configured" in result["note"]


def test_audit_all_a_full_page_is_disclosed_as_a_floor(pol, monkeypatch):
    """Exactly `limit` rows says nothing about how many more exist - so it is a floor.

    The read itself succeeded, so `live` stays True; what is bounded is the caller's own
    page, and that is disclosed rather than presented as a total.
    """
    store = _FakeAuditStore(table_ok=True, events=[_audit_event(pol) for _ in range(3)])
    monkeypatch.setattr(pol, "get_service", lambda: store)

    result = pol.get_all_audit_events(action=None, limit=3)

    assert result["live"] is True
    assert result["count"] == 3
    assert result["count_is_floor"] is True
    assert "the count is a floor" in result["note"]


def test_audit_all_envelope_validates_against_its_response_model(pol, monkeypatch):
    """The declared `response_model` must actually accept both halves of the shape.

    A `count: int` would have made the unmeasured half a 500 instead of a null, so this
    pins `Optional[int]` on the model rather than only in the handler.
    """
    for store in (
        _FakeAuditStore(table_ok=False),
        _FakeAuditStore(table_ok=True, events=[]),
        _FakeAuditStore(table_ok=True, events=[_audit_event(pol)]),
        _FakeAuditStore(table_name="", table_ok=None),
    ):
        monkeypatch.setattr(pol, "get_service", lambda s=store: s)
        envelope = pol.PolicyAuditEnvelope(**pol.get_all_audit_events(action=None, limit=50))
        assert envelope.measured + envelope.unmeasured == envelope.attempted


# ══════════════════════════════════════════════════════════════════════════════════════
# /api/v1/policies/gateways
# ══════════════════════════════════════════════════════════════════════════════════════


def _agentcore(pages=None, error=None, resume_token=None):
    client = MagicMock()
    client.can_paginate.return_value = True
    paginator = MagicMock()
    if error is not None:
        paginator.paginate.side_effect = error
    else:
        paginator.paginate.return_value = _pages(pages or [], resume_token=resume_token)
    client.get_paginator.return_value = paginator
    client.meta.service_model.service_name = "bedrock-agentcore-control"
    client.meta.method_to_api_mapping = {"list_gateways": "ListGateways"}
    return client


def test_gateways_never_fabricate_an_active_gateway_on_failure(pol, monkeypatch):
    """(a) THE FAILED-READ HALF. A refused ListGateways returns NOTHING, not one ACTIVE row.

    The deleted fallback invented `{"name": "fsi-agent-kit-gateway", "status": "ACTIVE"}` -
    an assertion that the policy attachment target is up, made at the exact moment AWS
    could not be asked, with no liveness flag for a caller to notice.
    """
    monkeypatch.setattr(
        pol.aws_clients, "client",
        lambda *a, **kw: _agentcore(error=_denied("ListGateways")),
    )

    result = pol.list_gateways()

    assert result["gateways"] == []
    assert result["live"] is False
    assert result["source"] == "unavailable-fallback"
    assert result["attempted"] == 0
    assert result["measured"] == 0
    assert result["unmeasured"] == 0
    # Nothing resembling the fabricated row, by name or by claim.
    assert "fsi-agent-kit-gateway" not in str(result)
    assert "ACTIVE" not in str(result["gateways"])
    assert "AccessDeniedException" in result["note"]
    assert FAKE_ACCOUNT not in str(result)


def test_gateways_measured_zero_survives_as_an_empty_measured_list(pol, monkeypatch):
    """(b) THE MEASURED-ZERO HALF. AWS answered and the account holds no gateways."""
    monkeypatch.setattr(
        pol.aws_clients, "client",
        lambda *a, **kw: _agentcore(pages=[{"items": []}]),
    )

    result = pol.list_gateways()

    assert result["gateways"] == []
    assert result["live"] is True
    assert result["source"] == "bedrock-agentcore-control:ListGateways"
    assert result["attempted"] == 0
    assert result["measured"] == 0
    assert "measured zero, not a failed read" in result["note"]


def test_gateways_measured_rows_partition_and_skip_deleting(pol, monkeypatch):
    """A completed walk: every surviving row is measured, and the buckets partition."""
    monkeypatch.setattr(
        pol.aws_clients, "client",
        lambda *a, **kw: _agentcore(pages=[{"items": [
            {"gatewayId": "gw-1", "name": "one", "status": "READY",
             "description": "main"},
            {"gatewayId": "gw-2", "name": "two", "status": "DELETING"},
            {"name": "no-id", "status": "READY"},
        ]}]),
    )

    result = pol.list_gateways()

    assert [g["gateway_id"] for g in result["gateways"]] == ["gw-1"]
    assert result["live"] is True
    assert result["attempted"] == 1
    assert result["measured"] == 1
    assert result["unmeasured"] == 0
    assert result["measured"] + result["unmeasured"] == result["attempted"]
    assert result["note"] is None


def test_gateways_truncated_walk_is_not_live(pol, monkeypatch):
    """(c) THE PARTIAL HALF. A bounded walk is a floor, so it is not published as a total."""
    monkeypatch.setattr(
        pol.aws_clients, "client",
        lambda *a, **kw: _agentcore(
            pages=[{"items": [{"gatewayId": "gw-1", "status": "READY"}]}],
            resume_token="more",
        ),
    )

    result = pol.list_gateways()

    assert result["live"] is False
    assert result["gateways"] == []
    assert result["attempted"] == 0
    assert "could not be read" in result["note"]


# ══════════════════════════════════════════════════════════════════════════════════════
# the write handlers in the same module published raw AWS errors
# ══════════════════════════════════════════════════════════════════════════════════════


def test_write_handler_500_publishes_a_code_not_an_account_id(pol, monkeypatch):
    """`HTTPException(detail=str(e))` sent the caller's own ARN and account id to a browser.

    Found while auditing this module's `except Exception` blocks for masking. The read
    paths were already careful; the write paths interpolated the botocore message into
    both the response body AND `logger.error`.
    """
    from fastapi import HTTPException

    client = MagicMock()
    client.create_policy_engine.side_effect = _denied("CreatePolicyEngine")
    monkeypatch.setattr(pol.aws_clients, "client", lambda *a, **kw: client)

    with pytest.raises(HTTPException) as excinfo:
        pol.create_policy_engine(pol.CreateEngineRequest(name="e1"))

    assert excinfo.value.status_code == 500
    # The actionable part survives; the identifiers do not.
    assert excinfo.value.detail == "AccessDeniedException"
    assert FAKE_ACCOUNT not in str(excinfo.value.detail)
    assert "assumed-role" not in str(excinfo.value.detail)


def test_safe_detail_keeps_the_role_name_and_drops_the_account_id(pol):
    """A codeless failure still has to be diagnosable, and still must not carry an account.

    The 409 attach path deliberately publishes the AWS message because the GATEWAY's role
    name is the remediation target. `mask_arn_in_text` collapses an ARN to its resource
    tail, so the role name survives while the account id and full ARN do not.
    """
    masked = pol.mask_aws_error(
        f"Access denied while calling GetPolicyEngine as "
        f"arn:aws:iam::{FAKE_ACCOUNT}:role/gw-execution-role"
    )
    assert "gw-execution-role" in masked
    assert FAKE_ACCOUNT not in masked

    # And the generic helper prefers the contractual code over any message at all.
    assert pol._safe_detail(_denied("UpdateGateway")) == "AccessDeniedException"
    assert FAKE_ACCOUNT not in pol._safe_detail(RuntimeError(DENIED_MESSAGE))


# ══════════════════════════════════════════════════════════════════════════════════════
# shape invariants shared by all three payloads
# ══════════════════════════════════════════════════════════════════════════════════════


def test_all_three_payloads_carry_their_own_honest_degrade_triple(pol, monkeypatch):
    """No payload borrows another's liveness flag: each one computes its own.

    All three are made to fail INDEPENDENTLY in the same process, and each must report its
    own `live` / `source` / `note` plus a partition that adds up.
    """
    logs = _FakeLogs([_denied("StartQuery"), _denied("StartQuery")])
    cw = _FakeCloudWatch(list_error=_denied("ListMetrics"))
    _wire(pol, monkeypatch, logs, cw)
    observability = _observe(pol)

    monkeypatch.setattr(pol, "get_service", lambda: _FakeAuditStore(table_ok=True, events=[]))
    audit = pol.get_all_audit_events(action=None, limit=50)

    monkeypatch.setattr(
        pol.aws_clients, "client",
        lambda *a, **kw: _agentcore(error=_denied("ListGateways")),
    )
    gateways = pol.list_gateways()

    for name, payload in (("observability", observability), ("audit", audit),
                          ("gateways", gateways)):
        assert set(payload) >= {
            "live", "source", "note", "attempted", "measured", "unmeasured",
        }, name
        assert isinstance(payload["live"], bool), name
        assert payload["measured"] + payload["unmeasured"] == payload["attempted"], name
        assert FAKE_ACCOUNT not in str(payload), name

    # The audit store answered while the other two did not - no flag was borrowed.
    assert observability["live"] is False
    assert gateways["live"] is False
    assert audit["live"] is True

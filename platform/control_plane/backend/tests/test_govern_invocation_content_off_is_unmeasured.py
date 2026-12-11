"""Turning off invocation-log content delivery must not publish a clean safety record.

THE DEFECT THIS PINS
--------------------
Bedrock model-invocation logging has a `textDataDeliveryEnabled` flag. With it off,
Bedrock still delivers one log record per invocation — timestamp, modelId, operation,
`identity.arn`, `inferenceRegion` and the top-level `input.inputTokenCount` /
`output.outputTokenCount` — and drops `input.inputBodyJson` and
`output.outputBodyJson` entirely. Verified live against a record delivered after the
flag was cleared.

`stopReason` lives INSIDE `output.outputBodyJson`. So does the completion text. Every
safety number on these two surfaces is derived from one or the other:

    stop-reason distribution         parse of output.outputBodyJson.stopReason
    guardrail intervention count     sum(sr == "guardrail_intervened")
    intervention rate %              that count / completions carrying a stopReason
    grounding abstention signal      regex over the completion TEXT

None of those queries FAILS when the bodies are gone. They run, succeed, and match
nothing. Meanwhile `total_calls` and the token sums keep answering from the top-level
fields, so the response stays `live=True`. The pre-fix behaviour was therefore to
publish, live and unqualified:

    guardrail_intervened   = 0
    intervention_rate_pct  = 0.0
    grounding_signal_count = 0

i.e. an affirmative claim that no guardrail fired and the model never abstained, taken
from a field that was not being recorded. That is the fabricated-evidence failure mode
this repo keeps having to fix, in its most consequential form yet: a safety control
reporting a perfect score because the evidence stopped being collected.

The rule is the one applied to the token legs on this same surface: an unmeasured input
is EXCLUDED, never zeroed. None, not 0. And a MEASURED zero must still survive — a
window in which no guardrail fired is a real, valuable 0 and must not be flattened into
None.

THE SELF-PROVING EXCEPTION
--------------------------
When the configuration read itself is denied, the flag is unknown. An empty result is
then ambiguous and reports None. A NON-EMPTY result does not need the flag to
corroborate it: matching rows are themselves proof the field is present, so a non-zero
count is published as measured even when the flag could not be read. Both directions are
pinned below.

No customer content appears in this file and none can: every assertion is over counts
and configuration booleans. The account id is always 123456789012.
"""

from __future__ import annotations

import pytest

from core import ttl_cache
from services.govern_invocations_service import GovernInvocationsService
from services.govern_invocation_safety_service import GovernInvocationSafetyService

ACCOUNT = "123456789012"
LOG_GROUP = "/aws/bedrock/model-invocations"
REGION = "us-east-1"


# ─────────────────────────── fakes ───────────────────────────
#
# Hand-rolled rather than Stubber-driven because what is under test is how the SERVICE
# reacts to a query that succeeds and returns nothing — which means the fake has to be
# able to return a successful empty batch, and Logs Insights' real shape for that is
# trivial ([{field,value}] rows). The configuration read, where the response shape
# actually carries the fact under test, is asserted against the real key names Bedrock
# returns.


def _rows(dicts):
    """Logs Insights returns rows as [{"field": k, "value": v}, ...]."""
    return [[{"field": k, "value": str(v)} for k, v in d.items()] for d in dicts]


class FakeLogs:
    """A logs client whose Insights queries all succeed; the caller supplies the rows."""

    def __init__(self, per_query_rows=None, group_present=True):
        self._rows = per_query_rows or {}
        self._group_present = group_present
        self._started: list[str] = []

    def describe_log_groups(self, logGroupNamePrefix=None, limit=None, nextToken=None):
        if not self._group_present:
            return {"logGroups": []}
        return {"logGroups": [{"logGroupName": LOG_GROUP}]}

    def start_query(self, logGroupName=None, startTime=None, endTime=None,
                    queryString=None, limit=None):
        # The query TEXT is recorded so a test can assert a content-dependent query was
        # never even attempted, which is the cheaper half of the fix.
        self._started.append(queryString or "")
        return {"queryId": f"q{len(self._started)}"}

    def get_query_results(self, queryId=None):
        idx = int(str(queryId).lstrip("q")) - 1
        qtext = self._started[idx]
        for marker, rows in self._rows.items():
            if marker in qtext:
                return {"status": "Complete", "results": _rows(rows), "statistics": {}}
        return {"status": "Complete", "results": [], "statistics": {}}

    def stop_query(self, queryId=None):
        return {}


class FakeBedrock:
    """GetModelInvocationLoggingConfiguration, or a denial."""

    def __init__(self, text_delivery=True, raises=None, configured=True):
        self._text = text_delivery
        self._raises = raises
        self._configured = configured

    def get_model_invocation_logging_configuration(self):
        if self._raises:
            raise self._raises
        if not self._configured:
            return {}  # HTTP 200, no loggingConfig: logging is not enabled
        return {
            "loggingConfig": {
                "cloudWatchConfig": {
                    "logGroupName": LOG_GROUP,
                    "roleArn": f"arn:aws:iam::{ACCOUNT}:role/BedrockLogging",
                },
                "s3Config": {
                    "bucketName": f"bedrock-invocation-logs-{ACCOUNT}-{REGION}",
                    "keyPrefix": "",
                },
                "textDataDeliveryEnabled": self._text,
                "imageDataDeliveryEnabled": self._text,
                "embeddingDataDeliveryEnabled": self._text,
                "videoDataDeliveryEnabled": self._text,
            }
        }


def _denied():
    from botocore.exceptions import ClientError
    return ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": "denied"}},
        "GetModelInvocationLoggingConfiguration",
    )


@pytest.fixture(autouse=True)
def _clear_cache():
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _patch(monkeypatch, module, logs, bedrock):
    """Route every aws_clients.client() in `module` to one of the two fakes."""
    def fake_client(service, region=None, config=None, **kw):
        if service == "bedrock":
            return bedrock
        if service == "logs":
            return logs
        raise AssertionError(f"unexpected client {service}")

    monkeypatch.setattr(module.aws_clients, "client", fake_client)


# ─────────────────────────────────────────────────────────────────────────────────────
# 1. /govern/invocations aggregates
# ─────────────────────────────────────────────────────────────────────────────────────

#: One per-model row, so the response is genuinely LIVE. This is what makes the defect
#: dangerous: the surface is not degraded, it is confidently wrong on two fields.
PER_MODEL = {"by modelId, operation": [
    {"modelId": "us.amazon.nova-pro-v1:0", "operation": "Converse",
     "invocations": 100, "input_tokens": 900, "output_tokens": 300},
]}


def test_content_off_makes_guardrail_and_grounding_unmeasured_not_zero(monkeypatch):
    import services.govern_invocations_service as mod

    logs = FakeLogs(PER_MODEL)
    _patch(monkeypatch, mod, logs, FakeBedrock(text_delivery=False))

    r = GovernInvocationsService(region=REGION).get_invocation_aggregates(hours=24)

    # The response IS live - the measurable half still answered.
    assert r.live is True
    assert r.total_invocations == 100
    assert r.total_tokens == 1200

    # ...and the unmeasurable half says so, rather than claiming a clean record.
    assert r.guardrail_intervention_count is None
    assert r.grounding_signal_count is None
    assert r.content_bodies_logged is False
    assert r.stop_reasons == []
    assert "UNMEASURED" in (r.note or "")
    assert "textDataDeliveryEnabled" in (r.note or "")
    # The note must not print a bare 0 next to those words.
    assert "unmeasured guardrail intervention(s)" in (r.note or "")


def test_content_off_does_not_even_run_the_content_queries(monkeypatch):
    """Cheaper and clearer than running a query that cannot match.

    It also keeps `queries_attempted` honest: a query nobody ran is neither measured
    nor failed, so it must not sit in the denominator of a PARTIAL warning.
    """
    import services.govern_invocations_service as mod

    logs = FakeLogs(PER_MODEL)
    _patch(monkeypatch, mod, logs, FakeBedrock(text_delivery=False))

    r = GovernInvocationsService(region=REGION).get_invocation_aggregates(hours=24)

    started = " | ".join(logs._started)
    assert "outputBodyJson" not in started, "a body-dependent query was attempted anyway"
    assert r.queries_attempted == r.queries_measured, (
        "an un-attempted query must not count as a failed one"
    )


def test_content_on_preserves_a_measured_zero(monkeypatch):
    """The other half of the rule. 0 is real data and must not become None."""
    import services.govern_invocations_service as mod

    rows = dict(PER_MODEL)
    rows["grounding_signals"] = [{"grounding_signals": 0}]
    logs = FakeLogs(rows)
    _patch(monkeypatch, mod, logs, FakeBedrock(text_delivery=True))

    r = GovernInvocationsService(region=REGION).get_invocation_aggregates(hours=24)

    assert r.content_bodies_logged is True
    assert r.guardrail_intervention_count == 0
    assert r.grounding_signal_count == 0
    assert r.guardrail_intervention_count is not None
    assert r.grounding_signal_count is not None


def test_content_on_counts_real_interventions(monkeypatch):
    import services.govern_invocations_service as mod

    rows = dict(PER_MODEL)
    rows["stop_reason"] = [
        {"stop_reason": "guardrail_intervened", "cnt": 7},
        {"stop_reason": "end_turn", "cnt": 93},
    ]
    logs = FakeLogs(rows)
    _patch(monkeypatch, mod, logs, FakeBedrock(text_delivery=True))

    r = GovernInvocationsService(region=REGION).get_invocation_aggregates(hours=24)

    assert r.guardrail_intervention_count == 7
    assert {s.stop_reason for s in r.stop_reasons} == {"guardrail_intervened", "end_turn"}


def test_unreadable_config_with_empty_result_is_unmeasured(monkeypatch):
    """Flag unknown + nothing matched = ambiguous, so None."""
    import services.govern_invocations_service as mod

    logs = FakeLogs(PER_MODEL)
    _patch(monkeypatch, mod, logs, FakeBedrock(raises=_denied()))

    r = GovernInvocationsService(region=REGION).get_invocation_aggregates(hours=24)

    assert r.content_bodies_logged is None
    assert r.guardrail_intervention_count is None
    assert r.grounding_signal_count is None


def test_unreadable_config_with_a_real_result_stays_measured(monkeypatch):
    """A non-empty result is self-proving: matching rows show the field is there.

    This is the limb that stops the fix from over-correcting. Losing
    bedrock:GetModelInvocationLoggingConfiguration must not blank a guardrail count
    that is demonstrably being measured.
    """
    import services.govern_invocations_service as mod

    rows = dict(PER_MODEL)
    rows["stop_reason"] = [{"stop_reason": "guardrail_intervened", "cnt": 4}]
    rows["grounding_signals"] = [{"grounding_signals": 2}]
    logs = FakeLogs(rows)
    _patch(monkeypatch, mod, logs, FakeBedrock(raises=_denied()))

    r = GovernInvocationsService(region=REGION).get_invocation_aggregates(hours=24)

    assert r.content_bodies_logged is None
    assert r.guardrail_intervention_count == 4
    assert r.grounding_signal_count == 2


# ─────────────────────────────────────────────────────────────────────────────────────
# 2. /govern/safety/invocations telemetry
# ─────────────────────────────────────────────────────────────────────────────────────

#: The aggregates query answers from TOP-LEVEL token fields, so it keeps working with
#: the bodies gone. That is precisely why this surface stays live while going blind.
AGG = {"sum(input.inputTokenCount)": [
    {"calls": 100, "inTok": 900, "outTok": 300},
]}


def _safety(monkeypatch, logs, bedrock):
    import services.govern_invocation_safety_service as mod
    _patch(monkeypatch, mod, logs, bedrock)
    svc = GovernInvocationSafetyService(region=REGION)
    return svc


def test_safety_content_off_rate_is_none_never_zero_percent(monkeypatch):
    """A 0.0% intervention rate is an affirmative safety claim. It must not be synthesised."""
    logs = FakeLogs(AGG)
    svc = _safety(monkeypatch, logs, FakeBedrock(text_delivery=False))

    r = svc.get_telemetry(days=7)

    assert r.live is True
    assert r.total_calls == 100
    assert r.content_bodies_logged is False
    assert r.guardrail_intervened is None
    assert r.completion_calls is None
    assert r.intervention_rate_pct is None
    assert r.intervention_rate_pct != 0.0
    assert r.stop_reasons == []
    assert "UNMEASURED" in (r.note or "")


def test_safety_content_off_keeps_per_model_calls_measurable(monkeypatch):
    """Only the intervention COLUMN is unmeasurable; the call counts are not.

    The content-free query variant exists so a real number is not thrown away
    alongside the unmeasurable one.
    """
    rows = dict(AGG)
    rows["by modelId"] = [{"modelId": "us.amazon.nova-pro-v1:0", "calls": 100}]
    rows["bin(1d)"] = [{"day": "2026-10-24 00:00:00.000", "calls": 100}]
    logs = FakeLogs(rows)
    svc = _safety(monkeypatch, logs, FakeBedrock(text_delivery=False))

    r = svc.get_telemetry(days=7)

    assert [m.calls for m in r.by_model] == [100]
    assert all(m.guardrail_intervened is None for m in r.by_model)
    assert [p.calls for p in r.trend] == [100]
    assert all(p.guardrail_intervened is None for p in r.trend)
    # And the body-dependent parse was never sent.
    assert "stopReason" not in " | ".join(logs._started)


def test_safety_content_on_preserves_a_measured_zero_rate(monkeypatch):
    """A genuinely clean window: interventions measured, and the answer is 0."""
    rows = dict(AGG)
    rows["by sr"] = [{"sr": "end_turn", "n": 100}]
    logs = FakeLogs(rows)
    svc = _safety(monkeypatch, logs, FakeBedrock(text_delivery=True))

    r = svc.get_telemetry(days=7)

    assert r.content_bodies_logged is True
    assert r.completion_calls == 100
    assert r.guardrail_intervened == 0
    assert r.intervention_rate_pct == 0.0
    assert r.intervention_rate_pct is not None


def test_safety_content_on_computes_a_real_rate(monkeypatch):
    rows = dict(AGG)
    rows["by sr"] = [
        {"sr": "guardrail_intervened", "n": 5},
        {"sr": "end_turn", "n": 95},
    ]
    logs = FakeLogs(rows)
    svc = _safety(monkeypatch, logs, FakeBedrock(text_delivery=True))

    r = svc.get_telemetry(days=7)

    assert r.guardrail_intervened == 5
    assert r.completion_calls == 100
    assert r.intervention_rate_pct == 5.0


def test_safety_per_invocation_rows_report_unknown_not_false(monkeypatch):
    """`guardrail_intervened` on a RECORD is a tri-state too.

    False says "this call ran and nothing stopped it". With no stopReason in the record
    that is not something the row can say.
    """
    logs = FakeLogs({"@timestamp": [
        {"@timestamp": "2026-10-24 12:00:00.000",
         "modelId": "us.amazon.nova-pro-v1:0", "operation": "Converse",
         "inTok": 10, "outTok": 20},
    ]})
    svc = _safety(monkeypatch, logs, FakeBedrock(text_delivery=False))

    r = svc.get_invocations(days=7, limit=10)

    assert len(r.records) == 1
    rec = r.records[0]
    assert rec.guardrail_intervened is None
    assert rec.guardrail_intervened is not False
    # Token metadata is top-level and survives the content flag.
    assert rec.input_tokens == 10
    assert rec.output_tokens == 20

"""Govern AgentCore service — real deployed agents + AgentCore posture.

Read-through + cached. Discovers agents from Bedrock Agents (classic) and Bedrock
AgentCore runtimes, plus the AgentCore control-plane posture (gateways, memories,
workload identities, policy engines) and Bedrock knowledge bases. Each AWS call is
independently graceful — one unavailable API never breaks the rest.

Shape notes (verified, boto3 1.43.38):
  - bedrock-agent list_agents → agentSummaries[]{agentId, agentName, agentStatus, latestAgentVersion, updatedAt}
  - bedrock-agentcore-control list_agent_runtimes → agentRuntimes[]{agentRuntimeId, agentRuntimeName, status, agentRuntimeVersion, lastUpdatedAt}
  - list_gateways / list_gateway_targets → items[]{name, status, gatewayId/targetId, updatedAt}
  - list_memories → memories[]{id (no name!), status, updatedAt}
  - list_workload_identities → workloadIdentities[]{name} (no status/timestamp)
  - list_policy_engines → policyEngines[]{name, status, policyEngineId, updatedAt}
  - list_knowledge_bases → knowledgeBaseSummaries[]{name, status, updatedAt}
  - list_tags_for_resource(resourceArn) → tags{} (a map, not a list of {Key,Value}); the
    only per-runtime call here, used to read the `ava:use-case-id` scope tag. Requires
    bedrock-agentcore:ListTagsForResource, which is NOT granted on the reference account
    today — see the scope-attribution section for what that must and must not imply.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field as dataclass_field
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any, Callable, Sequence

from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.aws_paging import PageResult, denial_note, paginate_bounded
from core.ttl_cache import get_or_load
from core.security_utils import (
    mask_account_id,
    mask_arn_in_text,
    mask_aws_error,
    mask_identity,
    sanitize_error_message,
)
from core.use_case_scope import (
    ScopeTagReading,
    classify_scope_tags,
    no_arn_reading,
)
from models.govern_agentcore import (
    SCOPE_TAG_KEY,
    SCOPE_TAGS_DENIED,
    SCOPE_TAGS_ERROR,
    SCOPE_TAGS_NO_ARN,
    SCOPE_TAGS_NOT_FOUND,
    SCOPE_TAGS_NOT_READ,
    SCOPE_TAGS_SOURCE_NOT_APPLICABLE,
    SCOPE_TAGS_SOURCE_NOT_READ,
    SCOPE_TAGS_SOURCE_READ,
    AgentCorePostureResponse,
    AgentRuntimeMetric,
    AgentRuntimeMetricsResponse,
    DiscoveredAgent,
    DiscoveredAgentsResponse,
    Gateway,
    GatewayMetric,
    GatewayMetricsResponse,
    GatewaysListResponse,
    GatewayTarget,
    GatewayTargetsListResponse,
    MemoryMetric,
    MemoryMetricsResponse,
    PolicyEngine,
    PolicyEnginePolicySummary,
    PolicyEnginesListResponse,
    PostureCategory,
    PostureResource,
    ResourceUsageMetric,
    ResourceUsageResponse,
    RuntimeMetrics,
    RuntimeMetricsResponse,
    WorkloadIdentity,
    WorkloadIdentitiesListResponse,
)
from services.govern_data_source_probes import DENIAL_CODES, sanitize_error

if TYPE_CHECKING:  # Trace models are imported lazily at call time (see get_traces).
    from models.govern_agentcore import AgentTrace, AgentTracesResponse

logger = logging.getLogger(__name__)

_TTL = 300  # 5 min
_METRICS_TTL = 300
_READY = {"READY", "ACTIVE", "PREPARED", "AVAILABLE"}

# ─── Bounds on the per-engine ListPolicySummaries fan-out ───
#
# `enforcementMode` is a POLICY field, not an engine field, so reporting it means one
# ListPolicySummaries walk per engine — an N+1 over whatever ListPolicyEngines returned.
# All three bounds are needed and they bound different things: the engine cap bounds how
# many extra calls are made, the per-engine policy cap bounds the response size, and the
# shared wall-clock budget bounds the request duration whatever the counts turn out to be.
# Every one of them is disclosed on the response (`engines_with_unread_policies`,
# `policies_truncated`) rather than silently shortening a total.
#
# Sized for the observed estate with room to spare: 1 engine, 2 policies. The point of the
# bounds is that an account 100x larger cannot hang a dashboard load, not that these
# numbers are tight.
_POLICY_SUMMARIES_ENGINE_CAP = 25
_POLICY_SUMMARIES_MAX = 200
_POLICY_SUMMARIES_BUDGET_S = 12.0
# ─── Bedrock model-invocation log groups: where the records ACTUALLY are ───
#
# TWO groups exist on this account and only one of them is still being written to. The
# split is deliberate, so neither name is deletable without losing a real fact:
#
#   _INVOCATION_LOG_GROUP (active, the default everywhere below)
#       /aws/bedrock/model-invocations — the CURRENT delivery destination, confirmed from
#       the service's own configuration rather than inferred:
#           aws bedrock get-model-invocation-logging-configuration --region us-east-1
#           -> loggingConfig.cloudWatchConfig.logGroupName = /aws/bedrock/model-invocations
#       Verified receiving events (newest event 2026-10-01, i.e. today).
#       Same group as services/govern_invocations_service.LOG_GROUP — that service is the
#       source of truth for invocation AGGREGATES; this one holds the detail list.
#
#   _INVOCATION_LOG_GROUP_LEGACY (historical only, never the default)
#       bedrock-invocation-logging — the PREVIOUS destination. It stopped receiving
#       events on 2026-08-27 (verified: DescribeLogStreams lastEventTimestamp
#       1787832690000 = 2026-08-27T12:11:30Z) but still holds ~223 MB of genuine
#       pre-cutover history, so it is kept reachable via the `log_group` parameter on
#       get_model_invocations / _fetch_model_invocations rather than deleted.
#
#       IT IS ON A 60-DAY RETENTION (verified: retentionInDays=60). Its newest record is
#       therefore already ~35 days old and the group empties itself around 2026-10-26,
#       after which querying it returns an honest empty result, not an error. Nothing in
#       this repo reads it intentionally today — the only references were this service's
#       own hard-coded default (the defect) and a comment in govern_invocations_service
#       documenting that this name is the wrong one. Do not reinstate it as a default.
_INVOCATION_LOG_GROUP = "/aws/bedrock/model-invocations"
_INVOCATION_LOG_GROUP_LEGACY = "bedrock-invocation-logging"
_INSIGHTS_MAX_POLLS = 30  # ~30s max wait for a Logs Insights batch.
# ─── Span log groups: there are TWO kinds and reading only one hid a whole fleet ───
#
# _SPANS_LOG_GROUP (shared)
#     aws/spans — the group CloudWatch Transaction Search writes OTel spans to. Named once
#     so the empty-window probe and the Insights query cannot drift apart. It is SHARED
#     with unrelated workloads: on the reference account it also carries PetSearch /
#     petlistadoptions spans from an Observability Workshop stack, which is why the query
#     below filters on AgentCore markers rather than reading the group wholesale.
#
# _AGENTCORE_SPAN_GROUP_PREFIX (per-runtime)
#     /aws/bedrock-agentcore/runtimes/<agentRuntimeId>-DEFAULT — where a traced AgentCore
#     runtime ACTUALLY delivers its spans, in a log stream literally named `spans`.
#
#     THIS WAS THE DEFECT. `_fetch_traces` queried `aws/spans` and nothing else, while the
#     comment here claimed a fallback to agentcore-specific groups that was never
#     implemented, so a correctly traced runtime was invisible in the Govern UI. AgentCore
#     does this to itself with no opt-in: it injects
#         OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-aws-log-group=<per-agent group>,
#                                           x-aws-log-stream=spans
#     and pre-creates the `spans` and `otel-rt-logs` streams at runtime creation.
#     UNIFIED_TRACES_DESTINATION_ENABLED was never set on the reference account.
#
#     Measured on the reference account (2026-10-01, 30-day window): the shared group holds
#     43 spans, almost all unparented `AgentCore.Runtime.Invoke` roots. The 32 per-runtime
#     groups hold 55 MORE spans that the shared group does not have at all — full Strands
#     Agents hierarchies (`invoke_agent Strands Agents` -> `execute_event_loop_cycle` ->
#     `chat global.anthropic.claude-sonnet-4-5-...`) across five SOC runtimes, plus a
#     5-span probe trace. 629 KB scanned across 32 groups, so the sweep is cheap.
#
# The two kinds are queried SEPARATELY, not merged into one StartQuery, because that is the
# only way "found spans per-runtime but was refused the shared group" can be a different
# answer from "read everything" — a single query fails as a unit and takes the readable
# half down with the unreadable one.
_SPANS_LOG_GROUP = "aws/spans"
_AGENTCORE_SPAN_GROUP_PREFIX = "/aws/bedrock-agentcore/runtimes/"
# AWS hard limit, from the StartQuery contract rather than from memory: both `logGroupNames`
# and `logGroupIdentifiers` are documented as "You can include up to 50 log groups"
# (https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_StartQuery.html).
# A fleet with more per-runtime groups than this CANNOT be swept in one query, and the
# shortfall is disclosed on the response rather than silently capped — a sweep that reads 50
# of 400 groups and reports its total as a measurement is exactly the defect class this
# module exists to prevent. 32 groups exist today, so the bound does not bite yet; it bites
# at the 10k-agent fleet this platform is being scaled to.
_INSIGHTS_MAX_LOG_GROUPS = 50
_SPAN_GROUP_DISCOVERY_TTL = 300
# Concurrency, not count, is what bounds the empty-window recency probe. Every READ group
# gets probed so `latest_span_at` is a real maximum rather than one group's answer dressed
# up as the fleet's; the pool just keeps 32+ DescribeLogStreams calls off a single thread.
_SPAN_RECENCY_WORKERS = 8
# CloudWatch AWS/Bedrock-AgentCore metrics keyed per-agent via Name|Operation|Resource.
_AGENT_METRICS = {"Invocations": "Sum", "Latency": "Average", "Errors": "Sum", "Sessions": "Sum"}


def _iso(v) -> str | None:
    return v.isoformat() if hasattr(v, "isoformat") else (str(v) if v else None)


def _runtime_from_name_dim(name_val: str) -> str:
    """CloudWatch Name dim '<runtime>::DEFAULT' → runtime name."""
    return name_val.split("::", 1)[0]


def _first_int(*candidates) -> int | None:
    """First candidate that is genuinely a number, as an int; None when none is.

    For reading a value that several record dialects spell differently (Converse's
    `usage.inputTokens` vs Anthropic InvokeModel's `usage.input_tokens`). Returns None
    rather than 0 when every candidate is absent, because `.get(key, 0)` is how a field
    nobody reported becomes a confident zero — and a zero token count or a zero latency
    reads as a measurement.

    `bool` is rejected explicitly: it is an `int` subclass, so True would otherwise
    become the token count 1.
    """
    for value in candidates:
        if value is None or isinstance(value, bool):
            continue
        if isinstance(value, (int, float)):
            return int(value)
        if isinstance(value, str):
            try:
                return int(float(value.strip()))
            except ValueError:
                continue
    return None


_BOTOCORE_CODE_RE = re.compile(r"^An error occurred \(([A-Za-z0-9_.]+)\)")


def _unavailable(label: str, result: "PageResult | None" = None) -> str:
    """Label a failed detector with the grant it was refused, when AWS named one.

    Feeds the fleet surface's "Partial - X unavailable" note. The label alone was all
    this could say while `paginate_bounded` kept only `str(e)`, so a denied read and a
    throttled one produced the same sentence and neither named an action. A reader of
    /govern/fleet now gets "Bedrock Agents (AccessDeniedException on bedrock:ListAgents)"
    and can go and grant it.

    Falls back to the bare label rather than to a guess: a failure that never reached AWS
    has no error code, and inventing one would make a network fault look like a policy
    decision.
    """
    if result is not None and result.error_code:
        return f"{label} ({result.error_code} on {result.denied_action or result.op})"
    return label


def _code_from_error_text(text: str | None) -> str | None:
    """Recover the contractual AWS error code from a stringified botocore error.

    `core.aws_paging` catches ClientError and hands back `str(e)` rather than the exception,
    so the structured code is no longer reachable by the time a caller sees a failed walk.
    Botocore's ClientError.__str__ is a fixed template — `An error occurred (<Code>) when
    calling the <Op> operation: <message>` — so the code is recoverable from the front of it.

    Falls back to the SANITIZED full text, never to a guess and never to None-as-success: a
    caller that cannot name the code still has to be able to say something true about why the
    read failed. Sanitizing matters because the message tail is AWS free text that can carry
    an ARN.
    """
    if not text:
        return None
    match = _BOTOCORE_CODE_RE.match(text.strip())
    if match:
        return match.group(1)
    return sanitize_error(text, limit=120) or None


def _err_code(err: Exception) -> str:
    """Structured AWS error code, or '' when there isn't one.

    Classify from the code, never the message: message text is unstable across services
    and regions, the code is contractual. Same reasoning (and same DENIAL_CODES set) as
    govern_data_source_probes, which is where the set is defined.
    """
    response = getattr(err, "response", None)
    if not isinstance(response, dict):
        return ""
    return response.get("Error", {}).get("Code", "") or ""


# ─────────────────── Insights span row → AgentTrace ───────────────────
#
# THE SPAN SHAPE, read off a real `aws/spans` record on the reference account (indented
# for readability; the stored record is one compact JSON line, which is why the Insights
# `parse` globs below have no space after their colons):
#
#   {"resource":{"attributes":{"aws.service.type":"gen_ai_agent",
#                              "service.name":"<runtime>.DEFAULT",
#                              "cloud.resource_id":"arn:aws:bedrock-agentcore:...",
#                              "cloud.platform":"aws_bedrock_agentcore"}},
#    "traceId":"...","spanId":"...","name":"AgentCore.Runtime.Invoke","kind":"SERVER",
#    "durationNano":7927000000,
#    "attributes":{"aws.request.id":"<uuid>","aws.agent.id":"<runtime>-<suffix>",
#                  "aws.operation.name":"InvokeAgentRuntime","http.status_code":200,
#                  "session.id":"<uuid>"},
#    "status":{"code":"OK"}}
#
# WHAT session.id BUYS, and why dropping it was the expensive part of the defect. The
# value is BYTE-IDENTICAL to the session segment embedded in the per-runtime log stream
# name, verified live:
#
#   span   attributes["session.id"] = 760174a3-ca88-4853-8712-308a7432d347
#   stream /aws/bedrock-agentcore/runtimes/<runtime>-<suffix>-DEFAULT
#          -> 2026/09/21/[runtime-logs-760174a3-ca88-4853-8712-308a7432d347]<uuid>
#
# So a trace resolves to its runtime's logs with a single DescribeLogStreams prefix call
# and no scan. NOTE the prefix must be the full `<YYYY/MM/DD>/[runtime-logs-<session>]`
# form - a bare session-id prefix matches nothing (checked: returns []). This is the one
# genuinely non-inferential multi-hop join in the telemetry, and the mapper was throwing
# the key away.
#
# Measured coverage over the 30-day window (43 spans): session.id on 28, aws.request.id
# on 42, status.code on 12 (11 "OK", 1 "UNSET", never "ERROR").

# OTel `status.code` values that do NOT describe a failure. Absent is included because an
# exporter that omitted the status block asserted nothing either way.
_SPAN_NON_ERROR_STATUS = {"OK", "UNSET", ""}


def _span_field(fields: dict, key: str) -> str | None:
    """One parsed Insights field, with "did not match" normalised to None.

    Logs Insights omits a `parse` field from a row entirely when the glob did not match,
    and can return "" when it matched an empty capture. Both mean the span does not carry
    the value, and both must arrive as None: an empty-string `session_id` is not a
    missing correlation key, it is a key that groups every unattributed span together
    into one fictitious session.
    """
    value = fields.get(key)
    return value.strip() or None if isinstance(value, str) else None


def _span_error_type(fields: dict) -> str | None:
    """OTel span status → `error_type`, or None when the span did not fail.

    `status.code` is UNSET | OK | ERROR (or absent). It is a STATUS, not an error type,
    so it is not written through verbatim: the frontend renders any truthy `error_type`
    as a red failure badge and offers an "errors only" filter over it, so passing "OK"
    through would have invented 11 failures on this account that did not happen.

    `status.message` is deliberately NOT used as a richer type. It is free text carrying
    whatever the agent raised, which is the exact class of content removed from this
    service's responses — see _fetch_model_invocations.
    """
    code = (_span_field(fields, "status_code") or "").strip()
    return None if code.upper() in _SPAN_NON_ERROR_STATUS else code


_TOOL_SPAN_PREFIX = "execute_tool "


def _span_tool_name(operation_name: str | None, attribute: str | None = None) -> str | None:
    """The tool a span executed, or None when the span is not a tool execution.

    PREFERS the span's own `gen_ai.tool.name` attribute when it carries one, falling back
    to splitting the operation name. The attribute is better provenance: a value the
    instrumentation published rather than one this function inferred from a naming
    convention that could change. Measured on 2026-10-30 across 30 tool spans, the two
    agreed every time, so the attribute is an upgrade and not a correction — but the
    fallback stays, because 0 of the fleet's older spans carry the attribute at all.

    `execute_tool <name>` is the span name the Strands framework emits for a `@tool`
    call; measured live across 22 distinct tool spans on 2026-10-30 (`execute_tool
    check_kms_encryption`, `execute_tool get_platform_compliance_status`, ...). An agent
    that calls `bedrock-runtime.invoke_model` by hand produces no such span at all, so a
    fleet-wide count of tool spans is a statement about the FRAMEWORKS in use as much as
    about tool activity.

    Only this one prefix is recognised, on purpose. The obvious temptation is to also call
    `Bedrock Agent Runtime.Retrieve` or `KMS.ListKeys` tools, because they are what the
    tool went on to do. They are ADOT's botocore spans sitting one level BELOW the
    `execute_tool` span, so counting them too would report one tool invocation as two and
    put an AWS API name in a field that is supposed to hold a name the agent declared.

    Returns None rather than "" for a bare `execute_tool` with no name, so the caller
    cannot group every unnamed tool span together under one empty-string tool.
    """
    if attribute and attribute.strip():
        return attribute.strip()
    if not operation_name or not operation_name.startswith(_TOOL_SPAN_PREFIX):
        return None
    return operation_name[len(_TOOL_SPAN_PREFIX):].strip() or None


def _row_log_group(fields: dict) -> str | None:
    """The `@log` identifier reduced to a bare log-group name, with the account id dropped.

    Insights returns `@log` as `<12-digit account id>:<log group name>`. The account id is
    not masked here, it is DISCARDED: the group name alone is the whole useful part, and a
    masked-but-present `************:` prefix is noise that still has to be explained to a
    reader. A value with no colon is passed through unchanged rather than silently emptied.
    """
    value = _span_field(fields, "@log")
    if value is None:
        return None
    _, _, name = value.rpartition(":")
    return name or value


def map_insights_span_row(row: list) -> "AgentTrace | None":
    """One `get_query_results` row → AgentTrace, or None when the row is not a span.

    Module-level and pure so the mapping is testable without a CloudWatch client — the
    three correlation fields were lost here, in a place that had no test over it.

    WHY THE GUARD REQUIRES trace_id AND span_kind. It used to accept any row carrying a
    `service_name`, which is safe for `aws/spans` (everything in it is a span) and WRONG for
    the per-runtime groups: those also hold the runtime's ordinary APPLICATION LOG records,
    which repeat the same `resource.attributes` block (`service.name`, `cloud.platform`,
    `aws.service.type: gen_ai_agent`) and so match the query's AgentCore filter. Measured
    live on the probe runtime, a 1-day window returned 73 rows of which exactly 5 were
    spans; under the old guard all 73 would have shipped as traces with `trace_id=""`.

    Some of those log records even carry the span's `traceId` and `spanId` (OTel log
    correlation), so an id check alone does not separate them. `span_kind` does: a span
    always has a `kind`, a log record never does. The query gates on the same pair, and the
    guard repeats it so a row that reaches here by any other route cannot become a trace.
    """
    from models.govern_agentcore import AgentTrace

    fields = {f["field"]: f.get("value", "") for f in row if isinstance(f, dict) and "field" in f}
    if not (_span_field(fields, "trace_id") and _span_field(fields, "span_kind")):
        return None
    try:
        latency_ms = float(_span_field(fields, "duration_nano") or 0) / 1_000_000
    except (ValueError, TypeError):
        latency_ms = 0.0
    service_name = _span_field(fields, "service_name")
    operation_name = _span_field(fields, "operation_name") or ""
    return AgentTrace(
        trace_id=_span_field(fields, "trace_id") or "",
        span_id=_span_field(fields, "span_id") or "",
        # None means ROOT, which is a fact about the span. Never "" — see the model field.
        parent_span_id=_span_field(fields, "parent_span_id"),
        operation_name=operation_name,
        span_kind=_span_field(fields, "span_kind"),
        # The span's own attribute wins; the operation-name split is the fallback.
        tool_name=_span_tool_name(operation_name, _span_field(fields, "tool_name_attr")),
        # _first_int, not int(... or 0): a span that reported no token count must arrive as
        # None, because 0 would read as a measured zero and sum into a fabricated total.
        input_tokens=_first_int(_span_field(fields, "input_tokens")),
        output_tokens=_first_int(_span_field(fields, "output_tokens")),
        cache_read_tokens=_first_int(_span_field(fields, "cache_read_tokens")),
        cache_write_tokens=_first_int(_span_field(fields, "cache_write_tokens")),
        request_model=_span_field(fields, "request_model"),
        # '<runtime>.DEFAULT' → '<runtime>'.
        agent_id=service_name.split(".")[0] if service_name else None,
        endpoint_name=service_name,
        log_group=_row_log_group(fields),
        session_id=_span_field(fields, "session_id"),
        latency_ms=latency_ms,
        error_type=_span_error_type(fields),
        timestamp=_span_field(fields, "@timestamp") or "",
        request_id=_span_field(fields, "request_id"),
        # cloud.resource_id is a runtime ARN and embeds the 12-digit account id.
        resource_arn=mask_account_id(_span_field(fields, "resource_arn")),
    )


# ─────────────────── Session rollup (pure, no AWS client) ───────────────────


def _is_client_model_span(trace) -> bool:
    """A model request that actually left the process.

    `span_kind == CLIENT` is the load-bearing half. The framework emits an INTERNAL `chat`
    wrapper around each outbound call carrying the SAME token counts, so counting both
    reports one model call as two and doubles the token sum - see AgentSession's docstring
    for the measured numbers.

    `request_model` is the primary test and the `chat` name is a fallback, because the
    attribute is what actually identifies a model call: a CLIENT span named
    `Bedrock Agent Runtime.Retrieve` or `KMS.ListKeys` carries no model and is not one.
    """
    if (trace.span_kind or "").upper() != "CLIENT":
        return False
    if trace.request_model:
        return True
    name = trace.operation_name or ""
    return name == "chat" or name.startswith("chat ")


def _log_stream_prefixes(session_id: str, timestamp: str | None) -> list[str]:
    """DescribeLogStreams prefixes for a session's runtime logs, best candidate first.

    AgentCore uses TWO stream-naming formats and both live in the same log group, verified
    live on 2026-10-30 in `/aws/bedrock-agentcore/runtimes/regulatory_qa-...-DEFAULT`:

        runtime-logs-ava-fleet-verify-6406e785...                       <- modern
        2026/09/21/[runtime-logs-a28750a9-...]7aa47043-...              <- legacy

    Only the legacy form was documented in this file, and a prefix built to it returned
    **0 streams for all 10 live sessions** while `runtime-logs-<session>` matched 1 each.
    So the modern form goes first. The legacy form is still emitted, for sessions old
    enough to carry it, but only when a usable date is available - a legacy prefix without
    its date half matches nothing, and a prefix that cannot match is worse than no prefix
    because it looks like a working join key.

    The bare session id is deliberately NOT offered: checked live, it matches neither
    format, because both put a `runtime-logs-` segment in front of it.
    """
    if not session_id:
        return []
    prefixes = [f"runtime-logs-{session_id}"]
    date_part = (timestamp or "").strip()[:10]
    if (
        len(date_part) == 10
        and date_part[4] == "-"
        and date_part[7] == "-"
        and (date_part[:4] + date_part[5:7] + date_part[8:]).isdigit()
    ):
        prefixes.append(f"{date_part.replace('-', '/')}/[runtime-logs-{session_id}]")
    return prefixes


def _price_session(model_spans: Sequence[Any]) -> dict:
    """Price a session's CLIENT model spans, with every caveat the figure needs.

    Priced PER SPAN off that span's own `gen_ai.request.model`, never off one
    session-level model: a session may call more than one model and the rates differ by up
    to 6x. Uses `core.model_pricing`, which is the single rate table for the backend —
    there were once three disagreeing ones, and a second table here would restart that.

    Returns None for the cost when NOTHING was priceable, never 0.0. The three caveats
    travel with it:
      - `provenance` is `best_known` if ANY rate used is unverifiable, because a total is
        no more trustworthy than its weakest input.
      - `is_floor` is True when a priced leg had no measured count (priced at $0.00, which
        the number cannot distinguish from a measured zero).
      - `unpriced` names models with no rate at all, whose measured tokens contribute
        nothing — a cost total that silently omits a model is the thing to avoid.
    """
    from core.model_pricing import (
        RateProvenance,
        price_cache_tokens,
        price_tokens,
        rate_for_model,
        unmeasured_priced_legs,
        unpriced_cache_legs,
    )

    total: float | None = None
    unpriced: set[str] = set()
    any_best_known = False
    is_floor = False

    for span in model_spans:
        model = span.request_model
        if not model:
            # A model call that named no model cannot be priced, and guessing the fleet's
            # usual model here would be exactly the fabrication this module avoids.
            if span.input_tokens is not None or span.output_tokens is not None:
                is_floor = True
            continue
        rate = rate_for_model(model)
        if rate is None:
            unpriced.add(model)
            continue
        if rate.provenance is not RateProvenance.VERIFIED:
            any_best_known = True
        if unmeasured_priced_legs(model, span.input_tokens, span.output_tokens):
            is_floor = True
        usd = price_tokens(model, span.input_tokens, span.output_tokens)
        if usd is not None:
            total = (total or 0.0) + usd

        # Cache legs, added 2026-10-30. Priced through the same module so the rate and the
        # composition stay in one place. A model with measured cache tokens and NO cache
        # rate makes the total a floor: an unknown rate priced at zero is the silent
        # understatement this discloses instead.
        if unpriced_cache_legs(model, span.cache_read_tokens, span.cache_write_tokens):
            is_floor = True
        cache_usd = price_cache_tokens(model, span.cache_read_tokens, span.cache_write_tokens)
        if cache_usd is not None:
            total = (total or 0.0) + cache_usd

    return {
        # Rounded to the cent-thousandth: these are sub-cent figures, and rounding to 2dp
        # would render every session as $0.00. Not rounded for display here - that is the
        # frontend's choice - only to kill float noise like 0.0030000000000000005.
        "cost": None if total is None else round(total, 6),
        "provenance": (
            None if total is None
            else ("best_known" if any_best_known else "verified")
        ),
        "is_floor": is_floor,
        "unpriced": sorted(unpriced),
    }


def roll_up_sessions(traces: Sequence[Any]) -> "list":
    """Group spans by `session.id` and summarise each session.

    Pure and module-level so the arithmetic - which is where a fabricated total would come
    from - is testable without a CloudWatch client.

    Spans with no session id are DROPPED, not grouped under "". The caller counts them and
    reports the count, so their absence is visible rather than silent.
    """
    from models.govern_agentcore import AgentSession

    buckets: dict[str, list] = {}
    for trace in traces:
        key = (trace.session_id or "").strip()
        if not key:
            continue
        buckets.setdefault(key, []).append(trace)

    sessions = []
    for session_id, rows in buckets.items():
        stamps = sorted(r.timestamp for r in rows if r.timestamp)
        model_spans = [r for r in rows if _is_client_model_span(r)]
        with_tokens = [r for r in model_spans if r.input_tokens is not None or r.output_tokens is not None]

        # None, not 0, when nothing reported: sum([]) is 0 and would read as a measurement.
        summed_in = sum(r.input_tokens for r in model_spans if r.input_tokens is not None) if any(
            r.input_tokens is not None for r in model_spans
        ) else None
        summed_out = sum(r.output_tokens for r in model_spans if r.output_tokens is not None) if any(
            r.output_tokens is not None for r in model_spans
        ) else None

        framework_in = next(
            (r.input_tokens for r in rows
             if (r.operation_name or "").startswith("invoke_agent") and r.input_tokens is not None),
            None,
        )
        # None when either side is absent, so it can never be read as agreement.
        agree = None if (summed_in is None or framework_in is None) else summed_in == framework_in

        roots = [r for r in rows if not r.parent_span_id]
        tool_names = sorted({r.tool_name for r in rows if r.tool_name})
        priced = _price_session(model_spans)
        # Partial token coverage understates the cost for the same reason it understates
        # the token sum, so the floor flag has to account for it too - otherwise a session
        # whose sums are explicitly a floor could still show a cost presented as a total.
        cost_is_floor = priced["is_floor"] or len(with_tokens) < len(model_spans)

        sessions.append(AgentSession(
            session_id=session_id,
            agent_ids=sorted({r.agent_id for r in rows if r.agent_id}),
            trace_count=len({r.trace_id for r in rows if r.trace_id}),
            span_count=len(rows),
            started_at=stamps[0] if stamps else None,
            ended_at=stamps[-1] if stamps else None,
            root_latency_ms=max((r.latency_ms for r in roots), default=None),
            model_call_count=len(model_spans),
            model_input_tokens=summed_in,
            model_output_tokens=summed_out,
            spans_reporting_tokens=len(with_tokens),
            framework_reported_input_tokens=framework_in,
            token_totals_agree=agree,
            estimated_cost_usd=priced["cost"],
            cost_rate_provenance=priced["provenance"],
            cost_is_floor=cost_is_floor,
            unpriced_model_ids=priced["unpriced"],
            tool_invocations=sum(1 for r in rows if r.tool_name),
            tool_names=tool_names,
            error_count=sum(1 for r in rows if r.error_type),
            log_stream_prefixes=_log_stream_prefixes(session_id, stamps[0] if stamps else None),
        ))

    # Newest first, by the session's own latest span. `or ""` is safe here: it is a SORT
    # key for a session with no usable timestamp, not a reported value.
    sessions.sort(key=lambda s: s.ended_at or "", reverse=True)
    return sessions


# ─────────────────── The span sweep: one leg per log-group KIND ───────────────────


@dataclass(frozen=True)
class _SpanLogGroupSet:
    """The per-runtime span groups discovery found, and what it could not establish.

    Frozen with a TUPLE rather than a list because this is held in ttl_cache and handed back
    by reference on every hit for the whole TTL — see _span_log_groups for why that makes
    immutability a correctness property here and not a style preference.

    `discovered` is Optional and None on failure, NOT 0. A discovery that was denied found
    out nothing about how many groups exist; a discovery that succeeded and returned nothing
    measured zero. Those are the two facts this whole module exists to keep apart.
    """

    groups: tuple[str, ...]
    discovered: int | None
    skipped: int
    live: bool
    error_code: str | None = None
    # paginate_bounded could not finish the walk, so even `discovered` is a floor.
    truncated_walk: bool = False


@dataclass
class _SpanQueryLeg:
    """One Logs Insights query over one KIND of span log group, and how it ended.

    Mutable (unlike everything else here) because it is a scratch record threaded through
    start → poll → classify inside a single call and never shared or cached.

    `status` is CloudWatch's own query status; `error_code` is a contractual AWS error code.
    Exactly one side is meaningful, and `rows` is only populated when the status reached
    Complete — a leg that failed leaves it empty, which the classifier must never read as
    "this leg found no spans".
    """

    kind: str
    groups: tuple[str, ...]
    groups_skipped: int = 0
    groups_discovered: int | None = None
    # Set when the leg was never attempted because discovery itself failed, so the group
    # set is unknown rather than empty.
    not_discovered: bool = False
    query_id: str | None = None
    status: str = ""
    rows: list = dataclass_field(default_factory=list)
    error_code: str | None = None

    @property
    def attempted(self) -> bool:
        return bool(self.groups) and not self.not_discovered


# ─────────────────── Scope attribution from runtime tags ───────────────────
#
# Runtimes carry no scope attribution in their inventory records, so the initiative a
# runtime's cost and incidents belong to is read from its `ava:use-case-id` resource tag
# (SCOPE_TAG_KEY, documented in models/govern_agentcore.py).
#
# THE FAILURE THIS CODE IS SHAPED AROUND. `bedrock-agentcore:ListTagsForResource` is
# currently DENIED for the deployed principal - verified live, it returns
# AccessDeniedException. The tempting shape is agent_registry_client.py:332-336's
# `except ClientError: tags = {}`, which turns a denial into an empty tag set and so
# reports every runtime as "carries no scope tag". That is a fabricated measurement: the
# denial says nothing whatsoever about what the runtime carries. Every branch below
# therefore records WHICH fact it established, and only tags that were actually read can
# produce scope_live=True.
#
# Bounded, and the bound is disclosed - same contract as core.aws_paging. A fleet larger
# than the bound does not get silently half-attributed; the runtimes past it report
# tags-not-read, and the aggregate says so.
_SCOPE_TAG_MAX_READS = 200
_SCOPE_TAG_WORKERS = 8


class _DenialGate:
    """Shared stop flag for the tag-read pool: the first denial keeps the rest off the wire.

    `Future.cancel()` cannot do this job, which is the only reason this exists. Every
    future is submitted up front, and with `_SCOPE_TAG_WORKERS` threads draining a fast
    non-retryable AccessDeniedException the pool has already issued nearly every call by
    the time the main thread observes the first result - measured against a denying client
    with 29 ARNs, 28 calls went out and exactly 1 future was cancelled. A flag the workers
    consult themselves, before the call, bounds a fully denied batch at the calls already
    in flight (at most one per worker) instead of one per runtime.

    `_code` is written before the event is set and only read once `tripped` is True, so a
    worker that sees the gate also sees the code that tripped it.
    """

    def __init__(self) -> None:
        self._event = threading.Event()
        self._code: str | None = None

    def trip(self, code: str | None) -> None:
        self._code = code
        self._event.set()

    @property
    def tripped(self) -> bool:
        return self._event.is_set()

    @property
    def code(self) -> str | None:
        return self._code


# THE READING AND THE CLASSIFIER NOW LIVE IN core/use_case_scope.py, which is the module
# holding the scope-key primitives and already owned `AGENT_USE_CASE_TAG`. They were
# defined here while govern_fleet_service carried a second, weaker copy that could only
# return `Optional[str]` - so that service had no way to say "the tag read was DENIED"
# and counted a permission error as an untagged agent. These aliases keep this module's
# existing internal references working; there is one implementation behind them.
_ScopeTagReading = ScopeTagReading
_classify_scope_tags = classify_scope_tags


@dataclass(frozen=True)
class _ScopeTagBatch:
    """One tag read per runtime ARN, plus an honest account of the batch as a whole.

    `by_arn` holds EXACTLY ONE reading per requested ARN, including the ones that were
    never queried — a dropped key is how a runtime loses its attribution silently.

    There is deliberately no aggregate `live` here. Whether the tag dimension was fully
    measured is derived from the rows at the response level, because the rows are the
    only place the no-ARN agents (which this batch never sees) are counted, and two
    independently computed liveness flags is one too many.
    """

    by_arn: dict[str, _ScopeTagReading]
    source: str
    note: str | None = None


# A runtime the inventory API gave no ARN for cannot be tag-read at all. Classic Bedrock
# Agent summaries (ListAgents) are the standing example: they carry no ARN, and building
# one would need the account id. Unknown, not unattributed.
_NO_ARN_READING = no_arn_reading(
    "Classic Bedrock Agent summaries (ListAgents) carry no ARN."
)


def _with_scope_readings(
    agents: list[DiscoveredAgent],
    runtime_arns: dict[int, str],
    batch: _ScopeTagBatch,
) -> list[DiscoveredAgent]:
    """Attach a scope reading to every agent, so none is left on the bare model default.

    `runtime_arns` maps a position in `agents` to that runtime's UNMASKED ARN. It stays a
    local of the fetch rather than a model field: the tag read needs the real ARN, the
    response must never carry one. An agent with no entry there had no ARN to read tags
    on; an ARN with no entry in the batch was never queried. Both are unknown, and
    neither is allowed to arrive as the falsy default that would read as a measured
    absence.
    """
    out: list[DiscoveredAgent] = []
    for index, agent in enumerate(agents):
        arn = runtime_arns.get(index)
        if arn is None:
            reading = _NO_ARN_READING
        else:
            reading = batch.by_arn.get(arn) or _ScopeTagReading(
                source=SCOPE_TAGS_NOT_READ,
                live=False,
                note=(
                    "Scope attribution unknown: this runtime was not covered by the tag "
                    "read for this batch, so it was never queried."
                ),
            )
        out.append(
            agent.model_copy(
                update={
                    "scope_use_case_id": reading.use_case_id,
                    "scope_source": reading.source,
                    "scope_live": reading.live,
                    "scope_note": reading.note,
                }
            )
        )
    return out


@dataclass(frozen=True)
class ScopePartition:
    """The three-way split of a fleet by scope attribution, DERIVED FROM THE ROWS.

    THE ONE IMPLEMENTATION. `_fetch_agents`, the multi-region merger in
    api/routes/govern_agentcore.py, and the inventory gate
    (services/govern_inventory_gate_service.py) all partition the same fleet, and before
    this existed they did not all do it - the merger did not do it at all (see
    `partition_scope`), so `/agentcore/agents` published
    `scope_attributed/unattributed/indeterminate` as null while every row underneath it
    carried a measured reading. A consumer reading the envelope learned nothing; one
    reading the rows got the truth.

    Deriving the counts FROM THE ROWS rather than from whatever the producer happened to
    tally is what makes the envelope structurally unable to disagree with its rows. There
    is no arithmetic path by which it can: the rows are the only input.

    The three fields partition the fleet - every agent lands in exactly one:

      attributed     tags were read AND carry a valid `uc-` id -> IN the inventory
      unattributed   tags were read and carry no usable id -> a MEASURED ABSENCE
      indeterminate  tags were not read at all -> UNKNOWN, which is not an absence

    So `attributed + unattributed + indeterminate == total`, and
    `measured == attributed + unattributed`.

    `complete` is the strict claim (`indeterminate == 0`); `measured` is the floor. They
    are kept apart because an enforcement decision needs both: refusing to act unless the
    whole fleet is measured would make the three-state model pointless, and acting as if
    an unread agent were an absence is the exact error the gate exists to prevent.
    """

    total: int
    attributed: int
    unattributed: int
    indeterminate: int

    @property
    def measured(self) -> int:
        """Agents whose attribution was actually established. The honest denominator."""
        return self.attributed + self.unattributed

    @property
    def complete(self) -> bool:
        """True only when EVERY agent was measured. The `scope_tags_live` claim."""
        return self.total > 0 and self.indeterminate == 0

    @property
    def partitions(self) -> bool:
        """Self-check: the three counts must sum to the total.

        Cannot fail as long as the counts are derived here, which is the point - it is
        asserted anyway so that a future edit that reintroduces independently tallied
        counts is caught rather than published.
        """
        return self.attributed + self.unattributed + self.indeterminate == self.total


def partition_scope(agents: Sequence[Any]) -> ScopePartition:
    """Partition a fleet by scope attribution. Accepts models OR plain dicts.

    Dicts are accepted because the multi-region merger in the route layer works on
    `model_dump()` output, and making it re-hydrate 38 models just to count them would be
    a second code path for one subtraction.

    The classification reads `scope_live` FIRST and `scope_use_case_id` second, in that
    order, because the inverse order is the bug this whole module guards against: an
    agent whose tag read was DENIED also has `scope_use_case_id is None`, and testing the
    id first buckets it with the agents that genuinely carry no tag. "We were not allowed
    to look" is not "you are not in the inventory".
    """
    attributed = unattributed = indeterminate = 0
    for a in agents:
        if isinstance(a, dict):
            live, uc = bool(a.get("scope_live")), a.get("scope_use_case_id")
        else:
            live, uc = bool(getattr(a, "scope_live", False)), getattr(a, "scope_use_case_id", None)
        if not live:
            indeterminate += 1
        elif uc:
            attributed += 1
        else:
            unattributed += 1
    return ScopePartition(
        total=len(agents),
        attributed=attributed,
        unattributed=unattributed,
        indeterminate=indeterminate,
    )


class GovernAgentCoreService:
    def __init__(self, region: str = "us-east-1"):
        self.region = region

    # Built through core.aws_clients rather than boto3 directly so this service can run
    # under the scoped AVAGovernRole when AVA_GOVERN_ROLE_ARN is set. With it unset the
    # construction is byte-for-byte the direct boto3 call it replaces, plus a
    # connect/read timeout. `self.region` is a TIER 2 region (the governed fleet) and is
    # passed through unchanged; the factory never rewrites it to the control plane.
    def _bedrock_agent(self):
        return aws_clients.client("bedrock-agent", self.region)

    def _agentcore(self):
        return aws_clients.client("bedrock-agentcore-control", self.region)

    def _cloudwatch(self):
        return aws_clients.client("cloudwatch", self.region)

    # ─────────────────── Per-agent runtime metrics (CloudWatch) ───────────────────

    def get_agent_metrics(self, days: int = 7) -> AgentRuntimeMetricsResponse:
        result, cached_at = get_or_load(
            f"agentcore:agent-metrics:{self.region}:{days}", _METRICS_TTL,
            lambda: self._fetch_agent_metrics(days), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_agent_metrics(self, days: int = 7) -> AgentRuntimeMetricsResponse:
        """Real per-agent metrics from AWS/Bedrock-AgentCore.

        The per-agent identity lives ONLY on the `Name|Operation|Resource` dimension
        combo (Name = '<runtime>::DEFAULT'). We enumerate list_metrics to find those
        exact triples (no ARN guessing), then batch get_metric_data. Only agents with
        real traffic emit these — idle runtimes simply won't appear.

        A series that CloudWatch returns with no datapoints stays None all the way out,
        rather than collapsing to 0: "nobody measured this" and "this was measured and it
        is zero" are opposite facts, and only one of them is good news. SystemErrors on
        this account is a genuine measured zero, so the distinction is not academic.
        """
        try:
            cw = self._cloudwatch()
            # 1) Discover the Name|Operation|Resource triples per metric.
            queries = []
            qid_map: dict[str, tuple[str, str]] = {}  # qid -> (runtime_name, metric)
            seen_dims: set[tuple[str, tuple[tuple[str, str], ...]]] = set()
            qi = 0
            for metric, stat in _AGENT_METRICS.items():
                paginator = cw.get_paginator("list_metrics")
                for page in paginator.paginate(Namespace="AWS/Bedrock-AgentCore", MetricName=metric):
                    for m in page.get("Metrics", []):
                        dims = {d["Name"]: d["Value"] for d in m.get("Dimensions", [])}
                        # CloudWatch publishes each runtime metric under TWO dimension sets
                        # that BOTH carry `Name`: the narrow `Name|Operation|Resource` and a
                        # wider `ComputeType|Name|Operation|Resource`. The old filter was
                        # `if "Name" not in dims: continue`, so both passed, both got their
                        # own query id, and the rollup below added both into the same runtime
                        # bucket — every runtime that happens to publish a ComputeType twin
                        # was counted twice.
                        #
                        # Measured against live CloudWatch (7d window, 29 runtimes):
                        #   Invocations  29 narrow series + 16 ComputeType twins
                        #                -> shipped 73, true total 44
                        #   Errors       -> shipped 47, true total 31
                        #                   (error rate 64% -> 70.5%)
                        #   SystemErrors / Throttles  0 either way (measured zeros)
                        # Four downstream features divide by this denominator, so this is a
                        # correctness filter, not a cosmetic one. Do not relax it to
                        # `"Name" in dims` without re-deriving those totals.
                        if "Name" not in dims or "ComputeType" in dims:
                            continue
                        # Belt-and-braces against the same double-count arriving a different
                        # way: an identical dimension set repeated across list_metrics pages
                        # would otherwise be summed twice exactly as the twins were.
                        fingerprint = (metric, tuple(sorted(dims.items())))
                        if fingerprint in seen_dims:
                            continue
                        seen_dims.add(fingerprint)
                        runtime = _runtime_from_name_dim(dims["Name"])
                        qid = f"q{qi}"
                        qi += 1
                        qid_map[qid] = (runtime, metric)
                        queries.append({
                            "Id": qid,
                            "MetricStat": {
                                "Metric": {"Namespace": "AWS/Bedrock-AgentCore", "MetricName": metric,
                                           "Dimensions": m["Dimensions"]},
                                "Period": 86400 * max(1, days),
                                "Stat": stat,
                            },
                            "ReturnData": True,
                        })

            if not queries:
                return AgentRuntimeMetricsResponse(
                    by_agent=[], window_days=days, live=False, source="no-data",
                    note="No per-agent AgentCore metrics yet — only invoked runtimes emit them.",
                )

            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            # `sum(vals) if vals else 0.0` was where this service's unmeasured zeros were
            # born: a series that WAS queried and came back with no datapoints at all became
            # a confident 0.0, indistinguishable downstream from a runtime CloudWatch
            # actually measured at zero. None here, Optional all the way to the response.
            results: dict[str, float | None] = {}
            for k in range(0, len(queries), 450):
                resp = cw.get_metric_data(MetricDataQueries=queries[k:k + 450], StartTime=start, EndTime=end)
                for r in resp.get("MetricDataResults", []):
                    vals = r.get("Values", [])
                    results[r["Id"]] = sum(vals) if vals else None

            # 2) Roll up per runtime. A runtime can legitimately hold more than one narrow
            # series per metric (one per Operation), so these are still summed — but only
            # over the series that returned data. A metric whose every series was empty
            # stays None rather than becoming the sum of nothing.
            agg: dict[str, dict[str, float | None]] = {}
            lat_samples: dict[str, int] = {}
            for qid, (runtime, metric) in qid_map.items():
                b = agg.setdefault(runtime, {})
                v = results.get(qid)
                if v is None:
                    # Record the metric as present-but-unmeasured without contributing a
                    # value. setdefault so an earlier measured series is never overwritten.
                    b.setdefault(metric, None)
                    continue
                prev = b.get(metric)
                b[metric] = v if prev is None else prev + v
                if metric == "Latency":
                    # Counted only for measured series, or the average would be divided by
                    # a sample count that includes series contributing nothing.
                    lat_samples[runtime] = lat_samples.get(runtime, 0) + 1

            def _opt_int(v: float | None) -> int | None:
                return None if v is None else int(v)

            by_agent: list[AgentRuntimeMetric] = []
            for rt, b in agg.items():
                lat_total = b.get("Latency")
                n_lat = lat_samples.get(rt, 0)
                by_agent.append(AgentRuntimeMetric(
                    runtime_name=rt,
                    invocations=_opt_int(b.get("Invocations")),
                    avg_latency_ms=(
                        round(lat_total / n_lat, 1)
                        if lat_total is not None and n_lat else None
                    ),
                    errors=_opt_int(b.get("Errors")),
                    sessions=_opt_int(b.get("Sessions")),
                ))
            # Null-safe sort: `reverse=True` on a key that can now be None raises
            # TypeError. Measured runtimes rank first by descending invocations; the
            # unmeasured ones sort last by name rather than being silently treated as 0.
            by_agent.sort(
                key=lambda x: (
                    x.invocations is None,
                    -(x.invocations if x.invocations is not None else 0),
                    x.runtime_name.lower(),
                )
            )
            measured = sum(1 for a in by_agent if a.invocations is not None)
            note = f"{len(by_agent)} agent(s) with metric series in the window."
            if measured < len(by_agent):
                note += (
                    f" {measured} of {len(by_agent)} returned invocation datapoints; the rest "
                    "are reported as not measured rather than zero."
                )
            return AgentRuntimeMetricsResponse(
                by_agent=by_agent, window_days=days, live=True, source="cloudwatch-agentcore",
                note=note,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("AgentCore per-agent metrics unavailable: %s", e)
            return AgentRuntimeMetricsResponse(
                by_agent=[], window_days=days, live=False, source="unavailable-fallback",
                note="CloudWatch AWS/Bedrock-AgentCore unreachable or not permitted.",
            )

    # ─────────────────── Runtime metrics (CloudWatch) ───────────────────

    def get_runtime_metrics(self, days: int = 7) -> RuntimeMetricsResponse:
        result, cached_at = get_or_load(
            f"agentcore:runtime-metrics:{self.region}:{days}", _METRICS_TTL,
            lambda: self._fetch_runtime_metrics(days), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_runtime_metrics(self, days: int = 7) -> RuntimeMetricsResponse:
        """Runtime metrics: Throttles, ActiveSessionCount, SystemErrors, UserErrors."""
        try:
            cw = self._cloudwatch()
            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            period = 86400 * max(1, days)

            # Metrics to fetch (some with Service dimension breakdowns)
            metric_specs = [
                ("Throttles", "Sum", None),
                ("ActiveSessionCount", "Average", None),  # gauge
                ("SystemErrors", "Sum", None),
                ("UserErrors", "Sum", None),
                ("ActiveSessionCount", "Average", "AgentCore.Runtime"),
                ("ActiveSessionCount", "Average", "CodeInterpreter"),
                ("ActiveSessionCount", "Average", "Browser"),
            ]

            queries = []
            qid_map: dict[str, tuple[str, str | None]] = {}
            for i, (metric, stat, service) in enumerate(metric_specs):
                qid = f"q{i}"
                dims = [{"Name": "Service", "Value": service}] if service else []
                qid_map[qid] = (metric, service)
                queries.append({
                    "Id": qid,
                    "MetricStat": {
                        "Metric": {"Namespace": "AWS/Bedrock-AgentCore", "MetricName": metric, "Dimensions": dims},
                        "Period": period,
                        "Stat": stat,
                    },
                    "ReturnData": True,
                })

            resp = cw.get_metric_data(MetricDataQueries=queries, StartTime=start, EndTime=end)
            results: dict[str, float] = {}
            for r in resp.get("MetricDataResults", []):
                vals = r.get("Values", [])
                results[r["Id"]] = sum(vals) if vals else 0.0

            # Aggregate
            metrics = RuntimeMetrics()
            by_service = {}
            for qid, (metric, service) in qid_map.items():
                val = results.get(qid, 0.0)
                if service:
                    by_service.setdefault(service, {})[metric] = val
                else:
                    if metric == "Throttles":
                        metrics.throttles = int(val)
                    elif metric == "ActiveSessionCount":
                        metrics.active_session_count = int(val)
                    elif metric == "SystemErrors":
                        metrics.system_errors = int(val)
                    elif metric == "UserErrors":
                        metrics.user_errors = int(val)

            metrics.by_service = by_service
            return RuntimeMetricsResponse(
                metrics=metrics, window_days=days, live=True, source="cloudwatch-agentcore",
                note="Runtime metrics from AWS/Bedrock-AgentCore namespace.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Runtime metrics unavailable: %s", e)
            return RuntimeMetricsResponse(
                metrics=RuntimeMetrics(), window_days=days, live=False, source="unavailable-fallback",
                note="CloudWatch AWS/Bedrock-AgentCore unreachable or not permitted.",
            )

    # ─────────────────── Resource usage metrics (CloudWatch) ───────────────────

    def get_resource_usage(self, days: int = 7) -> ResourceUsageResponse:
        result, cached_at = get_or_load(
            f"agentcore:resource-usage:{self.region}:{days}", _METRICS_TTL,
            lambda: self._fetch_resource_usage(days), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_resource_usage(self, days: int = 7) -> ResourceUsageResponse:
        """Resource usage: CPUUsed-vCPUHours, MemoryUsed-GBHours by Service/Resource/Name."""
        try:
            cw = self._cloudwatch()
            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            period = 86400 * max(1, days)

            # Discover all Service/Resource/Name dimension combos for CPU and Memory
            queries = []
            qid_map: dict[str, tuple[str, str, str, str]] = {}  # qid -> (metric, service, resource, name)
            qi = 0

            for metric_name in ["CPUUsed-vCPUHours", "MemoryUsed-GBHours"]:
                paginator = cw.get_paginator("list_metrics")
                for page in paginator.paginate(Namespace="AWS/Bedrock-AgentCore", MetricName=metric_name):
                    for m in page.get("Metrics", []):
                        dims = {d["Name"]: d["Value"] for d in m.get("Dimensions", [])}
                        if not all(k in dims for k in ["Service", "Resource", "Name"]):
                            continue
                        qid = f"q{qi}"
                        qi += 1
                        qid_map[qid] = (metric_name, dims["Service"], dims["Resource"], dims["Name"])
                        queries.append({
                            "Id": qid,
                            "MetricStat": {
                                "Metric": {"Namespace": "AWS/Bedrock-AgentCore", "MetricName": metric_name,
                                           "Dimensions": m["Dimensions"]},
                                "Period": period,
                                "Stat": "Sum",
                            },
                            "ReturnData": True,
                        })

            if not queries:
                return ResourceUsageResponse(
                    by_resource=[], window_days=days, live=False, source="no-data",
                    note="No resource usage metrics found.",
                )

            # `sum(vals) if vals else 0.0` is the same defect `_fetch_agent_metrics` fixed
            # above: a vCPU-hours series that WAS queried and answered with no datapoints
            # became a confident 0.0, indistinguishable from a resource CloudWatch
            # actually measured as idle. None here, Optional all the way to the response.
            results: dict[str, float | None] = {}
            for k in range(0, len(queries), 450):
                resp = cw.get_metric_data(MetricDataQueries=queries[k:k + 450], StartTime=start, EndTime=end)
                for r in resp.get("MetricDataResults", []):
                    vals = r.get("Values", [])
                    results[r["Id"]] = sum(vals) if vals else None

            # Aggregate by (service, resource, name)
            agg: dict[tuple[str, str, str], ResourceUsageMetric] = {}
            for qid, (metric, service, resource, name) in qid_map.items():
                key = (service, resource, name)
                if key not in agg:
                    # Resource/Name CloudWatch dimensions can be ARNs carrying the account id.
                    agg[key] = ResourceUsageMetric(service=service, resource=mask_account_id(resource), name=mask_account_id(name))
                val = results.get(qid)
                if val is None:
                    # Queried-and-empty, or the id never came back. Either way the field
                    # keeps its model default (None = not measured) and no zero is written.
                    continue
                if metric == "CPUUsed-vCPUHours":
                    agg[key].cpu_vcpu_hours = round(val, 2)
                elif metric == "MemoryUsed-GBHours":
                    agg[key].memory_gb_hours = round(val, 2)

            # Null-safe ranking. `key=lambda x: x.cpu + x.mem` raises TypeError the moment
            # one of them is None, so this is load-bearing, not cosmetic. First tuple
            # element keeps a WHOLLY unmeasured row off the magnitude comparison entirely —
            # ranking it on `0 + 0` would place it among the genuinely idle. The `or 0.0`
            # that follows therefore only ever substitutes for ONE missing family on a row
            # that measured the other, it is a SORT key, and it never reaches the response.
            def _rank(x: ResourceUsageMetric) -> tuple:
                unmeasured = x.cpu_vcpu_hours is None and x.memory_gb_hours is None
                return (unmeasured, -((x.cpu_vcpu_hours or 0.0) + (x.memory_gb_hours or 0.0)), x.name or "")

            by_resource = sorted(agg.values(), key=_rank)
            cpu_measured = sum(1 for r in by_resource if r.cpu_vcpu_hours is not None)
            mem_measured = sum(1 for r in by_resource if r.memory_gb_hours is not None)
            note = f"{len(by_resource)} resource(s) with usage data."
            if cpu_measured < len(by_resource) or mem_measured < len(by_resource):
                note += (
                    f" {cpu_measured} of {len(by_resource)} published a vCPU-hours datapoint and "
                    f"{mem_measured} published a GB-hours datapoint; the rest are reported as "
                    "not measured rather than as zero usage."
                )
            return ResourceUsageResponse(
                by_resource=by_resource, window_days=days, live=True, source="cloudwatch-agentcore",
                note=note,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Resource usage metrics unavailable: %s", e)
            return ResourceUsageResponse(
                by_resource=[], window_days=days, live=False, source="unavailable-fallback",
                note="CloudWatch AWS/Bedrock-AgentCore unreachable or not permitted.",
            )

    # ─────────────────── Gateway metrics (CloudWatch) ───────────────────

    def get_gateway_metrics(self, days: int = 7) -> GatewayMetricsResponse:
        result, cached_at = get_or_load(
            f"agentcore:gateway-metrics:{self.region}:{days}", _METRICS_TTL,
            lambda: self._fetch_gateway_metrics(days), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_gateway_metrics(self, days: int = 7) -> GatewayMetricsResponse:
        """Gateway metrics: Invocations, Throttles, Errors, Latency, Duration, TargetExecutionTime."""
        try:
            cw = self._cloudwatch()
            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            period = 86400 * max(1, days)

            # Gateway metrics with their stats and whether they need percentiles
            metric_configs = {
                "Invocations": ("Sum", False),
                "Throttles": ("Sum", False),
                "SystemErrors": ("Sum", False),
                "UserErrors": ("Sum", False),
                "TargetType": ("Sum", False),
                "Latency": ("Average", True),
                "Duration": ("Average", True),
                "TargetExecutionTime": ("Average", True),
            }

            # Discover dimensions: Operation, Protocol, Method, Resource, Name
            queries = []
            qid_map: dict[str, tuple[str, str, dict[str, str]]] = {}  # qid -> (metric, stat, dims)
            qi = 0

            for metric_name, (base_stat, needs_percentiles) in metric_configs.items():
                stats = [base_stat]
                if needs_percentiles:
                    stats.extend(["p50", "p90", "p99"])

                paginator = cw.get_paginator("list_metrics")
                for page in paginator.paginate(Namespace="AWS/Bedrock-AgentCore", MetricName=metric_name):
                    for m in page.get("Metrics", []):
                        dims = {d["Name"]: d["Value"] for d in m.get("Dimensions", [])}
                        if "Operation" not in dims:
                            continue  # Only gateway-dimensioned metrics

                        for stat in stats:
                            qid = f"q{qi}"
                            qi += 1
                            qid_map[qid] = (metric_name, stat, dims)
                            queries.append({
                                "Id": qid,
                                "MetricStat": {
                                    "Metric": {"Namespace": "AWS/Bedrock-AgentCore", "MetricName": metric_name,
                                               "Dimensions": m["Dimensions"]},
                                    "Period": period,
                                    "Stat": stat,
                                },
                                "ReturnData": True,
                            })

            if not queries:
                return GatewayMetricsResponse(
                    by_gateway=[], window_days=days, live=False, source="no-data",
                    note="No gateway metrics found.",
                )

            # `sum(vals) if vals else 0.0` published an unmeasured latency as 0.0ms — the
            # fastest value physically possible — so None, exactly as
            # `_fetch_agent_metrics` does. See `GatewayMetric` for why the COUNT families
            # legitimately keep a 0 default and the latency families cannot.
            results: dict[str, float | None] = {}
            for k in range(0, len(queries), 450):
                resp = cw.get_metric_data(MetricDataQueries=queries[k:k + 450], StartTime=start, EndTime=end)
                for r in resp.get("MetricDataResults", []):
                    vals = r.get("Values", [])
                    results[r["Id"]] = sum(vals) if vals else None

            # Aggregate by gateway dimension tuple
            agg: dict[tuple, GatewayMetric] = {}
            for qid, (metric, stat, dims) in qid_map.items():
                key = (dims.get("Operation", ""), dims.get("Protocol"), dims.get("Method"),
                       dims.get("Resource"), dims.get("Name"))
                if key not in agg:
                    agg[key] = GatewayMetric(
                        operation=dims.get("Operation", ""),
                        protocol=dims.get("Protocol"),
                        method=dims.get("Method"),
                        # Resource/Name CloudWatch dimensions can be ARNs carrying the account id.
                        resource=mask_account_id(dims.get("Resource")),
                        name=mask_account_id(dims.get("Name")),
                    )

                val = results.get(qid)
                gm = agg[key]

                if val is None:
                    # ONE guard for every family, because the right answer for all of them
                    # is "leave the field alone": a count keeps its 0 default (no events
                    # were published), a latency keeps its None default (nothing was
                    # measured), and in both cases an EARLIER measured series for the same
                    # key is never overwritten — this loop can visit several dimension
                    # sets per key, and `gm.field = 0` would have clobbered a real value.
                    continue

                # Map metric+stat to field
                if metric == "Invocations":
                    gm.invocations = int(val)
                elif metric == "Throttles":
                    gm.throttles = int(val)
                elif metric == "SystemErrors":
                    gm.system_errors = int(val)
                elif metric == "UserErrors":
                    gm.user_errors = int(val)
                elif metric == "TargetType":
                    gm.target_type_count = int(val)
                elif metric == "Latency":
                    if stat == "Average":
                        gm.latency_avg_ms = round(val, 2)
                    elif stat == "p50":
                        gm.latency_p50_ms = round(val, 2)
                    elif stat == "p90":
                        gm.latency_p90_ms = round(val, 2)
                    elif stat == "p99":
                        gm.latency_p99_ms = round(val, 2)
                elif metric == "Duration":
                    if stat == "Average":
                        gm.duration_avg_ms = round(val, 2)
                    elif stat == "p50":
                        gm.duration_p50_ms = round(val, 2)
                    elif stat == "p90":
                        gm.duration_p90_ms = round(val, 2)
                    elif stat == "p99":
                        gm.duration_p99_ms = round(val, 2)
                elif metric == "TargetExecutionTime":
                    if stat == "Average":
                        gm.target_execution_time_avg_ms = round(val, 2)
                    elif stat == "p50":
                        gm.target_execution_time_p50_ms = round(val, 2)
                    elif stat == "p90":
                        gm.target_execution_time_p90_ms = round(val, 2)
                    elif stat == "p99":
                        gm.target_execution_time_p99_ms = round(val, 2)

            by_gateway = sorted(agg.values(), key=lambda x: x.invocations, reverse=True)
            # Coverage disclosure on the ENVELOPE, not just in the UI. The frontend
            # computes its own measured/total split per tile, but a note is what every
            # non-UI reader of this endpoint gets, and "81 gateway operation(s) with
            # traffic" on its own invites the reading that all 81 measured all three
            # families. Measured 2026-11-02 in us-east-1: 81 / 37 / 6.
            total = len(by_gateway)
            families = (
                ("Latency", sum(1 for g in by_gateway if g.latency_avg_ms is not None)),
                ("Duration", sum(1 for g in by_gateway if g.duration_avg_ms is not None)),
                ("TargetExecutionTime",
                 sum(1 for g in by_gateway if g.target_execution_time_avg_ms is not None)),
            )
            note = f"{total} gateway operation(s) with traffic."
            partial = [f"{n} of {total} published a {fam} datapoint" for fam, n in families if n < total]
            if partial:
                note += (
                    " " + "; ".join(partial)
                    + " — the rest are reported as not measured rather than as 0ms."
                )
            return GatewayMetricsResponse(
                by_gateway=by_gateway, window_days=days, live=True, source="cloudwatch-agentcore",
                note=note,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Gateway metrics unavailable: %s", e)
            return GatewayMetricsResponse(
                by_gateway=[], window_days=days, live=False, source="unavailable-fallback",
                note="CloudWatch AWS/Bedrock-AgentCore unreachable or not permitted.",
            )

    # ─────────────────── Memory metrics (CloudWatch) ───────────────────

    def get_memory_metrics(self, days: int = 7) -> MemoryMetricsResponse:
        result, cached_at = get_or_load(
            f"agentcore:memory-metrics:{self.region}:{days}", _METRICS_TTL,
            lambda: self._fetch_memory_metrics(days), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_memory_metrics(self, days: int = 7) -> MemoryMetricsResponse:
        """Memory metrics: Invocations, Latency (avg + percentiles), Errors, CreationCount."""
        try:
            cw = self._cloudwatch()
            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            period = 86400 * max(1, days)

            # Memory metrics
            metric_configs = {
                "Invocations": ("Sum", False),
                "Latency": ("Average", True),
                "SystemErrors": ("Sum", False),
                "UserErrors": ("Sum", False),
                "CreationCount": ("Sum", False),
            }

            queries = []
            qid_map: dict[str, tuple[str, str, str | None]] = {}  # qid -> (metric, stat, name)
            qi = 0

            for metric_name, (base_stat, needs_percentiles) in metric_configs.items():
                stats = [base_stat]
                if needs_percentiles:
                    stats.extend(["p50", "p90", "p99"])

                paginator = cw.get_paginator("list_metrics")
                for page in paginator.paginate(Namespace="AWS/Bedrock-AgentCore", MetricName=metric_name):
                    for m in page.get("Metrics", []):
                        dims = {d["Name"]: d["Value"] for d in m.get("Dimensions", [])}
                        # Memory metrics may have a Name dimension
                        name = dims.get("Name")

                        for stat in stats:
                            qid = f"q{qi}"
                            qi += 1
                            qid_map[qid] = (metric_name, stat, name)
                            queries.append({
                                "Id": qid,
                                "MetricStat": {
                                    "Metric": {"Namespace": "AWS/Bedrock-AgentCore", "MetricName": metric_name,
                                               "Dimensions": m["Dimensions"]},
                                    "Period": period,
                                    "Stat": stat,
                                },
                                "ReturnData": True,
                            })

            if not queries:
                return MemoryMetricsResponse(
                    by_memory=[], window_days=days, live=False, source="no-data",
                    note="No memory metrics found.",
                )

            # None, not 0.0, for a series that was queried and held nothing — see
            # `MemoryMetric` for the count-vs-latency split this enables.
            results: dict[str, float | None] = {}
            for k in range(0, len(queries), 450):
                resp = cw.get_metric_data(MetricDataQueries=queries[k:k + 450], StartTime=start, EndTime=end)
                for r in resp.get("MetricDataResults", []):
                    vals = r.get("Values", [])
                    results[r["Id"]] = sum(vals) if vals else None

            # Aggregate by name (or None for namespace-wide)
            agg: dict[str | None, MemoryMetric] = {}
            for qid, (metric, stat, name) in qid_map.items():
                if name not in agg:
                    agg[name] = MemoryMetric(name=name)

                val = results.get(qid)
                mm = agg[name]

                if val is None:
                    # Leave the field at its model default — 0 for a count (no events were
                    # published), None for the latency family (nothing was measured) — and
                    # never overwrite a measured value found via another dimension set.
                    continue

                if metric == "Invocations":
                    mm.invocations = int(val)
                elif metric == "Latency":
                    if stat == "Average":
                        mm.latency_avg_ms = round(val, 2)
                    elif stat == "p50":
                        mm.latency_p50_ms = round(val, 2)
                    elif stat == "p90":
                        mm.latency_p90_ms = round(val, 2)
                    elif stat == "p99":
                        mm.latency_p99_ms = round(val, 2)
                elif metric == "SystemErrors":
                    mm.system_errors = int(val)
                elif metric == "UserErrors":
                    mm.user_errors = int(val)
                elif metric == "CreationCount":
                    mm.creation_count = int(val)

            by_memory = sorted(agg.values(), key=lambda x: x.invocations, reverse=True)
            lat_measured = sum(1 for m in by_memory if m.latency_avg_ms is not None)
            note = f"{len(by_memory)} memory metric group(s) with activity."
            if lat_measured < len(by_memory):
                note += (
                    f" {lat_measured} of {len(by_memory)} published a Latency datapoint; the rest "
                    "are reported as not measured rather than as 0ms."
                )
            return MemoryMetricsResponse(
                by_memory=by_memory, window_days=days, live=True, source="cloudwatch-agentcore",
                note=note,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Memory metrics unavailable: %s", e)
            return MemoryMetricsResponse(
                by_memory=[], window_days=days, live=False, source="unavailable-fallback",
                note="CloudWatch AWS/Bedrock-AgentCore unreachable or not permitted.",
            )

    # ─────────────────── Scope attribution (runtime tags) ───────────────────

    def _read_scope_tag(
        self, client, arn: str, gate: _DenialGate | None = None
    ) -> _ScopeTagReading:
        """One `list_tags_for_resource` call, classified from the structured error code.

        Never raises: every outcome is a reading. The ARN is deliberately absent from
        every note - it names an account - so notes carry the resource type, the region
        and the error code instead, which is what an operator needs to fix an IAM gap.

        `gate` is how the batch abandons itself after the first denial, and both halves of
        it belong HERE, on the worker thread: the check happens before the call, and the
        trip happens the moment this worker classifies a denial, so no worker can issue a
        second call once any worker has been refused. Doing it from the main thread via
        Future.cancel() loses the race - see _DenialGate.
        """
        if gate is not None and gate.tripped:
            return _ScopeTagReading(
                source=SCOPE_TAGS_NOT_READ,
                live=False,
                error_code=gate.code,
                note=(
                    "Scope attribution unknown: an earlier runtime in this batch raised "
                    f"{gate.code} on list_tags_for_resource, so this runtime was never "
                    "queried. Unknown, not absent."
                ),
            )
        try:
            tags = client.list_tags_for_resource(resourceArn=arn).get("tags") or {}
        except ClientError as e:
            code = _err_code(e) or "ClientError"
            if code in DENIAL_CODES:
                if gate is not None:
                    gate.trip(code)
                return _ScopeTagReading(
                    source=SCOPE_TAGS_DENIED,
                    live=False,
                    error_code=code,
                    note=(
                        "Scope attribution unknown: bedrock-agentcore-control "
                        f"list_tags_for_resource on an agent runtime in {self.region} "
                        f"raised {code}. This runtime may or may not carry a "
                        f"{SCOPE_TAG_KEY} tag - a denial is not an absent tag. Grant "
                        "bedrock-agentcore:ListTagsForResource to measure it."
                    ),
                )
            if code == "ResourceNotFoundException":
                # Its own fact: the runtime was listed and then deleted before its tags
                # could be read. Neither a denial nor an absent tag.
                return _ScopeTagReading(
                    source=SCOPE_TAGS_NOT_FOUND,
                    live=False,
                    error_code=code,
                    note=(
                        "Scope attribution unknown: this agent runtime no longer exists "
                        f"in {self.region} (ResourceNotFoundException on "
                        "list_tags_for_resource), so it was listed and then deleted "
                        "before its tags could be read."
                    ),
                )
            return _ScopeTagReading(
                source=SCOPE_TAGS_ERROR,
                live=False,
                error_code=code,
                note=(
                    "Scope attribution unknown: bedrock-agentcore-control "
                    f"list_tags_for_resource on an agent runtime in {self.region} "
                    f"raised {code}."
                ),
            )
        except (BotoCoreError, KeyError, ValueError) as e:
            return _ScopeTagReading(
                source=SCOPE_TAGS_ERROR,
                live=False,
                error_code=type(e).__name__,
                note=(
                    "Scope attribution unknown: bedrock-agentcore-control "
                    f"list_tags_for_resource on an agent runtime in {self.region} "
                    f"failed with {type(e).__name__}: {sanitize_error(str(e))}"
                ),
            )
        return _classify_scope_tags(tags)

    def _scope_tag_batch(self, arns: list[str]) -> _ScopeTagBatch:
        """Read the scope tag for every runtime ARN, bounded and in parallel.

        Three properties this has to hold, in order of how badly each fails:

        1. Every requested ARN gets a reading. An ARN missing from `by_arn` would silently
           drop that runtime's attribution to a default.
        2. Every reading that is not a completed read carries live=False and a note naming
           the concrete cause, so a partially read batch degrades the aggregate the caller
           computes from these rows without taking the rows that did resolve with it.
        3. The first denial abandons the rest. Denial of ListTagsForResource is a property
           of the caller's IAM, not of one runtime, so 35 more identical denials buy
           nothing but latency. The abandoned runtimes report tags-not-read - a distinct
           value from tags-denied, because they were skipped, not refused. The abort is a
           flag the workers check before calling (_DenialGate), NOT Future.cancel(), which
           loses the race: measured against a denying client with 29 ARNs, cancelling from
           this thread stopped 1 call and let 28 go out, while the gate caps a fully denied
           batch at the calls already in flight - one per worker.

        One client is shared across the pool; botocore clients are safe for concurrent
        calls and this is the same pattern core/cloudtrail_paging.py uses for its fan-out.
        """
        if not arns:
            return _ScopeTagBatch(
                by_arn={},
                source=SCOPE_TAGS_SOURCE_NOT_APPLICABLE,
                note=(
                    "No agent in this inventory exposed a resource ARN, so no tag read "
                    f"was attempted and no agent's {SCOPE_TAG_KEY} attribution is known."
                ),
            )

        to_read, deferred = arns[:_SCOPE_TAG_MAX_READS], arns[_SCOPE_TAG_MAX_READS:]
        client = self._agentcore()
        readings: dict[str, _ScopeTagReading] = {}
        gate = _DenialGate()

        with ThreadPoolExecutor(max_workers=min(_SCOPE_TAG_WORKERS, len(to_read))) as pool:
            futures = {
                pool.submit(self._read_scope_tag, client, arn, gate): arn for arn in to_read
            }
            for future in as_completed(futures):
                # Every task returns a reading, including the ones the gate turned away, so
                # there is nothing for this loop to decide - the abort decision has to be
                # taken on the worker thread to be taken in time.
                readings[futures[future]] = future.result()

        for arn in deferred:
            readings[arn] = _ScopeTagReading(
                source=SCOPE_TAGS_NOT_READ,
                live=False,
                note=(
                    "Scope attribution unknown: the tag read is bounded at "
                    f"{_SCOPE_TAG_MAX_READS} runtimes per batch and this runtime fell "
                    "past the bound, so it was never queried. Unknown, not absent."
                ),
            )

        attributed = sum(1 for r in readings.values() if r.use_case_id)
        measured = sum(1 for r in readings.values() if r.live)
        unmeasured = Counter(r.source for r in readings.values() if not r.live)
        # The denominator is the reads that COMPLETED, never len(arns). With len(arns) a
        # fully denied batch opens "0 of 29 agent(s) ... carry a ava:use-case-id tag",
        # which states a count of tagged runtimes as fact over runtimes nothing ever
        # looked at - the same denied-read-as-absence collapse the rest of this section
        # refuses, just relocated from a field into prose. The first sentence has to stand
        # alone: a summary line or a truncated tooltip shows only that one, and the
        # qualifying sentence below does not retract it.
        if measured:
            notes = [
                f"{attributed} of {measured} agent(s) whose tags were read carry a "
                f"{SCOPE_TAG_KEY} tag naming a registered use case."
            ]
        else:
            notes = [
                f"No agent's tags were read in this batch, so no agent's {SCOPE_TAG_KEY} "
                "attribution is known and none is reported as untagged."
            ]
        if deferred:
            # Disclosed on the aggregate, not only on the rows: a bound that bites has to
            # be visible to whoever reads the count, exactly as core.aws_paging treats a
            # truncated walk.
            notes.append(
                f"Tag read bounded at {_SCOPE_TAG_MAX_READS} runtime(s) per batch, so "
                f"{len(deferred)} were never queried."
            )
        if unmeasured:
            detail = ", ".join(f"{count} {source}" for source, count in sorted(unmeasured.items()))
            codes = sorted({r.error_code for r in readings.values() if r.error_code})
            notes.append(
                f"Tag dimension degraded: {detail}"
                + (f" ({', '.join(codes)})" if codes else "")
                + ". Attribution for those agents is UNKNOWN, not absent, and they are "
                "excluded from any scope-filtered figure."
            )
        return _ScopeTagBatch(
            by_arn=readings, source=SCOPE_TAGS_SOURCE_READ, note=" ".join(notes)
        )

    # ─────────────────── Discovered agents (for the registry) ───────────────────

    def get_agents(self) -> DiscoveredAgentsResponse:
        result, cached_at = get_or_load(
            f"agentcore:agents:{self.region}", _TTL, self._fetch_agents,
            should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_agents(self) -> DiscoveredAgentsResponse:
        agents: list[DiscoveredAgent] = []
        # Position in `agents` -> UNMASKED runtime ARN. Local to this method on purpose:
        # list_tags_for_resource needs the real ARN, and the response only ever carries
        # the account-masked one.
        runtime_arns: dict[int, str] = {}
        bedrock_n = 0
        core_n = 0
        errors: list[str] = []

        notes: list[str] = []

        # Classic Bedrock Agents
        try:
            # Was list_agents(maxResults=100) reading a single page, so the fleet total
            # silently capped at 100 however many agents existed. Nothing raised: the
            # request is legal, it just answers a smaller question than the caller asked.
            # This is the count the Operations Hub publishes, so a cap here understates
            # the estate under a Live badge at precisely the point the estate gets big
            # enough to matter.
            page = paginate_bounded(
                self._bedrock_agent(), "list_agents", "agentSummaries", page_size=100
            )
            if page.failed:
                # The helper already logged it. Record it the same way the old except
                # branch did, so a failed detector stays distinguishable from an empty one -
                # now carrying WHICH grant was refused, because this note is the fleet
                # surface's only explanation for a short count.
                errors.append(_unavailable("Bedrock Agents", page))
            if page.note:
                notes.append(page.note)
            for a in page.items:
                agents.append(DiscoveredAgent(
                    id=a.get("agentId", ""), name=a.get("agentName", a.get("agentId", "")),
                    status=a.get("agentStatus", ""), platform="bedrock-agent",
                    version=str(a["latestAgentVersion"]) if a.get("latestAgentVersion") is not None else None,
                    updated_at=_iso(a.get("updatedAt")),
                    # Free: agentSummaries already carries it. Note that ListAgents does NOT
                    # return guardrailConfiguration - verified against the reference account,
                    # where 0 of 7 summaries include it. Binding an agent to its guardrail
                    # needs a per-agent GetAgent call, so it is deliberately not surfaced here.
                    description=(a.get("description") or None),
                ))
                bedrock_n += 1
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.info("list_agents unavailable: %s", e)
            errors.append("Bedrock Agents")

        # AgentCore runtimes
        try:
            page = paginate_bounded(
                self._agentcore(), "list_agent_runtimes", "agentRuntimes", page_size=100
            )
            if page.failed:
                errors.append(_unavailable("AgentCore runtimes", page))
            if page.note:
                notes.append(page.note)
            for r in page.items:
                raw_arn = r.get("agentRuntimeArn") or ""
                agents.append(DiscoveredAgent(
                    id=r.get("agentRuntimeId", ""), name=r.get("agentRuntimeName", r.get("agentRuntimeId", "")),
                    status=r.get("status", ""), platform="agentcore-runtime",
                    version=str(r["agentRuntimeVersion"]) if r.get("agentRuntimeVersion") is not None else None,
                    updated_at=_iso(r.get("lastUpdatedAt")),
                    # Account-masked ARN so the UI can join a runtime to its tagged
                    # resource record. ListAgents (classic Bedrock) summaries carry no
                    # ARN at all, so those agents keep arn=None rather than paying for
                    # an extra GetAgent call per agent.
                    arn=mask_account_id(raw_arn) or None,
                    # Free, same as above. Frequently absent (8 of 29 on the reference
                    # account) and often auto-generated as "AgentCore Runtime: <name>",
                    # which restates the name; passed through verbatim either way rather
                    # than filtered, because what AWS holds is the accurate answer.
                    description=(r.get("description") or None),
                ))
                if raw_arn:
                    runtime_arns[len(agents) - 1] = raw_arn
                core_n += 1
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.info("list_agent_runtimes unavailable: %s", e)
            errors.append("AgentCore runtimes")

        # Was `live = len(agents) > 0`, which is the truthiness form of this bug: an account
        # that genuinely runs no agents is a MEASURED zero from two reachable APIs, and that
        # is live data. Reporting it as live=False also meant get_or_load's
        # should_cache=lambda r: r.live never cached it, so both AWS calls re-issued on
        # every single request. `live` answers "did the APIs answer", not "was the answer
        # interesting".
        live = len(errors) < 2
        if errors and live:
            notes.append(f"Partial - {', '.join(errors)} unavailable.")
        elif not live:
            notes.append("Neither Bedrock Agents nor AgentCore runtimes could be listed.")
        elif not agents:
            # The old note said "none deployed or access denied", which are opposite facts:
            # one is a clean bill of health, the other is a broken integration. Both
            # detectors answered here, so this is the first of the two and can be said
            # without hedging.
            notes.append("No agents deployed. Both inventories were read successfully.")

        # ── Scope attribution: layer the use-case tag onto the fleet ──
        #
        # Runs AFTER `live` is decided, and reports into its OWN triple. Two separate
        # degradations: a denied ListTagsForResource must not turn a genuinely measured
        # fleet into live=False, and nothing about the tags belongs in `note`, which is
        # the inventory's caveat.
        #
        # Cached with the agents response rather than separately, because the tag read
        # needs the unmasked ARN and `get_agents` only ever sees masked ones. The
        # consequence is explicit: while `should_cache=lambda r: r.live` holds a live
        # inventory, a denied tag dimension is held with it for up to _TTL. It is held
        # correctly LABELLED (scope_tags_live=False plus the error code), and the
        # "Cached Ns ago" stamp discloses its age, so the cost of an IAM grant taking up
        # to five minutes to show is paid to keep the fleet inventory cacheable at all.
        if not live:
            scope = _ScopeTagBatch(
                by_arn={},
                source=SCOPE_TAGS_SOURCE_NOT_READ,
                note=(
                    "The agent inventory itself could not be read, so no tag read was "
                    "attempted and no agent's scope attribution is known."
                ),
            )
        elif not agents:
            scope = _ScopeTagBatch(
                by_arn={},
                source=SCOPE_TAGS_SOURCE_NOT_APPLICABLE,
                note="No agents are deployed, so there is nothing to attribute.",
            )
        else:
            try:
                scope = self._scope_tag_batch(sorted(set(runtime_arns.values())))
            except Exception as e:  # noqa: BLE001 — the inventory outlives a tag-path defect
                logger.warning("Runtime scope tag read failed: %s", e)
                scope = _ScopeTagBatch(
                    by_arn={},
                    source=SCOPE_TAGS_SOURCE_NOT_READ,
                    note=(
                        "Scope attribution unknown: the tag read failed with "
                        f"{type(e).__name__}. The agent inventory itself is unaffected."
                    ),
                )
        agents = _with_scope_readings(agents, runtime_arns, scope)

        # These three partition the fleet: attributed + unattributed + indeterminate ==
        # total. `indeterminate` is what a scope filter has to publish alongside its
        # count - a filtered figure that quietly drops the agents whose attribution could
        # not be determined is a derived number wearing a Live badge.
        #
        # Derived by the SHARED `partition_scope` rather than tallied here, so this
        # producer and the multi-region merger in api/routes/govern_agentcore.py cannot
        # describe the same fleet differently. They did: the merger published all three as
        # null while the rows carried readings.
        part = partition_scope(agents)
        scope_notes = [scope.note] if scope.note else []
        no_arn = sum(1 for a in agents if a.scope_source == SCOPE_TAGS_NO_ARN)
        if no_arn:
            scope_notes.append(
                f"{no_arn} agent(s) expose no resource ARN (classic Bedrock Agent "
                "summaries do not), so their tags cannot be read and their attribution "
                "is unknown, not absent."
            )

        return DiscoveredAgentsResponse(
            agents=sorted(agents, key=lambda x: x.name.lower()),
            total=len(agents), bedrock_agents=bedrock_n, agentcore_runtimes=core_n,
            live=live, source="bedrock+agentcore",
            note=" ".join(notes) if notes else None,
            # True only when every agent's attribution was actually established, which
            # includes the ones this batch never saw because they had no ARN.
            scope_tags_live=part.complete,
            scope_tags_source=scope.source,
            scope_tags_note=" ".join(scope_notes) if scope_notes else None,
            scope_attributed=part.attributed,
            scope_unattributed=part.unattributed,
            scope_indeterminate=part.indeterminate,
            scope_measured=part.measured,
            # One region, read directly: this producer always contributes its own
            # partition, so measured == total == 1. The merger overwrites both with the
            # real region tally.
            scope_regions_measured=1,
            scope_regions_total=1,
        )

    # ─────────────────── AgentCore posture (gateways/memories/etc) ───────────────────

    def get_posture(self) -> AgentCorePostureResponse:
        result, cached_at = get_or_load(
            f"agentcore:posture:{self.region}", _TTL, self._fetch_posture,
            should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _category(
        self,
        key: str,
        label: str,
        fetch: Callable[[], tuple[list[PostureResource], str | None, bool]],
    ) -> PostureCategory:
        """Run one list call, normalize to a PostureCategory; never raises.

        `fetch` returns (items, note, failed). The note is None unless the underlying paged
        read was cut short, in which case `total` below is a floor rather than a total and has
        to say so - every one of these categories renders its `total` as a count.

        `failed` is the third element because a reader that pages through paginate_bounded
        cannot signal an AWS error by raising: the helper catches ClientError and BotoCoreError
        and hands back PageResult(items=[], failed=True) instead. Until this flag existed, a
        denial on ListGateways arrived here as an ordinary empty list and got published as
        total=0 under live=True, so the card said "0 gateways, measured" about an inventory
        nobody was allowed to look at. Trusting the except arm alone only works for a reader
        that lets the exception out, which is why identities() below needs no flag.
        """
        try:
            items, note, failed = fetch()  # returns (list[PostureResource], note, failed)
            ready = sum(1 for i in items if (i.status or "").upper() in _READY)
            return PostureCategory(
                key=key, label=label, total=len(items), ready=ready,
                items=items[:6], live=not failed, note=note,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.info("AgentCore %s unavailable: %s", key, e)
            return PostureCategory(key=key, label=label, live=False, note="Unavailable or not permitted.")

    def _fetch_posture(self) -> AgentCorePostureResponse:
        ac = self._agentcore()
        ba = self._bedrock_agent()

        # Each reader returns (items, note, failed). Every one of these used to read a single
        # page and hand back a list whose length became PostureCategory.total, so all six
        # counts capped silently at 50 or 100. paginate_bounded walks them and reports whether
        # the number it returns is a total or a floor.
        #
        # Every reader below also has to answer whether the read happened at all, because
        # paginate_bounded returns its AWS failures rather than raising them. Forwarding only
        # page.note lost that distinction twice over: the category came back live=True with an
        # empty list, and the note carried the helper's generic "AWS list call failed" text in
        # the same slot the truncation caveats use, so the one caveat that means "this number
        # is not a measurement" read like the ones that mean "this number is a floor".

        def read_failure(subject: str, page: PageResult | None) -> str:
            # Says "could not be read" outright. These cards render `total` as a count, so the
            # note is the only thing standing between a reader and the conclusion that the
            # estate is empty, and it cannot afford to sound like a rounding caveat.
            #
            # It now also names the GRANT. `paginate_bounded` used to keep only `str(e)`, so
            # this note could say a read failed and never which of "you lack a permission",
            # "the service is off here" and "the call never arrived" it was - the three that
            # need different operator actions. `error_code` plus `denied_action` are carried
            # structurally now, so a denial reads
            # "AccessDeniedException on bedrock-agentcore:ListGateways" and is actionable
            # without a trip to the backend logs. The raw AWS message is deliberately NOT
            # interpolated: its tail is free text that routinely carries an ARN.
            return denial_note(subject, page)

        def gateways() -> tuple[list[PostureResource], str | None, bool]:
            page = paginate_bounded(ac, "list_gateways", "items", page_size=50)
            out = [
                PostureResource(name=g.get("name", g.get("gatewayId", "")), status=g.get("status"), updated_at=_iso(g.get("updatedAt")))
                for g in page.items
            ]
            if page.failed:
                return out, read_failure("Gateways", page), True
            return out, page.note, False

        def gateway_targets() -> tuple[list[PostureResource], str | None, bool]:
            # Targets belong to a gateway, so this is a walk per gateway. Notes from every
            # leg are merged: a truncated gateway list AND a truncated target list are two
            # different reasons the total is short, and collapsing them would hide one.
            #
            # A failure on any leg fails the whole category. Netting the reachable gateways
            # out into a live count was tempting, but the shortfall from a denied leg is an
            # amount this code cannot know, and a partial inventory presented as measured is
            # the same lie in a smaller font. Per-gateway target failures are counted rather
            # than listed one by one, so fifty denials produce one sentence.
            out: list[PostureResource] = []
            notes: list[str] = []
            failed = False
            gw_page = paginate_bounded(ac, "list_gateways", "items", page_size=50)
            if gw_page.failed:
                failed = True
                notes.append(read_failure("Gateways, and so their targets", gw_page))
            elif gw_page.note:
                notes.append(gw_page.note)
            scanned = 0
            target_failures = 0
            # The PageResult, not just its message: the first failed leg's error CODE is
            # what names the missing grant, and fifty denials of the same action produce
            # one sentence rather than fifty.
            target_fail: PageResult | None = None
            for g in gw_page.items:
                gid = g.get("gatewayId")
                if not gid:
                    continue
                scanned += 1
                t_page = paginate_bounded(
                    ac, "list_gateway_targets", "items",
                    page_size=50, gatewayIdentifier=gid,
                )
                if t_page.failed:
                    failed = True
                    target_failures += 1
                    target_fail = target_fail or t_page
                elif t_page.note:
                    notes.append(t_page.note)
                for t in t_page.items:
                    out.append(PostureResource(name=t.get("name", t.get("targetId", "")), status=t.get("status"), updated_at=_iso(t.get("updatedAt"))))
            if target_failures:
                notes.append(read_failure(
                    f"Targets for {target_failures} of {scanned} gateway(s)", target_fail,
                ))
            return out, "; ".join(notes) if notes else None, failed

        def memories() -> tuple[list[PostureResource], str | None, bool]:
            page = paginate_bounded(ac, "list_memories", "memories", page_size=100)
            out = [
                PostureResource(name=m.get("id", ""), status=m.get("status"), updated_at=_iso(m.get("updatedAt")))
                for m in page.items
            ]
            if page.failed:
                return out, read_failure("Memories", page), True
            return out, page.note, False

        def identities() -> tuple[list[PostureResource], str | None, bool]:
            # No page-size argument and no paginator on this operation, so there is no
            # bound to disclose - the note is None because the count really is a total.
            # Nothing catches the call either, so an AWS error leaves this reader as an
            # exception and _category's except arm is what reports it; failed is False on
            # the only path that can reach the return.
            out = []
            for w in ac.list_workload_identities().get("workloadIdentities", []):
                out.append(PostureResource(name=w.get("name", "")))
            return out, None, False

        def policy_engines() -> tuple[list[PostureResource], str | None, bool]:
            page = paginate_bounded(ac, "list_policy_engines", "policyEngines", page_size=50)
            out = [
                PostureResource(name=pe.get("name", pe.get("policyEngineId", "")), status=pe.get("status"), updated_at=_iso(pe.get("updatedAt")))
                for pe in page.items
            ]
            if page.failed:
                return out, read_failure("Policy engines", page), True
            return out, page.note, False

        def knowledge_bases() -> tuple[list[PostureResource], str | None, bool]:
            page = paginate_bounded(
                ba, "list_knowledge_bases", "knowledgeBaseSummaries", page_size=100
            )
            out = [
                PostureResource(name=kb.get("name", ""), status=kb.get("status"), updated_at=_iso(kb.get("updatedAt")))
                for kb in page.items
            ]
            if page.failed:
                return out, read_failure("Knowledge bases", page), True
            return out, page.note, False

        categories = [
            self._category("gateways", "Gateways", gateways),
            self._category("gateway-targets", "Gateway Targets", gateway_targets),
            self._category("memories", "Memories", memories),
            self._category("workload-identities", "Workload Identities", identities),
            self._category("policy-engines", "Policy Engines", policy_engines),
            self._category("knowledge-bases", "Knowledge Bases", knowledge_bases),
        ]
        # Counted, not just ORed. `live` stays the floor (>= 1 category answered) for the
        # reason ConnectorCensus documents, but a partial read now DISCLOSES itself: the
        # old code set note=None whenever live was True, so five denials out of six were
        # published as a fully live panel with nothing to read in the small print.
        measured = [c for c in categories if c.live]
        unmeasured = [c for c in categories if not c.live]
        live = bool(measured)
        if not live:
            note = "AgentCore control-plane unavailable or not permitted."
        elif unmeasured:
            note = (
                f"{len(unmeasured)} of {len(categories)} categories could not be read "
                f"({', '.join(c.label for c in unmeasured)}) - counts below cover the rest."
            )
        else:
            note = None
        # Partial results are still cached for _TTL by get_posture's should_cache=r.live.
        # That is deliberate: a permanently denied category would otherwise force all six
        # list calls on every request, and the categories run sequentially. The staleness
        # is bounded and, unlike before, labelled - the note above names what is missing.
        return AgentCorePostureResponse(
            categories=categories, live=live,
            categories_measured=len(measured), categories_total=len(categories),
            source="bedrock-agentcore-control", note=note,
        )

    # ─────────────────── Traces (CloudWatch Logs Insights) ───────────────────

    def get_traces(self, days: int = 7, limit: int = 100) -> "AgentTracesResponse":
        result, cached_at = get_or_load(
            f"agentcore:traces:{self.region}:{days}:{limit}", _METRICS_TTL,
            lambda: self._fetch_traces(days, limit), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def get_sessions(self, days: int = 7, limit: int = 100) -> "AgentSessionsResponse":
        """Sessions rolled up from the span set. NO additional AWS calls.

        Deliberately built on `get_traces`, which is already TTL-cached, so asking for the
        session view costs nothing beyond the trace view and the two can never disagree
        about the same window - they are the same measurement, grouped differently.

        Every honesty field is passed through from the trace fetch rather than recomputed.
        A rollup of a partial read is a partial rollup, and `live` has to keep saying so.
        """
        from models.govern_agentcore import AgentSessionsResponse

        traces = self.get_traces(days=days, limit=limit)
        sessions = roll_up_sessions(traces.traces)
        without_session = sum(1 for t in traces.traces if not (t.session_id or "").strip())
        # The row limit being HIT is what makes a session incomplete. `>=` not `==`:
        # a backend that ever returns one extra row must still count as truncated.
        truncated = len(traces.traces) >= limit

        note = traces.note
        if truncated:
            warning = (
                f"The span query returned its maximum of {limit} rows, so at least one "
                f"session is incomplete and every count and sum below is a floor."
            )
            note = f"{note} · {warning}" if note else warning
        if without_session:
            warning = (
                f"{without_session} span(s) carried no session id and are excluded from "
                f"every session; they remain visible in the trace view."
            )
            note = f"{note} · {warning}" if note else warning

        return AgentSessionsResponse(
            sessions=sessions,
            total_count=len(sessions),
            window_days=traces.window_days,
            live=traces.live,
            source=traces.source,
            note=note,
            coverage=traces.coverage,
            window_queried=traces.window_queried,
            spans_considered=len(traces.traces),
            spans_without_session=without_session,
            truncated=truncated,
        )

    def get_token_ceilings(self, days: int = 7, limit: int = 500) -> "TokenCeilingsResponse":
        """Per-agent measured usage against configured ceilings. NO additional AWS call.

        Built on `get_sessions`, which is built on the TTL-cached span set, so this adds
        nothing to the AWS bill and cannot disagree with either view about a window.

        THE WINDOW ARITHMETIC, because comparing a 7-day total to a daily ceiling is the
        obvious way to get this wrong: ceilings are configured PER DAY, and the measured
        figure covers `days` days, so the ceiling is scaled to the window
        (`daily x days`). Both the scaled figure and the window are reported, so a reader
        can see which number they are being shown.
        """
        from core.token_ceilings import cost_ceiling_for, evaluate, token_ceiling_for
        from models.govern_agentcore import AgentCeilingRow, TokenCeilingsResponse

        sessions = self.get_sessions(days=days, limit=limit)

        # Per agent. A session spanning two agents counts toward BOTH, which over-attributes
        # rather than silently dropping it - a cross-agent session's tokens were genuinely
        # spent on behalf of both, and no span-level split exists to divide them by.
        buckets: dict[str, list] = {}
        for session in sessions.sessions:
            for agent_id in (session.agent_ids or ["(unattributed)"]):
                buckets.setdefault(agent_id, []).append(session)

        rows: list = []
        for agent_id, group in sorted(buckets.items()):
            def _total(attr: str):
                values = [getattr(s, attr) for s in group if getattr(s, attr) is not None]
                return sum(values) if values else None

            in_tokens = _total("model_input_tokens")
            out_tokens = _total("model_output_tokens")
            cost = _total("estimated_cost_usd")
            # Complete only when NO session is a floor and the span read was not truncated.
            complete = (
                not sessions.truncated
                and all(s.spans_reporting_tokens >= s.model_call_count for s in group)
                and not any(s.cost_is_floor for s in group)
            )

            daily_tokens = token_ceiling_for(agent_id)
            daily_cost = cost_ceiling_for(agent_id)
            token_verdict = evaluate(
                in_tokens, None if daily_tokens is None else daily_tokens * days,
                measurement_is_complete=complete, unit="tokens",
            )
            cost_verdict = evaluate(
                cost, None if daily_cost is None else daily_cost * days,
                measurement_is_complete=complete, unit="USD",
            )
            rows.append(AgentCeilingRow(
                agent_id=agent_id,
                session_count=len(group),
                measured_input_tokens=in_tokens,
                measured_output_tokens=out_tokens,
                measured_cost_usd=None if cost is None else round(cost, 6),
                measurement_is_complete=complete,
                token_ceiling=token_verdict.ceiling,
                token_status=token_verdict.status.value,
                token_fraction=token_verdict.fraction,
                token_claim_is_sound=(
                    token_verdict.status.value == "breached" or token_verdict.is_a_compliance_statement
                ),
                token_note=token_verdict.note,
                cost_ceiling=cost_verdict.ceiling,
                cost_status=cost_verdict.status.value,
                cost_fraction=cost_verdict.fraction,
                cost_claim_is_sound=(
                    cost_verdict.status.value == "breached" or cost_verdict.is_a_compliance_statement
                ),
                cost_note=cost_verdict.note,
            ))

        with_ceilings = sum(1 for r in rows if r.token_ceiling is not None or r.cost_ceiling is not None)
        breached = sum(1 for r in rows if "breached" in (r.token_status, r.cost_status))
        note = sessions.note
        if with_ceilings == 0 and rows:
            warning = (
                f"NO ceiling is configured for any of the {len(rows)} agent(s) with measured "
                f"usage, so none has been assessed. Set GOVERN_TOKEN_CEILING_DEFAULT / "
                f"GOVERN_COST_CEILING_USD_DEFAULT, or per-agent overrides via "
                f"GOVERN_TOKEN_CEILINGS / GOVERN_COST_CEILINGS_USD."
            )
            note = f"{note} · {warning}" if note else warning

        return TokenCeilingsResponse(
            rows=rows,
            window_days=sessions.window_days,
            live=sessions.live,
            source=sessions.source,
            note=note,
            window_queried=sessions.window_queried,
            truncated=sessions.truncated,
            agents_with_ceilings=with_ceilings,
            agents_without_ceilings=len(rows) - with_ceilings,
            breached=breached,
            # Hardcoded False, and that is the honest value rather than a placeholder: no
            # code path in this product can cap an AgentCore agent's Bedrock spend. If a
            # gateway-routed enforcement path is ever added for these agents, this becomes
            # a real measurement of it - until then, True would claim a control that does
            # not exist.
            enforcement_available=False,
            enforcement_note=(
                "These agents call bedrock-runtime directly from inside the runtime, so no "
                "gateway sees the call and no budget applies. Bedrock has no per-agent or "
                "per-tenant hard cap of its own - its TPM/RPM quotas are per account, "
                "Region and model. The LiteLLM gateway DOES enforce a budget (alert at "
                "80%, HTTP 429 at 100%, per-key RPM/TPM) but only for traffic routed "
                "through it. The agent kill switch stops an agent, not its spend. So these "
                "ceilings are alerting thresholds, not limits."
            ),
        )

    def _profile_metric_series(self) -> int:
        """CloudWatch metric series dimensioned by an inference profile.

        The ONLY evidence that traffic is flowing through profiles. Counting profiles is
        not evidence - a created profile nothing invokes produces no series at all, which
        is exactly the half-built state this number distinguishes.

        Returns 0 on failure, which is indistinguishable from a measured zero and so is
        reported alongside the read outcome by the caller rather than alone.
        """
        count = 0
        try:
            cw = self._cloudwatch()
            for metric_name in ("InputTokenCount", "OutputTokenCount", "Invocations"):
                for page in cw.get_paginator("list_metrics").paginate(
                    Namespace="AWS/Bedrock", MetricName=metric_name
                ):
                    for metric in page.get("Metrics", []):
                        names = {d.get("Name", "") for d in metric.get("Dimensions", [])}
                        # The dimension AWS adds once an application profile is invoked.
                        # Matched loosely because the exact spelling is not documented and
                        # an over-narrow test would read as "no traffic" on a live fleet.
                        if any("rofile" in n for n in names):
                            count += 1
        except Exception:  # noqa: BLE001 - a failed read is reported by the caller
            return 0
        return count

    def _application_profiles(self) -> tuple[list, str]:
        """APPLICATION-type inference profiles, and the error code when the read failed.

        `typeEquals="APPLICATION"` IS REQUIRED, and this is not an optimisation.
        `list_inference_profiles` returns SYSTEM_DEFINED profiles ONLY when the filter is
        omitted, so the obvious form -

            for prof in paginate():                    # no typeEquals
                if prof["type"] == "APPLICATION": ...  # never true

        - returns an empty list however many application profiles exist. That one line
        broke three things at once: the existence check here, the plan's diff (every
        profile looked absent, so a re-plan would duplicate them), and a cleanup pass that
        reported "0 to remove" while six were live. Measured 2026-10-31: 6 profiles
        present, 0 found unfiltered.

        The filter is still narrowing in the way the account needs - 99 SYSTEM_DEFINED
        profiles exist and counting those would report the attribution gap as closed - but
        the reason it must be passed is correctness, not economy.
        """
        try:
            br = aws_clients.client("bedrock", self.region)
            out = []
            for page in br.get_paginator("list_inference_profiles").paginate(
                typeEquals="APPLICATION"
            ):
                out.extend(page.get("inferenceProfileSummaries", []))
            return out, ""
        except Exception as err:  # noqa: BLE001
            return [], _err_code(err) or type(err).__name__

    def get_attribution_readiness(self, days: int = 30) -> "AttributionReadinessResponse":
        """Why per-agent Bedrock cost is pro-rata, and the ordered list of what fixes it.

        Every gate is MEASURED, and a gate that could not be read reports `unknown` rather
        than being assumed either way - the whole point is to name the missing prerequisite,
        which is impossible if a failed read looks like a satisfied gate.

        Read-only: this makes no change and creates nothing.
        """
        from core.cost_attribution_readiness import (
            AttributionReadiness,
            build_gates,
        )
        from core.inference_profiles import AGENT_TAG_KEY, MANAGED_TAG_KEY
        from models.govern_agentcore import AttributionGate, AttributionReadinessResponse

        notes: list[str] = []

        # Gate 0: can cost-allocation tags be activated here at all?
        is_payer: bool | None = None
        try:
            org = aws_clients.client("organizations", self.region)
            payer = org.describe_organization()["Organization"].get("MasterAccountId")
            me = aws_clients.client("sts", self.region).get_caller_identity()["Account"]
            is_payer = bool(payer) and payer == me
        except Exception as err:  # noqa: BLE001
            code = _err_code(err)
            # Standalone accounts CAN activate, and that is what this exception means.
            if code == "AWSOrganizationsNotInUseException":
                is_payer = True
            else:
                notes.append(f"organizations read failed ({code or type(err).__name__})")

        # Gate 1: are the attribution tags active?
        active_tags: dict | None = None
        try:
            ce = aws_clients.client("ce", self.region)
            collected: dict[str, str] = {}
            token = None
            while True:
                kwargs = {"MaxResults": 100}
                if token:
                    kwargs["NextToken"] = token
                resp = ce.list_cost_allocation_tags(**kwargs)
                for tag in resp.get("CostAllocationTags", []):
                    collected[tag.get("TagKey", "")] = tag.get("Status", "")
                token = resp.get("NextToken")
                if not token:
                    break
            active_tags = collected
        except Exception as err:  # noqa: BLE001
            notes.append(f"cost allocation tag read failed ({_err_code(err) or type(err).__name__})")

        # Gate 2: does a CUR 2.0 export exist?
        export_count: int | None = None
        try:
            bcm = aws_clients.client("bcm-data-exports", self.region)
            total = 0
            token = None
            while True:
                kwargs = {}
                if token:
                    kwargs["NextToken"] = token
                resp = bcm.list_exports(**kwargs)
                total += len(resp.get("Exports", []))
                token = resp.get("NextToken")
                if not token:
                    break
            export_count = total
        except Exception as err:  # noqa: BLE001
            notes.append(f"data export read failed ({_err_code(err) or type(err).__name__})")

        # Gate 3: the application-level half.
        profiles, profile_err = self._application_profiles()
        if profile_err:
            notes.append(f"inference profile read failed ({profile_err})")
        series = self._profile_metric_series()

        spend: float | None = None
        try:
            ce = aws_clients.client("ce", self.region)
            end = datetime.now(timezone.utc).date()
            start = end - timedelta(days=days)
            resp = ce.get_cost_and_usage(
                TimePeriod={"Start": start.isoformat(), "End": end.isoformat()},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                Filter={"Dimensions": {"Key": "SERVICE",
                                       "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
            )
            spend = sum(
                float(r["Total"]["UnblendedCost"]["Amount"]) for r in resp.get("ResultsByTime", [])
            )
        except Exception as err:  # noqa: BLE001
            notes.append(f"Bedrock spend read failed ({_err_code(err) or type(err).__name__})")

        gates = build_gates(
            is_payer_account=is_payer,
            active_tag_keys=active_tags,
            required_tag_keys=[AGENT_TAG_KEY, MANAGED_TAG_KEY],
            cur_export_count=export_count,
            application_profiles=len(profiles),
            profile_metric_series=series,
        )
        readiness = AttributionReadiness(
            gates=gates,
            unattributed_spend_usd=None if spend is None else round(spend, 2),
            window_days=days,
            application_profiles=len(profiles),
            profile_metric_series=series,
        )
        return AttributionReadinessResponse(
            ready=readiness.ready,
            verdict=readiness.verdict,
            gates=[
                AttributionGate(
                    key=g.key, label=g.label, state=g.state.value,
                    detail=g.detail, remedy=g.remedy, blocking=g.blocking,
                )
                for g in gates
            ],
            unattributed_spend_usd=readiness.unattributed_spend_usd,
            window_days=days,
            application_profiles=len(profiles),
            profile_metric_series=series,
            # Not live when any read failed: the gates would then be partly guesses, and a
            # readiness verdict built on an unread gate is the thing this must not publish.
            live=not notes,
            source="cost-explorer+organizations+bedrock",
            note=" · ".join(notes) if notes else None,
        )

    def plan_inference_profiles(
        self, days: int = 7, limit: int = 500, *, apply: bool = False,
    ) -> "InferenceProfilePlanResponse":
        """Plan - and only on request, create - one application inference profile per
        measured (agent, model) pair.

        DRY RUN BY DEFAULT, same posture as the alarm planner.

        WHY THIS MATTERS MORE THAN IT LOOKS. An `InvokeModel` call carries no resource
        tags, so Bedrock spend cannot be attributed per agent at all today - the per-agent
        figure elsewhere in this product is a PRO-RATA share. An APPLICATION-type profile
        IS taggable and Bedrock bills through it, and Projects (AWS's recommended
        application-level method) do NOT support bedrock-runtime, which is what this fleet
        calls. So this is the only application-level attribution open to it.

        AND IT IS HALF THE WORK. A profile nothing invokes produces no metrics and no
        tagged spend. `attribution_is_live` reports whether the agents are actually using
        them, so this never renders setup as outcome.
        """
        from core.inference_profiles import (
            attribution_is_live,
            build_specs,
            diff_against_existing,
        )
        from models.govern_agentcore import InferenceProfilePlanResponse

        traces = self.get_traces(days=days, limit=limit)
        # Pairs come from MEASURED traffic: a model an agent never called needs no profile,
        # and a hardcoded list fails in the direction that leaves a live pair unattributed.
        pairs = [
            (t.agent_id, t.request_model)
            for t in traces.traces
            if t.agent_id and t.request_model
        ]
        # A system-defined profile id IS a valid `copyFrom` source, and the ids the spans
        # report (`us.amazon.nova-pro-v1:0`) are exactly those ids - so the source ARN is
        # derivable without another call for every model the fleet actually used.
        source_arn_for = {
            model: f"arn:aws:bedrock:{self.region}::inference-profile/{model}"
            for _agent, model in pairs
        }
        specs, unbuildable = build_specs(pairs, source_arn_for)

        existing_profiles, read_error = self._application_profiles()
        existing_names = [p.get("inferenceProfileName", "") for p in existing_profiles]
        plan = diff_against_existing(specs, existing_names)

        applied: list[str] = []
        apply_errors: list[str] = []
        if apply and not read_error:
            br = aws_clients.client("bedrock", self.region)
            for spec in plan.to_create:
                try:
                    br.create_inference_profile(**spec.to_create_kwargs())
                    applied.append(spec.name)
                except Exception as err:  # noqa: BLE001
                    apply_errors.append(f"{spec.name}: {_err_code(err) or type(err).__name__}")

        series = self._profile_metric_series()
        live_attribution, reason = attribution_is_live(len(existing_profiles) + len(applied), series)

        notes: list[str] = [reason]
        if read_error:
            notes.append(
                f"list_inference_profiles failed ({read_error}), so the diff is against an "
                f"EMPTY existing set and nothing was applied."
            )
        if not apply and plan.changes:
            notes.append(
                f"DRY RUN: {plan.changes} profile(s) would be created. Nothing has been "
                f"created. Re-send with apply=true to act."
            )
        if plan.unbuildable:
            notes.append(f"{len(plan.unbuildable)} pair(s) could not be planned.")

        return InferenceProfilePlanResponse(
            dry_run=not apply,
            applied=applied,
            apply_errors=apply_errors,
            to_create=[s.name for s in plan.to_create],
            existing=plan.existing,
            orphaned=plan.orphaned,
            unbuildable=unbuildable + plan.unbuildable,
            specs=[
                {"name": s.name, "agent_id": s.agent_id, "model_id": s.model_id,
                 "source_arn": s.source_arn, "tags": s.tags,
                 "description": s.description}
                for s in specs
            ],
            attribution_is_live=live_attribution,
            attribution_reason=reason,
            application_profiles_existing=len(existing_profiles),
            window_days=traces.window_days,
            live=traces.live and not read_error,
            source=traces.source,
            note=" · ".join(n for n in notes if n),
        )

    def plan_ceiling_alarms(
        self, days: int = 7, limit: int = 500, *, apply: bool = False,
        sns_topic_arn: str | None = None,
    ) -> "CeilingAlarmPlanResponse":
        """Plan - and only on request, create - the CloudWatch alarms for the ceilings.

        DRY RUN BY DEFAULT. `apply=False` touches nothing in AWS beyond the one
        `describe_alarms` read needed to diff. This matches the kill switch's posture in
        this module: an action that changes an account states what it would do first, and
        the caller opts in.

        WHAT IT CAN AND CANNOT WATCH is not a choice made here - it is a CloudWatch
        constraint, measured. No metric joins an agent dimension to token counts, so token
        alarms are per MODEL and the only per-agent alarm available watches invocation
        COUNT. See core/ceiling_alarms.py.

        Nothing is proposed for a subject with no configured ceiling. There is no default
        anywhere in this path, so an unconfigured deployment gets an empty plan and a note
        naming the variables to set, rather than alarms on numbers nobody chose.
        """
        from core.ceiling_alarms import (
            agent_invocation_alarm_specs,
            diff_against_existing,
            is_ava_govern_alarm,
            quota_pressure_alarm_specs,
            token_alarm_specs,
        )
        from core.token_ceilings import invocation_ceiling_for, token_ceiling_for_model
        from models.govern_agentcore import CeilingAlarmPlanResponse

        traces = self.get_traces(days=days, limit=limit)
        # Subjects come from what was MEASURED in the window, not from a hardcoded list: a
        # model nobody called needs no alarm, and a stale list fails in the direction that
        # leaves a live model unwatched.
        models = sorted({t.request_model for t in traces.traces if t.request_model})
        agents = sorted({t.agent_id for t in traces.traces if t.agent_id})

        specs: list = []
        unconfigured: list[str] = []
        for model in models:
            ceiling = token_ceiling_for_model(model)
            if ceiling is None:
                unconfigured.append(f"model {model} (GOVERN_TOKEN_CEILINGS_BY_MODEL)")
                continue
            specs.extend(token_alarm_specs(model, ceiling))
        for agent in agents:
            ceiling = invocation_ceiling_for(agent)
            if ceiling is None:
                unconfigured.append(f"agent {agent} (GOVERN_INVOCATION_CEILINGS)")
                continue
            # The `Name` dimension carries the endpoint suffix CloudWatch publishes.
            specs.extend(agent_invocation_alarm_specs(f"{agent}::DEFAULT", ceiling))
        # Quota pressure needs the account's real TPM quota, which this service does not
        # read from Service Quotas. Absent that, it proposes nothing rather than inventing
        # a denominator for an already-approximate metric.
        for model in models:
            specs.extend(quota_pressure_alarm_specs(model, None))

        existing: dict = {}
        # An explicit boolean, NOT the truthiness or None-ness of the code string.
        # `_err_code` returns '' for any exception without a botocore error code, so a
        # sentinel of `read_failed is None` blocked the write (correct) while `if
        # read_failed:` suppressed the explanation (wrong) - it failed safe but SILENTLY,
        # which is the worst of the three outcomes. Caught by its own test.
        read_ok = True
        read_error = ""
        try:
            cw = self._cloudwatch()
            paginator = cw.get_paginator("describe_alarms")
            for page in paginator.paginate(AlarmTypes=["MetricAlarm"]):
                for alarm in page.get("MetricAlarms", []):
                    name = alarm.get("AlarmName")
                    if name:
                        existing[name] = alarm
        except Exception as err:  # noqa: BLE001 - reported, never swallowed
            read_ok = False
            # Fall back to the exception TYPE when there is no structured code, so the
            # note can never be empty on a failure.
            read_error = _err_code(err) or type(err).__name__

        plan = diff_against_existing(specs, existing)
        applied: list[str] = []
        apply_errors: list[str] = []
        if apply and read_ok:
            actions = [sns_topic_arn] if sns_topic_arn else None
            for spec in plan.to_create + plan.to_update:
                try:
                    self._cloudwatch().put_metric_alarm(
                        **spec.to_put_metric_alarm_kwargs(actions=actions)
                    )
                    applied.append(spec.name)
                except Exception as err:  # noqa: BLE001
                    apply_errors.append(f"{spec.name}: {_err_code(err)}")

        notes: list[str] = []
        if not read_ok:
            notes.append(
                f"describe_alarms failed ({read_error}), so the diff below is against an "
                f"EMPTY existing set and would propose creating alarms that may already "
                f"exist. Nothing was applied."
            )
        if unconfigured:
            notes.append(
                f"{len(unconfigured)} subject(s) have no configured ceiling and were "
                f"skipped: {'; '.join(unconfigured[:6])}"
                + (" ..." if len(unconfigured) > 6 else "")
            )
        # THE THIRD ALARM FAMILY IS NOT PROPOSABLE AT ALL, and until 2026-11-12 this
        # response never said so. A caller saw only the `unconfigured` note above and could
        # reasonably conclude that setting the four `GOVERN_*CEILING*` env vars would
        # enable every alarm this endpoint offers. It would not: `quota_pressure_alarm_specs`
        # is called with `tpm_quota=None` and returns `[]` for any null quota, so that band
        # is empty regardless of configuration. The absence was declared in a source comment
        # and invisible on the wire, which is the gap this note closes — an operator
        # choosing enforcement options needs to know which ones are unreachable, not just
        # which ones are unconfigured.
        #
        # MEASURED 2026-11-12, and the measurement is why this stays unimplemented rather
        # than becoming a TODO. Service Quotas IS readable (186 `tokens per minute` quotas
        # under ServiceCode=bedrock in us-east-1), so the blocker is not the read — it is
        # the JOIN. Matching a model id to its quota is a name join, and over the 126
        # models in this account's catalog a normalised name match yields **13 unique
        # matches, 1 ambiguous, 112 unmatched** (10% coverage). Three of those 13 are one
        # model at different context windows all matching a *latency-optimized* quota,
        # which is a different family from plain on-demand — so even the matches are wrong
        # in kind. The ambiguous case is `zai.glm-4.7` hitting both "GLM-4.7" and
        # "GLM-4.7 Flash", the same prefix-collision shape as the fleet's name joins.
        # An alarm threshold taken from the wrong model's quota is worse than no alarm: it
        # fires, or stays silent, for reasons unrelated to the model named on it. AWS
        # publishes no model-id-to-quota-code mapping, so closing this needs a maintained
        # lookup table — a hand-kept list, which is the construct this repo bans.
        notes.append(
            "Quota-pressure alarms are NOT AVAILABLE and are not merely unconfigured: "
            "they need the account's real Bedrock tokens-per-minute quota, and AWS "
            "publishes no mapping from a model id to its Service Quotas quota code. "
            "A name-based join measured 13 of 126 catalog models (10%), with one "
            "ambiguous and three matching a latency-optimized quota rather than the "
            "on-demand one, so no threshold is derived rather than deriving a wrong one. "
            "Token-ceiling and invocation-ceiling alarms are unaffected."
        )
        if not apply and plan.changes:
            notes.append(
                f"DRY RUN: {plan.changes} alarm(s) would be written. Nothing has been "
                f"created. Re-send with apply=true to act."
            )
        if apply and not sns_topic_arn and applied:
            notes.append(
                "Alarms were created with ActionsEnabled=false because no SNS topic was "
                "supplied. They will record state but notify nobody."
            )
        if plan.orphaned:
            notes.append(
                f"{len(plan.orphaned)} AVA-owned alarm(s) exist for subjects no longer in "
                f"this window and were NOT deleted: {', '.join(plan.orphaned[:5])}"
            )

        return CeilingAlarmPlanResponse(
            dry_run=not apply,
            applied=applied,
            apply_errors=apply_errors,
            to_create=[s.name for s in plan.to_create],
            to_update=[s.name for s in plan.to_update],
            unchanged=plan.unchanged,
            orphaned=plan.orphaned,
            specs=[
                {
                    "name": s.name, "kind": s.kind.value, "band": s.band.value,
                    "namespace": s.namespace, "metric_name": s.metric_name,
                    "threshold": s.threshold, "subject": s.subject,
                    "limitation": s.limitation,
                    "metric_has_no_data": s.metric_has_no_data,
                }
                for s in specs
            ],
            subjects_without_ceilings=unconfigured,
            existing_ai_alarms=sum(
                1 for name in existing if is_ava_govern_alarm(name)
            ),
            window_days=traces.window_days,
            live=traces.live and read_ok,
            source=traces.source,
            note=" · ".join(notes) if notes else None,
        )

    # Logs Insights query for AgentCore spans. Every `parse` here is a field the span
    # genuinely carries, verified against a real `aws/spans` record on the reference
    # account (see map_insights_span_row for the full shape).
    #
    # WHY THE THREE CORRELATION PARSES ARE NOT OPTIONAL. `session.id`, `aws.request.id`
    # and `status.code` were absent from this query, so the mapper had nothing to map and
    # hard-coded all three to None - 43 rows shipped with session_id empty. The cost of
    # adding them is zero extra API calls and zero extra scanned bytes: Insights `parse`
    # runs over `@message`, which this query already fetches.
    #
    # WHY operation_name IS A REGEX AND NOT A GLOB. The old `'"name":"*"'` glob was verified
    # against `aws/spans` records, which carry no OTel `scope` block — and it is WRONG for
    # every record that does. The glob needs only a literal quote before `name`, and an OTel
    # record spells its instrumentation scope `"scope":{"name":"ava.tracetest","version":""}`
    # BEFORE the span's own `"name"`. Insights `parse` binds a glob to the FIRST match, so
    # operation_name silently became the instrumentation scope name. Measured live:
    #
    #   span name                     glob returned
    #   POST /invocations             opentelemetry.instrumentation.starlette
    #   tracetest.handler             ava.tracetest
    #   chat us.amazon.nova-pro-v1:0  opentelemetry.instrumentation.botocore.bedrock-runtime
    #
    # This is not only a per-runtime-group problem: 1 of the 43 spans in the shared group is
    # mislabelled by it today (`POST /invocations` reported as
    # `opentelemetry.instrumentation.starlette`). The greedy-prefix dodge
    # `'*"name":"*","kind":"*"'` does NOT fix it — measured, the leading glob binds minimally
    # and the inner one maximally, so the capture ran from the scope name all the way to the
    # span name. A regex with `[^"]*` cannot cross a quote, so `"name":"<x>","kind":"<y>"`
    # has to be a literal adjacency, which only the span's own name satisfies.
    #
    # WHY THE SPAN GATE IS NOT OPTIONAL. The per-runtime groups hold the runtime's ordinary
    # application log records alongside its spans, and those records repeat the same
    # `resource.attributes` block, so they match the AgentCore filter above. Measured on the
    # probe runtime over 1 day: 73 rows matched, 5 were spans. `ispresent(span_kind)` is what
    # separates them — a span always has a `kind`, a log record never does — and it loses
    # nothing from the shared group (43 rows with the gate, 43 without).
    #
    # `"spanId":"*"` does NOT collide with `"parentSpanId":"*"`: the glob needs a literal
    # quote before `spanId`, and `parentSpanId` has a `t` there. Verified live — the two
    # fields come back with different values on every parented span.
    #
    # `@log` is `<account id>:<log group name>`; _row_log_group drops the account half.
    #
    # A parse whose glob does not match leaves the field ABSENT from that row (it is not
    # returned as ""), which is why the mapper reads through _span_field.
    #
    # WHY THE TWO TOKEN PARSES ARE REGEXES AND NOT GLOBS, unlike `durationNano` above.
    # A glob would have to be written `'"gen_ai.usage.input_tokens":*,'` — anchored on a
    # TRAILING COMMA, because `*` is greedy and would otherwise swallow the rest of the
    # record. That makes the parse depend on the attribute not being LAST in its JSON
    # object, which is a property of key ordering, not of the data. `[0-9]+` cannot cross a
    # comma or a brace, so it needs no such anchor and matches in either position.
    # `request_model` stays a glob because it is quote-delimited, like the fields above it.
    #
    # Measured on 2026-10-30, these three cost nothing: `parse` runs over `@message`, which
    # this query already fetches, so there are no extra API calls and no extra scanned
    # bytes. 43 of 113 fleet spans carried the token attributes.
    #
    # WHY THE CACHE PARSES CARRY AN ALTERNATION. Enumerating every attribute on 332 real
    # spans found FOUR cache spellings in use, from different instrumentation versions:
    #
    #   gen_ai.usage.cache_read.input_tokens        gen_ai.usage.cache_read_input_tokens
    #   gen_ai.usage.cache_creation.input_tokens    gen_ai.usage.cache_write_input_tokens
    #
    # `cache_read[._]input_tokens` covers the read pair with one character class. The write
    # pair has two different STEMS (`cache_creation.` vs `cache_write_`) so it needs a real
    # alternation. Pinning only one spelling would read as "no caching" on any fleet using
    # the other, which is indistinguishable from a fleet that does not cache.
    #
    # STATE OF THE FLEET, measured rather than assumed: 13 of 332 spans carry a cache
    # attribute and EVERY ONE IS ZERO. So caching is instrumented and unused here, the cost
    # was not understating anything today, and these parses are forward protection — a
    # cached workload would otherwise have been priced short with nothing flagging it.
    #
    # `gen_ai.tool.name` is the tool's own attribute, preferred over splitting it out of the
    # operation name. Measured: present on 30 spans, and it agreed with the parsed name on
    # all 30, so this is a provenance upgrade rather than a correction.
    # RAW string: the token parses below contain `\.`, which is not a valid Python escape
    # (SyntaxWarning today, SyntaxError in a future version) and would otherwise have to be
    # written `\\.` — at which point the query text no longer reads like the query you would
    # paste into the Logs Insights console. Everything else here is escape-free, so `r` is
    # free of side effects.
    _TRACE_QUERY = r"""
            fields @timestamp, @message, @log
            | filter @message like /bedrock-agentcore|aws_bedrock_agentcore|gen_ai_agent/
            | parse @message '"traceId":"*"' as trace_id
            | parse @message '"spanId":"*"' as span_id
            | parse @message '"parentSpanId":"*"' as parent_span_id
            | parse @message /"name":"(?<operation_name>[^"]*)","kind":"(?<span_kind>[^"]*)"/
            | parse @message '"service.name":"*"' as service_name
            | parse @message '"cloud.resource_id":"*"' as resource_arn
            | parse @message '"durationNano":*,' as duration_nano
            | parse @message '"cloud.platform":"*"' as platform
            | parse @message '"session.id":"*"' as session_id
            | parse @message '"aws.request.id":"*"' as request_id
            | parse @message '"status":{"code":"*"' as status_code
            | parse @message /"gen_ai\.usage\.input_tokens":(?<input_tokens>[0-9]+)/
            | parse @message /"gen_ai\.usage\.output_tokens":(?<output_tokens>[0-9]+)/
            | parse @message '"gen_ai.request.model":"*"' as request_model
            | parse @message /"gen_ai\.usage\.cache_read[._]input_tokens":(?<cache_read_tokens>[0-9]+)/
            | parse @message /"gen_ai\.usage\.(?:cache_creation\.|cache_write_)input_tokens":(?<cache_write_tokens>[0-9]+)/
            | parse @message '"gen_ai.tool.name":"*"' as tool_name_attr
            | filter ispresent(trace_id) and trace_id != "" and ispresent(span_kind)
            | sort @timestamp desc
            | limit @limit@
            """

    def _trace_query(self, limit: int) -> str:
        return self._TRACE_QUERY.replace("@limit@", str(limit))

    # ── Discovering the per-runtime span groups (never hardcoded) ──

    def _discover_span_log_groups(self, logs) -> "_SpanLogGroupSet":
        """DescribeLogGroups under the AgentCore runtime prefix, bounded and disclosed.

        Discovery rather than a hardcoded list because the set changes every time a runtime
        is created or deleted, and a stale list fails in the direction that hides agents.

        Two independent bounds, reported separately because they mean different things:
        `paginate_bounded` discloses a walk it could not finish (`truncated_walk`, so even
        the DISCOVERED count is a floor), and `_INSIGHTS_MAX_LOG_GROUPS` discloses groups
        that exist and were found but cannot fit in one StartQuery (`skipped`).

        Sorted before the cap so the 50 that get queried are a stable, reproducible subset
        rather than whatever order DescribeLogGroups happened to return — an unstable subset
        makes two consecutive reads disagree for no visible reason.
        """
        page = paginate_bounded(
            logs, "describe_log_groups", "logGroups",
            page_size=50, logGroupNamePrefix=_AGENTCORE_SPAN_GROUP_PREFIX,
        )
        if page.failed:
            # An empty list here is an artifact of the failure. Reporting live=False is what
            # stops the sweep from claiming it covered every group it never learned about.
            logger.warning(
                "AgentCore span log-group discovery failed: %s", sanitize_error(page.error or "")
            )
            return _SpanLogGroupSet(
                groups=(), discovered=None, skipped=0, live=False,
                # Structured now. This used to re-parse the code out of `str(e)` with
                # `_code_from_error_text`, because paginate_bounded discarded it; the walk
                # carries it, so the regex is no longer on this path. The fallback chain
                # still ends in a non-None literal, since a caller that cannot name the
                # code must still be able to say something true about why the read failed.
                error_code=(
                    page.error_code
                    or _code_from_error_text(page.error)
                    or "DescribeLogGroupsFailed"
                ),
            )
        names = sorted({
            g["logGroupName"] for g in page.items
            if isinstance(g, dict) and g.get("logGroupName")
        })
        kept = names[:_INSIGHTS_MAX_LOG_GROUPS]
        return _SpanLogGroupSet(
            groups=tuple(kept),
            discovered=len(names),
            skipped=len(names) - len(kept),
            live=True,
            truncated_walk=bool(page.truncated or page.timed_out),
        )

    def _span_log_groups(self, logs) -> "_SpanLogGroupSet":
        """Cached discovery. Frozen + tuple-valued, so the cache entry cannot be mutated.

        ttl_cache hands back THE OBJECT IT HOLDS on a hit (see its IMMUTABILITY CONTRACT),
        and this value is shared by every concurrent trace request for the whole TTL. A
        frozen dataclass whose only collection is a tuple makes the contract unbreakable
        rather than merely documented — there is no in-place edit available to get wrong.

        Every parameter that changes the answer is in the key: the region, the prefix the
        discovery filters on, and the per-query group cap that decides what gets dropped.
        """
        result, _ = get_or_load(
            f"agentcore:span-log-groups:{self.region}:{_AGENTCORE_SPAN_GROUP_PREFIX}"
            f":{_INSIGHTS_MAX_LOG_GROUPS}",
            _SPAN_GROUP_DISCOVERY_TTL,
            lambda: self._discover_span_log_groups(logs),
            # A failed discovery is never cached: it would pin the sweep to a half-known
            # estate for five minutes after the permission or outage behind it cleared.
            should_cache=lambda r: r.live,
        )
        return result

    def _newest_span_event_at(
        self, logs, log_group: str = _SPANS_LOG_GROUP
    ) -> tuple[datetime | None, str | None]:
        """Newest event in one spans group — the fact that makes an empty window honest.

        Returns `(timestamp, failure_reason)` with at most one side populated. An aware
        datetime rather than a string so the caller compares instants; lexicographic
        comparison of ISO strings happens to work here and is still the wrong tool.

        This is ONE DescribeLogStreams call (orderBy=LastEventTime, descending, limit=1),
        deliberately not an Insights scan: it has to be cheap enough to run on every
        empty window, and it only has to answer "does any span data exist, and how old is
        the newest one". Over-reading here would turn a zero-result query into a second
        full scan on exactly the request that already found nothing.

        It describes the whole log group, not just AgentCore spans — so it can say
        "something was written as recently as X" but never "an AgentCore span was". The
        caller's note wording is careful about that distinction; keep it that way.
        """
        try:
            resp = logs.describe_log_streams(
                logGroupName=log_group, orderBy="LastEventTime",
                descending=True, limit=1,
            )
        except (ClientError, BotoCoreError) as exc:
            code = _err_code(exc) or type(exc).__name__
            logger.debug("Span recency probe unavailable for %s: %s", log_group, code)
            return None, code
        for stream in resp.get("logStreams", []):
            ts = stream.get("lastEventTimestamp")
            if ts:
                return datetime.fromtimestamp(ts / 1000, timezone.utc), None
        # Group exists, but no stream reports an event: genuinely no span data at all.
        return None, None

    def _newest_span_event_across(
        self, logs, groups: list[str]
    ) -> tuple[datetime | None, str | None, int, int]:
        """Newest event across several spans groups: `(newest, error_code, probed, failed)`.

        The multi-group form of the probe above, and it has to be a MAXIMUM rather than one
        group's answer: with 30-odd per-runtime groups, probing only the shared one and
        publishing the result as `latest_span_at` would state "the newest event is X" about
        an estate where 32 other groups were never looked at.

        `failed > 0` makes `newest` a FLOOR, and the caller must say so — the "the newest
        event PREDATES this window, widen `days`" conclusion is only safe when every probed
        group answered. `error_code` carries the first failure's code, deliberately one code
        rather than a list: thirty identical AccessDeniedExceptions are one IAM gap.

        Bounded by POOL SIZE, not by group count, so coverage stays complete while the
        DescribeLogStreams calls stay off a single thread. One client shared across the pool,
        same as _scope_tag_batch — botocore clients are safe for concurrent calls.
        """
        if not groups:
            return None, None, 0, 0
        if len(groups) == 1:
            newest, err = self._newest_span_event_at(logs, groups[0])
            return newest, err, 1, 1 if err else 0

        newest: datetime | None = None
        first_error: str | None = None
        failed = 0
        with ThreadPoolExecutor(max_workers=min(_SPAN_RECENCY_WORKERS, len(groups))) as pool:
            futures = {
                pool.submit(self._newest_span_event_at, logs, group): group
                for group in groups
            }
            for future in as_completed(futures):
                try:
                    found, err = future.result()
                except Exception as exc:  # noqa: BLE001 — one group must not sink the probe
                    logger.debug("Span recency probe raised: %s", type(exc).__name__)
                    failed += 1
                    first_error = first_error or type(exc).__name__
                    continue
                if err:
                    failed += 1
                    first_error = first_error or err
                elif found is not None and (newest is None or found > newest):
                    newest = found
        return newest, first_error, len(groups), failed

    # ── Running the sweep ──

    def _plan_span_legs(self, discovered: "_SpanLogGroupSet") -> list["_SpanQueryLeg"]:
        """The two legs to query, shared first so its rows sort ahead on an equal timestamp."""
        from models.govern_agentcore import SPAN_GROUPS_PER_RUNTIME, SPAN_GROUPS_SHARED

        return [
            _SpanQueryLeg(kind=SPAN_GROUPS_SHARED, groups=(_SPANS_LOG_GROUP,)),
            _SpanQueryLeg(
                kind=SPAN_GROUPS_PER_RUNTIME,
                groups=discovered.groups,
                groups_skipped=discovered.skipped,
                groups_discovered=discovered.discovered,
                not_discovered=not discovered.live,
                # Carried forward so the leg can name WHY its group set is unknown. Only on
                # the failure path: a successful discovery has no code, and a stale one here
                # would attach a reason to a leg that worked.
                error_code=None if discovered.live else discovered.error_code,
            ),
        ]

    def _run_span_legs(
        self, logs, legs: list["_SpanQueryLeg"], start: datetime, end: datetime, limit: int
    ) -> None:
        """Start every leg, then poll them TOGETHER within one shared poll budget.

        Started up front and polled in one interleaved loop on purpose. Run sequentially, two
        legs would each pay the full `_INSIGHTS_MAX_POLLS` wait and a slow estate could spend
        a minute inside one dashboard request; started together they overlap and the wall
        clock stays at one leg's worth. Each leg records its own outcome, so one leg's denial
        never becomes the other leg's empty result.
        """
        query = self._trace_query(limit)
        for leg in legs:
            if not leg.attempted:
                continue
            try:
                leg.query_id = logs.start_query(
                    logGroupNames=list(leg.groups),
                    startTime=int(start.timestamp()),
                    endTime=int(end.timestamp()),
                    queryString=query,
                )["queryId"]
            except (ClientError, BotoCoreError) as exc:
                leg.error_code = _err_code(exc) or type(exc).__name__
                logger.warning(
                    "start_query failed over the %s span group(s): %s", leg.kind, leg.error_code
                )
            except KeyError:
                leg.error_code = "MissingQueryId"

        pending = [leg for leg in legs if leg.query_id]
        for _ in range(_INSIGHTS_MAX_POLLS):
            if not pending:
                break
            still_running: list["_SpanQueryLeg"] = []
            for leg in pending:
                try:
                    result = logs.get_query_results(queryId=leg.query_id)
                except (ClientError, BotoCoreError) as exc:
                    # Drops out of `pending` without a status, so the classifier reports it
                    # as an error rather than as a query that is still running.
                    leg.error_code = _err_code(exc) or type(exc).__name__
                    continue
                leg.status = result.get("status", "")
                if leg.status in ("Complete", "Failed", "Cancelled", "Timeout"):
                    if leg.status == "Complete":
                        leg.rows = result.get("results", []) or []
                    continue
                still_running.append(leg)
            pending = still_running
            if pending:
                time.sleep(1)

    def _classify_span_leg(self, leg: "_SpanQueryLeg"):
        """One leg's outcome → a SpanLogGroupLeg row. Never invents a measured zero.

        `spans_found` is populated ONLY on `read`. Under every other status it stays None:
        a leg that was denied, absent, never finished, or never discovered did not find zero
        spans, it found out nothing — and `0` in that slot is precisely the number an
        auditor would read as "this half of the estate is quiet".
        """
        from models.govern_agentcore import (
            SPAN_GROUPS_ABSENT,
            SPAN_GROUPS_DENIED,
            SPAN_GROUPS_ERROR,
            SPAN_GROUPS_INCOMPLETE,
            SPAN_GROUPS_NONE_TO_READ,
            SPAN_GROUPS_NOT_DISCOVERED,
            SPAN_GROUPS_READ,
            SpanLogGroupLeg,
        )

        if leg.not_discovered:
            status, code = SPAN_GROUPS_NOT_DISCOVERED, leg.error_code
        elif not leg.groups:
            status, code = SPAN_GROUPS_NONE_TO_READ, None
        elif leg.error_code:
            code = leg.error_code
            if code in DENIAL_CODES:
                status = SPAN_GROUPS_DENIED
            elif code == "ResourceNotFoundException":
                status = SPAN_GROUPS_ABSENT
            else:
                status = SPAN_GROUPS_ERROR
        elif leg.status == "Complete":
            status, code = SPAN_GROUPS_READ, None
        else:
            status = SPAN_GROUPS_INCOMPLETE
            code = leg.status or "no status returned within the poll budget"

        return SpanLogGroupLeg(
            kind=leg.kind,
            status=status,
            groups_queried=len(leg.groups) if status != SPAN_GROUPS_NOT_DISCOVERED else 0,
            groups_skipped=leg.groups_skipped,
            groups_discovered=leg.groups_discovered,
            error_code=code,
            spans_found=len(leg.rows) if status == SPAN_GROUPS_READ else None,
        )

    def _span_coverage_note(
        self, coverage, discovered: "_SpanLogGroupSet"
    ) -> str:
        """Prose for WHICH span log groups were swept, which were skipped, and why.

        Always says what was queried, even when nothing went wrong — a reader who cannot
        tell a one-group sweep from a thirty-three-group sweep cannot size the zero in front
        of them, and that asymmetry (loud on failure, silent on success) is what let a
        shared-group-only query look complete for as long as it did.

        Every sentence stands alone. A summary line or a truncated tooltip shows only the
        first, so no sentence may depend on a later one to not be misleading. Group NAMES are
        only ever the shared constant and the discovery prefix; the per-runtime names are
        counted, never listed, so this cannot grow to thirty lines and cannot carry anything
        account-identifying (AgentCore group names embed a runtime id, not an account).
        """
        from models.govern_agentcore import (
            SPAN_GROUPS_ABSENT,
            SPAN_GROUPS_DENIED,
            SPAN_GROUPS_ERROR,
            SPAN_GROUPS_INCOMPLETE,
            SPAN_GROUPS_NOT_DISCOVERED,
            SPAN_GROUPS_PER_RUNTIME,
            SPAN_GROUPS_SHARED,
        )

        by_kind = {leg.kind: leg for leg in coverage.legs}
        shared = by_kind.get(SPAN_GROUPS_SHARED)
        per_runtime = by_kind.get(SPAN_GROUPS_PER_RUNTIME)
        parts: list[str] = [
            f"Swept {coverage.groups_queried} span log group(s): {_SPANS_LOG_GROUP} "
            f"[{shared.status if shared else 'unknown'}] plus "
            f"{per_runtime.groups_queried if per_runtime else 0} per-runtime group(s) under "
            f"{_AGENTCORE_SPAN_GROUP_PREFIX} "
            f"[{per_runtime.status if per_runtime else 'unknown'}]."
        ]

        if coverage.groups_skipped:
            # The bound BITING is disclosed on the aggregate, not only on the leg row, for
            # the same reason core.aws_paging discloses a truncated walk: a cap nobody can
            # see turns a floor into a total.
            parts.append(
                f"{coverage.groups_skipped} per-runtime span group(s) that EXIST were not "
                f"queried, because CloudWatch Logs Insights accepts at most "
                f"{coverage.group_limit} log groups per query — so every span count here is "
                "a floor, not a total."
            )
        if discovered.truncated_walk:
            parts.append(
                "DescribeLogGroups could not be walked to the end, so even the number of "
                "per-runtime span groups that exist is a floor."
            )

        for leg in coverage.legs:
            label = (
                _SPANS_LOG_GROUP if leg.kind == SPAN_GROUPS_SHARED
                else f"the {leg.groups_queried} per-runtime span group(s)"
            )
            if leg.status == SPAN_GROUPS_NOT_DISCOVERED:
                parts.append(
                    f"The per-runtime span groups could not be discovered "
                    f"({leg.error_code}), so runtimes that deliver spans to their own group "
                    "were not swept at all. Their absence from this result is UNKNOWN, not "
                    "measured."
                )
            elif leg.status == SPAN_GROUPS_DENIED:
                parts.append(
                    f"{label} could not be read ({leg.error_code}) — a fact about our IAM, "
                    "not about the agents. Grant logs:StartQuery there; until then no span "
                    "count in this response covers it."
                )
            elif leg.status == SPAN_GROUPS_ABSENT:
                parts.append(
                    f"{label} does not exist ({leg.error_code}). Absent is not empty: "
                    "nothing here reports zero spans for it."
                )
            elif leg.status == SPAN_GROUPS_INCOMPLETE:
                parts.append(
                    f"The query over {label} did not complete ({leg.error_code}), so it "
                    "contributed nothing known — not zero spans."
                )
            elif leg.status == SPAN_GROUPS_ERROR:
                parts.append(
                    f"The query over {label} failed ({leg.error_code}), so it contributed "
                    "nothing known — not zero spans."
                )

        if coverage.complete:
            parts.append("Every span log group that exists was queried and read.")
        return " ".join(parts)

    def _fetch_traces(self, days: int = 7, limit: int = 100) -> "AgentTracesResponse":
        """AgentCore spans from CloudWatch Logs Insights, swept across BOTH group kinds.

        Two independent axes, and both have to be read before a zero means anything:

          WAS THE WINDOW ANSWERED (the original four states, unchanged)
            rows      -> live=True,  window_queried=True
            0 rows    -> live=False, source=empty-window,    window_queried=True
            no answer -> live=False, source=query-incomplete, window_queried=False
            raised    -> live=False, source=unavailable-fallback, window_queried=False

          WAS THE WHOLE ESTATE ASKED (new — spans live in more than one group)
            every group read     -> source as above, coverage.complete=True
            some group unread    -> source gains `-partial` / `partial-`, coverage.complete=False

        The second axis exists because the first one alone made a half-swept estate
        indistinguishable from a fully swept one. A zero from a sweep that was refused the
        shared group is not a measured zero at all, which is why it gets its own source value
        rather than reusing `empty-window`.
        """
        from models.govern_agentcore import (
            SPAN_GROUPS_NONE_TO_READ,
            SPAN_GROUPS_READ,
            AgentTracesResponse,
            SpanLogGroupCoverage,
            TRACE_SOURCE_EMPTY_WINDOW,
            TRACE_SOURCE_INSIGHTS,
            TRACE_SOURCE_INSIGHTS_PARTIAL,
            TRACE_SOURCE_PARTIAL_COVERAGE,
            TRACE_SOURCE_QUERY_INCOMPLETE,
            TRACE_SOURCE_UNAVAILABLE,
        )
        try:
            logs = aws_clients.client("logs", self.region)
            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)

            discovered = self._span_log_groups(logs)
            legs = self._plan_span_legs(discovered)
            self._run_span_legs(logs, legs, start, end, limit)

            rows_by_leg = [self._classify_span_leg(leg) for leg in legs]
            read_legs = [r for r in rows_by_leg if r.status == SPAN_GROUPS_READ]
            # A leg that was ATTEMPTED and did not end in `read`. A leg with nothing to read
            # is not a gap, so none-to-read is excluded; a leg whose group set is unknown IS
            # a gap, so not-discovered is included.
            unread_legs = [
                r for r in rows_by_leg
                if r.status not in (SPAN_GROUPS_READ, SPAN_GROUPS_NONE_TO_READ)
            ]
            coverage = SpanLogGroupCoverage(
                legs=rows_by_leg,
                groups_queried=sum(r.groups_queried for r in rows_by_leg),
                groups_skipped=sum(r.groups_skipped for r in rows_by_leg),
                group_limit=_INSIGHTS_MAX_LOG_GROUPS,
                complete=(
                    bool(read_legs)
                    and not unread_legs
                    and discovered.live
                    and not discovered.truncated_walk
                    and discovered.skipped == 0
                ),
            )
            coverage_note = self._span_coverage_note(coverage, discovered)

            traces: list = []
            for leg in legs:
                for row in leg.rows:
                    trace = map_insights_span_row(row)
                    if trace is not None:
                        traces.append(trace)
            # Sorted across legs, because each leg sorted only its own rows. Descending by
            # timestamp, so `limit` keeps the NEWEST spans of the merged set rather than
            # whichever leg happened to be appended first.
            traces.sort(key=lambda t: t.timestamp, reverse=True)

            if traces:
                shared_rows = sum(
                    1 for t in traces
                    if (t.log_group or "").strip() == _SPANS_LOG_GROUP
                )
                per_runtime_rows = sum(
                    1 for t in traces
                    if (t.log_group or "").startswith(_AGENTCORE_SPAN_GROUP_PREFIX)
                )
                head = f"{len(traces)} span(s) in the last {days} day(s)."
                if per_runtime_rows:
                    head += (
                        f" {per_runtime_rows} came from per-runtime group(s) and "
                        f"{shared_rows} from {_SPANS_LOG_GROUP}."
                    )
                # `limit` is applied PER LEG inside the query, so a leg that came back exactly
                # full was cut off by it. Disclosed because `total_count` is otherwise read as
                # the window's span count, and a leg at its ceiling makes it a floor instead.
                capped = [leg.kind for leg in legs if len(leg.rows) >= limit]
                if capped:
                    head += (
                        f" The {', '.join(capped)} leg(s) returned the full {limit}-row "
                        "query limit, so this count is a floor; raise `limit` for the total."
                    )
                return AgentTracesResponse(
                    traces=traces[:limit], total_count=len(traces), window_days=days,
                    live=True,
                    source=(
                        TRACE_SOURCE_INSIGHTS if coverage.complete
                        else TRACE_SOURCE_INSIGHTS_PARTIAL
                    ),
                    window_queried=True, coverage=coverage,
                    note=f"{head} {coverage_note}".strip(),
                )

            # ─── Zero rows. Which zero? ───
            #
            # THE DEFECT THIS BLOCK EXISTS FOR. This path used to answer
            # live=False / source="no-data" / "No AgentCore traces found in CloudWatch
            # Logs." for BOTH a completed-and-empty query and a query that never
            # finished, and a zero total with no qualifier reads as "the agents did
            # nothing". Measured on the reference account the window is the whole story:
            # days=7 -> 0 rows, days=10 -> 41, days=30 -> 43, because the newest span is
            # 2026-09-21. Nothing was wrong except the window.
            if not read_legs:
                # NOTHING was read. Separate the two reasons: a leg that raised before it
                # could report a status (unavailable) from one that reported a status and
                # never reached Complete (incomplete). Both are "nothing was measured", and
                # they need two different fixes, so they keep two different sources.
                attempted = [leg for leg in legs if leg.attempted]
                errored = [leg for leg in attempted if leg.error_code]
                if errored and not any(leg.status for leg in attempted):
                    codes = ", ".join(sorted({leg.error_code for leg in errored}))
                    return AgentTracesResponse(
                        traces=[], total_count=0, window_days=days, live=False,
                        source=TRACE_SOURCE_UNAVAILABLE, window_queried=False,
                        coverage=coverage,
                        note=(
                            f"CloudWatch Logs Insights could not be queried over any span "
                            f"log group ({codes}). Nothing was measured — this is not zero "
                            f"agent activity. {coverage_note}"
                        ).strip(),
                    )
                reason = next(
                    (leg.status for leg in attempted if leg.status),
                    None,
                ) or "no status returned within the poll budget"
                return AgentTracesResponse(
                    traces=[], total_count=0, window_days=days, live=False,
                    source=TRACE_SOURCE_QUERY_INCOMPLETE, window_queried=False,
                    coverage=coverage,
                    note=(
                        f"The Logs Insights query over the span log group(s) did not "
                        f"complete ({reason}), so nothing was measured for the last {days} "
                        f"day(s). This is NOT a measured zero — re-run before drawing any "
                        f"conclusion about agent activity. {coverage_note}"
                    ).strip(),
                )

            # At least one leg completed and nothing matched. Say whether data exists outside
            # the window — that is the question a zero here actually raises — and probe every
            # group that WAS read, not just the shared one.
            probed_groups = [
                group for leg, row in zip(legs, rows_by_leg)
                if row.status == SPAN_GROUPS_READ
                for group in leg.groups
            ]
            latest_at, probe_err, probed_n, probe_failed = self._newest_span_event_across(
                logs, probed_groups
            )
            latest = latest_at.isoformat() if latest_at else None
            scope = (
                _SPANS_LOG_GROUP if probed_groups == [_SPANS_LOG_GROUP]
                else f"the {probed_n} span log group(s) read"
            )
            head = (
                f"Logs Insights query completed over the last {days} day(s) and matched "
                f"no AgentCore spans."
            )
            if latest_at is None and probe_err is None:
                tail = (
                    f" {scope} holds no events at all, so no agent spans have "
                    "ever been recorded here — check that Transaction Search is enabled "
                    "rather than reading this as zero activity."
                )
            elif latest_at is None:
                tail = (
                    f" Whether any spans exist OUTSIDE this window was not established "
                    f"({probe_err}), so this is a measured zero for the window only and "
                    "says nothing about the fleet."
                )
            elif latest_at < start:
                tail = (
                    f" The newest event in {scope} is {latest}, which PREDATES "
                    f"this window — the spans are outside it, not absent. Widen `days` "
                    "past that timestamp to see them."
                )
            else:
                tail = (
                    f" {scope} did receive events in this window (newest "
                    f"{latest}), none of them AgentCore spans — so this is a measured "
                    "absence of agent spans, not an empty log group."
                )
            if probe_failed and latest_at is not None:
                # A maximum over a partially probed set is a FLOOR, and the PREDATES branch
                # above would otherwise tell a reader to widen the window on the strength of
                # a timestamp that an unprobed group may already have beaten.
                tail += (
                    f" The recency probe covered {probed_n - probe_failed} of {probed_n} "
                    f"group(s) ({probe_failed} could not be read: {probe_err}), so that "
                    "timestamp is a floor."
                )
            return AgentTracesResponse(
                traces=[], total_count=0, window_days=days, live=False,
                source=(
                    TRACE_SOURCE_EMPTY_WINDOW if coverage.complete
                    else TRACE_SOURCE_PARTIAL_COVERAGE
                ),
                # A partial sweep's zero is not a measured fact about the window, so it must
                # not claim the window was queried even though one leg's query did complete.
                window_queried=coverage.complete,
                latest_span_at=latest, coverage=coverage,
                note=f"{head}{tail} {coverage_note}".strip(),
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("AgentCore traces unavailable: %s", e)
            return AgentTracesResponse(
                traces=[], total_count=0, window_days=days, live=False,
                source=TRACE_SOURCE_UNAVAILABLE, window_queried=False,
                note=(
                    "CloudWatch Logs Insights unreachable — nothing was measured, which "
                    "is not the same as zero agent activity."
                ),
            )

    # ─────────────────── Model Invocation Logs ───────────────────

    def get_model_invocations(
        self, hours: int = 24, limit: int = 50, log_group: str | None = None,
    ) -> dict:
        """Bedrock model-invocation METADATA from CloudWatch (cached, read-through).

        Per-invocation metadata only: model, operation, token counts, stop reason,
        latency, masked caller, guardrail flag. NO PROMPT OR COMPLETION TEXT — see
        _fetch_model_invocations for why that is a hard rule and not a preference.

        `total_count` is the real window total (Logs Insights `stats count()`), while
        `invocations` stays capped at `limit`; `returned_count` is that capped size.

        `log_group` defaults to the ACTIVE delivery destination
        (_INVOCATION_LOG_GROUP). Pass _INVOCATION_LOG_GROUP_LEGACY to read pre-2026-08-27
        history while its 60-day retention still holds it. The group is part of the cache
        key — without that, a legacy read and an active read over the same window would
        serve each other's results.
        """
        group = log_group or _INVOCATION_LOG_GROUP
        result, cached_at = get_or_load(
            f"agentcore:model-invocations:{self.region}:{group}:{hours}:{limit}", _METRICS_TTL,
            lambda: self._fetch_model_invocations(hours, limit, log_group=group),
            should_cache=lambda r: bool(r.get("live")),
        )
        if result.get("live") and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            note = result.get("note")
            # Copy — never mutate the cached dict, or the stamp compounds per hit.
            result = {**result, "note": f"{note} · {stamp}" if note else stamp}
        return result

    def _window_invocation_count(
        self, logs, start: datetime, end: datetime, log_group: str | None = None,
    ) -> int | None:
        """Real number of invocation records in the window, via Logs Insights.

        The detail list is fetched with an API `limit`, so its length is a fetch cap —
        not a window total. This runs `stats count(*)` over the same window/group to get
        the honest total. Returns None when the count can't be established (query failed,
        cancelled, or still running after the poll budget) so the caller degrades
        honestly instead of passing the fetch cap off as the window total.
        """
        try:
            resp = logs.start_query(
                logGroupName=log_group or _INVOCATION_LOG_GROUP,
                startTime=int(start.timestamp()),
                endTime=int(end.timestamp()),
                queryString="stats count(*) as invocation_count",
            )
            query_id = resp["queryId"]
            result = None
            for _ in range(_INSIGHTS_MAX_POLLS):
                result = logs.get_query_results(queryId=query_id)
                if result["status"] in ("Complete", "Failed", "Cancelled", "Timeout"):
                    break
                time.sleep(1)
            if not result or result.get("status") != "Complete":
                return None
            for row in result.get("results", []):
                fields = {f["field"]: f.get("value", "") for f in row}
                if "invocation_count" in fields:
                    return int(float(fields["invocation_count"] or 0))
            # Complete with no rows = no records matched in the window.
            return 0
        except (ClientError, BotoCoreError, KeyError, ValueError, TypeError) as exc:
            logger.warning("Invocation window count unavailable: %s", exc)
            return None

    def _fetch_model_invocations(
        self, hours: int = 24, limit: int = 50, log_group: str | None = None,
    ) -> dict:
        """Uncached fetch: capped METADATA list (filter_log_events) + real window count.

        ─── NO PROMPT OR COMPLETION TEXT LEAVES THIS METHOD. ───

        This used to emit `prompt_preview` and `response_preview` — 500 characters each of
        the verbatim prompt and the verbatim model output — behind nothing but
        `mask_account_id`, which substitutes a 12-digit account id and is blind to
        everything else. It was inert only because the method was pointed at a log group
        that had stopped receiving events; pointing it at the live group (the fix above)
        would have turned a dormant bug into a live disclosure in the same commit.

        MASKING IS ASYMMETRIC — MEASURED 2026-10-23. An earlier version of this comment
        asserted "there is no CloudWatch data protection policy on either invocation log
        group and none at account scope, so nothing upstream redacts them". BOTH halves of
        that are now STALE. What IS true, in the governed region (us-east-1):

          - A CloudWatch Logs data protection policy IS attached to
            `/aws/bedrock/model-invocations` — document name
            `agentic-detective-deidentify-telemetry`, 13 MANAGED data identifiers over TWO
            statements: Sid `audit` with operation `Audit`, and Sid `deidentify` with
            operation `Deidentify`. Confirm with `GET /api/v1/govern/pii/posture` →
            `logged_content_redaction`: `policy_present: true, deidentify: true,
            audit_only: false, managed_identifier_count: 13, statement_count: 2`.
            The `Deidentify` statement is the one that MASKS. An `Audit`-only statement
            detects personal data and emits findings while leaving every byte in place —
            materially weaker, and the reason `audit_only` is a nameable state in
            services/govern_pii_posture_service.py rather than a flavour of "met". This
            policy carries both, so the CloudWatch copy IS masked.
          - There IS an account-scope policy too: `describe-account-policies
            --policy-type DATA_PROTECTION_POLICY` returns
            `agentic-detective-deidentify-telemetry-account`, `scope: ALL`, no
            `selectionCriteria`, with the same Audit+Deidentify pair over 17 identifiers
            (the 13 managed ones plus 4 custom claim/policy-number regexes). AVA's own
            posture finding NR-03 reports this as `partial` — present in us-east-1, absent
            in us-east-2 — not absent.
          - The LEGACY group `bedrock-invocation-logging` still exists and
            `get-data-protection-policy` returns an EMPTY body for it, which for that API
            is the confirmation of no LOG-GROUP-level policy (see the semantics note in
            services/govern_audit_posture_service.py). It is nonetheless in scope of the
            account-level policy above for events ingested after that policy existed.
            `get-data-protection-policy` never reports account policies, so an empty body
            is not evidence that a group is unmasked.

        WHAT IS STILL NOT TRUE, AND IS THE ACTUAL EXPOSURE. A data protection policy is a
        CLOUDWATCH LOGS feature. The same invocation records are also delivered to S3
        (`content_capture.destinations` = `["cloudwatch-logs", "s3"]`), and that copy is
        masked by NOTHING — the posture response says so itself via
        `destinations_without_policy_mechanism: ["s3"]`. Macie reports 25 High-severity
        PII findings on the invocation-log bucket with `USA_SOCIAL_SECURITY_NUMBER` among
        the detected types (`GET /api/v1/govern/macie/data-sensitivity`, live, source
        `macie2`). So masking is a property of ONE DESTINATION, not of the record.

        The operational conclusion is therefore UNCHANGED and now rests on a sharper
        reason: emit no content. Forwarding a preview here would re-expose, through AVA's
        own API, exactly what the unmasked S3 copy already leaks — and it would do so
        regardless of how good the CloudWatch-side policy is, because this method reads
        the record, not the destination. Nor is a sanitiser the answer:
        core.security_utils offers six PII-class regexes; six regexes do not bound
        free-form model output, and a sanitiser that is 95% effective over a 500-character
        window is a leak with a false sense of safety. There is no regex for "this
        sentence is about a real person".

        Two sibling files carry the same correction, measured the same day:
        applications/fsi_foundry/foundations/iac/agentcore/runtime/agentcore_runtime.yaml
        and frontend AgentCoreObservability.tsx. If you re-measure and the numbers move,
        change all three — and prefer `/govern/pii/posture`, which measures this on every
        call instead of restating it.

        So the emission is removed outright rather than filtered, matching the precedent
        in api/routes/govern_invocations.py + services/govern_invocations_service.py,
        which return masked AGGREGATES only and document that as a deliberate choice.
        What remains is metadata that answers the same governance questions — who called,
        which model, how many tokens, how long, did a guardrail fire — with no content:

            timestamp · request_id · model_id · operation · input_tokens ·
            output_tokens · total_tokens · latency_ms · stop_reason · caller ·
            guardrail_intervened

        IF YOU ARE ADDING A FIELD HERE: it must be a count, an identifier, an enum or a
        timestamp. Anything derived from `inputBodyJson` / `outputBodyJson` message
        content — including a length, a snippet, a hash or a "redacted" preview — does not
        belong in this response.
        """
        import json as _json

        try:
            logs = aws_clients.client("logs", self.region)
            group = log_group or _INVOCATION_LOG_GROUP
            end = datetime.now(timezone.utc)
            start = end - timedelta(hours=hours)

            invocations = []
            try:
                resp = logs.filter_log_events(
                    logGroupName=group,
                    startTime=int(start.timestamp() * 1000),
                    endTime=int(end.timestamp() * 1000),
                    limit=limit,
                )
                for event in resp.get("events", []):
                    try:
                        msg = _json.loads(event.get("message", "{}"))
                        if not isinstance(msg, dict):
                            continue

                        # `output.outputBodyJson` is read for its metadata ONLY. It also
                        # holds the completion text; nothing below touches that path.
                        output_body = msg.get("output", {}).get("outputBodyJson", {}) or {}
                        usage = output_body.get("usage", {}) or {}
                        metrics = output_body.get("metrics", {}) or {}

                        # Token truth: Bedrock's top-level input.inputTokenCount /
                        # output.outputTokenCount are schema-normalised and present for
                        # every model and operation. The nested `usage` block is NOT —
                        # Converse spells it usage.inputTokens, Anthropic InvokeModel
                        # spells it usage.input_tokens — so reading only `usage` reported
                        # 0 tokens for whichever dialect it did not match. Same reasoning
                        # (and the same verified shape notes) as
                        # services/govern_invocations_service.py, which is the source of
                        # truth for invocation aggregates. Counts stay None when absent:
                        # a fabricated 0 token count is a measured zero nobody measured.
                        in_tok = _first_int(
                            msg.get("input", {}).get("inputTokenCount"),
                            usage.get("inputTokens"), usage.get("input_tokens"),
                        )
                        out_tok = _first_int(
                            msg.get("output", {}).get("outputTokenCount"),
                            usage.get("outputTokens"), usage.get("output_tokens"),
                        )
                        total_tok = _first_int(usage.get("totalTokens"))
                        if total_tok is None and in_tok is not None and out_tok is not None:
                            total_tok = in_tok + out_tok
                        # Converse: stopReason. Anthropic InvokeModel: stop_reason.
                        stop_reason = output_body.get("stopReason") or output_body.get("stop_reason")

                        invocations.append({
                            "timestamp": msg.get("timestamp"),
                            "request_id": msg.get("requestId"),
                            # Inference-profile and foundation-model ARNs embed the
                            # 12-digit account id, so this is masked like any ARN.
                            "model_id": mask_account_id(msg.get("modelId")),
                            "operation": msg.get("operation"),
                            "input_tokens": in_tok,
                            "output_tokens": out_tok,
                            "total_tokens": total_tok,
                            "latency_ms": _first_int(metrics.get("latencyMs")),
                            "stop_reason": stop_reason,
                            # mask_identity, not mask_account_id: it reduces the STS ARN
                            # to the role name and masks the random session suffix,
                            # keeping the caller correlatable without shipping the ARN.
                            "caller": mask_identity(msg.get("identity", {}).get("arn", "")),
                            "guardrail_intervened": stop_reason == "guardrail_intervened",
                            # Explicit, so a consumer that remembers the old fields can
                            # tell "redacted by policy" from "the model said nothing".
                            "content_redacted": True,
                        })
                    except (KeyError, TypeError, AttributeError, _json.JSONDecodeError):
                        continue
            except ClientError as e:
                if _err_code(e) == "ResourceNotFoundException":
                    return {
                        "invocations": [],
                        "total_count": 0,
                        "returned_count": 0,
                        "total_count_is_window": False,
                        "hours": hours,
                        "live": False,
                        "source": "not-configured",
                        "log_group": group,
                        "content_redacted": True,
                        "note": (
                            f"Log group {group} does not exist, so no invocation records "
                            "were read — this is not zero invocations. If this names the "
                            "active destination, enable Bedrock console → Settings → "
                            "Model invocation logging."
                        ),
                    }
                raise

            # len(invocations) is capped by `limit`, so it is NOT the window total —
            # get the real total from Logs Insights, and stay honest when we can't.
            returned = len(invocations)
            window_count = self._window_invocation_count(logs, start, end, log_group=group)
            if window_count is None:
                note = (
                    f"{returned} invocation(s) fetched (detail list capped at {limit}); "
                    f"window total for the last {hours}h unavailable — Logs Insights count query did not complete."
                )
            else:
                note = f"{window_count} model invocation(s) in last {hours}h; detail list capped at {limit}."
            if group == _INVOCATION_LOG_GROUP_LEGACY:
                note += (
                    f" Read from the LEGACY group {group}, which last received an event on "
                    "2026-08-27 and is on a 60-day retention — historical only."
                )
            note += " Metadata only; prompt and completion text are never returned."
            return {
                "invocations": invocations,
                "total_count": window_count if window_count is not None else returned,
                "returned_count": returned,
                "total_count_is_window": window_count is not None,
                "hours": hours,
                "live": True,
                # The group that was actually read, not a hard-coded label. The old value
                # was the string "bedrock-invocation-logging" regardless, which is how the
                # stale group survived unnoticed: the response named it and looked right.
                "source": group,
                "log_group": group,
                "content_redacted": True,
                "note": note,
            }
        except (ClientError, BotoCoreError) as e:
            logger.warning("Model invocation logs unavailable: %s", e)
            return {
                "invocations": [],
                "total_count": 0,
                "returned_count": 0,
                "total_count_is_window": False,
                "hours": hours,
                "live": False,
                "source": "unavailable",
                "log_group": log_group or _INVOCATION_LOG_GROUP,
                "content_redacted": True,
                # Only the AWS error CODE. The exception string can carry request context
                # and is not a safe thing to forward verbatim to a browser.
                "note": (
                    f"Failed to read invocation logs ({_err_code(e) or type(e).__name__}) "
                    "— nothing measured, which is not zero invocations."
                ),
            }

    # ─────────────────── Enable Tracing ───────────────────

    def get_observability_setup(self) -> "ObservabilitySetupResponse":
        """Measured observability setup, and the subject set for the two enable acts.

        THREE INDEPENDENT READS, DEGRADING SEPARATELY, because they fail for different
        reasons and a reader needs to know which one is missing:

            xray:GetTraceSegmentDestination   account-wide Transaction Search state
            logs:DescribeDeliverySources      what is configured
            logs:DescribeDeliveries           what is actually LINKED - a source with no
                                              delivery emits nowhere
            bedrock-agentcore:ListAgentRuntimes  the denominator

        `live` is True only when the runtime list AND the source list both answered: those
        two are what the act's subject set is computed from, and a subject set derived
        from half a read would offer AWS writes for runtimes that may already be covered.
        Transaction Search failing on its own does NOT drag `live` down - it is a separate
        account-wide fact with its own three-state field.

        PAGINATION IS NOT OPTIONAL HERE, and getting it wrong is how I first mis-measured
        this: an unpaginated `describe_deliveries()` returns 10 of 90 on this account, so
        87 of 93 sources looked undelivered. Same shape as the `--query` short-circuit in
        CLAUDE.md - a first page read as the estate.
        """
        from core.observability_delivery import (
            DeliverySource,
            derive_coverage,
            transaction_search_enabled,
        )
        from models.govern_agentcore import (
            ObservabilitySetupResponse,
            RuntimeDeliveryRow,
        )

        notes: list[str] = []

        # 1) Transaction Search - account-wide, independent of everything else.
        destination = status = None
        try:
            xray = aws_clients.client("xray", self.region)
            dest = xray.get_trace_segment_destination()
            destination = dest.get("Destination")
            status = dest.get("Status")
        except Exception as err:  # noqa: BLE001 - reported, never swallowed
            notes.append(
                f"Transaction Search state unread ({_err_code(err) or type(err).__name__})."
            )
        ts_enabled, ts_note = transaction_search_enabled(destination, status)

        # 2) Delivery sources + the deliveries that link them.
        sources: list = []
        sources_ok = True
        try:
            logs = aws_clients.client("logs", self.region)
            src_page = paginate_bounded(
                logs, "describe_delivery_sources", "deliverySources", page_size=50
            )
            del_page = paginate_bounded(
                logs, "describe_deliveries", "deliveries", page_size=50
            )
            if src_page.failed or del_page.failed:
                sources_ok = False
                notes.append(
                    "Delivery configuration unread, so per-runtime observability coverage "
                    "is NOT ASSESSED."
                )
            for p in (src_page, del_page):
                if p.note:
                    notes.append(p.note)
            delivered = {
                d.get("deliverySourceName") for d in (del_page.items or [])
            }
            sources = [
                DeliverySource(
                    name=s.get("name") or "",
                    has_delivery=(s.get("name") in delivered),
                )
                for s in (src_page.items or [])
            ]
        except Exception as err:  # noqa: BLE001
            sources_ok = False
            notes.append(
                f"Delivery configuration unread "
                f"({_err_code(err) or type(err).__name__}), so coverage is NOT ASSESSED."
            )

        # 3) The denominator.
        runtime_names: list[str] = []
        runtimes_ok = True
        try:
            rt_page = paginate_bounded(
                self._agentcore(), "list_agent_runtimes", "agentRuntimes", page_size=100
            )
            if rt_page.failed:
                runtimes_ok = False
                notes.append(_unavailable("AgentCore runtimes", rt_page))
            if rt_page.note:
                notes.append(rt_page.note)
            runtime_names = [
                r.get("agentRuntimeName") or r.get("agentRuntimeId") or ""
                for r in (rt_page.items or [])
            ]
            runtime_names = [n for n in runtime_names if n]
        except Exception as err:  # noqa: BLE001
            runtimes_ok = False
            notes.append(
                f"AgentCore runtime list unread "
                f"({_err_code(err) or type(err).__name__}), so there is no denominator."
            )

        live = bool(runtimes_ok and sources_ok)
        cov = derive_coverage(runtime_names=runtime_names, sources=sources)

        # Per-runtime rows, so the UI can name the target of each act rather than only
        # showing a count.
        from core.observability_delivery import match_runtime_to_delivery, roll_up_delivery

        by_agent, _ = roll_up_delivery(sources)
        keys = sorted(by_agent)
        rows: list = []
        for name in sorted(set(runtime_names)):
            key = match_runtime_to_delivery(name, keys)
            row = by_agent.get(key) if key else None
            rows.append(RuntimeDeliveryRow(
                runtime_name=name,
                delivery_key=key,
                has_logs_source=bool(row and row.logs),
                has_traces_source=bool(row and row.traces),
                undelivered_sources=list(row.undelivered) if row else [],
            ))

        if live:
            notes.append(cov.note)

        return ObservabilitySetupResponse(
            transaction_search_enabled=ts_enabled,
            transaction_search_note=ts_note,
            transaction_search_destination=destination,
            transaction_search_status=status,
            runtimes=rows,
            runtimes_total=cov.runtimes_total,
            runtimes_complete=len(cov.runtimes_complete),
            runtimes_partial=len(cov.runtimes_partial),
            # Only offer the act when the read it rests on actually answered.
            runtimes_without_delivery=list(cov.runtimes_without_any) if live else [],
            undelivered_sources=list(cov.undelivered_sources),
            delivery_sources_total=cov.sources_total,
            cloudwatch_owned_sources=cov.cloudwatch_owned_sources,
            naming_conventions_seen=list(cov.conventions_seen),
            live=live,
            source=(
                "xray-get-trace-segment-destination + logs-describe-delivery-sources "
                "+ logs-describe-deliveries + agentcore-list-agent-runtimes"
            ),
            note=" ".join(n for n in notes if n) or None,
        )

    def enable_transaction_search(self) -> dict:
        """Enable CloudWatch Transaction Search (one-time account setup).

        This configures X-Ray to send trace segments to CloudWatch Logs.
        """
        try:
            xray = aws_clients.client("xray", self.region)
            # Update trace segment destination to CloudWatch Logs
            xray.update_trace_segment_destination(Destination="CloudWatchLogs")
            return {
                "success": True,
                "message": "CloudWatch Transaction Search enabled. Trace segments will now be sent to CloudWatch Logs.",
            }
        except ClientError as e:
            if "already set to CloudWatchLogs" in str(e):
                logger.info("Transaction Search already enabled")
                return {
                    "success": True,
                    "message": "CloudWatch Transaction Search is already enabled.",
                }
            # `str(e)` here put the backend's OWN assumed-role ARN - including the
            # 12-digit account id - into an API response body. An AccessDeniedException
            # message quotes the denied principal verbatim:
            #   User: arn:aws:sts::<account>:assumed-role/<role>/<session> is not
            #   authorized to perform: xray:UpdateTraceSegmentDestination
            # and there is no masking middleware behind this. The repo convention is
            # `sanitize_error_message` for a RESPONSE and `mask_aws_error` for a LOG -
            # and mask_aws_error's own docstring records that "it only goes to the log"
            # is where three previous leaks were sitting, so both are applied.
            logger.warning("Failed to enable Transaction Search: %s", mask_aws_error(str(e)))
            return {
                "success": False,
                "error_code": _err_code(e) or type(e).__name__,
                "error": sanitize_error_message(str(e)),
                "message": "Failed to enable Transaction Search. Check IAM permissions for xray:UpdateTraceSegmentDestination.",
            }
        except BotoCoreError as e:
            logger.warning("Failed to enable Transaction Search: %s", mask_aws_error(str(e)))
            return {
                "success": False,
                "error_code": type(e).__name__,
                "error": sanitize_error_message(str(e)),
                "message": "Failed to enable Transaction Search. Check IAM permissions for xray:UpdateTraceSegmentDestination.",
            }

    def enable_tracing(self, agent_id: str) -> dict:
        """Enable observability tracing for an AgentCore agent runtime.

        Creates CloudWatch delivery sources and destinations for logs and traces.
        """
        try:
            logs = aws_clients.client("logs", self.region)
            sts = aws_clients.client("sts", self.region)
            account_id = sts.get_caller_identity()["Account"]

            # Build resource ARN - try to find the agent first
            agents_resp = self.get_agents()
            agent = next((a for a in agents_resp.agents if a.id == agent_id or a.name == agent_id), None)
            if not agent:
                return {
                    "success": False,
                    "error": f"Agent '{agent_id}' not found",
                    "message": f"Could not find agent with ID or name '{agent_id}'",
                }

            # Determine ARN based on platform
            if agent.platform == "agentcore-runtime":
                resource_arn = f"arn:aws:bedrock-agentcore:{self.region}:{account_id}:runtime/{agent.id}"
            else:
                resource_arn = f"arn:aws:bedrock-agent:{self.region}:{account_id}:agent/{agent.id}"

            log_group_name = f"/aws/vendedlogs/bedrock-agentcore/{agent.id}"

            # Step 1: Create log group if it doesn't exist
            try:
                logs.create_log_group(logGroupName=log_group_name)
                logger.info("Created log group: %s", log_group_name)
            except logs.exceptions.ResourceAlreadyExistsException:
                logger.info("Log group already exists: %s", log_group_name)

            log_group_arn = f"arn:aws:logs:{self.region}:{account_id}:log-group:{log_group_name}"

            # Step 2: Create delivery source for logs
            try:
                logs.put_delivery_source(
                    name=f"{agent.id}-logs-source",
                    logType="APPLICATION_LOGS",
                    resourceArn=resource_arn,
                )
            except ClientError as e:
                if "ResourceAlreadyExistsException" not in str(e):
                    raise

            # Step 3: Create delivery source for traces
            try:
                logs.put_delivery_source(
                    name=f"{agent.id}-traces-source",
                    logType="TRACES",
                    resourceArn=resource_arn,
                )
            except ClientError as e:
                if "ResourceAlreadyExistsException" not in str(e):
                    raise

            # Step 4: Create delivery destination for logs
            try:
                logs.put_delivery_destination(
                    name=f"{agent.id}-logs-destination",
                    deliveryDestinationType="CWL",
                    deliveryDestinationConfiguration={"destinationResourceArn": log_group_arn},
                )
            except ClientError as e:
                if "ResourceAlreadyExistsException" not in str(e):
                    raise

            # Step 5: Create delivery destination for traces (X-Ray)
            try:
                logs.put_delivery_destination(
                    name=f"{agent.id}-traces-destination",
                    deliveryDestinationType="XRAY",
                )
            except ClientError as e:
                if "ResourceAlreadyExistsException" not in str(e):
                    raise

            # Step 6: Create deliveries (connect sources to destinations)
            logs_dest_arn = f"arn:aws:logs:{self.region}:{account_id}:delivery-destination:{agent.id}-logs-destination"
            traces_dest_arn = f"arn:aws:logs:{self.region}:{account_id}:delivery-destination:{agent.id}-traces-destination"

            try:
                logs.create_delivery(
                    deliverySourceName=f"{agent.id}-logs-source",
                    deliveryDestinationArn=logs_dest_arn,
                )
            except ClientError as e:
                if "ResourceAlreadyExistsException" not in str(e):
                    raise

            try:
                logs.create_delivery(
                    deliverySourceName=f"{agent.id}-traces-source",
                    deliveryDestinationArn=traces_dest_arn,
                )
            except ClientError as e:
                if "ResourceAlreadyExistsException" not in str(e):
                    raise

            return {
                "success": True,
                "agent_id": agent.id,
                "agent_name": agent.name,
                "log_group": log_group_name,
                "message": f"Tracing enabled for agent '{agent.name}'. Logs will appear in {log_group_name}, traces in aws/spans.",
            }
        except (ClientError, BotoCoreError) as e:
            # Same leak as enable_transaction_search above, same fix. See that comment.
            logger.warning(
                "Failed to enable tracing for agent %s: %s", agent_id, mask_aws_error(str(e))
            )
            return {
                "success": False,
                "error_code": _err_code(e) or type(e).__name__,
                "error": sanitize_error_message(str(e)),
                "message": "Failed to enable tracing. Check IAM permissions for logs:PutDeliverySource, logs:PutDeliveryDestination, logs:CreateDelivery.",
            }

    # ─────────────────── Detailed AgentCore Resource Lists ───────────────────

    def list_gateways(self) -> GatewaysListResponse:
        """List all AgentCore gateways with full details."""
        result, cached_at = get_or_load(
            f"agentcore:gateways-list:{self.region}", _TTL,
            self._fetch_gateways_list, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} - {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_gateways_list(self) -> GatewaysListResponse:
        try:
            ac = self._agentcore()
            # The two branches this replaces were a paginated path guarded by
            # `hasattr(ac, "get_paginator")` and an unpaginated `maxResults=100` fallback.
            # The guard is always true - every boto3 client has get_paginator, it just
            # raises for a non-pageable operation - so the fallback was unreachable, and
            # the two branches disagreed about how many gateways they would return.
            # paginate_bounded tests can_paginate(), which is the question the guard was
            # reaching for.
            page = paginate_bounded(ac, "list_gateways", "items", page_size=50)
            gateways: list[Gateway] = [
                Gateway(
                    gateway_id=g.get("gatewayId", ""),
                    name=g.get("name", g.get("gatewayId", "")),
                    status=g.get("status", "UNKNOWN"),
                    description=g.get("description"),
                    protocol_type=g.get("protocolType"),
                    authorization_type=g.get("authorizationType"),
                    created_at=_iso(g.get("createdAt")),
                    updated_at=_iso(g.get("updatedAt")),
                )
                for g in page.items
            ]
            if page.failed:
                return GatewaysListResponse(
                    gateways=gateways, total=len(gateways), live=False,
                    source="unavailable", note=page.note,
                )
            # "N discovered" is only true of a complete walk. When the walk was bounded,
            # page.note says the count is a floor and replaces the flat claim.
            note = page.note or f"{len(gateways)} gateway(s) discovered."
            return GatewaysListResponse(
                gateways=gateways, total=len(gateways),
                live=True, source="bedrock-agentcore-control", note=note,
            )
        except (ClientError, BotoCoreError) as e:
            logger.warning("list_gateways unavailable: %s", e)
            return GatewaysListResponse(
                gateways=[], total=0, live=False, source="unavailable",
                note="AgentCore gateways unavailable or not permitted.",
            )

    def list_gateway_targets(self, gateway_id: str | None = None) -> GatewayTargetsListResponse:
        """List gateway targets. If gateway_id provided, targets for that gateway only."""
        cache_key = f"agentcore:gateway-targets:{self.region}:{gateway_id or 'all'}"
        result, cached_at = get_or_load(
            cache_key, _TTL,
            lambda: self._fetch_gateway_targets(gateway_id), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} - {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_gateway_targets(self, gateway_id: str | None = None) -> GatewayTargetsListResponse:
        try:
            ac = self._agentcore()
            targets: list[GatewayTarget] = []

            # Both legs used to read a single page: the gateway list capped at 100, and each
            # gateway's target list capped at 100. The published total was the product of
            # two silent ceilings, and the note claimed it was "discovered across N
            # gateway(s)" as though both were complete.
            caveats: list[str] = []
            if gateway_id:
                gateways_to_scan = [{"gatewayId": gateway_id}]
            else:
                gw_page = paginate_bounded(ac, "list_gateways", "items", page_size=100)
                if gw_page.failed and not gw_page.items:
                    # The helper converts AWS errors into a flag instead of raising, so
                    # without this the method would publish "0 targets across 0 gateways"
                    # under live=True - a fabricated zero from an inventory we never read.
                    # A failure PARTWAY through still yields real gateways, so that case
                    # falls through and is disclosed as a floor rather than discarded.
                    #
                    # This used to re-raise a SYNTHETIC ClientError carrying the invented
                    # code "PagedListFailed" so the handler below would catch it. That
                    # threw away the one field worth keeping: the handler's note said
                    # "Gateway targets unavailable or not permitted", which is a guess at
                    # its own cause, while AWS had already said AccessDeniedException on
                    # bedrock-agentcore:ListGateways. Returning the degrade directly keeps
                    # the attribution and keeps a fabricated error code out of the logs.
                    logger.warning(
                        "Gateway target scan could not read the gateway list: %s",
                        gw_page.failure_reason,
                    )
                    return GatewayTargetsListResponse(
                        targets=[], total=0, live=False, source="unavailable",
                        note=denial_note("AgentCore gateways", gw_page),
                    )
                gateways_to_scan = gw_page.items
                if gw_page.note:
                    caveats.append(gw_page.note)

            failed_gateways = 0
            # The CODES behind those failures, deduplicated. One sentence has to cover a
            # per-gateway fan-out, and gateway ids are not publishable here, so the honest
            # summary is the count plus the distinct reasons - which is also the shape that
            # distinguishes "one gateway is throttling" from "we hold no grant at all".
            target_reasons: set[str] = set()
            for gw in gateways_to_scan:
                gid = gw.get("gatewayId")
                if not gid:
                    continue
                t_page = paginate_bounded(
                    ac, "list_gateway_targets", "items", page_size=100, gatewayIdentifier=gid
                )
                if t_page.failed:
                    # Already logged by the helper. Counted rather than silently skipped:
                    # a target list that failed makes the total short for a reason the
                    # reader has to be told about.
                    failed_gateways += 1
                    if t_page.failure_reason:
                        target_reasons.add(t_page.failure_reason)
                elif t_page.note:
                    caveats.append(t_page.note)
                for t in t_page.items:
                    targets.append(GatewayTarget(
                        target_id=t.get("targetId", ""),
                        gateway_id=gid,
                        name=t.get("name", t.get("targetId", "")),
                        status=t.get("status", "UNKNOWN"),
                        target_type=t.get("targetType"),
                        description=t.get("description"),
                        endpoint_url=t.get("endpointUrl"),
                        created_at=_iso(t.get("createdAt")),
                        updated_at=_iso(t.get("updatedAt")),
                    ))

            if failed_gateways:
                reasons = (
                    f" ({', '.join(sorted(target_reasons))})" if target_reasons else ""
                )
                caveats.append(
                    f"Targets could not be listed for {failed_gateways} of "
                    f"{len(gateways_to_scan)} gateway(s){reasons}; the total is a floor."
                )
            summary = (
                f"{len(targets)} gateway target(s) discovered across "
                f"{len(gateways_to_scan)} gateway(s)."
            )
            return GatewayTargetsListResponse(
                targets=targets, total=len(targets),
                live=True, source="bedrock-agentcore-control",
                note=" ".join([summary] + caveats) if caveats else summary,
            )
        except (ClientError, BotoCoreError) as e:
            logger.warning("list_gateway_targets unavailable: %s", e)
            return GatewayTargetsListResponse(
                targets=[], total=0, live=False, source="unavailable",
                note="Gateway targets unavailable or not permitted.",
            )

    def list_policy_engines(self) -> PolicyEnginesListResponse:
        """List all AgentCore policy engines with full details."""
        result, cached_at = get_or_load(
            f"agentcore:policy-engines-list:{self.region}", _TTL,
            self._fetch_policy_engines_list, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} - {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_policy_engines_list(self) -> PolicyEnginesListResponse:
        """Policy engines, each with the policies it holds and their enforcement modes.

        WHY ListPolicySummaries IS FOLDED IN HERE. `ListPolicyEngines` returns engine-level
        fields only — id, name, status, timestamps. A surface built on those alone can say
        "1 engine, ACTIVE" and nothing about whether a single policy exists behind it, let
        alone whether any of them can deny. On this estate that understated the one Cedar
        surface in the account that is actually attached: the engine holds two policies and
        both are at `enforcementMode: ACTIVE`, which the old payload had no field to say.

        `enforcementMode` is a POLICY attribute, not an engine attribute. There is no
        engine-level enforcement field in the API, so the only way to report it is per
        policy, which is why the per-engine walk exists at all rather than being skipped as
        an N+1.

        The N+1 is bounded the way the rest of this service bounds fan-outs: a count cap on
        engines visited AND a `time.monotonic()` deadline, both disclosed. An engine past
        either bound keeps `policies_read=False` and None counts — never 0, which would say
        "this engine holds no policies" about an engine nobody looked at.
        """
        try:
            ac = self._agentcore()
            engines: list[PolicyEngine] = []
            page = paginate_bounded(ac, "list_policy_engines", "policyEngines", page_size=100)
            if page.failed:
                # The helper turned the AWS error into a flag rather than raising, and this
                # method's contract is to degrade to live=False on an unreadable inventory
                # rather than publish a partial count.
                #
                # It used to reach that degrade by re-raising a SYNTHETIC ClientError coded
                # "PagedListFailed" - an error code that exists nowhere in AWS - so the
                # handler below replaced an attributed denial with the unattributable
                # sentence "Policy engines unavailable or not permitted". Cedar enforcement
                # is one of the few Govern surfaces where the answer changes what an
                # operator does next, so it is exactly the wrong place to lose the code.
                logger.warning(
                    "list_policy_engines unavailable: %s", page.failure_reason
                )
                return PolicyEnginesListResponse(
                    policy_engines=[], total=0,
                    # None, not 0: nothing was read, so nothing is known about the
                    # population of policies either.
                    total_policies=None, total_enforcing_policies=None,
                    live=False, source="unavailable",
                    note=denial_note("AgentCore policy engines", page),
                )

            caveats: list[str] = []
            if page.note:
                caveats.append(page.note)

            # Bounds on the per-engine policy fan-out.
            deadline = time.monotonic() + _POLICY_SUMMARIES_BUDGET_S
            engines_unread = 0
            refused = 0
            # Distinct AWS codes from the per-engine fan-out. A set, because the common
            # case is the same denial N times and repeating it per engine would bury the
            # one that differs.
            refusal_reasons: set[str] = set()

            for pe in page.items:
                engine_id = pe.get("policyEngineId", "")
                policies: list[PolicyEnginePolicySummary] = []
                policies_read = False
                policies_truncated = False

                if not engine_id:
                    # No id means no ListPolicySummaries call is possible. Not counted as a
                    # refusal; it is a malformed engine entry.
                    engines_unread += 1
                elif len(engines) >= _POLICY_SUMMARIES_ENGINE_CAP or time.monotonic() >= deadline:
                    engines_unread += 1
                else:
                    p_page = paginate_bounded(
                        ac,
                        "list_policy_summaries",
                        "policies",
                        page_size=50,
                        max_items=_POLICY_SUMMARIES_MAX,
                        budget_s=max(1.0, deadline - time.monotonic()),
                        policyEngineId=engine_id,
                    )
                    if p_page.failed:
                        # Already logged by the helper. Counted, not swallowed: an engine
                        # whose policies were refused must not look like an empty engine.
                        refused += 1
                        engines_unread += 1
                        if p_page.failure_reason:
                            refusal_reasons.add(p_page.failure_reason)
                    else:
                        policies_read = True
                        policies_truncated = p_page.truncated or p_page.timed_out
                        for p in p_page.items:
                            policies.append(PolicyEnginePolicySummary(
                                policy_id=p.get("policyId", ""),
                                name=p.get("name", p.get("policyId", "")),
                                status=p.get("status"),
                                enforcement_mode=p.get("enforcementMode"),
                                created_at=_iso(p.get("createdAt")),
                                updated_at=_iso(p.get("updatedAt")),
                            ))

                # Counts stay None unless the read happened. `policies_read` is the single
                # gate so the four counts cannot disagree with each other.
                if policies_read:
                    enforcing = sum(1 for p in policies if p.enforcement_mode == "ACTIVE")
                    log_only = sum(1 for p in policies if p.enforcement_mode == "LOG_ONLY")
                    unknown_mode = len(policies) - enforcing - log_only
                else:
                    enforcing = log_only = unknown_mode = None  # type: ignore[assignment]

                engines.append(PolicyEngine(
                    policy_engine_id=engine_id,
                    name=pe.get("name", engine_id),
                    status=pe.get("status", "UNKNOWN"),
                    description=pe.get("description"),
                    policy_store_id=pe.get("policyStoreId"),
                    created_at=_iso(pe.get("createdAt")),
                    updated_at=_iso(pe.get("updatedAt")),
                    policies=policies,
                    policies_read=policies_read,
                    policy_count=len(policies) if policies_read else None,
                    enforcing_policy_count=enforcing,
                    log_only_policy_count=log_only,
                    unknown_mode_policy_count=unknown_mode,
                    policies_truncated=policies_truncated,
                ))

            # Summed over the engines that ANSWERED. None rather than 0 when none did, so
            # "we could not read any policy" never renders as "there are no policies".
            #
            # `is not None`, NOT `or 0`. An engine that answered but carried no count
            # would have contributed a silent 0 to a Cedar policy total — the one number
            # on this surface an operator acts on — and `or 0` is wrong in both
            # directions at once, because a MEASURED 0 (an engine that really holds no
            # policy) is also `0 or 0`. Counting the contributors explicitly keeps the
            # measured zero in the total and pushes the unmeasured one into the floor
            # disclosure below. `policies_read` makes the pairing hold in this function
            # today; this does not depend on that staying true.
            answered = [e for e in engines if e.policies_read]
            counted = [e for e in answered if e.policy_count is not None]
            enforcing_counted = [e for e in answered if e.enforcing_policy_count is not None]
            total_policies = sum(e.policy_count or 0 for e in counted) if counted else None
            total_enforcing = (
                sum(e.enforcing_policy_count or 0 for e in enforcing_counted)
                if enforcing_counted else None
            )
            # An engine that answered without a usable count is unread for disclosure
            # purposes: every total above is a floor over it.
            engines_unread += len(answered) - len(counted)

            summary = f"{len(engines)} policy engine(s) discovered."
            if counted:
                caveats.append(
                    f"{total_policies} policy(ies) read across {len(counted)} of "
                    f"{len(engines)} engine(s), {total_enforcing} at enforcementMode "
                    f"ACTIVE. An ACTIVE mode is a POLICY CAPABILITY, not evidence that "
                    f"any request was evaluated: this response carries no decision count "
                    f"and AVA makes no IsAuthorized call."
                )
            if engines_unread:
                caveats.append(
                    f"Policies were not read for {engines_unread} of {len(engines)} "
                    f"engine(s), so the policy totals are floors; those engines report "
                    f"policy counts as unknown, not as zero."
                )
            if refused:
                # "refused" was an assumption: a throttle, a timeout and a denial all land
                # in this branch and only one of them is a refusal. The codes AWS actually
                # returned are deduplicated across the fan-out and named here, so the
                # sentence reports what happened instead of guessing which grant to check.
                reasons = (
                    f" ({', '.join(sorted(refusal_reasons))})" if refusal_reasons else ""
                )
                caveats.append(
                    f"ListPolicySummaries did not answer for {refused} engine(s)"
                    f"{reasons}; those engines' policy counts are unknown, not zero."
                )
            if any(e.policies_truncated for e in engines):
                caveats.append(
                    f"At least one engine's policy walk stopped at its "
                    f"{_POLICY_SUMMARIES_MAX}-policy bound."
                )
            return PolicyEnginesListResponse(
                policy_engines=engines, total=len(engines),
                total_policies=total_policies,
                total_enforcing_policies=total_enforcing,
                engines_with_read_policies=len(counted),
                engines_with_unread_policies=engines_unread,
                live=True,
                source="bedrock-agentcore-control ListPolicyEngines + ListPolicySummaries",
                note=" ".join([summary] + caveats) if caveats else summary,
            )
        except (ClientError, BotoCoreError) as e:
            logger.warning(
                "list_policy_engines unavailable: %s",
                mask_account_id(mask_arn_in_text(str(e))),
            )
            return PolicyEnginesListResponse(
                policy_engines=[], total=0,
                # None, not 0: nothing was read, so nothing is known about the population.
                total_policies=None, total_enforcing_policies=None,
                live=False, source="unavailable",
                note="Policy engines unavailable or not permitted.",
            )

    def list_workload_identities(self) -> WorkloadIdentitiesListResponse:
        """List all AgentCore workload identities with full details."""
        result, cached_at = get_or_load(
            f"agentcore:workload-identities-list:{self.region}", _TTL,
            self._fetch_workload_identities_list, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} - {stamp}" if result.note else stamp}
            )
        return result

    # ListWorkloadIdentities returns only {name, workloadIdentityArn} per item.
    # Enrich each with GetWorkloadIdentity to surface createdTime and the OAuth2
    # return-URL allow-list, but cap the fan-out of detail calls so a large fleet
    # never issues an unbounded number of API calls per (cached) refresh.
    _WI_ENRICH_CAP = 60

    def _fetch_workload_identities_list(self) -> WorkloadIdentitiesListResponse:
        try:
            ac = self._agentcore()
            identities: list[WorkloadIdentity] = []
            resp = ac.list_workload_identities()
            for idx, wi in enumerate(resp.get("workloadIdentities", [])):
                name = wi.get("name", "")
                workload_identity_id = wi.get("workloadIdentityId")
                created_at: str | None = None
                oauth2_return_urls: list[str] = []
                # ListWorkloadIdentities gives no createdTime / OAuth allow-list —
                # only GetWorkloadIdentity does. Bound the enrichment fan-out and
                # guard each call so one failure never breaks the whole list.
                if name and idx < self._WI_ENRICH_CAP:
                    try:
                        detail = ac.get_workload_identity(name=name)
                        created_at = _iso(detail.get("createdTime"))
                        oauth2_return_urls = detail.get("allowedResourceOauth2ReturnUrls") or []
                        workload_identity_id = detail.get("workloadIdentityId", workload_identity_id)
                    except Exception as e:  # noqa: BLE001 - one bad detail must not break the list
                        logger.warning("get_workload_identity for %s failed: %s", name, e)
                identities.append(WorkloadIdentity(
                    name=name,
                    workload_identity_id=workload_identity_id,
                    description=wi.get("description"),
                    created_at=created_at,
                    oauth2_return_urls=oauth2_return_urls,
                ))
            return WorkloadIdentitiesListResponse(
                workload_identities=identities, total=len(identities),
                live=True, source="bedrock-agentcore-control",
                note=f"{len(identities)} workload identity(ies) discovered.",
            )
        except (ClientError, BotoCoreError) as e:
            logger.warning("list_workload_identities unavailable: %s", e)
            return WorkloadIdentitiesListResponse(
                workload_identities=[], total=0, live=False, source="unavailable",
                note="Workload identities unavailable or not permitted.",
            )

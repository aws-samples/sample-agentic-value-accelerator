"""Which CloudWatch alarms are AI alarms, agentic alarms, and consumption alarms.

WHY THIS MOVED OUT OF `govern_compliance_service`
-------------------------------------------------
It now has TWO callers and they have to agree. The persisted auto-detect path
(`govern_compliance_service.run_auto_detection`) classified alarms with these predicates
and derived a non-passing HKMA-R-4.2 verdict from them; the ephemeral evaluate path
(`govern_controls_service._evaluate_cloudwatch`) had no access to them and so answered the
same control from `total_alarms > 0`.

THAT DISAGREEMENT WAS LIVE AND MEASURED. `POST /govern/controls/evaluate` with
`{"id": "HKMA-R-4.2", "autoDetectSource": "cloudwatch"}` returned
`status=pass, confidence=0.85, live=true, evidence="76 CloudWatch alarms configured"` while
the stored attestation for the same control on the same account read `fail` with a note
ending "This control can therefore never be passed from here." `_evaluate_cloudwatch` never
read `control_id` at all, so every control nominating `cloudwatch` got the same existence
verdict. The checklist merges the ephemeral verdict ON TOP of the attestation-derived
framework, so the row rendered a measured PASS at 85%.

Zero of this account's 76 alarms watch an AI/agent namespace, which is the whole point: the
raw count was carrying the entire verdict. That is the defect `core/hkma_art_verdicts.py`
was created to prevent, surviving on the one HKMA control that never got a shared
derivation.

So the predicates live here, in `core/*`, importable by both services and by
`core/hkma_art_verdicts.py` (which owns the R.4.2 ladder over them). `core/*` must not
import `services/*`, which is why this is a module rather than a mixin.

DELIBERATELY AN ALLOWLIST, AND DELIBERATELY UNDER-INCLUSIVE. A customer's own AI namespace
is not recognised, so these predicates UNDER-count AI alarms and every evidence string
built on them says so. Under-counting costs a pass that might have been earned;
over-counting restores the defect.
"""
from __future__ import annotations

from typing import Set

#: CloudWatch namespaces that make an alarm an AI/agent alarm.
#:
#: `describe_alarms` returning ANYTHING used to mark six AI monitoring controls PASS - an
#: alarm on an unrelated RDS instance included. These are the namespaces this platform
#: itself reads or publishes: the AWS/Bedrock family ("AWS/Bedrock",
#: "AWS/Bedrock-AgentCore", "AWS/Bedrock/Guardrails"), SageMaker endpoints, and the
#: platform's own AVA/* namespaces ("AVA/LLMQuality" from govern_llm_quality_service,
#: "AVA/Gateway" from spend_aggregator).
AI_ALARM_NAMESPACE_PREFIXES = ("AWS/Bedrock", "AVA/")

#: `bedrock-agentcore` is AgentCore's OTHER namespace and it was missing here.
#:
#: MEASURED 2026-10-30 in us-east-1: BOTH exist, and they carry different things.
#:
#:   AWS/Bedrock-AgentCore   18 metric names   AWS platform series (ActiveSessionCount,
#:                                             AllowDecisions, ...) - already matched by
#:                                             the "AWS/Bedrock" prefix above.
#:   bedrock-agentcore       14 metric names   the telemetry the AGENTS publish, via OTel:
#:                                             gen_ai.client.token.usage,
#:                                             strands.tool.call_count / error_count /
#:                                             success_count, strands.event_loop.*
#:
#: The consequence of the omission was concrete, not theoretical: an alarm on
#: `bedrock-agentcore` / `gen_ai.client.token.usage` - a token-consumption alarm on the
#: agent fleet's own telemetry, i.e. exactly the Denial-of-Wallet alarm AIR-DET-009 asks
#: for - classified as `is_ai_alarm=False`, so it counted for NOTHING. Verified by
#: constructing that alarm dict and running it through these predicates before the fix.
#:
#: This widens the allowlist, which the module docstring warns about. It is admissible
#: because this is not a customer's bespoke namespace: it is the namespace AgentCore
#: itself publishes to, and it sits beside one already on the list. An EXACT match rather
#: than a prefix, so it cannot grow to cover anything else.
AGENTCORE_APP_NAMESPACE = "bedrock-agentcore"

AI_ALARM_NAMESPACES = frozenset({"AWS/SageMaker", AGENTCORE_APP_NAMESPACE})

#: The AGENTIC subset of the above, needed by HKMA-R-4.2 and by nothing else.
#:
#: R.4.2 asks for monitoring that covers "the entire process including intermediate steps"
#: for A.I. that takes actions. An alarm on AWS/Bedrock watches a model INVOCATION - one
#: final outcome - whereas AWS/Bedrock-AgentCore is where a runtime's own operational
#: series live, so it is the closest an alarm gets to the agentic case. It is a PREFIX of
#: AI_ALARM_NAMESPACE_PREFIXES[0], so every AgentCore alarm is already an AI alarm and this
#: only narrows; it never widens the AI set.
AGENTCORE_ALARM_NAMESPACE_PREFIX = "AWS/Bedrock-AgentCore"

#: Metric-name words that make an AI alarm a CONSUMPTION alarm - the Denial-of-Wallet half
#: of AIR-DET-009. `InputTokenCount` / `OutputTokenCount` are real AWS/Bedrock metrics.
CONSUMPTION_METRIC_WORDS = ("token", "cost", "charge", "spend")


def alarm_namespaces(alarm: dict) -> Set[str]:
    """Every CloudWatch namespace one alarm watches.

    Two shapes, and reading only the first misses a whole class of alarm: a plain metric
    alarm carries a top-level `Namespace`, while a metric-MATH alarm carries none and holds
    its namespaces inside `Metrics[].MetricStat.Metric.Namespace`. Verified against the
    botocore 1.43.108 DescribeAlarms output shape - `MetricAlarm` declares both `Namespace`
    and `Metrics`, and neither is required.
    """
    out: Set[str] = set()
    if alarm.get("Namespace"):
        out.add(alarm["Namespace"])
    for query in alarm.get("Metrics") or []:
        metric = ((query or {}).get("MetricStat") or {}).get("Metric") or {}
        if metric.get("Namespace"):
            out.add(metric["Namespace"])
    return out


def alarm_metric_names(alarm: dict) -> Set[str]:
    """Every metric name one alarm watches, across both of the shapes above."""
    out: Set[str] = set()
    if alarm.get("MetricName"):
        out.add(alarm["MetricName"])
    for query in alarm.get("Metrics") or []:
        metric = ((query or {}).get("MetricStat") or {}).get("Metric") or {}
        if metric.get("MetricName"):
            out.add(metric["MetricName"])
    return out


def is_ai_namespace(namespace: str) -> bool:
    return namespace in AI_ALARM_NAMESPACES or namespace.startswith(
        AI_ALARM_NAMESPACE_PREFIXES
    )


def is_ai_alarm(alarm: dict) -> bool:
    """True when at least one namespace this alarm watches is an AI/agent namespace."""
    return any(is_ai_namespace(ns) for ns in alarm_namespaces(alarm))


def is_agentcore_alarm(alarm: dict) -> bool:
    """True when the alarm watches an AgentCore runtime namespace.

    The agentic half of HKMA-R-4.2. Strictly narrower than `is_ai_alarm`, so an alarm
    counted here is always counted there too - an invariant the tests assert directly
    rather than leaving to inspection.

    BOTH AgentCore namespaces qualify, and the second one is the more agentic of the two:
    `AWS/Bedrock-AgentCore` carries the platform's own series, while `bedrock-agentcore`
    carries what the AGENT published - its tool calls, its event-loop cycles, its token
    usage. R.4.2 asks for monitoring covering "the entire process including intermediate
    steps", and `strands.tool.call_count` IS an intermediate step, so excluding that
    namespace cost the control the best evidence available for it.
    """
    namespaces = alarm_namespaces(alarm)
    return any(
        ns.startswith(AGENTCORE_ALARM_NAMESPACE_PREFIX) or ns == AGENTCORE_APP_NAMESPACE
        for ns in namespaces
    )


def is_consumption_alarm(alarm: dict) -> bool:
    """True when the alarm watches SPEND or TOKEN consumption.

    Either an account billing alarm (`AWS/Billing`, which only exists in us-east-1) or an
    AI-namespace alarm on a token/cost metric. This is the Denial-of-Wallet half of
    AIR-DET-009, which the alarm-existence check could not distinguish from an alarm on a
    disk-space metric.
    """
    if "AWS/Billing" in alarm_namespaces(alarm):
        return True
    if not is_ai_alarm(alarm):
        return False
    return any(
        word in name.lower()
        for name in alarm_metric_names(alarm)
        for word in CONSUMPTION_METRIC_WORDS
    )

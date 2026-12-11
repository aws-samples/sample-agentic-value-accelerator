"""The alarm-scope predicates, which had NO tests at all until 2026-10-30.

That absence is the thing to notice. This module exists because two services disagreed
about the same control on the same account - one answered HKMA-R-4.2 `fail` from these
predicates while the other answered `pass` from `total_alarms > 0` - and the fix was to
give both a shared derivation. It then acquired two consumers (`core/hkma_art_verdicts.py`
and `services/govern_compliance_service.py`) and a docstring describing exactly how a
misclassification turns into a fabricated PASS, with nothing holding any of it.

THE DEFECT THESE TESTS WERE WRITTEN FOR. `bedrock-agentcore` - the namespace the AGENTS
publish to, carrying `gen_ai.client.token.usage` and `strands.tool.*` - was absent from
the allowlist, so a token-consumption alarm on the fleet's own telemetry classified as
`is_ai_alarm=False` and counted for nothing. Measured in us-east-1: both
`AWS/Bedrock-AgentCore` (18 metric names) and `bedrock-agentcore` (14) exist, and only the
first was recognised.

Every test here crosses a boundary the code branches on, in both directions, because the
module's own warning is that over-counting restores the original defect while
under-counting costs an earned pass.
"""

from __future__ import annotations

import pytest

from core.ai_alarm_scope import (
    AGENTCORE_ALARM_NAMESPACE_PREFIX,
    AGENTCORE_APP_NAMESPACE,
    AI_ALARM_NAMESPACES,
    CONSUMPTION_METRIC_WORDS,
    alarm_metric_names,
    alarm_namespaces,
    is_agentcore_alarm,
    is_ai_alarm,
    is_ai_namespace,
    is_consumption_alarm,
)


def _plain(namespace, metric="SomeMetric"):
    """A plain metric alarm: namespace and metric name at the top level."""
    return {"Namespace": namespace, "MetricName": metric}


def _math(*pairs):
    """A metric-MATH alarm: NO top-level namespace, everything inside `Metrics[]`.

    The shape `alarm_namespaces` exists to handle. Reading only the top level misses this
    whole class of alarm, and `MetricAlarm` declares neither field as required.
    """
    return {
        "Metrics": [
            {"MetricStat": {"Metric": {"Namespace": ns, "MetricName": name}}}
            for ns, name in pairs
        ]
    }


class TestNamespaceAndMetricExtraction:
    """Both alarm shapes, because only reading the first silently drops metric-math alarms."""

    def test_a_plain_alarm_is_read(self):
        assert alarm_namespaces(_plain("AWS/Bedrock", "Invocations")) == {"AWS/Bedrock"}
        assert alarm_metric_names(_plain("AWS/Bedrock", "Invocations")) == {"Invocations"}

    def test_a_metric_math_alarm_is_read_from_inside_Metrics(self):
        alarm = _math(("AWS/Bedrock", "InputTokenCount"), ("AWS/Bedrock", "OutputTokenCount"))
        assert alarm_namespaces(alarm) == {"AWS/Bedrock"}
        assert alarm_metric_names(alarm) == {"InputTokenCount", "OutputTokenCount"}

    def test_both_shapes_at_once_are_unioned(self):
        alarm = {
            "Namespace": "AWS/SageMaker",
            "MetricName": "Top",
            "Metrics": [{"MetricStat": {"Metric": {"Namespace": "AWS/Bedrock", "MetricName": "Inner"}}}],
        }
        assert alarm_namespaces(alarm) == {"AWS/SageMaker", "AWS/Bedrock"}
        assert alarm_metric_names(alarm) == {"Top", "Inner"}

    @pytest.mark.parametrize("alarm", [
        {},
        {"Namespace": None, "MetricName": None},
        {"Metrics": None},
        {"Metrics": []},
        {"Metrics": [None]},
        {"Metrics": [{}]},
        {"Metrics": [{"MetricStat": None}]},
        {"Metrics": [{"MetricStat": {"Metric": None}}]},
        {"Metrics": [{"MetricStat": {"Metric": {}}}]},
    ])
    def test_malformed_and_empty_shapes_yield_empty_sets_not_crashes(self, alarm):
        """DescribeAlarms omits both fields freely, so every absent level must be survivable."""
        assert alarm_namespaces(alarm) == set()
        assert alarm_metric_names(alarm) == set()


class TestTheAgentCoreApplicationNamespace:
    """The fix: `bedrock-agentcore` is AgentCore's own namespace and was unrecognised."""

    TOKEN_METRIC = "gen_ai.client.token.usage"
    TOOL_METRIC = "strands.tool.call_count"

    def test_the_app_namespace_is_an_ai_namespace(self):
        assert is_ai_namespace(AGENTCORE_APP_NAMESPACE)
        assert AGENTCORE_APP_NAMESPACE in AI_ALARM_NAMESPACES

    def test_a_token_alarm_on_the_fleets_own_telemetry_now_counts(self):
        """The exact alarm that classified as nothing before: a Denial-of-Wallet alarm on
        the agents' published token usage, which is what AIR-DET-009 asks for."""
        alarm = _plain(AGENTCORE_APP_NAMESPACE, self.TOKEN_METRIC)
        assert is_ai_alarm(alarm) is True
        assert is_agentcore_alarm(alarm) is True
        assert is_consumption_alarm(alarm) is True

    def test_a_tool_call_alarm_is_agentic_monitoring(self):
        """HKMA-R-4.2 wants coverage of "intermediate steps". A tool call IS one."""
        alarm = _plain(AGENTCORE_APP_NAMESPACE, self.TOOL_METRIC)
        assert is_ai_alarm(alarm) is True
        assert is_agentcore_alarm(alarm) is True
        # Not a consumption alarm: a tool call count is not spend.
        assert is_consumption_alarm(alarm) is False

    def test_the_platform_namespace_still_counts(self):
        """`AWS/Bedrock-AgentCore` was already matched by the AWS/Bedrock prefix; the fix
        must not have displaced it."""
        alarm = _plain("AWS/Bedrock-AgentCore", "ActiveSessionCount")
        assert is_ai_alarm(alarm) is True
        assert is_agentcore_alarm(alarm) is True

    def test_the_match_is_exact_and_cannot_grow(self):
        """An EXACT match, not a prefix, so it cannot creep onto unrelated namespaces."""
        for near_miss in (
            "bedrock-agentcore-custom",
            "bedrock-agentcore/extra",
            "mycompany-bedrock-agentcore",
            "Bedrock-AgentCore",
            "BEDROCK-AGENTCORE",
        ):
            assert is_ai_namespace(near_miss) is False, near_miss
            assert is_agentcore_alarm(_plain(near_miss)) is False, near_miss


class TestTheNarrowingInvariant:
    """Every AgentCore alarm must also be an AI alarm.

    The module states this as a property ("strictly narrower than `is_ai_alarm`"), and the
    HKMA-R-4.2 ladder is built on it: the agentic count can never exceed the AI count. With
    two independent membership mechanisms now - a prefix tuple and an exact-match set - the
    two could drift apart, so this is asserted rather than reasoned about.
    """

    @pytest.mark.parametrize("namespace", [
        "AWS/Bedrock",
        "AWS/Bedrock-AgentCore",
        "AWS/Bedrock/Guardrails",
        "bedrock-agentcore",
        "AWS/SageMaker",
        "AVA/LLMQuality",
        "AVA/Gateway",
        "AWS/EC2",
        "AWS/RDS",
        "CWAgent",
        "custom/whatever",
    ])
    def test_agentcore_implies_ai(self, namespace):
        alarm = _plain(namespace)
        if is_agentcore_alarm(alarm):
            assert is_ai_alarm(alarm), (
                f"{namespace} counts as agentic but not as AI - the agentic count can now "
                f"exceed the AI count, which the R.4.2 ladder assumes impossible"
            )

    def test_consumption_implies_ai_unless_it_is_billing(self):
        """The one documented exception: AWS/Billing is a consumption alarm without being
        an AI alarm, because an account billing alarm catches Denial-of-Wallet regardless
        of namespace."""
        billing = _plain("AWS/Billing", "EstimatedCharges")
        assert is_consumption_alarm(billing) is True
        assert is_ai_alarm(billing) is False

        for namespace in ("AWS/Bedrock", "bedrock-agentcore", "AVA/Gateway"):
            alarm = _plain(namespace, "TokenCount")
            if is_consumption_alarm(alarm):
                assert is_ai_alarm(alarm)


class TestConsumptionPredicate:
    """The Denial-of-Wallet half of AIR-DET-009, which an existence check cannot express."""

    @pytest.mark.parametrize("metric", [
        "InputTokenCount", "OutputTokenCount", "gen_ai.client.token.usage",
        "TotalCost", "EstimatedCharges", "DailySpend", "token_usage",
    ])
    def test_token_cost_charge_and_spend_metrics_count(self, metric):
        assert is_consumption_alarm(_plain("AWS/Bedrock", metric)) is True

    @pytest.mark.parametrize("metric", [
        "Invocations", "InvocationLatency", "ActiveSessionCount",
        "strands.tool.call_count", "DiskSpaceUtilization", "CPUUtilization",
    ])
    def test_non_consumption_metrics_do_not_count(self, metric):
        """`DiskSpaceUtilization` is named in the module docstring as the case the raw
        alarm-existence check could not tell apart from a real spend alarm."""
        assert is_consumption_alarm(_plain("AWS/Bedrock", metric)) is False

    def test_a_non_ai_namespace_is_not_a_consumption_alarm_however_named(self):
        """An RDS alarm with "cost" in the metric name must not become AI spend evidence."""
        assert is_consumption_alarm(_plain("AWS/RDS", "TokenCost")) is False

    def test_the_match_is_case_insensitive_on_the_metric_name(self):
        for metric in ("TOKENCOUNT", "tokencount", "TokenCount"):
            assert is_consumption_alarm(_plain("AWS/Bedrock", metric)) is True

    def test_a_metric_math_consumption_alarm_is_recognised(self):
        """Spend alarms are frequently metric-math (sum of input and output tokens), which
        is exactly the shape a top-level-only read would miss."""
        alarm = _math(("AWS/Bedrock", "InputTokenCount"), ("AWS/Bedrock", "OutputTokenCount"))
        assert is_consumption_alarm(alarm) is True

    def test_the_word_list_is_the_one_the_predicate_uses(self):
        """Guards the constant against drifting away from the behaviour it names."""
        for word in CONSUMPTION_METRIC_WORDS:
            assert is_consumption_alarm(_plain("AWS/Bedrock", f"My{word.title()}Metric")) is True


class TestNonAiAlarmsStayOut:
    """The original defect was counting everything. These must never classify as AI."""

    @pytest.mark.parametrize("namespace", [
        "AWS/EC2", "AWS/RDS", "AWS/Lambda", "AWS/S3", "AWS/DynamoDB",
        "CWAgent", "AWS/ApplicationELB", "AWS/Billing", "",
    ])
    def test_unrelated_namespaces_are_not_ai_alarms(self, namespace):
        assert is_ai_alarm(_plain(namespace)) is False
        assert is_agentcore_alarm(_plain(namespace)) is False

    def test_an_alarm_with_no_namespace_at_all_is_not_an_ai_alarm(self):
        """76 alarms on the reference account and zero watch an AI namespace, so the
        all-false path is the common one and must not throw."""
        assert is_ai_alarm({}) is False
        assert is_agentcore_alarm({}) is False
        assert is_consumption_alarm({}) is False

    def test_the_agentcore_prefix_constant_is_still_an_ai_prefix(self):
        """The platform namespace must remain reachable through the AI prefix tuple, which
        is what makes the prefix half of the narrowing invariant hold."""
        assert is_ai_namespace(AGENTCORE_ALARM_NAMESPACE_PREFIX)

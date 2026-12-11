"""Ceiling alarm specs: what CloudWatch can actually watch, and what each alarm cannot say.

THE CONSTRAINT THIS MODULE IS SHAPED BY, measured rather than assumed: no CloudWatch metric
joins an agent dimension to token counts. Tokens come per MODEL
(`gen_ai.request.model`, `ModelId`); the only per-agent dimension available is `Name` on
`AWS/Bedrock-AgentCore/Invocations`, which counts CALLS. So a per-agent token alarm cannot
be built, and the tests assert that the module does not pretend otherwise.

Everything here is pure data, so these are real assertions about behaviour rather than
mock choreography.
"""

from __future__ import annotations

import pytest

from core.ai_alarm_scope import is_agentcore_alarm, is_ai_alarm, is_consumption_alarm
from core.ceiling_alarms import (
    ALARM_NAME_PREFIX,
    AlarmBand,
    AlarmKind,
    agent_invocation_alarm_specs,
    diff_against_existing,
    is_ava_govern_alarm,
    quota_pressure_alarm_specs,
    token_alarm_specs,
)

NOVA = "us.amazon.nova-pro-v1:0"
AGENT = "ava_strands_eval::DEFAULT"


class TestGraduatedBands:
    """Two alarms per subject, so there is somewhere to act BEFORE the ceiling."""

    def test_token_specs_come_in_warn_and_critical(self):
        specs = token_alarm_specs(NOVA, 100_000)
        assert {s.band for s in specs} == {AlarmBand.WARN, AlarmBand.CRITICAL}
        by_band = {s.band: s for s in specs}
        assert by_band[AlarmBand.WARN].threshold == pytest.approx(80_000)
        assert by_band[AlarmBand.CRITICAL].threshold == pytest.approx(95_000)

    def test_warn_fires_before_critical(self):
        """The whole point of grading. If these ever invert, the early signal is the late one."""
        by_band = {s.band: s for s in token_alarm_specs(NOVA, 100_000)}
        assert by_band[AlarmBand.WARN].threshold < by_band[AlarmBand.CRITICAL].threshold

    def test_every_kind_is_graded_the_same_way(self):
        for specs in (
            token_alarm_specs(NOVA, 1000),
            agent_invocation_alarm_specs(AGENT, 1000),
            quota_pressure_alarm_specs(NOVA, 1000),
        ):
            assert {s.band for s in specs} == {AlarmBand.WARN, AlarmBand.CRITICAL}
            thresholds = sorted(s.threshold for s in specs)
            assert thresholds == [800, 950]


class TestTheAlarmsCountAsEvidence:
    """These specs exist to close a measured gap: ZERO of the account's 76 alarms watch an
    AI/agent namespace. An alarm that does not classify is an alarm that buys nothing."""

    def test_a_token_alarm_is_an_ai_consumption_alarm(self):
        """Satisfies the Denial-of-Wallet half of AIR-DET-009."""
        spec = token_alarm_specs(NOVA, 1000)[0]
        alarm = {"Namespace": spec.namespace, "MetricName": spec.metric_name}
        assert is_ai_alarm(alarm) is True
        assert is_consumption_alarm(alarm) is True

    def test_a_token_alarm_is_also_agentic(self):
        """It lives in `bedrock-agentcore`, the namespace the agents publish to."""
        spec = token_alarm_specs(NOVA, 1000)[0]
        assert is_agentcore_alarm({"Namespace": spec.namespace, "MetricName": spec.metric_name}) is True

    def test_an_agent_invocation_alarm_is_agentic_monitoring(self):
        """What HKMA-R-4.2 asks for and what nothing on this account currently provides."""
        spec = agent_invocation_alarm_specs(AGENT, 1000)[0]
        alarm = {"Namespace": spec.namespace, "MetricName": spec.metric_name}
        assert is_ai_alarm(alarm) is True
        assert is_agentcore_alarm(alarm) is True
        # A call count is not spend, and must not be offered as spend evidence.
        assert is_consumption_alarm(alarm) is False


class TestTheLimitsAreCarriedNotHidden:
    def test_a_token_alarm_states_that_it_cannot_name_an_agent(self):
        spec = token_alarm_specs(NOVA, 1000)[0]
        assert spec.subject == NOVA
        assert "not per agent" in spec.limitation
        assert "token-ceilings" in spec.limitation      # points at where attribution lives

    def test_an_invocation_alarm_states_that_it_is_not_a_budget(self):
        spec = agent_invocation_alarm_specs(AGENT, 1000)[0]
        assert "CALL COUNT, not spend" in spec.limitation

    def test_every_quota_spec_repeats_the_approximate_caveat(self):
        """AWS documents the metric as unsuitable for quota planning alone. Repeated on each
        spec rather than documented once where a reader will not be."""
        for spec in quota_pressure_alarm_specs(NOVA, 10_000):
            assert "APPROXIMATE" in spec.limitation
            assert "APPROXIMATE" in spec.description

    def test_every_spec_carries_a_non_empty_limitation(self):
        for specs in (
            token_alarm_specs(NOVA, 1000),
            agent_invocation_alarm_specs(AGENT, 1000),
            quota_pressure_alarm_specs(NOVA, 1000),
        ):
            for spec in specs:
                assert spec.limitation.strip(), f"{spec.name} carries no limitation"


class TestQuotaAlarmsRefuseToInventADenominator:
    def test_no_quota_means_no_specs(self):
        """A fabricated quota would turn an APPROXIMATE metric into a confident percentage -
        two guesses stacked. An empty list is the honest answer."""
        assert quota_pressure_alarm_specs(NOVA, None) == []

    @pytest.mark.parametrize("bad", [0, 0.0, -1, -10_000])
    def test_a_non_positive_quota_is_treated_as_absent(self, bad):
        assert quota_pressure_alarm_specs(NOVA, bad) == []

    def test_a_real_quota_produces_specs(self):
        specs = quota_pressure_alarm_specs(NOVA, 400_000)
        assert len(specs) == 2
        assert all(s.kind is AlarmKind.QUOTA_PRESSURE for s in specs)


class TestNamingIsStableAndOwned:
    def test_every_name_carries_the_ownership_prefix(self):
        for specs in (
            token_alarm_specs(NOVA, 1000),
            agent_invocation_alarm_specs(AGENT, 1000),
            quota_pressure_alarm_specs(NOVA, 1000),
        ):
            for spec in specs:
                assert spec.name.startswith(ALARM_NAME_PREFIX)
                assert is_ava_govern_alarm(spec.name)

    def test_an_operators_own_alarm_is_not_claimed(self):
        """The guard that stops a re-plan overwriting somebody else's alarm."""
        for foreign in ("MyTeamTokenAlarm", "prod-bedrock-spend", "", "ava-govern-lowercase"):
            assert is_ava_govern_alarm(foreign) is False

    def test_names_are_a_stable_function_of_the_subject(self):
        """Idempotence: a re-plan must produce the SAME name or it creates a duplicate."""
        assert [s.name for s in token_alarm_specs(NOVA, 1000)] == [
            s.name for s in token_alarm_specs(NOVA, 999_999)
        ]

    def test_characters_cloudwatch_rejects_are_collapsed(self):
        """Real subjects contain colons, dots and slashes - `us.amazon.nova-pro-v1:0` and a
        full foundation-model ARN - none of which belong in an alarm name."""
        arn = "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0"
        name = token_alarm_specs(arn, 1000)[0].name
        for ch in ":/.":
            assert ch not in name
        assert "--" not in name
        assert name.startswith(ALARM_NAME_PREFIX)

    def test_distinct_subjects_get_distinct_names(self):
        a = token_alarm_specs("us.amazon.nova-pro-v1:0", 1000)[0].name
        b = token_alarm_specs("us.anthropic.claude-sonnet-5", 1000)[0].name
        assert a != b


class TestPutMetricAlarmKwargs:
    def test_the_kwargs_are_what_boto3_takes(self):
        spec = token_alarm_specs(NOVA, 100_000)[0]
        kwargs = spec.to_put_metric_alarm_kwargs()
        for required in ("AlarmName", "Namespace", "MetricName", "Dimensions",
                         "Statistic", "Period", "EvaluationPeriods", "Threshold",
                         "ComparisonOperator"):
            assert required in kwargs
        assert kwargs["Namespace"] == "bedrock-agentcore"
        assert {d["Name"] for d in kwargs["Dimensions"]} == {
            "gen_ai.request.model", "gen_ai.token.type"
        }

    def test_an_alarm_with_no_action_cannot_claim_to_notify(self):
        """An alarm firing into nothing is the shape that makes a control look satisfied
        while no human is told."""
        kwargs = token_alarm_specs(NOVA, 1000)[0].to_put_metric_alarm_kwargs()
        assert kwargs["ActionsEnabled"] is False
        assert "AlarmActions" not in kwargs

    def test_actions_enable_the_alarm(self):
        kwargs = token_alarm_specs(NOVA, 1000)[0].to_put_metric_alarm_kwargs(
            actions=["arn:aws:sns:us-east-1:123456789012:topic"]
        )
        assert kwargs["ActionsEnabled"] is True
        assert len(kwargs["AlarmActions"]) == 1

    def test_missing_data_does_not_breach(self):
        """A metric with no datapoints must not alarm. `InvocationThrottles` has zero series
        on this account, so an alarm there would otherwise fire on silence."""
        assert token_alarm_specs(NOVA, 1000)[0].to_put_metric_alarm_kwargs()["TreatMissingData"] == "notBreaching"

    def test_a_metric_with_no_series_is_flagged_rather_than_refused(self):
        spec = token_alarm_specs(NOVA, 1000, has_data=False)[0]
        assert spec.metric_has_no_data is True
        # Still a usable spec: a tripwire on a metric that has never fired is still a tripwire.
        assert spec.to_put_metric_alarm_kwargs()["Threshold"] == pytest.approx(800)


class TestTheAgentDimensionShape:
    def test_the_name_dimension_value_is_passed_through_verbatim(self):
        """CloudWatch matches dimension values EXACTLY, so trimming the `::DEFAULT` suffix
        would silently match no series at all."""
        spec = agent_invocation_alarm_specs(AGENT, 1000)[0]
        assert {"Name": "Name", "Value": "ava_strands_eval::DEFAULT"} in spec.dimensions

    def test_the_double_publication_trap_is_documented_on_the_spec(self):
        """The namespace publishes each metric under two dimension shapes and CloudWatch
        requires an alarm to name a full set, so a one-dimension alarm may match neither."""
        spec = agent_invocation_alarm_specs(AGENT, 1000)[0]
        assert "two dimension shapes" in spec.limitation


class TestDiffAgainstExisting:
    """A dry run has to distinguish additive from destructive."""

    def _existing(self, spec, **overrides):
        base = {
            "AlarmName": spec.name,
            "Threshold": spec.threshold,
            "ComparisonOperator": spec.comparison,
            "Period": spec.period_seconds,
        }
        base.update(overrides)
        return {spec.name: base}

    def test_a_missing_alarm_is_a_create(self):
        specs = token_alarm_specs(NOVA, 1000)
        plan = diff_against_existing(specs, {})
        assert len(plan.to_create) == 2
        assert plan.to_update == []
        assert plan.changes == 2

    def test_an_identical_alarm_is_unchanged(self):
        spec = token_alarm_specs(NOVA, 1000)[0]
        plan = diff_against_existing([spec], self._existing(spec))
        assert plan.unchanged == [spec.name]
        assert plan.changes == 0

    @pytest.mark.parametrize("field,value", [
        ("Threshold", 12345.0),
        ("ComparisonOperator", "LessThanThreshold"),
        ("Period", 60),
    ])
    def test_any_of_the_three_firing_properties_changing_is_an_update(self, field, value):
        """Threshold, comparison and period all change WHEN an alarm fires, so none of
        them may be treated as cosmetic."""
        spec = token_alarm_specs(NOVA, 1000)[0]
        plan = diff_against_existing([spec], self._existing(spec, **{field: value}))
        assert plan.to_update == [spec]
        assert plan.unchanged == []

    def test_creates_and_updates_are_kept_apart(self):
        """Different risks: a create is additive, an update changes a threshold somebody may
        rely on. Merging them hides the second."""
        specs = token_alarm_specs(NOVA, 1000)
        existing = self._existing(specs[0], Threshold=1.0)
        plan = diff_against_existing(specs, existing)
        assert plan.to_update == [specs[0]]
        assert plan.to_create == [specs[1]]

    def test_an_ava_alarm_not_in_the_plan_is_named_as_orphaned(self):
        spec = token_alarm_specs(NOVA, 1000)[0]
        existing = {"AVA-Govern-tokens-gone-warn": {"AlarmName": "AVA-Govern-tokens-gone-warn"}}
        plan = diff_against_existing([spec], existing)
        assert plan.orphaned == ["AVA-Govern-tokens-gone-warn"]
        # Named, never auto-deleted: the plan reports it and stops there.
        assert spec.name in {s.name for s in plan.to_create}

    def test_a_foreign_alarm_is_never_orphaned_or_touched(self):
        """An operator's own alarm must not appear in a plan at all."""
        spec = token_alarm_specs(NOVA, 1000)[0]
        plan = diff_against_existing([spec], {"prod-team-alarm": {"AlarmName": "prod-team-alarm"}})
        assert plan.orphaned == []
        assert all(s.name != "prod-team-alarm" for s in plan.to_create + plan.to_update)

    def test_an_empty_spec_list_proposes_nothing(self):
        plan = diff_against_existing([], {"prod-team-alarm": {}})
        assert plan.changes == 0
        assert plan.orphaned == []

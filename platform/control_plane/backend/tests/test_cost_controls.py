"""Cost controls: the two primitives the `cost` module reads and cannot create.

CONTEXT MEASURED 2026-10-30. All 30 `/govern/cost/*` endpoints are GET. The reads are
good - `budgets` already joins actual against limit, `dashboard-summary` already counts
budgets over 80% and 100% - so the gap is actions, not data. Meanwhile the account is
live-breaching: $7,389.70 actual against $6,500 of limits, and its only anomaly monitor is
DIMENSIONAL on SERVICE, watching everything equally.

THE DISTINCTION EVERY TEST HERE PROTECTS: a budget ALERTS, it does not CAP. The cap is a
separate budget ACTION that can attach a deny policy, and this planner deliberately does
not create one. A surface that calls a budget a spend cap is promising enforcement that
does not exist.
"""

from __future__ import annotations

import pytest

from core.cost_controls import (
    CONTROL_NAME_PREFIX,
    NOTIFICATION_THRESHOLDS,
    SERVICE_SCOPED_MONITOR_IMPOSSIBLE,
    AnomalyMonitorSpec,
    CostControlPlan,
    ai_anomaly_monitor_spec,
    ai_spend_budget_spec,
    is_ava_control,
    tag_scoped_is_possible,
)

AI_SERVICES = ["Amazon Bedrock", "Amazon SageMaker"]
ACCOUNT = "123456789012"


class TestABudgetAlertsAndDoesNotCap:
    """The promise a cost surface must not make."""

    def test_every_budget_spec_says_it_only_alerts(self):
        spec = ai_spend_budget_spec(1500, service_values=AI_SERVICES)
        assert "ALERTS ONLY" in spec.enforcement
        assert "does not cap" in spec.enforcement
        assert "BUDGET ACTION" in spec.enforcement

    def test_no_service_scoped_monitor_is_offered_and_the_reason_is_verbatim(self):
        """FOUND BY APPLYING. AWS rejects a CUSTOM monitor naming a SERVICE dimension with
        "Dimension not valid; must be scoped to 'LINKED_ACCOUNT'", and a DIMENSIONAL
        monitor takes a dimension KIND rather than values - so no shape of anomaly monitor
        watches only the AI services. The function stays and returns None so the reason has
        somewhere to live; deleting it would invite the same failed attempt."""
        assert ai_anomaly_monitor_spec(AI_SERVICES) is None
        assert "LINKED_ACCOUNT" in SERVICE_SCOPED_MONITOR_IMPOSSIBLE
        assert "Dimension not valid" in SERVICE_SCOPED_MONITOR_IMPOSSIBLE
        # And it must say the existing DIMENSIONAL monitor already covers Bedrock, or a
        # reader concludes there is no anomaly detection at all.
        assert "Default-Services-Monitor" in SERVICE_SCOPED_MONITOR_IMPOSSIBLE


class TestNoLimitIsInvented:
    def test_no_limit_means_no_budget(self):
        """The right number depends on what the organisation agreed to spend. A budget at
        a figure nobody chose produces notifications nobody trusts."""
        assert ai_spend_budget_spec(None, service_values=AI_SERVICES) is None

    @pytest.mark.parametrize("bad", [0, 0.0, -1, -5000])
    def test_a_non_positive_limit_is_treated_as_absent(self, bad):
        assert ai_spend_budget_spec(bad, service_values=AI_SERVICES) is None

    def test_a_real_limit_produces_a_spec(self):
        spec = ai_spend_budget_spec(1500, service_values=AI_SERVICES)
        assert spec is not None
        assert spec.limit_usd == 1500.0


class TestGraduatedNotifications:
    def test_three_thresholds_not_one(self):
        """A single notification at 100% arrives when the money is already spent."""
        spec = ai_spend_budget_spec(1500, service_values=AI_SERVICES)
        assert spec.notification_thresholds == NOTIFICATION_THRESHOLDS
        assert len(NOTIFICATION_THRESHOLDS) == 3
        assert sorted(NOTIFICATION_THRESHOLDS) == list(NOTIFICATION_THRESHOLDS)

    def test_the_sub_100_thresholds_watch_ACTUAL_and_100_watches_FORECAST(self):
        """Forecast at 100% warns before the limit is hit; actual below it reports what has
        really been spent. Using forecast for every threshold would cry wolf, and actual
        for all of them would only ever be retrospective."""
        spec = ai_spend_budget_spec(1500, service_values=AI_SERVICES,
                                    subscriber_emails=["ops@example.com"])
        kwargs = spec.to_create_kwargs(ACCOUNT)
        by_threshold = {
            n["Notification"]["Threshold"]: n["Notification"]["NotificationType"]
            for n in kwargs["NotificationsWithSubscribers"]
        }
        assert by_threshold[80.0] == "ACTUAL"
        assert by_threshold[95.0] == "ACTUAL"
        assert by_threshold[100.0] == "FORECASTED"


class TestABudgetWithNoSubscriberNotifiesNobody:
    def test_no_subscriber_means_no_notification_block(self):
        """Same failure the alarm planner guards with ActionsEnabled=false: a threshold
        that fires into nothing makes a control look satisfied while no human is told."""
        spec = ai_spend_budget_spec(1500, service_values=AI_SERVICES, subscriber_emails=[])
        kwargs = spec.to_create_kwargs(ACCOUNT)
        assert "NotificationsWithSubscribers" not in kwargs

    def test_a_subscriber_produces_one_block_per_threshold(self):
        spec = ai_spend_budget_spec(1500, service_values=AI_SERVICES,
                                    subscriber_emails=["a@example.com", "b@example.com"])
        kwargs = spec.to_create_kwargs(ACCOUNT)
        blocks = kwargs["NotificationsWithSubscribers"]
        assert len(blocks) == len(NOTIFICATION_THRESHOLDS)
        for block in blocks:
            assert len(block["Subscribers"]) == 2


class TestBudgetCreateKwargs:
    def test_the_kwargs_are_what_boto3_takes(self):
        spec = ai_spend_budget_spec(1500, service_values=AI_SERVICES)
        kwargs = spec.to_create_kwargs(ACCOUNT)
        assert kwargs["AccountId"] == ACCOUNT
        budget = kwargs["Budget"]
        assert budget["BudgetType"] == "COST"
        assert budget["TimeUnit"] == "MONTHLY"
        # The API takes the amount as a STRING, not a float.
        assert budget["BudgetLimit"] == {"Amount": "1500.0", "Unit": "USD"}

    def test_the_service_filter_is_applied(self):
        spec = ai_spend_budget_spec(1500, service_values=AI_SERVICES)
        assert spec.to_create_kwargs(ACCOUNT)["Budget"]["CostFilters"] == {
            "Service": AI_SERVICES
        }

    def test_an_unfiltered_budget_omits_CostFilters_rather_than_sending_an_empty_one(self):
        """An empty filter is not the same as no filter, and an account-wide budget must be
        the explicit result of passing no services."""
        spec = ai_spend_budget_spec(1500, service_values=[])
        assert "CostFilters" not in spec.to_create_kwargs(ACCOUNT)["Budget"]
        assert spec.cost_filters == {}


class TestAnomalyMonitorShape:
    def test_the_custom_shape_is_still_correct_if_ever_constructed_directly(self):
        """`AnomalyMonitorSpec` is public. The shape must stay right even though the
        planner no longer produces one: a CUSTOM monitor carries a specification and must
        NOT also carry MonitorDimension, because sending both is rejected."""
        spec = AnomalyMonitorSpec(
            name=f"{CONTROL_NAME_PREFIX}custom", monitor_type="CUSTOM",
            service_values=AI_SERVICES,
        )
        monitor = spec.to_create_kwargs()["AnomalyMonitor"]
        assert monitor["MonitorType"] == "CUSTOM"
        assert monitor["MonitorSpecification"]["Dimensions"]["Values"] == AI_SERVICES
        assert "MonitorDimension" not in monitor

    def test_no_monitor_is_produced_whatever_the_services(self):
        for services in ([], AI_SERVICES, ["Amazon Bedrock"]):
            assert ai_anomaly_monitor_spec(services) is None

    def test_a_dimensional_monitor_carries_a_dimension_and_no_specification(self):
        """The mirror shape. `AnomalyMonitorSpec` is public, so a caller can construct a
        DIMENSIONAL one directly - and the API rejects a monitor carrying both a dimension
        and a specification, so the two must stay mutually exclusive.

        `ai_anomaly_monitor_spec` never produces this, which is why coverage found the
        branch unexercised: it always builds CUSTOM, precisely so it does not duplicate the
        DIMENSIONAL monitor already on the account.
        """
        spec = AnomalyMonitorSpec(
            name=f"{CONTROL_NAME_PREFIX}dimensional", monitor_type="DIMENSIONAL",
            service_values=[],
        )
        monitor = spec.to_create_kwargs()["AnomalyMonitor"]
        assert monitor["MonitorDimension"] == "SERVICE"
        assert "MonitorSpecification" not in monitor


class TestThePlanCountsOnlyCreations:
    def test_changes_counts_creations_and_ignores_the_rest(self):
        """`existing`, `skipped` and `foreign` are reported for a reader, not acted on, so
        none of them may inflate the count a confirmation prompt shows."""
        plan = CostControlPlan()
        assert plan.changes == 0

        plan.existing.append("AVA-Govern-ai-spend-monthly")
        plan.skipped.append("per-agent budget (spend untaggable)")
        plan.foreign.append("Bedrock")
        assert plan.changes == 0, "only to_create may count as a change"

        plan.to_create.append(object())
        assert plan.changes == 1


class TestOwnershipKeepsThePlanOffExistingControls:
    def test_the_prefix_marks_ownership(self):
        assert ai_spend_budget_spec(1500, service_values=AI_SERVICES).name.startswith(
            CONTROL_NAME_PREFIX
        )

    def test_the_two_budgets_already_on_this_account_are_not_claimed(self):
        """Measured names. Neither carries the prefix, so neither can be offered for
        update or reported as orphaned."""
        for existing in ("Bedrock", "Demo-Monthly-Cost-Budget", "Default-Services-Monitor"):
            assert is_ava_control(existing) is False

    def test_an_ava_control_is_recognised(self):
        assert is_ava_control(f"{CONTROL_NAME_PREFIX}ai-spend-monthly") is True

    def test_names_are_stable_across_replans(self):
        """Idempotence: a differing limit must not produce a second budget."""
        assert ai_spend_budget_spec(1500, service_values=AI_SERVICES).name == \
               ai_spend_budget_spec(99999, service_values=AI_SERVICES).name


class TestThePerAgentBudgetDependency:
    """The dependency that would otherwise be discovered as a budget matching $0.00."""

    def test_a_per_agent_budget_is_blocked_while_spend_is_untaggable(self):
        possible, reason = tag_scoped_is_possible(False)
        assert possible is False
        assert "match nothing" in reason
        # The consequence, which is worse than the gap: it would look like compliance.
        assert "comfortably under budget" in reason
        assert "inference profile" in reason

    def test_it_becomes_possible_once_spend_is_taggable(self):
        possible, reason = tag_scoped_is_possible(True)
        assert possible is True
        assert "would include the right spend" in reason

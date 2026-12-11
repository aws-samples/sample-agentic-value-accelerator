"""cost_controls — the two cost governance primitives AVA reads and cannot create.

WHAT THE `cost` MODULE ALREADY DOES WELL, so this does not duplicate it. Measured
2026-10-30: all 30 `/govern/cost/*` endpoints are GET, and the reads are thorough and
honest - `budgets` already joins actual against limit and returns `pct_used`,
`dashboard-summary` already reports `budgets_over_80_pct` and `budgets_over_100_pct`, and
the frontend renders them. The gap is not shallow data. The gap is that **nothing can
act**: 30 endpoints, zero actions.

WHAT THE ACCOUNT LOOKS LIKE, measured, and it is why this matters:

    Demo-M-C-B   limit $5,000   actual $6,150.77   forecast $6,430.36   BREACHED
    Bedrock      limit $1,500   actual $1,238.93   forecast $1,314.40   83%, fc 88%
    TOTAL        limit $6,500   actual $7,389.70                        $889.70 OVER
    anomaly monitors: 1 (DIMENSIONAL on SERVICE) - nothing scoped to AI spend
    anomalies in 30d: 14

So a live breach is visible and un-actionable, and the only anomaly monitor watches every
service equally rather than the AI spend that is growing.

THE TWO PRIMITIVES, and the sharp difference between them:

  BUDGET            A notification threshold. It does NOT cap spend by itself - it emails
                    when a figure is crossed. The guidance names AWS Budgets as the
                    "coarse" enforcement path precisely because the enforcement is the
                    separate BUDGET ACTION, not the budget.
  ANOMALY MONITOR   Detection, not enforcement. It separates healthy growth from a spike,
                    which a static threshold cannot - a budget at 80% says nothing about
                    whether the rise is a 10x incident or a planned rollout.

BUDGET ACTIONS ARE DELIBERATELY NOT BUILT HERE. `CreateBudgetAction` requires an
`ExecutionRoleArn` and can attach a DENY policy to an IAM principal - it is the only true
spend cap available, and it is also the only thing in this area that can take production
down. It needs its own authorisation conversation, its own approval model and its own
blast-radius analysis, none of which belongs in a planner. The `enforcement` field on
every spec below says plainly that a budget alerts and does not cap.

THE DEPENDENCY WORTH KNOWING. A budget scoped to the `agent` tag cannot work until the
tag exists on something, and Bedrock spend carries no tags today - see
`core/cost_attribution_readiness.py`. So a per-agent budget is blocked behind the
inference-profile work, and `tag_scoped_is_possible` reports that rather than silently
producing a filter that matches nothing.

NOTHING HERE TALKS TO AWS.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional

#: Prefix on every control this module proposes, so a re-plan never claims one an
#: operator made by hand. The two budgets already on this account (`Bedrock`,
#: `Demo-Monthly-Cost-Budget`) carry no such prefix and are therefore never touched.
CONTROL_NAME_PREFIX = "AVA-Govern-"

#: Graduated notification thresholds, as percentages of the limit. Three rather than one,
#: for the same reason the ceiling alarms are graduated: a single notification at 100%
#: arrives when the money is already spent.
NOTIFICATION_THRESHOLDS = (80.0, 95.0, 100.0)


class ControlKind(str, Enum):
    BUDGET = "budget"
    ANOMALY_MONITOR = "anomaly_monitor"


@dataclass(frozen=True)
class BudgetSpec:
    """One proposed AWS Budget. A NOTIFICATION threshold, not a cap."""

    name: str
    limit_usd: float
    time_unit: str
    #: Cost-category / tag filters. Empty means account-wide, which is stated rather than
    #: implied: an unfiltered budget silently includes every service.
    cost_filters: Dict[str, List[str]]
    notification_thresholds: tuple
    subscriber_emails: List[str]
    enforcement: str = (
        "ALERTS ONLY. A budget does not cap spend - it notifies when a threshold is "
        "crossed. The cap is a separate BUDGET ACTION, which can attach a deny policy and "
        "is deliberately not created by this planner."
    )
    kind: ControlKind = ControlKind.BUDGET

    def to_create_kwargs(self, account_id: str) -> dict:
        """Exactly the kwargs `budgets.create_budget` takes.

        `NotificationsWithSubscribers` is only included when there is at least one
        subscriber: a budget with notifications and no subscriber notifies nobody, which is
        the same failure the alarm planner guards with `ActionsEnabled=false`.
        """
        budget = {
            "BudgetName": self.name,
            "BudgetLimit": {"Amount": str(self.limit_usd), "Unit": "USD"},
            "TimeUnit": self.time_unit,
            "BudgetType": "COST",
        }
        if self.cost_filters:
            budget["CostFilters"] = {k: list(v) for k, v in self.cost_filters.items()}
        kwargs: dict = {"AccountId": account_id, "Budget": budget}
        if self.subscriber_emails:
            kwargs["NotificationsWithSubscribers"] = [
                {
                    "Notification": {
                        "NotificationType": "ACTUAL" if threshold < 100 else "FORECASTED",
                        "ComparisonOperator": "GREATER_THAN",
                        "Threshold": threshold,
                        "ThresholdType": "PERCENTAGE",
                    },
                    "Subscribers": [
                        {"SubscriptionType": "EMAIL", "Address": email}
                        for email in self.subscriber_emails
                    ],
                }
                for threshold in self.notification_thresholds
            ]
        return kwargs


@dataclass(frozen=True)
class AnomalyMonitorSpec:
    """One proposed cost anomaly monitor. Detection, never enforcement."""

    name: str
    monitor_type: str
    #: For a CUSTOM monitor, the expression naming the services to watch.
    service_values: List[str]
    enforcement: str = (
        "DETECTS ONLY. An anomaly monitor cannot stop spend; it distinguishes a spike from "
        "healthy growth, which a static budget threshold cannot."
    )
    kind: ControlKind = ControlKind.ANOMALY_MONITOR

    def to_create_kwargs(self) -> dict:
        """Kwargs for `ce.create_anomaly_monitor`.

        A CUSTOM monitor needs a `MonitorSpecification`; a DIMENSIONAL one must NOT carry
        one, and sending both is rejected. The account's existing monitor is DIMENSIONAL on
        SERVICE - watching everything equally - which is why a CUSTOM monitor scoped to the
        AI services is worth adding rather than duplicating.
        """
        monitor: dict = {"MonitorName": self.name, "MonitorType": self.monitor_type}
        if self.monitor_type == "CUSTOM":
            monitor["MonitorSpecification"] = {
                "Dimensions": {
                    "Key": "SERVICE",
                    "Values": list(self.service_values),
                    "MatchOptions": ["EQUALS"],
                }
            }
        else:
            monitor["MonitorDimension"] = "SERVICE"
        return {"AnomalyMonitor": monitor}


def is_ava_control(name: Optional[str]) -> bool:
    """Whether this module proposed the control, by name.

    The guard that keeps a plan off the two budgets already on this account. Neither
    carries the prefix, so neither is ever offered for update or named as orphaned.
    """
    return bool(name) and name.startswith(CONTROL_NAME_PREFIX)


def ai_spend_budget_spec(
    limit_usd: Optional[float],
    *,
    service_values: List[str],
    subscriber_emails: Optional[List[str]] = None,
    time_unit: str = "MONTHLY",
) -> Optional[BudgetSpec]:
    """A budget scoped to the AI services, or None when no limit was configured.

    Returns None rather than inventing a limit. There is no sensible default: the right
    number depends on what the organisation has agreed to spend, and a budget at a figure
    nobody chose produces notifications nobody trusts - the same reasoning as the token
    ceilings, where an unconfigured subject reports `unconfigured` rather than a guess.

    Scoped by SERVICE rather than by the `agent` tag, deliberately: Bedrock spend carries
    no resource tags, so a tag-scoped filter would match nothing today. See
    `tag_scoped_is_possible`.
    """
    if limit_usd is None or limit_usd <= 0:
        return None
    return BudgetSpec(
        name=f"{CONTROL_NAME_PREFIX}ai-spend-{time_unit.lower()}",
        limit_usd=float(limit_usd),
        time_unit=time_unit,
        cost_filters={"Service": list(service_values)} if service_values else {},
        notification_thresholds=NOTIFICATION_THRESHOLDS,
        subscriber_emails=list(subscriber_emails or []),
    )


#: Why no service-scoped anomaly monitor is offered. Measured by attempting it.
SERVICE_SCOPED_MONITOR_IMPOSSIBLE = (
    "A service-scoped cost anomaly monitor cannot be created. AWS rejects a CUSTOM "
    "monitor whose MonitorSpecification names a SERVICE dimension with "
    "\"Dimension not valid; must be scoped to 'LINKED_ACCOUNT'\" - a CUSTOM monitor may "
    "only be scoped to a linked account, and a DIMENSIONAL monitor takes a dimension KIND "
    "rather than specific values. So anomaly detection on AI spend specifically is not "
    "available from Cost Explorer at all. A DIMENSIONAL monitor on SERVICE does cover "
    "Bedrock, because it watches every service dimension including it - and this account "
    "already has one (`Default-Services-Monitor`), so there is nothing useful to add."
)


def ai_anomaly_monitor_spec(service_values: List[str]) -> Optional[AnomalyMonitorSpec]:
    """Always None. Kept as a function so the REASON has somewhere to live.

    FOUND BY APPLYING, not by reading docs. The first version built a CUSTOM monitor with
    a SERVICE dimension; AWS rejected every attempt with "Dimension not valid; must be
    scoped to 'LINKED_ACCOUNT'". A CUSTOM monitor can only be scoped to a linked account,
    and a DIMENSIONAL monitor takes a dimension KIND, not a list of values - so there is
    no shape of anomaly monitor that watches only the AI services.

    Returning None rather than deleting the function on purpose: a future reader will
    reasonably ask "why is there no anomaly monitor here", and
    `SERVICE_SCOPED_MONITOR_IMPOSSIBLE` answers it with the verbatim API error. Deleting
    the function would leave that question open and invite the same failed attempt.

    `service_values` is retained in the signature for the same reason - it documents what
    was attempted.
    """
    return None


def tag_scoped_is_possible(bedrock_spend_is_taggable: bool) -> tuple:
    """Whether a PER-AGENT budget can be built at all, and why not when it cannot.

    The dependency that would otherwise be discovered as a budget matching $0.00. Bedrock
    spend carries no resource tags, so a budget filtered on the `agent` tag would include
    nothing - it would look like an agent under budget rather than an unattributable one.
    """
    if bedrock_spend_is_taggable:
        return True, (
            "Bedrock spend is tag-attributable, so a per-agent budget scoped to the "
            "`agent` tag would include the right spend."
        )
    return False, (
        "A per-agent budget is NOT possible yet: Bedrock spend carries no resource tags, "
        "so a budget filtered on `agent` would match nothing and render an unattributable "
        "agent as one comfortably under budget. This is blocked behind the application "
        "inference profile work - see /govern/agentcore/attribution-readiness."
    )


@dataclass
class CostControlPlan:
    """What a run WOULD do. No delete path: a budget may be the only record of an agreed
    limit, and an anomaly monitor's history is not rebuildable."""

    to_create: List[object] = field(default_factory=list)
    existing: List[str] = field(default_factory=list)
    #: Controls that could not be planned, each naming what is missing.
    skipped: List[str] = field(default_factory=list)
    #: Budgets and monitors already on the account that AVA does NOT own. Reported so a
    #: reader can see what else is watching, never touched.
    foreign: List[str] = field(default_factory=list)

    @property
    def changes(self) -> int:
        return len(self.to_create)

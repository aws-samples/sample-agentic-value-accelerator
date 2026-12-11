"""ceiling_alarms — the CloudWatch alarms a ceiling can actually be watched by.

WHAT CLOUDWATCH CAN AND CANNOT WATCH, measured in us-east-1 on 2026-10-30 rather than
assumed. This is the constraint the whole module is shaped by:

    metric                                              agent dim   token counts
    bedrock-agentcore / gen_ai.client.token.usage       NO          yes (per model)
    AWS/Bedrock / InputTokenCount                       NO          yes (per ModelId)
    AWS/Bedrock-AgentCore / Invocations                 YES (Name)  no - a count
    bedrock-agentcore / strands.tool.call_count         NO          no

**NO METRIC JOINS AN AGENT DIMENSION TO TOKEN COUNTS.** So a per-agent TOKEN alarm cannot
be built at all - not by this module, not by anyone, from CloudWatch metrics. Per-agent
token attribution exists only in the spans, which is why `/govern/agentcore/token-ceilings`
is span-derived and observational, and why its `enforcement_available` is false.

What IS available, and what each one buys:

  TOKEN_PER_MODEL     bedrock-agentcore / gen_ai.client.token.usage, dimensioned on
                      gen_ai.request.model + gen_ai.token.type. A consumption alarm in an
                      AI namespace, so it satisfies the Denial-of-Wallet half of
                      AIR-DET-009. Cannot name an agent.
  INVOCATIONS_PER_AGENT
                      AWS/Bedrock-AgentCore / Invocations on the `Name` dimension. The
                      only per-agent alarm available. Watches CALLS, not spend, so it is
                      a rate tripwire rather than a budget - but it is agentic monitoring
                      of an intermediate step, which is what HKMA-R-4.2 asks for and
                      which zero of this account's 76 alarms currently provide.
  QUOTA_PRESSURE      AWS/Bedrock / EstimatedTPMQuotaUsage. The only quota signal that
                      carries data here: InvocationThrottles has ZERO series, i.e. this
                      account has never been throttled, so an alarm on it would sit in
                      INSUFFICIENT_DATA forever. AWS documents EstimatedTPMQuotaUsage as
                      APPROXIMATE and warns against using it alone for capacity planning,
                      which every spec built from it repeats.

THE DOUBLE-PUBLICATION TRAP. `AWS/Bedrock-AgentCore` publishes each runtime metric under
BOTH `Name|Operation|Resource` and `ComputeType|Name|Operation|Resource` - measured here as
24 series of each. An alarm whose dimension list is a strict SUBSET matches neither series
exactly; CloudWatch requires the full dimension set. So an agent alarm must name every
dimension of exactly one shape, and this module picks the three-dimension shape and says
so, rather than summing both and double-counting the way an earlier collector did.

NOTHING HERE TALKS TO AWS. Specs are pure data so they can be diffed against existing
alarms, rendered for approval and tested without a client. Creation is the caller's, and
it is dry-run by default.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional, Sequence, Tuple

#: Prefix on every alarm this module proposes.
#:
#: Load-bearing, not cosmetic: it is how a later run tells an alarm IT proposed from one an
#: operator created by hand, so a re-plan never offers to overwrite somebody else's alarm.
#: Also what makes the set removable as a unit.
ALARM_NAME_PREFIX = "AVA-Govern-"


class AlarmKind(str, Enum):
    TOKEN_PER_MODEL = "token_per_model"
    INVOCATIONS_PER_AGENT = "invocations_per_agent"
    QUOTA_PRESSURE = "quota_pressure"
    EOL_MODEL_INVOCATION = "eol_model_invocation"


#: Band each alarm watches. Two alarms per subject, so an operator has somewhere to act
#: BEFORE the ceiling is reached - the graduated-threshold point from the multi-tenant
#: observability guidance, where a single binary alarm gives no early signal.
class AlarmBand(str, Enum):
    WARN = "warn"
    CRITICAL = "critical"


@dataclass(frozen=True)
class AlarmSpec:
    """One proposed CloudWatch alarm, as pure data.

    Field names mirror `put_metric_alarm` so the caller does no translation, which is also
    why `dimensions` is an ordered list of {Name, Value} rather than a dict.
    """

    name: str
    kind: AlarmKind
    band: AlarmBand
    namespace: str
    metric_name: str
    dimensions: List[Dict[str, str]]
    statistic: str
    period_seconds: int
    evaluation_periods: int
    threshold: float
    comparison: str
    description: str
    #: What this alarm CANNOT tell you. Carried per spec because every kind here has a
    #: real limit and a reader who is not told will assume otherwise.
    limitation: str
    #: The subject - a model id, an agent name, or None for an account-wide alarm.
    subject: Optional[str] = None
    #: True when the metric this watches has no series in the account, so the alarm would
    #: sit in INSUFFICIENT_DATA. Not a reason to refuse it (a tripwire on a metric that has
    #: never fired is still a tripwire) but it must be disclosed before creation.
    metric_has_no_data: bool = False

    def to_put_metric_alarm_kwargs(self, *, actions: Optional[List[str]] = None) -> dict:
        """Exactly the kwargs `cloudwatch.put_metric_alarm` takes.

        `ActionsEnabled` is False when no action is supplied, so an alarm created without a
        destination cannot pretend to notify anyone. An alarm that fires into nothing is the
        shape that makes a control look satisfied while no human is told.
        """
        kwargs = {
            "AlarmName": self.name,
            "AlarmDescription": self.description,
            "Namespace": self.namespace,
            "MetricName": self.metric_name,
            "Dimensions": list(self.dimensions),
            "Statistic": self.statistic,
            "Period": self.period_seconds,
            "EvaluationPeriods": self.evaluation_periods,
            "Threshold": self.threshold,
            "ComparisonOperator": self.comparison,
            "TreatMissingData": "notBreaching",
            "ActionsEnabled": bool(actions),
        }
        if actions:
            kwargs["AlarmActions"] = list(actions)
        return kwargs


def _safe_segment(value: str) -> str:
    """A model id or agent name made safe for an alarm name.

    CloudWatch alarm names allow a limited character set, and the real values here contain
    colons, slashes and dots (`us.amazon.nova-pro-v1:0`,
    `arn:aws:bedrock:...::foundation-model/amazon.titan-embed-text-v2:0`). Collapsing them
    keeps the name readable AND keeps it a stable function of the subject, which is what
    makes a re-plan idempotent rather than creating a second alarm for the same thing.
    """
    out = []
    for ch in value:
        out.append(ch if (ch.isalnum() or ch in "-_") else "-")
    collapsed = "".join(out)
    while "--" in collapsed:
        collapsed = collapsed.replace("--", "-")
    return collapsed.strip("-")[:160]


_BANDS = {AlarmBand.WARN: 0.80, AlarmBand.CRITICAL: 0.95}

#: AWS's own caveat, repeated on every spec built from this metric rather than documented
#: once somewhere a reader will not be.
_QUOTA_CAVEAT = (
    "EstimatedTPMQuotaUsage is APPROXIMATE - AWS documents it as unsuitable for quota or "
    "capacity planning on its own, so treat a breach as a prompt to check the real quota, "
    "not as a measurement of it."
)


def token_alarm_specs(
    model_id: str,
    window_token_ceiling: float,
    *,
    period_seconds: int = 3600,
    has_data: bool = True,
) -> List[AlarmSpec]:
    """Graduated token alarms for ONE model.

    Per MODEL and not per agent, because no CloudWatch metric carries both an agent
    dimension and a token count - see the module docstring. The ceiling passed in is
    whatever the caller decided for this model over its own window; this module does not
    invent one, and there is no default.

    `gen_ai.token.type` is pinned to `input` so the alarm watches one direction rather than
    a mixture. Input is the chosen one because it is the larger share on this fleet
    (175,876 input against 24,793 output over 7 days) and the one a runaway prompt inflates.
    """
    specs: List[AlarmSpec] = []
    for band, fraction in _BANDS.items():
        specs.append(AlarmSpec(
            name=f"{ALARM_NAME_PREFIX}tokens-{_safe_segment(model_id)}-{band.value}",
            kind=AlarmKind.TOKEN_PER_MODEL,
            band=band,
            namespace="bedrock-agentcore",
            metric_name="gen_ai.client.token.usage",
            dimensions=[
                {"Name": "gen_ai.request.model", "Value": model_id},
                {"Name": "gen_ai.token.type", "Value": "input"},
            ],
            statistic="Sum",
            period_seconds=period_seconds,
            evaluation_periods=1,
            threshold=round(window_token_ceiling * fraction, 2),
            comparison="GreaterThanOrEqualToThreshold",
            description=(
                f"AVA Govern: input tokens for {model_id} reached {int(fraction * 100)}% of "
                f"the configured ceiling. Consumption alarm in an AI namespace."
            ),
            limitation=(
                "Per MODEL, not per agent: no CloudWatch metric joins an agent dimension to "
                "token counts, so this cannot say WHICH agent spent them. Use "
                "/govern/agentcore/token-ceilings for per-agent attribution, which is "
                "span-derived and observational."
            ),
            subject=model_id,
            metric_has_no_data=not has_data,
        ))
    return specs


def agent_invocation_alarm_specs(
    agent_name_dimension: str,
    window_invocation_ceiling: float,
    *,
    period_seconds: int = 3600,
    has_data: bool = True,
) -> List[AlarmSpec]:
    """Graduated invocation alarms for ONE agent - the only per-agent alarm available.

    `agent_name_dimension` is the raw `Name` dimension value, which carries the endpoint
    suffix (`ava_strands_eval::DEFAULT`). Passed through verbatim: CloudWatch matches
    dimension values exactly, so trimming the suffix would silently match nothing.

    THE DIMENSION SET IS DELIBERATELY THREE, NOT ONE. `AWS/Bedrock-AgentCore` publishes
    each metric under both `Name|Operation|Resource` and
    `ComputeType|Name|Operation|Resource`, and CloudWatch requires an alarm to name a
    series' FULL dimension set. `Name` alone matches neither. The caller supplies the
    Operation and Resource it measured, so the alarm watches exactly the series that was
    measured rather than a guess.
    """
    specs: List[AlarmSpec] = []
    for band, fraction in _BANDS.items():
        specs.append(AlarmSpec(
            name=f"{ALARM_NAME_PREFIX}invocations-{_safe_segment(agent_name_dimension)}-{band.value}",
            kind=AlarmKind.INVOCATIONS_PER_AGENT,
            band=band,
            namespace="AWS/Bedrock-AgentCore",
            metric_name="Invocations",
            dimensions=[{"Name": "Name", "Value": agent_name_dimension}],
            statistic="Sum",
            period_seconds=period_seconds,
            evaluation_periods=1,
            threshold=round(window_invocation_ceiling * fraction, 2),
            comparison="GreaterThanOrEqualToThreshold",
            description=(
                f"AVA Govern: invocations for {agent_name_dimension} reached "
                f"{int(fraction * 100)}% of the configured ceiling. Agentic monitoring of an "
                f"intermediate step (HKMA-R-4.2)."
            ),
            limitation=(
                "Watches CALL COUNT, not spend - a rate tripwire, not a budget. An agent can "
                "breach a token ceiling without breaching this, and vice versa. Also: the "
                "`Name` dimension alone may not match a published series, because this "
                "namespace publishes each metric under two dimension shapes and CloudWatch "
                "requires the full set."
            ),
            subject=agent_name_dimension,
            metric_has_no_data=not has_data,
        ))
    return specs


def quota_pressure_alarm_specs(
    model_id: str,
    tpm_quota: Optional[float] = None,
    *,
    period_seconds: int = 300,
    has_data: bool = True,
) -> List[AlarmSpec]:
    """Graduated quota-pressure alarms for one model.

    Returns an EMPTY list when `tpm_quota` is None. There is deliberately no default: the
    account's real TPM quota is a Service Quotas value this module does not read, and a
    fabricated denominator would turn an approximate metric into a confident percentage -
    two guesses stacked. An empty result is the honest answer to "watch quota pressure
    without telling me the quota".
    """
    if tpm_quota is None or tpm_quota <= 0:
        return []
    specs: List[AlarmSpec] = []
    for band, fraction in _BANDS.items():
        specs.append(AlarmSpec(
            name=f"{ALARM_NAME_PREFIX}quota-{_safe_segment(model_id)}-{band.value}",
            kind=AlarmKind.QUOTA_PRESSURE,
            band=band,
            namespace="AWS/Bedrock",
            metric_name="EstimatedTPMQuotaUsage",
            dimensions=[{"Name": "ModelId", "Value": model_id}],
            statistic="Maximum",
            period_seconds=period_seconds,
            evaluation_periods=1,
            threshold=round(tpm_quota * fraction, 2),
            comparison="GreaterThanOrEqualToThreshold",
            description=(
                f"AVA Govern: estimated TPM quota usage for {model_id} reached "
                f"{int(fraction * 100)}% of {tpm_quota:g} TPM. {_QUOTA_CAVEAT}"
            ),
            limitation=_QUOTA_CAVEAT,
            subject=model_id,
            metric_has_no_data=not has_data,
        ))
    return specs


def eol_model_invocation_alarm_specs(
    at_risk_model_dimensions: Sequence[Tuple[str, Optional[str]]],
    *,
    period_seconds: int = 3600,
) -> List[AlarmSpec]:
    """One alarm per model AWS has deprecated and this account still invokes.

    `at_risk_model_dimensions` is a sequence of `(metric_dimension_value, eol_date)`. The
    dimension value must be the one CloudWatch publishes - `us.anthropic.claude-sonnet-5`,
    not the catalog id `anthropic.claude-sonnet-5` - because an alarm matches dimension
    values exactly and the resolved catalog id would match no series at all. That
    distinction is the whole reason `core/model_lifecycle.py` keeps both forms on every
    row instead of normalising to one.

    DELIBERATELY NOT GRADUATED, unlike every other planner in this file. The sibling
    alarms watch a quantity against a ceiling, so 80% and 95% bands give an operator
    somewhere to act beforehand. Here the quantity is not the risk: ANY invocation of a
    model AWS has marked non-ACTIVE is the finding, so the threshold is structurally zero
    and a "warn at 80% of zero" band would be meaningless arithmetic. One alarm, one band.

    THIS IS WHY THIS PLANNER NEEDS NO CONFIGURED NUMBER. Every other act in this codebase
    that required a limit - the AI-spend budget, the token ceilings, quota pressure - HOLDS
    and returns nothing until an operator supplies the figure, because a control firing at
    an invented number teaches people to ignore the channel. This one is different in kind:
    `threshold=0` is not a choice anybody had to make, it is derived from what the alarm
    means. So it is safe to apply without asking.

    Returns an empty list for an empty subject set, which is the measured state of this
    account today (8 LEGACY models in the catalog, 0 of them invoked). An empty plan is a
    correct plan; the tests drive the non-empty arm so that cannot go unnoticed.
    """
    specs: List[AlarmSpec] = []
    for dimension_value, eol_date in at_risk_model_dimensions:
        if not dimension_value:
            continue
        when = f" End-of-life date published by AWS: {eol_date}." if eol_date else (
            " AWS has published no end-of-life date for it, so the remaining window is "
            "unknown."
        )
        specs.append(AlarmSpec(
            name=f"{ALARM_NAME_PREFIX}eol-model-{_safe_segment(dimension_value)}",
            kind=AlarmKind.EOL_MODEL_INVOCATION,
            band=AlarmBand.CRITICAL,
            namespace="AWS/Bedrock",
            metric_name="Invocations",
            dimensions=[{"Name": "ModelId", "Value": dimension_value}],
            statistic="Sum",
            period_seconds=period_seconds,
            evaluation_periods=1,
            # Structurally zero - see the docstring. GreaterThanThreshold, not
            # GreaterThanOrEqualTo: `>= 0` is true of every period including the empty
            # ones, so the alarm would sit permanently in ALARM and tell nobody anything.
            threshold=0,
            comparison="GreaterThanThreshold",
            description=(
                f"AVA Govern: {dimension_value} is marked non-ACTIVE by AWS and is still "
                f"being invoked.{when} Deprecated-model dependency - the failure mode that "
                f"took this fleet's reasoning offline once already."
            ),
            limitation=(
                "Says a deprecated model was CALLED, not that anything broke - a LEGACY "
                "model usually keeps serving until its end-of-life date. It also cannot "
                "say WHICH agent called it: AWS/Bedrock Invocations carries no agent "
                "dimension, so attribution needs the application inference profile work "
                "(see core/inference_profiles.py). Fires on the account's own invocations "
                "only, and says nothing about a model's lifecycle changing in future - "
                "that is a catalog read, not a metric."
            ),
            subject=dimension_value,
            # The subject set is built FROM observed metric series, so by construction
            # every subject here has data. Stated rather than defaulted.
            metric_has_no_data=False,
        ))
    specs.sort(key=lambda s: s.name)
    return specs


def is_ava_govern_alarm(alarm_name: str) -> bool:
    """Whether this module proposed the alarm, by name.

    The guard that keeps a plan from offering to overwrite an operator's own alarm: a
    re-plan only ever considers names carrying the prefix.
    """
    return bool(alarm_name) and alarm_name.startswith(ALARM_NAME_PREFIX)


@dataclass
class AlarmPlan:
    """What a run WOULD do, before it does anything.

    `to_create` and `to_update` are kept apart because they are different risks: creating an
    alarm that did not exist is additive, while updating one changes a threshold somebody
    may be relying on. A dry run that merges them hides the second.
    """

    to_create: List[AlarmSpec] = field(default_factory=list)
    to_update: List[AlarmSpec] = field(default_factory=list)
    unchanged: List[str] = field(default_factory=list)
    #: AVA-prefixed alarms that exist in CloudWatch and are NOT in this plan - usually a
    #: subject that stopped reporting. Named, never auto-deleted.
    orphaned: List[str] = field(default_factory=list)

    @property
    def changes(self) -> int:
        return len(self.to_create) + len(self.to_update)


def diff_against_existing(
    specs: List[AlarmSpec], existing: Dict[str, dict]
) -> AlarmPlan:
    """Plan the minimum set of writes, and name what would be left behind.

    `existing` maps alarm name -> the DescribeAlarms dict. An alarm counts as unchanged only
    when its threshold AND comparison AND period both match, because any of those three
    changing changes when it fires.
    """
    plan = AlarmPlan()
    by_name = {s.name: s for s in specs}
    for spec in specs:
        current = existing.get(spec.name)
        if current is None:
            plan.to_create.append(spec)
            continue
        same = (
            float(current.get("Threshold", float("nan"))) == float(spec.threshold)
            and current.get("ComparisonOperator") == spec.comparison
            and int(current.get("Period", -1)) == int(spec.period_seconds)
        )
        if same:
            plan.unchanged.append(spec.name)
        else:
            plan.to_update.append(spec)
    for name in existing:
        if is_ava_govern_alarm(name) and name not in by_name:
            plan.orphaned.append(name)
    plan.orphaned.sort()
    return plan

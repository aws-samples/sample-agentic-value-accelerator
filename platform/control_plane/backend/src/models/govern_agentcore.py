"""Govern AgentCore — real deployed agents + AgentCore posture, read-through.

Discovers agents the account has ACTUALLY deployed — Bedrock Agents (classic,
`bedrock-agent:ListAgents`) and Bedrock AgentCore runtimes
(`bedrock-agentcore-control:ListAgentRuntimes`) — plus the AgentCore control-plane
posture (gateways, memories, workload identities, policy engines). This is agent
inventory discovered straight from AWS, independent of the AVA deployment pipeline.

Honest live/source/note flags; graceful per-call fallback that never raises.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_region_provenance import RegionProvenance
from core.use_case_scope import (
    AGENT_USE_CASE_TAG,
    SCOPE_TAGS_ABSENT as _SCOPE_TAGS_ABSENT,
    SCOPE_TAGS_CONFLICT as _SCOPE_TAGS_CONFLICT,
    SCOPE_TAGS_DENIED as _SCOPE_TAGS_DENIED,
    SCOPE_TAGS_ERROR as _SCOPE_TAGS_ERROR,
    SCOPE_TAGS_INVALID as _SCOPE_TAGS_INVALID,
    SCOPE_TAGS_NO_ARN as _SCOPE_TAGS_NO_ARN,
    SCOPE_TAGS_NOT_FOUND as _SCOPE_TAGS_NOT_FOUND,
    SCOPE_TAGS_NOT_READ as _SCOPE_TAGS_NOT_READ,
    SCOPE_TAGS_PRESENT as _SCOPE_TAGS_PRESENT,
    SCOPE_TAGS_SOURCE_NOT_APPLICABLE as _SCOPE_TAGS_SOURCE_NOT_APPLICABLE,
    SCOPE_TAGS_SOURCE_NOT_READ as _SCOPE_TAGS_SOURCE_NOT_READ,
    SCOPE_TAGS_SOURCE_READ as _SCOPE_TAGS_SOURCE_READ,
)

# ── Scope attribution (business initiative) on a discovered agent ──
#
# THE TAG KEY. `ava:use-case-id` holds the registered use case id (`uc-<10 hex>`,
# models/prioritization.py) that a runtime's cost and incidents belong to. The shape
# follows the tag keys already present on this estate and recognised by
# govern_resource_tags_service (`agentcore:project-name`, `agentcore:created-by`):
# a lower-case `<namespace>:<kebab-case>` key. `ava:` rather than `agentcore:` because
# AgentCore injects its own namespace and we must not collide with it.
#
# Deliberately ONE key, with no synonym set - unlike the owner/project dimensions in
# govern_resource_tags_service, which classify tags customers had already written and
# therefore have to accept spellings. This one is a JOIN KEY that AVA defines: two
# accepted spellings means two places a runtime can be claimed from, and then a
# disagreement between them has to be resolved by guessing. Matching is
# case-insensitive on the whole key (AWS tag keys are case-sensitive, so
# `AVA:Use-Case-Id` can coexist with `ava:use-case-id`; if they disagree that is a
# CONFLICT, reported as such, never resolved by preference).
#
# NOW IMPORTED, NOT REDEFINED. A second spelling ("ava:use-case") was briefly introduced
# in core/use_case_scope.py, which is exactly the failure the paragraph above warns about:
# govern_fleet_service matched one key and this module's service the other, so a tag
# written for either was invisible to the other. The constant now lives in
# core/use_case_scope.py - the module whose whole purpose is the scope-key primitives -
# and this name is kept as the alias its existing consumers already import.
SCOPE_TAG_KEY = AGENT_USE_CASE_TAG

# `scope_source` vocabulary. Each value is a DIFFERENT FACT and the falsy ones are not
# interchangeable. The first four are measured (scope_live=True): the tag read completed
# and we know what the runtime does or does not carry. The rest are unmeasured
# (scope_live=False): attribution is UNKNOWN, which is not the same claim as absent.
#
# NOW RE-EXPORTED, NOT REDEFINED - the same move, for the same reason, that
# SCOPE_TAG_KEY above went through. The vocabulary is a scope-key primitive, so it lives
# in core/use_case_scope.py alongside the classifier that produces it; defining the names
# here while a second service carried its own weaker classifier is what let
# govern_fleet_service count a DENIED tag read as an untagged agent. Every existing
# `from models.govern_agentcore import SCOPE_TAGS_*` import resolves through these names
# unchanged.
SCOPE_TAGS_PRESENT = _SCOPE_TAGS_PRESENT
SCOPE_TAGS_ABSENT = _SCOPE_TAGS_ABSENT
SCOPE_TAGS_INVALID = _SCOPE_TAGS_INVALID
SCOPE_TAGS_CONFLICT = _SCOPE_TAGS_CONFLICT
SCOPE_TAGS_DENIED = _SCOPE_TAGS_DENIED
SCOPE_TAGS_NOT_FOUND = _SCOPE_TAGS_NOT_FOUND
SCOPE_TAGS_ERROR = _SCOPE_TAGS_ERROR
SCOPE_TAGS_NOT_READ = _SCOPE_TAGS_NOT_READ
SCOPE_TAGS_NO_ARN = _SCOPE_TAGS_NO_ARN

# Aggregate `scope_tags_source` values for the response-level tag dimension.
SCOPE_TAGS_SOURCE_READ = _SCOPE_TAGS_SOURCE_READ
SCOPE_TAGS_SOURCE_NOT_APPLICABLE = _SCOPE_TAGS_SOURCE_NOT_APPLICABLE
SCOPE_TAGS_SOURCE_NOT_READ = _SCOPE_TAGS_SOURCE_NOT_READ


class DiscoveredAgent(BaseModel):
    """One agent discovered from AWS (Bedrock Agent or AgentCore runtime)."""

    id: str
    name: str
    status: str = Field(..., description="e.g. PREPARED (Bedrock), READY (AgentCore)")
    platform: str = Field(..., description="'bedrock-agent' | 'agentcore-runtime'")
    version: Optional[str] = None
    updated_at: Optional[str] = None
    arn: Optional[str] = Field(
        None,
        description=(
            "Account-masked resource ARN when the discovery API returns one. "
            "AgentCore runtimes carry agentRuntimeArn; classic Bedrock Agent "
            "summaries do not expose an ARN, so this stays null for them."
        ),
    )
    description: Optional[str] = Field(
        None,
        description=(
            "The agent's own description as AWS returns it, verbatim. Both "
            "ListAgents (agentSummaries[].description) and ListAgentRuntimes "
            "(agentRuntimes[].description) include it, at no extra API cost, but "
            "only when the agent was created with one - measured on the reference "
            "account, 5 of 7 Bedrock Agents and 8 of 29 AgentCore runtimes have "
            "one. None means AWS returned no description for this agent; render "
            "that as absent rather than substituting a generated sentence, which "
            "is what the frontend mapper used to do ('AWS Bedrock Agent (live)')."
        ),
    )
    scope_use_case_id: Optional[str] = Field(
        None,
        description=(
            "Registered use case (`uc-<10 hex>`) this runtime is attributed to, read "
            "from its `ava:use-case-id` resource tag. Populated ONLY when the tag read "
            "completed and the value matched the uc- id form exactly. Every other "
            "outcome leaves this null - there is no 'unknown' sentinel and no empty "
            "string, because a placeholder in a join key is a fabricated join. Null "
            "alone does not mean unattributed: read `scope_source`/`scope_live` to tell "
            "'measured, carries no tag' from 'we were not allowed to look'."
        ),
    )
    scope_source: str = Field(
        SCOPE_TAGS_NOT_READ,
        description=(
            "How the scope attribution above was established: tags-present | "
            "tags-absent | tags-invalid | tags-conflict (measured) | tags-denied | "
            "tags-resource-not-found | tags-error | tags-not-read | tags-no-arn "
            "(unmeasured). tags-absent and tags-denied are the load-bearing pair: the "
            "first is a fact about the runtime, the second a fact about our IAM."
        ),
    )
    scope_live: bool = Field(
        False,
        description=(
            "True only when this runtime's tags were actually read. A missing tag with "
            "scope_live=True is a measured absence and may be rendered as "
            "'unattributed'; scope_live=False must render as 'unknown'."
        ),
    )
    scope_note: Optional[str] = Field(
        None,
        description=(
            "Why this runtime has no scope id, naming the concrete cause (the tag key, "
            "the rejected value, or the AWS error code). Mandatory whenever "
            "scope_use_case_id is null, so an operator can tell an IAM gap from a typo "
            "from a runtime nobody has tagged yet."
        ),
    )


class DiscoveredAgentsResponse(BaseModel):
    """Real deployed agents pulled from Bedrock Agents + AgentCore runtimes.

    Carries TWO independent honesty triples. `live`/`source`/`note` describe the agent
    INVENTORY; `scope_tags_live`/`scope_tags_source`/`scope_tags_note` describe the scope
    attribution DIMENSION layered on top of it. They degrade separately on purpose: a
    denied ListTagsForResource must not make a genuinely measured 36-agent fleet report
    itself as unmeasured, and a successfully read tag set must not make an unreachable
    ListAgentRuntimes look fine.
    """

    agents: List[DiscoveredAgent] = Field(default_factory=list)
    total: int = 0
    bedrock_agents: int = Field(0, description="Classic Bedrock Agents count")
    agentcore_runtimes: int = Field(0, description="AgentCore runtime count")
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )
    scope_tags_live: bool = Field(
        False,
        description=(
            "True only when EVERY agent in this response had its scope attribution "
            "measured. One denied or failed tag read degrades this aggregate to False "
            "while leaving the rows that did resolve attributed - a partially resolved "
            "batch degrades the aggregate, not the individual rows."
        ),
    )
    scope_tags_source: str = Field(
        SCOPE_TAGS_SOURCE_NOT_READ,
        description=(
            "bedrock-agentcore-control:list_tags_for_resource when tags were read, "
            "not-applicable when no agent exposed an ARN to read them on, not-read when "
            "no attempt was made (e.g. the inventory itself was unreadable)."
        ),
    )
    scope_tags_note: Optional[str] = Field(
        None,
        description=(
            "What the tag dimension did and did not establish: how many of the runtimes "
            "WHOSE TAGS WERE READ carry the tag, and for each unmeasured runtime the "
            "reason and AWS error code. The count is never over the whole fleet - a "
            "denominator that included unread runtimes would assert an absence nothing "
            "measured, and every sentence here has to hold on its own because a summary "
            "line may show only the first. Kept out of `note` so an inventory caveat and "
            "a tag caveat stay separable."
        ),
    )
    scope_attributed: Optional[int] = Field(
        None,
        description=(
            "Agents carrying a valid scope tag. Optional and None-by-default, NOT 0: a "
            "consumer that never ran the tag read (or a multi-region merger that does "
            "not yet aggregate these) must not publish a fabricated zero. None means "
            "'not computed'; 0 means 'computed, and none are attributed'."
        ),
    )
    scope_unattributed: Optional[int] = Field(
        None,
        description=(
            "Agents whose tags WERE read and carry no usable scope tag (absent, empty, "
            "malformed, or conflicting). A measured fact, safe to render as "
            "'unattributed'. None when not computed."
        ),
    )
    scope_indeterminate: Optional[int] = Field(
        None,
        description=(
            "Agents whose attribution could not be determined at all - denied, errored, "
            "not queried, or no ARN to query. These are excluded from any scope-filtered "
            "figure and must be published alongside it, because a filtered total that "
            "silently drops them is a derived number under a Live badge. "
            "scope_attributed + scope_unattributed + scope_indeterminate == total."
        ),
    )
    scope_measured: Optional[int] = Field(
        None,
        description=(
            "Agents whose attribution WAS established, either way: "
            "scope_attributed + scope_unattributed. The honest denominator for any "
            "'N of the fleet are untagged' sentence - the fleet `total` is not, because "
            "it includes the indeterminate agents nothing looked at. None when no tag "
            "read was attempted at all, never 0, so a failed read stays distinguishable "
            "from a fleet of zero agents."
        ),
    )
    scope_regions_measured: Optional[int] = Field(
        None,
        description=(
            "Governed regions that returned a computed scope partition. Published "
            "alongside `scope_regions_total` because `scope_tags_live` is a FLOOR once "
            "more than one region is governed: a region that went unreachable "
            "contributes no rows and no counts, so every count above is a floor too. "
            "Same shape and the same reason as AgentCorePostureResponse."
            "categories_measured / categories_total. None when not computed."
        ),
    )
    scope_regions_total: Optional[int] = Field(
        None,
        description=(
            "Governed regions queried for this response. See `scope_regions_measured`; "
            "`regions` carries which ones by name."
        ),
    )


class PostureResource(BaseModel):
    """A single AgentCore control-plane resource, normalized."""

    name: str
    status: Optional[str] = None
    updated_at: Optional[str] = None


class PostureCategory(BaseModel):
    """One AgentCore resource category (gateways, memories, etc.)."""

    key: str = Field(..., description="gateways | gateway-targets | memories | workload-identities | policy-engines | knowledge-bases")
    label: str
    total: int = 0
    ready: int = Field(0, description="Count in a READY/ACTIVE state")
    items: List[PostureResource] = Field(default_factory=list, description="First few, for display")
    live: bool = False
    note: Optional[str] = None


class AgentCorePostureResponse(BaseModel):
    """AgentCore control-plane posture across resource categories.

    `live` is the honest FLOOR, not a completeness claim: it is True when at least
    one category answered, which is the same semantics `ConnectorCensus` settled on
    in multicloud_connector_service for the same shape of problem. On its own that
    floor is not enough - six independent list APIs reduced to one boolean meant a
    single readable category badged the whole panel "Live · AWS AgentCore Posture"
    while five denials disappeared into the OR, with `note` set to None because
    `live` was True. So the envelope counts its sources: a consumer must render
    `categories_measured` / `categories_total` next to any badge it derives from
    `live`, and the note below names the categories that went unread.

    Per-category `live` has always been correct (see `_category`); this is only
    about what the envelope says.
    """

    categories: List[PostureCategory] = Field(default_factory=list)
    live: bool = Field(
        ..., description="Floor: at least one category answered. NOT a completeness claim."
    )
    categories_measured: int = Field(
        0, description="Categories whose list call answered (per-category live=True)"
    )
    categories_total: int = Field(0, description="Categories attempted")
    source: str
    note: Optional[str] = None


class AgentRuntimeMetric(BaseModel):
    """Real per-agent runtime metrics from CloudWatch AWS/Bedrock-AgentCore.

    Keyed by the agent runtime name (the CloudWatch `Name` dimension with the
    `::DEFAULT` endpoint suffix stripped). Only agents that have actually been
    invoked emit these — idle runtimes won't appear.

    Every metric is Optional and defaults to None, NOT 0. A runtime can publish a
    metric series that CloudWatch answers with no datapoints; the collector used to
    turn that into 0.0, which then rendered as a measured zero (and, for `errors`, as
    a reassuring one). None means "queried, no datapoints"; 0 means "measured, and it
    is zero". Consumers must test `is not None` rather than truthiness — a measured 0
    is falsy.
    """

    runtime_name: str
    invocations: Optional[int] = None
    avg_latency_ms: Optional[float] = None
    errors: Optional[int] = None
    sessions: Optional[int] = None


class AgentRuntimeMetricsResponse(BaseModel):
    """Per-agent runtime metrics for the agents that have traffic."""

    by_agent: List[AgentRuntimeMetric] = Field(default_factory=list)
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None


class RuntimeMetrics(BaseModel):
    """Runtime-level metrics: throttles, active sessions, errors."""

    throttles: int = 0
    active_session_count: int = Field(0, description="Current active sessions gauge")
    system_errors: int = 0
    user_errors: int = 0
    by_service: dict[str, dict[str, float]] = Field(
        default_factory=dict,
        description="Service breakdowns: AgentCore.Runtime, CodeInterpreter, Browser",
    )


class RuntimeMetricsResponse(BaseModel):
    """Runtime metrics response from AWS/Bedrock-AgentCore namespace."""

    metrics: RuntimeMetrics
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None


class ResourceUsageMetric(BaseModel):
    """Per-resource usage metric (CPU/Memory).

    `cpu_vcpu_hours` / `memory_gb_hours` are `Optional[float] = None`, and the None is a
    FACT, not a placeholder: CloudWatch published no `CPUUsed-vCPUHours` /
    `MemoryUsed-GBHours` datapoint for this Service|Resource|Name key in the window. That
    is not "this resource burned zero CPU" — a container that ran at all burned some — it
    is "nobody measured it". These were `float = 0.0`, which made the two
    indistinguishable in the reassuring direction: a free-looking resource.

    A row only exists here because at least ONE of the two families was discovered for
    its key, so a row with both fields None cannot occur; a row with one None can.

    Measured by me 2026-11-02, us-east-1: 24 keys, all 24 carrying BOTH series
    (`list_metrics`) and all 24 holding a datapoint for both in a live
    `_fetch_resource_usage(days=7)` — so this pair is LATENT on this estate today, unlike
    the gateway families. Fixed anyway because the asymmetric case needs no new code to
    appear, only a quiet container.
    """

    service: str
    resource: str
    name: str
    cpu_vcpu_hours: Optional[float] = None
    memory_gb_hours: Optional[float] = None


class ResourceUsageResponse(BaseModel):
    """Resource usage metrics: CPU and memory consumption by service/resource/name."""

    by_resource: List[ResourceUsageMetric] = Field(default_factory=list)
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None


class GatewayMetric(BaseModel):
    """Gateway-level metrics: invocations, latency, errors.

    TWO KINDS OF FIELD HERE, and the difference between them is the honesty contract.

    COUNTS OF DISCRETE EVENTS — `invocations`, `throttles`, `system_errors`,
    `user_errors`, `target_type_count` — stay `int = 0`. They come from a `Sum` statistic
    over a metric AWS emits once per event, and CloudWatch creates a metric series only
    once something has been published to it, so "no series / no datapoint" means "no such
    event was recorded in the window". Zero is the measurement. THE LIMIT OF THAT CLAIM,
    stated because it is real: `list_metrics` only surfaces series written in roughly the
    last two weeks, so for a window older than that a 0 count here is "AWS no longer
    advertises the series", not "it never happened". Do not widen the window past 14 days
    without revisiting this.

    LATENCY / DURATION / TARGET-EXECUTION families are `Optional[float] = None`, because
    THERE IS NO SUCH THING AS A MEASURED 0ms. `None` means CloudWatch published no
    datapoint for that family on this gateway key — either the series was queried and came
    back empty, or the key was discovered through a different metric and no query for this
    family was ever built. Both are "not measured"; neither is "0ms", and a 0.0 here is
    the fastest value physically possible, i.e. the most flattering fabrication available.

    These twelve were `float = 0.0`, and BOTH unmeasured paths were live. Measured by me
    2026-11-02 in us-east-1, two reads, each with its method:

      * paginated `list_metrics` — which series EXIST (~14d visibility): 81
        gateway-dimensioned keys; 81 carry Latency, 37 Duration, 6 TargetExecutionTime.
        So 75 keys could only ever hold the model default for target-exec, 44 for
        duration: the model default was the DOMINANT path, not the edge case.
      * `_fetch_gateway_metrics(days=7)` against live CloudWatch — which series hold a
        DATAPOINT inside the rendered window: latency 73 of 81, duration 29 of 81, and
        target-exec **0 of 81**.

    So "Avg Target Exec" rendered a literal 0.0 ms — the fastest value physically
    possible — under a `LiveDataBadge source="CloudWatch"`, and the mean duration computed
    3364.86 ms where the 29 gateways that answered averaged 9398.39 ms. Meanwhile the
    frontend's measured/total disclosure (`avgMeasured` in AgentCoreObservability.tsx)
    filters on `typeof v === 'number'`, which 0.0 passes, so `measured === total` held by
    construction and the coverage line could only ever read "81 of 81 gateways measured".
    A coverage disclosure that cannot say anything but "full" is the same defect class as
    a gate that cannot fail.

    `_fetch_agent_metrics` had this fixed first (`sum(vals) if vals else None`); the fix
    was not carried to the gateway, memory and resource fetchers. It is now.
    """

    operation: str
    protocol: Optional[str] = None
    method: Optional[str] = None
    resource: Optional[str] = None
    name: Optional[str] = None
    invocations: int = 0
    throttles: int = 0
    system_errors: int = 0
    user_errors: int = 0
    latency_avg_ms: Optional[float] = None
    latency_p50_ms: Optional[float] = None
    latency_p90_ms: Optional[float] = None
    latency_p99_ms: Optional[float] = None
    duration_avg_ms: Optional[float] = None
    duration_p50_ms: Optional[float] = None
    duration_p90_ms: Optional[float] = None
    duration_p99_ms: Optional[float] = None
    target_execution_time_avg_ms: Optional[float] = None
    target_execution_time_p50_ms: Optional[float] = None
    target_execution_time_p90_ms: Optional[float] = None
    target_execution_time_p99_ms: Optional[float] = None
    target_type_count: int = 0


class GatewayMetricsResponse(BaseModel):
    """Gateway metrics from AWS/Bedrock-AgentCore namespace."""

    by_gateway: List[GatewayMetric] = Field(default_factory=list)
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None


class MemoryMetric(BaseModel):
    """Memory store metrics: invocations, latency, errors, creations.

    Same split as `GatewayMetric`, same reason: counts of discrete events stay `int = 0`
    (an absent `Sum` series is an absence of events), and the latency family is
    `Optional[float] = None` because an absent latency series is an absence of
    MEASUREMENT. `latency_avg_ms` was `float = 0.0`, so a bucket for which CloudWatch
    published no Latency datapoint rendered the literal "0ms" in a table badged
    `LiveDataBadge source="AgentCore CloudWatch"`.

    Measured by me 2026-11-02, us-east-1: all 26 `Name` buckets carry a Latency series
    (paginated `list_metrics`), but only **25 of 26 held a datapoint** in a live
    `_fetch_memory_metrics(days=7)` — honest mean 10911.69 ms against 10492.01 ms under
    the old `|| 0` denominator.

    ADJACENT DEFECT, measured and deliberately NOT fixed here, so that nobody reads the
    numbers above as a statement about memory stores: `_fetch_memory_metrics` paginates
    `list_metrics` with NO dimension predicate, unlike the gateway fetcher's
    `if "Operation" not in dims: continue`. For `Latency` in us-east-1 that sweeps up 24
    `Name|Operation|Resource` AGENT-RUNTIME series, their 24 `ComputeType` twins (the
    exact double-count `_fetch_agent_metrics` filters out), the gateway tool series
    `customer-care-tools___lookup_banking_policy`, and 46 dimension sets with no `Name` at
    all which all collapse into one `None` bucket. So the 26 buckets are 24 runtime names
    + 1 gateway tool + `None` — not memory stores. `CreationCount` publishes 0 series in
    the namespace, which is why the Creation Count tile reads 0 for every bucket. Fixing
    the subject set changes what this endpoint MEANS and needs its own decision.
    """

    name: Optional[str] = None
    invocations: int = 0
    latency_avg_ms: Optional[float] = None
    latency_p50_ms: Optional[float] = None
    latency_p90_ms: Optional[float] = None
    latency_p99_ms: Optional[float] = None
    system_errors: int = 0
    user_errors: int = 0
    creation_count: int = 0


class MemoryMetricsResponse(BaseModel):
    """Memory store metrics from AWS/Bedrock-AgentCore namespace."""

    by_memory: List[MemoryMetric] = Field(default_factory=list)
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None


# ─────────────────── Trace source vocabulary ───────────────────
#
# Each value is a DIFFERENT FACT about the Logs Insights query, and the falsy ones are NOT
# interchangeable - that conflation was the defect. The endpoint used to answer
# `source="no-data"` for all of them, so "the query ran and the window is genuinely empty",
# "the query never finished" and "CloudWatch threw" rendered identically: as zero traces,
# which a reader takes for zero agent activity.
#
# The two `_PARTIAL` / `PARTIAL_` values exist because spans now live in MORE THAN ONE log
# group (see `_SPAN_LOG_GROUPS` in services/govern_agentcore_service.py). Reading some of
# the groups and not others is its own fact, distinct from reading all of them, and it has
# to be sayable: a sweep that found spans in the per-runtime groups but was refused the
# shared group is not the same answer as a sweep that read everything, and a ZERO from a
# partial sweep is not a measured zero at all.
TRACE_SOURCE_INSIGHTS = "cloudwatch-logs-insights"   # rows returned, EVERY group read
TRACE_SOURCE_INSIGHTS_PARTIAL = "cloudwatch-logs-insights-partial"  # rows, some group unread
TRACE_SOURCE_EMPTY_WINDOW = "empty-window"           # query COMPLETED over every group, zero rows
TRACE_SOURCE_PARTIAL_COVERAGE = "partial-coverage"   # zero rows, but a group was unread
TRACE_SOURCE_QUERY_INCOMPLETE = "query-incomplete"   # Failed/Cancelled/Timeout/still running
TRACE_SOURCE_UNAVAILABLE = "unavailable-fallback"    # client raised before any status

# ─────────────────── Span log-group coverage vocabulary ───────────────────
#
# Spans are read from two KINDS of log group, queried separately so each can degrade on its
# own. A traced AgentCore runtime delivers its spans to its OWN group - AgentCore injects
# `OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-aws-log-group=/aws/bedrock-agentcore/runtimes/
# <agentRuntimeId>-DEFAULT,x-aws-log-stream=spans` by itself - NOT to the shared `aws/spans`
# group that Transaction Search writes to. A correctly traced runtime was therefore
# completely invisible here while only `aws/spans` was read.
SPAN_GROUPS_SHARED = "shared"            # the single Transaction Search group, `aws/spans`
SPAN_GROUPS_PER_RUNTIME = "per-runtime"  # the discovered per-agent-runtime groups

# Per-kind read outcomes. `read` is the only one that licenses reading a zero from that
# kind as a measurement; every other value means that kind contributed NOTHING KNOWN, which
# is not the same as contributing zero spans.
SPAN_GROUPS_READ = "read"                    # query completed over this kind
SPAN_GROUPS_DENIED = "denied"                # a denial code - a fact about our IAM
SPAN_GROUPS_ABSENT = "absent"                # ResourceNotFoundException: the group is gone
SPAN_GROUPS_INCOMPLETE = "incomplete"        # query started, never reached Complete
SPAN_GROUPS_ERROR = "error"                  # throttle/timeout/anything else
SPAN_GROUPS_NONE_TO_READ = "none-to-read"    # discovery succeeded and found none of this kind
SPAN_GROUPS_NOT_DISCOVERED = "not-discovered"  # DescribeLogGroups failed; the set is UNKNOWN


class SpanLogGroupLeg(BaseModel):
    """What one KIND of span log group contributed, and whether it was read at all.

    `status == SPAN_GROUPS_READ` is the only value under which `spans_found` is a
    measurement. Under any other status `spans_found` is None, never 0 - a group set that
    was denied, absent, or never finished did not find zero spans, it found out nothing.
    """

    kind: str = Field(..., description="shared | per-runtime")
    status: str = Field(
        ...,
        description=(
            "read (measured) | denied | absent | incomplete | error | none-to-read | "
            "not-discovered. Only `read` makes this kind's contribution a measurement."
        ),
    )
    groups_queried: int = Field(0, description="Log groups actually named in the query.")
    groups_skipped: int = Field(
        0,
        description=(
            "Groups of this kind that exist but were NOT queried because the sweep hit the "
            "50-log-group-per-query AWS limit. Non-zero means this answer is a floor."
        ),
    )
    groups_discovered: Optional[int] = Field(
        None,
        description=(
            "Groups of this kind that discovery found. None means discovery did not "
            "complete, so how many exist is unknown - distinct from a discovered 0."
        ),
    )
    error_code: Optional[str] = Field(
        None, description="Contractual AWS error code, never an exception message."
    )
    spans_found: Optional[int] = Field(
        None,
        description=(
            "Spans this kind contributed. None (not 0) whenever status is not `read`, "
            "because an unread group set did not measure zero."
        ),
    )


class SpanLogGroupCoverage(BaseModel):
    """Which span log groups this answer actually covers — the auditor-facing disclosure.

    `complete` is the single flag the rest of the response hangs off: it is True only when
    discovery finished, nothing was dropped by the per-query group limit, and every kind
    with groups to read was read. When it is False the response `source` carries a
    `-partial` / `partial-` value and `note` names which kind was missed and why.
    """

    legs: List[SpanLogGroupLeg] = Field(default_factory=list)
    groups_queried: int = Field(0, description="Total log groups named across all legs.")
    groups_skipped: int = Field(
        0, description="Total existing groups dropped by the per-query group limit."
    )
    group_limit: int = Field(
        ...,
        description=(
            "The AWS per-query log-group limit applied, taken from the StartQuery contract "
            "(logGroupNames / logGroupIdentifiers accept up to 50) rather than guessed."
        ),
    )
    complete: bool = Field(
        False,
        description=(
            "True only when every span log group that exists was queried AND read. False "
            "means this answer is a floor and the note says which groups were missed."
        ),
    )


class AgentTrace(BaseModel):
    """Single agent trace/span from CloudWatch Logs or X-Ray.

    `session_id`, `request_id` and `error_type` are CORRELATION KEYS, not decoration, and
    they are carried by the span itself (`attributes["session.id"]`,
    `attributes["aws.request.id"]`, `status.code`). The mapper used to hard-code all three
    to None, which is why every row shipped with them empty and session grouping looked
    impossible. It is not impossible: see `_SPANS_LOG_GROUP` in
    services/govern_agentcore_service.py for the stream-name join `session_id` unlocks.

    Each stays Optional and None-by-default rather than defaulting to "": an empty-string
    correlation key is not a missing key, it is a key that joins every row to every other
    row. Consumers must test for None/falsy, never group on the raw value.
    """

    trace_id: str
    span_id: str
    parent_span_id: Optional[str] = Field(
        None,
        description=(
            "The span this one is a child of, from the record's own `parentSpanId`. None "
            "means this is a ROOT span - the record genuinely carried no parent - never "
            "'unknown'. This is what turns a flat row list into a call tree, and it is the "
            "field that proves the per-runtime groups are worth reading: the shared "
            "`aws/spans` group holds mostly unparented `AgentCore.Runtime.Invoke` spans "
            "(3 of 43 carry a parent on the reference account), while a traced runtime's "
            "own group holds the full hierarchy beneath them."
        ),
    )
    operation_name: str = Field(
        ...,
        description=(
            "The SPAN's own name (`POST /invocations`, `tracetest.handler`, "
            "`chat us.amazon.nova-pro-v1:0`), not the OpenTelemetry instrumentation scope "
            "name. Those are different strings and the query used to return the wrong one "
            "- see `_TRACE_QUERY` in services/govern_agentcore_service.py."
        ),
    )
    span_kind: Optional[str] = Field(
        None,
        description=(
            "OTel span kind: SERVER | CLIENT | INTERNAL | PRODUCER | CONSUMER. Also the "
            "discriminator that separates a span record from a trace-correlated APPLICATION "
            "LOG record - the per-runtime groups carry both, and the log records repeat the "
            "span's traceId/spanId while carrying no kind, no duration and no parent."
        ),
    )
    tool_name: Optional[str] = Field(
        None,
        description=(
            "The TOOL this span executed, for a span that executed one. Derived from "
            "`operation_name` when the framework spelled it `execute_tool <name>` - that "
            "is the shape Strands emits, measured live across 22 distinct tool spans on "
            "2026-10-30. None means this span is not a tool execution.\n\n"
            "Deliberately NOT set for AWS SDK client spans such as "
            "`Bedrock Agent Runtime.Retrieve` or `KMS.ListKeys`. Those are the AWS calls a "
            "tool made, auto-instrumented one level BELOW the tool, and they appear as "
            "children of the `execute_tool` span. Labelling them as tools would double-count "
            "one tool invocation as two and attribute an AWS API name to a tool the agent "
            "never declared. Read them by `operation_name` and `span_kind` instead."
        ),
    )
    agent_id: Optional[str] = None
    endpoint_name: Optional[str] = None
    log_group: Optional[str] = Field(
        None,
        description=(
            "Which span log group this row came from: the shared Transaction Search group "
            "or the runtime's own per-agent group. Carries no account id (AgentCore group "
            "names embed the runtime id, not the account). Present so a reader can tell a "
            "row that only the per-agent sweep could have found from one the old "
            "shared-group-only query would also have returned."
        ),
    )
    session_id: Optional[str] = Field(
        None,
        description=(
            "AgentCore runtime session this span belongs to, from the span's own "
            "`session.id` attribute. Present on 28 of 43 spans measured on the reference "
            "account - a span without one is a span the exporter did not attribute to a "
            "session, NOT a span belonging to an empty session. Byte-identical to the "
            "session segment in the per-runtime log stream name, so it joins a trace to "
            "its runtime logs by DescribeLogStreams prefix with no scan."
        ),
    )
    latency_ms: float = 0.0
    input_tokens: Optional[int] = Field(
        None,
        description=(
            "`gen_ai.usage.input_tokens` off the span, for spans that carry it - the model "
            "call spans (`chat <model>`) and the framework spans above them. Measured live "
            "on 43 of 113 fleet spans on 2026-10-30.\n\n"
            "None means THE SPAN DID NOT REPORT A TOKEN COUNT. It must never be rendered, "
            "summed or defaulted as 0: a span that reported nothing and a model call that "
            "genuinely consumed zero input tokens are different facts, and only the second "
            "is a measurement. Summing a column where None has become 0 produces a total "
            "that looks measured and is not - see the `or 0` finding in CLAUDE.md."
        ),
    )
    output_tokens: Optional[int] = Field(
        None,
        description=(
            "`gen_ai.usage.output_tokens` off the span. None means not reported, never zero "
            "- same rule as `input_tokens`."
        ),
    )
    cache_read_tokens: Optional[int] = Field(
        None,
        description=(
            "Prompt-cache READ tokens off the span. Parsed from either spelling in use - "
            "`gen_ai.usage.cache_read.input_tokens` or "
            "`gen_ai.usage.cache_read_input_tokens` - because enumerating 332 real spans "
            "found both, from different instrumentation versions.\n\n"
            "None means not reported, never zero. Measured on the governed fleet: 13 of "
            "332 spans carry a cache attribute and every one is ZERO, so caching is "
            "instrumented and unused there. A measured 0 is therefore the expected value "
            "and is materially different from None."
        ),
    )
    cache_write_tokens: Optional[int] = Field(
        None,
        description=(
            "Prompt-cache WRITE tokens, from `gen_ai.usage.cache_creation.input_tokens` or "
            "`gen_ai.usage.cache_write_input_tokens`. The write pair has two different "
            "stems, not one spelling difference, which is why the query needs an "
            "alternation rather than a character class. None means not reported."
        ),
    )
    request_model: Optional[str] = Field(
        None,
        description=(
            "`gen_ai.request.model` off the span - the model id the span actually asked for "
            "(e.g. `us.amazon.nova-pro-v1:0`). Distinct from `operation_name`, which embeds "
            "the model id in prose (`chat us.amazon.nova-pro-v1:0`) for model spans and says "
            "nothing about a model for every other span. Read this field rather than parsing "
            "the operation name. None means the span named no model, which is the normal case "
            "for every span that is not a model call."
        ),
    )
    error_type: Optional[str] = Field(
        None,
        description=(
            "Populated ONLY when the span's OTel `status.code` says it failed. A healthy "
            "span leaves this null. The status code itself ('OK'/'UNSET') is never "
            "written through here - the frontend renders any truthy error_type as a red "
            "failure badge and filters on it, so 'OK' in this field would invent "
            "failures that did not happen."
        ),
    )
    timestamp: str
    request_id: Optional[str] = Field(
        None,
        description=(
            "InvokeAgentRuntime request id from the span's `aws.request.id` attribute "
            "(present on 42 of 43 spans measured). The join key to CloudTrail and to the "
            "Bedrock invocation records."
        ),
    )
    resource_arn: Optional[str] = None


class AgentTracesResponse(BaseModel):
    """Agent runtime traces/spans from CloudWatch Logs Insights or X-Ray.

    An EMPTY `traces` list is not self-describing, which is the whole reason for the
    extra flags below. Read `window_queried` first: it separates "we asked and the window
    holds nothing" from "we never got an answer". Only then is `total_count == 0` safe to
    read, and even then it is a fact about THIS WINDOW, never about the fleet.

    `coverage` is the second axis and has to be read alongside the first: a zero can also
    mean "we asked the wrong half of the estate". It names which span log groups were
    queried and how many existing ones were skipped, so a sweep truncated by the AWS
    50-group-per-query limit can never read as a complete one.
    """

    traces: List[AgentTrace] = Field(default_factory=list)
    total_count: int = 0
    window_days: int = 7
    live: bool
    source: str = Field(
        ...,
        description=(
            "cloudwatch-logs-insights (rows returned, every group read) | "
            "cloudwatch-logs-insights-partial (rows, but a group set was unread) | "
            "empty-window (query completed over every group, nothing matched) | "
            "partial-coverage (zero rows AND a group set was unread, so NOT a measured "
            "zero) | query-incomplete (never finished) | unavailable-fallback."
        ),
    )
    note: Optional[str] = None
    coverage: Optional[SpanLogGroupCoverage] = Field(
        default=None,
        description=(
            "Which span log groups this answer covers. None means coverage was not "
            "computed (the fetch failed before the sweep was planned), NOT that coverage "
            "was complete. `coverage.complete is False` is the structural form of the "
            "caveat `note` states in prose - a consumer must never have to parse the prose."
        ),
    )
    window_queried: bool = Field(
        False,
        description=(
            "True only when a Logs Insights query COMPLETED over this window AND over every "
            "span log group that exists. With window_queried=True and an empty list, zero "
            "spans in the window is a measured fact about the window. With "
            "window_queried=False, the empty list measures nothing at all and must not be "
            "rendered as zero activity. This is the structural form of the distinction "
            "`note` states in prose - present so a consumer never has to parse the prose to "
            "get it right.\n\n"
            "The coverage half of that condition is load-bearing: a sweep that completed "
            "over the per-runtime groups but was refused `aws/spans` did finish a query, and "
            "its zero still says nothing about the window, because half the estate was never "
            "asked. Such a response reports window_queried=False with "
            "source=partial-coverage and coverage.complete=False. A response with rows is "
            "not affected - spans that were found were found."
        ),
    )
    latest_span_at: Optional[str] = Field(
        None,
        description=(
            "Newest event timestamp across the span log groups that were READ (ISO 8601, "
            "UTC), established by one DescribeLogStreams call per group - NOT by a scan. "
            "Its only job is to answer the question an empty window raises: does data "
            "exist at all, just outside the window? None means that question was not "
            "answered, which is itself reported in `note` rather than being left to look "
            "like 'no data'. When any per-group probe failed this is a FLOOR (an unprobed "
            "group may hold something newer) and `note` says so."
        ),
    )


# ─────────────────────────── Session grain ───────────────────────────
#
# The rung between agent and trace. `session.id` was already carried on every span and
# rendered per row, but nothing rolled it up, so "what did this session do and what did it
# cost" could not be asked. Built entirely from the spans the trace fetch ALREADY
# returned - no extra AWS call - which is also the limit on what it can claim: a session
# whose spans fell outside the window or past the row limit is partial, and says so.


class AgentSession(BaseModel):
    """One AgentCore runtime session, rolled up from its spans.

    WHY THE TOKEN FIELDS ARE NOT A SINGLE SUM. Token counts NEST, measured live on
    2026-10-30:

        invoke_agent Strands Agents   in=2202      <- the whole-invocation total
        |- chat              INTERNAL in=1467  --. the same model call,
        |  '- chat <model>   CLIENT   in=1467  --' reported twice
        '- chat              INTERNAL in=735   --.
           '- chat <model>   CLIENT   in=735   --'

    1467 + 735 == 2202, so the framework span is the sum of its children AND the INTERNAL
    `chat` wrapper duplicates the CLIENT span beneath it. `SUM(input_tokens)` over those
    five spans returns 6,606 for a session that used 2,202 - a 3x overstatement that would
    render under a Live badge. So exactly ONE layer is summed (the CLIENT model calls, the
    requests that actually left the process) and the framework's own figure is carried
    separately as an independent cross-check rather than averaged, reconciled or hidden.
    """

    session_id: str
    agent_ids: List[str] = Field(
        default_factory=list,
        description=(
            "Every agent that emitted a span in this session, sorted. Usually one. More "
            "than one is the cross-agent hop case - a traceId does survive "
            "InvokeAgentRuntime between runtimes - so this is a list rather than a scalar "
            "to avoid silently dropping the second agent."
        ),
    )
    trace_count: int = 0
    span_count: int = 0
    started_at: Optional[str] = Field(
        None,
        description=(
            "Earliest span timestamp IN THE RETURNED SET, not the session's true start. "
            "A session older than the window is truncated and this is a ceiling."
        ),
    )
    ended_at: Optional[str] = Field(
        None, description="Latest span timestamp in the returned set. A floor, for the same reason."
    )
    root_latency_ms: Optional[float] = Field(
        None,
        description=(
            "Duration of the longest ROOT span in the session - the closest thing to "
            "end-to-end session latency that is actually measured. None when no root span "
            "was returned, which is NOT a zero-duration session: it means the root fell "
            "outside the window or past the row limit. Never sum child latencies for this; "
            "children run inside their parents and the total would exceed the real elapsed "
            "time."
        ),
    )
    model_call_count: int = Field(
        0,
        description=(
            "CLIENT spans naming a model - the model requests that left the process. The "
            "INTERNAL framework wrapper around each one is deliberately not counted, or "
            "every model call would read as two."
        ),
    )
    model_input_tokens: Optional[int] = Field(
        None,
        description=(
            "Sum of `input_tokens` over the CLIENT model spans ONLY - see the class "
            "docstring for why summing every span triples it. None means no model span in "
            "this session reported a token count, which is not the same as a session that "
            "consumed zero tokens. Read `spans_reporting_tokens` alongside it: a sum over "
            "2 of 5 model calls is a floor, not a total."
        ),
    )
    model_output_tokens: Optional[int] = Field(
        None, description="Sum of `output_tokens` over the CLIENT model spans only. None, never 0, when unreported."
    )
    spans_reporting_tokens: int = Field(
        0,
        description=(
            "How many of the CLIENT model spans actually carried token attributes. With "
            "`model_call_count` this is the coverage of the sums above: equal means the sum "
            "is complete, lower means it is a FLOOR, and a consumer must not present a "
            "partial sum as a session total."
        ),
    )
    framework_reported_input_tokens: Optional[int] = Field(
        None,
        description=(
            "The `invoke_agent` framework span's OWN `input_tokens`, which the framework "
            "reports as the whole-invocation total. Carried as an INDEPENDENT second "
            "measurement of the same quantity, not blended with the summed figure. None "
            "when no framework span was returned or it reported no tokens."
        ),
    )
    token_totals_agree: Optional[bool] = Field(
        None,
        description=(
            "Whether the summed CLIENT total equals the framework's reported total. None "
            "when either side is missing, so it cannot be read as agreement. False is a "
            "real signal and must not be hidden: it means the session is partial (spans "
            "past the row limit) or the two layers genuinely disagree, and either way the "
            "numbers should not be presented as one authoritative total."
        ),
    )
    estimated_cost_usd: Optional[float] = Field(
        None,
        description=(
            "USD for this session's measured model tokens, priced through "
            "`core/model_pricing.price_tokens` - the single rate table for the backend, so "
            "this figure cannot disagree with the rest of the product.\n\n"
            "Priced PER SPAN off that span's own `gen_ai.request.model`, never off one "
            "session-level model guess: a session may call more than one model, and the "
            "rates differ by up to 6x across the table.\n\n"
            "None means NOTHING was priceable - no model span, or no rate for the models "
            "used. It never means free. `0.0` means the session measurably consumed zero "
            "priced tokens, which is a real result (a guardrail-blocked call consumes "
            "none). Read `cost_is_floor` and `cost_rate_provenance` before displaying this."
        ),
    )
    cost_rate_provenance: Optional[str] = Field(
        None,
        description=(
            "`verified` only when EVERY rate used traces to a named AWS source; "
            "`best_known` when any one of them does not. Deliberately pessimistic: one "
            "unverifiable rate makes the whole total an estimate, because the total cannot "
            "be more trustworthy than its weakest input. None when nothing was priced.\n\n"
            "A `best_known` total MUST be presented as an estimate. Current-generation "
            "Claude models are Marketplace-billed and absent from the AWS Price List API, "
            "so this is a live distinction and not a theoretical one - the governed fleet's "
            "`us.amazon.nova-pro-v1:0` IS verified, several Claude ids are not."
        ),
    )
    cost_is_floor: bool = Field(
        False,
        description=(
            "True when `estimated_cost_usd` understates what the session actually cost, for "
            "either of two reasons: a priced leg had no measured token count (so it was "
            "priced at $0.00, which the number alone cannot distinguish from a measured "
            "zero - see `model_pricing.unmeasured_priced_legs`), or some model calls "
            "reported no tokens at all. A floor must never be rendered as a total."
        ),
    )
    unpriced_model_ids: List[str] = Field(
        default_factory=list,
        description=(
            "Models this session called for which the rate table has NO entry, sorted. "
            "Their tokens are measured but contribute nothing to `estimated_cost_usd`, so a "
            "non-empty list here means the cost omits real usage. Surfaced rather than "
            "silently dropped - omitting a model from a cost total with no disclosure is "
            "the failure this field exists to prevent."
        ),
    )
    tool_invocations: int = Field(
        0, description="Count of `execute_tool` spans - tool CALLS, including the same tool twice."
    )
    tool_names: List[str] = Field(
        default_factory=list, description="Distinct tool names invoked, sorted."
    )
    error_count: int = Field(
        0, description="Spans whose OTel status reported a failure. 0 here is a measured zero."
    )
    log_stream_prefixes: List[str] = Field(
        default_factory=list,
        description=(
            "DescribeLogStreams PREFIXES that reach this session's runtime logs, to be "
            "tried IN ORDER. This is the one genuinely non-inferential multi-hop join in "
            "the telemetry - the span's `session.id` is byte-identical to the session "
            "segment of the stream name - and it costs no API call, being derived from the "
            "session id and the session's own earliest span date.\n\n"
            "TWO FORMATS COEXIST IN THE SAME LOG GROUP, verified live on 2026-10-30 in one "
            "group holding both:\n"
            "  modern  `runtime-logs-<session>`                       <- matches today\n"
            "  legacy  `<YYYY/MM/DD>/[runtime-logs-<session>]<uuid>`  <- older streams\n"
            "The modern form is emitted first because it is what current invocations "
            "produce. Only the legacy form was documented in this codebase, and building "
            "just that one returned ZERO streams for every live session - a join key that "
            "silently matches nothing. Try each until one returns a stream; do not assume "
            "the first is correct.\n\n"
            "These are PREFIXES, not stream names: the legacy form carries a trailing uuid. "
            "A bare session id matches neither (checked: returns []), which is why neither "
            "entry is the id alone. Empty list means no prefix could be built."
        ),
    )


class AgentSessionsResponse(BaseModel):
    """Sessions rolled up from the span set, with the span set's own caveats inherited.

    `live`, `source`, `note`, `coverage` and `window_queried` are passed through from the
    trace fetch unchanged, because this endpoint adds no new measurement and must not
    launder the original's uncertainty: if the spans were a partial read, so are these
    sessions, and `truncated` below says whether the row limit was the binding constraint.
    """

    sessions: List[AgentSession] = Field(default_factory=list)
    total_count: int = 0
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None
    coverage: Optional[SpanLogGroupCoverage] = None
    window_queried: bool = False
    spans_considered: int = Field(
        0, description="How many spans the rollup read. The denominator for everything above."
    )
    spans_without_session: int = Field(
        0,
        description=(
            "Spans carrying no `session.id`. Counted and EXCLUDED, never grouped: an "
            "empty-string session key would join every unattributed span into one "
            "fictitious session. A non-zero value here means the session view is missing "
            "activity that the trace view shows."
        ),
    )
    truncated: bool = Field(
        False,
        description=(
            "True when the underlying span query hit its row limit, so at least one session "
            "is certainly incomplete and the counts and sums are floors. Separate from "
            "`coverage.complete`, which is about which log GROUPS were read."
        ),
    )


# ─────────────────────────── Ceilings: cap it, alert on it ───────────────────────────
#
# Amazon Bedrock has NO per-tenant or per-application hard cap - its native TPM/RPM quotas
# are per account, Region and model, so they cannot express "this agent may spend this
# much". Everything here is therefore an OBSERVATION against a configured number, and the
# response says outright what can and cannot actually stop traffic. See
# core/token_ceilings.py for the two enforcement points that do exist and their limits.


class AgentCeilingRow(BaseModel):
    """One agent's measured usage against its configured ceilings.

    THE ASYMMETRY THIS MODEL EXISTS TO CARRY. Measured usage from spans is a FLOOR
    whenever token coverage is partial or the span row limit was hit. A floor can PROVE a
    breach - if the floor already exceeds the ceiling, the real figure does too - but can
    never prove compliance, because the unmeasured remainder could be any size.

    So `token_status == "ok"` is NOT a compliance statement unless
    `measurement_is_complete` is also true, and `*_claim_is_sound` states that per
    verdict rather than leaving a consumer to recombine the flags correctly.
    """

    agent_id: str
    session_count: int = 0
    measured_input_tokens: Optional[int] = Field(
        None, description="Summed over this agent's sessions. None means nothing measured, never zero usage."
    )
    measured_output_tokens: Optional[int] = None
    measured_cost_usd: Optional[float] = Field(
        None, description="Summed over this agent's sessions, tokens x rate card. Not billed spend."
    )
    measurement_is_complete: bool = Field(
        False,
        description=(
            "True only when EVERY session for this agent had complete token coverage and "
            "the span query was not truncated. False makes every non-breach verdict below "
            "unsound as a compliance claim."
        ),
    )
    token_ceiling: Optional[float] = Field(
        None, description="Window ceiling in tokens (the configured DAILY ceiling x window days). None when unconfigured."
    )
    token_status: str = Field(
        "unconfigured",
        description="unconfigured | unmeasured | ok | warn | critical | breached. `unconfigured` is NOT a pass.",
    )
    token_fraction: Optional[float] = Field(
        None, description="measured / ceiling, unclamped. None when either side is missing."
    )
    token_claim_is_sound: bool = Field(
        False,
        description=(
            "Whether `token_status` may be presented as a statement about reality. True "
            "for a breach regardless of coverage, and for a non-breach ONLY when the "
            "measurement is complete."
        ),
    )
    token_note: str = ""
    cost_ceiling: Optional[float] = Field(
        None, description="Window ceiling in USD (configured DAILY ceiling x window days)."
    )
    cost_status: str = "unconfigured"
    cost_fraction: Optional[float] = None
    cost_claim_is_sound: bool = False
    cost_note: str = ""


class TokenCeilingsResponse(BaseModel):
    """Per-agent usage against ceilings, plus an honest statement of what can enforce them.

    `enforcement_available` is the field that keeps this surface from implying a control it
    does not have. Alerting on a ceiling and ENFORCING one are different capabilities, and
    on the AgentCore fleet only the first exists.
    """

    rows: List[AgentCeilingRow] = Field(default_factory=list)
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None
    window_queried: bool = False
    truncated: bool = Field(
        False, description="The span query hit its row limit, so every measured figure here is a floor."
    )
    agents_with_ceilings: int = 0
    agents_without_ceilings: int = Field(
        0, description="Agents with measured usage and NO configured ceiling - unassessed, not compliant."
    )
    breached: int = 0
    enforcement_available: bool = Field(
        False,
        description=(
            "Whether anything in this deployment can actually STOP spend for these agents. "
            "False for the AgentCore fleet: those agents call bedrock-runtime directly with "
            "boto3, so no gateway sees the call and no budget applies. The LiteLLM gateway "
            "DOES enforce (alert at 80%, HTTP 429 at 100%, per-key RPM/TPM via "
            "services/budget_enforcement.py) but only for traffic routed through it. The "
            "agent kill switch stops an AGENT, not its spend. Bedrock itself offers no "
            "per-agent cap at all."
        ),
    )
    enforcement_note: str = ""


class CeilingAlarmPlanResponse(BaseModel):
    """What an alarm run would do, or did. DRY RUN unless `dry_run` is False.

    `dry_run` is first and is the field a reader must check before anything else: the same
    shape is returned whether or not anything was written, and `applied` is the only
    evidence that it was.
    """

    dry_run: bool = Field(
        True,
        description=(
            "True when NOTHING was written to CloudWatch. The default posture, matching "
            "the kill switch: an action that changes an account states its intent first."
        ),
    )
    applied: List[str] = Field(
        default_factory=list,
        description="Alarms actually written. Empty on a dry run, by construction.",
    )
    apply_errors: List[str] = Field(
        default_factory=list,
        description=(
            "Per-alarm failures during apply, as `name: error_code`. A partial apply is a "
            "real outcome and is reported rather than rolled back - a half-created alarm "
            "set is still better evidence than none, and silently discarding the "
            "successes would hide what the account now contains."
        ),
    )
    to_create: List[str] = Field(default_factory=list)
    to_update: List[str] = Field(
        default_factory=list,
        description=(
            "Alarms that exist with a DIFFERENT threshold, comparison or period. Kept "
            "apart from `to_create` because the risks differ: a create is additive, an "
            "update changes when an existing alarm fires."
        ),
    )
    unchanged: List[str] = Field(default_factory=list)
    orphaned: List[str] = Field(
        default_factory=list,
        description=(
            "AVA-owned alarms for subjects no longer in the window. NAMED, never "
            "auto-deleted: a subject can be absent because it was idle, and deleting its "
            "alarm would remove the control evidence at the moment it went quiet."
        ),
    )
    specs: List[dict] = Field(
        default_factory=list,
        description=(
            "Every proposed alarm in full, each carrying its own `limitation` string. "
            "Rendered for approval, so a reader sees what the alarm cannot tell them "
            "before agreeing to create it."
        ),
    )
    subjects_without_ceilings: List[str] = Field(
        default_factory=list,
        description=(
            "Models and agents skipped because no ceiling is configured, each naming the "
            "variable that would configure it. There is no default anywhere in this path: "
            "an alarm threshold nobody chose is worse than no alarm."
        ),
    )
    existing_ai_alarms: int = Field(
        0, description="AVA-owned alarms already present. Zero means this account has none yet."
    )
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None


class InferenceProfilePlanResponse(BaseModel):
    """What a profile run would do, or did. DRY RUN unless `dry_run` is False.

    THE FIELD TO READ FIRST IS `attribution_is_live`, not the counts. Creating profiles
    buys NOTHING on its own: the agents must invoke through the profile ARN before any
    metric or tagged dollar appears. A surface that reports "12 profiles created" as
    progress is reporting setup as outcome.
    """

    dry_run: bool = True
    applied: List[str] = Field(default_factory=list)
    apply_errors: List[str] = Field(default_factory=list)
    to_create: List[str] = Field(default_factory=list)
    existing: List[str] = Field(default_factory=list)
    orphaned: List[str] = Field(
        default_factory=list,
        description=(
            "AVA-owned profiles no longer wanted. NAMED, never deleted - a profile spend "
            "has been billed through is the only record of that attribution, so deleting "
            "it destroys history that cannot be rebuilt. There is no delete path."
        ),
    )
    unbuildable: List[str] = Field(
        default_factory=list,
        description=(
            "Measured (agent, model) pairs with no source ARN for the model. Named rather "
            "than guessed: `modelSource.copyFrom` must reference a real profile or model, "
            "and a fabricated ARN fails at create time with an error that reads like a "
            "permissions problem."
        ),
    )
    specs: List[dict] = Field(default_factory=list)
    attribution_is_live: bool = Field(
        False,
        description=(
            "Whether traffic is ACTUALLY flowing through profiles, evidenced by CloudWatch "
            "metric series dimensioned by one - not by how many profiles exist."
        ),
    )
    attribution_reason: str = ""
    application_profiles_existing: int = 0
    window_days: int = 7
    live: bool
    source: str
    note: Optional[str] = None


class AttributionGate(BaseModel):
    key: str
    label: str
    state: str = Field(..., description="met | unmet | unknown. `unknown` is NOT met.")
    detail: str
    remedy: str = ""
    blocking: bool


class AttributionReadinessResponse(BaseModel):
    """Why per-agent Bedrock cost is pro-rata, and the ordered list of what would fix it.

    Exists because the honest per-agent figure today is a pro-rata share: an `InvokeModel`
    call is not a tagged resource, so Bedrock spend lands on the account with no agent
    attached. Rather than leave that as a footnote on a cost chart, this names each
    prerequisite and its measured state.
    """

    ready: bool = Field(
        False,
        description=(
            "True only when EVERY gate is met. An `unknown` gate keeps this false, because "
            "a gate AVA could not read is not a satisfied one - and assuming otherwise "
            "reports AVA's own blindness as the account being configured."
        ),
    )
    verdict: str = Field(
        "", description="One sentence naming the FIRST thing to fix. Gates are sequential."
    )
    gates: List[AttributionGate] = Field(default_factory=list)
    unattributed_spend_usd: Optional[float] = Field(
        None, description="Bedrock spend in the window - the figure currently split pro-rata."
    )
    window_days: int = 30
    application_profiles: int = 0
    profile_metric_series: int = 0
    live: bool
    source: str
    note: Optional[str] = None


# ─────────────────── Detailed AgentCore Resource Lists ───────────────────


class Gateway(BaseModel):
    """Detailed gateway resource from AgentCore."""

    gateway_id: str
    name: str
    status: str
    description: Optional[str] = None
    protocol_type: Optional[str] = None
    authorization_type: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class GatewaysListResponse(BaseModel):
    """Full list of AgentCore gateways."""

    gateways: List[Gateway] = Field(default_factory=list)
    total: int = 0
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


class GatewayTarget(BaseModel):
    """Detailed gateway target resource."""

    target_id: str
    gateway_id: str
    name: str
    status: str
    target_type: Optional[str] = None
    description: Optional[str] = None
    endpoint_url: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class GatewayTargetsListResponse(BaseModel):
    """Full list of gateway targets across all gateways."""

    targets: List[GatewayTarget] = Field(default_factory=list)
    total: int = 0
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


class PolicyEnginePolicySummary(BaseModel):
    """One Cedar policy held by an AgentCore policy engine (ListPolicySummaries).

    `enforcement_mode` is the only field on this surface that says anything about whether a
    policy is capable of denying a request. The AWS enum is `ACTIVE | LOG_ONLY`, verified
    against the botocore service model: ACTIVE means a deny decision is returned to the
    caller, LOG_ONLY means the decision is recorded and the request proceeds. `status` is a
    separate axis (CREATING / ACTIVE / UPDATING / DELETING / *_FAILED) and describes the
    resource lifecycle, not enforcement — a policy can be `status: ACTIVE` and
    `enforcement_mode: LOG_ONLY`, which enforces nothing.

    Optional rather than defaulted: a policy whose enforcement mode AWS did not report is
    UNKNOWN. Defaulting it to either enum member would invent the answer in the one field
    a reader consults to decide whether anything is being blocked.

    The policy BODY is deliberately not carried. `ListPolicySummaries` does not return it
    (`ListPolicies` does), and the point of using the summaries operation is that this is a
    posture read, not a policy export.
    """

    policy_id: str
    name: str
    status: Optional[str] = None
    enforcement_mode: Optional[str] = Field(
        default=None,
        description=(
            "AWS `enforcementMode`: ACTIVE (a deny is returned to the caller) or LOG_ONLY "
            "(the decision is logged and the request proceeds). None means AWS did not "
            "report it — unknown, NOT 'not enforcing'."
        ),
    )
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class PolicyEngine(BaseModel):
    """Detailed policy engine resource from AgentCore, with its policy population.

    THE ENGINE-LEVEL FIELDS DO NOT ANSWER THE ENFORCEMENT QUESTION, which is why the
    policy fields below exist. `status: ACTIVE` on an engine means the engine resource
    exists and is usable; it says nothing about how many policies it holds or whether any
    of them can deny. A surface reading only `name` + `status` could report "1 engine,
    ACTIVE" over an engine holding zero policies, or holding only LOG_ONLY ones, and be
    literally correct while leaving the reader with the opposite impression. So
    `ListPolicySummaries` is folded in per engine and the enforcement split is published
    beside the roster.

    Every count here is Optional and defaults to None because None and 0 are different
    answers: None means ListPolicySummaries was not reached or was refused for this engine,
    0 means it answered and the engine holds no policy. A refused read published as 0 would
    read as "this engine enforces nothing", which is a finding, not a gap.
    """

    policy_engine_id: str
    name: str
    status: str
    description: Optional[str] = None
    policy_store_id: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None

    # ── Policy population (ListPolicySummaries, per engine) ──
    policies: List[PolicyEnginePolicySummary] = Field(
        default_factory=list,
        description=(
            "Policies read for this engine. Empty with `policies_read=False` means the "
            "read did not happen — not that the engine is empty."
        ),
    )
    policies_read: bool = Field(
        default=False,
        description=(
            "Whether ListPolicySummaries answered for THIS engine. False makes every count "
            "below None. Per-engine rather than per-response: one engine's read can be "
            "refused while another's succeeds, and the response-level `live` flag cannot "
            "express that."
        ),
    )
    policy_count: Optional[int] = Field(
        default=None, description="Policies held. None when `policies_read` is False."
    )
    enforcing_policy_count: Optional[int] = Field(
        default=None,
        description=(
            "Policies at enforcementMode ACTIVE — the ones capable of returning a deny. "
            "None when unread. Does NOT mean any request has traversed them."
        ),
    )
    log_only_policy_count: Optional[int] = Field(
        default=None,
        description="Policies at enforcementMode LOG_ONLY (decision recorded, request proceeds).",
    )
    unknown_mode_policy_count: Optional[int] = Field(
        default=None,
        description=(
            "Policies whose enforcementMode AWS did not report. Kept separate so they are "
            "never folded into either side of the enforcing/log-only split."
        ),
    )
    policies_truncated: bool = Field(
        default=False,
        description=(
            "The ListPolicySummaries walk for this engine stopped at its bound, so the "
            "counts above are floors."
        ),
    )


class PolicyEnginesListResponse(BaseModel):
    """Full list of AgentCore policy engines, with their policy populations.

    WHAT THIS RESPONSE DOES AND DOES NOT CLAIM. It is an INVENTORY of policy engines and
    the policies they hold, including each policy's declared `enforcement_mode`. It is NOT
    a statement that any traffic has been authorized, denied, or even evaluated. There is no
    decision count on this response and there deliberately is not one: decisions are in
    CloudWatch, no AVA route reports them, and `enforcementMode: ACTIVE` over a gateway that
    nothing calls enforces nothing in practice.

    Any consumer must therefore render this as "policies exist and declare this mode", never
    as "our traffic is enforced". Two specific confusions to avoid:

      * This is `bedrock-agentcore`, NOT Amazon Verified Permissions. The two share the
        Cedar policy language and nothing else. `risk/PolicyAsCode.tsx` renders Verified
        Permissions and its header comment guards against borrowing either surface's posture
        for the other.
      * AVA is an OBSERVER here. It makes zero `IsAuthorized` calls repo-wide; every
        decision this engine has ever made was made by AWS inside the gateway.
    """

    policy_engines: List[PolicyEngine] = Field(default_factory=list)
    total: int = 0
    total_policies: Optional[int] = Field(
        default=None,
        description=(
            "Policies summed across engines whose policy read succeeded. None when no "
            "engine's policies could be read at all — never 0, which would assert an "
            "estate with no policies in it."
        ),
    )
    total_enforcing_policies: Optional[int] = Field(
        default=None,
        description=(
            "Policies at enforcementMode ACTIVE, summed across engines that answered. "
            "A capability of the policies, NOT evidence that any request was evaluated."
        ),
    )
    engines_with_read_policies: int = Field(
        default=0,
        description=(
            "Engines that contributed a counted policy population to the totals above. "
            "The measured half of the pair: `engines_with_read_policies + "
            "engines_with_unread_policies == total`, so a reader can see what fraction of "
            "the estate the totals actually cover instead of inferring it."
        ),
    )
    engines_with_unread_policies: int = Field(
        default=0,
        description=(
            "Engines that contributed nothing to the totals above — ListPolicySummaries "
            "did not answer, was never reached (id missing, or the engine fan-out hit its "
            "cap or time budget), or answered without a usable count. When non-zero every "
            "total above is a FLOOR, and those engines' policy counts are unknown, not zero."
        ),
    )
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


class WorkloadIdentity(BaseModel):
    """Detailed workload identity resource from AgentCore.

    AgentCore workload (machine) identities carry NO IAM resource scoping. The
    only resource-ish field is `oauth2_return_urls` — the OAuth2 redirect
    allow-list from GetWorkloadIdentity (usually empty). Real agent resource
    permissions come from each agent's IAM execution role, not the identity.
    """

    name: str
    workload_identity_id: Optional[str] = None
    description: Optional[str] = None
    created_at: Optional[str] = None
    oauth2_return_urls: List[str] = Field(default_factory=list)
    # Back-compat only; AgentCore workload identities do not carry IAM resource
    # scoping, so this is always None (the list/detail APIs never populate it).
    allowed_resources: Optional[List[str]] = None


class WorkloadIdentitiesListResponse(BaseModel):
    """Full list of AgentCore workload identities."""

    workload_identities: List[WorkloadIdentity] = Field(default_factory=list)
    total: int = 0
    live: bool
    source: str
    note: Optional[str] = None
    regions: Optional[RegionProvenance] = Field(
        default=None,
        description=(
            "Which governed regions this aggregate covers. When `unreachable` is "
            "non-empty every total here is a floor, not a count."
        ),
    )


# ─────────────────── Observability setup: the ACT and its subject set ───────────────────
#
# `POST /govern/agentcore/enable-tracing/{agent_id}` and
# `POST /govern/agentcore/enable-transaction-search` are both real, both ADMIN-gated, and
# were reachable from NOTHING - zero frontend call sites, measured 2026-11-01. This
# response is the read that makes them targetable: an act offered against the wrong
# subject set writes to AWS for no reason, and `enable-tracing` creates a log group, a
# delivery source, a destination and a delivery.
#
# The arithmetic lives in `core/observability_delivery.py`.


class RuntimeDeliveryRow(BaseModel):
    """One AgentCore runtime's log/trace delivery state."""

    runtime_name: str
    #: The delivery-source key its sources are named under, or null when it has none.
    #: Differs from `runtime_name` because the runtime id is appended and a `_mem` variant
    #: exists, e.g. `dora_specialist` -> `dora_specialist_mem-sDGrKkGvme`.
    delivery_key: Optional[str] = None
    has_logs_source: bool = False
    has_traces_source: bool = False
    #: Sources that exist but are linked by NO delivery, so they emit nowhere while
    #: looking configured. A source is not a delivery.
    undelivered_sources: List[str] = Field(default_factory=list)


class ObservabilitySetupResponse(BaseModel):
    """Measured observability setup, and the subject set for the two enable acts.

    THE FIELD TO READ FIRST IS `runtimes_without_delivery` - that is what the per-agent
    act applies to. `transaction_search_enabled` is account-wide and THREE-STATE; null
    means the read did not answer, which is neither on nor off.
    """

    transaction_search_enabled: Optional[bool] = Field(
        None,
        description=(
            "True only when the X-Ray trace segment destination is CloudWatchLogs AND its "
            "status is ACTIVE. False for AWS's default 'XRay' destination, which is a "
            "MEASURED off. NULL when xray:GetTraceSegmentDestination did not answer - "
            "reporting false there would offer an account-wide write against an unknown "
            "state, and reporting true is what the hardcoded string this replaces did. "
            "Measured 2026-11-01 in us-east-1: CloudWatchLogs / ACTIVE."
        ),
    )
    transaction_search_note: str = ""
    transaction_search_destination: Optional[str] = None
    transaction_search_status: Optional[str] = None

    runtimes: List[RuntimeDeliveryRow] = Field(default_factory=list)
    runtimes_total: int = 0
    runtimes_complete: int = Field(
        0,
        description=(
            "Both logs AND traces sources present, with every source linked to a "
            "delivery. The only bucket that means observability is actually wired."
        ),
    )
    runtimes_partial: int = Field(
        0,
        description=(
            "Has at least one source but is not complete. NOT in the act subject set: "
            "re-running enable would create a duplicate source."
        ),
    )
    runtimes_without_delivery: List[str] = Field(
        default_factory=list,
        description=(
            "THE ACT SUBJECT SET for enable-tracing. Measured 3 of 31 on 2026-11-01: "
            "agenticdetectiveprobe_telemetryprobe, agenticdetectiveprobe_telemetryprobe311, "
            "ava_strands_eval."
        ),
    )
    undelivered_sources: List[str] = Field(
        default_factory=list,
        description=(
            "Delivery sources with no delivery linking them - configured-looking and "
            "inert. Measured 3 of 93."
        ),
    )
    delivery_sources_total: int = 0
    cloudwatch_owned_sources: int = Field(
        0,
        description=(
            "`WdDeliverySource-<digits>` sources CloudWatch creates for itself. They "
            "belong to no agent and are counted apart rather than parsed as one."
        ),
    )
    naming_conventions_seen: List[str] = Field(
        default_factory=list,
        description=(
            "Which source-name suffix conventions are in use: 'source' is what "
            "enable_tracing creates, 'src' is pre-existing tooling. BOTH are recognised - "
            "a read keyed only on 'source' misses 19 of 45 agents and offers the act to "
            "runtimes that already have delivery."
        ),
    )
    live: bool = False
    source: str = ""
    note: Optional[str] = None

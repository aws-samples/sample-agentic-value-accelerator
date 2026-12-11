"""Govern X-Ray - distributed tracing models.

Surfaces trace summaries, service graphs, and trace details for whatever is
instrumented with AWS X-Ray in the configured region. These models used to be
described as "agent observability": AgentCore runtimes do not emit X-Ray segments,
so nothing here is agent-fleet coverage and no field should be read that way.
"""

from __future__ import annotations

from typing import List, Optional

from pydantic import BaseModel, Field


class TraceSummary(BaseModel):
    """Summary of a single trace."""

    trace_id: str = Field(..., description="X-Ray trace ID")
    duration: Optional[float] = Field(None, description="Trace duration in seconds")
    response_time: Optional[float] = Field(None, description="Response time in seconds")
    has_fault: bool = False
    has_error: bool = False
    has_throttle: bool = False
    is_partial: bool = False
    http_status: Optional[int] = None
    http_method: Optional[str] = None
    http_url: Optional[str] = None
    service_ids: List[str] = Field(default_factory=list)
    annotations: dict = Field(default_factory=dict)
    users: List[str] = Field(default_factory=list)


class ServiceNode(BaseModel):
    """A node in the service graph."""

    name: str
    type: str = Field(..., description="Service type, e.g. 'AWS::Lambda', 'AWS::Bedrock'")
    edges: List[str] = Field(default_factory=list, description="Connected service names")
    response_time_avg_ms: Optional[float] = None
    # X-Ray splits failures into two buckets and they mean different things:
    #   ErrorStatistics = 4xx, the caller sent something wrong.
    #   FaultStatistics = 5xx, the service itself failed.
    # They are reported SEPARATELY rather than summed into one `error_rate`, because
    # `error_rate` is already on screen as "Error Rate" and quietly folding faults into
    # it would redefine a number operators already read. Both are None - never 0 - when
    # X-Ray omitted the bucket, so an unmeasured node cannot render as a healthy one.
    error_rate: Optional[float] = Field(
        None, description="Percent of requests in SummaryStatistics.ErrorStatistics (4xx)"
    )
    fault_rate: Optional[float] = Field(
        None, description="Percent of requests in SummaryStatistics.FaultStatistics (5xx)"
    )
    throughput: Optional[float] = None


class ServiceGraphResponse(BaseModel):
    """Service graph for the X-Ray instrumented services in the region.

    Not the agent fleet: AgentCore runtimes emit no X-Ray segments, so they never
    appear as nodes here and this graph must never be merged with fleet inventory.
    """

    services: List[ServiceNode] = Field(default_factory=list)
    start_time: str
    end_time: str
    live: bool
    source: str = "xray"
    note: Optional[str] = None


class TraceSegment(BaseModel):
    """A segment within a trace."""

    id: str
    name: str
    start_time: float
    end_time: Optional[float] = None
    duration_ms: Optional[float] = None
    error: bool = False
    fault: bool = False
    annotations: dict = Field(default_factory=dict)
    metadata: dict = Field(default_factory=dict)
    subsegments: List["TraceSegment"] = Field(default_factory=list)


TraceSegment.model_rebuild()


class TraceDetail(BaseModel):
    """Detailed trace with all segments."""

    trace_id: str
    duration_ms: Optional[float] = None
    segments: List[TraceSegment] = Field(default_factory=list)
    live: bool
    source: str = "xray"
    note: Optional[str] = None


class TraceSummaryResponse(BaseModel):
    """Response containing trace summaries."""

    traces: List[TraceSummary] = Field(default_factory=list)
    total: int = Field(
        0,
        description="Traces RETURNED in this response. Capped by the service's page limit, "
        "so it is not the number of traces in the window - see traces_processed_count.",
    )
    traces_processed_count: Optional[int] = Field(
        None,
        description="GetTraceSummaries TracesProcessedCount summed over the fetched pages: "
        "how many traces X-Ray actually scanned. None when X-Ray did not report it.",
    )
    truncated: bool = Field(
        False,
        description="True when the fetch hit its page cap, so `total` is a floor, not a count.",
    )
    max_traces: Optional[int] = Field(
        None, description="The cap that produced `truncated`, for an honest 'n of cap' label."
    )
    filter_expression: Optional[str] = Field(
        None, description="The X-Ray filter expression actually applied, echoed back."
    )
    has_faults: int = 0
    has_errors: int = 0
    start_time: str
    end_time: str
    live: bool
    source: str = "xray"
    note: Optional[str] = None


class FleetXRayCoverageResponse(BaseModel):
    """How much of the agent fleet actually emits X-Ray segments, measured.

    WHY THIS EXISTS. The service graph on this surface is real, live X-Ray data,
    but on this account the only X-Ray instrumented services in the governed
    region are a sample application - the AWS One Observability Workshop
    "PetAdoptions" stack (PetSite, PetSearch, petlistadoptions). Rendering that
    topology on a governance page, under a live badge and with no measured
    coverage statement beside it, invites the reader to believe it describes
    their governed estate. It does not. This response is the measured answer to
    the question the page should be answering: of the agents deployed in the
    region whose graph is shown, how many appear in it?

    EVERY COUNT IS SEPARATELY NULLABLE. None means that read FAILED and the
    value is unknown; 0 means the read succeeded and measured zero. Those two
    must never be confused - a failed fleet read rendered as "0 agents" would
    turn an outage into a clean bill of health.

    A ZERO HERE IS THE EXPECTED, CORRECT ANSWER and must not be presented as a
    defect: AgentCore runtimes do not emit X-Ray segments at all. Their
    OpenTelemetry spans go to a per-agent CloudWatch log group under
    /aws/bedrock-agentcore/runtimes/<agentRuntimeId>-DEFAULT, which is why
    `span_log_groups` is reported alongside - it says where the telemetry
    actually lands instead of leaving the zero unexplained.
    """

    region: str = Field(..., description="The single region measured; the same one the graph is read from.")

    # --- Denominator: agents actually deployed in THIS region -------------
    agentcore_runtimes: Optional[int] = Field(
        None, description="bedrock-agentcore-control:ListAgentRuntimes count. None = read failed."
    )
    bedrock_agents: Optional[int] = Field(
        None, description="bedrock-agent:ListAgents count. None = read failed."
    )
    agents_total: Optional[int] = Field(
        None,
        description=(
            "Sum of the two above, and None if EITHER failed - a partial denominator "
            "would understate coverage without saying so. 0 is a real measurement and "
            "means no agent is deployed in the region whose service graph is displayed."
        ),
    )

    # --- Numerator: of those, how many X-Ray actually saw ----------------
    agents_emitting_segments: Optional[int] = Field(
        None,
        description=(
            "Agents whose name matched a node in the region's X-Ray service graph. "
            "None when either the fleet read or the graph read failed."
        ),
    )
    graph_nodes: Optional[int] = Field(
        None,
        description=(
            "Non-client nodes in the region's service graph. Reported so a reader can "
            "see the graph is populated by something OTHER than the fleet."
        ),
    )
    unmatched_graph_nodes: Optional[int] = Field(
        None,
        description="graph_nodes minus agents_emitting_segments: nodes that are not governed agents.",
    )

    # --- Why a zero is a zero --------------------------------------------
    segment_destination: Optional[str] = Field(
        None,
        description=(
            "xray:GetTraceSegmentDestination Destination: 'XRay' or 'CloudWatchLogs'. This "
            "is the one-call honesty check on an empty graph - if an account routes segments "
            "to CloudWatchLogs, GetServiceGraph can be legitimately empty while "
            "instrumentation works fine, and reporting 'no coverage' would be wrong."
        ),
    )
    segment_destination_status: Optional[str] = Field(
        None, description="PENDING | ACTIVE for the destination above."
    )
    span_log_groups: Optional[int] = Field(
        None,
        description=(
            "Log groups under /aws/bedrock-agentcore/runtimes/ - where AgentCore spans "
            "actually land. None = the logs read failed."
        ),
    )
    span_log_groups_with_data: Optional[int] = Field(
        None,
        description=(
            "Of those, how many have storedBytes > 0. storedBytes answers 'is it empty' in "
            "the same call, with no DescribeLogStreams follow-up. Caveat: storedBytes is "
            "RETAINED volume, so 0 does not distinguish 'never written' from 'expired by "
            "retentionInDays' - it is reported as-is and not interpreted."
        ),
    )

    # --- Honest partial-read accounting ----------------------------------
    reads_measured: int = Field(0, description="How many of the independent reads answered.")
    reads_attempted: int = Field(0, description="How many were tried. live is a FLOOR unless these are equal.")

    live: bool = Field(
        ...,
        description=(
            "FLOOR, not a guarantee of completeness: true when at least one read answered. "
            "Compare reads_measured against reads_attempted before treating any count as whole."
        ),
    )
    source: str
    note: Optional[str] = None

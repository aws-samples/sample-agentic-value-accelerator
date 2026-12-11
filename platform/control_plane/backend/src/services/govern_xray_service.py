"""Govern X-Ray service - distributed tracing for the X-Ray instrumented estate.

Fetches trace summaries, service graphs, and trace details from AWS X-Ray.
Short TTL cache (2 min) since traces are recent data. Graceful fallback if
X-Ray is not enabled or not permitted.

Scope, because the header used to say "agent observability": this covers whatever
emits X-Ray segments in the configured region. AgentCore runtimes do not, so none
of them appear in the service graph and no response here is fleet coverage.

Failure accounting: X-Ray's SummaryStatistics carries TWO failure buckets and this
service reports both. ErrorStatistics (4xx) alone was reported for a long time, so a
node with OkCount 0 and FaultStatistics.TotalCount 364 published error_rate 0.0.
"""

from __future__ import annotations

import logging
import time
from datetime import datetime, timedelta, timezone

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from core.security_utils import sanitize_error_message
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_xray import (
    FleetXRayCoverageResponse,
    ServiceGraphResponse,
    ServiceNode,
    TraceDetail,
    TraceSegment,
    TraceSummary,
    TraceSummaryResponse,
)

logger = logging.getLogger(__name__)

_XRAY_TTL = 120  # 2 min cache
_MAX_TRACES = 100

# Fleet coverage fan-out. Caps are disclosed in the response note when they bite.
# All five reads share ONE deadline so a slow first call cannot starve the rest.
_COVERAGE_PAGE_CAP = 5
_COVERAGE_DEADLINE_S = 25.0
# GetServiceGraph rejects windows longer than 6 hours; 6 is the widest honest look.
_COVERAGE_WINDOW_HOURS = 6
# Where a traced AgentCore runtime's OpenTelemetry spans actually land. Matches
# the prefix govern_agentcore_service sweeps, so the two surfaces agree.
_AGENTCORE_SPAN_GROUP_PREFIX = "/aws/bedrock-agentcore/runtimes/"


def _statistics_rate(stats: dict, bucket_key: str, total_count: int) -> float | None:
    """Percent of `total_count` attributable to one X-Ray SummaryStatistics bucket.

    Returns None - never 0.0 - when there is no denominator or X-Ray omitted the bucket.
    X-Ray leaves FaultStatistics/ErrorStatistics out entirely for a node it has nothing
    to say about, and a fabricated 0.0% there renders as a healthy service on a node
    nobody measured.
    """
    if not total_count:
        return None
    bucket = stats.get(bucket_key)
    if not isinstance(bucket, dict):
        return None
    count = bucket.get("TotalCount")
    if count is None:
        return None
    return round(count / total_count * 100, 1)


class GovernXRayService:
    def __init__(self, region: str = "us-east-1"):
        self.region = region

    def get_trace_summaries(
        self, hours: int = 1, filter_expression: str | None = None
    ) -> TraceSummaryResponse:
        """Get recent trace summaries with optional filter."""

        def _fetch() -> TraceSummaryResponse:
            return self._fetch_trace_summaries(hours, filter_expression)

        cache_key = f"xray:summaries:{self.region}:{hours}:{filter_expression or 'all'}"
        result, cached_at = get_or_load(
            cache_key, _XRAY_TTL, _fetch, should_cache=lambda r: r.live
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

    def _fetch_trace_summaries(
        self, hours: int, filter_expression: str | None
    ) -> TraceSummaryResponse:
        try:
            xray = aws_clients.client("xray", self.region)
            end_time = datetime.now(timezone.utc)
            start_time = end_time - timedelta(hours=hours)

            params: dict = {
                "StartTime": start_time,
                "EndTime": end_time,
            }
            if filter_expression:
                params["FilterExpression"] = filter_expression

            traces: list[TraceSummary] = []
            paginator = xray.get_paginator("get_trace_summaries")

            # X-Ray reports how many traces it actually SCANNED per page. That is the
            # only honest denominator available: `len(traces)` is clamped at _MAX_TRACES,
            # so a capped window reads "100 of 100" however much was left unread.
            processed_count = 0
            processed_reported = False

            for page in paginator.paginate(
                **params, PaginationConfig={"MaxItems": _MAX_TRACES}
            ):
                page_processed = page.get("TracesProcessedCount")
                if page_processed is not None:
                    processed_reported = True
                    processed_count += page_processed
                for ts in page.get("TraceSummaries", []):
                    http = ts.get("Http", {}) or {}
                    traces.append(
                        TraceSummary(
                            trace_id=ts.get("Id", ""),
                            duration=ts.get("Duration"),
                            response_time=ts.get("ResponseTime"),
                            has_fault=ts.get("HasFault", False),
                            has_error=ts.get("HasError", False),
                            has_throttle=ts.get("HasThrottle", False),
                            is_partial=ts.get("IsPartial", False),
                            http_status=http.get("HttpStatus"),
                            http_method=http.get("HttpMethod"),
                            http_url=http.get("HttpURL"),
                            service_ids=[
                                s.get("Name", "") for s in ts.get("ServiceIds", [])
                            ],
                            annotations={
                                k: v[0].get("AnnotationValue", {}).get("StringValue", "")
                                if v else ""
                                for k, v in (ts.get("Annotations") or {}).items()
                            },
                            users=[u.get("UserName", "") for u in ts.get("Users", [])],
                        )
                    )

            return TraceSummaryResponse(
                traces=traces,
                total=len(traces),
                traces_processed_count=processed_count if processed_reported else None,
                truncated=len(traces) >= _MAX_TRACES,
                max_traces=_MAX_TRACES,
                filter_expression=filter_expression,
                has_faults=sum(1 for t in traces if t.has_fault),
                has_errors=sum(1 for t in traces if t.has_error),
                start_time=start_time.isoformat(),
                end_time=end_time.isoformat(),
                live=True,
            )

        except (ClientError, BotoCoreError) as e:
            logger.info("X-Ray unavailable: %s", e)
            end_time = datetime.now(timezone.utc)
            start_time = end_time - timedelta(hours=hours)
            code = (
                e.response.get("Error", {}).get("Code", "")
                if isinstance(e, ClientError)
                else ""
            )
            # A filter expression X-Ray cannot parse is a caller mistake, not a missing
            # integration. Reporting it as "X-Ray not enabled or not permitted" sends the
            # operator to fix IAM when the real problem is the expression we just sent.
            note = (
                f"X-Ray rejected the filter expression: {filter_expression}"
                if code == "InvalidRequestException" and filter_expression
                else "X-Ray not enabled or not permitted."
            )
            return TraceSummaryResponse(
                traces=[],
                total=0,
                # Nothing was scanned, so there is no processed count to report. Left None
                # rather than 0 so the UI cannot show a measured-looking denominator for a
                # call that never completed.
                traces_processed_count=None,
                truncated=False,
                max_traces=_MAX_TRACES,
                filter_expression=filter_expression,
                has_faults=0,
                has_errors=0,
                start_time=start_time.isoformat(),
                end_time=end_time.isoformat(),
                live=False,
                note=note,
            )

    def get_service_graph(self, hours: int = 1) -> ServiceGraphResponse:
        """Get the service graph for agent dependencies."""

        def _fetch() -> ServiceGraphResponse:
            return self._fetch_service_graph(hours)

        cache_key = f"xray:graph:{self.region}:{hours}"
        result, cached_at = get_or_load(
            cache_key, _XRAY_TTL, _fetch, should_cache=lambda r: r.live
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

    def _fetch_service_graph(self, hours: int) -> ServiceGraphResponse:
        try:
            xray = aws_clients.client("xray", self.region)
            # X-Ray GetServiceGraph rejects windows longer than 6 hours.
            hours = min(hours, 6)
            end_time = datetime.now(timezone.utc)
            start_time = end_time - timedelta(hours=hours)

            services: list[ServiceNode] = []
            paginator = xray.get_paginator("get_service_graph")

            # Collect all services first so edge ReferenceIds (integer indices into
            # the service list) can be resolved to connected service names.
            raw_services: list[dict] = []
            for page in paginator.paginate(StartTime=start_time, EndTime=end_time):
                raw_services.extend(page.get("Services", []))

            id_to_name = {
                s.get("ReferenceId"): s.get("Name", "unknown") for s in raw_services
            }

            for svc in raw_services:
                stats = svc.get("SummaryStatistics", {}) or {}
                # X-Ray Edges[].ReferenceId is an int index; resolve to service names.
                edges = [
                    id_to_name[e["ReferenceId"]]
                    for e in svc.get("Edges", [])
                    if e.get("ReferenceId") in id_to_name
                ]
                total_count = stats.get("TotalCount") or 0
                total_rt = stats.get("TotalResponseTime")  # cumulative seconds
                services.append(
                    ServiceNode(
                        name=svc.get("Name", "unknown"),
                        type=svc.get("Type", "unknown"),
                        edges=edges,
                        response_time_avg_ms=(
                            round(total_rt / total_count * 1000, 1)
                            if total_rt is not None and total_count
                            else None
                        ),
                        # This used to read ErrorStatistics (4xx) only and silently drop
                        # FaultStatistics (5xx) from the same parsed response. A node with
                        # OkCount 0 and FaultStatistics.TotalCount 364 - a total outage -
                        # therefore reported "0.0%" and rendered emerald. Both buckets are
                        # now carried, separately, because 4xx and 5xx have different owners.
                        error_rate=_statistics_rate(stats, "ErrorStatistics", total_count),
                        fault_rate=_statistics_rate(stats, "FaultStatistics", total_count),
                        throughput=stats.get("TotalCount"),
                    )
                )

            return ServiceGraphResponse(
                services=services,
                start_time=start_time.isoformat(),
                end_time=end_time.isoformat(),
                live=True,
            )

        except Exception as e:
            logger.info("X-Ray service graph unavailable: %s", e)
            end_time = datetime.now(timezone.utc)
            start_time = end_time - timedelta(hours=hours)
            return ServiceGraphResponse(
                services=[],
                start_time=start_time.isoformat(),
                end_time=end_time.isoformat(),
                live=False,
                note="X-Ray not enabled or not permitted.",
            )

    def get_trace_details(self, trace_ids: list[str]) -> list[TraceDetail]:
        """Get detailed trace information for specific trace IDs."""
        if not trace_ids:
            return []

        try:
            xray = aws_clients.client("xray", self.region)
            response = xray.batch_get_traces(TraceIds=trace_ids[:5])  # Max 5 per call

            details: list[TraceDetail] = []
            for trace in response.get("Traces", []):
                segments: list[TraceSegment] = []
                for seg in trace.get("Segments", []):
                    import json

                    doc = json.loads(seg.get("Document", "{}"))
                    segments.append(self._parse_segment(doc))

                duration_ms = None
                if segments:
                    min_start = min(s.start_time for s in segments)
                    max_end = max(
                        s.end_time or s.start_time for s in segments
                    )
                    duration_ms = (max_end - min_start) * 1000

                details.append(
                    TraceDetail(
                        trace_id=trace.get("Id", ""),
                        duration_ms=duration_ms,
                        segments=segments,
                        live=True,
                    )
                )

            return details

        except (ClientError, BotoCoreError) as e:
            logger.info("X-Ray batch_get_traces failed: %s", e)
            return [
                TraceDetail(
                    trace_id=tid,
                    segments=[],
                    live=False,
                    note="X-Ray not enabled or not permitted.",
                )
                for tid in trace_ids
            ]

    def _parse_segment(self, doc: dict) -> TraceSegment:
        """Parse a segment document into TraceSegment."""
        start = doc.get("start_time", 0)
        end = doc.get("end_time")
        subsegments = [
            self._parse_segment(sub) for sub in doc.get("subsegments", [])
        ]
        return TraceSegment(
            id=doc.get("id", ""),
            name=doc.get("name", "unknown"),
            start_time=start,
            end_time=end,
            duration_ms=(end - start) * 1000 if end else None,
            error=doc.get("error", False),
            fault=doc.get("fault", False),
            annotations=doc.get("annotations", {}),
            metadata=doc.get("metadata", {}),
            subsegments=subsegments,
        )

    # ------------------------------------------------------------------
    # Fleet X-Ray coverage
    # ------------------------------------------------------------------
    #
    # The service graph above answers "what is instrumented in this region".
    # It does NOT answer "is my agent fleet observable", and on this account the
    # two answers could not be further apart: the governed region's graph is
    # populated entirely by the AWS One Observability Workshop PetAdoptions
    # sample stack. This method measures the governance question directly so the
    # surface can lead with a measured answer instead of someone else's topology.
    #
    # Five independent reads, each allowed to fail on its own:
    #   bedrock-agentcore-control:ListAgentRuntimes   denominator (AgentCore)
    #   bedrock-agent:ListAgents                      denominator (classic)
    #   xray:GetServiceGraph                          numerator
    #   xray:GetTraceSegmentDestination               why a zero is a zero
    #   logs:DescribeLogGroups                        where telemetry really goes
    #
    # Deliberately NOT included: xray:GetSamplingRules and xray:GetSamplingTargets.
    # Sampling rules are match patterns (usually "*"), i.e. intent about what WOULD
    # be sampled if an instrumented client asked - a rule naming a service is not
    # evidence the service exists or emits, so it cannot contribute to coverage.
    # GetSamplingTargets additionally REQUIRES the caller to submit sampling
    # statistics documents as if it were an instrumented client, which pollutes
    # reservoir accounting; it is write-shaped and has no place in an audit read.

    def get_fleet_coverage(self) -> FleetXRayCoverageResponse:
        """Cached measurement of fleet X-Ray coverage for this region."""

        def _fetch() -> FleetXRayCoverageResponse:
            return self._fetch_fleet_coverage()

        result, cached_at = get_or_load(
            f"xray:fleetcoverage:{self.region}", _XRAY_TTL, _fetch,
            should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # model_copy for the same reason as the two readers above: ttl_cache
            # returns the object it still holds, so mutating note would append a
            # stamp per cache hit and grow the cached note without bound.
            result = result.model_copy(
                update={"note": f"{result.note} - {stamp}" if result.note else stamp}
            )
        return result

    def _drain(self, client, method: str, key: str, deadline: float):
        """Drain a nextToken-paginated listing under a page cap AND a wall deadline.

        Returns (items, truncated). `truncated` True means a nextToken survived, so
        the count built from these items is a FLOOR and the caller must disclose it.
        """
        items: list = []
        token = None
        for _ in range(_COVERAGE_PAGE_CAP):
            kwargs: dict = {"maxResults": 100}
            if token:
                kwargs["nextToken"] = token
            page = getattr(client, method)(**kwargs)
            items.extend(page.get(key) or [])
            token = page.get("nextToken")
            if not token or time.monotonic() > deadline:
                break
        return items, bool(token)

    def _fetch_fleet_coverage(self) -> FleetXRayCoverageResponse:
        # Timeouts only. retries={"max_attempts": 1} is deliberately NOT set here:
        # it measurably broke a working read elsewhere in this backend by turning a
        # transient throttle into a hard failure instead of letting botocore back off.
        cfg = BotoConfig(connect_timeout=5, read_timeout=25)

        notes: list[str] = []
        attempted = 0
        measured = 0
        deadline = time.monotonic() + _COVERAGE_DEADLINE_S

        runtime_names: set[str] | None = None
        agent_names: set[str] | None = None
        ac_count: int | None = None
        ba_count: int | None = None

        # --- 1. AgentCore runtimes (denominator) --------------------------
        attempted += 1
        try:
            ctl = aws_clients.client("bedrock-agentcore-control", self.region, config=cfg)
            raw, truncated = self._drain(ctl, "list_agent_runtimes", "agentRuntimes", deadline)
            if truncated:
                notes.append(
                    f"AgentCore runtime listing hit the {_COVERAGE_PAGE_CAP}-page cap or the "
                    f"{_COVERAGE_DEADLINE_S}s deadline, so the runtime count is a floor."
                )
            runtime_names = {
                str(r.get("agentRuntimeName") or "").strip().lower()
                for r in raw
                if r.get("agentRuntimeName")
            }
            ac_count = len(raw)
            measured += 1
        except (ClientError, BotoCoreError, AttributeError) as e:
            notes.append(
                "ListAgentRuntimes did not answer, so the AgentCore side of the fleet is "
                f"UNKNOWN (not zero): {sanitize_error_message(str(e))}"
            )

        # --- 2. Classic Bedrock agents (denominator) ----------------------
        attempted += 1
        try:
            ba = aws_clients.client("bedrock-agent", self.region, config=cfg)
            raw_a, truncated_a = self._drain(ba, "list_agents", "agentSummaries", deadline)
            if truncated_a:
                notes.append(
                    "Classic Bedrock agent listing hit its cap, so that count is a floor."
                )
            agent_names = {
                str(a.get("agentName") or "").strip().lower()
                for a in raw_a
                if a.get("agentName")
            }
            ba_count = len(raw_a)
            measured += 1
        except (ClientError, BotoCoreError, AttributeError) as e:
            notes.append(
                "ListAgents did not answer, so the classic-Bedrock side of the fleet is "
                f"UNKNOWN (not zero): {sanitize_error_message(str(e))}"
            )

        # agents_total is None unless BOTH halves answered. A half-read denominator
        # would silently understate the fleet and overstate coverage.
        agents_total: int | None = None
        fleet_names: set[str] | None = None
        if ac_count is not None and ba_count is not None:
            agents_total = ac_count + ba_count
            fleet_names = (runtime_names or set()) | (agent_names or set())

        # --- 3. Service graph (numerator) ---------------------------------
        attempted += 1
        graph_nodes: int | None = None
        node_names: set[str] | None = None
        try:
            xray = aws_clients.client("xray", self.region, config=cfg)
            # GetServiceGraph rejects windows longer than 6 hours.
            end_time = datetime.now(timezone.utc)
            start_time = end_time - timedelta(hours=_COVERAGE_WINDOW_HOURS)
            raw_services: list[dict] = []
            paginator = xray.get_paginator("get_service_graph")
            for page in paginator.paginate(StartTime=start_time, EndTime=end_time):
                raw_services.extend(page.get("Services") or [])
                if time.monotonic() > deadline:
                    notes.append(
                        f"Service graph pagination stopped at the {_COVERAGE_DEADLINE_S}s "
                        "deadline, so the node count is a floor."
                    )
                    break
            # Drop X-Ray's `client` pseudo-nodes: it records the caller side of every
            # root segment as a node carrying no SummaryStatistics and usually no name.
            # Counting them would inflate the graph and they can never be an agent.
            real = [s for s in raw_services if s.get("Type") != "client"]
            node_names = set()
            for s in real:
                for n in [s.get("Name")] + list(s.get("Names") or []):
                    if n:
                        node_names.add(str(n).strip().lower())
            graph_nodes = len(real)
            measured += 1
        except (ClientError, BotoCoreError) as e:
            notes.append(
                "GetServiceGraph did not answer, so X-Ray coverage of the fleet is UNKNOWN "
                f"(not zero): {sanitize_error_message(str(e))}"
            )

        # Intersection. Requires BOTH sides measured; otherwise the numerator is unknown.
        emitting: int | None = None
        unmatched: int | None = None
        if fleet_names is not None and node_names is not None:
            # Conservative match: a node counts for an agent when the names are equal
            # or one contains the other. X-Ray node names come from whatever the emitter
            # set as its service name, which is not guaranteed to equal the AgentCore
            # runtime name, so an exact-only match could undercount a genuinely
            # instrumented agent. Substring matching can only ever INFLATE the
            # numerator, which is the safe direction for a claim of "zero coverage".
            emitting = sum(
                1
                for a in fleet_names
                if a and any(a == n or a in n or n in a for n in node_names)
            )
            if graph_nodes is not None:
                unmatched = max(graph_nodes - emitting, 0)

        # --- 4. Where segments are routed at all --------------------------
        attempted += 1
        destination: str | None = None
        destination_status: str | None = None
        try:
            xray2 = aws_clients.client("xray", self.region, config=cfg)
            dest = xray2.get_trace_segment_destination()
            destination = dest.get("Destination")
            destination_status = dest.get("Status")
            measured += 1
        except (ClientError, BotoCoreError, AttributeError) as e:
            notes.append(
                "GetTraceSegmentDestination did not answer, so an empty graph cannot be "
                "attributed: a CloudWatchLogs destination would make an empty "
                f"GetServiceGraph expected rather than a coverage gap. {sanitize_error_message(str(e))}"
            )

        # --- 5. Where AgentCore spans actually land -----------------------
        attempted += 1
        span_groups: int | None = None
        span_groups_with_data: int | None = None
        try:
            logs = aws_clients.client("logs", self.region, config=cfg)
            groups: list[dict] = []
            token = None
            truncated_lg = False
            for _ in range(_COVERAGE_PAGE_CAP):
                # logGroupNamePrefix, NOT logGroupNamePattern: the pattern form returns
                # only arn/creationTime/logGroupName, which strips storedBytes and
                # destroys the single-call emptiness test below.
                kwargs = {"logGroupNamePrefix": _AGENTCORE_SPAN_GROUP_PREFIX, "limit": 50}
                if token:
                    kwargs["nextToken"] = token
                page = logs.describe_log_groups(**kwargs)
                groups.extend(page.get("logGroups") or [])
                token = page.get("nextToken")
                if not token or time.monotonic() > deadline:
                    truncated_lg = bool(token)
                    break
            if truncated_lg:
                notes.append(
                    f"Span log-group discovery hit the {_COVERAGE_PAGE_CAP}-page cap or the "
                    f"{_COVERAGE_DEADLINE_S}s deadline, so that count is a floor."
                )
            span_groups = len(groups)
            span_groups_with_data = sum(1 for g in groups if (g.get("storedBytes") or 0) > 0)
            measured += 1
        except (ClientError, BotoCoreError) as e:
            notes.append(
                "DescribeLogGroups did not answer, so where AgentCore spans land is "
                f"UNKNOWN: {sanitize_error_message(str(e))}"
            )

        # --- Plain-language accounting of what the numbers mean -----------
        if agents_total == 0:
            notes.append(
                f"Measured zero: no Bedrock agent or AgentCore runtime is deployed in "
                f"{self.region}, the region whose service graph this surface displays. "
                "Every node in that graph is therefore something other than a governed "
                "agent, and no coverage ratio can be computed from a zero denominator."
            )
        elif emitting == 0 and agents_total:
            notes.append(
                f"Measured zero: 0 of {agents_total} agent(s) in {self.region} appear in the "
                "X-Ray service graph. This is expected by construction - AgentCore runtimes "
                "do not emit X-Ray segments; their OpenTelemetry spans go to per-agent "
                f"CloudWatch log groups under {_AGENTCORE_SPAN_GROUP_PREFIX}. It is not a "
                "permissions gap and not a defect to remediate in X-Ray."
            )
        if destination and destination != "XRay":
            notes.append(
                f"Trace segments in this region are routed to {destination}, not X-Ray, so an "
                "empty or partial service graph is expected and is NOT evidence of missing "
                "instrumentation."
            )
        if graph_nodes and unmatched:
            notes.append(
                f"{unmatched} of {graph_nodes} graph node(s) are not governed agents. On this "
                "account the governed region's X-Ray estate is the AWS One Observability "
                "Workshop PetAdoptions sample stack, which is not part of the AI fleet."
            )

        return FleetXRayCoverageResponse(
            region=self.region,
            agentcore_runtimes=ac_count,
            bedrock_agents=ba_count,
            agents_total=agents_total,
            agents_emitting_segments=emitting,
            graph_nodes=graph_nodes,
            unmatched_graph_nodes=unmatched,
            segment_destination=destination,
            segment_destination_status=destination_status,
            span_log_groups=span_groups,
            span_log_groups_with_data=span_groups_with_data,
            reads_measured=measured,
            reads_attempted=attempted,
            # FLOOR: at least one read answered. reads_measured/reads_attempted is
            # what keeps that floor honest when only some of the five came back.
            live=measured > 0,
            source=(
                "bedrock-agentcore-control:ListAgentRuntimes + bedrock-agent:ListAgents + "
                "xray:GetServiceGraph + xray:GetTraceSegmentDestination + logs:DescribeLogGroups"
            ),
            note=" | ".join(notes) if notes else None,
        )

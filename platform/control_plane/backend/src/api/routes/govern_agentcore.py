"""Govern AgentCore — real deployed agents + AgentCore posture, read-through GET routes.

Inventory (list) endpoints aggregate across the governed-region set (core.region_config)
via core.multiregion.run_over_regions; metrics/telemetry endpoints stay single-region and
resolve against the primary governed region so they continue to work unchanged.
"""

import logging
from typing import Dict, List, Tuple

from fastapi import APIRouter, Depends, Query

from core import region_scope
from core.config import settings
from core.multiregion import as_dict, live_region_count, merge_note, provenance, run_over_regions
from core.rbac import Role, require_role
from core.region_config import get_governed_regions
from models.govern_agentcore import (
    SCOPE_TAGS_SOURCE_NOT_READ,
    AgentCorePostureResponse,
    ObservabilitySetupResponse,
    AgentRuntimeMetricsResponse,
    AgentSessionsResponse,
    AttributionReadinessResponse,
    CeilingAlarmPlanResponse,
    InferenceProfilePlanResponse,
    TokenCeilingsResponse,
    AgentTracesResponse,
    DiscoveredAgentsResponse,
    GatewayMetricsResponse,
    GatewaysListResponse,
    GatewayTargetsListResponse,
    MemoryMetricsResponse,
    PolicyEnginesListResponse,
    ResourceUsageResponse,
    WorkloadIdentitiesListResponse,
)
from services.govern_agentcore_service import GovernAgentCoreService, partition_scope

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/agentcore", tags=["govern-agentcore"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_agentcore", region_scope.MULTI_REGION, prefix="/govern/agentcore")

# One service instance per region (preserves each region's internal TTL cache).
_svcs: Dict[str, GovernAgentCoreService] = {}


def _svc_for(region: str) -> GovernAgentCoreService:
    if region not in _svcs:
        _svcs[region] = GovernAgentCoreService(region=region)
    return _svcs[region]


def _primary_region() -> str:
    """Primary governed region for single-region (metrics/telemetry) endpoints."""
    regions = get_governed_regions()
    return regions[0] if regions else settings.GOVERN_AWS_REGION


# ─────────────────── Multi-region mergers (inventory endpoints) ───────────────────


def _merge_agents(results: List[Tuple[str, object]]) -> DiscoveredAgentsResponse:
    """Merge the per-region agent inventories, INCLUDING the scope-tag dimension.

    THE SCOPE DIMENSION WAS BEING DROPPED HERE, AND THAT IS WHAT MADE THE ENVELOPE LIE.
    This merger rebuilt `DiscoveredAgentsResponse` from six fields and named none of the
    six scope fields, so pydantic supplied their defaults: `scope_tags_live=False`,
    `scope_tags_source="not-read"`, and `scope_attributed`/`scope_unattributed`/
    `scope_indeterminate` all None. The ROWS were copied through untouched and kept their
    measured readings, so `/agentcore/agents` published 38 agents each carrying a real
    tag reading under an envelope that said no tag read had been attempted. Measured on
    the reference account 2026-10-23: 23 tags-present + 8 tags-absent + 7 tags-no-arn in
    the rows, against null/null/null/not-read in the envelope. A consumer reading the
    envelope learned nothing; one reading the rows got the truth.

    Note that this was invisible in a single-region deployment's SERVICE tests - the
    service's own `_fetch_agents` has always populated the counts correctly. The defect
    lives entirely in the route layer, and `run_over_regions` collapses to a
    pass-through for one region, so the merger is on the hot path for EVERY deployment
    rather than only multi-region ones.

    The counts are recomputed from the MERGED ROWS via the shared `partition_scope`
    rather than summed from the per-region envelopes. Summing would work and would also
    be a second tally free to drift; deriving from the rows makes the envelope
    structurally unable to disagree with them, which is the actual requirement.
    """
    agents: list = []
    total = bedrock = agentcore = 0
    live = False
    scope_sources: list[str] = []
    scope_notes: list[str] = []
    regions_contributing = 0
    for region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        agents.extend(d.get("agents", []))
        total += d.get("total", 0)
        bedrock += d.get("bedrock_agents", 0)
        agentcore += d.get("agentcore_runtimes", 0)
        live = live or bool(d.get("live"))
        # A region "contributed a partition" when it actually computed one. A region
        # answering with a live=False fallback did not, and counting it would make
        # scope_regions_measured claim coverage nothing measured.
        if d.get("scope_attributed") is not None:
            regions_contributing += 1
        src = d.get("scope_tags_source")
        if src and src not in scope_sources:
            scope_sources.append(src)
        if d.get("scope_tags_note"):
            scope_notes.append(f"{region}: {d['scope_tags_note']}")

    part = partition_scope(agents)
    n_live = live_region_count(results)
    n_regions = len(results)

    # STRICT on purpose. `scope_tags_live` is the claim "every agent in this response had
    # its attribution measured", and a dark region's agents are not in the response at
    # all - so the row-only test would pass while the fleet total is a floor. The
    # inventory gate keys its refusal off this flag, so it errs toward understating.
    scope_complete = part.complete and regions_contributing == n_regions

    return DiscoveredAgentsResponse(
        agents=agents,
        total=total,
        bedrock_agents=bedrock,
        agentcore_runtimes=agentcore,
        live=live,
        source=f"bedrock+agentcore ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
        scope_tags_live=scope_complete,
        # Never silently "not-read" when a read happened: one source passes through
        # verbatim, several are joined so neither region's fact is hidden behind the
        # other's.
        scope_tags_source=(
            scope_sources[0] if len(scope_sources) == 1
            else (" + ".join(scope_sources) if scope_sources else SCOPE_TAGS_SOURCE_NOT_READ)
        ),
        scope_tags_note=" · ".join(scope_notes) if scope_notes else None,
        # None, not 0, when no region computed a partition - a fabricated zero here is
        # exactly the "failed read indistinguishable from a measured zero" this
        # codebase's house rule forbids.
        scope_attributed=part.attributed if regions_contributing else None,
        scope_unattributed=part.unattributed if regions_contributing else None,
        scope_indeterminate=part.indeterminate if regions_contributing else None,
        scope_measured=part.measured if regions_contributing else None,
        scope_regions_measured=regions_contributing,
        scope_regions_total=n_regions,
    )


def _merge_gateways(results: List[Tuple[str, object]]) -> GatewaysListResponse:
    gateways: list = []
    total = 0
    live = False
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        gateways.extend(d.get("gateways", []))
        total += d.get("total", 0)
        live = live or bool(d.get("live"))

    n_live = live_region_count(results)
    return GatewaysListResponse(
        gateways=gateways,
        total=total,
        live=live,
        source=f"bedrock-agentcore-control ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


def _merge_gateway_targets(results: List[Tuple[str, object]]) -> GatewayTargetsListResponse:
    targets: list = []
    total = 0
    live = False
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        targets.extend(d.get("targets", []))
        total += d.get("total", 0)
        live = live or bool(d.get("live"))

    n_live = live_region_count(results)
    return GatewayTargetsListResponse(
        targets=targets,
        total=total,
        live=live,
        source=f"bedrock-agentcore-control ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


def _merge_policy_engines(results: List[Tuple[str, object]]) -> PolicyEnginesListResponse:
    """Merge per-region policy-engine inventories.

    The two policy totals are Optional across the merge for the same reason they are
    Optional on one region's response: summing them with `or 0` would turn "no region could
    read any policy" into "there are no policies", which is the stronger and wrong claim.
    They stay None until at least one region contributes a number, and `None + n` is never
    evaluated.

    The read/unread PAIR is merged alongside them so the floor disclosure survives the
    fan-out: a region whose engines all refused their policy read contributes nothing to
    the totals, and only the pair says so.
    """
    engines: list = []
    total = 0
    total_policies: int | None = None
    total_enforcing: int | None = None
    engines_read = 0
    engines_unread = 0
    live = False
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        engines.extend(d.get("policy_engines", []))
        total += d.get("total", 0)
        tp = d.get("total_policies")
        if isinstance(tp, int):
            total_policies = tp if total_policies is None else total_policies + tp
        te = d.get("total_enforcing_policies")
        if isinstance(te, int):
            total_enforcing = te if total_enforcing is None else total_enforcing + te
        # isinstance, not `or 0`: a region that omitted the key has not told us its
        # engines were all read, and assuming 0 unread would erase the floor.
        r = d.get("engines_with_read_policies")
        u = d.get("engines_with_unread_policies")
        engines_read += r if isinstance(r, int) else 0
        engines_unread += u if isinstance(u, int) else d.get("total", 0)
        live = live or bool(d.get("live"))

    n_live = live_region_count(results)
    return PolicyEnginesListResponse(
        policy_engines=engines,
        total=total,
        total_policies=total_policies,
        total_enforcing_policies=total_enforcing,
        engines_with_read_policies=engines_read,
        engines_with_unread_policies=engines_unread,
        live=live,
        source=f"bedrock-agentcore-control ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


def _merge_workload_identities(results: List[Tuple[str, object]]) -> WorkloadIdentitiesListResponse:
    identities: list = []
    total = 0
    live = False
    for _region, resp in results:
        d = as_dict(resp)
        if not d:
            continue
        identities.extend(d.get("workload_identities", []))
        total += d.get("total", 0)
        live = live or bool(d.get("live"))

    n_live = live_region_count(results)
    return WorkloadIdentitiesListResponse(
        workload_identities=identities,
        total=total,
        live=live,
        source=f"bedrock-agentcore-control ({n_live} region(s))",
        note=merge_note(results),
        regions=provenance(results),
    )


# ─────────────────── Inventory endpoints (multi-region) ───────────────────


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/agents", response_model=DiscoveredAgentsResponse)
def get_discovered_agents(_=Depends(require_role(Role.VIEWER))):
    """Real deployed agents from Bedrock Agents + AgentCore runtimes, across governed regions."""
    results = run_over_regions(lambda r: _svc_for(r).get_agents())
    return _merge_agents(results)


# ─────────────────── Metrics / telemetry endpoints (single-region) ───────────────────


@router.get("/posture", response_model=AgentCorePostureResponse)
def get_agentcore_posture(_=Depends(require_role(Role.VIEWER))):
    """AgentCore control-plane posture — gateways, memories, identities, policy engines, KBs."""
    return _svc_for(_primary_region()).get_posture()


@router.get("/agent-metrics", response_model=AgentRuntimeMetricsResponse)
def get_agent_metrics(days: int = Query(default=7, ge=1, le=30), _=Depends(require_role(Role.VIEWER))):
    """Real per-agent runtime metrics from CloudWatch AWS/Bedrock-AgentCore (agents with traffic)."""
    return _svc_for(_primary_region()).get_agent_metrics(days=days)


@router.get("/resource-usage", response_model=ResourceUsageResponse)
def get_resource_usage(days: int = Query(default=7, ge=1, le=30), _=Depends(require_role(Role.VIEWER))):
    """CPU/Memory usage metrics for AgentCore resources."""
    return _svc_for(_primary_region()).get_resource_usage(days=days)


@router.get("/gateway-metrics", response_model=GatewayMetricsResponse)
def get_gateway_metrics(days: int = Query(default=7, ge=1, le=30), _=Depends(require_role(Role.VIEWER))):
    """Gateway invocation metrics from CloudWatch."""
    return _svc_for(_primary_region()).get_gateway_metrics(days=days)


@router.get("/memory-metrics", response_model=MemoryMetricsResponse)
def get_memory_metrics(days: int = Query(default=7, ge=1, le=30), _=Depends(require_role(Role.VIEWER))):
    """Memory store metrics from CloudWatch."""
    return _svc_for(_primary_region()).get_memory_metrics(days=days)


@router.get("/traces", response_model=AgentTracesResponse)
def get_traces(
    days: int = Query(default=7, ge=1, le=30),
    limit: int = Query(default=100, ge=1, le=1000),
    _=Depends(require_role(Role.VIEWER))
):
    """Agent runtime traces/spans from X-Ray or CloudWatch Logs Insights."""
    return _svc_for(_primary_region()).get_traces(days=days, limit=limit)


@router.get("/sessions", response_model=AgentSessionsResponse)
def get_sessions(
    days: int = Query(default=7, ge=1, le=30),
    limit: int = Query(default=100, ge=1, le=1000),
    _=Depends(require_role(Role.VIEWER))
):
    """AgentCore runtime sessions, rolled up from the same spans `/traces` returns.

    Adds no AWS call: it reads the TTL-cached span set and groups it by `session.id`, so
    this view and `/traces` can never disagree about a window. `limit` is the SPAN row
    limit, not a session limit — hitting it sets `truncated`, under which every count and
    token sum is a floor.
    """
    return _svc_for(_primary_region()).get_sessions(days=days, limit=limit)


@router.get("/token-ceilings", response_model=TokenCeilingsResponse)
def get_token_ceilings(
    days: int = Query(default=7, ge=1, le=30),
    limit: int = Query(default=500, ge=1, le=1000),
    _=Depends(require_role(Role.VIEWER))
):
    """Per-agent measured token and cost usage against configured ceilings.

    Adds no AWS call — it rolls up `/sessions`, which rolls up the TTL-cached span set.

    Ceilings are configured PER DAY via `GOVERN_TOKEN_CEILING_DEFAULT`,
    `GOVERN_COST_CEILING_USD_DEFAULT` and the per-agent `GOVERN_TOKEN_CEILINGS` /
    `GOVERN_COST_CEILINGS_USD`, and are scaled to the requested window in the response.
    There is no built-in default: an agent with no ceiling reports `unconfigured`, which
    is deliberately NOT a pass.

    Read `enforcement_available` before describing this as a control. It is false for the
    AgentCore fleet — nothing here can cap a Bedrock spend, so these are alerting
    thresholds. Read `*_claim_is_sound` before describing a row as compliant: a floor
    measurement can prove a breach but can never prove compliance.
    """
    return _svc_for(_primary_region()).get_token_ceilings(days=days, limit=limit)


@router.get("/attribution-readiness", response_model=AttributionReadinessResponse)
def get_attribution_readiness(
    days: int = Query(default=30, ge=1, le=90),
    _=Depends(require_role(Role.VIEWER)),
):
    """Why per-agent Bedrock cost is a pro-rata share, and the ordered list of what fixes it.

    An `InvokeModel` call is not a tagged resource, so Bedrock spend lands on the account
    with no agent attached — measured on this account, 100% of it falls in the empty-tag
    group under `agent`, `project` and `agentcore:project-name`. Rather than leave that as
    a footnote on a cost chart, this names each prerequisite and its MEASURED state.

    Read `ready` and `verdict` first. A gate AVA could not read reports `unknown` and still
    blocks, because assuming an unread gate is satisfied reports AVA's own blindness as the
    account being configured.

    Read-only. Creates and changes nothing.
    """
    return _svc_for(_primary_region()).get_attribution_readiness(days=days)


@router.post("/inference-profiles", response_model=InferenceProfilePlanResponse)
def plan_inference_profiles(
    days: int = Query(default=7, ge=1, le=30),
    limit: int = Query(default=500, ge=1, le=1000),
    apply: bool = Query(
        default=False,
        description=(
            "DEFAULT FALSE. Leave it false to see which profiles would be created without "
            "creating any. Set true to create them."
        ),
    ),
    _=Depends(require_role(Role.ADMIN)),
):
    """Plan — and only with `apply=true`, create — one application inference profile per
    measured (agent, model) pair.

    DRY RUN BY DEFAULT. ADMIN because `apply=true` writes to the account.

    WHY THIS IS THE HIGH-VALUE ONE. Bedrock spend carries no resource tags, so per-agent
    cost is currently a pro-rata share. An APPLICATION-type inference profile IS taggable
    and Bedrock bills through it, and it also yields NATIVE per-profile token and latency
    metrics — which is the only way per-agent token alarming becomes possible, since no
    CloudWatch metric otherwise joins an agent dimension to token counts.

    Projects, AWS's recommended application-level method, do **not** support
    `bedrock-runtime`. This fleet calls `bedrock-runtime`, so profiles are the only
    application-level attribution open to it.

    AND IT IS HALF THE WORK: a profile nothing invokes attributes nothing. Read
    `attribution_is_live` — it is evidenced by CloudWatch series dimensioned by a profile,
    not by how many profiles exist. Making it true requires each agent to pass the profile
    ARN where it passes a model id today, which is a change in the agent repository.

    Profiles are never deleted by this endpoint: one that spend has been billed through is
    the only record of that attribution.
    """
    return _svc_for(_primary_region()).plan_inference_profiles(
        days=days, limit=limit, apply=apply,
    )


@router.post("/ceiling-alarms", response_model=CeilingAlarmPlanResponse)
def plan_ceiling_alarms(
    days: int = Query(default=7, ge=1, le=30),
    limit: int = Query(default=500, ge=1, le=1000),
    apply: bool = Query(
        default=False,
        description=(
            "DEFAULT FALSE. Leave it false to see what would be written without writing "
            "anything. Set true to create and update the alarms in the plan."
        ),
    ),
    sns_topic_arn: str | None = Query(
        default=None,
        description=(
            "Destination for the alarms. Without it they are created with "
            "ActionsEnabled=false and will record state but notify nobody."
        ),
    ),
    _=Depends(require_role(Role.ADMIN)),
):
    """Plan — and only with `apply=true`, create — CloudWatch alarms for the ceilings.

    DRY RUN BY DEFAULT, matching the kill switch: with `apply=false` the only AWS call is
    the `describe_alarms` read needed to diff, and nothing in the account changes.

    ADMIN rather than VIEWER because `apply=true` writes to the account.

    Closes a measured gap: zero of this account's alarms watch an AI or agent namespace,
    so the AI-monitoring controls that look for one cannot pass from evidence today. What
    the alarms can watch is a CloudWatch constraint, not a choice — token alarms are per
    MODEL because no metric joins an agent dimension to token counts, and the one
    per-agent alarm available watches invocation COUNT. Each proposed spec carries its own
    `limitation` string so that is visible before you approve it.

    Nothing is proposed for a subject with no configured ceiling, and there is no default
    threshold anywhere in this path.
    """
    return _svc_for(_primary_region()).plan_ceiling_alarms(
        days=days, limit=limit, apply=apply, sns_topic_arn=sns_topic_arn,
    )


@router.get("/model-invocations")
def get_model_invocations(
    hours: int = Query(default=24, ge=1, le=168),
    limit: int = Query(default=50, ge=1, le=200),
    _=Depends(require_role(Role.VIEWER))
):
    """Bedrock model invocation logs with prompts, responses, tokens, and latency."""
    return _svc_for(_primary_region()).get_model_invocations(hours=hours, limit=limit)


@router.get("/observability-setup", response_model=ObservabilitySetupResponse)
def get_observability_setup(_=Depends(require_role(Role.VIEWER))):
    """Measured observability setup, and the subject set for the two enable acts below.

    THE READ THAT MAKES THE TWO ACTS TARGETABLE. Both `enable-tracing` and
    `enable-transaction-search` are real and ADMIN-gated, and both were reachable from
    NOTHING - zero frontend call sites, measured 2026-11-01. An act nobody can reach is
    the same as no act; an act offered against the wrong subject set is worse, because
    `enable-tracing` creates a log group, a delivery source, a destination and a delivery.

    WHAT MAKES THE SUBJECT SET CORRECT, and each of these was a wrong answer first:

      * TWO naming conventions are live (`-logs-source` for 26 agents, `-logs-src` for
        19). Reading only the first misses 19 and offers the act to runtimes that already
        have delivery.
      * A SOURCE IS NOT A DELIVERY. Vended logs need source + destination + delivery;
        3 of 93 sources here are linked by no delivery and emit nowhere while looking
        configured.
      * PAGINATE. Unpaginated, `describe_deliveries` returns 10 of 90 on this account.

    SINGLE REGION: delivery configuration and the X-Ray destination are per-region
    account state, so this reads the primary governed region rather than fanning out.

    Measured 2026-11-01, us-east-1: 31 runtimes - 22 complete, 6 partial, 3 with no
    delivery source at all. Transaction Search ON (CloudWatchLogs / ACTIVE), read rather
    than asserted.
    """
    return _svc_for(_primary_region()).get_observability_setup()


@router.post("/enable-tracing/{agent_id}")
def enable_agent_tracing(agent_id: str, _=Depends(require_role(Role.ADMIN))):
    """Enable observability tracing for an AgentCore agent runtime.

    This creates the necessary CloudWatch delivery sources and destinations
    for logs and traces on the specified agent.

    CHECK `GET /observability-setup` FIRST and act only on
    `runtimes_without_delivery`. A runtime in the `partial` bucket already has a source,
    and re-running this creates a second one for the same runtime.
    """
    return _svc_for(_primary_region()).enable_tracing(agent_id)


@router.post("/enable-transaction-search")
def enable_transaction_search(_=Depends(require_role(Role.ADMIN))):
    """Enable CloudWatch Transaction Search (one-time account setup).

    This configures X-Ray to send trace segments to CloudWatch Logs,
    which is required for viewing AgentCore traces.
    """
    return _svc_for(_primary_region()).enable_transaction_search()


# ─────────────────── Detailed AgentCore Resource Lists ───────────────────


@router.get("/gateways", response_model=GatewaysListResponse)
def list_gateways(_=Depends(require_role(Role.VIEWER))):
    """List all AgentCore gateways with full details, across governed regions."""
    results = run_over_regions(lambda r: _svc_for(r).list_gateways())
    return _merge_gateways(results)


@router.get("/gateway-targets", response_model=GatewayTargetsListResponse)
def list_gateway_targets(
    gateway_id: str | None = Query(default=None, description="Filter to targets for a specific gateway"),
    _=Depends(require_role(Role.VIEWER))
):
    """List gateway targets across all gateways, or for a specific gateway, across governed regions."""
    results = run_over_regions(lambda r: _svc_for(r).list_gateway_targets(gateway_id=gateway_id))
    return _merge_gateway_targets(results)


@router.get("/policy-engines", response_model=PolicyEnginesListResponse)
def list_policy_engines(_=Depends(require_role(Role.VIEWER))):
    """AgentCore policy engines, their policies, and each policy's enforcement mode.

    `def`, not `async def`. `run_over_regions` is synchronous (a ThreadPoolExecutor over
    blocking boto3 calls), and this handler now makes one ListPolicySummaries walk per
    engine on top of ListPolicyEngines, so declaring it `async` would hold the event loop
    for the whole fan-out and queue every other request behind it. FastAPI runs a plain
    `def` handler in its threadpool, which is what a blocking body needs.

    WHAT A CONSUMER MAY AND MAY NOT CONCLUDE. This reports that engines and policies EXIST
    and what mode each policy declares. It does not report a single decision. On this
    estate the attached engine has decided 24 times in 60 days, on exactly two days, both
    coinciding with AVA's own attach work; the gateway's `authorizerType` is NONE; and AVA
    makes zero `IsAuthorized` calls anywhere in the repo — every one of those decisions was
    made by AWS inside the gateway. "enforcementMode: ACTIVE" here therefore means "this
    policy is capable of returning a deny", not "AVA's traffic is enforced", and no decision
    count is published precisely so that the second reading has nothing to stand on.

    Also NOT the same service as Amazon Verified Permissions, which is what
    `risk/PolicyAsCode.tsx` renders from `/govern/verified-permissions/stores`. They share
    the Cedar policy language and nothing else; neither surface's posture may be borrowed
    for the other.
    """
    results = run_over_regions(lambda r: _svc_for(r).list_policy_engines())
    return _merge_policy_engines(results)


@router.get("/workload-identities", response_model=WorkloadIdentitiesListResponse)
def list_workload_identities(_=Depends(require_role(Role.VIEWER))):
    """List all AgentCore workload identities with full details, across governed regions."""
    results = run_over_regions(lambda r: _svc_for(r).list_workload_identities())
    return _merge_workload_identities(results)

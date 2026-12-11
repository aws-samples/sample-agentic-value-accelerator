"""Govern Cost — real AWS spend for the FinOps surface, via Cost Explorer.

Read-through GET routes for everything Cost Explorer answers — it is the source of
truth and this module does not shadow it. Follows the govern slice route pattern:
lazy service singleton reading settings.

ONE EXCEPTION, added 2026-10-30: `POST /controls`. This file said "no CRUD" and that
was true for all 30 endpoints, which was also the measured problem — the reads here are
thorough (budget-versus-actual is joined, budgets over 80%/100% are counted) while
nothing could act on what they showed, against a live $7,389.70-versus-$6,500 breach.
`/controls` plans an AI-spend budget and anomaly monitor, DRY RUN by default and
ADMIN-gated. It creates nothing unless asked, and it still does not shadow Cost
Explorer: a budget is a notification threshold, not a second copy of the spend data.

Deliberately NOT multi-region, unlike the other Govern slices. Cost Explorer and
Budgets are tier-3 single-endpoint services (see core/region_config.py): one API
answers for the whole account. Running run_over_regions here would make N identical
calls to the same pinned endpoint and then sum the same money N times. Per-region
spend comes from CE's own REGION dimension instead (`/by-region`), which is
account-wide by construction and splits governed from ungoverned spend.
"""

from typing import Optional
import logging

from fastapi import APIRouter, Body, Depends, Header, Query, Request

from core import aws_clients, region_scope
from core import region_config
from core.config import settings
from core.rbac import Role, audit_actor, require_role
from models.govern_cost import (
    CostControlPlanResponse,
    AgentCostResponse,
    CallerAttributionResponse,
    CallerRuleRow,
    CallerRulesResponse,
    CallerRuleWriteResponse,
    AgentForecastResponse,
    AnomalyMonitorsResponse,
    BedrockUsageResponse,
    BudgetsResponse,
    CommitmentCoverage,
    CostAnomalies,
    CostCategoriesResponse,
    CostComparisonResponse,
    CostForecast,
    CostModelBreakdown,
    CostOperationBreakdown,
    CostRegionBreakdown,
    CostSummary,
    CostTagBreakdown,
    CostTrend,
    FinOpsDashboardSummary,
    ProviderConnectorsResponse,
    RightsizingResponse,
    RIPurchaseResponse,
    SavingsPlansPurchaseResponse,
    SavingsPlansUtilizationResponse,
    ServiceQuotasResponse,
    TagKeysResponse,
    TokenCostBreakdown,
    UsageBreakdown,
)
from services.govern_cost_service import GovernCostService, ScopedUseCaseSpendResponse

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/govern/cost", tags=["govern-cost"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
REGION_SCOPE = region_scope.declare("govern_cost", region_scope.ACCOUNT_PINNED, prefix="/govern/cost")


def get_service() -> GovernCostService:
    def _build() -> GovernCostService:
        default_keys = [k.strip() for k in settings.GOVERN_COST_TAG_KEYS.split(",") if k.strip()]
        # Pinned, not governed: passing GOVERN_AWS_REGION here reads as "cost for that
        # region", which Cost Explorer cannot answer - it is one account-wide endpoint.
        # botocore currently redirects `ce` to us-east-1 on its own, so this is not a
        # behavior change; it is the region actually being talked to, stated in code
        # instead of left to a default that happens to line up.
        # The spend table gets its own region. `region` above is the Cost Explorer endpoint
        # (pinned to us-east-1); the spend store is an ordinary control-plane DynamoDB table
        # in AWS_REGION, so it resolves through table_region() like every other one. Passing
        # the CE region for both is what made /by-use-case fail with ResourceNotFoundException
        # against a table that exists.
        return GovernCostService(
            region=region_config.resolve_service_region("ce", settings.GOVERN_AWS_REGION),
            default_tag_keys=default_keys,
            spend_table_name=settings.FINOPS_SPEND_TABLE_NAME,
            spend_table_region=region_config.table_region("FINOPS_SPEND"),
            # Third region, for the CloudWatch AWS/Bedrock* and Service Quotas reads. Passed
            # explicitly so the fleet queries follow GOVERN_AWS_REGION rather than inheriting
            # the Cost Explorer pin above.
            govern_region=settings.GOVERN_AWS_REGION,
        )

    return aws_clients.process_cached("govern_cost:get_service", _build)


# SYNC ON PURPOSE — the handlers below are `def`, not `async def`. They do blocking
# AWS / DynamoDB / database I/O, which on the single uvicorn event loop starves every
# other request in the process. FastAPI runs a plain `def` handler in its threadpool.
# Measurements and the regression gate: tests/test_api_route_handlers_are_sync.py.
@router.get("/summary", response_model=CostSummary)
def get_cost_summary(
    months: int = Query(default=6, ge=1, le=12, description="Trailing months to include"),
    months_offset: int = Query(
        default=0, ge=0, le=12,
        description=(
            "Shift the window back this many whole calendar months. 0 (default) ends the "
            "window at the first of NEXT month, so it includes the current partial month "
            "(months=1 is month-to-date). Use months=1 with months_offset=1 for the last "
            "COMPLETE calendar month, which was previously not expressible."
        ),
    ),
    ai_only: bool = Query(default=False, description="Filter to the AI/ML service footprint"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Total, by-service, and by-month AWS spend from Cost Explorer.

    Returns a `live=False` fallback (never 500s) when Cost Explorer is
    unreachable, so the FinOps surface can badge the source honestly.
    """
    return get_service().get_summary(months=months, months_offset=months_offset, ai_only=ai_only)


@router.get("/by-use-case", response_model=ScopedUseCaseSpendResponse)
def get_cost_by_use_case(days: int = Query(default=30, ge=1, le=90), _=Depends(require_role(Role.VIEWER))):
    """Real per-use-case LLM spend (Build→FinOps loop) from the spend store.

    Each row carries BOTH keys, because they are two different things that were both
    called "use case": `use_case_id` / `foundry_slug` is the token the money was
    recorded under (LiteLLM virtual-key metadata), and `scope_use_case_id` is the
    registered use case anchor (`uc-<10hex>`) it resolved to.

    No row is dropped and no slug is guessed. A slug no registered use case claims
    comes back with `scope_use_case_id: null`, a `scope_note` saying so, and its full
    cost still inside `total_cost_usd` - so the unattributed remainder is visible
    rather than silently missing from the total. `attributed_count` /
    `unattributed_count` / `attribution_unknown_count` publish that split, and
    `live` is false whenever the slug -> anchor mapping itself could not be read,
    even though the dollars were measured.

    Each row's `scope_source` is why the anchor is or is not there, and it is a closed
    set of four - a consumer may branch on it exhaustively:

      `prioritization-table` the mapping was READ. An absent anchor here means the slug
                             is unclaimed or claimed by more than one use case.
      `no-slug`              the row carries no token, or only the `unknown` placeholder.
      `malformed-slug`       the row's token is not a well-formed slug (e.g. `KYC Banking`
                             from an unvalidated `use_case_name`), so nothing can claim
                             it; `foundry_slug` echoes the token verbatim.
      `unavailable`          the mapping could not be read. Attribution is UNKNOWN here,
                             not absent, and these rows are counted in
                             `attribution_unknown_count`, never in `unattributed_count`.

    Takes no scope filter parameter: this is Phase 0, which adds the join and not the
    filtering.
    """
    return get_service().get_by_use_case(days=days)


@router.get("/provider-connectors", response_model=ProviderConnectorsResponse)
def get_provider_connectors(_=Depends(require_role(Role.VIEWER))):
    """Cross-provider cost-connector status — honest connected-vs-not (AWS live, Azure/Vertex need connectors)."""
    return get_service().get_provider_connectors()


@router.get("/budgets", response_model=BudgetsResponse)
def get_budgets(_=Depends(require_role(Role.VIEWER))):
    """Live AWS Budgets — real budget-vs-actual (honest empty when none defined)."""
    return get_service().get_budgets()


@router.get("/tag-keys", response_model=TagKeysResponse)
def get_cost_tag_keys(_=Depends(require_role(Role.VIEWER))):
    """Cost-allocation tag keys the account offers (live-discovered, else configured)."""
    return get_service().list_tag_keys()


@router.get("/by-tag", response_model=CostTagBreakdown)
def get_cost_by_tag(
    key: str = Query(default="business-unit", description="Tag key: business-unit | business-domain | agent | owner"),
    months: int = Query(default=6, ge=1, le=12),
    months_offset: int = Query(
        default=0, ge=0, le=12,
        description=(
            "Shift the window back this many whole calendar months. 0 (default) ends the "
            "window at the first of NEXT month, so it includes the current partial month "
            "(months=1 is month-to-date). Use months=1 with months_offset=1 for the last "
            "COMPLETE calendar month, which was previously not expressible."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """AWS cost grouped by a cost-allocation tag (reads back Plan's taxonomy)."""
    return get_service().get_by_tag(key=key, months=months, months_offset=months_offset)


@router.get("/by-model", response_model=CostModelBreakdown)
def get_cost_by_model(
    months: int = Query(default=6, ge=1, le=12, description="Trailing months to include"),
    months_offset: int = Query(
        default=0, ge=0, le=12,
        description=(
            "Shift the window back this many whole calendar months. 0 (default) ends the "
            "window at the first of NEXT month, so it includes the current partial month "
            "(months=1 is month-to-date). Use months=1 with months_offset=1 for the last "
            "COMPLETE calendar month, which was previously not expressible."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Bedrock spend broken out by model (from Cost Explorer USAGE_TYPE)."""
    return get_service().get_by_model(months=months, months_offset=months_offset)


@router.get("/trend", response_model=CostTrend)
def get_cost_trend(days: int = Query(default=30, ge=7, le=90, description="Trailing days of daily spend"), _=Depends(require_role(Role.VIEWER))):
    """Daily unblended spend for the trailing window (30-day trend + velocity)."""
    return get_service().get_trend(days=days)


@router.get("/forecast", response_model=CostForecast)
def get_cost_forecast(months: int = Query(default=3, ge=1, le=12, description="Forecast horizon in months"), _=Depends(require_role(Role.VIEWER))):
    """Forward AWS spend from Cost Explorer's own forecast model."""
    return get_service().get_forecast(months=months)


@router.get("/anomalies", response_model=CostAnomalies)
def get_cost_anomalies(days: int = Query(default=60, ge=7, le=90, description="Trailing days to scan for anomalies"), _=Depends(require_role(Role.VIEWER))):
    """Real cost anomalies from AWS Cost Anomaly Detection."""
    return get_service().get_anomalies(days=days)


# ─── Enhanced Cost Explorer dimensions ───


@router.get("/by-region", response_model=CostRegionBreakdown)
def get_cost_by_region(
    months: int = Query(default=6, ge=1, le=12),
    months_offset: int = Query(
        default=0, ge=0, le=12,
        description=(
            "Shift the window back this many whole calendar months. 0 (default) ends the "
            "window at the first of NEXT month, so it includes the current partial month "
            "(months=1 is month-to-date). Use months=1 with months_offset=1 for the last "
            "COMPLETE calendar month, which was previously not expressible."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """AWS spend by region from Cost Explorer, split governed vs ungoverned.

    Account-wide by construction (CE's REGION dimension), so this is the one Govern
    surface that already covers regions outside the governed set — and says how much
    money is out there.
    """
    return get_service().get_by_region(months=months, months_offset=months_offset)


@router.get("/by-operation", response_model=CostOperationBreakdown)
def get_cost_by_operation(
    months: int = Query(default=6, ge=1, le=12),
    months_offset: int = Query(
        default=0, ge=0, le=12,
        description=(
            "Shift the window back this many whole calendar months. 0 (default) ends the "
            "window at the first of NEXT month, so it includes the current partial month "
            "(months=1 is month-to-date). Use months=1 with months_offset=1 for the last "
            "COMPLETE calendar month, which was previously not expressible."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Bedrock cost by operation type (InvokeModel, streaming, etc.)."""
    return get_service().get_by_operation(months=months, months_offset=months_offset)


@router.get("/token-costs", response_model=TokenCostBreakdown)
def get_token_costs(
    months: int = Query(default=6, ge=1, le=12),
    months_offset: int = Query(
        default=0, ge=0, le=12,
        description=(
            "Shift the window back this many whole calendar months. 0 (default) ends the "
            "window at the first of NEXT month, so it includes the current partial month "
            "(months=1 is month-to-date). Use months=1 with months_offset=1 for the last "
            "COMPLETE calendar month, which was previously not expressible."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Bedrock cost split by input vs output tokens."""
    return get_service().get_token_costs(months=months, months_offset=months_offset)


@router.get("/agent-costs", response_model=AgentCostResponse)
def get_agent_costs(
    months: int = Query(default=6, ge=1, le=12),
    months_offset: int = Query(
        default=0, ge=0, le=12,
        description=(
            "Shift the window back this many whole calendar months. 0 (default) ends the "
            "window at the first of NEXT month, so it includes the current partial month "
            "(months=1 is month-to-date). Use months=1 with months_offset=1 for the last "
            "COMPLETE calendar month, which was previously not expressible."
        ),
    ),
    _=Depends(require_role(Role.VIEWER)),
):
    """Per-agent cost breakdown using tags and AgentCore runtime metrics."""
    return get_service().get_agent_costs(months=months, months_offset=months_offset)


@router.get("/commitment-coverage", response_model=CommitmentCoverage)
def get_commitment_coverage(_=Depends(require_role(Role.VIEWER))):
    """Savings Plans + RI coverage for commitment planning."""
    return get_service().get_commitment_coverage()


@router.get("/usage-breakdown", response_model=UsageBreakdown)
def get_usage_breakdown(
    months: int = Query(default=1, ge=1, le=6),
    _=Depends(require_role(Role.VIEWER)),
):
    """Detailed Bedrock usage with quantities from Cost Explorer."""
    return get_service().get_usage_breakdown(months=months)


@router.get("/anomaly-monitors", response_model=AnomalyMonitorsResponse)
def get_anomaly_monitors(_=Depends(require_role(Role.VIEWER))):
    """List configured cost anomaly monitors."""
    return get_service().get_anomaly_monitors()


@router.get("/service-quotas", response_model=ServiceQuotasResponse)
def get_service_quotas(
    service_code: str = Query(default="bedrock", description="Service code: bedrock, sagemaker, etc."),
    _=Depends(require_role(Role.VIEWER)),
):
    """Service quotas for Bedrock or other AI services."""
    return get_service().get_service_quotas(service_code=service_code)


@router.get("/bedrock-usage", response_model=BedrockUsageResponse)
def get_bedrock_usage(
    days: int = Query(default=7, ge=1, le=30),
    _=Depends(require_role(Role.VIEWER)),
):
    """Bedrock usage metrics from CloudWatch (invocations, tokens, latency)."""
    return get_service().get_bedrock_usage_metrics(days=days)


@router.get("/agentcore-costs", response_model=AgentCostResponse)
def get_agentcore_costs(
    days: int = Query(default=30, ge=1, le=90),
    _=Depends(require_role(Role.VIEWER)),
):
    """Per-agent cost attribution from CloudWatch AgentCore metrics + CE spend."""
    return get_service().get_agentcore_costs(days=days)


@router.get("/agent-forecast", response_model=AgentForecastResponse)
def get_agent_forecast(
    lookback_days: int = Query(default=30, ge=7, le=90),
    forecast_months: int = Query(default=3, ge=1, le=12),
    _=Depends(require_role(Role.VIEWER)),
):
    """Per-agent cost forecast using historical trends + linear extrapolation."""
    return get_service().get_agent_forecast(lookback_days=lookback_days, forecast_months=forecast_months)


@router.get("/cost-comparison", response_model=CostComparisonResponse)
def get_cost_comparison(
    base_months_ago: int = Query(default=1, ge=1, le=12, description="Compare to N months ago"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Cost comparison drivers - explains why costs changed month-over-month."""
    return get_service().get_cost_comparison(base_months_ago=base_months_ago)


@router.get("/rightsizing", response_model=RightsizingResponse)
def get_rightsizing_recommendations(
    service: str = Query(default="AmazonEC2", description="Service to get recommendations for"),
    lookback: str = Query(default="FOURTEEN_DAYS", description="SEVEN_DAYS | FOURTEEN_DAYS | THIRTY_DAYS"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Rightsizing recommendations - find underutilized instances to save costs."""
    return get_service().get_rightsizing_recommendations(service=service, lookback=lookback)


@router.get("/dashboard-summary", response_model=FinOpsDashboardSummary)
def get_dashboard_summary(
    _=Depends(require_role(Role.VIEWER)),
):
    """Fast-loading dashboard summary - key metrics in parallel for sub-second load."""
    return get_service().get_dashboard_summary()


@router.get("/service-quotas-lite", response_model=ServiceQuotasResponse)
def get_service_quotas_lite(
    service_code: str = Query(default="bedrock"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Fast service quotas - top 10 most important quotas only (sub-second)."""
    return get_service().get_service_quotas_lite(service_code=service_code)


# ─── Savings Plans and RI Recommendations ───


@router.get("/savings-plans-recommendations", response_model=SavingsPlansPurchaseResponse)
def get_savings_plans_recommendations(
    savings_plans_type: str = Query(default="COMPUTE_SP", description="COMPUTE_SP, EC2_INSTANCE_SP, or SAGEMAKER_SP"),
    term: str = Query(default="ONE_YEAR", description="ONE_YEAR or THREE_YEAR"),
    payment_option: str = Query(default="NO_UPFRONT", description="NO_UPFRONT, PARTIAL_UPFRONT, or ALL_UPFRONT"),
    lookback: str = Query(default="THIRTY_DAYS", description="SEVEN_DAYS, THIRTY_DAYS, or SIXTY_DAYS"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Savings Plans purchase recommendations from Cost Explorer."""
    return get_service().get_savings_plans_recommendations(
        savings_plans_type=savings_plans_type,
        term=term,
        payment_option=payment_option,
        lookback=lookback,
    )


@router.get("/savings-plans-utilization", response_model=SavingsPlansUtilizationResponse)
def get_savings_plans_utilization(
    months: int = Query(default=1, ge=1, le=12),
    _=Depends(require_role(Role.VIEWER)),
):
    """Savings Plans utilization metrics from Cost Explorer."""
    return get_service().get_savings_plans_utilization(months=months)


@router.get("/ri-recommendations", response_model=RIPurchaseResponse)
def get_ri_recommendations(
    service: str = Query(default="Amazon Elastic Compute Cloud - Compute", description="Service for RI recommendations"),
    term: str = Query(default="ONE_YEAR", description="ONE_YEAR or THREE_YEAR"),
    payment_option: str = Query(default="NO_UPFRONT", description="NO_UPFRONT, PARTIAL_UPFRONT, or ALL_UPFRONT"),
    lookback: str = Query(default="THIRTY_DAYS", description="SEVEN_DAYS, THIRTY_DAYS, or SIXTY_DAYS"),
    _=Depends(require_role(Role.VIEWER)),
):
    """Reserved Instance purchase recommendations from Cost Explorer."""
    return get_service().get_ri_recommendations(
        service=service,
        term=term,
        payment_option=payment_option,
        lookback=lookback,
    )


@router.get("/cost-categories", response_model=CostCategoriesResponse)
def get_cost_categories(
    _=Depends(require_role(Role.VIEWER)),
):
    """Cost categories defined in the account (for organizing cost allocation)."""
    return get_service().get_cost_categories()


@router.post("/controls", response_model=CostControlPlanResponse)
def plan_cost_controls(
    apply: bool = Query(
        default=False,
        description=(
            "DEFAULT FALSE. Leave it false to see which controls would be created without "
            "creating any. Set true to create them."
        ),
    ),
    limit_usd: Optional[float] = Query(
        default=None,
        description=(
            "Monthly USD limit for the AI-spend budget. NO DEFAULT: omit it and the budget "
            "is skipped with a reason, because a budget at a figure nobody chose produces "
            "notifications nobody trusts."
        ),
    ),
    subscriber_email: Optional[str] = Query(
        default=None,
        description=(
            "Where the budget notifications go. Without one the budget is created with no "
            "subscriber and its thresholds notify NOBODY, which the response says."
        ),
    ),
    _=Depends(require_role(Role.ADMIN)),
):
    """Plan — and only with `apply=true`, create — an AI-spend budget and anomaly monitor.

    DRY RUN BY DEFAULT. ADMIN because `apply=true` writes to the account.

    This is the first ACTION in a module of 30 read-only endpoints. The reads here are
    already good — budget-versus-actual is joined, and budgets over 80%/100% are counted —
    so what was missing is the ability to do anything about what they show. Measured on
    this account when this was written: **$7,389.70 actual against $6,500 of limits**, a
    live breach nobody could act on from inside the product.

    **A BUDGET ALERTS, IT DOES NOT CAP.** The only true spend cap is a budget ACTION, which
    can attach a deny policy to an IAM principal; it is deliberately not created here and
    needs its own authorisation and blast-radius analysis. Every returned spec carries an
    `enforcement` string saying so, and an anomaly monitor detects without enforcing.

    A per-agent budget is reported as impossible while Bedrock spend carries no resource
    tags — such a budget would match nothing and show an unattributable agent as one under
    budget. See `GET /govern/agentcore/attribution-readiness`.
    """
    # `get_service()`, NOT `_svc_for(_primary_region())`. Neither of those names has ever
    # existed in this file - the body was copied from a multi-region router into this
    # ACCOUNT_PINNED one, which has a single lazily-cached service built from the pinned
    # Cost Explorer region. Python resolves a global at CALL time, so the module imported,
    # the app started and OpenAPI advertised the route; every ADMIN call 500'd with a
    # NameError. Do NOT reintroduce a local `_svc_for`: the constructor takes four keyword
    # region/table arguments (see `get_service` above) and a one-argument shim would
    # mis-point the spend table.
    return get_service().plan_cost_controls(
        apply=apply,
        limit_usd=limit_usd,
        subscriber_emails=[subscriber_email] if subscriber_email else [],
    )


@router.get("/attribution", response_model=CallerAttributionResponse)
def get_caller_attribution(
    days: int = Query(default=30, ge=1, le=90),
    _=Depends(require_role(Role.VIEWER)),
):
    """Per-CALLER Bedrock spend, apportioned from measured tokens. Tier 3: DERIVED.

    WHY THIS EXISTS. AVA's other two attribution paths both require the customer to change
    how they call Bedrock, and an unmodified estate has neither:

      * `/by-use-case` reads the LiteLLM gateway spend store. Measured on the reference
        account: 0 rows, because nothing routes through the gateway.
      * Application inference profiles: 16 exist and are ACTIVE, 0 CloudWatch series are
        dimensioned by one, because nothing passes a profile ARN.

    And no cost-allocation tag can ever close the gap, because an `InvokeModel` call is
    not a taggable resource. So this reads the invocation log, which exists whenever
    invocation logging is on and covers 100% of calls.

    IT IS AN APPORTIONMENT, NOT A MEASUREMENT OF ONE CALLER'S BILL. Every row carries
    `tier: "derived"` and `token_basis_note` states the imprecision that cannot be removed
    from it (input and output tokens are priced differently; this splits on their sum,
    because Cost Explorer does not publish that split per model). A consumer must not
    render these where a reader would take them for metered dollars.

    READ `reconciles` BEFORE THE DOLLARS. `apportioned_usd + unapportionable_usd ==
    measured_usd` is an accounting identity; when it is false money went missing between
    the measurement and the split and the figures are not attribution. Cost for a model the
    log never saw is reported as `unapportionable_usd` rather than dropped -- dropping it is
    what once made $27,613.24 of real spend render as $0.00.

    `unknown_count` (the rule set could not be read) is kept apart from `unmapped_count`
    (rules were read and none claimed the caller). Unknown is not unattributed.

    IT IS MULTI-REGION, AND THE REGION IS MEASURED. Cost Explorer is grouped by REGION as
    well as USAGE_TYPE, and the invocation log is read in every region that reports spend.
    The first single-region version of this route reported **97% of this account's bill as
    unapportionable** with a note blaming absent logging, while a 46 MB invocation log
    group in us-west-2 held exactly the missing records -- 96.8% of the spend was in a
    region it was not reading. `regions_with_spend` / `regions_read` / `regions_unread`
    publish that coverage, because a partial answer has to be able to say which part.

    COST SHAPE, SO A CONSUMER DOES NOT PUT IT ON AN ARRIVAL PATH. One
    `ce:GetCostAndUsage` plus one `logs:StartQuery` **per region with spend** (bounded by
    the customer's real footprint, not by a region list). 12-15s warm on the reference
    account; Logs Insights bills by records scanned. `CALLER_SPLIT_RECORD_LIMIT` bounds
    each region and `total_is_floor` says when a region hit it.
    """
    return get_service().get_caller_attribution(days=days)


# ══════════════════════════════════════════════════════════════════════════════════════════
# CUSTOMER-EDITABLE CALLER RULES -- added 2026-11-18
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# WHAT THESE ARE WORTH, STATED SO NOBODY OVER-INVESTS. Measured 2026-11-18 across both
# spend regions: of $2,273.82 of apportioned Bedrock spend, **$1.65 (0.1%)** sat in a
# principal KIND a use-case rule may legitimately claim. 97.1% was one human IAM user; the
# rest was evaluation jobs, AVA's own tooling and a Bedrock console role. These routes are
# right for a customer estate with real workloads, and on this estate they will honestly
# govern almost nothing -- which `by_kind` on the attribution response makes visible rather
# than presenting 677 callers as a mapping backlog.


def _rule_store_args():
    """(region, table). The rules live in the CONTROL-PLANE region, not the govern region.

    THE REASON IS RIGHT AND THE REGION FACT WAS WRONG; corrected 2026-12-01. This said the
    two regions "differ here (us-east-2 vs us-east-1)" and that "every `fsi-control-plane-*`
    table is in the former". Measured against the demo account: **all 23
    `fsi-control-plane-*` tables exist in BOTH us-east-1 and us-east-2 with byte-identical
    name sets**, and the deployed task definition sets `AWS_REGION = us-east-1`, so on the
    deployment this resolves us-east-1 - not us-east-2. The old text described the LOCAL
    compose config as if it were the deployment.

    `settings.AWS_REGION` is still the correct choice, for the reason the old comment gave:
    reading a control-plane table from the governed-fleet region is what once produced a
    `ResourceNotFoundException` on a Scan while a Bedrock read in the same request path
    succeeded. Keep the rule, drop the wrong fact - and note that because the same table
    NAMES exist in both regions, a wrong-region read here would not fail loudly. It would
    return the other region's rows.
    """
    return settings.AWS_REGION, getattr(settings, "GOVERN_CALLER_RULES_TABLE_NAME", "")


@router.get("/caller-rules", response_model=CallerRulesResponse)
def list_caller_rules(_=Depends(require_role(Role.VIEWER))):
    """The stored caller rules.

    `live` MEANS THE READ SUCCEEDED, never "rows came out". An unprovisioned table is a
    SUCCESSFUL read of an empty rule set (`live: true, provisioned: false`) because the
    feature was never deployed; a DENIED read is `live: false`. Those are different claims
    and conflating them would publish "you have no rules" over an estate we could not read
    -- the same defect as a denied tag read counted as an untagged agent.
    """
    from core.caller_rule_store import MAX_RULES, read_rules

    region, table = _rule_store_args()
    read = read_rules(region, table)
    rules, note = read.rules, read.note
    if rules is None:
        return CallerRulesResponse(
            # `provisioned` is NOT CONSULTED by the surface on this branch - `ruleStoreState`
            # checks `!live` first and returns 'unreadable' - but it is still a field on the
            # wire, so it must not assert something unmeasured. `read.provisioned` is None
            # here (nothing was read); True is the safe projection because claiming
            # "not provisioned" over a store we FAILED to read is the worse of the two
            # errors: it publishes "no rules can exist" about an estate we could not see.
            rules=[], provisioned=read.provisioned is not False,
            max_rules=MAX_RULES, live=False,
            source="caller-rule-store", note=note or "the caller-rule store could not be read",
        )
    # MEASURED, NOT PARSED OUT OF PROSE. This line used to be
    #     provisioned = "not provisioned" not in note and "no caller-rule store is ..." not in note
    # which made a correctness-bearing boolean depend on the exact wording of a note produced
    # in another module, with no test anywhere asserting the pairing. Rewording that note
    # would have silently flipped this to True, and the surface would then have rendered
    # "the rule store is provisioned and empty" over a table that does not exist - a
    # believable empty answer, which is the single defect shape this module is built to
    # avoid. `read.provisioned` is the DynamoDB outcome itself.
    provisioned = read.provisioned is not False
    return CallerRulesResponse(
        rules=[
            CallerRuleRow(
                rule_id=r.pattern, pattern=r.pattern, use_case_id=r.use_case_id,
                label=r.label, specificity=r.specificity,
                # Carried through, because a rule that may claim overhead or that
                # RECLASSIFIES a caller is materially different from an ordinary mapping
                # and a reader cannot tell from the pattern alone. Dropping them here
                # would be the same backend-field-with-no-surface gap these were added
                # to close.
                claims_overhead=r.claims_overhead,
                declared_kind=r.declared_kind,
            )
            for r in rules
        ],
        provisioned=provisioned,
        max_rules=MAX_RULES,
        live=True,
        source="caller-rule-store",
        note=note or None,
    )


@router.post("/caller-rules", response_model=CallerRuleWriteResponse)
def put_caller_rule(
    request: Request,
    rule_id: str = Body(..., embed=True),
    pattern: str = Body(..., embed=True),
    use_case_id: str = Body(..., embed=True),
    specificity: int = Body(1, embed=True),
    label: str = Body("", embed=True),
    claims_overhead: bool = Body(False, embed=True),
    declared_kind: Optional[str] = Body(None, embed=True),
    x_user_email: Optional[str] = Header(default=None, alias="x-user-email"),
    _=Depends(require_role(Role.ADMIN)),
):
    """Store one caller rule. ADMIN, because a rule REASSIGNS REAL MONEY between use cases.

    IT IS A POST WITH A BODY ON PURPOSE, so the write cannot be reached by editing a URL --
    the same reasoning as `/govern/enforcement/model-deny-apply`.

    `set_by` IS NEVER DEFAULTED TO A PLACEHOLDER. `audit_actor` is called with
    `default=""` rather than its usual `"unknown"`, and the store REFUSES an empty author:
    this repo has already shipped a write that stored `set_by: "unknown"` and produced a
    row nobody could correct, because nothing identified who set it. A rule with no author
    is refused instead.

    A REFUSAL IS A 200 THAT CHANGED NOTHING, reported as `written: false` with the reason.
    The surface must read `written`, not the status code.

    TWO FIELDS THAT CHANGE WHAT A RULE MAY DO, both added 2026-11-23 because the store and
    the classifier honoured them while NO API COULD SET THEM -- the capability existed and
    was unreachable, which is the same defect this module keeps finding elsewhere:

    `claims_overhead` lets the rule claim a kind that is normally not claimable, and ONLY an
    overhead kind (eval-job, platform-tooling, service-role). It cannot claim a person or an
    unidentified principal; `classify_caller` refuses that regardless of this flag. Charging
    governance overhead to a cost center is a legitimate pattern that worked before
    claimability was enforced, and this is how it keeps working -- as a stated decision.

    `declared_kind` declares WHAT a matching caller is, overriding inference. Needed because
    inference provably cannot reach two cases: an Isengard-style `assumed-role/Admin/<alias>`
    session is a person and looks like nothing, and a hand-rolled IRSA role is a Kubernetes
    workload and looks like nothing. Measured on this account 2026-11-23, both sit in
    `unknown`, which is neither claimable nor overridable -- so their spend is unattributable
    until someone says what they are.

    IT CUTS BOTH WAYS, WHICH IS WHY IT IS ADMIN AND WHY `set_by` IS RECORDED. Declaring a
    session `human` protects that spend from being charged to a use case; declaring a role
    `kubernetes` makes it chargeable. An unrecognised kind is IGNORED downstream rather than
    stored as truth, so a typo degrades to the previous behaviour instead of a wrong answer.
    """
    from core.caller_rule_store import put_rule

    region, table = _rule_store_args()
    actor = audit_actor(request, x_user_email, default="")
    written, message = put_rule(
        region=region, table_name=table, rule_id=rule_id, pattern=pattern,
        use_case_id=use_case_id, specificity=specificity, label=label, set_by=actor,
        claims_overhead=claims_overhead, declared_kind=declared_kind,
    )
    return CallerRuleWriteResponse(written=written, rule_id=rule_id, message=message)


@router.delete("/caller-rules/{rule_id}", response_model=CallerRuleWriteResponse)
def delete_caller_rule(
    rule_id: str,
    _=Depends(require_role(Role.ADMIN)),
):
    """Remove one caller rule. ADMIN, same reasoning as the write.

    Deleting a rule that is not there SUCCEEDS (DynamoDB's semantics) and is reported as
    "no longer present" rather than as a deletion, so a no-op cannot read as having removed
    something that never existed.
    """
    from core.caller_rule_store import delete_rule

    region, table = _rule_store_args()
    deleted, message = delete_rule(region, table, rule_id)
    return CallerRuleWriteResponse(written=deleted, rule_id=rule_id, message=message)

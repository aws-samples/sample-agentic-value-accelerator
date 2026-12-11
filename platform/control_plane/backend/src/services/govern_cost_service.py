"""Govern Cost service — reads real AWS spend from Cost Explorer.

Read-through (no DynamoDB): Cost Explorer is the source of truth. Mirrors the
Govern service convention — constructed with a region, creates its own boto3
client, and degrades gracefully: if Cost Explorer is unreachable or access is
denied (e.g. running with no credentials / `ce:GetCostAndUsage` not granted), it
returns a `live=False` fallback summary rather than raising, so the FinOps
surface still renders and can badge the data honestly.

Cost Explorer note: `ce` is a global service but boto3 requires a region; AWS
routes `ce` calls through us-east-1 regardless, which is fine here.
"""

from __future__ import annotations

import hashlib
import logging
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from typing import Dict, List, Optional, Sequence

import boto3
from botocore.exceptions import BotoCoreError, ClientError
from pydantic import Field

import re

from core.region_config import get_governed_regions
from core.ttl_cache import get_or_load
from core.security_utils import mask_account_id, mask_arn_in_text, mask_budget_name
from core.use_case_scope import ScopeResolution, normalize_foundry_slug
from core import aws_clients
from core.aws_errors import err_label
from services.spend_aggregator import AGGREGATION_PERIODS, UNATTRIBUTED_USE_CASE
from services.use_case_scope_resolver import (
    ScopeMapSnapshot,
    UseCaseScopeResolver,
    SOURCE_TABLE as SCOPE_SOURCE_TABLE,
    SOURCE_UNAVAILABLE as SCOPE_SOURCE_UNAVAILABLE,
)
from models.govern_cost import (
    AgentCostAttribution,
    AgentCostResponse,
    AgentForecast,
    AgentForecastPoint,
    AgentForecastResponse,
    AnomalyMonitor,
    AnomalyMonitorsResponse,
    BedrockUsageMetrics,
    BedrockUsageResponse,
    CommitmentCoverage,
    CostAnomalies,
    CostAnomaly,
    CostByDay,
    CallerAttributionResponse,
    CallerSpendRow,
    CostByModel,
    CostByMonth,
    CostByOperation,
    CostByRegion,
    CostByService,
    CostByTagValue,
    CostCategoriesResponse,
    CostCategory,
    CostComparisonDriver,
    CostComparisonResponse,
    CostDriver,
    CostDriversResponse,
    CostForecast,
    CostModelBreakdown,
    CostOperationBreakdown,
    CostRegionBreakdown,
    Budget,
    BudgetsResponse,
    CostSummary,
    CostTagBreakdown,
    CostTrend,
    ProviderConnector,
    ProviderConnectorsResponse,
    QuotaUtilization,
    RICoverage,
    FinOpsDashboardSummary,
    RightsizingRecommendation,
    RightsizingResponse,
    RightsizingTarget,
    RIPurchaseRecommendation,
    RIPurchaseResponse,
    SavingsPlanCoverage,
    SavingsPlansPurchaseRecommendation,
    SavingsPlansPurchaseResponse,
    SavingsPlansUtilizationByTime,
    SavingsPlansUtilizationResponse,
    ServiceQuota,
    ServiceQuotasResponse,
    TagKeyOption,
    TagKeysResponse,
    TokenCost,
    TokenCostBreakdown,
    UsageBreakdown,
    UsageDetail,
    UseCaseSpend,
    UseCaseSpendResponse,
)

logger = logging.getLogger(__name__)

#: Record ceiling for the caller-attribution identity query (`_fetch_caller_token_split`).
#: Logs Insights cost is O(records scanned), so the read must be bounded -- and a read that
#: HITS the bound has not seen the whole estate, which is why `is_floor` travels with the
#: result rather than the counts being published as totals.
#:
#: A module constant rather than a local literal SO THE BOUNDARY CAN BE CROSSED BY A TEST.
#: With a hardcoded 10,000 no fixture could reach it, so `len(rows) >= limit` survived
#: being mutated to `False` (found 2026-11-17) -- the exact shape this repo records as
#: "a fixture that does not cross the branch the code branches on".
CALLER_SPLIT_RECORD_LIMIT = 10_000

# Cost Explorer calls are ~1s each and monthly spend barely moves intraday, so a
# 15-min TTL keeps repeat page loads instant. Applied to the model-surface reads.
_COST_TTL = 900

# The governed-AI footprint used to scope FinOps/chargeback reads to AI spend
# (not the whole AWS bill). Cost Explorer SERVICE dimension values.
_AI_SERVICE_NAMES = [
    "Amazon Bedrock",
    "Amazon Bedrock Service",
    "Amazon SageMaker",
    "Amazon Comprehend",
    "Amazon Textract",
    "Amazon Kendra",
]

# ─── AgentCore compute cost ───
#
# AgentCore meters two dimensions: vCPU-hours and GB-hours. The published list
# rates below are used ONLY as RELATIVE WEIGHTS when splitting the real Cost
# Explorer "Amazon Bedrock AgentCore" service line across runtimes.
#
# Why not bill straight off the rates: measured against the same 30-day window,
# 0.27 vCPU-hr + 22.04 GB-hr priced at list came to $0.12 while the real AgentCore
# service line for that window was $0.30 — the rates cover metered compute only,
# not the rest of what the service line carries, and they drift as pricing changes.
# Using them purely as ratios pins the allocated total to the actual bill, so any
# absolute inaccuracy in the rates cancels out.
_AGENTCORE_VCPU_HOUR_RATE = 0.0464
_AGENTCORE_GB_HOUR_RATE = 0.005

# Cost Explorer SERVICE dimension value for the AgentCore line. It is a DISTINCT
# service line from "Amazon Bedrock" / "Amazon Bedrock Service", so adding it to
# Bedrock token spend does not double count.
_AGENTCORE_SERVICE_NAMES = ["Amazon Bedrock AgentCore"]

# CloudWatch metered-usage metrics in AWS/Bedrock-AgentCore, mapped to the field
# they populate on a per-agent usage record.
_AGENTCORE_USAGE_METRICS = {
    "CPUUsed-vCPUHours": "cpu_hours",
    "MemoryUsed-GBHours": "mem_hours",
}

# GetMetricData caps a call at 500 queries AND 100,800 returned datapoints. With
# daily buckets a 6-month window is ~183 points per query, so 400 queries per call
# stays inside both ceilings (400 × 183 = 73,200).
_USAGE_QUERIES_PER_CALL = 400


def _agentcore_agent_id(name_dim: str) -> str:
    """Agent id from an AWS/Bedrock-AgentCore `Name` dimension.

    The dimension is '<agent>::<qualifier>' (e.g. 'my_agent::DEFAULT'). Truncating
    at '::' yields the SAME key the invocations and CPU/Memory metric families
    share, so per-agent spend and per-agent usage join exactly rather than fuzzily.
    Masked defensively in case a `Name` ever arrives as an account-qualified ARN.
    """
    return mask_account_id(name_dim.split("::")[0]) or ""


def _new_agent_row() -> dict:
    """Blank per-agent accumulator for the AgentCore cost join."""
    return {"invocations": 0, "tagged_cost": 0.0, "cpu_hours": 0.0, "mem_hours": 0.0}


# ─── Why per-agent Bedrock cost is pro-rata: ONE statement of it ───
#
# This sentence was previously typed out in four places that drifted apart: the
# /agent-costs note, the /agentcore-costs note, a code comment, and a frontend
# tooltip. The drift was not cosmetic - two of the four still carried the RETRACTED
# advice to "activate the `agent` cost-allocation tag", one carried the amputated
# stump of a half-applied correction ("...Activating the Bedrock spend is not
# tag-bearing..."), and one carried a hardcoded "(0 exist)" that was measured as 16.
#
# So: no count appears here. A count belongs to whatever read it, and the only read
# that measures this is `GET /govern/agentcore/attribution-readiness`, which calls
# `core.inference_profiles.attribution_is_live(profiles, profile_dimensioned_series)`.
# Hand-typing the number into a note is what produced "(0 exist)" against 16 live
# profiles; naming the endpoint instead cannot go stale.
#
# The actually-blocking fact, and it is the one nothing used to say: creating profiles
# attributes nothing. Attribution starts when the agents INVOKE THROUGH the profile
# ARN, which is a change in the agent repository and a redeploy.
_PRO_RATA_BLOCKER = (
    "Per-agent Bedrock cost here is a PRO-RATA share, not a measurement. An "
    "InvokeModel call is not a tagged resource, so no cost-allocation tag "
    "activation can attribute it — the `agent` key is not even present in "
    "ListCostAllocationTags because no resource carries it. The only "
    "application-level path open to this fleet is APPLICATION-type inference "
    "profiles (AWS Projects do not support bedrock-runtime), and creating them "
    "changes nothing until the agents pass the profile ARN where they currently "
    "pass a model id. See GET /govern/agentcore/attribution-readiness for the "
    "measured state of each prerequisite"
)


# ─── Dashboard-summary honesty ───
#
# Pure, module-level and separately testable ON PURPOSE. The defect it fixes was
# `live=True` with every AWS read failed, and a gate that only drives the whole
# method through boto3 stubs cannot assert the RULE - it can only assert one sample
# of it. Asserting the value of this function is what makes the rule checkable.

#: What each sub-fetcher of `_fetch_dashboard_summary` reads, keyed by the name the
#: futures map uses. Named so the note tells an operator WHICH grant is missing
#: rather than "something failed".
_DASHBOARD_READ_LABELS = {
    "mtd": "month-to-date total spend (ce:GetCostAndUsage)",
    "last_month": "last full month total spend (ce:GetCostAndUsage)",
    "ai_mtd": "month-to-date AI/ML spend (ce:GetCostAndUsage)",
    "ai_last_month": "last full month AI/ML spend (ce:GetCostAndUsage)",
    "budgets": "AWS Budgets (sts:GetCallerIdentity + budgets:DescribeBudgets)",
    "anomalies": "cost anomalies (ce:GetAnomalies)",
    "agents": "per-agent AgentCore cost (cloudwatch + ce:GetCostAndUsage)",
}


def _dashboard_summary_liveness(failed: list) -> tuple:
    """(live, note) for the FinOps dashboard summary, from the reads that FAILED.

    `live` is `all(ok)` - not "any read worked". A dashboard summary is read as one
    coherent statement about the account: "$X spent, N budgets, M of them over 100%".
    One missing read makes some number on that row a zero that is not a measurement,
    and the response model has no way to em-dash a single tile, so the whole statement
    degrades and the note says which read is missing. `budgets` failing is the sharpest
    case: `budgets_over_100_pct` would be 0 against a live breach.

    Returns `(True, None)` only when `failed` is empty, so a caller cannot get a live
    verdict with a non-empty failure list.
    """
    if not failed:
        return True, None
    labels = [_DASHBOARD_READ_LABELS.get(name, name) for name in failed]
    return False, (
        f"NOT MEASURED: {len(labels)} of {len(_DASHBOARD_READ_LABELS)} dashboard reads "
        f"failed - " + "; ".join(labels) + ". The figures on this card are NOT a "
        "measurement of zero: nothing was read. Grant the named actions, or check the "
        "region and credentials the backend resolved."
    )


def _split_budget_rows(raw: list) -> tuple:
    """Split `describe_budgets` rows into (assessable, unassessable-against-a-limit).

    A budget is assessable here only if it carries a numeric `BudgetLimit.Amount` GREATER
    THAN ZERO. A literal $0 limit is not reachable through the AWS console (a cost budget
    takes a positive amount) but it is withheld on the same grounds if it ever arrives:
    `actual / 0` has no value, so there is no percentage to publish.

    `BudgetLimit` is OPTIONAL in the Budgets API: the four RI/Savings-Plans types
    (RI_UTILIZATION, RI_COVERAGE, SAVINGS_PLANS_UTILIZATION, SAVINGS_PLANS_COVERAGE)
    carry a utilisation/coverage target instead and have no spending limit at all.

    The old code did `float(b.get("BudgetLimit", {}).get("Amount", 0) or 0)`, which
    turned that absence into a limit of 0.00 and then a `pct_used` of 0.0 - a limitless
    budget rendering as one at 0% of its limit, coloured green, while its real spend was
    still summed into the actual-versus-limit headline. So the row subtracted from the
    denominator and added to the numerator at the same time, and the `if limit > 0`
    guard meant it could never raise the over-80%/over-100% counts that make the
    headline a warning.
    """
    assessable, unassessable = [], []
    for b in raw or []:
        amount = (b.get("BudgetLimit") or {}).get("Amount")
        try:
            usable = amount is not None and float(amount) > 0
        except (TypeError, ValueError):
            usable = False
        (assessable if usable else unassessable).append(b)
    return assessable, unassessable


# ─── Cost Explorer USAGE_TYPE parsing (Bedrock) ───
#
# A Bedrock USAGE_TYPE is '<REGION>-<model SKU>-<metered unit>'. The metered unit
# describes WHAT was billed (token direction, cache read/write, cache TTL tier,
# cross-region routing, service tier) — never the model — so it is stripped whole
# before the model name is derived. Anchoring on the required '-tokens' /
# '-token-count' marker keeps a real SKU fragment (e.g. a '-1m' context window)
# from being mistaken for a suffix, and matching the compound form in one pass
# stops debris like '-1h' from leaking into a rendered model name.
# Callers that need the token/cache split (get_token_costs) classify it from the
# RAW usage type, so nothing is lost by dropping it here.
_USAGE_UNIT_SUFFIX_RE = re.compile(
    r"(?:-cache-(?:read|write))?"        # cache read/write
    r"(?:-(?:input|output))?"            # token direction
    r"(?:-tokens?|-token-count)"         # required metered-unit marker
    r"(?:-\d+[hm])?"                     # cache TTL tier: -1h, -5m
    r"(?:-cross-region)?"                # cross-region inference
    r"(?:-global)?"                      # global inference profile
    r"(?:-standard|-priority|-flex)?"    # service tier
    r"$"
)

# Cost Explorer writes older Bedrock SKUs as a single CamelCase run, and for
# Anthropic it puts the VERSION BEFORE THE TIER ('Claude4.5Opus') — the reverse of
# Bedrock's own model ids and catalog display names ('Claude Opus 4.5'). Split the
# run back into '<Family> <Tier> <Version>' so both parser branches emit the one
# canonical form. Only families CE actually writes as an unseparated run are
# listed, and the trailing-word anchor means already-delimited SKUs
# ('Llama3-1-70B', 'DeepSeek-R1', 'Magistral-Small-2509') are left untouched —
# blindly splitting CamelCase would mangle single-word names like 'DeepSeek'.
_CAMEL_SKU_RE = re.compile(
    r"^(Claude|Nova|Jamba|Mistral)"      # family
    r"(\d+(?:[.-]\d+)?)?"                # optional version: 4.5 / 4 / 2.0 / 1-5
    r"-?"
    r"([A-Za-z][A-Za-z0-9]*)$"           # tier / size word: Opus, Sonnet, Lite, Large
)

# Anthropic names the tier before the version ('Claude Opus 4.5'); every other
# Bedrock family names the version first ('Nova 2 Lite', 'Jamba 1.5 Large').
_VERSION_AFTER_TIER = {"Claude"}


def _canon_version(raw: str) -> str:
    """Canonicalize a SKU version fragment to the Bedrock display form.

    Model ids separate version parts with '-' while display names use '.', and a
    trailing '.0' is always dropped: '4-8' -> '4.8', '2.0' -> '2' (so CE's
    'Nova2.0Lite' lands on the catalog's 'Nova 2 Lite').
    """
    v = raw.replace("-", ".")
    return v[:-2] if v.endswith(".0") else v


def _cost_cache_note(result, cached_at: float):
    """Stamp an honest 'cached as of' age onto a live cost response."""
    if not getattr(result, "live", False):
        return result
    age = time.time() - cached_at
    if age < 2:
        return result
    stamp = f"Cached {int(age)}s ago"
    # ttl_cache hands back the object it still holds, so mutating result.note
    # would append a stamp per hit and grow the cached note without bound.
    # model_copy swaps only this top-level scalar, leaving the cache entry intact.
    note = f"{result.note} · {stamp}" if result.note else stamp
    return result.model_copy(update={"note": note})


# ─── the trailing-window filter: FOUR outcomes, not two ───
#
# `_fetch_by_use_case` used to decide window membership with `str(it.get("date", "")) <
# cutoff`, comparing a stored string against an ISO cutoff string. That happens to work
# for a well-formed `YYYY-MM-DD` and fails in OPPOSITE directions for the two malformed
# cases, which is why the same bad data deflated one number and inflated another:
#
#   no `date` attribute   `""` sorts BELOW every cutoff, so the row was dropped from every
#                         window. A $9.99 / 5-request row vanished and the endpoint
#                         published $12.00 where the store held $21.99 - an ABSENT read
#                         rendered as a confident exclusion.
#   `date="not-a-date"`   `"n"` sorts ABOVE every cutoff, so the row was counted in every
#                         window, however old. Published $19.77.
#   `date="2026-10"`      a MONTHLY period key (`spend_aggregator._get_period_key`) sorts
#                         below a `YYYY-MM-DD` cutoff in the same month, so every monthly
#                         roll-up was silently dropped.
#   `date="2026-W43"`     a WEEKLY period key sorts above every cutoff (`W` > any digit),
#                         so every weekly roll-up was always counted.
#
# So the date is PARSED now, and the parse has three results, not two: in the window, out
# of the window, or UNDETERMINED. Undetermined is a fourth bucket alongside in / out - it
# is not "out", because nothing was measured that would place it there, and it is not "in",
# because nothing was measured that would place it there either. Its rows are published in
# their own list with their own count and dollars, and `total_cost_usd` is then declared a
# FLOOR (`total_is_floor`) rather than a fact.
#
# Only `periods=["daily"]` is written today (`spend_aggregator_handler.py:254`), so in
# practice every live row is a `YYYY-MM-DD`. The coarser shapes are handled because
# `SpendAggregator.aggregate()` defaults to all four periods and anything calling it
# without the keyword fills this table with week and month keys.

# ─── ONE GRAIN, AND THE READER PICKS IT ───
#
# `SpendAggregator._get_period_key` emits FOUR period shapes for the same dollars -
# `2026-10-24T13:00:00Z` hourly, `2026-10-24` daily, `2026-W43` weekly, `2026-10` monthly -
# and `aggregate()` defaults to ALL FOUR. The DynamoDB key is `pk="SPEND#<slug>#<date>"` /
# `sk="MODEL#<model>"` with no grain component, so the four do not collide: one run of the
# writer with the default argument lands the same spend in this table four times over, at
# four different `pk`s, each row stamped with its own `period` attribute.
#
# This reader used to apply NO grain filter, and summed whatever it found. The four-times
# overstatement was LATENT rather than live only because
# `spend_aggregator_handler.py:254` happens to pass `periods=["daily"]` - i.e. the only
# thing standing between a customer-facing dollar figure and a 4x error was one keyword
# argument at one call site, enforced nowhere. (The live exposure was 2x, not 4x: the date
# classifier above already sends week and month KEYS to the undetermined bucket, but an
# hourly key parses to a perfectly readable calendar day, so hourly rows were counted
# IN-WINDOW alongside the daily rows that roll them up.)
#
# THE FIX IS IN THE READER, NOT THE WRITER'S DISCIPLINE. Three reasons:
#
#   1. The reader is where the total is PUBLISHED. A writer convention cannot be asserted
#      by the surface that depends on it, and this surface is the one that would be wrong.
#   2. `aggregate()`'s DEFAULT is all four grains, and no reader can safely consume that.
#      A reader that only works against a non-default argument is not defensive, it is
#      lucky.
#   3. A defensive reader keeps working if someone later enables weekly roll-ups for a
#      legitimate reason - which is a writer CHOICE, not a defect, and must not silently
#      quadruple a cost figure.
#
# So the grain is selected EXPLICITLY here, declared in every response on
# `ScopedUseCaseSpendResponse.reported_grain`, and every row at any other grain goes to the
# fourth bucket with its own reason (WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN) rather than
# being silently summed or silently dropped.
#
# AND A MIXED-GRAIN STORE IS DETECTABLE, which is the point of `grains_observed`. Filtering
# quietly would hide the thing an operator most needs to know: a store holding weekly rows
# means someone changed the writer, and this endpoint's answer to that must be to say so,
# not to tidy it away.

#: The ONE aggregation grain `_fetch_by_use_case` reports. `daily` because it is what the
#: only live writer emits (`spend_aggregator_handler.py:254`), because the window cutoff is
#: itself a calendar day so a day-grain row is the only shape that can be placed inside or
#: outside it without straddling, and because it is the finest grain that does not multiply
#: the row count by 24.
REPORTED_PERIOD_GRAIN = "daily"

#: `window_source` on a row whose spend date parsed to a single calendar day at or after
#: the cutoff. The DEFAULT, because that is what every well-formed daily row is, so nothing
#: else constructing a `ScopedUseCaseSpend` has to care about this field.
WINDOW_IN = "in-window"

#: Parsed to a single calendar day strictly BEFORE the cutoff. Excluded from the window,
#: and that exclusion is MEASURED - which is exactly what distinguishes it from the three
#: undetermined values below.
WINDOW_OUT = "out-of-window"

#: UNDETERMINED #1 - the row carries no `date` attribute at all, or only whitespace.
#: The operator fix is at the writer: every row needs an ISO UTC date.
WINDOW_UNDETERMINED_NO_DATE = "undetermined-no-date"

#: UNDETERMINED #2 - the row carries a `date` that is not a readable date in any shape.
#: Distinct from #1 because the fix is different: something WAS recorded and it is wrong,
#: rather than nothing having been recorded.
WINDOW_UNDETERMINED_UNREADABLE_DATE = "undetermined-unreadable-date"

#: UNDETERMINED #3 - the row's `date` is a period bucket COARSER than a day (`2026-10`
#: monthly, `2026-W43` weekly). This is genuinely undetermined rather than unreadable: the
#: value is perfectly well-formed, but a bucket spanning a week or a month can straddle a
#: day-grain cutoff, so no single in/out answer about it is true. Counting it whole would
#: over-report (it also double-counts the daily rows it rolls up) and dropping it silently
#: is the defect this whole block exists to remove.
#:
#: STILL REACHABLE after the grain filter below, and the row shape it now describes is a
#: narrower one: the GRAIN check runs first, so a row that DECLARES `period="weekly"` is
#: classified on its declaration and its `date` is never examined. What reaches this value
#: is the SELF-CONTRADICTING row - `period="daily"` next to `date="2026-W43"` - where the
#: declaration and the key disagree and neither can be trusted over the other. That is a
#: different defect from the one below (one attribute is wrong, rather than two attributes
#: being consistent about a grain this endpoint does not report), so it keeps its own value.
WINDOW_UNDETERMINED_COARSER_THAN_A_DAY = "undetermined-coarser-than-a-day"

#: UNDETERMINED #4 - the row's `period` attribute is not the aggregation grain this endpoint
#: reports (see REPORTED_PERIOD_GRAIN), or it is absent / not one of the four the writer can
#: emit at all.
#:
#: ONE value for all of those, and that is a deliberate judgement against splitting it
#: further. The rule in this block is that a reason earns its own constant only when the
#: OPERATOR FIX differs, and here it does not: finer (`hourly`), coarser (`weekly`,
#: `monthly`), absent and unrecognised all resolve to the same single action - make the
#: writer and this reader agree on one grain, by pinning `SpendAggregator.aggregate(
#: periods=[...])` to the grain reported here or by giving this endpoint a grain selector.
#: Which of the shapes it was is DIAGNOSTIC DETAIL, not a different fix, and it is published
#: as detail: the stored `period` value is quoted in the row's `window_note` and the whole
#: observed distribution is published in `grains_observed`, so an operator can tell an
#: hourly row from a weekly one from a typo without a second constant to branch on.
#:
#: It is a WINDOW reason rather than a scope or liveness one because the fourth bucket is
#: exactly the machinery this needs: the dollars must not enter `total_cost_usd` (they would
#: double-count the daily rows a coarser bucket rolls up, or be double-counted BY the daily
#: row that rolls THEM up), must not be dropped in silence, and must keep their row census.
WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN = "undetermined-not-the-reported-grain"

#: The closed set of `window_source` values that mean "neither in nor out". A consumer may
#: branch on it exhaustively; `_fetch_by_use_case` uses it to build the fourth bucket.
WINDOW_UNDETERMINED_SOURCES = frozenset({
    WINDOW_UNDETERMINED_NO_DATE,
    WINDOW_UNDETERMINED_UNREADABLE_DATE,
    WINDOW_UNDETERMINED_COARSER_THAN_A_DAY,
    WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN,
})

#: Operator-facing wording per undetermined reason, so a note can name the SPECIFIC cause
#: that occurred instead of listing the ones that might have.
WINDOW_UNDETERMINED_REASONS = {
    WINDOW_UNDETERMINED_NO_DATE: (
        "carry no `date` attribute at all, so there is no day to compare against the "
        "window cutoff"
    ),
    WINDOW_UNDETERMINED_UNREADABLE_DATE: (
        "carry a `date` that is not a readable calendar date"
    ),
    WINDOW_UNDETERMINED_COARSER_THAN_A_DAY: (
        "carry a `date` that is a weekly or monthly period bucket rather than one day, so "
        "it can straddle the window cutoff and also double-counts the daily rows it rolls up"
    ),
    WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN: (
        f"are aggregated at a grain other than the '{REPORTED_PERIOD_GRAIN}' one this "
        "endpoint reports, or declare no grain at all, so adding them would double-count "
        f"the '{REPORTED_PERIOD_GRAIN}' rows they roll up (or are rolled up by)"
    ),
}

#: The operator's NEXT ACTION per undetermined reason. Three of the four are fixed at the
#: aggregator's date stamping and one is not, so a single trailing sentence naming the date
#: would send the operator to the wrong attribute for the grain reason - which is the exact
#: failure mode the `unavailable-fallback` message was rewritten to remove further down
#: ("table not provisioned or access denied" against a table that was provisioned).
WINDOW_UNDETERMINED_FIXES = {
    WINDOW_UNDETERMINED_NO_DATE: (
        "Fix it at the spend aggregator, which must stamp every row with an ISO "
        "(YYYY-MM-DD) UTC day."
    ),
    WINDOW_UNDETERMINED_UNREADABLE_DATE: (
        "Fix it at the spend aggregator, which must stamp every row with an ISO "
        "(YYYY-MM-DD) UTC day."
    ),
    WINDOW_UNDETERMINED_COARSER_THAN_A_DAY: (
        "Fix it at the spend aggregator, which must stamp every row with an ISO "
        "(YYYY-MM-DD) UTC day."
    ),
    WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN: (
        f"Either pin the writer to one grain - `SpendAggregator.aggregate(periods=["
        f"'{REPORTED_PERIOD_GRAIN}'])`, which is what `spend_aggregator_handler` already "
        "passes - or ask for a grain selector on this endpoint. Nothing here is "
        "necessarily broken: a store written at several grains is a writer CHOICE, and this "
        "reader reports one of them rather than summing across all of them."
    ),
}

#: Which stored attribute an undetermined row's note is quoting. Three reasons quote `date`
#: and one quotes `period`; a note that said "stored value" for both would leave the
#: operator opening the wrong attribute.
WINDOW_UNDETERMINED_QUOTED_ATTRIBUTE = {
    WINDOW_UNDETERMINED_UNREADABLE_DATE: "date",
    WINDOW_UNDETERMINED_COARSER_THAN_A_DAY: "date",
    WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN: "period",
}

#: `grains_observed` key standing in for a row that carries no `period` attribute at all.
#: Parenthesised and spaced so it can never collide with a real grain token - every value
#: `_get_period_key` can produce is a bare lowercase word from AGGREGATION_PERIODS.
GRAIN_ABSENT = "(no period attribute)"

# Shape tests run BEFORE any `fromisoformat` call, and that order is the point. Python 3.11+
# widened `date.fromisoformat` to the full ISO 8601 date grammar, so `date.fromisoformat(
# "2026-W43")` SUCCEEDS and returns the Monday of that ISO week - silently converting a
# seven-day bucket into one day and publishing a sixth of it as a fact. The week and month
# shapes are therefore matched and classified explicitly, never parsed.
_SPEND_DATE_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")          # daily period key
_SPEND_DATE_DAY_BASIC = re.compile(r"^\d{8}$")                # ISO basic, e.g. 20261022
_SPEND_DATE_TIMESTAMP = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]")  # hourly period key
_SPEND_DATE_WEEK = re.compile(r"^\d{4}-W\d{2}$", re.IGNORECASE)   # weekly period key
_SPEND_DATE_MONTH = re.compile(r"^\d{4}-\d{2}$")              # monthly period key

#: Cap on how much of a bad `date` value is quoted back. The attribute is free text that
#: reaches the store from LiteLLM metadata, so its length is not this service's to trust.
_BAD_DATE_QUOTE_CHARS = 40


def _classify_spend_date(raw: object, cutoff: date) -> tuple[str, Optional[str]]:
    """Classify one spend row's stored `date` against the window cutoff.

    Returns `(window_source, quoted_value)`. `window_source` is one of `WINDOW_IN`,
    `WINDOW_OUT`, or one of the three `WINDOW_UNDETERMINED_*` values. `quoted_value` is
    the offending value, truncated and masked, on the undetermined-with-a-value branches
    and None otherwise - a note that cannot quote the token leaves the operator unable to
    tell a typo from a missing writer field.

    `cutoff` is a `datetime.date` computed by the caller from `datetime.now(timezone.utc)`,
    so every comparison here is against the SAME UTC clock the window itself is built from.
    There is deliberately no absolute date literal anywhere in this function: a hardcoded
    one in a test fixture already aged out of the 30-day window and failed ten tests
    reading exactly like the product bug they exist to catch.
    """
    if raw is None:
        return WINDOW_UNDETERMINED_NO_DATE, None
    text = str(raw).strip()
    if not text:
        return WINDOW_UNDETERMINED_NO_DATE, None

    # MASK FIRST, TRUNCATE SECOND. Truncating first can cut an ARN in half, leaving a
    # fragment `mask_arn_in_text` no longer recognises - and while `mask_account_id` would
    # still catch the 12 digits if they survived the cut, the ARN tail would not be reduced.
    # `mask_arn_in_text` before `mask_account_id`, per the platform rule: the ARN pass needs
    # the account segment intact to find its boundaries.
    masked = mask_account_id(mask_arn_in_text(text)) or ""
    quoted = masked[:_BAD_DATE_QUOTE_CHARS]

    # Coarser-than-a-day shapes first - see the comment on the regexes above.
    if _SPEND_DATE_WEEK.match(text) or _SPEND_DATE_MONTH.match(text):
        return WINDOW_UNDETERMINED_COARSER_THAN_A_DAY, quoted

    day: Optional[date] = None
    if _SPEND_DATE_DAY.match(text) or _SPEND_DATE_DAY_BASIC.match(text):
        try:
            day = date.fromisoformat(text)
        except ValueError:
            day = None
    elif _SPEND_DATE_TIMESTAMP.match(text):
        # An hourly period key is `%Y-%m-%dT%H:00:00Z`, and `date.fromisoformat` rejects a
        # trailing `Z` on every version. Normalised to UTC before taking the calendar day,
        # so a `+10:00` timestamp near midnight lands on the day the cutoff would put it on
        # rather than the day its own offset reads as.
        try:
            moment = datetime.fromisoformat(text.replace("Z", "+00:00").replace("z", "+00:00"))
        except ValueError:
            moment = None
        if moment is not None:
            if moment.tzinfo is None:
                # The writer stamps UTC (`_get_period_key` formats a UTC datetime), so a
                # naive value is read as UTC rather than as local time. Assuming local here
                # would shift a midnight row by a day on any non-UTC host.
                moment = moment.replace(tzinfo=timezone.utc)
            day = moment.astimezone(timezone.utc).date()

    if day is None:
        return WINDOW_UNDETERMINED_UNREADABLE_DATE, quoted
    return (WINDOW_IN if day >= cutoff else WINDOW_OUT), None


def _classify_spend_grain(raw: object) -> tuple[Optional[str], Optional[str], str]:
    """Decide whether one spend row is at the grain this endpoint reports.

    Returns `(window_source, quoted_period, grain_label)`.

    `window_source` is None when the row IS the reported grain, which is the caller's
    signal to go on and classify its `date`. Otherwise it is
    `WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN` and the row never reaches the date classifier
    at all - its grain is the dispositive fact and its date cannot change it.

    `quoted_period` is the stored value, masked and truncated, or None when there was no
    value to quote. `grain_label` is the census key for `grains_observed`: the normalized
    grain token, or `GRAIN_ABSENT`, or the masked token for anything unrecognised.

    THERE IS NO `fromisoformat` IN HERE AND THIS FUNCTION NEVER TOUCHES `date`. It reads
    only the `period` ATTRIBUTE, so it cannot re-open the trap `_classify_spend_date`
    documents above: `date.fromisoformat("2026-W43")` SUCCEEDS on Python 3.11+ and returns
    that ISO week's Monday, silently turning a seven-day bucket into one day. The shape
    regexes there still run BEFORE any parse, and running this grain check first does not
    move that ordering - it only means a row that declares its grain is answered on the
    declaration rather than on a string shape.

    The comparison is case-folded. `period` is a controlled vocabulary of four lowercase
    tokens (`AGGREGATION_PERIODS`) and `_get_period_key` raises on anything else, so only a
    hand-edited row can carry `"Daily"` - and treating that as a grain this endpoint does
    not report would be the READER inventing a distinction the writer never made. Case
    folding a closed vocabulary is normalization, not guessing; `normalize_foundry_slug`
    does the same thing to the slug on this same row.
    """
    if raw is None:
        return WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, None, GRAIN_ABSENT
    text = str(raw).strip()
    if not text:
        # Blank and whitespace join absent rather than being quoted as a value: there is
        # nothing to show an operator, and `(stored period: '')` reads as a bug in the note.
        return WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, None, GRAIN_ABSENT
    folded = text.lower()
    # MASK BEFORE TRUNCATE, `mask_arn_in_text` before `mask_account_id` - same order and
    # same reasons as `_classify_spend_date`. `period` is no more trustworthy than `date`:
    # both reach the store as free text and both are quoted back into a response AND a
    # `grains_observed` key, so both go through the maskers.
    masked = mask_account_id(mask_arn_in_text(text)) or ""
    quoted = masked[:_BAD_DATE_QUOTE_CHARS]
    if folded == REPORTED_PERIOD_GRAIN:
        return None, None, REPORTED_PERIOD_GRAIN
    if folded in AGGREGATION_PERIODS:
        # A recognised grain, just not this endpoint's. The census key is the normalized
        # token so `hourly` and `Hourly` are one row of the distribution, not two.
        return WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, quoted, folded
    # Unrecognised. The census key is the MASKED token rather than a single catch-all
    # bucket, because an operator chasing a mixed-grain store needs to see which token the
    # writer actually wrote; the mask is why that is safe to publish.
    return WINDOW_UNDETERMINED_NOT_REPORTED_GRAIN, quoted, quoted


# ─── THE NON-SPEND ROW: a bookkeeping row is not undetermined spend ───
#
# This table is NOT a pure spend table. Both write paths keep their own sync cursor as an
# ordinary item in it, so a scan of a perfectly healthy store returns rows that are not
# spend records at all:
#
#   pk="SYNC_STATE#spend_aggregator" / sk="LAST_RUN"
#       `spend_aggregator_handler._save_last_sync_timestamp`. Carries `last_sync_timestamp`
#       and `updated_at`, and NOTHING else - no `date`, no `period`, no `use_case_id`, no
#       `total_cost_usd`.
#   pk="META#SPEND_AGGREGATOR" / sk="LAST_SYNC"
#       `spend_aggregator.FinOpsDataStoreWriter.save_last_sync_timestamp`. Carries
#       `timestamp` and `updated_at`. A SECOND shape, from a different class, which is the
#       whole reason this is not a one-line `pk` comparison.
#
# `_fetch_by_use_case` scans the table with no filter, so both were classified as SPEND
# rows. Having no `period`, they went to the fourth bucket under
# `undetermined-not-the-reported-grain` (the grain check runs first; before that check
# existed it was `undetermined-no-date`), which made `total_is_floor` TRUE on every healthy
# populated store - telling a customer the published total was a lower bound when it covered
# every spend row in the store. The doctrine runs in BOTH directions: a total that excludes
# rows declares itself a floor WITH the count, and a total that excludes nothing must not
# claim to be one.
#
# They also landed under `use_case_id="unknown"`, so they appeared in `window_undetermined`
# as a billing token with excluded spend, mixed in with genuinely unattributable dollars.
#
# HOW A NON-SPEND ROW IS IDENTIFIED, AND WHY THIS WAY. Two tests, and a row is non-spend
# only when BOTH agree. Each one alone fails in a direction the other covers:
#
#   1. ITS PRIMARY KEY IS OUTSIDE THE SPEND NAMESPACE. Every spend record either writer
#      produces is `pk=f"SPEND#{use_case}#{date}"` - the two bookkeeping rows are under
#      `SYNC_STATE#` and `META#`. This is a POSITIVE test for what a spend row IS, made
#      against the one attribute DynamoDB will not let a writer omit or malform, and it is
#      already the convention the two sibling readers of this same table use server-side
#      (`litellm.py`: `begins_with(pk, :prefix)` with `:prefix="SPEND#"`). A prefix match on
#      `SYNC_STATE#` would have missed `META#SPEND_AGGREGATOR` entirely, and the full
#      literal would have missed both the second shape AND the next one someone adds.
#
#      Deliberately NOT a test on the ATTRIBUTES a spend row needs, which was the obvious
#      alternative and is wrong here: a spend row with no `date`, an unreadable `date` or a
#      `period` at the wrong grain is EXACTLY what the four undetermined buckets exist to
#      report. An attribute-completeness test would reclassify every one of those as
#      "not a spend row", delete the four buckets' only reachable inputs, and hide the
#      writer defects this file was built to surface. Identity is not validity.
#
#   2. IT MAKES NO CLAIM ABOUT SPEND. It carries none of `SPEND_ROW_MARKER_ATTRIBUTES`.
#      This is the guard on the exclusion rather than the reason for it: if someone adds a
#      SECOND spend-row shape under a different `pk` namespace, test 1 alone would drop its
#      dollars out of the census silently - the opposite defect, and a worse one. With this
#      test, such a row stays in the spend census and its date and grain are classified
#      normally, so if it cannot be placed it declares a floor and is never lost.
#
#      Write stamps are NOT markers. `updated_at`, `last_updated`, `timestamp` and
#      `last_sync_timestamp` say when a row was written, not what was spent - and both
#      bookkeeping rows carry one, so admitting them as markers would defeat the test.
#
# A NON-SPEND ROW DOES NOT VANISH. It is counted in `non_spend_rows`, its `pk` namespace is
# published in `non_spend_key_namespaces`, and `rows_scanned` still counts it - because
# `rows_scanned` means "rows the scan actually saw" and that is the only figure that proves
# the census is complete. The published identity is therefore
# `rows_in_window + rows_out_of_window + window_undetermined_row_count + non_spend_rows ==
# rows_scanned`, and it is checked in code (see `_fetch_by_use_case`).

#: The partition-key namespace every spend record is written under, by BOTH write paths
#: (`FinOpsDataStoreWriter._to_dynamo_item` and
#: `spend_aggregator_handler._write_to_dynamodb_idempotent`, which format the identical
#: `f"SPEND#{record.use_case}#{record.date}"`). The same prefix `litellm.py`'s two readers
#: already filter this table on server-side.
SPEND_ROW_PK_PREFIX = "SPEND#"

#: Attributes whose presence means a row is making a CLAIM ABOUT SPEND, whatever its key
#: looks like. Spend FACTS only: the dollars, the tokens, the requests, and the three
#: dimensions they are recorded against. Write stamps are excluded on purpose - see test 2
#: above - and so is `avg_latency_ms`, which `FinOpsDataStoreWriter` writes but
#: `spend_aggregator_handler` does not, so it is not a reliable marker of either shape.
SPEND_ROW_MARKER_ATTRIBUTES = frozenset({
    "use_case_id",
    "model_id",
    "period",
    "date",
    "total_cost_usd",
    "input_tokens",
    "output_tokens",
    "request_count",
})

#: `non_spend_key_namespaces` key for a row that carries no `pk` at all. DynamoDB cannot
#: store such an item, so this is unreachable through the table - it exists because the
#: census must stay total against a stubbed or replayed scan response too.
NON_SPEND_NAMESPACE_ABSENT = "(no pk attribute)"

#: Cap on distinct keys in `non_spend_key_namespaces`, and the bucket the remainder is
#: totalled under. The namespace is the segment before the first `#`, so real data is
#: low-cardinality by construction (`SYNC_STATE`, `META`); the cap is there so a store of
#: hand-written rows with unique `#`-free keys cannot grow an unbounded response body.
_NON_SPEND_NAMESPACE_CAP = 12
NON_SPEND_NAMESPACE_OVERFLOW = "(other namespaces)"

#: Cap on how much of a `pk` namespace is quoted back, same reason as `_BAD_DATE_QUOTE_CHARS`.
_NAMESPACE_QUOTE_CHARS = 40


def _is_spend_row(item: dict) -> bool:
    """True when `item` is a spend record rather than one of the table's bookkeeping rows.

    Both tests described in the block above must agree before a row is called non-spend:
    its `pk` must be outside the `SPEND#` namespace AND it must carry none of
    `SPEND_ROW_MARKER_ATTRIBUTES`. A row inside the namespace is a spend row whatever its
    attributes look like, because an attribute defect on a spend row is what the four
    undetermined buckets report; a row outside it that still carries spend facts stays in
    the census, because losing measured dollars is worse than counting a stray row.

    `None` is tested explicitly rather than by falsiness: `total_cost_usd=Decimal("0")`,
    `request_count=0` and `input_tokens=0` are all falsy and all REAL MEASUREMENTS, and a
    measured-zero spend row must survive.
    """
    pk = item.get("pk")
    if pk is not None and str(pk).startswith(SPEND_ROW_PK_PREFIX):
        return True
    return any(item.get(attr) is not None for attr in SPEND_ROW_MARKER_ATTRIBUTES)


def _census_shortfall(
    rows_scanned: int, rows_in: int, rows_out: int,
    undetermined_rows: int, non_spend_rows: int,
) -> int:
    """THE CENSUS IDENTITY, as the one number that says whether it holds.

        rows_in + rows_out + undetermined_rows + non_spend_rows == rows_scanned

    Returns `rows_scanned` minus the four buckets: 0 when the identity holds, positive when
    rows the scan returned landed in no bucket, negative when a row was double-counted.

    A NAMED FUNCTION rather than an inline expression, because the identity is the thing
    `rows_scanned` exists to prove and a proof nobody evaluates is a claim. Returning the
    shortfall rather than a bool lets the caller say HOW MANY rows are unaccounted for,
    which is the difference between a disclosure and an alarm.
    """
    return rows_scanned - (rows_in + rows_out + undetermined_rows + non_spend_rows)


def _non_spend_namespace(item: dict) -> str:
    """Census key for one non-spend row: its `pk` namespace, masked and truncated.

    The segment BEFORE the first `#` and not the whole `pk`, for two reasons: it keeps the
    key count low enough to publish (`SYNC_STATE`, `META`) and it does not echo the slug or
    date a fuller key would carry.

    Masked because this becomes a RESPONSE FIELD and a dict KEY, exactly like a
    `grains_observed` key - `mask_arn_in_text` first so the ARN pass still has the account
    segment intact to find its boundaries, then `mask_account_id`, then truncate.
    """
    pk = item.get("pk")
    if pk is None:
        return NON_SPEND_NAMESPACE_ABSENT
    text = str(pk).strip()
    if not text:
        return NON_SPEND_NAMESPACE_ABSENT
    namespace = text.split("#", 1)[0] or NON_SPEND_NAMESPACE_ABSENT
    masked = mask_account_id(mask_arn_in_text(namespace)) or ""
    return masked[:_NAMESPACE_QUOTE_CHARS] or NON_SPEND_NAMESPACE_ABSENT


# ─── Per-use-case spend: the Foundry-slug -> uc- anchor join ───
#
# The FinOps spend store is keyed on the Foundry SLUG (concept C): spend_aggregator
# writes pk="SPEND#<slug>#<date>" with a `use_case_id` ATTRIBUTE that holds the slug,
# taken from LiteLLM virtual-key metadata["use_case"]. The scope anchor every module
# is meant to filter by is the REGISTERED use case id, `uc-<10hex>` (concept A).
# Those are two namespaces under one name, so /by-use-case reported spend that could
# not be attributed to an initiative at all.
#
# These two models carry BOTH: `use_case_id` keeps holding the slug (every existing
# consumer - Chargeback.tsx, UnitEconomics.tsx, FinOps.tsx - reads it and must not
# change meaning), `foundry_slug` states that explicitly, and `scope_use_case_id`
# carries the anchor when, and only when, the join was actually measured.
#
# They subclass rather than extend models/govern_cost.py because that module is owned
# by a different stream in this change; folding these fields into UseCaseSpend /
# UseCaseSpendResponse is the follow-up.


class ScopedUseCaseSpend(UseCaseSpend):
    """One spend row, plus the outcome of resolving its slug to a `uc-` anchor.

    `scope_use_case_id` is set ONLY on resolver outcome 1 (exactly one registered use
    case claims the slug). Every other outcome leaves it None and says why in
    `scope_note` - there is no sentinel, no "unknown" string and no empty string,
    because a placeholder in a join key is a fabricated join.

    `scope_source` is the fact, not a flavour of falsy:
      `prioritization-table` - the mapping was READ. Absence here is measured absence.
      `unavailable`          - the mapping could not be read. Attribution is UNKNOWN.
      `no-slug`              - the row carries no Foundry slug to resolve at all.
      `malformed-slug`       - the row carries a token that is not a well-formed slug, so
                               no registered use case can claim it. Also measured absence,
                               but a different operator fix, so a different value.
    """

    foundry_slug: str = Field(
        ...,
        description=(
            "The Foundry slug this spend was recorded under (concept C). Empty only when "
            "the row carried no token at all or just the 'unknown' placeholder; when "
            "scope_source is 'malformed-slug' this echoes the stored token verbatim and "
            "is deliberately NOT a well-formed slug."
        ),
    )
    scope_use_case_id: Optional[str] = Field(
        default=None,
        description="Registered use case anchor (uc-<10hex>), set only when measured.",
    )
    scope_source: str = Field(
        ..., description="prioritization-table | unavailable | no-slug | malformed-slug",
    )
    scope_note: Optional[str] = Field(
        default=None,
        description="Mandatory whenever scope_use_case_id is null: names the concrete reason.",
    )

    # ── the window dimension, which is independent of the scope dimension above ──
    # A row has BOTH facts and they fail separately: a perfectly attributed row can have an
    # unreadable date, and a row with a clean date can be unattributable. Borrowing one
    # dimension's flag for the other is what produced the original bug report upstream of
    # this field, so they are two fields and neither is derived from the other.
    window_source: str = Field(
        default=WINDOW_IN,
        description=(
            "in-window | out-of-window | undetermined-no-date | undetermined-unreadable-date "
            "| undetermined-coarser-than-a-day | undetermined-not-the-reported-grain. "
            "Defaults to in-window, which is what every row in `by_use_case` is; the "
            "undetermined values appear only on rows in `window_undetermined`."
        ),
    )
    window_note: Optional[str] = Field(
        default=None,
        description=(
            "Mandatory whenever window_source is undetermined: names the concrete reason "
            "and quotes the stored `date` value when there was one."
        ),
    )


class ScopedUseCaseSpendResponse(UseCaseSpendResponse):
    """Per-use-case spend with the scope join and its unattributed remainder.

    TWO INDEPENDENT SPLITS, and they must not be read as one. The ATTRIBUTION split
    (`attributed` / `unattributed` / `attribution_unknown`) says which initiative each
    in-window dollar belongs to. The WINDOW split (`rows_in_window` /
    `rows_out_of_window` / `window_undetermined_row_count`) says whether a stored row
    belongs in the reported period at all. A row can be fully attributed and have an
    unreadable date, or have a clean date and be unattributable.

    `total_cost_usd` is the sum over every row IN `by_use_case`, attributed or not, and
    the three attribution cost buckets always re-add to it. A scope-filtered figure that
    silently dropped the unattributed rows would be a derived number under a Live badge.

    `total_cost_usd` is a FLOOR, not the measured whole, whenever `total_is_floor` is
    True. The rows behind that are in `window_undetermined` with their own count, dollars
    and request count: their spend date could not be placed inside or outside the window,
    so they are neither added (which would over-report, and is what a garbage date used
    to do) nor dropped in silence (which under-reports, and is what an absent date used
    to do). And the converse half is equally load-bearing: a total that excludes NOTHING
    must not claim to be a floor, which is what the fourth census bucket below is for.

    THE CENSUS IDENTITY, which is total and is checked in `_fetch_by_use_case`:

        rows_in_window + rows_out_of_window + window_undetermined_row_count
            + non_spend_rows == rows_scanned

    `rows_scanned` means "rows the scan actually saw" and keeps that meaning - it is the
    only figure that proves the census is complete, so a non-spend row still counts toward
    it. `non_spend_rows` is the fourth term and it exists because this table is NOT a pure
    spend table: both write paths keep a sync cursor in it as an ordinary item, and
    classifying those as undetermined SPEND set `total_is_floor` True on every healthy
    populated store. They are excluded from the spend census, never silently: the count is
    published and so is the `pk` namespace census beside it.

    ONE GRAIN, STATED. `reported_grain` names the single aggregation grain these figures
    are at, and `grains_observed` is the census of every grain the store actually held. The
    writer emits up to four shapes of the SAME dollars under four different `pk`s, so a
    reader that summed whatever it found could publish up to 4x the real spend; rows at any
    other grain are in `window_undetermined` under
    `undetermined-not-the-reported-grain`. More than one key in `grains_observed` is a
    MIXED-GRAIN store and is reported as such rather than filtered in silence.

    `live` follows the aggregate, not the rows: if any slug's attribution could not
    be determined (resolver outcome 4) this is False with a note naming how many, even
    though the DOLLARS are measured. Rows that did resolve keep their anchor either way.
    An undetermined WINDOW does NOT flip `live`, deliberately: the in-window dollars were
    measured, and demoting them to a Demo badge over an unreadable date on a DIFFERENT row
    would lose a real measurement to make a point about a missing one. `total_is_floor`
    carries that caveat instead, which is what a caveat is for. A row at another GRAIN does
    not flip it either, for the same reason and one more: a multi-grain store is a writer
    choice rather than a failed read, so there is nothing unmeasured to demote.
    """

    by_use_case: List[ScopedUseCaseSpend] = Field(
        default_factory=list,
        description=(
            "Rows whose spend date was measured to fall INSIDE the window. Rows whose "
            "window membership could not be determined are in `window_undetermined`, "
            "never here, so a consumer summing this list can never silently include them."
        ),
    )

    attributed_count: int = Field(
        default=0, description="Rows whose slug resolved to exactly one registered use case."
    )
    unattributed_count: int = Field(
        default=0,
        description=(
            "Rows whose lack of attribution was MEASURED - the mapping was read and no "
            "single use case claims the slug, or the row carries no slug."
        ),
    )
    attribution_unknown_count: int = Field(
        default=0,
        description="Rows whose attribution could NOT be determined - the mapping was unreadable.",
    )
    attributed_cost_usd: float = 0.0
    unattributed_cost_usd: float = 0.0
    attribution_unknown_cost_usd: float = 0.0

    scope_live: bool = Field(
        default=False, description="True when the slug -> uc- mapping was read successfully."
    )
    scope_source: str = Field(
        default="unavailable", description="prioritization-table | unavailable"
    )
    scope_note: Optional[str] = None

    # ── the fourth bucket: rows that are neither in nor out of the window ──
    window_undetermined: List[ScopedUseCaseSpend] = Field(
        default_factory=list,
        description=(
            "Rows whose spend date could NOT be placed inside or outside the window "
            "(absent, unreadable, or a period bucket coarser than a day). Their own list, "
            "not merged into `by_use_case` and not dropped. Each row's `window_source` "
            "names which of the three reasons applies and `window_note` quotes the stored "
            "value. Their dollars are NOT in `total_cost_usd`."
        ),
    )
    # THESE EIGHT ARE NULLABLE AND THE NULL IS THE POINT. They are row CENSUS figures, and
    # a census of zero rows is a different fact from never having counted: on the
    # `not-configured` and `unavailable-fallback` arms no scan was attempted at all, so
    # `0` there would publish "the store holds nothing undetermined" as a measurement when
    # nothing was measured - which is the exact failure this whole change exists to remove.
    # `None` means "not counted", `0` means "counted, and it was none".
    window_undetermined_row_count: Optional[int] = Field(
        default=None,
        description=(
            "SPEND-STORE ROWS (not slug groups) whose window membership is undetermined. "
            "`len(window_undetermined)` is the group count and is usually smaller, because "
            "rows are grouped by (slug, reason). NULL when no scan was attempted."
        ),
    )
    window_undetermined_cost_usd: Optional[float] = Field(
        default=None,
        description=(
            "Dollars in those rows, EXCLUDED from total_cost_usd. This is the size of the "
            "gap between the reported floor and the store's whole. NULL when no scan was "
            "attempted - test `is None`, not falsiness, because 0.0 is a real answer."
        ),
    )
    window_undetermined_request_count: Optional[int] = Field(
        default=None,
        description=(
            "Requests in those rows, also excluded from the window figures. Published "
            "separately because a sub-cent row's request count is not zero even when its "
            "rounded dollars are. NULL when no scan was attempted."
        ),
    )
    rows_scanned: Optional[int] = Field(
        default=None,
        description=(
            "Every spend row read from the store across all scan pages - the ATTEMPTED "
            "count the floor is relative to. NULL on the not-configured and unreachable "
            "arms, where nothing was attempted; 0 when the table was read and was empty."
        ),
    )
    rows_in_window: Optional[int] = Field(
        default=None,
        description=(
            "Of `rows_scanned`, those measured to be inside the window. NULL when no scan "
            "was attempted."
        ),
    )
    rows_out_of_window: Optional[int] = Field(
        default=None,
        description=(
            "Of `rows_scanned`, those measured to be OLDER than the cutoff. A measured "
            "exclusion, which is what separates it from the undetermined count. NULL when "
            "no scan was attempted."
        ),
    )
    non_spend_rows: Optional[int] = Field(
        default=None,
        description=(
            "Of `rows_scanned`, those that are NOT spend records at all and so were "
            "excluded from the spend census rather than called undetermined spend. This "
            "table is not a pure spend table: both write paths keep a sync cursor in it as "
            "an ordinary item (`SYNC_STATE#spend_aggregator`/`LAST_RUN` and "
            "`META#SPEND_AGGREGATOR`/`LAST_SYNC`), and counting those as undetermined spend "
            "made `total_is_floor` True on every healthy populated store. Published rather "
            "than silently skipped, so a sudden jump is visible; 1 or 2 is the normal "
            "steady state. These rows are NOT a gap in the total - there is no spend in "
            "them to be missing. NULL when no scan was attempted."
        ),
    )
    non_spend_key_namespaces: Optional[Dict[str, int]] = Field(
        default=None,
        description=(
            "`pk` namespace (the segment before the first '#') -> number of non-spend rows "
            "carrying it. The diagnostic beside `non_spend_rows`, for the same reason "
            "`grains_observed` sits beside the grain filter: a count says a jump happened "
            "and this says which kind of row caused it. Keys are masked and truncated like "
            "any other echoed stored value, and capped in number with the remainder "
            "totalled under `(other namespaces)` so the response body stays bounded. NULL "
            "when no scan was attempted; `{}` means counted, and every row was a spend row."
        ),
    )
    total_is_floor: bool = Field(
        default=False,
        description=(
            "True when at least one row was excluded as window-undetermined, so "
            "total_cost_usd is a LOWER BOUND rather than the measured whole. A consumer "
            "must not present the total as complete while this is true. A plain bool, not "
            "nullable, because it is a CAVEAT and not a measurement: on the arms where "
            "nothing was scanned there is no total to caveat and `live` already says so. "
            "A NON-SPEND row does NOT make the total a floor, and that is the point of "
            "counting them separately: there is no spend in a sync-cursor row for the total "
            "to be missing, so calling it undetermined spend put a false lower-bound caveat "
            "on a complete figure on every healthy populated store. "
            "NOTE on the grain reason: the excluded dollars must NOT simply be added back "
            "to reach 'the real number' - a coarser roll-up double-counts the reported-grain "
            "rows beneath it. The floor claim is about which STORED ROWS the total covers, "
            "and the note says which arithmetic is and is not valid."
        ),
    )

    # ── the grain dimension: which of the writer's four period shapes this total is ──
    reported_grain: str = Field(
        default=REPORTED_PERIOD_GRAIN,
        description=(
            "The ONE aggregation grain `total_cost_usd` and `by_use_case` are reported at. "
            "`SpendAggregator._get_period_key` emits four shapes for the same dollars and "
            "`aggregate()` defaults to all four, so a reader that summed whatever it found "
            "could overstate spend by up to 4x. This states the selected grain instead of "
            "leaving it implicit. NOT nullable and set on EVERY arm including the ones that "
            "scanned nothing: it is a DECLARATION about this reader, not a measurement of "
            "the store, so it is true even when there is no store to measure."
        ),
    )
    grains_observed: Optional[Dict[str, int]] = Field(
        default=None,
        description=(
            "Stored `period` value -> number of scanned rows carrying it, over every SPEND "
            "row read (non-spend rows are out of this census too - counting the sync "
            "cursor's absent `period` here put `(no period attribute)` in the distribution "
            "of every healthy store). MORE THAN ONE KEY MEANS A MIXED-GRAIN STORE, which means someone changed "
            "the writer - published rather than quietly filtered, because silently ignoring "
            "those rows is exactly how a writer change goes unnoticed. Keys are the "
            "normalized grain token, `(no period attribute)` for a row that declares none, "
            "or the masked stored token for anything outside the writer's four. NULL when no "
            "scan was attempted - a census, like the six above, so `None` means 'not "
            "counted' and `{}` would mean 'counted, and the store was empty'."
        ),
    )


#: `scope_source` on a row where the row carries no Foundry slug to resolve at all.
#: Distinct from `unavailable` (the mapping could not be read) and from
#: `prioritization-table` (it was read and nobody claims the slug).
SCOPE_SOURCE_NO_SLUG = "no-slug"

#: `scope_source` on a row whose stored token is non-empty but is not a well-formed Foundry
#: slug (`"KYC Banking"` - spaces and capitals). Its own value because the operator's fix is
#: its own: `no-slug` means nothing was recorded, `prioritization-table` means a real slug
#: nobody claims yet, and this means the token can never be claimed by anything until the
#: deploy request that produced it is corrected. It is still MEASURED absence - the row
#: states which token billed it, and no well-formed mapping entry can match a malformed one.
SCOPE_SOURCE_MALFORMED_SLUG = "malformed-slug"


def _scope_fingerprint(snapshot: ScopeMapSnapshot) -> str:
    """Short digest identifying WHICH slug -> uc- mapping a response was built from.

    `unavailable` when the mapping could not be read, so an unresolved response can
    never collide with a resolved one in a cache key. Otherwise a digest over the whole
    mapping: a slug moving from one use case to another changes neither the number of
    use cases nor any timestamp this endpoint can see, so nothing shorter is sufficient.

    Reads the cached mapping without mutating it (ttl_cache IMMUTABILITY CONTRACT).
    """
    mapping, live, _note = snapshot
    if not live:
        return "unavailable"
    joined = "|".join(f"{slug}={','.join(mapping[slug])}" for slug in sorted(mapping))
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()[:12]


class GovernCostService:
    def __init__(self, region: str = "us-east-1", default_tag_keys: Optional[list[str]] = None,
                 spend_table_name: str = "", spend_table_region: str = "",
                 govern_region: str = "", scope_resolver: Optional[UseCaseScopeResolver] = None):
        self.region = region
        # Where the GOVERNED fleet lives, for the CloudWatch (AWS/Bedrock,
        # AWS/Bedrock-AgentCore) and Service Quotas reads. Third distinct region on this
        # service, and they are genuinely three things: `region` is pinned to us-east-1 for
        # Cost Explorer, `spend_table_region` is the control-plane table's home, and this is
        # the fleet's. The fleet clients previously used `region`, which works only while
        # GOVERN_AWS_REGION happens to equal the CE pin - point the fleet at eu-west-1 and
        # every agent-cost and forecast endpoint reports zero usage while still badging live,
        # because querying CloudWatch in the wrong region succeeds and returns no datapoints.
        self.govern_region = (govern_region or "").strip() or region
        self._client = None  # lazy — don't touch AWS until first query
        # Configured fallback tag keys (from settings.GOVERN_COST_TAG_KEYS) used when
        # live discovery of activated cost-allocation tags returns nothing.
        self.default_tag_keys = default_tag_keys or ["business-unit", "business-domain", "agent", "owner"]
        # FinOps per-use-case spend store (written by spend_aggregator from LiteLLM).
        self.spend_table_name = spend_table_name
        # The spend table needs its OWN region and must not reuse `self.region`.
        # `self.region` is deliberately pinned to the Cost Explorer region (us-east-1, see
        # SERVICE_PINNED_REGIONS) because `ce` is a single-endpoint service. The spend table
        # is an ordinary control-plane DynamoDB table living in AWS_REGION (us-east-2), so
        # reusing the CE region scanned a region the table has never been in and raised
        # ResourceNotFoundException on every call - reported to the UI as "table not
        # provisioned" when it was provisioned all along, one region over.
        self.spend_table_region = (spend_table_region or "").strip() or region
        self._spend_table = None
        # Slug -> uc- anchor resolver. Injected in tests; otherwise resolved lazily via
        # the process singleton so the other ~30 cost endpoints never pay for a
        # prioritization-table client they do not use.
        self._scope_resolver = scope_resolver

    def _resolver(self) -> UseCaseScopeResolver:
        if self._scope_resolver is None:
            # Imported here, not at module scope: only this one endpoint needs it, and a
            # lazy import keeps the resolver's boto3 resource out of every other caller's
            # import path.
            from services.use_case_scope_resolver import get_scope_resolver
            self._scope_resolver = get_scope_resolver()
        return self._scope_resolver

    def _resolve_spend_scope(
        self, stored_use_case: str, scope_snapshot: ScopeMapSnapshot,
    ) -> ScopeResolution:
        """Resolve one spend row's stored `use_case_id` against the scope snapshot.

        Three guards sit in front of the resolver, and all three exist because the stored
        token is NOT trustworthy input: `FoundryDeployFromGitRequest.use_case_name` is an
        unvalidated `str` with no catalog lookup, `llm_gateway_provisioning` copies it
        verbatim into the LiteLLM virtual key's `use_case` metadata, and `spend_aggregator`
        stores that as this attribute. Whatever a caller typed reaches this method.

          1. NO TOKEN (blank or whitespace). Nothing was recorded to attribute.
          2. PLACEHOLDER. `spend_aggregator` writes the literal `"unknown"` when a virtual
             key carried no `use_case` metadata, and that literal is a valid Foundry slug BY
             SHAPE - so if anyone ever registered a use case with `foundry_slug="unknown"`,
             resolving it would sweep every unattributable dollar in the account onto that
             one initiative's dashboard, silently and plausibly.
          3. MALFORMED (`"KYC Banking"`). Neither blank nor a slug. Passing it through would
             return the resolver's `invalid-input` resolution, which is wrong here in three
             ways at once: its note says "No Foundry slug supplied" beside a row that
             visibly supplies one, its `source` is a value this endpoint does not document
             so a consumer branching on the documented set has no branch, and its
             `live=False` would put a measured fact in the unmeasured bucket.

        `live=True` on all three is deliberate and is NOT the resolver's `invalid-input`
        case: nothing was left unmeasured. The row itself states which token billed it, and
        none of the three can be claimed by any registered use case - a `UseCase.foundry_slug`
        goes through the same `normalize_foundry_slug` on the way in, so a token that fails it
        cannot appear in the mapping at all, read or not. Measured absence, so these rows land
        in the unattributed bucket rather than the attribution-unknown one.

        On the malformed branch `slug` carries the RAW token rather than a normalized one, so
        `foundry_slug` keeps naming what the money was recorded under instead of blanking it
        and making the operator recover it from `use_case_id`. That is local to this row
        shape, which documents it; it does not loosen `ScopeResolution.slug` anywhere else.
        """
        raw = (stored_use_case or "").strip()
        if not raw:
            return ScopeResolution(
                slug="", use_case_id=None, live=True, source=SCOPE_SOURCE_NO_SLUG,
                note=(
                    "This spend row carries no use_case_id at all, so there is no Foundry "
                    "slug to attribute. Redeploy through the LLM gateway so the virtual key "
                    "that bills it carries its use case."
                ),
            )
        if raw.lower() == UNATTRIBUTED_USE_CASE:
            return ScopeResolution(
                slug="", use_case_id=None, live=True, source=SCOPE_SOURCE_NO_SLUG,
                note=(
                    f"This spend was recorded under the placeholder use case "
                    f"'{UNATTRIBUTED_USE_CASE}' — the LiteLLM virtual key that billed it "
                    "carried no use_case metadata, so there is no Foundry slug to attribute. "
                    "Redeploy through the gateway so the key carries its use case."
                ),
            )
        if normalize_foundry_slug(raw) is None:
            return ScopeResolution(
                slug=raw, use_case_id=None, live=True,
                source=SCOPE_SOURCE_MALFORMED_SLUG,
                note=(
                    f"Spend was recorded under '{raw}', which is not a well-formed Foundry "
                    "slug (lowercase alphanumeric, underscore and hyphen, starting "
                    "alphanumeric, max 64 characters), so no registered use case can claim "
                    "it. The token reaches the spend store from the LiteLLM virtual key's "
                    "use_case metadata, which copies the deploy request's use_case_name "
                    "verbatim — correct it there, then redeploy, to make this spend "
                    "attributable."
                ),
            )
        # `raw`, not a pre-normalized value: `resolve_slug_in` normalizes internally, and
        # normalizing twice would strip a second `foundry-` prefix off a token like
        # `foundry-foundry-kyc` and join it to the wrong slug.
        return self._resolver().resolve_slug_in(raw, scope_snapshot)

    def get_by_use_case(self, days: int = 30) -> "ScopedUseCaseSpendResponse":
        """Cached wrapper around the FinOps spend-store scan (15 min TTL).

        Only live (populated AND fully scope-resolved) results are cached; the
        not-configured / empty / scope-unavailable states are returned each call so the
        response flips to live the moment the missing piece is provisioned.
        """
        resolver = self._resolver()
        # The slug -> uc- mapping is fetched BEFORE the cache lookup, on purpose, and it
        # is fetched exactly once so the fingerprint below and the per-row resolutions
        # describe the SAME snapshot. It is not an extra table read per request: the
        # resolver caches it for 60s, so this costs at most one small scan a minute.
        snapshot = resolver.slug_map()

        # ── why the fingerprint is IN the key ──
        # The rows this endpoint returns are re-keyed by the resolution, so two
        # different mappings produce two different responses from identical spend data.
        # Keying only on (spend region, spend table, days) - as this did before - would
        # let a response built while the prioritization table was unreadable, or before a
        # use case claimed its slug, be served for the next 15 minutes as though the join
        # had been measured. The fingerprint is a digest of the whole mapping rather than
        # a row count or an mtime because a slug moving from one use case to another
        # changes neither. `unavailable` is its own literal so an unresolved response can
        # never share a key with a resolved one (it is also never cached - `live` is False
        # on that path - so the literal is the belt to that braces).
        key = (
            f"cost:by-use-case:{self.spend_table_region}:{self.spend_table_name}:{days}"
            f":scope={resolver.table_name}@{resolver.region}:{_scope_fingerprint(snapshot)}"
        )
        result, cached_at = get_or_load(
            key, _COST_TTL, lambda: self._fetch_by_use_case(days, snapshot),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_by_use_case(
        self, days: int = 30, scope_snapshot: Optional[ScopeMapSnapshot] = None,
    ) -> "ScopedUseCaseSpendResponse":
        """Real per-use-case LLM spend from the FinOps spend store (Build→FinOps loop).

        Scans the spend table, aggregates cost/tokens/requests by the Foundry slug it
        was recorded under over the trailing window, tracks each slug's top-cost model,
        and resolves each slug to a registered `uc-` anchor. Honest empty state when the
        table isn't provisioned or has no data yet.

        `scope_snapshot` is the resolver's `(mapping, live, note)` triple, passed in so
        the caller's cache key and these rows come from one snapshot. When omitted the
        mapping is fetched here (for direct callers and tests).

        No row is ever dropped for being unattributable, and no slug is ever guessed
        into a `uc-` id: `total_cost_usd` is the sum over every row, and the three
        per-bucket cost figures re-add to it.

        No row is dropped for being UNDATED either, and none is counted for having a date
        nobody can read. `_classify_spend_date` returns in / out / undetermined, the
        undetermined rows get their own list and their own disclosed count and dollars, and
        `total_is_floor` says out loud that the headline figure is then a lower bound.

        EXACTLY ONE AGGREGATION GRAIN IS SUMMED. The writer emits the same dollars under
        four `period` shapes at four different `pk`s, so summing whatever the scan returned
        overstated spend by up to 4x. `_classify_spend_grain` runs FIRST on every row and
        sends anything that is not `REPORTED_PERIOD_GRAIN` to the fourth bucket, the chosen
        grain is declared on `reported_grain`, and `grains_observed` publishes the whole
        distribution so a store someone has re-pointed at another grain announces itself
        instead of being quietly filtered.

        A MEASURED ZERO SURVIVES. This used to `continue` on `round(cost, 2) <= 0`, which
        deleted a $0.00 row (a real fact - that use case ran and cost nothing this window)
        and a $0.004 row (whose 7 requests were not sub-cent at all) along with their
        request counts. Rounding to cents is this surface's declared precision; deleting
        the row is not rounding.
        """
        if not self.spend_table_name:
            return ScopedUseCaseSpendResponse(
                by_use_case=[], window_days=days, live=False, source="not-configured",
                note="Per-use-case spend store not configured — set FINOPS_SPEND_TABLE_NAME and run the spend aggregator (LiteLLM usage).",
            )
        if scope_snapshot is None:
            scope_snapshot = self._resolver().slug_map()
        try:
            import boto3
            if self._spend_table is None:
                self._spend_table = aws_clients.resource("dynamodb", self.spend_table_region).Table(self.spend_table_name)
            # A `datetime.date`, not its `.isoformat()`: the comparison is now a date
            # comparison against a parsed date, and handing a string to
            # `_classify_spend_date` would re-open the lexicographic bug it exists to close.
            # Computed from `datetime.now(timezone.utc)`, which is the clock every
            # classification below is made against.
            cutoff = datetime.now(timezone.utc).date() - timedelta(days=days)

            def _bucket() -> dict:
                return {"cost": 0.0, "in": 0, "out": 0, "req": 0, "models": {}, "rows": 0}

            agg: dict[str, dict] = {}
            # Keyed by (slug, window_source) rather than slug alone, so one bucket never
            # mixes an undated row with an unreadable-dated one and then has to pick a
            # single reason to publish. Carries the quoted bad value for the note.
            undet: dict[tuple[str, str], dict] = {}
            # Stored `period` -> rows carrying it, over EVERY scanned row including the
            # out-of-window ones. The whole census, not just the kept rows: an operator
            # asking "did someone change the writer?" is asking about the store, and a
            # distribution that only covered the trailing window would answer a different
            # question and could report a single grain for a store holding four.
            grains_observed: dict[str, int] = {}
            # Rows that are not spend records at all. Outside the spend census, outside
            # `grains_observed`, and inside `rows_scanned` - see `_is_spend_row`.
            non_spend_rows = 0
            non_spend_namespaces: dict[str, int] = {}
            rows_scanned = 0
            rows_in = 0
            rows_out = 0
            scan_kwargs = {}
            while True:
                resp = self._spend_table.scan(**scan_kwargs)
                for it in resp.get("Items", []):
                    rows_scanned += 1
                    # NON-SPEND FIRST, BEFORE GRAIN AND DATE. A sync-cursor row has no
                    # `period` and no `date`, so asking either question about it produces a
                    # confident wrong answer: it was classified as undetermined SPEND and
                    # put a false `total_is_floor` on every healthy populated store. It is
                    # counted here, and its `pk` namespace with it, so an operator can see
                    # that N rows were skipped and a jump in N is visible. `rows_scanned`
                    # was already incremented and stays incremented.
                    if not _is_spend_row(it):
                        non_spend_rows += 1
                        namespace = _non_spend_namespace(it)
                        if (namespace not in non_spend_namespaces
                                and len(non_spend_namespaces) >= _NON_SPEND_NAMESPACE_CAP):
                            namespace = NON_SPEND_NAMESPACE_OVERFLOW
                        non_spend_namespaces[namespace] = (
                            non_spend_namespaces.get(namespace, 0) + 1
                        )
                        continue
                    # GRAIN FIRST, DATE SECOND. A row at another grain is not in this
                    # series at all, so its date is not a question worth asking - and
                    # asking it is what let hourly rows (whose key parses to a clean
                    # calendar day) be summed alongside the daily rows that roll them up.
                    grain_source, bad_grain, grain_label = _classify_spend_grain(it.get("period"))
                    grains_observed[grain_label] = grains_observed.get(grain_label, 0) + 1
                    if grain_source is not None:
                        window_source, bad_value = grain_source, bad_grain
                    else:
                        window_source, bad_value = _classify_spend_date(it.get("date"), cutoff)
                    if window_source == WINDOW_OUT:
                        # The only branch that drops a row, and the only one where the
                        # exclusion was MEASURED: the date parsed and it is older than the
                        # cutoff. Counted so the floor below has its denominator.
                        rows_out += 1
                        continue
                    # The stored `use_case_id` attribute holds the Foundry SLUG, not a uc-
                    # anchor. Bucketed by the raw stored value so the row keeps naming the
                    # exact key the money was recorded under; the normalized slug used for
                    # the join is carried separately on each row.
                    uc = it.get("use_case_id") or UNATTRIBUTED_USE_CASE
                    if window_source == WINDOW_IN:
                        rows_in += 1
                        b = agg.setdefault(uc, _bucket())
                    else:
                        b = undet.setdefault((uc, window_source), _bucket())
                        if bad_value and not b.get("bad_date"):
                            # One slot, because the bucket key already carries the reason
                            # and `WINDOW_UNDETERMINED_QUOTED_ATTRIBUTE` turns that reason
                            # into the right word for what is quoted. A second slot would
                            # let a bucket hold a date and a period at once, which its key
                            # makes impossible.
                            b["bad_date"] = bad_value
                    b["rows"] += 1
                    cost = float(it.get("total_cost_usd", 0) or 0)
                    b["cost"] += cost
                    b["in"] += int(it.get("input_tokens", 0) or 0)
                    b["out"] += int(it.get("output_tokens", 0) or 0)
                    b["req"] += int(it.get("request_count", 0) or 0)
                    model = it.get("model_id") or "unknown"
                    b["models"][model] = b["models"].get(model, 0.0) + cost
                lek = resp.get("LastEvaluatedKey")
                if not lek:
                    break
                scan_kwargs["ExclusiveStartKey"] = lek

            def _row(uc: str, b: dict, window_source: str) -> ScopedUseCaseSpend:
                res = self._resolve_spend_scope(uc, scope_snapshot)
                window_note = None
                if window_source in WINDOW_UNDETERMINED_SOURCES:
                    attribute = WINDOW_UNDETERMINED_QUOTED_ATTRIBUTE.get(window_source, "value")
                    quoted = (
                        f" (stored {attribute}: '{b['bad_date']}')" if b.get("bad_date") else ""
                    )
                    window_note = (
                        f"{b['rows']} spend row(s) under this token "
                        f"{WINDOW_UNDETERMINED_REASONS[window_source]}{quoted}, so they are "
                        f"neither inside nor outside the {days}-day window and their "
                        f"${round(b['cost'], 2):,.2f} is excluded from the reported total. "
                        f"{WINDOW_UNDETERMINED_FIXES[window_source]}"
                    )
                return ScopedUseCaseSpend(
                    use_case_id=uc,  # unchanged meaning: the slug the money was keyed by
                    foundry_slug=res.slug,
                    scope_use_case_id=res.use_case_id,
                    scope_source=res.source,
                    # Mandatory whenever the anchor is absent, and suppressed when it is
                    # present: a resolved row has nothing to explain, and an empty-string
                    # note would render as a caveat that says nothing.
                    scope_note=res.note or None,
                    total_cost_usd=round(b["cost"], 2),
                    input_tokens=b["in"], output_tokens=b["out"], request_count=b["req"],
                    top_model=max(b["models"].items(), key=lambda kv: kv[1])[0] if b["models"] else None,
                    window_source=window_source,
                    window_note=window_note,
                )

            # NO `round(cost, 2) <= 0` FILTER. Every bucket here was created by at least one
            # scanned row, so every bucket is a measurement, and a measured $0.00 is a fact
            # that must reach the surface with its request count attached.
            rows: List[ScopedUseCaseSpend] = [
                _row(uc, b, WINDOW_IN) for uc, b in agg.items()
            ]
            rows.sort(key=lambda r: r.total_cost_usd, reverse=True)
            total = round(sum(r.total_cost_usd for r in rows), 2)

            undetermined_rows: List[ScopedUseCaseSpend] = [
                _row(uc, b, window_source) for (uc, window_source), b in undet.items()
            ]
            undetermined_rows.sort(key=lambda r: r.total_cost_usd, reverse=True)
            undetermined_row_count = sum(b["rows"] for b in undet.values())
            undetermined_cost = round(sum(b["cost"] for b in undet.values()), 2)
            undetermined_requests = sum(b["req"] for b in undet.values())

            # ── THE CENSUS IDENTITY, CHECKED IN CODE ──
            #
            #   rows_in + rows_out + undetermined + non_spend == rows_scanned
            #
            # Total by construction - the four counters are incremented on mutually
            # exclusive branches of one loop - so this can only fail if that loop is edited
            # wrongly. It is checked anyway, because the whole value of `rows_scanned` is
            # that it PROVES the census covers every row the scan saw, and a proof nobody
            # evaluates is a claim.
            #
            # It does NOT raise. A `ValueError` here would be swallowed by this method's own
            # `except` and reported as `unavailable-fallback` - an unreachable table, about a
            # table that was read perfectly - and an `AssertionError` would 500 a
            # customer-facing endpoint and be stripped under `python -O` anyway. Instead it
            # fails SAFE in the direction doctrine requires: log it, say it in the note, and
            # declare the total a floor, because a census that does not reconcile cannot
            # support a claim that the total is complete.
            census_shortfall = _census_shortfall(
                rows_scanned, rows_in, rows_out, undetermined_row_count, non_spend_rows,
            )
            census_reconciles = census_shortfall == 0
            if not census_reconciles:
                logger.error(
                    "Spend census does not reconcile on table %r in %s: "
                    "in=%d out=%d undetermined=%d non_spend=%d against %d row(s) scanned, "
                    "leaving %d unaccounted for. total_cost_usd is being published as a FLOOR.",
                    self.spend_table_name, self.spend_table_region,
                    rows_in, rows_out, undetermined_row_count, non_spend_rows,
                    rows_scanned, census_shortfall,
                )

            # Denominator for every "of N scanned spend row(s)" sentence below. NOT
            # `rows_scanned`, which counts the bookkeeping rows too: calling those spend rows
            # in a note is a smaller version of the defect that counting them as spend was.
            spend_rows_scanned = rows_scanned - non_spend_rows

            # Three disjoint buckets that re-add to `total`. The split is what lets a
            # scoped dashboard publish "this initiative's spend" alongside the remainder
            # instead of quietly presenting a filtered subtotal as the whole.
            # `unknown` and `unattributed` are split on scope_source, not on falsiness of
            # the anchor, because both have a null anchor and they are different facts:
            # unknown = the mapping was never read, unattributed = the absence was measured
            # (`prioritization-table`, `no-slug` or `malformed-slug`, all of which carry
            # live=True on their resolution for exactly this reason).
            attributed = [r for r in rows if r.scope_use_case_id]
            unknown = [r for r in rows
                       if not r.scope_use_case_id and r.scope_source == SCOPE_SOURCE_UNAVAILABLE]
            unattributed = [r for r in rows
                            if not r.scope_use_case_id and r.scope_source != SCOPE_SOURCE_UNAVAILABLE]

            _mapping, scope_live, scope_map_note = scope_snapshot
            notes: list[str] = []
            if not rows and not undetermined_rows:
                notes.append(
                    "No per-use-case spend recorded yet — deploy a use case through the LLM gateway to populate."
                )
            elif not rows:
                # The empty-state note above would be a REASSURING LIE here: there IS spend
                # in the store, every row of it just could not be placed in this window.
                # Saying "none recorded yet" would send the operator to the gateway to deploy
                # something, when the fix is at the aggregator that wrote these rows.
                #
                # Deliberately does NOT name the date as the cause any more: with the grain
                # filter in place a store written entirely at, say, the weekly grain reaches
                # here with perfectly readable dates, and "have a date that cannot be
                # compared to the cutoff" would be a confident wrong diagnosis. The `causes`
                # clause below names whichever reason actually occurred.
                notes.append(
                    f"No spend row could be placed inside the {days}-day {REPORTED_PERIOD_GRAIN}"
                    f"-grain window, but the store is NOT empty: all "
                    f"{undetermined_row_count} row(s) carrying ${undetermined_cost:,.2f} "
                    "could not be placed inside or outside it. This is a writer defect or a "
                    "writer/reader grain mismatch, not an empty store — see "
                    "window_undetermined."
                )
            # ── MIXED-GRAIN DISCLOSURE ──
            # More than one of the WRITER'S grains in one store means somebody changed the
            # writer, and that is the single most useful thing this response can tell an
            # operator. It is said OUT LOUD rather than left to be inferred from the
            # undetermined bucket, because the bucket's other three reasons are data defects
            # and this one is a configuration divergence with a different fix.
            #
            # GATED ON RECOGNISED GRAINS, and that is not a loophole - it is the evidence
            # for the specific accusation this clause makes. "Someone has changed the writer
            # away from periods=['daily']" is only supported by finding a SECOND grain the
            # writer can actually emit. Rows that declare no grain, or a token outside
            # AGGREGATION_PERIODS, are a different claim and already have their own: they
            # are in the fourth bucket, named by the per-reason clause below, and visible in
            # `grains_observed` either way, so nothing is hidden by not accusing the writer
            # of something this response cannot show.
            #
            # STILL LIVE, NOT DEAD CODE, and the reason it is live has CHANGED. The carve-out
            # was originally justified by the two sync-cursor rows this table carries, which
            # have no `period` and used to reach `grains_observed` as `(no period attribute)`
            # - firing "someone changed the writer" at every healthy populated store. Those
            # rows are now excluded from the spend census entirely (`_is_spend_row`), so that
            # justification is gone. What remains is the EVIDENTIARY one above, and it stands
            # on its own against a still-reachable row shape: a row under `SPEND#` carrying
            # no `period` at all, or a hand-edited one carrying a token outside the writer's
            # four. Both are real writer/data defects, both still land in `grains_observed`,
            # and neither is evidence of a GRAIN CHANGE - accusing the writer of one on that
            # basis would be the same class of confident wrong diagnosis as the
            # `unavailable-fallback` message that blamed a missing table for a wrong region.
            # Removing the gate would reintroduce exactly that, one row shape over.
            writer_grains = {
                grain: count for grain, count in grains_observed.items()
                if grain in AGGREGATION_PERIODS
            }
            if len(writer_grains) > 1:
                spread = ", ".join(
                    f"{grain} {count:,}" for grain, count in sorted(grains_observed.items())
                )
                notes.append(
                    f"MIXED-GRAIN STORE: the {spend_rows_scanned:,} scanned spend row(s) carry "
                    f"{len(grains_observed)} different `period` values ({spread}). These "
                    f"figures report the '{REPORTED_PERIOD_GRAIN}' grain ONLY — summing "
                    "across grains would count the same dollars more than once, because "
                    "`SpendAggregator._get_period_key` writes the same spend under an "
                    "hourly, daily, weekly and monthly key at four different `pk`s. Someone "
                    "has changed the writer away from `periods=['daily']`; the other grains' "
                    "rows are in window_undetermined, not dropped."
                )
            if undetermined_rows:
                # One clause per reason that ACTUALLY occurred, so the note names the cause
                # rather than listing the four it could have been.
                by_reason: dict[str, dict] = {}
                for (_uc, window_source), b in undet.items():
                    agg_reason = by_reason.setdefault(
                        window_source, {"rows": 0, "cost": 0.0, "bad_date": None}
                    )
                    agg_reason["rows"] += b["rows"]
                    agg_reason["cost"] += b["cost"]
                    if b.get("bad_date") and not agg_reason["bad_date"]:
                        agg_reason["bad_date"] = b["bad_date"]
                causes = "; ".join(
                    f"{v['rows']} row(s) totalling ${round(v['cost'], 2):,.2f} "
                    f"{WINDOW_UNDETERMINED_REASONS[k]}"
                    + (
                        # Names the attribute the sample came from, same reason as the
                        # per-row note: "e.g. 'weekly'" beside a sentence about dates sends
                        # the operator to the wrong field.
                        f" (e.g. {WINDOW_UNDETERMINED_QUOTED_ATTRIBUTE.get(k, 'value')}="
                        f"'{v['bad_date']}')"
                        if v["bad_date"] else ""
                    )
                    for k, v in sorted(by_reason.items())
                )
                notes.append(
                    f"${undetermined_cost:,.2f} and {undetermined_requests:,} request(s) across "
                    f"{undetermined_row_count} of {spend_rows_scanned} scanned spend row(s) are "
                    f"EXCLUDED from the ${total:,.2f} total, so that total is a FLOOR and not "
                    f"the measured whole: {causes}. These rows are published in "
                    f"window_undetermined rather than dropped."
                )
            if non_spend_rows:
                # DISCLOSED, NOT A CAVEAT. These rows hold no spend, so the total is not
                # missing anything on their account and `total_is_floor` stays False - which
                # is the entire fix. The sentence exists so the skip is VISIBLE: 1 or 2 rows
                # is the expected steady state (one sync cursor per write path), and a jump
                # off that is the thing an operator needs to notice, so the count and the
                # namespaces are both named rather than left to be inferred from a
                # difference between two other numbers.
                spread = ", ".join(
                    f"{namespace} {count:,}"
                    for namespace, count in sorted(non_spend_namespaces.items())
                )
                notes.append(
                    f"{non_spend_rows} of {rows_scanned} scanned row(s) are not spend records "
                    f"and were excluded from the spend census, not counted as undetermined "
                    f"spend ({spread}). Both write paths keep a sync cursor in this table as "
                    f"an ordinary item, so one or two is normal; they carry no dollars, so "
                    f"the ${total:,.2f} total is not missing anything on their account."
                )
            if not census_reconciles:
                notes.append(
                    f"CENSUS DOES NOT RECONCILE: {rows_in} in-window + {rows_out} "
                    f"out-of-window + {undetermined_row_count} undetermined + "
                    f"{non_spend_rows} non-spend does not account for the {rows_scanned} "
                    f"row(s) the scan saw - {abs(census_shortfall)} row(s) are "
                    f"{'unaccounted for' if census_shortfall > 0 else 'counted twice'}. Every "
                    f"scanned row must land in exactly one bucket, so the ${total:,.2f} total "
                    f"is reported as a FLOOR: this response cannot show which rows it covers."
                )
            if not scope_live and rows:
                # Aggregate degrades, rows do not. The dollars ARE measured; what is not
                # measured is which initiative they belong to, so publishing this as a
                # scoped aggregate under live=true would be the overclaim.
                notes.append(
                    f"Spend is measured, but the use-case scope join is NOT: "
                    f"{len(unknown)} of {len(rows)} row(s) could not be attributed because "
                    f"{scope_map_note or 'the use-case mapping could not be read'}"
                )
            elif unattributed:
                notes.append(
                    f"${sum(r.total_cost_usd for r in unattributed):,.2f} of ${total:,.2f} is "
                    f"unattributed: {len(unattributed)} row(s) were recorded under a token that "
                    f"does not resolve to exactly one registered use case — unclaimed, claimed by "
                    f"more than one, not a well-formed Foundry slug, or absent. Each row's "
                    f"scope_note names which one and quotes the token. This is measured absence, "
                    f"not a gap in the data: attribute it by setting a registered use case's "
                    f"foundry_slug to that token, or by correcting the token at the deploy request "
                    f"that created the LiteLLM key."
                )

            return ScopedUseCaseSpendResponse(
                by_use_case=rows, total_cost_usd=total, window_days=days,
                # `live` requires BOTH: spend to report, and a completed mapping read.
                live=len(rows) > 0 and scope_live,
                source="finops-spend-store" if scope_live else "finops-spend-store+scope-unavailable",
                note=" · ".join(notes) if notes else None,
                attributed_count=len(attributed),
                unattributed_count=len(unattributed),
                attribution_unknown_count=len(unknown),
                attributed_cost_usd=round(sum(r.total_cost_usd for r in attributed), 2),
                unattributed_cost_usd=round(sum(r.total_cost_usd for r in unattributed), 2),
                attribution_unknown_cost_usd=round(sum(r.total_cost_usd for r in unknown), 2),
                scope_live=scope_live,
                scope_source=SCOPE_SOURCE_TABLE if scope_live else SCOPE_SOURCE_UNAVAILABLE,
                scope_note=scope_map_note or None,
                # The fourth bucket. `total_is_floor` is derived from the row count and not
                # from the dollars, because a batch of undetermined rows can sum to $0.00
                # and still mean the window is missing requests it should have counted.
                window_undetermined=undetermined_rows,
                window_undetermined_row_count=undetermined_row_count,
                window_undetermined_cost_usd=undetermined_cost,
                window_undetermined_request_count=undetermined_requests,
                rows_scanned=rows_scanned,
                rows_in_window=rows_in,
                rows_out_of_window=rows_out,
                # The fourth census term. NOT a floor condition - see `total_is_floor`
                # below - and published even when it is 0, because 0 here is the measured
                # answer "every row the scan saw was a spend row".
                non_spend_rows=non_spend_rows,
                non_spend_key_namespaces=non_spend_namespaces,
                # UNDETERMINED SPEND makes the total a floor. A non-spend row does NOT:
                # there is no spend in a sync-cursor row for the total to be missing, and
                # claiming otherwise is the false caveat this condition was fixed to remove.
                # A census that does not reconcile DOES make it a floor, because then this
                # response cannot show which rows the total covers.
                total_is_floor=undetermined_row_count > 0 or not census_reconciles,
                # The grain dimension. `reported_grain` is a declaration and is always set;
                # `grains_observed` is a census and is set here BECAUSE a scan happened -
                # `{}` on an empty table is the measured answer "counted, and there were
                # none", which is a different fact from the `None` the two arms that
                # scanned nothing publish.
                reported_grain=REPORTED_PERIOD_GRAIN,
                grains_observed=grains_observed,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            # Name the table AND the region searched. The old message asserted "table not
            # provisioned or access denied", which sent the reader looking for a missing
            # table or an IAM gap while the real cause was a correctly-provisioned table
            # being scanned in the wrong region - a diagnosis the message actively ruled out.
            logger.warning(
                "FinOps spend store unavailable: table %r in %s: %s",
                self.spend_table_name, self.spend_table_region, e,
            )
            _mapping, scope_live, scope_map_note = scope_snapshot
            return ScopedUseCaseSpendResponse(
                by_use_case=[], window_days=days, live=False, source="unavailable-fallback",
                note=(
                    f"FinOps spend store unreachable — table '{self.spend_table_name}' in "
                    f"{self.spend_table_region} is not provisioned there, or access is denied. "
                    "If the table exists in another region, set FINOPS_SPEND_TABLE_REGION."
                ),
                # The scope mapping is reported separately from the spend store, because the
                # two fail independently and a reader debugging an empty panel needs to know
                # which one is down. No rows, so all three row counts are honestly zero.
                #
                # The seven row-census fields are deliberately LEFT AT None here rather than
                # set to 0: the scan raised, so nothing about this store's contents was
                # measured. `window_undetermined_row_count=0` would state that the store
                # holds no undetermined rows, which is a claim this arm cannot make, and
                # `non_spend_rows=0` would state that every row in it is a spend row.
                # `grains_observed` and `non_spend_key_namespaces` are the two census DICTS
                # and are left at None for the same reason - `{}` here would publish "the
                # store holds exactly one grain, and it is none" and "no non-spend rows" as
                # measurements of a store nobody read. `reported_grain` is NOT left out, because
                # it says what this reader WOULD report and that is true with no store at
                # all.
                scope_live=scope_live,
                scope_source=SCOPE_SOURCE_TABLE if scope_live else SCOPE_SOURCE_UNAVAILABLE,
                scope_note=scope_map_note or None,
            )

    def _ce(self):
        if self._client is None:
            self._client = aws_clients.client("ce", self.region)
        return self._client

    def get_provider_connectors(self) -> "ProviderConnectorsResponse":
        """Cross-provider cost-connector status — honest 'connected vs not'.

        AWS is connected when Cost Explorer answers a probe query; Azure and
        Google Vertex are reported as not-connected (they need their own billing
        connector wired). This is a truthful scaffold for the cross-provider
        FinOps view — it never fabricates other-cloud spend.
        """
        aws_connected = False
        aws_detail = "Cost Explorer not reachable (no credentials or ce:GetCostAndUsage denied)."
        try:
            today = date.today()
            start = (today - timedelta(days=1)).isoformat()
            self._ce().get_cost_and_usage(
                TimePeriod={"Start": start, "End": today.isoformat()},
                Granularity="DAILY",
                Metrics=["UnblendedCost"],
            )
            aws_connected = True
            aws_detail = "Live — spend, trend, forecast, anomalies & by-tag all sourced from Cost Explorer."
        except (BotoCoreError, ClientError) as e:
            logger.info("Provider connectors: AWS Cost Explorer probe failed: %s", e)

        connectors = [
            ProviderConnector(
                provider="aws", label="AWS (Cost Explorer)", connected=aws_connected,
                source="cost-explorer" if aws_connected else "cost-explorer-unavailable",
                detail=aws_detail,
            ),
            ProviderConnector(
                provider="azure", label="Azure (OpenAI / Foundry)", connected=False,
                source="azure-cost-management",
                detail="Needs an Azure Cost Management export connector (Consumption API) — not wired.",
            ),
            ProviderConnector(
                provider="gcp", label="Google (Vertex AI)", connected=False,
                source="gcp-billing-bigquery",
                detail="Needs a Google Cloud Billing → BigQuery export connector — not wired.",
            ),
        ]
        connected = sum(1 for c in connectors if c.connected)
        return ProviderConnectorsResponse(
            connectors=connectors,
            connected_count=connected,
            total_count=len(connectors),
            live=connected > 0,
            source="mixed",
            note="Only connected providers contribute real spend to the cross-provider view; others are illustrative until a connector is wired.",
        )

    #: The services an "AI spend" control should watch, as Cost Explorer actually spells
    #: them. READ FROM ce:GetDimensionValues ON THIS ACCOUNT, not guessed:
    #:
    #:     Amazon Bedrock
    #:     Amazon Bedrock AgentCore     <- a SEPARATE service line
    #:     Amazon Bedrock Service       <- and another
    #:     Amazon SageMaker
    #:
    #: The first version of this list held two names and would have produced a budget that
    #: silently MISSED AgentCore spend entirely - an AI-spend budget under-counting AI
    #: spend, which is worse than no budget because it would read as headroom. Found by
    #: enumerating the real dimension values while diagnosing an unrelated failure.
    #:
    #: Note `_fetch_token_costs` elsewhere in this service filters on
    #: ["Amazon Bedrock", "Amazon Bedrock Service"] and omits AgentCore; that is a
    #: different query (token usage types, which AgentCore does not emit) and is left
    #: alone deliberately rather than "made consistent".
    _AI_SERVICE_VALUES = [
        "Amazon Bedrock",
        "Amazon Bedrock AgentCore",
        "Amazon Bedrock Service",
        "Amazon SageMaker",
    ]

    def plan_cost_controls(
        self, *, apply: bool = False, limit_usd: float | None = None,
        subscriber_emails: list | None = None,
    ) -> "CostControlPlanResponse":
        """Plan - and only on request, create - an AI-spend budget and anomaly monitor.

        DRY RUN BY DEFAULT, matching the alarm and profile planners.

        WHY THIS EXISTS. All 30 `/govern/cost/*` endpoints are GET. The reads are good -
        `get_budgets` already joins actual against limit, and `dashboard-summary` already
        counts budgets over 80% and 100% - so the gap is that nothing can ACT. Measured on
        this account: $7,389.70 actual against $6,500 of limits, i.e. a live breach that is
        visible and un-actionable, and a single anomaly monitor watching every service
        equally rather than the AI spend that is growing.

        A BUDGET ALERTS, IT DOES NOT CAP. The cap is a separate budget ACTION which can
        attach a deny policy; it is deliberately not created here and needs its own
        authorisation. Every spec returned says so in its `enforcement` field.

        `limit_usd` has NO default. The right number is what the organisation agreed to
        spend, and a budget at a figure nobody chose produces notifications nobody trusts.
        """
        from core.cost_controls import (
            SERVICE_SCOPED_MONITOR_IMPOSSIBLE,
            CostControlPlan,
            ai_anomaly_monitor_spec,
            ai_spend_budget_spec,
            is_ava_control,
            tag_scoped_is_possible,
        )
        from models.govern_cost import CostControlPlanResponse

        notes: list[str] = []
        plan = CostControlPlan()
        read_ok = True

        account_id = ""
        existing_budgets: list[str] = []
        existing_monitors: list[str] = []
        try:
            account_id = aws_clients.client("sts", self.region).get_caller_identity()["Account"]
            bg = aws_clients.client("budgets", self.region)
            token = None
            while True:
                kwargs = {"AccountId": account_id, "MaxResults": 100}
                if token:
                    kwargs["NextPageToken"] = token
                resp = bg.describe_budgets(**kwargs)
                existing_budgets.extend(
                    b.get("BudgetName", "") for b in resp.get("Budgets", [])
                )
                token = resp.get("NextPageToken")
                if not token:
                    break
        except Exception as err:  # noqa: BLE001
            read_ok = False
            notes.append(f"describe_budgets failed ({err_label(err)})")

        try:
            ce = aws_clients.client("ce", self.region)
            existing_monitors = [
                m.get("MonitorName", "")
                for m in ce.get_anomaly_monitors().get("AnomalyMonitors", [])
            ]
        except Exception as err:  # noqa: BLE001
            read_ok = False
            notes.append(f"get_anomaly_monitors failed ({err_label(err)})")

        budget = ai_spend_budget_spec(
            limit_usd, service_values=self._AI_SERVICE_VALUES,
            subscriber_emails=subscriber_emails,
        )
        if budget is None:
            plan.skipped.append(
                "AI-spend budget: no limit supplied. Pass limit_usd - there is no default, "
                "because a budget at a figure nobody chose produces notifications nobody "
                "trusts."
            )
        elif budget.name in existing_budgets:
            plan.existing.append(budget.name)
        else:
            plan.to_create.append(budget)

        monitor = ai_anomaly_monitor_spec(self._AI_SERVICE_VALUES)
        if monitor is None:
            # Always None, and the reason is a platform constraint rather than a gap in
            # configuration - see SERVICE_SCOPED_MONITOR_IMPOSSIBLE. Reported as skipped
            # with the verbatim API error so nobody attempts it again.
            plan.skipped.append(SERVICE_SCOPED_MONITOR_IMPOSSIBLE)
        elif monitor.name in existing_monitors:
            plan.existing.append(monitor.name)
        else:
            plan.to_create.append(monitor)

        # Everything already watching, that AVA does not own. Reported so a reader sees the
        # full picture; never touched, never offered for update.
        plan.foreign = sorted(
            name for name in (existing_budgets + existing_monitors)
            if name and not is_ava_control(name)
        )

        # A per-agent budget is blocked behind the attribution work, and saying so here is
        # cheaper than letting someone discover it as a budget matching $0.00.
        per_agent_possible, per_agent_reason = tag_scoped_is_possible(False)

        applied: list[str] = []
        apply_errors: list[str] = []
        if apply and read_ok:
            for spec in plan.to_create:
                try:
                    if getattr(spec, "kind", None) and spec.kind.value == "budget":
                        aws_clients.client("budgets", self.region).create_budget(
                            **spec.to_create_kwargs(account_id)
                        )
                    else:
                        aws_clients.client("ce", self.region).create_anomaly_monitor(
                            **spec.to_create_kwargs()
                        )
                    applied.append(spec.name)
                except Exception as err:  # noqa: BLE001
                    apply_errors.append(f"{spec.name}: {err_label(err)}")
        elif apply and not read_ok:
            notes.append(
                "Nothing was applied: the existing-control read failed, so the plan was "
                "diffed against an incomplete set and could duplicate a control."
            )

        if not apply and plan.changes:
            notes.append(
                f"DRY RUN: {plan.changes} control(s) would be created. Nothing has been "
                f"created. Re-send with apply=true to act."
            )
        if apply and budget and not (subscriber_emails or []):
            notes.append(
                "The budget was created with NO subscriber, so its thresholds will fire "
                "and notify nobody. Pass subscriber_emails."
            )

        return CostControlPlanResponse(
            dry_run=not apply,
            applied=applied,
            apply_errors=apply_errors,
            to_create=[s.name for s in plan.to_create],
            existing=plan.existing,
            skipped=plan.skipped,
            foreign=plan.foreign,
            specs=[
                {"name": s.name, "kind": s.kind.value, "enforcement": s.enforcement,
                 "limit_usd": getattr(s, "limit_usd", None),
                 "thresholds": list(getattr(s, "notification_thresholds", []) or []),
                 "services": list(
                     getattr(s, "service_values", None)
                     or (getattr(s, "cost_filters", {}) or {}).get("Service", [])
                 )}
                for s in plan.to_create
            ],
            per_agent_budget_possible=per_agent_possible,
            per_agent_budget_reason=per_agent_reason,
            live=read_ok,
            source="aws-budgets+cost-explorer",
            note=" · ".join(notes) if notes else None,
        )

    def get_budgets(self) -> "BudgetsResponse":
        """Live AWS Budgets (budgets:DescribeBudgets) — real budget-vs-actual.

        Honest empty-state when no budgets are defined in the account.

        A BUDGET WITH NO LIMIT IS WITHHELD, NOT ZEROED (fixed 2026-11-02). `BudgetLimit`
        is optional in the Budgets API - the four RI/Savings-Plans types carry a
        utilisation/coverage target instead - and this method used to coerce its absence
        to `0.00`, publish `pct_used=0.0` (green, 0% of its limit) and still sum the row's
        real spend into `total_actual`. One such row therefore subtracted from the
        denominator and added to the numerator of the headline at the same time.

        `Budget.limit` and `Budget.pct_used` are non-Optional floats in
        `models/govern_cost.py`, so this response cannot render that row as an em dash
        yet; until it can, the limitless rows are EXCLUDED from `budgets` and the note
        states the count and the exclusion, which keeps the published totals a statement
        about the rows they actually cover. Making those two fields `Optional[float]` and
        adding `budgets_unassessable: int` is the better fix and needs the model file.
        """
        try:
            account_id = aws_clients.client("sts", self.region).get_caller_identity()["Account"]
            budgets_client = aws_clients.client("budgets", self.region)
            raw = budgets_client.describe_budgets(AccountId=account_id).get("Budgets", [])
            assessable, unassessable = _split_budget_rows(raw)
            out: list[Budget] = []
            for b in assessable:
                limit = float(b.get("BudgetLimit", {}).get("Amount", 0) or 0)
                spend = b.get("CalculatedSpend", {}) or {}
                actual = float(spend.get("ActualSpend", {}).get("Amount", 0) or 0)
                forecast = float(spend.get("ForecastedSpend", {}).get("Amount", 0) or 0)
                # Mask budget name to avoid exposing internal org structure.
                raw_name = b.get("BudgetName", "budget")
                out.append(Budget(
                    name=mask_budget_name(raw_name) or raw_name,
                    limit=round(limit, 2),
                    actual=round(actual, 2),
                    forecast=round(forecast, 2),
                    time_unit=b.get("TimeUnit", "MONTHLY"),
                    pct_used=round((actual / limit) * 100, 1) if limit > 0 else 0.0,
                ))
            out.sort(key=lambda x: x.pct_used, reverse=True)
            notes: list[str] = []
            if unassessable:
                withheld = ", ".join(sorted(
                    (mask_budget_name(b.get("BudgetName", "budget")) or "budget")
                    for b in unassessable
                ))
                notes.append(
                    f"{len(unassessable)} budget(s) carry no spending limit and are NOT "
                    f"listed or totalled here ({withheld}) — a reservation-utilisation or "
                    f"coverage budget has a percentage target, not an amount, so "
                    f"'{len(out)} of {len(raw)} budgets' is the denominator these totals "
                    f"cover. They were previously shown at 0% of a $0 limit, which read "
                    f"as comfortably inside a limit that does not exist."
                )
            if not out:
                notes.append(
                    "No AWS Budgets with a spending limit are defined in this account — "
                    "create budgets in the Billing console to track budget-vs-actual here."
                    if not raw else
                    "No budget in this account carries a spending limit, so there is no "
                    "budget-vs-actual to show."
                )
            return BudgetsResponse(
                budgets=out,
                total_limit=round(sum(x.limit for x in out), 2),
                total_actual=round(sum(x.actual for x in out), 2),
                live=True,
                source="aws-budgets",
                note=" · ".join(notes) if notes else None,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("AWS Budgets unavailable: %s", e)
            return BudgetsResponse(budgets=[], live=False, source="unavailable-fallback",
                                   note="AWS Budgets unreachable or budgets:DescribeBudgets not granted.")

    def list_tag_keys(self) -> "TagKeysResponse":
        """Offer the account's cost-allocation tag keys.

        Prefer LIVE discovery (ce:ListCostAllocationTags) so the Cost-by-Tag view
        reflects what the account actually tags with — active keys first. Falls back
        to the configured default set when discovery is empty or not permitted.
        """
        try:
            resp = self._ce().list_cost_allocation_tags(MaxResults=100)
            tags = resp.get("CostAllocationTags", [])
            # user-defined keys only; mark which are active for cost allocation
            opts = [
                TagKeyOption(key=t["TagKey"], active=(t.get("Status") == "Active"))
                for t in tags
                if t.get("Type") in ("UserDefined", "CostCategory")
            ]
            # active first, then alpha
            opts.sort(key=lambda o: (not o.active, o.key.lower()))
            if opts:
                active_n = sum(1 for o in opts if o.active)
                return TagKeysResponse(
                    keys=opts, discovered=True, source="cost-explorer",
                    note=None if active_n else "No tags are activated for cost allocation yet — activate one in the payer account's Billing console.",
                )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("ListCostAllocationTags unavailable, using configured defaults: %s", e)
        # Fallback: configured defaults, activation status unknown.
        return TagKeysResponse(
            keys=[TagKeyOption(key=k, active=False) for k in self.default_tag_keys],
            discovered=False, source="configured-default",
            note="Showing configured tag keys — could not discover the account's activated tags.",
        )

    @staticmethod
    def _default_window(months: int, months_offset: int = 0) -> tuple[str, str]:
        """[start, end) in YYYY-MM-DD, on calendar-month boundaries.

        `months` is the window LENGTH in calendar months, counting the end month.
        `months_offset` shifts the whole window back that many months.

        With offset 0 the window always ends at the first of NEXT month, so it includes
        the current partial month:

            months=1,  offset=0  ->  2026-09-01 .. 2026-10-01   month-to-date
            months=3,  offset=0  ->  2026-07-01 .. 2026-10-01
            months=12, offset=0  ->  2025-10-01 .. 2026-10-01

        `months_offset` exists so a CLOSED prior period can be requested, which was
        previously impossible - every window ended at the first of next month, so
        "last month" could not be expressed at all:

            months=1,  offset=1  ->  2026-08-01 .. 2026-09-01   last month, complete

        Note the consequence for any figure derived from a window with offset 0: it
        covers a PARTIAL current month, so comparing it against a closed month is
        comparing unequal spans. Callers that present both must say which is which.
        """
        today = datetime.now(timezone.utc).date()
        # First of next month, then step back `months_offset` whole months.
        end = (today.replace(day=1) + timedelta(days=32)).replace(day=1)
        for _ in range(max(0, months_offset)):
            end = (end - timedelta(days=1)).replace(day=1)
        # Start is `months - 1` whole months before the window's last month.
        start_month = (end - timedelta(days=1)).replace(day=1)
        for _ in range(max(0, months - 1)):
            start_month = (start_month - timedelta(days=1)).replace(day=1)
        return start_month.isoformat(), end.isoformat()

    def get_summary(self, months: int = 6, ai_only: bool = False, months_offset: int = 0) -> CostSummary:
        """Cached wrapper around the live CE summary fetch (15 min TTL)."""
        key = f"cost:summary:{self.region}:{months}:{months_offset}:{ai_only}"
        result, cached_at = get_or_load(
            key, _COST_TTL, lambda: self._fetch_summary(months, ai_only, months_offset),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_summary(self, months: int = 6, ai_only: bool = False, months_offset: int = 0) -> CostSummary:
        """Total + by-service + by-month AWS spend for the trailing window.

        ai_only: when True, filter to the AI/ML footprint (Bedrock, SageMaker,
        Comprehend, etc.) so FinOps can show the governed-AI slice of the bill.
        """
        start, end = self._default_window(months, months_offset)

        cost_filter = {"Dimensions": {"Key": "SERVICE", "Values": _AI_SERVICE_NAMES}} if ai_only else None

        try:
            ce = self._ce()
            kwargs = dict(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                GroupBy=[{"Type": "DIMENSION", "Key": "SERVICE"}],
            )
            if cost_filter:
                kwargs["Filter"] = cost_filter
            resp = ce.get_cost_and_usage(**kwargs)

            by_month: list[CostByMonth] = []
            service_totals: dict[str, float] = {}
            grand_total = 0.0

            for period in resp.get("ResultsByTime", []):
                month_start = period["TimePeriod"]["Start"]
                month_total = 0.0
                for grp in period.get("Groups", []):
                    svc = grp["Keys"][0]
                    amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    service_totals[svc] = service_totals.get(svc, 0.0) + amt
                    month_total += amt
                by_month.append(CostByMonth(month=month_start, amount=round(month_total, 2)))
                grand_total += month_total

            by_service = [
                CostByService(service=svc, amount=round(amt, 2))
                for svc, amt in sorted(service_totals.items(), key=lambda kv: kv[1], reverse=True)
            ]

            return CostSummary(
                total=round(grand_total, 2),
                period_start=start,
                period_end=end,
                by_service=by_service,
                by_month=by_month,
                live=True,
                source="cost-explorer",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer unavailable, returning fallback summary: %s", e)
            return CostSummary(
                total=0.0,
                period_start=start,
                period_end=end,
                by_service=[],
                by_month=[],
                live=False,
                source="unavailable-fallback",
                note="Cost Explorer unreachable or ce:GetCostAndUsage not granted — connect an AWS account with Cost Explorer enabled.",
            )

    @staticmethod
    def _model_from_usage_type(usage_type: str) -> str:
        """Parse the canonical Bedrock model name out of a CE USAGE_TYPE.

        Two AWS formats exist in the wild, and both are normalized to the ONE
        canonical form — Bedrock's own catalog display name, '<Family> <Tier>
        <Version>' — so a single model family can never split into several
        by-model rows and so the name keys identically to a govern_models catalog
        `name` / `model_id`:
          A) 'USE1-Claude4.5Sonnet-input-tokens-cross-region-global' -> 'Claude Sonnet 4.5'
          B) 'USE1-anthropic.claude-opus-4-8-mantle-input-tokens-standard' -> 'Claude Opus 4.8'
             (dotted vendor SKU; region prefix optional; '-1h' cache variants exist)
        The metered unit ('-input-tokens', '-cache-write-input-token-count-1h', …)
        is always stripped whole, so a raw usage-type suffix can never surface as
        a model name. Real SKU distinctions are preserved: distinct versions stay
        distinct rows ('Claude Fable 5' vs 'Claude Fable 5.1'), and the cache /
        token-direction split stays available to get_token_costs, which reads it
        off the raw usage type.
        Guardrail usage types aren't a model — bucket them as 'Guardrails'.
        """
        if "Guardrail" in usage_type:
            return "Guardrails"
        # Format B: [REGION-]<vendor>.<family>-<tier>-<ver>-mantle-… (dotted SKU).
        # Anchor on '-mantle' so the region prefix and cache/-1h suffixes don't matter.
        m = re.search(r"[a-z]+\.([a-z]+)-([a-z]+)-([0-9-]+?)-mantle", usage_type)
        if m:
            fam, tier, ver = m.group(1), m.group(2), _canon_version(m.group(3))
            return f"{fam.capitalize()} {tier.capitalize()} {ver}".strip()
        # Format A: REGION-<Model>-<metered unit>
        s = re.sub(r"^[A-Z0-9]+-", "", usage_type)  # drop region prefix (USE1-, USW2-, …)
        s = _USAGE_UNIT_SUFFIX_RE.sub("", s)
        m = _CAMEL_SKU_RE.match(s)
        if m:
            fam, ver, tier = m.group(1), m.group(2), m.group(3)
            if not ver:
                return f"{fam} {tier}"                       # 'NovaPro' -> 'Nova Pro'
            ver = _canon_version(ver)
            return (f"{fam} {tier} {ver}" if fam in _VERSION_AFTER_TIER
                    else f"{fam} {ver} {tier}")
        return s or usage_type

    def get_by_model(self, months: int = 6, months_offset: int = 0) -> CostModelBreakdown:
        """Cached wrapper around the live CE by-model fetch (15 min TTL)."""
        key = f"cost:by-model:{self.region}:{months}:{months_offset}"
        result, cached_at = get_or_load(
            key, _COST_TTL, lambda: self._fetch_by_model(months, months_offset),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_by_model(self, months: int = 6, months_offset: int = 0) -> CostModelBreakdown:
        """Bedrock spend broken out by model — CE grouped by USAGE_TYPE, Bedrock-filtered."""
        start, end = self._default_window(months, months_offset)
        try:
            resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
                GroupBy=[{"Type": "DIMENSION", "Key": "USAGE_TYPE"}],
            )
            totals: dict[str, float] = {}
            for period in resp.get("ResultsByTime", []):
                for grp in period.get("Groups", []):
                    model = self._model_from_usage_type(grp["Keys"][0])
                    amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    totals[model] = totals.get(model, 0.0) + amt
            by_model = [
                CostByModel(model=m, amount=round(a, 2))
                for m, a in sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
                if round(a, 2) > 0
            ]
            return CostModelBreakdown(
                by_model=by_model,
                total=round(sum(m.amount for m in by_model), 2),
                period_start=start,
                period_end=end,
                live=True,
                source="cost-explorer",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer by-model unavailable: %s", e)
            return CostModelBreakdown(by_model=[], period_start=start, period_end=end,
                                      live=False, source="unavailable-fallback",
                                      note="Cost Explorer unreachable or ce:GetCostAndUsage not granted.")

    def get_by_tag(self, key: str, months: int = 6, ai_only: bool = True, months_offset: int = 0) -> CostTagBreakdown:
        """AWS cost grouped by a cost-allocation tag key (CE GroupBy=TAG).

        `key` is the AWS cost-allocation tag key (from the discovered/configured
        list — see list_tag_keys). Honest empty-state: if the tag isn't activated /
        no resources carry it, CE returns only an untagged bucket — we surface that
        as note='awaiting tagged usage' rather than faking.

        ai_only (default True): scope to the governed-AI footprint (Bedrock,
        SageMaker, etc.) so chargeback attributes AI/agent spend — NOT the entire
        AWS bill (EC2/S3/RDS), which would grossly overstate AI cost.
        """
        aws_key = key
        start, end = self._default_window(months, months_offset)
        try:
            kwargs = dict(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                GroupBy=[{"Type": "TAG", "Key": aws_key}],
            )
            if ai_only:
                kwargs["Filter"] = {"Dimensions": {"Key": "SERVICE", "Values": _AI_SERVICE_NAMES}}
            resp = self._ce().get_cost_and_usage(**kwargs)
            totals: dict[str, float] = {}
            for period in resp.get("ResultsByTime", []):
                for grp in period.get("Groups", []):
                    # CE returns keys like 'business-unit$Retail' — value after '$'
                    raw = grp["Keys"][0]
                    value = raw.split("$", 1)[1] if "$" in raw else raw
                    value = value or "untagged"
                    amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    totals[value] = totals.get(value, 0.0) + amt

            untagged = round(totals.pop("untagged", 0.0), 2)
            by_value = [
                CostByTagValue(value=v, amount=round(a, 2))
                for v, a in sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
                if round(a, 2) > 0
            ]
            tagged_total = round(sum(v.amount for v in by_value), 2)
            note = None
            if tagged_total == 0:
                note = (
                    f"No spend is tagged with '{aws_key}' yet. Activate the tag key in the "
                    "payer account's Billing console and stamp it on resources at deploy time "
                    "(from the Plan use case) — attribution is forward-only."
                )
            return CostTagBreakdown(
                tag_key=aws_key,
                by_value=by_value,
                tagged_total=tagged_total,
                untagged_total=untagged,
                period_start=start,
                period_end=end,
                live=True,
                source="cost-explorer",
                note=note,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer by-tag unavailable: %s", e)
            return CostTagBreakdown(
                tag_key=aws_key, by_value=[], period_start=start, period_end=end,
                live=False, source="unavailable-fallback",
                note="Cost Explorer unreachable, or tag not activated for cost allocation.",
            )

    def get_trend(self, days: int = 30) -> CostTrend:
        """Daily unblended spend for the trailing `days` — powers the 30-day trend + velocity."""
        today = datetime.now(timezone.utc).date()
        start = (today - timedelta(days=days)).isoformat()
        end = today.isoformat()
        try:
            resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start, "End": end},
                Granularity="DAILY",
                Metrics=["UnblendedCost"],
            )
            points = [
                CostByDay(
                    date=p["TimePeriod"]["Start"],
                    amount=round(float(p["Total"]["UnblendedCost"]["Amount"]), 2),
                )
                for p in resp.get("ResultsByTime", [])
            ]
            total = round(sum(d.amount for d in points), 2)
            return CostTrend(
                days=points,
                total=total,
                avg_per_day=round(total / len(points), 2) if points else 0.0,
                live=True,
                source="cost-explorer",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer trend unavailable: %s", e)
            return CostTrend(days=[], live=False, source="unavailable-fallback",
                             note="Cost Explorer unreachable — connect an AWS account with ce:GetCostAndUsage.")

    def get_forecast(self, months: int = 3) -> CostForecast:
        """Forward spend from Cost Explorer's own model (GetCostForecast). Monthly points."""
        today = datetime.now(timezone.utc).date()
        # forecast must start no earlier than today
        start = (today + timedelta(days=1)).isoformat()
        end_month = today.replace(day=1)
        for _ in range(months):
            end_month = (end_month + timedelta(days=32)).replace(day=1)
        end = end_month.isoformat()
        try:
            resp = self._ce().get_cost_forecast(
                TimePeriod={"Start": start, "End": end},
                Metric="UNBLENDED_COST",
                Granularity="MONTHLY",
            )
            pts = [
                CostByMonth(
                    month=r["TimePeriod"]["Start"],
                    amount=round(float(r["MeanValue"]), 2),
                )
                for r in resp.get("ForecastResultsByTime", [])
            ]
            return CostForecast(
                forecast_total=round(float(resp["Total"]["Amount"]), 2),
                months=pts,
                horizon_start=start,
                horizon_end=end,
                live=True,
                source="cost-explorer",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer forecast unavailable: %s", e)
            return CostForecast(forecast_total=0.0, months=[], horizon_start=start, horizon_end=end,
                                live=False, source="unavailable-fallback",
                                note="Cost Explorer forecast unreachable or insufficient history — needs ce:GetCostForecast.")

    def get_anomalies(self, days: int = 60) -> CostAnomalies:
        """Real cost anomalies from AWS Cost Anomaly Detection (GetAnomalies)."""
        today = datetime.now(timezone.utc).date()
        start = (today - timedelta(days=days)).isoformat()
        end = today.isoformat()
        try:
            resp = self._ce().get_anomalies(DateInterval={"StartDate": start, "EndDate": end})
            items = []
            for a in resp.get("Anomalies", []):
                root = (a.get("RootCauses") or [{}])[0]
                items.append(CostAnomaly(
                    start=a.get("AnomalyStartDate", "") or "",
                    end=a.get("AnomalyEndDate", "") or "",
                    service=root.get("Service"),
                    impact=round(float(a.get("Impact", {}).get("TotalImpact", 0.0)), 2),
                    score=round(float(a.get("AnomalyScore", {}).get("MaxScore", 0.0)), 2),
                ))
            # Most impactful first.
            items.sort(key=lambda x: x.impact, reverse=True)
            return CostAnomalies(anomalies=items, count=len(items), live=True, source="cost-explorer")
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer anomalies unavailable: %s", e)
            return CostAnomalies(anomalies=[], count=0, live=False, source="unavailable-fallback",
                                 note="Cost Anomaly Detection unreachable — needs ce:GetAnomalies.")

    # ─── Enhanced Cost Explorer dimensions ───

    def get_by_region(self, months: int = 6, months_offset: int = 0) -> CostRegionBreakdown:
        """Cost Explorer spend by region, split against the governed-region set."""
        # The governed set is part of the cache key, not just the CE region: the
        # governed/ungoverned split is computed from it, so a region pulled into
        # governance has to invalidate this entry rather than wait out the 15 min TTL
        # showing spend as ungoverned when it no longer is.
        scope = ",".join(get_governed_regions())
        key = f"cost:by-region:{self.region}:{scope}:{months}:{months_offset}"
        result, cached_at = get_or_load(
            key, _COST_TTL, lambda: self._fetch_by_region(months, months_offset),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_by_region(self, months: int = 6, months_offset: int = 0) -> CostRegionBreakdown:
        start, end = self._default_window(months, months_offset)
        governed = get_governed_regions()
        governed_set = set(governed)
        try:
            resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                GroupBy=[{"Type": "DIMENSION", "Key": "REGION"}],
            )
            totals: dict[str, float] = {}
            for period in resp.get("ResultsByTime", []):
                for grp in period.get("Groups", []):
                    region = grp["Keys"][0] or "global"
                    amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    totals[region] = totals.get(region, 0.0) + amt
            by_region = [
                # CE also emits non-region keys here ("global", "NoRegion") for charges
                # that aren't regional; those are correctly not governed rather than
                # coerced into a region.
                CostByRegion(region=r, amount=round(a, 2), governed=r in governed_set)
                for r, a in sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
                if round(a, 2) > 0
            ]
            governed_total = round(sum(r.amount for r in by_region if r.governed), 2)
            ungoverned_total = round(sum(r.amount for r in by_region if not r.governed), 2)
            note = None
            if ungoverned_total > 0:
                ungoverned_names = ", ".join(r.region for r in by_region if not r.governed)
                note = (
                    f"${ungoverned_total:,.2f} of this spend is outside the governed "
                    f"region set ({ungoverned_names}); Govern dashboards do not cover it."
                )
            return CostRegionBreakdown(
                by_region=by_region,
                total=round(sum(r.amount for r in by_region), 2),
                governed_total=governed_total,
                ungoverned_total=ungoverned_total,
                governed_regions=governed,
                period_start=start, period_end=end,
                live=True, source="cost-explorer",
                note=note,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer by-region unavailable: %s", e)
            return CostRegionBreakdown(by_region=[], period_start=start, period_end=end,
                                       governed_regions=governed,
                                       live=False, source="unavailable-fallback",
                                       note="Cost Explorer unreachable or ce:GetCostAndUsage not granted.")

    def get_by_operation(self, months: int = 6, months_offset: int = 0) -> CostOperationBreakdown:
        """Bedrock cost by operation type (InvokeModel, streaming, etc.)."""
        key = f"cost:by-operation:{self.region}:{months}:{months_offset}"
        result, cached_at = get_or_load(
            key, _COST_TTL, lambda: self._fetch_by_operation(months, months_offset),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_by_operation(self, months: int = 6, months_offset: int = 0) -> CostOperationBreakdown:
        start, end = self._default_window(months, months_offset)
        try:
            resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
                GroupBy=[{"Type": "DIMENSION", "Key": "OPERATION"}],
            )
            totals: dict[str, float] = {}
            for period in resp.get("ResultsByTime", []):
                for grp in period.get("Groups", []):
                    op = grp["Keys"][0] or "Unknown"
                    amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    totals[op] = totals.get(op, 0.0) + amt
            by_operation = [
                CostByOperation(operation=o, amount=round(a, 2))
                for o, a in sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
                if round(a, 2) > 0
            ]
            return CostOperationBreakdown(
                by_operation=by_operation,
                total=round(sum(o.amount for o in by_operation), 2),
                period_start=start, period_end=end,
                live=True, source="cost-explorer",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer by-operation unavailable: %s", e)
            return CostOperationBreakdown(by_operation=[], period_start=start, period_end=end,
                                          live=False, source="unavailable-fallback",
                                          note="Cost Explorer unreachable or ce:GetCostAndUsage not granted.")

    def get_token_costs(self, months: int = 6, months_offset: int = 0) -> TokenCostBreakdown:
        """Bedrock cost split by input vs output tokens (parsed from USAGE_TYPE)."""
        key = f"cost:token-costs:{self.region}:{months}:{months_offset}"
        result, cached_at = get_or_load(
            key, _COST_TTL, lambda: self._fetch_token_costs(months, months_offset),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    # _BEDROCK_PRICING and _estimate_tokens_from_cost were DELETED here.
    #
    # They existed to run backwards - dividing Cost Explorer dollars by a rate to
    # guess a token count - and both were unnecessary and broken:
    #
    #  1. UNNECESSARY. Real per-model token counts are measured directly from the
    #     CloudWatch AWS/Bedrock metrics (govern_models_service), so nothing needs
    #     to be inferred from spend.
    #  2. BROKEN. The key matcher stripped hyphens from the dict key but not from
    #     the model string, so `"nova-pro"` became `"novapro"` and matched neither
    #     direction of the substring test. All 11 real model names produced by
    #     `_model_from_usage_type` fell through to the `default` row, meaning every
    #     token estimate in the product used one Sonnet rate regardless of model.
    #  3. SELF-REFERENTIAL. The one UI consumer computed
    #     `$/1K = dollars / (dollars / rate * 1000) * 1000`, which reduces to the
    #     rate itself - so the "Token Economics" $/1K KPI displayed exactly
    #     $0.0150/1K output on every account, no matter what that account spent.
    #
    # `TokenCost.tokens` is now None. Forward pricing (measured tokens -> dollars)
    # lives in core/model_pricing.py.

    def _fetch_token_costs(self, months: int = 6, months_offset: int = 0) -> TokenCostBreakdown:
        start, end = self._default_window(months, months_offset)
        try:
            resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
                GroupBy=[{"Type": "DIMENSION", "Key": "USAGE_TYPE"}],
            )
            # Aggregate by (token_type, model): CE returns one group per (month,
            # usage_type), and input / cache-read / cache-write all fold into the
            # 'input' bucket — appending per group left the same model split across
            # multiple un-merged rows (e.g. Opus x3). Merge before rendering.
            agg: dict[tuple[str, str], dict[str, float]] = {}
            input_total = 0.0
            output_total = 0.0
            # Sub-totals of input_total, tracked separately so cache spend is a real
            # measured figure rather than something the UI has to estimate.
            fresh_input_total = 0.0
            cache_read_total = 0.0
            cache_write_total = 0.0

            for period in resp.get("ResultsByTime", []):
                for grp in period.get("Groups", []):
                    usage_type = grp["Keys"][0]
                    amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    if round(amt, 2) <= 0:
                        continue
                    model = self._model_from_usage_type(usage_type)
                    if "Guardrail" in usage_type:
                        continue
                    usage_lower = usage_type.lower()
                    # Cache read and cache write are SEPARATE billing dimensions in
                    # Bedrock, not flavours of input. They were previously all folded
                    # into "input", which made cache spend unrecoverable downstream -
                    # the FinOps cache panel had to estimate it from a token ratio and
                    # a hardcoded 0.9 discount instead of reading the real dollars.
                    #
                    # Cache WRITE is the one that matters commercially: it is billed
                    # ABOVE the standard input rate (1.25x on the models AWS documents
                    # a multiplier for), so hiding it inside "input" concealed the only
                    # cache dimension that can make a workload more expensive.
                    #
                    # `input_total` still includes cache dollars so the existing
                    # input-vs-output split and its consumers keep the same meaning;
                    # the new per-dimension totals are additive detail, not a
                    # redefinition. cache_read_total + cache_write_total <= input_total.
                    if "cache-read" in usage_lower:
                        token_type = "cache_read"
                        input_total += amt
                        cache_read_total += amt
                    elif "cache-write" in usage_lower:
                        token_type = "cache_write"
                        input_total += amt
                        cache_write_total += amt
                    elif "-input-token" in usage_lower:
                        token_type = "input"
                        input_total += amt
                        fresh_input_total += amt
                    elif "-output-token" in usage_lower:
                        token_type = "output"
                        output_total += amt
                    else:
                        continue

                    # Dollars only. Token counts are NOT derived from spend - see the
                    # note where _estimate_tokens_from_cost was deleted. Real counts
                    # come from CloudWatch, and a count guessed from a list price would
                    # be wrong for any account on committed or Marketplace pricing.
                    entry = agg.setdefault((token_type, model), {"amount": 0.0})
                    entry["amount"] += amt

            items = [
                # tokens=None: this endpoint reports measured DOLLARS. Token counts
                # for the same models come from the CloudWatch runtime metrics.
                TokenCost(token_type=tt, model=model, tokens=None, amount=round(v["amount"], 2))
                for (tt, model), v in agg.items()
                if round(v["amount"], 2) > 0
            ]
            items.sort(key=lambda x: x.amount, reverse=True)
            return TokenCostBreakdown(
                by_token_type=items[:20],
                input_total=round(input_total, 2),
                output_total=round(output_total, 2),
                fresh_input_total=round(fresh_input_total, 2),
                cache_read_total=round(cache_read_total, 2),
                cache_write_total=round(cache_write_total, 2),
                period_start=start, period_end=end,
                live=True, source="cost-explorer",
                note=(
                    "Measured Cost Explorer dollars. Token counts are not reported here - "
                    "they are measured directly from CloudWatch, not inferred from spend. "
                    "Cache read and cache write are reported separately and are both "
                    "included in input_total."
                ),
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer token costs unavailable: %s", e)
            return TokenCostBreakdown(by_token_type=[], period_start=start, period_end=end,
                                      live=False, source="unavailable-fallback",
                                      note="Cost Explorer unreachable or ce:GetCostAndUsage not granted.")

    # ─────────────────── AgentCore compute attribution (shared) ───────────────────

    def _fetch_agentcore_usage_hours(
        self, start: datetime, end: datetime,
    ) -> dict[str, dict[str, float]]:
        """Measured AgentCore vCPU-hours / GB-hours per agent, from CloudWatch.

        Fetched over the CALLER'S cost window (not the 30-day clamp the
        /agentcore/resource-usage route imposes), so usage and spend always describe
        the same period — no silent window mixing at any `days`/`months` value. Keyed
        by `_agentcore_agent_id`, the same key the invocations query uses.

        Buckets are daily (`Period=86400`) and summed: day-aligned buckets match the
        day-granularity cost window, and the datapoint budget stays inside
        GetMetricData's per-call cap even for a 6-month window.

        Raises on AWS failure; every caller wraps this in the honest-degrade handler.
        """
        cw = aws_clients.client("cloudwatch", self.govern_region)
        period = 86400
        queries: list[dict] = []
        qid_map: dict[str, tuple[str, str]] = {}  # qid -> (agent_id, usage field)

        for metric_name, field in _AGENTCORE_USAGE_METRICS.items():
            paginator = cw.get_paginator("list_metrics")
            for page in paginator.paginate(Namespace="AWS/Bedrock-AgentCore", MetricName=metric_name):
                for m in page.get("Metrics", []):
                    dims = {d["Name"]: d["Value"] for d in m.get("Dimensions", [])}
                    name_dim = dims.get("Name", "")
                    if "::" not in name_dim:
                        continue
                    qid = f"u{len(queries)}"
                    qid_map[qid] = (_agentcore_agent_id(name_dim), field)
                    queries.append({
                        "Id": qid,
                        "MetricStat": {
                            "Metric": {
                                "Namespace": "AWS/Bedrock-AgentCore",
                                "MetricName": metric_name,
                                "Dimensions": m.get("Dimensions", []),
                            },
                            "Period": period,
                            "Stat": "Sum",
                        },
                    })

        usage: dict[str, dict[str, float]] = {}
        for batch_start in range(0, len(queries), _USAGE_QUERIES_PER_CALL):
            resp = cw.get_metric_data(
                MetricDataQueries=queries[batch_start:batch_start + _USAGE_QUERIES_PER_CALL],
                StartTime=start, EndTime=end,
            )
            for r in resp.get("MetricDataResults", []):
                mapped = qid_map.get(r["Id"])
                if not mapped:
                    continue
                agent_id, field = mapped
                vals = r.get("Values", [])
                entry = usage.setdefault(agent_id, {"cpu_hours": 0.0, "mem_hours": 0.0})
                entry[field] += sum(vals) if vals else 0.0
        return usage

    def _fetch_agentcore_service_spend(self, start_str: str, end_str: str) -> Optional[float]:
        """Real Cost Explorer spend on the 'Amazon Bedrock AgentCore' service line.

        Returns a float - INCLUDING a genuine 0.0 - or raises. It never returns a
        sentinel of its own; the two callers convert a failure to `None`, which
        `_allocate_agentcore_compute` keeps distinct from a measured $0.00. Those two
        cases used to collapse into `0.0` and both took the rate-estimate arm, whose note
        says Cost Explorer "was unavailable" - a false statement about the account for an
        account that simply spent nothing on AgentCore in the window.
        """
        resp = self._ce().get_cost_and_usage(
            TimePeriod={"Start": start_str, "End": end_str},
            Granularity="MONTHLY",
            Metrics=["UnblendedCost"],
            Filter={"Dimensions": {"Key": "SERVICE", "Values": _AGENTCORE_SERVICE_NAMES}},
        )
        return sum(
            float(p["Total"]["UnblendedCost"]["Amount"])
            for p in resp.get("ResultsByTime", [])
        )

    @staticmethod
    def _allocate_agentcore_compute(
        usage: dict[str, dict[str, float]], service_spend: Optional[float],
    ) -> tuple[dict[str, float], str]:
        """Split the REAL AgentCore bill across agents by their measured usage.

        Weight = cpu_hours·vCPU-rate + mem_hours·GB-rate — the list rates only make
        the two metered dimensions commensurable with each other; the resulting
        allocation total equals the actual Cost Explorer amount.

        `service_spend` is `None` when the Cost Explorer read FAILED and a float when it
        succeeded, including a genuine `0.0`. The two were previously indistinguishable
        (both arrived as `0.0`) and both took the rate-estimate arm under a note saying
        Cost Explorer "was unavailable" — a claim about AVA's access made on behalf of an
        account that had simply spent nothing.

        Returns (compute cost per agent, basis):
          'allocated'              — real CE service line split pro-rata by measured usage
          'rate-estimate-unread'   — the CE read FAILED: list-price approximation
          'rate-estimate-zero'     — the CE line was READ and is $0.00: list-price
                                     approximation, and the zero is a measurement
          'no-usage'               — nothing measured to attribute
        """
        weights = {
            agent_id: (u.get("cpu_hours", 0.0) * _AGENTCORE_VCPU_HOUR_RATE
                       + u.get("mem_hours", 0.0) * _AGENTCORE_GB_HOUR_RATE)
            for agent_id, u in usage.items()
        }
        total_weight = sum(weights.values())
        if total_weight <= 0:
            return {}, "no-usage"
        if service_spend is None:
            return dict(weights), "rate-estimate-unread"
        if service_spend > 0:
            return {a: service_spend * (w / total_weight) for a, w in weights.items()}, "allocated"
        return dict(weights), "rate-estimate-zero"

    @staticmethod
    def _agentcore_compute_note(compute_by_agent: dict[str, float], basis: str) -> Optional[str]:
        """Plain-language provenance for the compute column — never claims per-agent billing."""
        total = sum(compute_by_agent.values())
        rates = (
            f"${_AGENTCORE_VCPU_HOUR_RATE}/vCPU-hour, "
            f"${_AGENTCORE_GB_HOUR_RATE}/GB-hour"
        )
        if basis == "allocated":
            return (
                f"${total:.2f} AgentCore compute taken from the Cost Explorer "
                f"'Amazon Bedrock AgentCore' service line and allocated across "
                f"{len(compute_by_agent)} runtime(s) pro-rata to measured vCPU-hours/"
                f"GB-hours — an allocation, not per-runtime billing"
            )
        if basis == "rate-estimate-unread":
            return (
                f"${total:.2f} AgentCore compute ESTIMATED from measured vCPU-hours/"
                f"GB-hours at list prices ({rates}); the Cost Explorer AgentCore service "
                f"line could NOT BE READ, so treat this as a list-price approximation, "
                f"not measured billing"
            )
        if basis == "rate-estimate-zero":
            return (
                f"${total:.2f} AgentCore compute ESTIMATED from measured vCPU-hours/"
                f"GB-hours at list prices ({rates}). Cost Explorer WAS read and reports "
                f"$0.00 on the 'Amazon Bedrock AgentCore' service line for this window — "
                f"a measurement, not a failure — so there is no real bill to allocate; "
                f"the usage is most likely inside the free tier or not yet invoiced"
            )
        return None

    def get_agent_costs(self, months: int = 6, agentcore_metrics: dict | None = None, months_offset: int = 0) -> AgentCostResponse:
        """Per-agent cost attribution using tags + AgentCore runtime metrics.

        When `agentcore_metrics` is omitted the AgentCore usage side is fetched
        internally (15 min TTL) — previously the compute column was structurally
        $0 here because the only route caller never passed it.
        """
        if agentcore_metrics is not None:
            return self._fetch_agent_costs(months, agentcore_metrics)
        key = f"cost:agent-costs:{self.region}:{months}:{months_offset}"
        result, cached_at = get_or_load(
            key, _COST_TTL, lambda: self._fetch_agent_costs(months, None, months_offset),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_agent_costs(self, months: int = 6, agentcore_metrics: dict | None = None, months_offset: int = 0) -> AgentCostResponse:
        """Live fetch behind get_agent_costs.

        Combines:
        1. Cost Explorer by 'agent' tag (Bedrock spend attributed to each agent)
        2. AgentCore CloudWatch usage (vCPU-hours / GB-hours) + the real Cost
           Explorer AgentCore service line, allocated pro-rata, for compute cost

        `agentcore_metrics`, when supplied, is a pre-merged dict from
        get_agent_metrics + get_resource_usage: {agent_id: {invocations, cpu_hours, mem_hours}}.
        """
        start, end = self._default_window(months, months_offset)
        by_agent: dict[str, AgentCostAttribution] = {}
        # READ SUCCESS, TRACKED SEPARATELY FROM ROW COUNT. These three were previously
        # unknowable from the response: `live` was `len(by_agent) > 0`, so "the call
        # failed" and "the call worked and nothing carries the tag" were the same value.
        ce_read_ok = False
        bedrock_total_measured = 0.0
        bedrock_untagged = 0.0

        try:
            resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
                GroupBy=[{"Type": "TAG", "Key": "agent"}],
            )
            for period in resp.get("ResultsByTime", []):
                for grp in period.get("Groups", []):
                    raw = grp["Keys"][0]
                    agent_tag = raw.split("$", 1)[1] if "$" in raw else raw
                    amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    # EVERY group counts toward the measured total, including untagged.
                    # Skipping untagged rows is right for PER-AGENT attribution and wrong
                    # for the account total, and conflating the two is what published $0.00
                    # over $26,870.92 of real spend.
                    bedrock_total_measured += amt
                    if not agent_tag or agent_tag == "untagged":
                        bedrock_untagged += amt
                        continue
                    if agent_tag not in by_agent:
                        by_agent[agent_tag] = AgentCostAttribution(
                            agent_id=agent_tag, cost_allocation_tag="agent",
                        )
                    by_agent[agent_tag].bedrock_cost += amt
            # Reached only if the call returned and parsed. This is the honest basis for
            # `live` -- not how many rows came out of it.
            ce_read_ok = True
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost Explorer agent costs unavailable: %s", e)

        # AgentCore compute. Previously this whole block was dead on the route path
        # (the only caller never passed `agentcore_metrics`), so compute_cost was
        # structurally 0.0. Now the usage side is fetched here when not supplied, and
        # the real Cost Explorer AgentCore service line is allocated across it.
        usage: dict[str, dict[str, float]] = {}
        compute_basis = "no-usage"
        compute_note: Optional[str] = None
        if agentcore_metrics is not None:
            usage = {
                agent_id: {
                    "cpu_hours": float(m.get("cpu_hours", 0) or 0),
                    "mem_hours": float(m.get("mem_hours", 0) or 0),
                }
                for agent_id, m in agentcore_metrics.items()
            }
            for agent_id, m in agentcore_metrics.items():
                if agent_id not in by_agent:
                    by_agent[agent_id] = AgentCostAttribution(agent_id=agent_id, agent_name=agent_id)
                by_agent[agent_id].invocations = m.get("invocations", 0)
        else:
            try:
                cw_start = datetime.fromisoformat(start).replace(tzinfo=timezone.utc)
                cw_end = datetime.fromisoformat(end).replace(tzinfo=timezone.utc)
                usage = self._fetch_agentcore_usage_hours(cw_start, cw_end)
            except (ClientError, BotoCoreError, KeyError, ValueError) as e:
                logger.warning("AgentCore usage hours unavailable: %s", e)
                compute_note = (
                    "AgentCore compute unavailable (CloudWatch AWS/Bedrock-AgentCore "
                    "usage metrics unreachable) — compute cost shown as $0."
                )

        if usage:
            try:
                service_spend: Optional[float] = self._fetch_agentcore_service_spend(start, end)
            except (ClientError, BotoCoreError, KeyError, ValueError) as e:
                logger.warning("AgentCore service-line spend unavailable: %s", e)
                # None, NOT 0.0. This is the route-exposed /agent-costs path and a 0.0 here
                # is indistinguishable from an account that spent nothing on AgentCore.
                service_spend = None
            compute_by_agent, compute_basis = self._allocate_agentcore_compute(usage, service_spend)
            compute_note = self._agentcore_compute_note(compute_by_agent, compute_basis)
            for agent_id, cost in compute_by_agent.items():
                if agent_id not in by_agent:
                    by_agent[agent_id] = AgentCostAttribution(agent_id=agent_id, agent_name=agent_id)
                by_agent[agent_id].compute_cost = round(cost, 4)

        for a in by_agent.values():
            a.bedrock_cost = round(a.bedrock_cost, 2)
            a.total_cost = round(a.bedrock_cost + a.compute_cost, 2)
            # This path DOES publish a per-agent $/invocation, and the asymmetry with
            # get_agentcore_costs is deliberate rather than an oversight: every dollar of
            # bedrock_cost here came from Cost Explorer grouped BY THE `agent` TAG, so it
            # is this agent's own spend and the quotient is a real unit cost. The other
            # path allocates the fleet total pro-rata, where the same quotient is the
            # fleet blended rate for every row. Left as None when invocations is 0 - the
            # quotient is undefined there, not zero.
            if a.invocations > 0:
                a.cost_per_invocation = round(a.total_cost / a.invocations, 4)

        agents = sorted(by_agent.values(), key=lambda x: x.total_cost, reverse=True)
        total_bedrock = round(sum(a.bedrock_cost for a in agents), 2)
        total_compute = round(sum(a.compute_cost for a in agents), 4)

        notes = []
        if total_bedrock == 0:
            # RETRACTED ADVICE REMOVED, 2026-11-02. This read "tag Bedrock resources with
            # the agent name for per-agent token attribution", which is the exact
            # recommendation the comment in `_fetch_agentcore_costs` retracts and explains
            # at length: an `InvokeModel` call is NOT A TAGGED RESOURCE, so there is
            # nothing to tag and the `agent` key is not even present in
            # ListCostAllocationTags. Following it would have produced no change and read
            # as a configuration failure. The correction had been applied in one place and
            # not the other — this repo's documented propagation failure mode.
            notes.append(_PRO_RATA_BLOCKER)
        if compute_note:
            notes.append(compute_note)

        source = "cost-explorer"
        if compute_basis == "allocated":
            source = "cost-explorer+cloudwatch-agentcore"
        elif compute_basis.startswith("rate-estimate"):
            source = "cost-explorer+cloudwatch-agentcore-estimate"

        # THE ATTRIBUTION GAP, STATED. Without this a reader sees $0.00 and concludes
        # there is no Bedrock spend, when the truth is that all of it is unattributable.
        if ce_read_ok and bedrock_total_measured > 0 and total_bedrock == 0:
            notes.append(
                f"Cost Explorer measured ${bedrock_total_measured:,.2f} of Bedrock spend "
                f"in this window and NONE of it is attributable to an agent: "
                f"${bedrock_untagged:,.2f} carries no `agent` tag. This is a measured "
                f"zero for ATTRIBUTION, not an absence of spend, and not a failed read."
            )

        return AgentCostResponse(
            by_agent=agents,
            total_bedrock=total_bedrock,
            total_compute=total_compute,
            total=round(total_bedrock + total_compute, 2),
            bedrock_total_measured=round(bedrock_total_measured, 2),
            bedrock_untagged=round(bedrock_untagged, 2),
            period_start=start, period_end=end,
            # `ce_read_ok`, NOT `len(agents) > 0`. The old expression made a successful
            # read of a fully-untagged estate indistinguishable from a permissions
            # failure, and the dashboard summary turned that into "nothing was read.
            # Grant the named actions" -- sending an operator after an IAM problem that
            # does not exist. Both calls were verified succeeding on 2026-11-17.
            live=ce_read_ok,
            source=source,
            note=". ".join(notes) if notes else None,
        )

    def get_commitment_coverage(self, months: int = 1) -> CommitmentCoverage:
        """Savings Plans + RI coverage for commitment planning."""
        today = datetime.now(timezone.utc).date()
        start = (today.replace(day=1)).isoformat()
        end = today.isoformat()

        sp_coverage = None
        ri_coverage = None

        try:
            sp_resp = self._ce().get_savings_plans_coverage(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
            )
            coverages = sp_resp.get("SavingsPlansCoverages", [])
            if coverages:
                cov = coverages[0].get("Coverage", {})
                attrs = cov.get("CoveragePercentage", "0") or "0"
                sp_covered = float(cov.get("SpendCoveredBySavingsPlans", 0) or 0)
                on_demand = float(cov.get("OnDemandCost", 0) or 0)
                sp_coverage = SavingsPlanCoverage(
                    coverage_pct=round(float(attrs), 1),
                    sp_covered_cost=round(sp_covered, 2),
                    on_demand_cost=round(on_demand, 2),
                    total_cost=round(sp_covered + on_demand, 2),
                )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Savings Plans coverage unavailable: %s", e)

        try:
            ri_resp = self._ce().get_reservation_utilization(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
            )
            utils = ri_resp.get("UtilizationsByTime", [])
            if utils:
                total = utils[0].get("Total", {})
                pct = float(total.get("UtilizationPercentage", 0) or 0)
                used = float(total.get("TotalActualHours", 0) or 0)
                avail = float(total.get("TotalAmortizedHours", 0) or 0)
                ri_coverage = RICoverage(
                    utilization_pct=round(pct, 1),
                    used_hours=round(used, 2),
                    total_hours=round(avail, 2),
                )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("RI utilization unavailable: %s", e)

        live = sp_coverage is not None or ri_coverage is not None
        return CommitmentCoverage(
            savings_plans=sp_coverage,
            reserved_instances=ri_coverage,
            period_start=start, period_end=end,
            live=live, source="cost-explorer" if live else "unavailable-fallback",
            note=None if live else "Savings Plans/RI coverage unavailable — needs ce:GetSavingsPlansCoverage and ce:GetReservationUtilization.",
        )

    # ─── Additional Cost Explorer APIs ───

    def get_usage_breakdown(self, months: int = 1) -> UsageBreakdown:
        """Detailed usage with quantities from Cost Explorer."""
        start, end = self._default_window(months)
        try:
            resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost", "UsageQuantity"],
                Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
                GroupBy=[{"Type": "DIMENSION", "Key": "USAGE_TYPE"}],
            )
            items: list[UsageDetail] = []
            total = 0.0
            for period in resp.get("ResultsByTime", []):
                for grp in period.get("Groups", []):
                    usage_type = grp["Keys"][0]
                    cost = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    usage = float(grp["Metrics"]["UsageQuantity"]["Amount"])
                    if cost < 0.01:
                        continue
                    region = usage_type.split("-")[0] if "-" in usage_type else "global"
                    items.append(UsageDetail(
                        usage_type=usage_type,
                        region=region,
                        cost=round(cost, 2),
                        usage_quantity=round(usage, 2),
                    ))
                    total += cost
            items.sort(key=lambda x: x.cost, reverse=True)
            return UsageBreakdown(
                by_usage=items[:30],
                total_cost=round(total, 2),
                period_start=start, period_end=end,
                live=True, source="cost-explorer",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Usage breakdown unavailable: %s", e)
            return UsageBreakdown(by_usage=[], period_start=start, period_end=end,
                                  live=False, source="unavailable-fallback",
                                  note="Cost Explorer unreachable.")

    def get_anomaly_monitors(self) -> AnomalyMonitorsResponse:
        """List configured cost anomaly monitors."""
        try:
            resp = self._ce().get_anomaly_monitors()
            monitors = [
                AnomalyMonitor(
                    monitor_arn=mask_account_id(m.get("MonitorArn", "")),
                    monitor_name=m.get("MonitorName", ""),
                    monitor_type=m.get("MonitorType", ""),
                    monitor_dimension=m.get("MonitorDimension"),
                    creation_date=m.get("CreationDate"),
                )
                for m in resp.get("AnomalyMonitors", [])
            ]
            return AnomalyMonitorsResponse(
                monitors=monitors,
                total=len(monitors),
                live=True, source="cost-explorer",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Anomaly monitors unavailable: %s", e)
            return AnomalyMonitorsResponse(monitors=[], live=False, source="unavailable-fallback",
                                           note="ce:GetAnomalyMonitors not granted.")

    def get_service_quotas(self, service_code: str = "bedrock") -> ServiceQuotasResponse:
        """Service quotas for Bedrock or other AI services (10 min cache)."""
        key = f"service_quotas:{service_code}:{self.region}"
        result, cached_at = get_or_load(
            key, 600,  # 10 min TTL - quotas rarely change
            lambda: self._fetch_service_quotas(service_code),
            should_cache=lambda r: r.live,
        )
        return result

    def _fetch_service_quotas(self, service_code: str = "bedrock") -> ServiceQuotasResponse:
        """Fetch service quotas from AWS Service Quotas API."""
        try:
            sq = aws_clients.client("service-quotas", self.govern_region)
            paginator = sq.get_paginator("list_service_quotas")
            quotas: list[ServiceQuota] = []
            for page in paginator.paginate(ServiceCode=service_code):
                for q in page.get("Quotas", []):
                    usage_metric = q.get("UsageMetric", {})
                    quotas.append(ServiceQuota(
                        quota_code=q.get("QuotaCode", ""),
                        quota_name=q.get("QuotaName", ""),
                        value=float(q.get("Value", 0)),
                        unit=q.get("Unit"),
                        adjustable=bool(q.get("Adjustable")),
                        global_quota=bool(q.get("GlobalQuota")),
                        usage_metric_namespace=usage_metric.get("MetricNamespace"),
                        usage_metric_name=usage_metric.get("MetricName"),
                    ))

            adjustable = sum(1 for q in quotas if q.adjustable)
            service_name = "Amazon Bedrock" if service_code == "bedrock" else service_code

            return ServiceQuotasResponse(
                service_code=service_code,
                service_name=service_name,
                quotas=quotas[:100],
                total_quotas=len(quotas),
                adjustable_quotas=adjustable,
                live=True, source="service-quotas",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Service quotas unavailable for %s: %s", service_code, e)
            return ServiceQuotasResponse(
                service_code=service_code, service_name=service_code,
                quotas=[], live=False, source="unavailable-fallback",
                note=f"service-quotas:ListServiceQuotas for {service_code} not available.",
            )

    # Important Bedrock quota codes to fetch for lite view (actual codes from account)
    _BEDROCK_KEY_QUOTAS = [
        "L-0AD9BBE8",  # Cross-region model inference tokens per minute for Claude Opus 4.6
        "L-CB5B847D",  # Global cross-region requests per minute for Claude Sonnet 4.6
        "L-186C5310",  # Cross-region requests per minute for Claude Haiku 4.5
        "L-2767B9A9",  # Records per batch inference job for Claude Opus 4.5
        "L-5B274E24",  # On-demand model inference requests per minute for Mistral Large 3
    ]

    def get_service_quotas_lite(self, service_code: str = "bedrock") -> ServiceQuotasResponse:
        """Fast service quotas - just the key quotas without pagination (sub-second)."""
        key = f"service_quotas_lite:{service_code}:{self.region}"
        result, cached_at = get_or_load(
            key, 300,
            lambda: self._fetch_service_quotas_lite(service_code),
            should_cache=lambda r: r.live,
        )
        return result

    def _fetch_service_quotas_lite(self, service_code: str = "bedrock") -> ServiceQuotasResponse:
        """Fetch only key quotas by code - much faster than full pagination."""
        try:
            sq = aws_clients.client("service-quotas", self.govern_region)
            quotas: list[ServiceQuota] = []

            # Get specific important quotas by code
            for quota_code in self._BEDROCK_KEY_QUOTAS:
                try:
                    resp = sq.get_service_quota(ServiceCode=service_code, QuotaCode=quota_code)
                    q = resp.get("Quota", {})
                    if q:
                        usage_metric = q.get("UsageMetric", {})
                        quotas.append(ServiceQuota(
                            quota_code=q.get("QuotaCode", ""),
                            quota_name=q.get("QuotaName", ""),
                            value=float(q.get("Value", 0)),
                            unit=q.get("Unit"),
                            adjustable=bool(q.get("Adjustable")),
                            global_quota=bool(q.get("GlobalQuota")),
                            usage_metric_namespace=usage_metric.get("MetricNamespace"),
                            usage_metric_name=usage_metric.get("MetricName"),
                        ))
                except (ClientError, BotoCoreError):
                    pass  # Quota not found or not applicable

            service_name = "Amazon Bedrock" if service_code == "bedrock" else service_code
            return ServiceQuotasResponse(
                service_code=service_code,
                service_name=service_name,
                quotas=quotas,
                total_quotas=len(quotas),
                adjustable_quotas=sum(1 for q in quotas if q.adjustable),
                live=True, source="service-quotas-lite",
                note="Top quotas only - use /service-quotas for full list.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Service quotas lite unavailable for %s: %s", service_code, e)
            return ServiceQuotasResponse(
                service_code=service_code, service_name=service_code,
                quotas=[], live=False, source="unavailable-fallback",
                note=f"service-quotas for {service_code} not available.",
            )

    def get_agentcore_costs(self, days: int = 30) -> AgentCostResponse:
        """Cached wrapper around AgentCore costs fetch (5 min TTL)."""
        key = f"cost:agentcore:{self.govern_region}:{days}"
        result, cached_at = get_or_load(
            key, 300, lambda: self._fetch_agentcore_costs(days),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_agentcore_costs(self, days: int = 30) -> AgentCostResponse:
        """Per-agent cost attribution from CloudWatch AgentCore metrics + cost allocation tags.

        Combines multiple data sources IN PARALLEL:
        1. CloudWatch AWS/Bedrock-AgentCore: invocations per agent runtime (batch via get_metric_data)
        2. Cost Explorer Bedrock total: for proportional attribution
        3. CloudWatch AWS/Bedrock-AgentCore: measured vCPU-hours / GB-hours per runtime
        4. Cost Explorer 'Amazon Bedrock AgentCore' service line: the real compute bill,
           allocated across (3) pro-rata. (1)-(2) cover token spend, (3)-(4) cover compute;
           the two Cost Explorer service lines are disjoint, so nothing is double counted.
        All fetched concurrently via ThreadPoolExecutor.
        """
        end = datetime.now(timezone.utc)
        start = end - timedelta(days=days)
        start_str = start.strftime("%Y-%m-%d")
        end_str = end.strftime("%Y-%m-%d")

        try:
            cw = aws_clients.client("cloudwatch", self.govern_region)

            def fetch_cloudwatch_metrics():
                """Fetch all agent invocations via batch get_metric_data."""
                resp = cw.list_metrics(
                    Namespace="AWS/Bedrock-AgentCore",
                    MetricName="Invocations",
                    Dimensions=[{"Name": "Operation", "Value": "InvokeAgentRuntime"}],
                )
                metric_queries = []
                agent_id_map = {}
                for i, m in enumerate(resp.get("Metrics", [])):
                    dims = {d["Name"]: d["Value"] for d in m.get("Dimensions", [])}
                    name_dim = dims.get("Name", "")
                    if not name_dim or "::" not in name_dim:
                        continue
                    agent_name = _agentcore_agent_id(name_dim)
                    query_id = f"m{i}"
                    agent_id_map[query_id] = agent_name
                    metric_queries.append({
                        "Id": query_id,
                        "MetricStat": {
                            "Metric": {
                                "Namespace": "AWS/Bedrock-AgentCore",
                                "MetricName": "Invocations",
                                "Dimensions": m.get("Dimensions", []),
                            },
                            "Period": 86400 * days,
                            "Stat": "Sum",
                        },
                    })
                agent_data: dict[str, dict] = {}
                if metric_queries:
                    for batch_start in range(0, len(metric_queries), 500):
                        batch = metric_queries[batch_start:batch_start + 500]
                        data_resp = cw.get_metric_data(
                            MetricDataQueries=batch,
                            StartTime=start,
                            EndTime=end,
                        )
                        for result in data_resp.get("MetricDataResults", []):
                            query_id = result["Id"]
                            agent_name = agent_id_map.get(query_id)
                            if not agent_name:
                                continue
                            values = result.get("Values", [])
                            invocations = int(sum(values)) if values else 0
                            if agent_name not in agent_data:
                                agent_data[agent_name] = _new_agent_row()
                            agent_data[agent_name]["invocations"] += invocations
                return agent_data

            def fetch_agentcore_usage():
                """Measured vCPU-hours / GB-hours per runtime over the SAME window."""
                try:
                    return self._fetch_agentcore_usage_hours(start, end)
                except (ClientError, BotoCoreError, KeyError, ValueError) as e:
                    logger.warning("AgentCore usage hours unavailable: %s", e)
                    return None

            def fetch_agentcore_service_cost():
                """Real 'Amazon Bedrock AgentCore' Cost Explorer service line.

                None on failure, never 0.0 — see `_allocate_agentcore_compute`.
                """
                try:
                    return self._fetch_agentcore_service_spend(start_str, end_str)
                except (ClientError, BotoCoreError, KeyError, ValueError) as e:
                    logger.warning("AgentCore service-line spend unavailable: %s", e)
                    return None

            def fetch_bedrock_cost():
                """Fetch total Bedrock cost from Cost Explorer."""
                cost_resp = self._ce().get_cost_and_usage(
                    TimePeriod={"Start": start_str, "End": end_str},
                    Granularity="MONTHLY",
                    Metrics=["UnblendedCost"],
                    Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
                )
                return sum(
                    float(p["Total"]["UnblendedCost"]["Amount"])
                    for p in cost_resp.get("ResultsByTime", [])
                )

            # Execute CloudWatch and Cost Explorer calls in parallel
            with ThreadPoolExecutor(max_workers=4) as executor:
                cw_future = executor.submit(fetch_cloudwatch_metrics)
                ce_future = executor.submit(fetch_bedrock_cost)
                usage_future = executor.submit(fetch_agentcore_usage)
                compute_ce_future = executor.submit(fetch_agentcore_service_cost)
                agent_data = cw_future.result()
                total_bedrock = ce_future.result()
                usage = usage_future.result()
                agentcore_service_spend = compute_ce_future.result()

            # Tag-based attribution is NOT wired here, and this empty dict is the reason
            # every row below falls to the proportional arm. Stated plainly because the
            # `tagged_cost > 0` branch further down reads like a live code path and is in
            # fact unreachable from this method.
            #
            # CORRECTION, measured 2026-10-21. An earlier version of this comment - and
            # GOVERN_DEEP_AUDIT row 60, and the commit message of fa8b1b7c - said the fix
            # was to ACTIVATE the `agent` cost-allocation tag in Billing. That is wrong,
            # and activating it would change nothing.
            #
            # Bedrock invocation spend carries NO resource tags at all. Measured against
            # this account over 30 days: grouping the $683.11 of Amazon Bedrock spend by
            # TAG returns 100% in the empty-tag-value group under `agent`, under `project`,
            # AND under `agentcore:project-name` - which is already Active. The `agent` key
            # is not even present in ListCostAllocationTags, i.e. no resource carries it,
            # so there is nothing to activate. An InvokeModel call is not a tagged
            # resource; the cost lands on the account.
            #
            # The two paths that CAN attribute Bedrock spend:
            #   1. APPLICATION-type inference profiles, which ARE taggable and which
            #      Bedrock bills through. `AgentCostAttribution.inference_profile` already
            #      exists for it.
            #
            #      NO COUNT IS STATED HERE, and that is the fix of 2026-11-02 rather than
            #      an omission. This comment used to read "50 inference profiles exist in
            #      this account and 0 are APPLICATION-type, so this needs them created
            #      first". Both halves went stale: measured in us-east-1 on 2026-10-31 it
            #      is 99 total and 16 APPLICATION, i.e. they HAVE been created. And the
            #      stale count was being restated into a rendered note, which is how it
            #      reached a customer-facing string as "(0 exist)".
            #
            #      Creating them was also never the blocking step. `attribution_is_live`
            #      in `core/inference_profiles.py` is evidenced by CloudWatch series
            #      DIMENSIONED BY a profile, never by how many profiles exist, and that
            #      count is still zero - nothing invokes through the ARNs yet. The
            #      measured state of every prerequisite is at
            #      `GET /govern/agentcore/attribution-readiness`; read it there rather
            #      than copying a number into this file again.
            #   2. The LiteLLM virtual-key `metadata["use_case"]`, which is configured in
            #      this deployment and already carries a use-case token.
            #
            # Until one of those is wired, a pro-rata share is the only honest per-agent
            # Bedrock figure, which is what this computes - and cost_per_invocation is
            # withheld for those rows rather than published as the fleet rate wearing a
            # per-agent label.
            tagged_spend: dict[str, float] = {}
            tag_source_used = None

            total_inv = sum(a["invocations"] for a in agent_data.values())
            cost_per_inv = total_bedrock / total_inv if total_inv > 0 else 0

            # Merge tagged costs into agent_data
            tagged_total = sum(tagged_spend.values())
            for tag_value, cost in tagged_spend.items():
                agent_key = tag_value.replace("_", "-").lower()
                for agent_name in agent_data:
                    if agent_key in agent_name.lower() or agent_name.lower() in agent_key:
                        agent_data[agent_name]["tagged_cost"] = cost
                        break
                else:
                    if tag_value not in agent_data:
                        agent_data[tag_value] = {**_new_agent_row(), "tagged_cost": cost}

            # ─── Compute cost ───
            # Join the measured CloudWatch usage onto the invocation rows on the SAME
            # AWS/Bedrock-AgentCore `Name` key both metric families carry (truncated at
            # '::'), then split the real Cost Explorer AgentCore service line across it.
            # The old code read data["cpu_hours"]/["mem_hours"], which no writer ever
            # set, so compute_cost was arithmetically pinned to 0.0.
            usage_unavailable = usage is None
            for agent_name, u in (usage or {}).items():
                row = agent_data.setdefault(agent_name, _new_agent_row())
                row["cpu_hours"] = u.get("cpu_hours", 0.0)
                row["mem_hours"] = u.get("mem_hours", 0.0)

            compute_by_agent, compute_basis = self._allocate_agentcore_compute(
                {n: d for n, d in agent_data.items() if d["cpu_hours"] or d["mem_hours"]},
                agentcore_service_spend,
            )

            agents: list[AgentCostAttribution] = []
            total_compute = 0.0
            for name, data in agent_data.items():
                inv = data["invocations"]
                tagged_cost = data.get("tagged_cost", 0.0)

                if tagged_cost > 0:
                    bedrock_cost = tagged_cost
                    cost_source = "tagged"
                else:
                    bedrock_cost = inv * cost_per_inv
                    cost_source = "proportional"

                compute_cost = compute_by_agent.get(name, 0.0)
                total_cost = compute_cost + bedrock_cost
                total_compute += compute_cost

                # $/invocation is published only when it can differ between agents. Under
                # the proportional arm above, bedrock_cost IS `inv * cost_per_inv`, so
                # dividing it back by inv returns cost_per_inv - the fleet blended rate,
                # identical for every row. See AgentCostAttribution.cost_per_invocation.
                # The remaining compute component is measured and real, but publishing
                # `fleet_rate + compute/inv` under a column header that reads as per-agent
                # unit economics invites exactly the comparison it cannot support.
                if inv <= 0:
                    unit_cost = None
                elif tagged_cost > 0:
                    unit_cost = round(total_cost / inv, 4)
                elif bedrock_cost == 0:
                    # No Bedrock component to contaminate it: this is measured compute
                    # divided by measured invocations, which is a genuine per-agent figure.
                    unit_cost = round(total_cost / inv, 4)
                else:
                    unit_cost = None

                agents.append(AgentCostAttribution(
                    agent_id=name,
                    agent_name=name,
                    bedrock_cost=round(bedrock_cost, 2),
                    compute_cost=round(compute_cost, 4),
                    total_cost=round(total_cost, 2),
                    invocations=inv,
                    cost_per_invocation=unit_cost,
                    cost_allocation_tag=tag_source_used if tagged_cost > 0 else None,
                ))

            agents.sort(key=lambda x: x.total_cost, reverse=True)

            note_parts = []
            if tagged_total > 0:
                note_parts.append(f"${tagged_total:.2f} attributed via {tag_source_used} tag")
            if total_inv > 0:
                untagged = total_bedrock - tagged_total
                if untagged > 0:
                    note_parts.append(f"${untagged:.2f} proportionally allocated ({total_inv} invocations, ${cost_per_inv:.4f}/inv)")
                    # The fleet blended rate above is a real number and this is the right
                    # place for it. What is NOT published is that same rate repeated into
                    # every row's cost_per_invocation as if it were a per-agent measurement.
                    # REPAIRED 2026-11-02. This string carried the amputated stump of a
                    # half-applied correction - "...Activating the Bedrock spend is not
                    # tag-bearing..." - and a hardcoded "(0 exist)" that measured 16 in
                    # us-east-1 on 2026-10-31. The blocker now comes from
                    # `_PRO_RATA_BLOCKER`, the single statement of it in this module, and
                    # carries NO count: the count belongs to
                    # /govern/agentcore/attribution-readiness, which measures it.
                    note_parts.append(
                        f"Per-agent $/invocation is not published for proportionally "
                        f"allocated rows: the Bedrock component is the fleet blended rate "
                        f"(${cost_per_inv:.4f}/inv) by construction, so it is identical for "
                        f"every agent and cannot be compared between them. "
                        f"{_PRO_RATA_BLOCKER}"
                    )
            else:
                note_parts.append("No AgentCore invocations in this period")
            compute_note = self._agentcore_compute_note(compute_by_agent, compute_basis)
            if compute_note:
                note_parts.append(compute_note)
            elif usage_unavailable:
                note_parts.append(
                    "AgentCore compute unavailable (CloudWatch AWS/Bedrock-AgentCore "
                    "CPU/Memory usage metrics unreachable) — compute cost shown as $0"
                )
            else:
                note_parts.append(
                    "No AgentCore vCPU-hour/GB-hour usage measured in this period, "
                    "so no compute cost is attributed"
                )
            note = ". ".join(note_parts) if note_parts else "No AgentCore invocations in this period."

            source = "cloudwatch+cost-explorer"
            if compute_basis == "rate-estimate":
                source += "+compute-rate-estimate"
            if tag_source_used:
                source += f"+{tag_source_used}"

            return AgentCostResponse(
                by_agent=agents,
                total_bedrock=round(total_bedrock, 2),
                total_compute=round(total_compute, 4),
                total=round(total_bedrock + total_compute, 2),
                period_start=start_str,
                period_end=end_str,
                # `True`, NOT `len(agents) > 0`. Reaching this line means the whole try
                # block completed: the CloudWatch and Cost Explorer reads both returned.
                # A genuine failure exits through the `except` arm below, which already
                # reports `live=False` with `source="unavailable-fallback"` -- so this
                # function always had a correct failure signal and was overwriting it with
                # a row count.
                #
                # WHAT THE CONFLATION COST, measured 2026-11-17. `total_bedrock` here is
                # `ce_future.result()`, the REAL Cost Explorer total -- not a sum over
                # rows. So on an estate with no tagged agents this returned a correct
                # figure and flagged itself not-live, and `_fetch_dashboard_summary`
                # treats a not-live agent read as FAILED and renders "NOT MEASURED: 1 of 7
                # dashboard reads failed ... nothing was read. Grant the named actions, or
                # check the region and credentials." Both calls were verified succeeding:
                # `ce:GetCostAndUsage` returned real spend and `cloudwatch:GetMetricData`
                # returned `StatusCode: Complete` with 0 datapoints. The card sent an
                # operator after an IAM problem that does not exist, and threw away a
                # measured total on the way.
                live=True,
                source=source,
                note=note,
                # NOT MEASURED ON THIS PATH, stated explicitly rather than defaulted.
                #
                # This route reads CloudWatch AgentCore metrics plus a Cost Explorer COMPUTE
                # figure. It never computes the Bedrock tagged/untagged split that
                # `_fetch_agent_costs` derives, so publishing `0.0` here claimed a measurement
                # that was never taken - and `0.0` is indistinguishable from "Cost Explorer
                # returned no Bedrock spend", which is a completely different fact.
                #
                # The fields are nullable as of 2026-11-30 precisely so this path can say
                # "unmeasured" instead of "zero". `live=True` above is still correct: the
                # reads this path DOES make succeeded.
                bedrock_total_measured=None,
                bedrock_untagged=None,
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("AgentCore costs unavailable: %s", e)
            return AgentCostResponse(
                by_agent=[],
                period_start=start.strftime("%Y-%m-%d"),
                period_end=end.strftime("%Y-%m-%d"),
                live=False,
                source="unavailable-fallback",
                note="CloudWatch AWS/Bedrock-AgentCore metrics not available.",
                # EXPLICIT, not left to the default. This path measures no Bedrock split, and
                # saying so in code is the difference between a deliberate absence and an
                # omission somebody will "fix" by computing a zero.
                bedrock_total_measured=None,
                bedrock_untagged=None,
            )

    def get_bedrock_usage_metrics(self, days: int = 7) -> BedrockUsageResponse:
        """Bedrock usage metrics from CloudWatch (invocations, tokens, latency)."""
        try:
            cw = aws_clients.client("cloudwatch", self.govern_region)
            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)

            resp = cw.list_metrics(Namespace="AWS/Bedrock", MetricName="Invocations")
            metrics_list = resp.get("Metrics", [])

            by_model: dict[str, BedrockUsageMetrics] = {}
            total_inv = 0
            total_in = 0
            total_out = 0

            for m in metrics_list:
                dims = m.get("Dimensions", [])
                model_id = next((d["Value"] for d in dims if d["Name"] == "ModelId"), None)
                if not model_id:
                    continue

                if model_id not in by_model:
                    by_model[model_id] = BedrockUsageMetrics(model_id=model_id)

                inv_resp = cw.get_metric_statistics(
                    Namespace="AWS/Bedrock",
                    MetricName="Invocations",
                    Dimensions=dims,
                    StartTime=start,
                    EndTime=end,
                    Period=86400 * days,
                    Statistics=["Sum"],
                )
                if inv_resp.get("Datapoints"):
                    val = int(inv_resp["Datapoints"][0].get("Sum", 0))
                    by_model[model_id].invocations += val
                    total_inv += val

            for metric_name, field, total_ref in [
                ("InputTokenCount", "input_tokens", "total_in"),
                ("OutputTokenCount", "output_tokens", "total_out"),
            ]:
                resp = cw.list_metrics(Namespace="AWS/Bedrock", MetricName=metric_name)
                for m in resp.get("Metrics", []):
                    dims = m.get("Dimensions", [])
                    model_id = next((d["Value"] for d in dims if d["Name"] == "ModelId"), None)
                    if not model_id or model_id not in by_model:
                        continue
                    stat_resp = cw.get_metric_statistics(
                        Namespace="AWS/Bedrock",
                        MetricName=metric_name,
                        Dimensions=dims,
                        StartTime=start,
                        EndTime=end,
                        Period=86400 * days,
                        Statistics=["Sum"],
                    )
                    if stat_resp.get("Datapoints"):
                        val = int(stat_resp["Datapoints"][0].get("Sum", 0))
                        setattr(by_model[model_id], field, val)
                        if field == "input_tokens":
                            total_in += val
                        else:
                            total_out += val

            models = sorted(by_model.values(), key=lambda x: x.invocations, reverse=True)
            return BedrockUsageResponse(
                by_model=models[:20],
                total_invocations=total_inv,
                total_input_tokens=total_in,
                total_output_tokens=total_out,
                window_days=days,
                live=True, source="cloudwatch",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Bedrock usage metrics unavailable: %s", e)
            return BedrockUsageResponse(
                by_model=[], window_days=days,
                live=False, source="unavailable-fallback",
                note="CloudWatch AWS/Bedrock metrics not available.",
            )

    def get_agent_forecast(self, lookback_days: int = 30, forecast_months: int = 3) -> AgentForecastResponse:
        """Cached wrapper around agent forecast fetch (5 min TTL)."""
        key = f"cost:agent-forecast:{self.govern_region}:{lookback_days}:{forecast_months}"
        result, cached_at = get_or_load(
            key, 300, lambda: self._fetch_agent_forecast(lookback_days, forecast_months),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_agent_forecast(self, lookback_days: int = 30, forecast_months: int = 3) -> AgentForecastResponse:
        """Per-agent cost forecast using historical CloudWatch metrics + trend extrapolation.

        Builds forecast by:
        1. Getting weekly invocation history from AWS/Bedrock-AgentCore (batch via get_metric_data)
        2. Computing week-over-week trend (linear regression)
        3. Extrapolating invocations forward by forecast_months
        4. Applying current cost-per-invocation to get predicted spend
        """
        end = datetime.now(timezone.utc)
        start = end - timedelta(days=lookback_days)
        start_str = start.strftime("%Y-%m-%d")
        end_str = end.strftime("%Y-%m-%d")

        try:
            cw = aws_clients.client("cloudwatch", self.govern_region)

            resp = cw.list_metrics(
                Namespace="AWS/Bedrock-AgentCore",
                MetricName="Invocations",
                Dimensions=[{"Name": "Operation", "Value": "InvokeAgentRuntime"}],
            )

            # Build batch query for weekly data
            metric_queries = []
            agent_id_map = {}
            for i, m in enumerate(resp.get("Metrics", [])):
                dims = {d["Name"]: d["Value"] for d in m.get("Dimensions", [])}
                name_dim = dims.get("Name", "")
                if not name_dim or "::" not in name_dim:
                    continue
                agent_name = name_dim.split("::")[0]
                query_id = f"m{i}"
                agent_id_map[query_id] = agent_name
                metric_queries.append({
                    "Id": query_id,
                    "MetricStat": {
                        "Metric": {
                            "Namespace": "AWS/Bedrock-AgentCore",
                            "MetricName": "Invocations",
                            "Dimensions": m.get("Dimensions", []),
                        },
                        "Period": 604800,  # Weekly
                        "Stat": "Sum",
                    },
                })

            agent_history: dict[str, list[dict]] = {}
            if metric_queries:
                for batch_start in range(0, len(metric_queries), 500):
                    batch = metric_queries[batch_start:batch_start + 500]
                    data_resp = cw.get_metric_data(
                        MetricDataQueries=batch,
                        StartTime=start,
                        EndTime=end,
                    )
                    for result in data_resp.get("MetricDataResults", []):
                        query_id = result["Id"]
                        agent_name = agent_id_map.get(query_id)
                        if not agent_name:
                            continue
                        timestamps = result.get("Timestamps", [])
                        values = result.get("Values", [])
                        if agent_name not in agent_history:
                            agent_history[agent_name] = []
                        for ts, val in sorted(zip(timestamps, values), key=lambda x: x[0]):
                            agent_history[agent_name].append({
                                "week": ts,
                                "invocations": int(val),
                            })

            cost_resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start_str, "End": end_str},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
            )
            total_bedrock = sum(
                float(p["Total"]["UnblendedCost"]["Amount"])
                for p in cost_resp.get("ResultsByTime", [])
            )

            total_inv = sum(sum(w["invocations"] for w in weeks) for weeks in agent_history.values())
            global_cost_per_inv = total_bedrock / total_inv if total_inv > 0 else 0

            forecasts: list[AgentForecast] = []
            total_historical = 0.0
            total_forecast = 0.0

            for agent_name, weeks in agent_history.items():
                hist_inv = sum(w["invocations"] for w in weeks)
                hist_cost = hist_inv * global_cost_per_inv
                total_historical += hist_cost

                if len(weeks) >= 2:
                    x = list(range(len(weeks)))
                    y = [w["invocations"] for w in weeks]
                    n = len(x)
                    sum_x = sum(x)
                    sum_y = sum(y)
                    sum_xy = sum(xi * yi for xi, yi in zip(x, y))
                    sum_x2 = sum(xi * xi for xi in x)
                    denom = n * sum_x2 - sum_x * sum_x
                    if denom != 0:
                        slope = (n * sum_xy - sum_x * sum_y) / denom
                        intercept = (sum_y - slope * sum_x) / n
                    else:
                        slope = 0
                        intercept = sum_y / n if n > 0 else 0

                    avg_weekly = sum_y / n if n > 0 else 0
                    trend_pct = (slope / avg_weekly * 100) if avg_weekly > 0 else 0
                    if trend_pct > 10:
                        trend = "growing"
                    elif trend_pct < -10:
                        trend = "declining"
                    else:
                        trend = "stable"
                else:
                    avg_weekly = weeks[0]["invocations"] if weeks else 0
                    slope = 0
                    intercept = avg_weekly
                    trend = "stable"
                    trend_pct = 0

                forecast_points: list[AgentForecastPoint] = []
                forecast_inv_total = 0
                forecast_cost_total = 0.0

                base_week = len(weeks)
                for month_offset in range(forecast_months):
                    month_start = (end + timedelta(days=month_offset * 30)).replace(day=1)
                    weeks_in_month = 4

                    month_inv = 0
                    for w in range(weeks_in_month):
                        week_idx = base_week + (month_offset * 4) + w
                        predicted = max(0, int(intercept + slope * week_idx))
                        month_inv += predicted

                    month_cost = month_inv * global_cost_per_inv
                    variance = 0.2 if trend == "stable" else 0.3

                    forecast_points.append(AgentForecastPoint(
                        month=month_start.strftime("%Y-%m-%d"),
                        predicted_invocations=month_inv,
                        predicted_cost=round(month_cost, 2),
                        confidence_low=round(month_cost * (1 - variance), 2),
                        confidence_high=round(month_cost * (1 + variance), 2),
                    ))
                    forecast_inv_total += month_inv
                    forecast_cost_total += month_cost

                total_forecast += forecast_cost_total

                forecasts.append(AgentForecast(
                    agent_id=agent_name,
                    agent_name=agent_name,
                    historical_invocations=hist_inv,
                    historical_cost=round(hist_cost, 2),
                    avg_cost_per_invocation=round(global_cost_per_inv, 4),
                    trend=trend,
                    trend_pct=round(trend_pct, 1),
                    forecast=forecast_points,
                    forecast_total_invocations=forecast_inv_total,
                    forecast_total_cost=round(forecast_cost_total, 2),
                ))

            forecasts.sort(key=lambda x: x.forecast_total_cost, reverse=True)

            return AgentForecastResponse(
                by_agent=forecasts,
                total_historical_cost=round(total_historical, 2),
                total_forecast_cost=round(total_forecast, 2),
                forecast_months=forecast_months,
                lookback_days=lookback_days,
                period_start=start_str,
                period_end=end_str,
                live=len(forecasts) > 0,
                source="cloudwatch+cost-explorer+linear-regression",
                note=f"Forecast based on {lookback_days}-day history, {total_inv} invocations, ${global_cost_per_inv:.4f}/inv avg." if forecasts else "No AgentCore history for forecasting.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Agent forecast unavailable: %s", e)
            return AgentForecastResponse(
                by_agent=[],
                forecast_months=forecast_months,
                lookback_days=lookback_days,
                period_start=start.strftime("%Y-%m-%d"),
                period_end=end.strftime("%Y-%m-%d"),
                live=False,
                source="unavailable-fallback",
                note="CloudWatch AWS/Bedrock-AgentCore metrics not available for forecasting.",
            )

    # ─── Cost Comparison Drivers ───

    def get_cost_comparison(self, base_months_ago: int = 1) -> CostComparisonResponse:
        """Get cost comparison drivers between current and previous period.

        Uses CE GetCostAndUsage with GroupBy to identify what drove cost changes.
        Compares current month-to-date vs same period last month (or base_months_ago).
        """
        cache_key = f"cost_comparison_{base_months_ago}"
        result, cached_at = get_or_load(
            cache_key,
            300,
            lambda: self._fetch_cost_comparison(base_months_ago),
            # Only a measured comparison is cached. _fetch_cost_comparison catches a CE
            # failure and returns live=False with an empty driver list; caching that
            # would pin the card to "no drivers" for the whole TTL even after CE
            # recovers, with no request able to refresh it. A measured empty result
            # (live=True, nothing changed) is still cached.
            should_cache=lambda r: r.live,
        )
        return result

    def _fetch_cost_comparison(self, base_months_ago: int = 1) -> CostComparisonResponse:
        try:
            today = datetime.now(timezone.utc).date()
            day_of_month = today.day

            # Comparison period: same day range in previous month
            comp_end = today
            comp_start = today.replace(day=1)

            # Base period: same day range N months ago
            base_end_month = (today.replace(day=1) - timedelta(days=base_months_ago * 28)).replace(day=1)
            base_start = base_end_month
            # Clamp the day to the base month's length — replace(day=day_of_month) would
            # raise ValueError on month-end days when the base month is shorter (e.g.
            # comparing the 31st against a 30-day or February base month).
            base_month_last_day = ((base_end_month.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)).day
            base_end = base_end_month.replace(day=min(day_of_month, base_month_last_day))

            base_start_str = base_start.strftime("%Y-%m-%d")
            base_end_str = (base_end + timedelta(days=1)).strftime("%Y-%m-%d")
            comp_start_str = comp_start.strftime("%Y-%m-%d")
            comp_end_str = (comp_end + timedelta(days=1)).strftime("%Y-%m-%d")

            drivers: list[CostComparisonDriver] = []
            # Full SERVICE-partition totals (every service, including unchanged ones) —
            # the base/comparison denominators must not be limited to the filtered
            # drivers below, or total_difference_pct is overstated.
            service_base_total = 0.0
            service_comp_total = 0.0

            # Fetch both periods grouped by SERVICE
            for group_dim in ["SERVICE", "REGION", "USAGE_TYPE"]:
                base_resp = self._ce().get_cost_and_usage(
                    TimePeriod={"Start": base_start_str, "End": base_end_str},
                    Granularity="MONTHLY",
                    Metrics=["UnblendedCost"],
                    GroupBy=[{"Type": "DIMENSION", "Key": group_dim}],
                )
                comp_resp = self._ce().get_cost_and_usage(
                    TimePeriod={"Start": comp_start_str, "End": comp_end_str},
                    Granularity="MONTHLY",
                    Metrics=["UnblendedCost"],
                    GroupBy=[{"Type": "DIMENSION", "Key": group_dim}],
                )

                base_by_key: dict[str, float] = {}
                comp_by_key: dict[str, float] = {}

                for period in base_resp.get("ResultsByTime", []):
                    for grp in period.get("Groups", []):
                        key = grp["Keys"][0]
                        amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                        base_by_key[key] = base_by_key.get(key, 0) + amt

                for period in comp_resp.get("ResultsByTime", []):
                    for grp in period.get("Groups", []):
                        key = grp["Keys"][0]
                        amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                        comp_by_key[key] = comp_by_key.get(key, 0) + amt

                # Capture the full partition totals before the abs(diff) driver filter.
                if group_dim == "SERVICE":
                    service_base_total = sum(base_by_key.values())
                    service_comp_total = sum(comp_by_key.values())

                all_keys = set(base_by_key.keys()) | set(comp_by_key.keys())
                for key in all_keys:
                    base_cost = base_by_key.get(key, 0)
                    comp_cost = comp_by_key.get(key, 0)
                    diff = comp_cost - base_cost
                    if abs(diff) < 0.01:
                        continue
                    pct_diff = (diff / base_cost * 100) if base_cost > 0 else (100 if comp_cost > 0 else 0)

                    drivers.append(CostComparisonDriver(
                        driver_type=group_dim,
                        driver_value=key,
                        base_cost=round(base_cost, 2),
                        comparison_cost=round(comp_cost, 2),
                        absolute_difference=round(diff, 2),
                        percentage_difference=round(pct_diff, 1),
                        contribution_pct=0,  # calculated below, against GROSS movement
                        # A line item that appeared or vanished is a different event from
                        # one that merely moved, and it is the pair of them that explains
                        # a change. Thresholded at a cent so rounding noise is not read as
                        # a service starting or stopping.
                        change_kind=(
                            "new" if base_cost < 0.01 and comp_cost >= 0.01
                            else "stopped" if comp_cost < 0.01 and base_cost >= 0.01
                            else "increase" if diff > 0
                            else "decrease"
                        ),
                    ))

            # Calculate totals and contribution percentages. Use the full SERVICE
            # partition totals (all services) as the base/comparison denominators so
            # unchanged services are included and contribution_pct is measured against
            # the true net change rather than the filtered-driver subtotal.
            base_total = service_base_total
            comp_total = service_comp_total
            total_diff = comp_total - base_total

            # Gross movement, computed over the SERVICE partition only. The drivers list
            # deliberately mixes SERVICE, REGION and USAGE_TYPE groupings of the SAME
            # dollars, so summing across all of them would trebly count every change.
            svc = [d for d in drivers if d.driver_type == "SERVICE"]
            gross_increase = sum(d.absolute_difference for d in svc if d.absolute_difference > 0)
            gross_decrease = sum(d.absolute_difference for d in svc if d.absolute_difference < 0)

            # Share of GROSS movement, not of the net change.
            #
            # Dividing by the net produced values over 100% - up to 1817% on this
            # account - whenever increases and decreases offset: a $672 mover in a month
            # whose NET change is $37 came out as "1817% of the change". Net is simply the
            # wrong denominator for a share. Gross movement is what the driver is a share
            # OF, and it also makes the offsetting visible instead of hiding it.
            # Contribution is computed WITHIN each driver_type partition.
            #
            # SERVICE, REGION and USAGE_TYPE are three groupings of the SAME dollars at
            # different granularities, so a share has to be of its own partition's gross.
            # Dividing every driver by the SERVICE gross left a REGION driver of $672 over
            # a service gross of $254 reading 264% - the same over-100% nonsense, just
            # with a different wrong denominator.
            by_type_gross: dict[str, float] = {}
            for d in drivers:
                by_type_gross[d.driver_type] = by_type_gross.get(d.driver_type, 0.0) + abs(d.absolute_difference)
            for d in drivers:
                g = by_type_gross.get(d.driver_type, 0.0)
                d.contribution_pct = round((abs(d.absolute_difference) / g) * 100, 1) if g > 0 else 0.0

            # Sort by absolute impact, but keep every `new` and `stopped` row ahead of
            # ordinary movers of the same size. Those two kinds are what explain a change
            # (something started, something else ended), and a flat top-50 by magnitude
            # was dropping them: the response reported stopped_count=2 while the truncated
            # list contained none of them, so a reader could not see what the count meant.
            _KIND_RANK = {"new": 0, "stopped": 0, "increase": 1, "decrease": 1}
            drivers.sort(key=lambda x: (_KIND_RANK.get(x.change_kind, 1), -abs(x.absolute_difference)))

            return CostComparisonResponse(
                drivers=drivers[:50],  # Top 50 drivers
                base_period_start=base_start_str,
                base_period_end=base_end.strftime("%Y-%m-%d"),
                comparison_period_start=comp_start_str,
                comparison_period_end=comp_end.strftime("%Y-%m-%d"),
                base_total=round(base_total, 2),
                comparison_total=round(comp_total, 2),
                total_difference=round(total_diff, 2),
                total_difference_pct=round((total_diff / base_total * 100) if base_total > 0 else 0, 1),
                gross_increase=round(gross_increase, 2),
                gross_decrease=round(gross_decrease, 2),
                # Counts cover the SERVICE partition in full, including rows the top-50
                # truncation drops, so they are the true totals rather than a count of
                # what happens to be listed. The note says so; without that a reader
                # comparing the count to the visible rows finds them inconsistent.
                increase_count=sum(1 for d in svc if d.change_kind == "increase"),
                decrease_count=sum(1 for d in svc if d.change_kind == "decrease"),
                new_count=sum(1 for d in svc if d.change_kind == "new"),
                stopped_count=sum(1 for d in svc if d.change_kind == "stopped"),
                live=True,
                source="cost-explorer",
                note=(
                    f"Comparing {comp_start_str} to {comp_end.strftime('%Y-%m-%d')} vs the same "
                    f"day range {base_months_ago} month(s) earlier, so the two periods cover an "
                    f"equal number of days. Counts describe every service-level change; the "
                    f"driver list is capped at 50 rows, newly-started and stopped items first. "
                    f"contribution_pct is a share of gross movement within each driver_type, "
                    f"not of the net change."
                ),
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost comparison unavailable: %s", e)
            today = datetime.now(timezone.utc).date()
            return CostComparisonResponse(
                drivers=[],
                base_period_start=today.strftime("%Y-%m-%d"),
                base_period_end=today.strftime("%Y-%m-%d"),
                comparison_period_start=today.strftime("%Y-%m-%d"),
                comparison_period_end=today.strftime("%Y-%m-%d"),
                live=False,
                source="unavailable-fallback",
                note="ce:GetCostAndUsage not available for cost comparison.",
            )

    # ─── Rightsizing Recommendations ───

    def get_rightsizing_recommendations(
        self, service: str = "AmazonEC2", lookback: str = "FOURTEEN_DAYS"
    ) -> RightsizingResponse:
        """Get rightsizing recommendations from Cost Explorer.

        Uses ce:GetRightsizingRecommendation to find under/overutilized instances.
        """
        cache_key = f"rightsizing_{service}_{lookback}"
        result, cached_at = get_or_load(
            cache_key,
            600,  # 10 min cache - recommendations don't change often
            lambda: self._fetch_rightsizing(service, lookback),
            # A CE failure returns live=False with no recommendations; without this
            # predicate that fallback was cached for the full 10 minutes, so one
            # transient error hid every recommendation until the TTL expired. A
            # measured "nothing to rightsize" (live=True, empty) still caches.
            should_cache=lambda r: r.live,
        )
        return result

    def _fetch_rightsizing(
        self, service: str = "AmazonEC2", lookback: str = "FOURTEEN_DAYS"
    ) -> RightsizingResponse:
        try:
            resp = self._ce().get_rightsizing_recommendation(
                Service=service,
                Configuration={
                    "RecommendationTarget": "SAME_INSTANCE_FAMILY",
                    "BenefitsConsidered": True,
                },
            )

            recommendations: list[RightsizingRecommendation] = []
            total_savings = 0.0

            for rec in resp.get("RightsizingRecommendations", []):
                current = rec.get("CurrentInstance", {})
                instance_id = current.get("ResourceId", "unknown")
                instance_type = current.get("InstanceType", "unknown")

                # Try to get instance name from tags
                instance_name = None
                for tag in current.get("Tags", []):
                    if tag.get("Key") == "Name":
                        instance_name = tag.get("Value")
                        break

                current_cost = float(current.get("MonthlyCost", "0") or "0")
                account_id = rec.get("AccountId", "unknown")
                rec_type = rec.get("RightsizingType", "Modify")
                finding = rec.get("FindingReasonCodes", [])
                finding_reason = finding[0] if finding else None

                target_obj = None
                modify_rec = rec.get("ModifyRecommendationDetail", {})
                target_options = modify_rec.get("TargetInstances", [])

                if target_options:
                    best = target_options[0]
                    est_savings = float(best.get("EstimatedMonthlySavings", "0") or "0")
                    est_cost = float(best.get("EstimatedMonthlyCost", "0") or "0")
                    target_obj = RightsizingTarget(
                        instance_type=best.get("InstanceType", "unknown"),
                        platform=best.get("PlatformDifferences", [None])[0] if best.get("PlatformDifferences") else None,
                        region=best.get("Region"),
                        estimated_monthly_cost=round(est_cost, 2),
                        estimated_monthly_savings=round(est_savings, 2),
                        estimated_savings_pct=round((est_savings / current_cost * 100) if current_cost > 0 else 0, 1),
                    )
                    total_savings += est_savings
                elif rec_type == "Terminate":
                    # Termination recommendation - full cost savings
                    target_obj = RightsizingTarget(
                        instance_type="terminate",
                        estimated_monthly_cost=0,
                        estimated_monthly_savings=round(current_cost, 2),
                        estimated_savings_pct=100,
                    )
                    total_savings += current_cost

                recommendations.append(RightsizingRecommendation(
                    account_id=account_id,
                    instance_id=instance_id,
                    instance_name=instance_name,
                    instance_type=instance_type,
                    recommendation_type=rec_type,
                    finding_reason=finding_reason,
                    current_monthly_cost=round(current_cost, 2),
                    target=target_obj,
                ))

            # Sort by potential savings
            recommendations.sort(
                key=lambda x: x.target.estimated_monthly_savings if x.target else 0,
                reverse=True,
            )

            return RightsizingResponse(
                recommendations=recommendations,
                total_recommendations=len(recommendations),
                total_estimated_savings=round(total_savings, 2),
                lookback_period=lookback,
                live=True,
                source="cost-explorer",
                note=f"{len(recommendations)} rightsizing recommendations found, ${total_savings:.2f}/mo potential savings." if recommendations else "No rightsizing recommendations - instances are right-sized.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Rightsizing recommendations unavailable: %s", e)
            return RightsizingResponse(
                recommendations=[],
                lookback_period=lookback,
                live=False,
                source="unavailable-fallback",
                note="ce:GetRightsizingRecommendation not available or no EC2 instances.",
            )

    # ─── Dashboard Summary (fast load) ───

    def get_dashboard_summary(self) -> FinOpsDashboardSummary:
        """Fast-loading dashboard summary - single parallel fetch of key metrics.

        Fetches MTD spend, budget health, and anomaly count in parallel for
        sub-second dashboard load. Detailed data loads lazily afterward.
        """
        key = f"dashboard_summary:{self.region}"
        result, cached_at = get_or_load(
            key, 120,  # 2 min TTL for dashboard
            lambda: self._fetch_dashboard_summary(),
            should_cache=lambda r: r.live,
        )
        # ttl_cache hands back the object it still holds, so assigning cached_at
        # would write through to the cache entry. model_copy swaps only this
        # top-level scalar, leaving the cache entry intact.
        return result.model_copy(
            update={"cached_at": datetime.fromtimestamp(cached_at, tz=timezone.utc).isoformat()}
        )

    def _fetch_dashboard_summary(self) -> FinOpsDashboardSummary:
        """Parallel fetch of dashboard summary metrics.

        HONESTY CONTRACT (fixed 2026-11-02). Every one of the seven sub-fetchers used to
        catch bare `Exception` and return 0.0/0, the futures loop substituted the same
        zeros on timeout, and the return then set `live=True` unconditionally with no note.
        So the ONE reachable answer when the account has no Cost Explorer grant at all was
        a complete, green, all-zero dashboard: $0 spend, 0 budgets, **0 budgets over
        100%** - a painted all-clear over a live budget breach. `should_cache=lambda r:
        r.live` then pinned exactly that answer for 120s.

        No path through this method yielded `live=False`, which is the same defect class as
        a gate that cannot fail. Now each sub-fetcher returns `None` for "the read failed"
        - distinct from a measured zero - the failures are collected by NAME, and
        `_dashboard_summary_liveness` turns that list into (live, note). The response model
        cannot yet express a per-section absence (its fields are non-Optional floats), so
        an unread section still serialises as 0 - but `live` is False and the note names
        the read, and `FinOps.tsx`'s `!live` arm renders the note INSTEAD of the tiles, so
        no zero reaches a reader under a Live badge. Making the per-section fields
        `Optional[float]` so a partial answer can em-dash per tile is the next step and
        needs `models/govern_cost.py`.
        """
        today = datetime.now(timezone.utc).date()
        mtd_start = today.replace(day=1)
        last_month_end = mtd_start - timedelta(days=1)
        last_month_start = last_month_end.replace(day=1)

        results = {}

        def fetch_mtd_spend():
            try:
                resp = self._ce().get_cost_and_usage(
                    TimePeriod={"Start": mtd_start.strftime("%Y-%m-%d"), "End": (today + timedelta(days=1)).strftime("%Y-%m-%d")},
                    Granularity="MONTHLY",
                    Metrics=["UnblendedCost"],
                )
                return sum(float(p["Total"]["UnblendedCost"]["Amount"]) for p in resp.get("ResultsByTime", []))
            except Exception as err:  # noqa: BLE001
                logger.warning("dashboard-summary: total MTD spend unavailable: %s", err)
                return None

        def fetch_last_month_spend():
            try:
                resp = self._ce().get_cost_and_usage(
                    TimePeriod={"Start": last_month_start.strftime("%Y-%m-%d"), "End": mtd_start.strftime("%Y-%m-%d")},
                    Granularity="MONTHLY",
                    Metrics=["UnblendedCost"],
                )
                return sum(float(p["Total"]["UnblendedCost"]["Amount"]) for p in resp.get("ResultsByTime", []))
            except Exception as err:  # noqa: BLE001
                logger.warning("dashboard-summary: last-month spend unavailable: %s", err)
                return None

        def fetch_ai_mtd():
            try:
                resp = self._ce().get_cost_and_usage(
                    TimePeriod={"Start": mtd_start.strftime("%Y-%m-%d"), "End": (today + timedelta(days=1)).strftime("%Y-%m-%d")},
                    Granularity="MONTHLY",
                    Metrics=["UnblendedCost"],
                    Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service", "Amazon SageMaker"]}},
                )
                return sum(float(p["Total"]["UnblendedCost"]["Amount"]) for p in resp.get("ResultsByTime", []))
            except Exception as err:  # noqa: BLE001
                logger.warning("dashboard-summary: AI MTD spend unavailable: %s", err)
                return None

        def fetch_ai_last_month():
            try:
                resp = self._ce().get_cost_and_usage(
                    TimePeriod={"Start": last_month_start.strftime("%Y-%m-%d"), "End": mtd_start.strftime("%Y-%m-%d")},
                    Granularity="MONTHLY",
                    Metrics=["UnblendedCost"],
                    Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service", "Amazon SageMaker"]}},
                )
                return sum(float(p["Total"]["UnblendedCost"]["Amount"]) for p in resp.get("ResultsByTime", []))
            except Exception as err:  # noqa: BLE001
                logger.warning("dashboard-summary: AI last-month spend unavailable: %s", err)
                return None

        def fetch_budgets():
            try:
                account_id = aws_clients.client("sts", self.region).get_caller_identity()["Account"]
                budgets_client = aws_clients.client("budgets", self.region)
                raw = budgets_client.describe_budgets(AccountId=account_id).get("Budgets", [])
                over_80 = 0
                over_100 = 0
                # A budget with no BudgetLimit cannot be assessed against one. The four
                # RI/Savings-Plans budget types carry a utilisation/coverage target
                # instead, so `BudgetLimit` is genuinely absent - see `_split_budget_rows`.
                # It used to be counted into `count` (rendered as "active budgets") while
                # being structurally unable to raise over_80/over_100, so a single
                # limitless budget read as one comfortably inside its limit.
                assessable, unassessable = _split_budget_rows(raw)
                for b in assessable:
                    limit = float(b.get("BudgetLimit", {}).get("Amount", 0) or 0)
                    actual = float(b.get("CalculatedSpend", {}).get("ActualSpend", {}).get("Amount", 0) or 0)
                    if limit > 0:
                        pct = (actual / limit) * 100
                        if pct >= 100:
                            over_100 += 1
                        elif pct >= 80:
                            over_80 += 1
                return {
                    "count": len(assessable), "over_80": over_80, "over_100": over_100,
                    "unassessable": len(unassessable),
                }
            except Exception as err:  # noqa: BLE001
                logger.warning("dashboard-summary: AWS Budgets unavailable: %s", err)
                return None

        def fetch_anomalies():
            try:
                anomaly_start = (today - timedelta(days=30)).strftime("%Y-%m-%d")
                resp = self._ce().get_anomalies(
                    DateInterval={"StartDate": anomaly_start, "EndDate": today.strftime("%Y-%m-%d")},
                    MaxResults=100,
                )
                return len(resp.get("Anomalies", []))
            except Exception as err:  # noqa: BLE001
                logger.warning("dashboard-summary: cost anomalies unavailable: %s", err)
                return None

        def fetch_agent_costs():
            try:
                agent_data = self._fetch_agentcore_costs(days=30)
                if agent_data.live:
                    return {"count": len(agent_data.by_agent), "total": agent_data.total}
                # An HONEST live=False from the agent-cost path is a failed read, not an
                # estate with no agents. Converting it to {0, 0.0} here is what let a
                # failure arrive as a measurement.
                return None
            except Exception as err:  # noqa: BLE001
                logger.warning("dashboard-summary: AgentCore costs unavailable: %s", err)
                return None

        # Run all fetches in parallel
        with ThreadPoolExecutor(max_workers=7) as executor:
            futures = {
                "mtd": executor.submit(fetch_mtd_spend),
                "last_month": executor.submit(fetch_last_month_spend),
                "ai_mtd": executor.submit(fetch_ai_mtd),
                "ai_last_month": executor.submit(fetch_ai_last_month),
                "budgets": executor.submit(fetch_budgets),
                "anomalies": executor.submit(fetch_anomalies),
                "agents": executor.submit(fetch_agent_costs),
            }
            for key, future in futures.items():
                try:
                    results[key] = future.result(timeout=10)
                except Exception as err:  # noqa: BLE001
                    # A timeout is a failed read too. It used to substitute the same zeros
                    # the except-arms did, so a saturated threadpool published an
                    # all-clear.
                    logger.warning("dashboard-summary: %s timed out or raised: %s", key, err)
                    results[key] = None

        failed = sorted(name for name, value in results.items() if value is None)
        live, note = _dashboard_summary_liveness(failed)

        mtd = results.get("mtd") or 0.0
        last_month = results.get("last_month") or 0.0
        budgets = results.get("budgets") or {}
        agents = results.get("agents") or {}

        # Calculate MoM change (pro-rated for partial month). Only derivable when BOTH
        # halves were measured: an unread last month used to make this 0.0, which renders
        # as "+0.0% MoM" - a measured-looking claim of a flat month.
        days_in_month = (mtd_start.replace(month=mtd_start.month % 12 + 1, day=1) - timedelta(days=1)).day
        day_of_month = today.day
        both_months_read = results.get("mtd") is not None and results.get("last_month") is not None
        if both_months_read and last_month > 0 and day_of_month > 0:
            projected_full_month = mtd * (days_in_month / day_of_month)
            mtd_change_pct = ((projected_full_month - last_month) / last_month) * 100
        else:
            mtd_change_pct = 0

        if budgets.get("unassessable"):
            note = " · ".join(filter(None, [
                note,
                f"{budgets['unassessable']} budget(s) carry no BudgetLimit (RI/Savings-Plans "
                f"utilisation and coverage budgets do not have one), so they are excluded "
                f"from the {budgets.get('count', 0)} counted here and from the over-80%/"
                f"over-100% counts rather than reported as being within a limit.",
            ]))

        return FinOpsDashboardSummary(
            total_mtd=round(mtd, 2),
            total_last_month=round(last_month, 2),
            mtd_change_pct=round(mtd_change_pct, 1),
            ai_mtd=round(results.get("ai_mtd") or 0.0, 2),
            ai_last_month=round(results.get("ai_last_month") or 0.0, 2),
            budget_count=budgets.get("count", 0),
            budgets_over_80_pct=budgets.get("over_80", 0),
            budgets_over_100_pct=budgets.get("over_100", 0),
            anomaly_count_30d=results.get("anomalies") or 0,
            agent_count=agents.get("count", 0),
            agent_total_cost_30d=round(agents.get("total", 0.0), 2),
            live=live,
            source="cost-explorer+budgets+agentcore" if live else "partial-read-failure",
            note=note,
        )

    # ─── Savings Plans Purchase Recommendations ───

    def get_savings_plans_recommendations(
        self, savings_plans_type: str = "COMPUTE_SP", term: str = "ONE_YEAR",
        payment_option: str = "NO_UPFRONT", lookback: str = "THIRTY_DAYS"
    ) -> SavingsPlansPurchaseResponse:
        """Get Savings Plans purchase recommendations from Cost Explorer (10 min cache)."""
        key = f"sp_recommendations:{savings_plans_type}:{term}:{payment_option}:{lookback}"
        result, cached_at = get_or_load(
            key, 600,  # 10 min TTL
            lambda: self._fetch_savings_plans_recommendations(savings_plans_type, term, payment_option, lookback),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_savings_plans_recommendations(
        self, savings_plans_type: str, term: str, payment_option: str, lookback: str
    ) -> SavingsPlansPurchaseResponse:
        """Fetch Savings Plans purchase recommendations from Cost Explorer."""
        try:
            resp = self._ce().get_savings_plans_purchase_recommendation(
                SavingsPlansType=savings_plans_type,
                TermInYears=term,
                PaymentOption=payment_option,
                LookbackPeriodInDays=lookback,
            )

            recommendations: list[SavingsPlansPurchaseRecommendation] = []
            total_savings = 0.0

            metadata = resp.get("Metadata", {})
            rec_details = resp.get("SavingsPlansPurchaseRecommendationDetails", [])

            for detail in rec_details:
                est_savings = float(detail.get("EstimatedMonthlySavingsAmount", 0) or 0)
                est_savings_pct = float(detail.get("EstimatedSavingsPercentage", 0) or 0)
                hourly = float(detail.get("HourlyCommitmentToPurchase", 0) or 0)
                upfront = float(detail.get("UpfrontCost", 0) or 0)
                on_demand = float(detail.get("CurrentAverageHourlyOnDemandSpend", 0) or 0) * 730  # ~monthly

                recommendations.append(SavingsPlansPurchaseRecommendation(
                    savings_plans_type=savings_plans_type,
                    term_in_years=term,
                    payment_option=payment_option,
                    hourly_commitment=round(hourly, 4),
                    estimated_monthly_savings=round(est_savings, 2),
                    estimated_savings_percentage=round(est_savings_pct, 1),
                    upfront_cost=round(upfront, 2),
                    on_demand_cost_equivalent=round(on_demand, 2),
                    current_on_demand_spend=round(
                        float(detail.get("CurrentAverageHourlyOnDemandSpend", 0) or 0) * 730, 2
                    ),
                ))
                total_savings += est_savings

            # Sort by savings potential
            recommendations.sort(key=lambda x: x.estimated_monthly_savings, reverse=True)

            return SavingsPlansPurchaseResponse(
                recommendations=recommendations,
                total_estimated_monthly_savings=round(total_savings, 2),
                lookback_period=lookback,
                live=True,
                source="cost-explorer",
                note=f"{len(recommendations)} Savings Plans recommendations found for {savings_plans_type}." if recommendations else "No Savings Plans recommendations - current usage may already be optimized.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Savings Plans recommendations unavailable: %s", e)
            return SavingsPlansPurchaseResponse(
                recommendations=[],
                lookback_period=lookback,
                live=False,
                source="unavailable-fallback",
                note="ce:GetSavingsPlansPurchaseRecommendation not available or no eligible usage.",
            )

    # ─── Savings Plans Utilization ───

    def get_savings_plans_utilization(self, months: int = 1) -> SavingsPlansUtilizationResponse:
        """Get Savings Plans utilization from Cost Explorer (5 min cache)."""
        key = f"sp_utilization:{self.region}:{months}"
        result, cached_at = get_or_load(
            key, 300,  # 5 min TTL
            lambda: self._fetch_savings_plans_utilization(months),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_savings_plans_utilization(self, months: int = 1) -> SavingsPlansUtilizationResponse:
        """Fetch Savings Plans utilization from Cost Explorer."""
        start, end = self._default_window(months)
        try:
            resp = self._ce().get_savings_plans_utilization(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
            )

            by_time: list[SavingsPlansUtilizationByTime] = []
            total_used = 0.0
            total_unused = 0.0
            total_savings = 0.0

            for period in resp.get("SavingsPlansUtilizationsByTime", []):
                time_period = period.get("TimePeriod", {}).get("Start", "")
                util = period.get("Utilization", {})
                amort = period.get("AmortizedCommitment", {})
                savings = period.get("Savings", {})

                used = float(amort.get("UsedCommitment", 0) or 0)
                unused = float(amort.get("TotalCommitment", 0) or 0) - used
                total_commit = float(amort.get("TotalCommitment", 0) or 0)
                util_pct = float(util.get("UtilizationPercentage", 0) or 0)
                net_savings = float(savings.get("NetSavings", 0) or 0)

                by_time.append(SavingsPlansUtilizationByTime(
                    time_period=time_period,
                    utilization_pct=round(util_pct, 1),
                    used_commitment=round(used, 2),
                    unused_commitment=round(unused, 2),
                    savings=round(net_savings, 2),
                    total_commitment=round(total_commit, 2),
                ))
                total_used += used
                total_unused += unused
                total_savings += net_savings

            # Calculate overall utilization
            overall_total = total_used + total_unused
            overall_util = (total_used / overall_total * 100) if overall_total > 0 else 0

            return SavingsPlansUtilizationResponse(
                by_time=by_time,
                overall_utilization_pct=round(overall_util, 1),
                total_used=round(total_used, 2),
                total_unused=round(total_unused, 2),
                total_savings=round(total_savings, 2),
                period_start=start,
                period_end=end,
                live=True,
                source="cost-explorer",
                note=f"Savings Plans utilization: {overall_util:.1f}% over {len(by_time)} month(s)." if by_time else "No Savings Plans utilization data - no active Savings Plans.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Savings Plans utilization unavailable: %s", e)
            return SavingsPlansUtilizationResponse(
                by_time=[],
                period_start=start,
                period_end=end,
                live=False,
                source="unavailable-fallback",
                note="ce:GetSavingsPlansUtilization not available or no Savings Plans active.",
            )

    # ─── RI Purchase Recommendations ───

    def get_ri_recommendations(
        self, service: str = "Amazon Elastic Compute Cloud - Compute",
        term: str = "ONE_YEAR", payment_option: str = "NO_UPFRONT",
        lookback: str = "THIRTY_DAYS"
    ) -> RIPurchaseResponse:
        """Get Reserved Instance purchase recommendations from Cost Explorer (10 min cache)."""
        key = f"ri_recommendations:{service}:{term}:{payment_option}:{lookback}"
        result, cached_at = get_or_load(
            key, 600,  # 10 min TTL
            lambda: self._fetch_ri_recommendations(service, term, payment_option, lookback),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_ri_recommendations(
        self, service: str, term: str, payment_option: str, lookback: str
    ) -> RIPurchaseResponse:
        """Fetch Reserved Instance purchase recommendations from Cost Explorer."""
        try:
            resp = self._ce().get_reservation_purchase_recommendation(
                Service=service,
                TermInYears=term,
                PaymentOption=payment_option,
                LookbackPeriodInDays=lookback,
            )

            recommendations: list[RIPurchaseRecommendation] = []
            total_savings = 0.0

            for rec in resp.get("Recommendations", []):
                for detail in rec.get("RecommendationDetails", []):
                    instance_details = detail.get("InstanceDetails", {})
                    ec2_details = instance_details.get("EC2InstanceDetails", {})
                    rds_details = instance_details.get("RDSInstanceDetails", {})

                    # Extract details based on service type
                    if ec2_details:
                        instance_type = ec2_details.get("InstanceType", "unknown")
                        region = ec2_details.get("Region", "unknown")
                        platform = ec2_details.get("Platform", "Linux/UNIX")
                        scope = "Region" if ec2_details.get("CurrentGeneration") else "Availability Zone"
                    elif rds_details:
                        instance_type = rds_details.get("InstanceType", "unknown")
                        region = rds_details.get("Region", "unknown")
                        platform = rds_details.get("DatabaseEngine", "unknown")
                        scope = "Region"
                    else:
                        instance_type = "unknown"
                        region = "unknown"
                        platform = "unknown"
                        scope = "Region"

                    qty = int(detail.get("RecommendedNumberOfInstancesToPurchase", "1") or "1")
                    upfront = float(detail.get("UpfrontCost", "0") or "0")
                    recurring = float(detail.get("RecurringStandardMonthlyCost", "0") or "0")
                    est_savings = float(detail.get("EstimatedMonthlySavingsAmount", "0") or "0")
                    est_savings_pct = float(detail.get("EstimatedMonthlySavingsPercentage", "0") or "0")
                    current_on_demand = float(detail.get("AverageNormalizedUnitsUsedPerHour", "0") or "0") * 730
                    avg_util = float(detail.get("AverageUtilization", "0") or "0")

                    recommendations.append(RIPurchaseRecommendation(
                        instance_type=instance_type,
                        region=region,
                        platform=platform,
                        scope=scope,
                        recommended_quantity=qty,
                        term_in_years=term,
                        payment_option=payment_option,
                        upfront_cost=round(upfront, 2),
                        recurring_monthly_cost=round(recurring, 2),
                        estimated_monthly_savings=round(est_savings, 2),
                        estimated_savings_percentage=round(est_savings_pct, 1),
                        current_monthly_on_demand=round(current_on_demand, 2),
                        average_utilization=round(avg_util, 1),
                    ))
                    total_savings += est_savings

            # Sort by savings potential
            recommendations.sort(key=lambda x: x.estimated_monthly_savings, reverse=True)

            return RIPurchaseResponse(
                recommendations=recommendations,
                total_estimated_monthly_savings=round(total_savings, 2),
                service=service,
                lookback_period=lookback,
                live=True,
                source="cost-explorer",
                note=f"{len(recommendations)} RI recommendations found, ${total_savings:.2f}/mo potential savings." if recommendations else "No RI recommendations - current usage may not benefit from RIs.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("RI recommendations unavailable: %s", e)
            return RIPurchaseResponse(
                recommendations=[],
                service=service,
                lookback_period=lookback,
                live=False,
                source="unavailable-fallback",
                note="ce:GetReservationPurchaseRecommendation not available or no eligible usage.",
            )

    # ─── Cost Categories ───

    def get_cost_categories(self) -> CostCategoriesResponse:
        """Get Cost Categories from Cost Explorer (10 min cache)."""
        key = f"cost_categories:{self.region}"
        result, cached_at = get_or_load(
            key, 600,  # 10 min TTL
            lambda: self._fetch_cost_categories(),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _fetch_cost_categories(self) -> CostCategoriesResponse:
        """Fetch Cost Categories from Cost Explorer."""
        today = datetime.now(timezone.utc).date()
        start = (today - timedelta(days=30)).isoformat()
        end = today.isoformat()

        try:
            # First, get the list of cost category names
            resp = self._ce().get_cost_categories(
                TimePeriod={"Start": start, "End": end},
            )

            category_names = resp.get("CostCategoryNames", [])
            categories: list[CostCategory] = []

            # For each category, try to get its definition
            for name in category_names:
                try:
                    desc_resp = self._ce().describe_cost_category_definition(
                        CostCategoryArn=f"arn:aws:ce:::{name}",  # This is a placeholder; real ARN needed
                    )
                    defn = desc_resp.get("CostCategory", {})
                    rules = defn.get("Rules", [])
                    values = defn.get("CostCategoryValues", [])
                    default_val = defn.get("DefaultValue")

                    categories.append(CostCategory(
                        name=name,
                        cost_category_arn=defn.get("CostCategoryArn"),
                        effective_start=defn.get("EffectiveStart"),
                        effective_end=defn.get("EffectiveEnd"),
                        rules_count=len(rules),
                        values=values,
                        default_value=default_val,
                    ))
                except (ClientError, BotoCoreError):
                    # If we can't get the definition, just add the name
                    categories.append(CostCategory(
                        name=name,
                        rules_count=0,
                        values=[],
                    ))

            return CostCategoriesResponse(
                categories=categories,
                total=len(categories),
                live=True,
                source="cost-explorer",
                note=f"{len(categories)} cost categories found." if categories else "No cost categories defined - create categories in the Billing console to organize costs.",
            )
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("Cost categories unavailable: %s", e)
            return CostCategoriesResponse(
                categories=[],
                live=False,
                source="unavailable-fallback",
                note="ce:GetCostCategories not available or no cost categories defined.",
            )

    # ══════════════════════════════════════════════════════════════════════════════════
    # CALLER ATTRIBUTION (TIER 3, DERIVED) -- added 2026-11-17
    # ══════════════════════════════════════════════════════════════════════════════════

    def get_caller_attribution(self, days: int = 30) -> CallerAttributionResponse:
        """Cached wrapper. 10 min TTL: the Logs Insights identity read is the expensive
        half and its answer does not move minute to minute."""
        key = f"cost:caller-attribution:{self.govern_region}:{days}"
        result, cached_at = get_or_load(
            key, 600, lambda: self._fetch_caller_attribution(days),
            should_cache=lambda r: r.live,
        )
        return _cost_cache_note(result, cached_at)

    def _model_name_for_log_id(self, model_id: str, catalog: Dict[str, str]) -> str:
        """Join the invocation log's `modelId` to Cost Explorer's model NAME.

        TWO KEY SPACES, AND THIS REPO HAS BEEN BITTEN BY EXACTLY THIS JOIN BEFORE.
        The log emits `anthropic.claude-sonnet-4-5-20250929-v1:0`; CE's USAGE_TYPE parses
        to `Claude Sonnet 4.5`. `govern_models`' catalog carries BOTH as `model_id` and
        `name`, so it is the join table rather than a string heuristic -- which is the
        difference between a join and a guess.

        An id the catalog does not claim returns UNCHANGED. It then fails to match any CE
        cost key, which routes its spend into `unapportionable_usd` where it is NAMED.
        Guessing a normalisation here would instead charge it to the wrong model.
        """
        if not model_id:
            # An invocation record with no modelId. Named rather than rendered as an empty
            # scope, so it cannot be mistaken for a model called "".
            return "(unknown model)"
        # The log's `modelId` is often a FULL INFERENCE-PROFILE ARN, which carries the
        # account id. Taking the last path segment is what keeps that out of
        # `tokens_by_model`, which is a published field.
        bare = model_id.split("/")[-1]
        for candidate in (bare, bare.split(":")[0]):
            if candidate in catalog:
                return catalog[candidate]

        # Cross-region inference prefixes are not in the catalog. `global` BELONGS IN THIS
        # SET and its absence was the second half of the 97%-unapportionable defect:
        # measured 2026-11-17, us-west-2's log reports
        # `arn:aws:bedrock:us-west-2:<account>:inference-profile/global.anthropic.claude-opus-5`
        # for 19,100 calls and 10.8M tokens -- the records behind $2,127 of spend. With only
        # {us, eu, apac} stripped, `global.anthropic.claude-opus-5` matched no catalog row
        # and no CE scope, so fixing the region read alone still attributed 3%.
        routing = {"us", "eu", "apac", "global", "us-gov"}
        stem = bare
        if "." in stem and stem.split(".", 1)[0] in routing:
            stem = stem.split(".", 1)[1]
        for candidate in (stem, stem.split(":")[0]):
            if candidate in catalog:
                return catalog[candidate]

        # LAST RESORT, AND IT IS A STRUCTURAL MATCH RATHER THAN A SIMILARITY GUESS.
        # Cost Explorer's dotted SKU and the log's profile id carry the SAME
        # `<vendor>.<family>-<tier>-<version>` stem; CE appends the billing marker
        # `-mantle` and the log prepends a routing prefix:
        #
        #     CE   USW2-anthropic.claude-opus-5-mantle-output-tokens-global-standard
        #     log  .../inference-profile/global.anthropic.claude-opus-5
        #
        # So the one canonicaliser already in this class defines the name space for both
        # sides, instead of a second parser inventing a parallel one. Re-attaching
        # `-mantle` is what lets `_model_from_usage_type` recognise the stem, and using
        # that function rather than reimplementing it is what guarantees the two sides
        # cannot drift apart. Versions stay DISTINCT through it: `claude-sonnet-5` and
        # `claude-sonnet-5-5` canonicalise to 'Claude Sonnet 5' and 'Claude Sonnet 5.5'.
        trimmed = re.sub(r"-\d{8}-v\d+(?::\d+)?$", "", stem)   # -20251001-v1:0
        trimmed = re.sub(r"-v\d+(?::\d+)?$", "", trimmed)      # -v1:0
        if re.match(r"^[a-z]+\.[a-z]+-[a-z]+-[0-9-]+$", trimmed):
            canonical = self._model_from_usage_type(f"{trimmed}-mantle-input-tokens")
            if canonical and canonical != f"{trimmed}-mantle-input-tokens":
                return canonical
        # Unrecognised: returned UNCHANGED, so it fails to match any CE scope and its spend
        # lands in `unapportionable_usd` where it is named. Guessing here would charge a
        # caller for the wrong model, which is worse than declining to charge it.
        return bare

    def _fetch_caller_attribution(self, days: int = 30) -> CallerAttributionResponse:
        """Apportion measured Bedrock cost across measured callers.

        THREE READS, each degrading independently:
          1. Cost Explorer by USAGE_TYPE -> per-model cost. The apportionment BASE.
          2. The Bedrock invocation log -> (identity, model, tokens, invocations).
          3. The model catalog -> the modelId/name join table.

        If (1) fails there is nothing to apportion and `live` is False. If (2) fails the
        same is true -- an apportionment with no denominator is not a figure. Neither is
        reported as a zero.
        """
        from core.caller_attribution import (
            MAP_MATCHED,
            MAP_UNMEASURED,
            TOKEN_BASIS_NOTE,
            CallerAttribution,
            apportion,
            classify_caller,
            derive_rules_from_profiles,
            classify_principal,
            resolve_principal_kind,
            reconcile,
            rollup_by_kind,
            rollup_kubernetes_by_workload,
            scope_label,
            shorten_identity,
        )

        end = datetime.utcnow()
        start = end - timedelta(days=days)
        start_str, end_str = start.strftime("%Y-%m-%d"), end.strftime("%Y-%m-%d")

        # ── 1. per-model-PER-REGION cost, the apportionment base ──
        #
        # GROUPED BY REGION AS WELL AS USAGE_TYPE, and the region is MEASURED rather than
        # parsed off the `USW2-`/`USE1-` prefix. Cost Explorer accepts two GroupBy
        # dimensions, so it states the region itself -- and the AWS billing prefixes are
        # not a safe mapping to guess from (`APS3` is `ap-south-1`, not `ap-southeast-3`).
        # See `scope_label` for the measurement that forced this: 96.8% of this account's
        # Bedrock spend is in a region the identity read was not looking at.
        cost_by_model: Dict[str, float] = {}
        spend_regions: Dict[str, float] = {}
        ce_ok = False
        try:
            resp = self._ce().get_cost_and_usage(
                TimePeriod={"Start": start_str, "End": end_str},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
                Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock", "Amazon Bedrock Service"]}},
                GroupBy=[
                    {"Type": "DIMENSION", "Key": "USAGE_TYPE"},
                    {"Type": "DIMENSION", "Key": "REGION"},
                ],
            )
            for period in resp.get("ResultsByTime", []):
                for grp in period.get("Groups", []):
                    keys = grp.get("Keys") or []
                    usage_type = keys[0] if keys else ""
                    # A CE group with no region (credits, some global line items) keeps an
                    # empty region rather than being dropped or assigned to a guess: it
                    # then matches no log-side scope and its money lands in
                    # `unapportionable_usd`, where it is NAMED. Dropping it is the
                    # $27,613-renders-as-$0 defect.
                    region = keys[1] if len(keys) > 1 else ""
                    if region in ("NoRegion", "global"):
                        region = ""
                    model = self._model_from_usage_type(usage_type)
                    amt = float(grp["Metrics"]["UnblendedCost"]["Amount"])
                    scope = scope_label(model, region)
                    cost_by_model[scope] = cost_by_model.get(scope, 0.0) + amt
                    if region:
                        spend_regions[region] = spend_regions.get(region, 0.0) + amt
            ce_ok = True
        except (ClientError, BotoCoreError, KeyError, ValueError) as e:
            logger.warning("caller-attribution: Cost Explorer unavailable: %s", e)

        # ── 2. the identity/token split, IN EVERY REGION THAT HAS SPEND ──
        #
        # Bounded by the customer's actual Bedrock footprint, not by a region list: a
        # region with no spend is not queried, so this costs one Logs Insights scan per
        # region that is actually billing. If Cost Explorer did not answer there is no
        # region list to drive it, and `govern_region` is the only honest fallback.
        target_regions = sorted(spend_regions) or [self.govern_region]
        callers_raw, identity_ok, is_floor, regions_read, regions_unread = (
            self._fetch_caller_token_split(start, end, target_regions)
        )

        # ── 3. the join table ──
        catalog: Dict[str, str] = {}
        try:
            from services.govern_models_service import GovernModelsService
            cat = GovernModelsService(region=self.govern_region).get_catalog()
            for m in getattr(cat, "models", []) or []:
                mid, name = getattr(m, "model_id", None), getattr(m, "name", None)
                if mid and name:
                    catalog[mid] = name
        except Exception as e:  # noqa: BLE001 - a missing join table must not sink the read
            logger.info("caller-attribution: catalog join table unavailable: %s", e)

        # ── the rule set: AVA's profile convention PLUS the customer's own rules ──
        #
        # `None` propagates from EITHER source: an unreadable rule source must reach
        # `classify_caller` as `None`, not as an empty rule list, or every caller reads as
        # unattributed when the truth is that attribution is UNKNOWN. See
        # `_ava_profile_names` for the seam where returning `[]` on failure made
        # `MAP_UNREADABLE` unreachable from this service altogether.
        #
        # AND IF EITHER SOURCE IS UNREADABLE, THE WHOLE SET IS UNKNOWN -- not partially
        # known. A caller that no derived rule claims might have been claimed by a stored
        # rule we could not read, and a caller a derived rule DOES claim might have been
        # overridden by one. Publishing the half we can see as though it were the whole
        # would be a partial answer wearing a complete one's confidence.
        profile_names = self._ava_profile_names()
        derived = None if profile_names is None else derive_rules_from_profiles(profile_names)
        stored, rule_store_note = self._load_caller_rules()
        rules = None if (derived is None or stored is None) else [*derived, *stored]

        callers: List[CallerAttribution] = []
        for identity, per_model in callers_raw.items():
            tokens_by_model: Dict[str, int] = {}
            invocations = 0
            # The log side is keyed (region, modelId) and must produce the SAME scope label
            # the CE side produced, or the join silently misses and the money all reads as
            # unapportionable -- which is exactly how the 97% figure arose.
            for (region, model_id), (tokens, calls) in per_model.items():
                name = self._model_name_for_log_id(model_id, catalog)
                scope = scope_label(name, region)
                tokens_by_model[scope] = tokens_by_model.get(scope, 0) + tokens
                invocations += calls
            # WHAT KIND of principal this is, inferred from the identity. Carries its own
            # basis because the kind is an inference while the cost and tokens beside it
            # are measurements -- see `classify_principal`.
            #
            # CLASSIFIED FIRST because the use-case mapping now depends on it: a kind whose
            # KIND_META says `claimable: False` cannot be claimed by a rule, and that check
            # lives inside classify_caller. The order was the other way round until
            # 2026-11-23, when the claimable flag was reported and enforced nowhere.
            # resolve_principal_kind, not classify_principal: an operator's DECLARED
            # kind outranks inference. Needed because inference cannot reach the two
            # cases that matter most -- an Isengard-style human session and a
            # hand-rolled IRSA role both look like nothing and would stay `unknown`,
            # which is neither claimable nor overridable.
            kind, kind_basis, kind_detail = resolve_principal_kind(identity, rules)
            uc, map_source, detail = classify_caller(identity, rules, kind)
            callers.append(CallerAttribution(
                identity=identity,
                tokens_by_model=tokens_by_model,
                invocations=invocations,
                use_case_id=uc,
                map_source=map_source,
                map_detail=detail,
                principal_kind=kind,
                kind_basis=kind_basis,
                kind_detail=kind_detail,
            ))

        callers, diag = apportion(callers, cost_by_model)
        balances, statement = reconcile(callers, cost_by_model, diag)

        rows = [
            CallerSpendRow(
                identity=shorten_identity(c.identity),
                invocations=c.invocations,
                tokens_total=c.tokens_total,
                tokens_by_model=c.tokens_by_model,
                cost_usd=c.cost_usd,
                use_case_id=c.use_case_id,
                map_source=c.map_source,
                map_detail=c.map_detail,
                tier=c.tier,
                principal_kind=c.principal_kind,
                kind_basis=c.kind_basis,
                kind_detail=c.kind_detail,
            )
            for c in callers
        ]
        rows.sort(key=lambda r: (r.cost_usd or 0.0), reverse=True)

        # COUNTED, never ORed, and `unknown` is kept apart from `unmapped`: a mapping we
        # could not read is not an unattributed caller.
        attributed = sum(1 for c in callers if c.map_source == MAP_MATCHED)
        unknown = sum(1 for c in callers if c.map_source in MAP_UNMEASURED)
        unmapped = len(callers) - attributed - unknown

        # `note` CARRIES ONLY WHAT NO OTHER FIELD CARRIES. It used to begin
        # `[TOKEN_BASIS_NOTE, statement]`, and both of those are already dedicated response
        # fields (`token_basis_note`, `reconcile_statement`) -- so a surface rendering all
        # three printed the same 60-word paragraph twice, which I found by driving the built
        # page rather than by reading the code. A duplicated caveat reads as two different
        # caveats and trains the operator to skip both.
        notes: List[str] = []
        if not ce_ok:
            notes.append("Cost Explorer did not answer, so there is no measured total to apportion.")
        if not identity_ok:
            notes.append(
                "The invocation-log identity read did not answer. Without it there is no "
                "denominator, so no caller share could be computed -- this is not a finding "
                "of zero spend per caller."
            )
        if rule_store_note:
            notes.append(rule_store_note)
        if rules is None:
            notes.append(
                "The inference-profile rule source could not be read, so every caller's use "
                "case is UNKNOWN rather than unattributed -- the costs below are measured, "
                "the mapping is not."
            )
        if is_floor:
            notes.append("The identity read hit its record ceiling, so these counts are a FLOOR.")
        if regions_unread:
            # COVERAGE, NOT A FAILED INPUT -- the distinction the enforcement service had to
            # learn. A region whose log group is missing or denied does not invalidate the
            # regions that WERE read; it bounds them, and the bound has to be named or a
            # partial answer reads as a complete one.
            notes.append(
                "Bedrock spend exists in "
                + ", ".join(sorted(regions_unread))
                + " but its invocation log could not be read there, so that region's spend "
                "cannot be attributed to a caller. Enable Bedrock invocation logging in that "
                "region, or grant logs:StartQuery there."
            )
        if diag["unapportionable_usd"] > 0:
            notes.append(
                f"${diag['unapportionable_usd']:,.2f} is charged to a model/region pair that "
                f"no invocation record matched, so no caller can be charged for it. It stays "
                f"in the total."
            )

        return CallerAttributionResponse(
            rows=rows,
            window_days=days,
            period_start=start_str,
            period_end=end_str,
            measured_usd=round(sum(cost_by_model.values()), 2),
            apportioned_usd=round(diag["apportioned_usd"], 2),
            unapportionable_usd=round(diag["unapportionable_usd"], 2),
            reconciles=balances,
            reconcile_statement=statement,
            attributed_count=attributed,
            unmapped_count=unmapped,
            unknown_count=unknown,
            total_is_floor=is_floor,
            by_kind=rollup_by_kind(callers),
            # A SUB-rollup of by_kind's `kubernetes` row, not a peer: it re-splits that
            # one row by namespace/service account, so it must not be summed alongside
            # by_kind or the Kubernetes spend counts twice. Empty when no Kubernetes
            # caller was seen, which is the common case on an estate without EKS.
            kubernetes_by_workload=rollup_kubernetes_by_workload(callers),
            regions_with_spend=sorted(spend_regions),
            regions_read=sorted(regions_read),
            regions_unread=sorted(regions_unread),
            token_basis_note=TOKEN_BASIS_NOTE,
            # `live` means BOTH READS SUCCEEDED, not "rows came out". An untagged estate
            # with many callers and no rules is a successful read of an unmapped fleet --
            # the conflation fixed in `_fetch_agent_costs` on the same day.
            live=ce_ok and identity_ok,
            source="cost-explorer+bedrock-invocation-logs",
            note=". ".join(n for n in notes if n) or None,
        )

    def _load_caller_rules(self):
        """-> (rules, note). `None` means the store could not be READ, never "no rules".

        A MISSING TABLE IS `[]`, NOT `None`. The rule table is created by Terraform and
        will not exist until that applies; a customer who never wrote a rule must see "no
        rules configured" rather than an estate-wide UNKNOWN. `caller_rule_store` draws
        that line, and this method only chooses the region and table name.

        The rules live in the CONTROL-PLANE table region (`settings.AWS_REGION`), not in
        `govern_region`. Reading a table from the governed-fleet region is the mistake that
        once returned `ResourceNotFoundException` on a Scan while a Bedrock read in the same
        request path succeeded.

        THE REGION FACT THAT USED TO BE HERE WAS WRONG; corrected 2026-12-01 along with the
        duplicate copy in `api/routes/govern_cost.py`. It claimed the two regions "differ on
        this deployment -- us-east-2 vs us-east-1 -- and every `fsi-control-plane-*` table is
        in the former". Measured: all 23 of those tables exist in BOTH regions with identical
        name sets, and the deployed task definition sets `AWS_REGION = us-east-1`. The text
        described local compose as if it were the deployment. The REGION CHOICE above is
        unchanged and still correct; only the justifying fact was false - and because the
        same table names exist in both regions, a wrong-region read would return the other
        region's rows rather than failing.
        """
        from core.caller_rule_store import load_rules
        from core.config import settings

        table = getattr(settings, "GOVERN_CALLER_RULES_TABLE_NAME", "")
        return load_rules(settings.AWS_REGION, table)

    def _ava_profile_names(self) -> Optional[List[str]]:
        """AVA's application-inference-profile names, for zero-config rule bootstrap.

        RETURNS `None` WHEN THE READ FAILED, and `[]` when it succeeded and there are no
        profiles. THOSE ARE DIFFERENT FACTS and this method used to collapse them.

        The collapse was found by mutation on 2026-11-17: `unknown = sum(... in
        MAP_UNMEASURED)` in `_fetch_caller_attribution` survived being replaced with
        `unknown = 0`, because no test could make it nonzero -- and no test could make it
        nonzero because this method returned `[]` on failure, so `classify_caller` never
        saw `rules is None` and `MAP_UNREADABLE` was unreachable from the service.

        `core/caller_attribution` goes to deliberate trouble to keep "we could not read the
        rules" apart from "we read them and nobody claimed this caller". Returning `[]`
        here threw that away at the seam and published a failed read as an unattributed
        estate -- the same shape as the DENIED tag read that was counted as an untagged
        agent in `use_case_scope`, which is the defect that vocabulary exists to prevent.
        """
        try:
            resp = aws_clients.client("bedrock", self.govern_region).list_inference_profiles(
                typeEquals="APPLICATION", maxResults=100
            )
            return [
                p.get("inferenceProfileName", "")
                for p in resp.get("inferenceProfileSummaries", []) or []
            ]
        except Exception as e:  # noqa: BLE001
            logger.info("caller-attribution: inference profiles unreadable: %s", e)
            return None

    def _fetch_caller_token_split(self, start, end, regions: Sequence[str]):
        """-> ({identity: {(region, model_id): (tokens, calls)}}, ok, is_floor, read, unread).

        Reads the Bedrock invocation log group IN EVERY SUPPLIED REGION with Logs Insights.
        This is the ONLY signal that works on an unmodified estate: it exists whenever
        invocation logging is on and it covers 100% of calls, unlike a gateway or a profile
        ARN.

        MULTI-REGION BECAUSE A SINGLE-REGION READ PUBLISHED A PLAUSIBLE WRONG ANSWER.
        Measured 2026-11-17: this read only `govern_region` (us-east-1) while 96.8% of the
        account's Bedrock spend was in us-west-2, where a 46 MB invocation log group held
        exactly the missing records. 97% of the money came back "unapportionable", with a
        note blaming absent logging. See `caller_attribution.scope_label`.

        `ok` IS TRUE IF ANY REGION ANSWERED, and the regions that did not are returned by
        NAME rather than folded into the boolean -- a partial read must be able to say which
        part. A total failure (no region answered) is `ok=False`, which is not a finding of
        zero spend per caller.

        COST SHAPE, measured 2026-11-17: 25,439 records scanned in ~25s in us-east-1. This
        is O(records scanned) PER REGION, so only regions with measured spend are queried,
        `CALLER_SPLIT_RECORD_LIMIT` bounds each one, and `is_floor` is returned when any
        region hits its bound -- a truncated read must say its counts are a floor rather
        than publish them as totals.
        """
        import time as _time

        group = "/aws/bedrock/model-invocations"
        limit = CALLER_SPLIT_RECORD_LIMIT
        query = (
            "fields identity.arn as who, modelId as model, "
            "coalesce(input.inputTokenCount,0) + coalesce(output.outputTokenCount,0) as toks "
            "| stats sum(toks) as tokens, count(*) as calls by who, model "
            f"| sort tokens desc | limit {limit}"
        )

        out: Dict[str, Dict[tuple, tuple]] = {}
        read: List[str] = []
        unread: List[str] = []
        is_floor = False

        for region in regions:
            try:
                logs = aws_clients.client("logs", region)
                started = logs.start_query(
                    logGroupName=group,
                    startTime=int(start.timestamp()),
                    endTime=int(end.timestamp()),
                    queryString=query,
                )
                qid = started["queryId"]
                deadline = _time.time() + 90
                res = None
                while _time.time() < deadline:
                    res = logs.get_query_results(queryId=qid)
                    if res.get("status") in ("Complete", "Failed", "Cancelled", "Timeout"):
                        break
                    _time.sleep(2)
                if not res or res.get("status") != "Complete":
                    logger.warning(
                        "caller-attribution: identity query in %s did not complete: %s",
                        region, (res or {}).get("status"),
                    )
                    unread.append(region)
                    continue

                rows = res.get("results") or []
                for row in rows:
                    f = {c["field"]: c["value"] for c in row}
                    who = f.get("who") or ""
                    model = f.get("model") or ""
                    try:
                        tokens = int(float(f.get("tokens") or 0))
                        calls = int(float(f.get("calls") or 0))
                    except (TypeError, ValueError):
                        continue
                    # Keyed (region, model): the same model in two regions is two separately
                    # priced line items, so pooling them would let one region's callers draw
                    # down another region's bill.
                    out.setdefault(who, {})[(region, model)] = (tokens, calls)
                read.append(region)
                if len(rows) >= limit:
                    is_floor = True
            except (ClientError, BotoCoreError, KeyError, ValueError) as e:
                logger.warning(
                    "caller-attribution: invocation-log identity read failed in %s: %s",
                    region, e,
                )
                unread.append(region)

        return out, bool(read), is_floor, read, unread

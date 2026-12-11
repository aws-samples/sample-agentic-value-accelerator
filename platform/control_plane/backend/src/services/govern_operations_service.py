"""Govern Operations service - live operations data from AWS + DynamoDB.

Provides fleet health monitoring, incident management, alerts, SLAs, on-call,
change tracking, metrics, and capacity monitoring.

Sources:
  - CloudWatch: Agent metrics, alarms, fleet health
  - Service Quotas: Capacity/quota usage
  - DynamoDB: Incidents, alert rules, SLAs, changes, on-call schedule
  - PagerDuty API: On-call (optional, with DynamoDB fallback)

Follows the Govern service pattern: lazy clients, TTL caching, graceful
degradation with live/source/note flags.
"""

from __future__ import annotations

import calendar
import math
import fnmatch
import json
import logging
import os
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Dict, List, NamedTuple, Optional, Tuple

import boto3
from boto3.dynamodb.conditions import Attr, Key
from botocore.exceptions import BotoCoreError, ClientError
from pydantic import BaseModel, Field, model_serializer

from core import safe_fetch
from core.safe_fetch import SafeFetchError
from core.security_utils import mask_account_id
from core.ttl_cache import get_or_load, invalidate, invalidate_prefix
# The scope anchor's shape lives in ONE place: `models/govern_operations.py:16` imports this
# very `UC_ID_RE` for `_coerce_scope_use_case_id`, the WRITE boundary. Importing it rather
# than re-spelling the pattern is what stops a read filter drifting into accepting ids that
# were never storable - or rejecting ids that were.
from core.use_case_scope import UC_ID_RE, normalize_uc_id, scope_item_attrs
from core import aws_clients
from core.agent_id import fleet_agent_id
from models.govern_operations import (
    # The change-status state machine, the statuses that demand a reason, and the error
    # raised when a transition is refused all live in the models module, NOT here. One
    # definition, shared by the writer below and by the PATCH route that turns the error
    # into a 409: two copies of a transition table is how a route and a service end up
    # disagreeing about which moves are legal.
    CHANGE_STATUS_TRANSITIONS,
    CHANGE_STATUSES_REQUIRING_REASON,
    ChangeTransitionError,
    ActiveAlertsResponse,
    AgentDetailResponse,
    AgentHealthMetrics,
    AgentHealthRecord,
    AgentHealthStatus,
    Alert,
    AlertRule,
    AlertRuleCreate,
    AlertRulesResponse,
    AlertSeverity,
    AlertSilence,
    AlertSilenceCreate,
    AlertState,
    CapacityAlertsResponse,
    CapacityQuotasResponse,
    ChangeRecord,
    ChangeRecordCreate,
    ChangesListResponse,
    ChangeStatus,
    ChangeStatusUpdate,
    CurrentOnCallResponse,
    EscalationPoliciesResponse,
    EscalationPolicy,
    FleetAgentsResponse,
    FleetStatusResponse,
    FleetStatusSummary,
    Incident,
    IncidentCreate,
    IncidentResponse,
    # IncidentSeverity was used by the severity filter in _fetch_incidents but never
    # imported, so GET /govern/operations/incidents?severity=... raised NameError -
    # which the surrounding `except ValueError` does not catch - and 500'd.
    IncidentSeverity,
    IncidentsListResponse,
    IncidentStatus,
    IncidentUpdate,
    MetricsSummaryResponse,
    MetricsTrend,
    MetricsTrendPoint,
    MetricsTrendsResponse,
    OnCallPerson,
    OnCallScheduleResponse,
    OnCallShift,
    OperationsMetricsSummary,
    PendingChangesResponse,
    QuotaAlert,
    QuotaUsage,
    SLABreach,
    SLABreachesResponse,
    SLACompliance,
    SLAComplianceReportResponse,
    SLADetailResponse,
    SLAErrorBudget,
    SLAErrorBudgetsResponse,
    SLAListResponse,
    SLAStatus,
    SLATarget,
    SLATargetCreate,
    SsmCommandHistoryResponse,
    SsmCommandRecord,
    SsmManagedInstance,
    SsmManagedInstancesResponse,
    SsmRunbookDoc,
    SsmRunbooksResponse,
    TimelineEvent,
    TimelineEventCreate,
)

logger = logging.getLogger(__name__)

# Cache TTLs
#
# A TTL SHORTER THAN ITS OWN FILL TIME IS NOT A CACHE. It is a guarantee that every caller
# pays the full cold read, because the entry has already expired by the time the next one
# asks. Measured 2026-10-27 against the live account:
#
#   operations/fleet/status   fill 66.6s   TTL was 60s   -> PERMANENTLY cold
#   operations/incidents      fill  0.7s   TTL    30s    -> fine
#   operations/alerts/active  fill  0.8s   TTL    30s    -> fine
#
# Only fleet was inverted, and it was the dominant cost on every page that reads it:
# /govern/operations/executive measured 69.9s and /govern/audit 44.0s, with the threadpool
# at 9/40 and queue_depth 0, so this was never contention. The pre-warmer could not rescue
# it either - it sweeps every 150s, and a 60s entry cannot be held hot on a 150s interval
# no matter how fast the sweep runs (see core/cache_prewarm.py, which documents that as a
# property of the interval rather than a race).
#
# "Fleet health changes frequently" was the original reason for 60s and it was reasonable in
# intent, but it cannot be honoured: a read that takes 66s cannot deliver 60-second-fresh
# data to anyone. Choosing 600s does not make the data staler than it already was - it makes
# the staleness HONEST and bounded, and it cuts the AWS fan-out this route costs by an order
# of magnitude. Raising a TTL REDUCES load; the thing that would have added pressure is
# lowering the pre-warm interval, which was deliberately rejected after a real
# ThrottlingException on this account.
#
# If you shorten this again, measure the fill first and keep TTL > fill with headroom.
_TTL_FLEET = 600  # 10x the measured 66.6s fill; see the note above before changing
_TTL_INCIDENTS = 30  # Incidents need quick updates
_TTL_ALERTS = 30  # Alerts are time-sensitive
_TTL_SLAS = 300  # SLAs computed periodically
_TTL_ONCALL = 300  # On-call changes less frequently
_TTL_CHANGES = 60  # Changes moderate frequency
_TTL_METRICS = 300  # Metrics computed periodically
_TTL_CAPACITY = 300  # Quotas change slowly
_TTL_SSM = 60  # SSM fleet/command state changes moderately
_TTL_SSM_DOCS = 300  # SSM document catalog changes slowly

# Bounds on the remediation-document catalogue walk (`_fetch_ssm_runbooks`). Both are
# needed and they bound different things: the item cap bounds the response SIZE, the
# wall-clock budget bounds the request DURATION. Amazon-owned Command/Automation documents
# number in the thousands on any account, so the cap always bites there; it is disclosed on
# the response as `truncated` rather than left for the reader to infer from `note` prose.
# 250 is the historical value and is kept so the cap change is not mixed into the
# disclosure change.
_SSM_DOC_CAP = 250
_SSM_DOC_BUDGET_S = 15.0

# How long a failed DynamoDB call keeps this service on its in-memory arm before the
# next call is allowed to re-probe the table. Both extremes are wrong, which is why
# there is a constant here at all:
#
#   0s (re-probe every request) turns one bad config into a latency storm. Against a
#   table that is genuinely absent or denied, every read and write pays a boto3 round
#   trip plus botocore's retries before failing, on the hot path, forever.
#
#   Infinity (the previous behaviour: a one-way latch, set False and never reset) means
#   a single throttle or network blip pins the whole process to the in-memory arm until
#   restart. That flag is shared by every partition on this table, so one failed SLA
#   write silently stopped incidents from persisting AND made the incidents endpoint
#   report the store as unreachable while it was healthy.
#
# 60s bounds the outage to roughly one cache TTL's worth of requests while capping the
# cost of a genuinely-absent table at about one failed call per minute.
_TABLE_RETRY_COOLDOWN_SECONDS = 60

# Which SLA metric types this system can and cannot measure, shared by every response that
# would otherwise have to invent a number. See _compute_sla_compliance for the archaeology.
#
# This used to say "SLA compliance is not measured anywhere in this system yet" for all four
# metric types at once, because that was true: every type returned None. ALL FOUR now measure
# for real (this comment read "Three of the four" until 2026-11-23, when availability was
# implemented), so a blanket statement would be false in every case rather than most of them.
# The per-target specifics live in _sla_unevaluated_reason; this constant is the shared
# summary appended after them.
_SLA_NO_MEASUREMENT_NOTE = (
    "All four metric types SLATarget declares are evaluatable in this system: `latency` "
    "from CloudWatch's per-runtime AWS/Bedrock-AgentCore Latency metric read at p99, "
    "`error_rate` from (UserErrors + SystemErrors) / Invocations at Sum, `throughput` from "
    "Invocations at Sum divided by the denominator target_unit names, and `availability` "
    "from (Invocations - SystemErrors) / Invocations at Sum - each over the target's own "
    "measurement window, for the runtimes the target names. Availability counts "
    "SERVER-side failures only: a caller sending malformed requests produces UserErrors, "
    "and counting those would let a broken client report a service outage. A target of any "
    "type whose window recorded no datapoints is reported as unevaluated rather than "
    "filled with a plausible value - and for both ratio types, zero invocations means the "
    "value is 0/0, undefined, rather than 0% errors or 100% available: a service nobody "
    "called has not met its SLA, it has not been tested against it."
)

# CloudWatch coordinates for the one SLA metric type that is measurable today.
#
# The dimension-set filter these are used with is load-bearing and is NOT a style choice:
# AWS/Bedrock-AgentCore publishes each runtime metric under TWO sets that both carry `Name`,
# the narrow `Name|Operation|Resource` (29 series measured) and a wider
# `ComputeType|Name|Operation|Resource` (16 series). Accepting both double-counts the same
# runtime - the exact bug fixed in govern_agentcore_service._fetch_agent_metrics. It matters
# less for a percentile than for a Sum (a duplicated series cannot move a max-of-p99), but it
# doubles the CloudWatch query cost and would silently become a real defect the moment this
# aggregation changes, so the narrow set is the only one queried here too.
_SLA_LATENCY_NAMESPACE = "AWS/Bedrock-AgentCore"
_SLA_LATENCY_METRIC = "Latency"
# p99 rather than Average: an SLA on a tail latency is a statement about the tail. CloudWatch
# computes this from the stored statistic set, so it is a real percentile over the window and
# not an average of averages.
_SLA_LATENCY_STAT = "p99"

# How close to a latency target counts as AT_RISK. 0.9 means "inside 10% of the target".
# Named rather than inlined because it is the one threshold in the latency verdict that is a
# policy choice rather than a measurement; the COMPLIANT/BREACHED boundary is just the target.
_SLA_LATENCY_AT_RISK_FRACTION = 0.9

# Units a latency target may be declared in, mapped to how many of them are in one
# millisecond - which is what CloudWatch's Latency metric is published in. Without this a
# target declared in seconds ("2s") would be compared against a p99 in milliseconds and
# every such SLA would read as breached by 1000x. An unrecognised unit is not guessed at:
# _compute_sla_compliance returns None and names the unit.
_SLA_LATENCY_UNITS_PER_MS = {
    "ms": 1.0,
    "millisecond": 1.0,
    "milliseconds": 1.0,
    "s": 0.001,
    "sec": 0.001,
    "secs": 0.001,
    "second": 0.001,
    "seconds": 0.001,
}

# CloudWatch coordinates for the count metrics `error_rate` and `throughput` are evaluated
# from. Same namespace and the same narrow dimension set as Latency above - the
# ComputeType-bearing duplicate must not be counted, and for a Sum (unlike a percentile) a
# duplicated series DOES move the answer: it doubles it. That is not hypothetical, it is the
# bug that reported 73/47 invocations/errors when the truth was 44/31.
_SLA_INVOCATIONS_METRIC = "Invocations"
# Both error families, because an SLA on "the error rate" means every failed invocation. The
# split matters elsewhere (every measured fleet failure to date is UserErrors, i.e.
# caller-side), but an error budget is spent by either kind.
_SLA_ERROR_METRICS = ("UserErrors", "SystemErrors")
_SLA_COUNT_STAT = "Sum"

# How close to an error-rate target counts as AT_RISK. Lower is better, so this reads the same
# way as the latency fraction: inside 10% of the ceiling.
_SLA_ERROR_RATE_AT_RISK_FRACTION = 0.9
# Throughput runs the other way - the target is a FLOOR, higher is better - so AT_RISK is a
# multiplier ABOVE it: within 10% of the floor from above.
_SLA_THROUGHPUT_AT_RISK_MULTIPLE = 1.1

# Units an error-rate target may be declared in. Deliberately percent-only and deliberately
# strict about the empty string: `error_rate` could plausibly be declared as a percentage
# (1.0 = 1%) or as a ratio (0.01 = 1%), and those differ by 100x in the direction that turns a
# breach into a pass. Guessing which one an operator meant is exactly the class of defect this
# evaluator exists to remove, so an unrecognised or absent unit is named, not assumed.
_SLA_ERROR_RATE_UNITS = {"%", "pct", "percent", "percentage"}

# Seconds in the denominator an operator may declare a throughput target against, so
# `Invocations` Sum over the window can be converted to the rate the target is written in.
# Without this a "100 per hour" target compared against a monthly invocation count would read
# as wildly compliant.
_SLA_THROUGHPUT_SECONDS_PER_UNIT = {
    "s": 1.0, "sec": 1.0, "secs": 1.0, "second": 1.0, "seconds": 1.0,
    "rps": 1.0, "per_second": 1.0, "per second": 1.0, "/s": 1.0,
    "min": 60.0, "mins": 60.0, "minute": 60.0, "minutes": 60.0,
    "rpm": 60.0, "per_minute": 60.0, "per minute": 60.0, "/min": 60.0,
    "h": 3600.0, "hr": 3600.0, "hour": 3600.0, "hours": 3600.0,
    "rph": 3600.0, "per_hour": 3600.0, "per hour": 3600.0, "/h": 3600.0,
    "d": 86400.0, "day": 86400.0, "days": 86400.0,
    "per_day": 86400.0, "per day": 86400.0, "/d": 86400.0,
}

# ── availability ──────────────────────────────────────────────────────────────
#
# SERVER-SIDE FAILURES ONLY, and the asymmetry with _SLA_ERROR_METRICS is the whole point.
# `error_rate` counts both families because an error budget is spent by any failed
# invocation. Availability is a statement about whether THE SERVICE was up, so a caller
# sending a malformed request (UserErrors, the 4xx-shaped family) must not count against
# it -- including UserErrors would let a customer's own bad client report an AVA outage.
# Measured on the demo fleet 2026-11-23: every recorded failure to date is UserErrors, so
# this distinction is the difference between a truthful 100% and a fabricated breach.
_SLA_AVAILABILITY_ERROR_METRIC = "SystemErrors"

# Percent-only, same reasoning as _SLA_ERROR_RATE_UNITS: 99.9 and 0.999 differ by 100x in
# the direction that turns a breach into a pass.
_SLA_AVAILABILITY_UNITS = {"%", "pct", "percent", "percentage"}

# AT_RISK when 90% of the ERROR BUDGET is spent -- not when the value is near the floor.
#
# WHY AVAILABILITY CANNOT REUSE _SLA_THROUGHPUT_AT_RISK_MULTIPLE. That helper marks AT_RISK
# below `target * multiple`, which for a 99.9% target is 109.89 -- above the 100% ceiling
# availability can never exceed. Every value, INCLUDING A PERFECT 100%, would read AT_RISK
# and COMPLIANT would be unreachable. Its budget formula is wrong here too:
# (100 - 99.9)/99.9 reports 0.1% remaining for a flawless window, when the honest answer is
# that none of the allowed unavailability has been spent, i.e. 100% remaining.
#
# So availability gets its own verdict on standard SLO terms: the budget is the allowed
# unavailability (100 - target), and what is spent is the observed unavailability
# (100 - current). This is the one place where reusing a sibling helper would have produced
# a surface that looks broken while every number in it is technically derived.
_SLA_AVAILABILITY_BUDGET_AT_RISK_FRACTION = 0.1

# Forward-progress guard on the Query paging loop in _query_read. With `Limit` set to the
# remaining ceiling on every page, a non-empty page always advances, so the item ceiling
# already bounds the page count; this only exists so a pathological empty-page-with-a-key
# response cannot spin. Hitting it is reported as a truncated read, never as a complete one.
_MAX_QUERY_PAGES = 50

# Ceiling for the scan-by-id lookups that have no usable sort key to address directly
# (`get_incident`: sk is "{created_at}#{id}", so the id alone cannot build a Key). Higher
# than the display ceilings because a miss here is not a smaller list - it is a 404 for a
# record that exists, and update/resolve both route through it.
_MAX_LOOKUP_SCAN = 5000


class _StoreRead(NamedTuple):
    """One DynamoDB partition read, keeping empty / truncated / failed distinguishable.

    `_query_items` answered all three with a bare `[]`, so every caller had to guess which
    had happened - and the guess they all made, `live = len(items) > 0`, picked wrong for
    two of the three. See _store_provenance.
    """

    items: List[dict]
    failed: bool = False
    truncated: bool = False

    @property
    def complete(self) -> bool:
        """True only when the whole partition was read, so a count of it is a real total."""
        return not self.failed and not self.truncated


def _to_ddb(value: Any) -> Any:
    """Convert Python types to DynamoDB-compatible types."""
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _to_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_to_ddb(v) for v in value]
    if isinstance(value, datetime):
        return value.isoformat()
    return value


def _from_ddb(value: Any) -> Any:
    """Convert DynamoDB types back to Python types."""
    if isinstance(value, Decimal):
        return float(value) if value % 1 else int(value)
    if isinstance(value, dict):
        return {k: _from_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_from_ddb(v) for v in value]
    return value


def _scope_attrs(scope_use_case_id: Optional[str]) -> Dict[str, str]:
    """Promote `scope_use_case_id` to a top-level item attribute, or contribute nothing.

    Every writer in this file stores the record as a JSON `data` blob and promotes only the
    id, because nothing needed to query by anything else. Scope is the second thing worth
    promoting: a scope filter has to be answerable by DynamoDB, and an attribute buried
    inside `data` can only be reached by reading and parsing the whole partition.

    SPARSE, and that is the contract rather than a stylistic preference:

      * `_to_ddb` passes None straight through, so `{"scope_use_case_id": None}` is
        serialised by boto3 as a DynamoDB NULL. A NULL is a stored value - it would make an
        unattributed incident look like an incident attributed to nothing in particular,
        which is a different claim.
      * Once a GSI is keyed on this attribute, a NULL or empty-string key value makes
        DynamoDB reject the ENTIRE PutItem with ValidationException. Nulling would therefore
        turn a plain incident-create into a 500 the day the index lands, for a reason that
        has nothing to do with incidents. Omission is the only shape that is correct both
        before and after the index exists.

    The value is already normalised and validated by the model's ScopeUseCaseId coercion, so
    there is no second regex here; the falsy guard exists to catch None and "", not to
    re-judge a well-formed id.

    DELEGATES to `core.use_case_scope.scope_item_attrs` since 2026-11-25, which is now the
    ONE definition of this rule. The body was duplicated here and in
    `evaluation_service._scope_attrs`, and the approval store and the use-case conditions
    store would have made it four. The name and the contract are unchanged - this is still
    the function the operations writers call and the one
    `tests/test_govern_operations_scope_attribution.py` pins - it just no longer carries its
    own copy of the sparse rule. The shared helper additionally normalises before promoting,
    which is a no-op for the already-coerced values this call site passes.
    """
    return scope_item_attrs(scope_use_case_id)


# =============================================================================
# READING by scope_use_case_id — THE FILTER IS LOCAL, AND THAT IS NOT A SHORTCUT
# =============================================================================
#
# `_scope_attrs` above has promoted this attribute to the top level of every incident, SLA
# target and change record written since 2026-11-23. Nothing read it. The three list
# endpoints below now accept `scope_use_case_id` and filter on it IN PYTHON, after the
# existing `_query_read`, and the reason it is not a `Query(IndexName=...)` is quoted
# verbatim from `infrastructure/modules/dynamodb/main.tf:10-47` — read it there before
# changing this:
#
#   "ROUTING: THESE ARE NOT THE TABLES THE BACKEND READS. Nothing shipped can reach
#    the three indexes below, and that is the first thing to know about them."
#   ...
#   "Two further scope indexes that Phase 0 called for exist NOWHERE, because their
#    tables are not declared in this module in any form: fsi-control-plane-govern-operations
#    (incidents, changes, SLAs) and fsi-control-plane-finops-spend."
#   ...
#   "a Phase 1 read that names one of these indexes against a live table ... gets
#    ValidationException 'The table does not have the specified index'. The scope resolver
#    classifies any such failure as outcome 4 (live=false, source="unavailable"), which is
#    the correct degradation and therefore a SILENT one: every scope lookup would report
#    attribution as permanently UNKNOWN while Terraform reports three healthy indexes."
#
# So `scope-use-case-index` DOES NOT EXIST on `fsi-control-plane-govern-operations`. Naming
# it here would not be a slow query, it would be a `ValidationException` that `_query_read`
# turns into `_StoreRead(failed=True)` and `_store_provenance` turns into
# live=False / source="memory" — i.e. every scoped read would report the store as
# unreachable, forever, for a reason no response field names. A local filter over a
# partition read that already happens is the only shape that is correct today, and it stays
# correct on the day the index lands.
#
# AND THE ATTRIBUTE IS SPARSE, which is what makes a filtered ZERO ambiguous. `_scope_attrs`
# omits the key entirely rather than writing "" or NULL, and there is no backfill: a row
# written before the field existed picks it up only the next time its own update path
# re-puts it. So "0 incidents for uc-X" means EITHER "nothing happened for uc-X" OR "rows
# happened and were never attributed to it", and the row cannot tell them apart. Same file,
# same preamble:
#
#   "Any count, rate or cost derived from one of these indexes must therefore be labelled
#    as a count of attributed rows and must publish the unattributed remainder beside it
#    ... Rendering '0 incidents' for an initiative that has sixteen is worse than rendering
#    nothing."
#
# That is why every filtered response carries `scope_filter` (ScopeFilterCoverage below):
# the matched count NEVER travels without the scanned / attributed / unattributed figures
# it is a fraction of.


#: Cache-key segment that carries the scope filter. The UNFILTERED key is left byte-for-byte
#: as it was, so the Operations hub and the aggregators that read these methods keep hitting
#: the same entries they always did; a filter appends `:scope:<uc-id>` to it. Appending
#: rather than interpolating a `'all'` placeholder is the whole point — an interpolated
#: placeholder would have rewritten every existing key.
_SCOPE_KEY_SEGMENT = "scope"


def scope_filter_id(value: Optional[str]) -> Optional[str]:
    """Normalise a `scope_use_case_id` READ FILTER, or raise ValueError.

    Three outcomes, deliberately the same three as `models/govern_operations.
    _coerce_scope_use_case_id` on the write path, so one malformed id behaves identically
    whether it is being stored or being filtered on:

      * None / blank   -> None, meaning NO FILTER. `?scope_use_case_id=` is a caller that
                          cleared the control, not a caller asking about the empty use case.
      * a `uc-` id     -> stripped and lowercased, so it compares equal to the stored value.
      * anything else  -> ValueError, which the route turns into a 422.

    THE LAST ARM IS THE WHOLE REASON THIS FUNCTION EXISTS. `normalize_uc_id` RETURNS None
    for a malformed value rather than raising, so `filter(normalize_uc_id(raw))` would turn
    a typo into "no filter" and serve the caller EVERY row under the impression they were
    looking at one initiative - or, filtered against a None that matches nothing, report a
    confident zero for a use case that was never named. "No such use case" and "no rows for
    this use case" are different answers and must not share a response shape.

    Not expressed as `Query(pattern=...)` on the routes, which would also 422: that would
    reject `UC-A1B2C3D4E5` and `" uc-a1b2c3d4e5 "`, both of which the WRITE boundary accepts
    and normalises. A read filter that is stricter than the writer cannot find the rows the
    writer stored.
    """
    if value is None:
        return None
    if isinstance(value, str) and not value.strip():
        return None
    normalised = normalize_uc_id(value)
    if normalised is None:
        raise ValueError(
            "scope_use_case_id must be a registered use case id matching "
            f"{UC_ID_RE.pattern}; got {value!r}"
        )
    return normalised


def _scope_row_matches(value: Any, scope_use_case_id: str) -> bool:
    """True only when the row CARRIES an attribution equal to `scope_use_case_id`.

    THE ABSENT CASE MUST NEVER MATCH, and it is the only interesting case here. An
    unattributed row has no `scope_use_case_id` at all - not "", not NULL, absent - so a
    predicate written as `row.scope_use_case_id in (None, scope)` or as a falsy-tolerant
    comparison would hand every unattributed incident in the table to whichever use case
    was asked about first. That is a fabricated join, and it is worse than the zero it
    replaces because it is unfalsifiable from the response.

    `normalize_uc_id` is applied to the ROW's value, not just the caller's: these come off
    a `data` JSON blob written by several generations of the writer, so a stored
    `"UC-A1B2C3D4E5"` must still join. It returns None for anything that is not a `uc-` id,
    including None itself, which is what makes the absent case fall out for free.
    """
    normalised = normalize_uc_id(value)
    return normalised is not None and normalised == scope_use_case_id


def _scope_coverage(
    scope_use_case_id: str, rows: List[Any], get_scope
) -> "ScopeFilterCoverage":
    """Count what the filter ran against, so the matched count arrives with its denominator.

    `rows` is the CANDIDATE set - everything that survived the endpoint's other filters
    (window, status, severity) and would have been returned had no scope been named. That is
    the honest denominator for the question actually asked: "of the rows this request would
    have shown you, how many are attributed at all, and how many to this initiative".
    """
    scanned = len(rows)
    attributed = sum(1 for row in rows if normalize_uc_id(get_scope(row)) is not None)
    matched = sum(1 for row in rows if _scope_row_matches(get_scope(row), scope_use_case_id))
    return ScopeFilterCoverage(
        scope_use_case_id=scope_use_case_id,
        matched=matched,
        scanned=scanned,
        attributed=attributed,
        unattributed=scanned - attributed,
    )


def _scope_filter_note(
    coverage: "ScopeFilterCoverage", subject: str, extra: Optional[str] = None
) -> Optional[str]:
    """The prose half of the coverage disclosure, or None when there is nothing to disclose.

    None when `unattributed == 0`: every candidate row said which initiative it belongs to,
    so the filtered count is exact and there is no caveat to make. A caveat that does not
    apply is its own kind of dishonesty - the same rule `_query_read`'s exact `truncated`
    flag and `_fetch_model_changes` are built on. `scope_filter` still publishes the
    figures in that case; it is the WARNING that is conditional, not the measurement.

    Otherwise the note is MANDATORY, and the zero case gets its own sentence because it is
    the one that reads as a finding when it is not one.
    """
    if coverage.unattributed == 0:
        return None

    if coverage.matched == 0:
        note = (
            f"NO {subject} are attributed to {coverage.scope_use_case_id}, and this 0 is NOT "
            f"a measured zero: of the {coverage.scanned} {subject} this request scanned, "
            f"{coverage.attributed} carry a use case attribution and {coverage.unattributed} "
            f"carry none at all. An unattributed row cannot say which initiative it belongs "
            f"to, so some of those {coverage.unattributed} may well belong to this one. Read "
            f"this as 'not attributed', never as 'did not happen'."
        )
    else:
        note = (
            f"{coverage.matched} of the {coverage.scanned} {subject} scanned are attributed "
            f"to {coverage.scope_use_case_id}. ATTRIBUTION IS INCOMPLETE: {coverage.attributed} "
            f"of {coverage.scanned} carry any use case attribution and {coverage.unattributed} "
            f"carry none, so {coverage.matched} is a FLOOR for this initiative rather than a "
            f"total."
        )
    return f"{note} {extra}" if extra else note


def _parse_datetime(value: Any) -> Optional[datetime]:
    """Parse datetime from various formats."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value
    if isinstance(value, str):
        for fmt in (
            "%Y-%m-%dT%H:%M:%S.%f%z",
            "%Y-%m-%dT%H:%M:%S%z",
            "%Y-%m-%dT%H:%M:%S.%f",
            "%Y-%m-%dT%H:%M:%S",
            "%Y-%m-%d %H:%M:%S",
            "%Y-%m-%d",
        ):
            try:
                return datetime.strptime(value[:26].rstrip("Z"), fmt.replace("%z", ""))
            except ValueError:
                continue
    return None


# =============================================================================
# Write-path result envelopes
#
# These carry the live/source/note triple back from the alert mutations, so a
# caller can tell "written to DynamoDB" from "held in a dict that dies on the next
# restart". They live here rather than in models/govern_operations.py only because
# that module is owned elsewhere in this change; moving them there later is a pure
# relocation (nothing but the import path changes).
#
# AlertAckResult/AlertSilenceResult SUBCLASS the models the existing routes already
# declare as response_model. That is deliberate: until those routes are widened,
# FastAPI serializes these down to Alert/AlertSilence and the endpoints keep
# working (the triple is simply dropped) instead of 500-ing on a shape mismatch
# mid-rollout.
# =============================================================================


class AlertAckResult(Alert):
    """An acknowledged alert, plus where the acknowledgement was actually stored.

    `live=True` here means one specific thing: the acknowledgement was durably
    written to the operations DynamoDB table. It is NOT a claim about the CloudWatch
    alarm, which is never modified - see acknowledge_alert().
    """

    live: bool = False
    source: str = Field("memory", description="dynamodb | memory | not-configured")
    note: Optional[str] = None


class AlertSilenceResult(AlertSilence):
    """A silence, plus where it was actually stored. `live=True` means persisted."""

    live: bool = False
    source: str = Field("memory", description="dynamodb | memory | not-configured")
    note: Optional[str] = None


class AlertSilencesResponse(BaseModel):
    """Stored alert silences with provenance."""

    silences: List[AlertSilence] = Field(default_factory=list)
    total: int = 0
    active_count: int = 0
    live: bool = False
    source: str = "dynamodb"
    note: Optional[str] = None


# =============================================================================
# Read-path scope-filter envelopes
#
# Same interim placement, and the same reason, as the write-path envelopes above:
# models/govern_operations.py is owned elsewhere in this change, so these SUBCLASS the
# response models the three routes already declare rather than widening them in place.
# Moving them there later is a pure relocation - nothing but the import path changes.
# =============================================================================


class ScopeFilterCoverage(BaseModel):
    """What a `scope_use_case_id` read filter actually ran against.

    EXISTS BECAUSE `matched` ALONE IS NOT PUBLISHABLE. `scope_use_case_id` is a SPARSE
    attribute with no backfill (see `_scope_attrs` and the preamble above it), so
    `matched == 0` has two causes that the rows themselves cannot distinguish: nothing
    happened for this initiative, or things happened and were never attributed to it. The
    first is a measurement; the second is a coverage gap wearing a measurement's clothes.

    So the four counts travel together, always:

        scanned      the candidate rows the filter ran over - everything that survived
                     this request's other filters (window / status / severity) and would
                     have been returned had no scope been named.
        attributed   of those, how many carry ANY use case attribution.
        unattributed scanned - attributed. The size of the blind spot.
        matched      of those, how many are attributed to THIS use case. Equals the
                     response's own `total` before pagination.

    `unattributed > 0` makes `matched` a FLOOR, and the response `note` says so in words.
    `unattributed == 0` makes it exact, and then there is no note - the numbers are still
    published here, because a reader must be able to establish exactness rather than
    infer it from the absence of a warning.

    WHY THERE IS NO `indeterminate` ARM, since the fleet equivalent has one.
    `govern_agentcore_service.ScopePartition` splits a FLEET three ways -
    attributed / unattributed / indeterminate - because an agent's attribution lives in its
    tags, and a tag read can be denied, throttled or never attempted, which is UNKNOWN
    rather than absent. A stored DynamoDB row has no such middle state: the attribute is on
    the item or it is not, and a read that could not establish it did not return the row at
    all. That failure is already reported one level up, by `_store_provenance`, as
    live=False / source="memory" - so an indeterminate count here would always be 0 and
    would imply a distinction this store cannot make.

    ONE THING THIS BLOCK DOES NOT CARRY, stated because it is a real limit: when the
    partition read was TRUNCATED (over `_query_read`'s ceiling), `scanned` is itself a
    floor. That caveat is not duplicated here - `_store_provenance` already puts it at the
    FRONT of the same `note` ("Showing the first N incidents - the store holds more, so
    this count is a floor rather than a total"), so the response is not silent about it, but
    a consumer reading only this block will not see it.
    """

    scope_use_case_id: str = Field(
        description="The normalised `uc-` id this response was filtered to."
    )
    matched: int = Field(
        0, description="Rows attributed to this use case. The filtered count."
    )
    scanned: int = Field(
        0,
        description=(
            "Candidate rows the filter ran over, i.e. what the response would have "
            "contained with no scope named. The denominator for the other three."
        ),
    )
    attributed: int = Field(
        0, description="Scanned rows carrying ANY use case attribution."
    )
    unattributed: int = Field(
        0,
        description=(
            "Scanned rows carrying NO use case attribution. While this is above 0, "
            "`matched` is a floor and not a total - an unattributed row may belong to "
            "this use case and cannot say so."
        ),
    )


class _ScopeFilteredResponse(BaseModel):
    """Mixin carrying `scope_filter`, and OMITTING it entirely when no filter was applied.

    The omission is the point, not tidiness. These three endpoints are read by the
    Operations hub, by `govern_fleet_service`, `govern_posture_score_service` and
    `govern_use_case_gate_service`, and the brief for this change is that an UNFILTERED
    request behaves exactly as it did before - same cache key, same counts, same response
    shape. A `"scope_filter": null` key would be additive and harmless in practice, but it
    would still be a shape change on a path nobody asked to change, so the serializer drops
    it and an unfiltered response stays byte-identical to the one that shipped.

    `mode="wrap"` runs AFTER the normal field serialization, so this pops a key from the
    finished dict rather than reimplementing the dump. The `data.get("scope_filter", False)
    is None` form distinguishes "present and None" from "not in the dict at all", which
    matters under `exclude_unset`/`exclude_none` where the key may already be gone.
    """

    scope_filter: Optional[ScopeFilterCoverage] = Field(
        default=None,
        description=(
            "Coverage of the `scope_use_case_id` filter. Present ONLY when the request "
            "named one. Never read `matched` without `scanned` / `unattributed`."
        ),
    )

    @model_serializer(mode="wrap")
    def _omit_absent_scope_filter(self, handler):
        data = handler(self)
        if isinstance(data, dict) and data.get("scope_filter", False) is None:
            data.pop("scope_filter", None)
        return data


class IncidentsListScopedResponse(_ScopeFilteredResponse, IncidentsListResponse):
    """`GET /govern/operations/incidents`, plus the scope-filter coverage block."""


class SLAListScopedResponse(_ScopeFilteredResponse, SLAListResponse):
    """`GET /govern/operations/sla`, plus the scope-filter coverage block."""


class ChangesListScopedResponse(_ScopeFilteredResponse, ChangesListResponse):
    """`GET /govern/operations/changes`, plus the scope-filter coverage block."""


class GovernOperationsService:
    """Service for Operations Hub data."""

    # DynamoDB partition keys
    PK_INCIDENT = "INCIDENT"
    PK_ALERT_RULE = "ALERT_RULE"
    PK_ALERT_SILENCE = "ALERT_SILENCE"
    PK_ALERT_ACK = "ALERT_ACK"
    PK_SLA = "SLA"
    PK_SLA_BREACH = "SLA_BREACH"
    PK_ONCALL = "ONCALL"
    PK_ONCALL_POLICY = "ONCALL_POLICY"
    PK_CHANGE = "CHANGE"

    def __init__(
        self,
        table_name: str,
        region: str = "us-east-1",
        govern_region: Optional[str] = None,
        pagerduty_api_key: Optional[str] = None,
    ):
        self.table_name = table_name
        self.region = region
        # Region where the governed fleet lives (SSM managed instances,
        # documents, and command history). Falls back to `region` when unset.
        self.govern_region = govern_region or region
        self.pagerduty_api_key = pagerduty_api_key or os.getenv("PAGERDUTY_API_KEY")

        # Lazy clients
        self._dynamodb = None
        self._table = None
        self._cloudwatch = None
        self._service_quotas = None
        self._bedrock_agent = None
        self._agentcore = None
        self._ssm_client = None

        # In-memory fallback when DynamoDB not configured
        self._mem_incidents: List[Incident] = []
        self._mem_alert_rules: List[AlertRule] = []
        self._mem_silences: List[AlertSilence] = []
        self._mem_slas: List[SLATarget] = []
        self._mem_breaches: List[SLABreach] = []
        self._mem_oncall_schedule: List[OnCallShift] = []
        self._mem_policies: List[EscalationPolicy] = []
        self._mem_changes: List[ChangeRecord] = []
        # Alarm-key -> acknowledgement record, used only when the table write failed.
        self._mem_alert_acks: Dict[str, dict] = {}
        # Tri-state health of the operations table: None=not tried, True=last call
        # succeeded, False=last call failed. Paired with _table_failed_at so False
        # decays after _TABLE_RETRY_COOLDOWN_SECONDS instead of latching for the
        # process lifetime.
        self._table_ok: Optional[bool] = None
        self._table_failed_at: Optional[float] = None
        # sla_id -> the specific reason its last evaluation came back unevaluated.
        #
        # Why this is on the instance rather than returned: _compute_sla_compliance's
        # signature is Optional[SLACompliance], and widening it to a tuple would break every
        # caller and the test that substitutes it. The precise cause is only knowable inside
        # the evaluator (no series matched vs. series matched but returned no datapoints vs.
        # CloudWatch refused the call), and the three read paths all need to publish it in
        # `note`. Bounded by the number of SLA targets, which _load_sla_targets caps at 100.
        # Read immediately after the write in the same call chain; a concurrent request
        # evaluating the same target computes the same reason, so a race is a no-op.
        self._sla_unevaluated_reasons: Dict[str, str] = {}
        # sla_id -> (sample_size, finest_resolvable_pct, precision_note|None) from the last
        # evaluation of a RATIO metric. Same side-channel idiom as the reasons above, and
        # for the same reason: the four evaluator arms share a (value, status, budget)
        # tuple contract, and widening it for a fact only two arms can produce would force
        # the other two to return padding.
        self._sla_precision: Dict[str, Tuple[int, float, Optional[str]]] = {}

    # =========================================================================
    # Lazy AWS Clients
    # =========================================================================

    def _ddb(self):
        if self._dynamodb is None:
            self._dynamodb = aws_clients.resource("dynamodb", self.region)
        return self._dynamodb

    def _get_table(self):
        if self._table is None and self.table_name:
            self._table = self._ddb().Table(self.table_name)
        return self._table

    # The four clients below talk to the GOVERNED fleet, not to the control plane, so they
    # belong in govern_region alongside _ssm(). They used to be built from self.region - the
    # region of the incidents TABLE - which is the same one-field-two-meanings bug fixed in
    # GovernComplianceService and GovernCostService. It failed silently rather than loudly:
    # list_agents against us-east-2 succeeds and returns the 1 agent that happens to live
    # there instead of us-east-1's 17 (7 Bedrock agents + 10 AgentCore runtimes, measured),
    # so the Operations Hub reported a 1-agent fleet under live=True, and every CloudWatch
    # health metric was read from a region with no datapoints and scored as healthy silence.
    def _cw(self):
        if self._cloudwatch is None:
            self._cloudwatch = aws_clients.client("cloudwatch", self.govern_region)
        return self._cloudwatch

    def _sq(self):
        if self._service_quotas is None:
            self._service_quotas = aws_clients.client("service-quotas", self.govern_region)
        return self._service_quotas

    def _bedrock_agent_client(self):
        if self._bedrock_agent is None:
            self._bedrock_agent = aws_clients.client("bedrock-agent", self.govern_region)
        return self._bedrock_agent

    def _agentcore_client(self):
        if self._agentcore is None:
            self._agentcore = aws_clients.client("bedrock-agentcore-control", self.govern_region)
        return self._agentcore

    def _ssm(self):
        # SSM managed instances / documents / commands live in the govern
        # region, which may differ from the control-plane region.
        if self._ssm_client is None:
            self._ssm_client = aws_clients.client("ssm", self.govern_region)
        return self._ssm_client

    # =========================================================================
    # DynamoDB Helpers
    # =========================================================================

    def _table_available(self) -> bool:
        """Whether a DynamoDB call should be attempted right now.

        False only for an unconfigured table, or for the cool-off window after a
        failure. Once _TABLE_RETRY_COOLDOWN_SECONDS has elapsed this returns True
        again so the next caller re-probes: a throttle, a brief network partition, or
        a table created after the process started all recover on their own instead of
        needing a restart. Uses monotonic time so an NTP step cannot extend or skip
        the cool-off.
        """
        if not self.table_name:
            return False
        if self._table_ok is not False:
            return True
        if self._table_failed_at is None:
            return True
        return (time.monotonic() - self._table_failed_at) >= _TABLE_RETRY_COOLDOWN_SECONDS

    def _mark_table_ok(self) -> None:
        """Record that the table answered - clears any pending cool-off."""
        self._table_ok = True
        self._table_failed_at = None

    def _mark_table_failed(self) -> None:
        """Record a failure and start the cool-off before the next probe."""
        self._table_ok = False
        self._table_failed_at = time.monotonic()

    def _put_item(self, item: dict) -> bool:
        """Put item to DynamoDB, returns True on success."""
        if not self._table_available():
            return False
        try:
            self._get_table().put_item(Item=_to_ddb(item))
            self._mark_table_ok()
            return True
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"DynamoDB put_item failed: {e}")
            self._mark_table_failed()
            return False

    def _query_read(
        self, pk: str, sk_prefix: Optional[str] = None, max_items: int = 1000
    ) -> _StoreRead:
        """Read a partition, paging until `max_items` or the partition is exhausted.

        DynamoDB's `Limit` is a cap on how much ONE Query request reads, not on the result
        set. A Query that hits it comes back with `LastEvaluatedKey` set and the rest of the
        partition simply absent. The previous single-shot version passed `Limit=limit` and
        dropped `LastEvaluatedKey` on the floor, so every caller that renders
        `total=len(items)` was publishing a page size as a total - the DynamoDB form of the
        capped-read bug fixed across the AWS reads this round. DynamoDB also cuts a page
        short at 1 MB regardless of `Limit`, so this could truncate well below the caller's
        own ceiling with nothing saying so.

        `max_items` is still honoured - these are display lists, and a ceiling on them is a
        deliberate bound rather than a defect. What changed is that reaching it now sets
        `truncated`, so the caller can say the number is a floor instead of asserting it as
        a total.

        Each page asks for one item MORE than the ceiling allows. That extra row is what
        makes `truncated` exact: without it, a partition holding exactly `max_items` rows
        comes back with a `LastEvaluatedKey` (DynamoDB sets one whenever it stopped on
        `Limit`, even when the next page would be empty) and would be reported as a floor
        when the count is in fact a complete total. A caveat that does not apply is its own
        kind of dishonesty, and an unfalsifiable one.
        """
        if not self._table_available():
            # Unconfigured, or inside the post-failure cool-off. Either way no call was made,
            # so this is not a fact about the partition. `failed` keeps it from being read as
            # an empty one; _store_provenance splits the two causes apart.
            return _StoreRead(items=[], failed=True)

        items: List[dict] = []
        start_key: Optional[dict] = None
        try:
            for _ in range(_MAX_QUERY_PAGES):
                kwargs: Dict[str, Any] = {
                    "KeyConditionExpression": Key("pk").eq(pk),
                    "ScanIndexForward": False,
                    # Never ask for more than the ceiling plus the one probe row: rows past
                    # it are read capacity paid for and then thrown away.
                    "Limit": max_items - len(items) + 1,
                }
                if sk_prefix:
                    kwargs["KeyConditionExpression"] &= Key("sk").begins_with(sk_prefix)
                if start_key:
                    kwargs["ExclusiveStartKey"] = start_key
                resp = self._get_table().query(**kwargs)
                items.extend(_from_ddb(item) for item in resp.get("Items", []))
                start_key = resp.get("LastEvaluatedKey")
                if not start_key or len(items) > max_items:
                    break
            self._mark_table_ok()
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"DynamoDB query failed: {e}")
            self._mark_table_failed()
            return _StoreRead(items=[], failed=True)

        # Two ways to be short of the partition: the probe row came back, or the page guard
        # ran out with a key still pending. Both mean the count below is a floor.
        truncated = len(items) > max_items or bool(start_key)
        if truncated:
            logger.info(
                "DynamoDB partition '%s' has more than the %d-row ceiling; count is a floor.",
                pk, max_items,
            )
        return _StoreRead(items=items[:max_items], truncated=truncated)

    def _query_items(self, pk: str, sk_prefix: Optional[str] = None, limit: int = 1000) -> List[dict]:
        """Rows only, for callers that neither publish a count nor report provenance.

        Prefer `_query_read` anywhere the row count or the store's reachability reaches the
        UI: this signature cannot say whether `[]` is an empty partition, a failed call, or
        a page cap, and the callers that tried to infer it from `len(items)` all got it
        wrong in the same way.
        """
        return self._query_read(pk, sk_prefix, max_items=limit).items

    def _store_provenance(
        self, read: _StoreRead, subject: str, unsaved: str
    ) -> Tuple[str, bool, Optional[str]]:
        """Report (source, live, note) for a store read without collapsing its four outcomes.

        This replaces `live = len(items) > 0`, which folded four states into two and named
        the wrong one for two of them. An empty-but-reachable table was badged live=False /
        source="memory" / note=None - byte-identical to a table that is missing, denied, or
        throttled - and nothing told the reader which had happened. Zero SLA breaches and
        zero pending changes are the DESIRABLE states, so the states most likely to be
        misreported were the healthy ones.

        It also quietly defeated the response cache: `get_or_load(..., should_cache=lambda
        r: r.live)` refuses to cache a live=False payload, so a measured zero re-issued its
        DynamoDB query on every single request for as long as the store stayed empty.

        A measured zero is measured data. `source` and `note` describe emptiness; `live`
        never does.

        The four outcomes, in the order they are tested:
          1. rows returned            -> live=True,  source="dynamodb" (floor note if capped)
          2. no table configured      -> live=False, source="not-configured"
          3. the read failed          -> live=False, source="memory", note names it
          4. read succeeded, 0 rows   -> live=True,  source="dynamodb", note says the zero
                                         is measured, not a failed lookup

        `subject` is the plural noun for the rows ("alert rules"); `unsaved` names what an
        in-memory fallback is holding onto ("Alert rules created now").
        """
        if read.items:
            note = None
            if read.truncated:
                note = (
                    f"Showing the first {len(read.items)} {subject} - the store holds more, "
                    "so this count is a floor rather than a total."
                )
            return "dynamodb", True, note

        # Before `read.failed`, because a missing table name is also why no call was made.
        if not self.table_name:
            return "not-configured", False, (
                "Operations store not configured - set GOVERN_OPERATIONS_TABLE_NAME. "
                f"{unsaved} are held in memory and lost on restart."
            )

        if read.failed:
            # Hedged on the CAUSE, and the hedge is real: _query_read collapses the boto3
            # error to a log line, so this arm genuinely cannot tell a missing table from a
            # denied one from a throttled one. NOT hedged on recovery - the table is
            # re-probed once the cool-off elapses, so a transient failure clears by itself.
            return "memory", False, (
                f"Operations store unreachable - the most recent DynamoDB call against "
                f"'{self.table_name}' in {self.region} failed (commonly: not provisioned in "
                "that region, access denied, or throttling; the error is not distinguished "
                f"here). Re-probed roughly every {_TABLE_RETRY_COOLDOWN_SECONDS}s, so a "
                f"transient failure clears without a restart. {unsaved} are held in memory "
                "and lost on restart."
            )

        return "dynamodb", True, (
            f"No {subject} recorded in the Operations store - a measured zero from a table "
            "that answered, not a failed lookup."
        )

    def _store_rows(
        self, read: _StoreRead, parse, mem: List[Any], subject: str, unsaved: str
    ) -> Tuple[List[Any], str, bool, Optional[str]]:
        """Rows plus provenance for a store-backed list read: (rows, source, live, note).

        Two things this does that no call site should be repeating by hand.

        First, it only substitutes the in-memory list when the read did NOT succeed. The
        obvious-looking `rows = parse(read.items) if read.items else mem.copy()` has a hole
        that the four arms open up: a table that answered with zero rows is live, so an
        unpersisted row sitting in `mem` would have been served under a Live badge - the
        exact defect `live = len(items) > 0` was fixed to remove, reintroduced from the
        other side.

        Second, when the read DID succeed it unions any unpersisted rows in rather than
        choosing between the two lists, following _load_silences and _load_alert_acks. A row
        reaches `mem` only when a `_put_item` failed, so it is real operator action that the
        table does not have. Dropping it the moment the table answers again would make an
        acknowledged breach reappear as new, or a just-created alert rule vanish, with
        nothing saying why. `live` stays True - the read WAS a measurement - and the note
        carries the caveat.
        """
        source, live, note = self._store_provenance(read, subject, unsaved)
        if not live:
            return mem.copy(), source, live, note

        rows: List[Any] = [parse(item) for item in read.items]
        known = {r.id for r in rows}
        unpersisted = [r for r in mem if r.id not in known]
        if unpersisted:
            rows = rows + unpersisted
            caveat = (
                f"{len(unpersisted)} of these {subject} were never written to "
                f"'{self.table_name}' and will be lost on restart."
            )
            note = f"{note} {caveat}" if note else caveat
        return rows, source, live, note

    def _get_item(self, pk: str, sk: str) -> Optional[dict]:
        """Get a single item from DynamoDB."""
        if not self._table_available():
            return None
        try:
            resp = self._get_table().get_item(Key={"pk": pk, "sk": sk})
            self._mark_table_ok()
            item = resp.get("Item")
            return _from_ddb(item) if item else None
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"DynamoDB get_item failed: {e}")
            self._mark_table_failed()
            return None

    def _update_item(self, pk: str, sk: str, updates: dict) -> bool:
        """Update item in DynamoDB, returns True on success."""
        if not self._table_available():
            return False
        try:
            update_expr_parts = []
            expr_values = {}
            expr_names = {}
            for i, (key, value) in enumerate(updates.items()):
                attr_name = f"#attr{i}"
                attr_value = f":val{i}"
                expr_names[attr_name] = key
                expr_values[attr_value] = _to_ddb(value)
                update_expr_parts.append(f"{attr_name} = {attr_value}")

            self._get_table().update_item(
                Key={"pk": pk, "sk": sk},
                UpdateExpression="SET " + ", ".join(update_expr_parts),
                ExpressionAttributeNames=expr_names,
                ExpressionAttributeValues=expr_values,
            )
            self._mark_table_ok()
            return True
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"DynamoDB update_item failed: {e}")
            self._mark_table_failed()
            return False

    def _invalidate_derived_metrics(self) -> None:
        """Drop the caches that are DERIVED from incidents / changes / SLA targets.

        Every write path in this file invalidated its own list cache and stopped there, so
        `ops:metrics:summary` and `ops:metrics:trends` kept serving pre-write numbers for
        their full 300s TTL. That is not a cosmetic lag: those two keys are where
        mttr_minutes, mttd_minutes, cfr_pct and sla_compliance_pct come from, so resolving an
        incident left the dashboard's MTTR tile reporting the value from BEFORE the
        resolution, next to an incident list that already showed it resolved - two numbers
        from the same service disagreeing, with a Live badge on both. create_sla was the only
        writer that got this right, which made the inconsistency look like a data problem
        rather than a caching one.

        Kept as one method rather than two calls at each site so a future derived cache is
        added in one place instead of being forgotten at five.
        """
        invalidate(f"ops:metrics:summary:{self.table_name}")
        # Prefix, not a single key: the trends cache is keyed per `days` window, so a write
        # can invalidate an unknown number of entries (7d, 30d, 90d, ...). Trends are built
        # from the same incident rows the summary uses.
        invalidate_prefix(f"ops:metrics:trends:{self.table_name}:")

    # =========================================================================
    # Fleet Health
    # =========================================================================

    def get_fleet_status(self) -> FleetStatusResponse:
        """Get aggregated fleet health status."""
        cache_key = f"ops:fleet:status:{self.govern_region}"
        result, cached_at = get_or_load(
            cache_key, _TTL_FLEET, self._fetch_fleet_status, should_cache=lambda r: r.live
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_fleet_status(self) -> FleetStatusResponse:
        """Fetch and aggregate fleet health from AWS APIs."""
        agents, live, source = self._fetch_all_agents_health()

        summary = FleetStatusSummary(
            total=len(agents),
            healthy=sum(1 for a in agents if a.status == AgentHealthStatus.HEALTHY),
            degraded=sum(1 for a in agents if a.status == AgentHealthStatus.DEGRADED),
            down=sum(1 for a in agents if a.status == AgentHealthStatus.DOWN),
            unknown=sum(1 for a in agents if a.status == AgentHealthStatus.UNKNOWN),
        )

        # pct_healthy / avg_health_score stay None unless fleet health was actually
        # measured. Two states have nothing to measure:
        #
        #   total == 0                -> no agents discovered, no denominator.
        #   unknown >= total          -> every discovered agent's health is UNKNOWN. This is
        #                                the CURRENT state: the CloudWatch health probe
        #                                finds no datapoints, so `healthy` is 0 and every
        #                                agent scores 0. The old code guarded only on
        #                                `total > 0`, so it published pct_healthy=0.0 and
        #                                avg_health_score=0.0 - a total outage on the worst
        #                                possible score - for a fleet nobody measured.
        #
        # Same rule _compute_metrics_summary applies to fleet_health_pct, which is this very
        # number. Keeping it in one place stops the snapshot and the derived metric
        # disagreeing about whether health was measured.
        measured = summary.total > 0 and summary.unknown < summary.total
        note: Optional[str] = None
        if measured:
            summary.pct_healthy = round((summary.healthy / summary.total) * 100, 1)
            summary.avg_health_score = round(sum(a.health_score for a in agents) / summary.total, 1)
        elif summary.total == 0:
            note = (
                "No agents were discovered, so pct_healthy and avg_health_score are null "
                "rather than 0 - there is no denominator to compute them over."
            )
        else:
            note = (
                f"All {summary.total} discovered agent(s) report UNKNOWN health, so "
                "pct_healthy and avg_health_score are null rather than 0: the agents exist "
                "but nothing measured their health. The CloudWatch health probe returns no "
                "datapoints for them."
            )

        return FleetStatusResponse(
            summary=summary,
            last_updated=datetime.utcnow(),
            live=live,
            source=source,
            note=note,
        )

    def get_fleet_agents(
        self, page: int = 1, page_size: int = 50, status_filter: Optional[str] = None
    ) -> FleetAgentsResponse:
        """Get paginated list of agents with health metrics."""
        cache_key = f"ops:fleet:agents:{self.govern_region}:{page}:{page_size}:{status_filter or 'all'}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_FLEET,
            lambda: self._fetch_fleet_agents(page, page_size, status_filter),
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_fleet_agents(
        self, page: int, page_size: int, status_filter: Optional[str]
    ) -> FleetAgentsResponse:
        agents, live, source = self._fetch_all_agents_health()

        # Filter by status if specified
        if status_filter:
            try:
                status = AgentHealthStatus(status_filter)
                agents = [a for a in agents if a.status == status]
            except ValueError:
                pass

        total = len(agents)
        start = (page - 1) * page_size
        end = start + page_size
        paginated = agents[start:end]

        return FleetAgentsResponse(
            agents=paginated,
            total=total,
            page=page,
            page_size=page_size,
            live=live,
            source=source,
        )

    def get_agent_detail(self, agent_id: str) -> Optional[AgentDetailResponse]:
        """Get detailed health information for a single agent."""
        agents, live, source = self._fetch_all_agents_health()

        agent = next((a for a in agents if a.agent_id == agent_id), None)
        if not agent:
            return None

        # Fetch related incidents and alerts
        incidents_resp = self._fetch_incidents(limit=10)
        recent_incident_ids = [
            inc.id
            for inc in incidents_resp.incidents
            if agent_id in inc.affected_agents
        ][:5]

        return AgentDetailResponse(
            agent=agent,
            recent_incidents=recent_incident_ids,
            recent_alerts=[],  # Would need to filter alerts by agent
            live=live,
            source=source,
        )

    def _fetch_all_agents_health(self) -> Tuple[List[AgentHealthRecord], bool, str]:
        """Fetch agents from all sources with health metrics."""
        agents: List[AgentHealthRecord] = []
        sources = []
        live = False

        # Fetch from Bedrock Agents
        try:
            client = self._bedrock_agent_client()
            paginator = client.get_paginator("list_agents")
            for page in paginator.paginate():
                for a in page.get("agentSummaries", []):
                    agent_id = a["agentId"]
                    metrics = self._get_agent_metrics(agent_id)
                    status = self._compute_health_status(metrics)
                    health_score = self._compute_health_score(metrics, status)

                    agents.append(
                        AgentHealthRecord(
                            agent_id=fleet_agent_id("bedrock-agent", agent_id),
                            agent_name=a.get("agentName", agent_id),
                            platform="bedrock-agent",
                            status=status,
                            health_score=health_score,
                            metrics=metrics,
                            # None, not "prod". This was a hardcoded literal on every
                            # agent - the exact fabrication removed from
                            # govern_fleet_service in the row 19 work, still live here.
                            # No AWS field or tag carries an agent's environment
                            # (surveyed across all 38 agents on both platforms), so it is
                            # declared on the registered use case and read from there.
                            environment=None,
                            region=self.govern_region,
                        )
                    )
            sources.append(f"{len([a for a in agents if a.platform == 'bedrock-agent'])} Bedrock")
            live = True
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"Bedrock Agents unavailable: {e}")
            sources.append("Bedrock unavailable")

        # Fetch from AgentCore
        try:
            client = self._agentcore_client()
            paginator = client.get_paginator("list_agent_runtimes")
            for page in paginator.paginate():
                for r in page.get("agentRuntimes", []):
                    agent_id = r["agentRuntimeId"]
                    metrics = self._get_agent_metrics(agent_id, namespace="AgentCore")
                    status = self._compute_health_status(metrics)
                    health_score = self._compute_health_score(metrics, status)

                    agents.append(
                        AgentHealthRecord(
                            agent_id=fleet_agent_id("agentcore-runtime", agent_id),
                            agent_name=r.get("agentRuntimeName", agent_id),
                            platform="agentcore",
                            status=status,
                            health_score=health_score,
                            metrics=metrics,
                            # None, not "prod". This was a hardcoded literal on every
                            # agent - the exact fabrication removed from
                            # govern_fleet_service in the row 19 work, still live here.
                            # No AWS field or tag carries an agent's environment
                            # (surveyed across all 38 agents on both platforms), so it is
                            # declared on the registered use case and read from there.
                            environment=None,
                            region=self.govern_region,
                        )
                    )
            ac_count = len([a for a in agents if a.platform == "agentcore"])
            sources.append(f"{ac_count} AgentCore")
            live = True
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"AgentCore unavailable: {e}")
            sources.append("AgentCore unavailable")

        source_note = " | ".join(sources) if sources else "No sources available"
        return agents, live, source_note

    def _get_agent_metrics(
        self, agent_id: str, namespace: str = "AWS/Bedrock"
    ) -> AgentHealthMetrics:
        """Get CloudWatch metrics for an agent."""
        try:
            end_time = datetime.utcnow()
            start_time = end_time - timedelta(hours=24)

            # Get latency p50
            resp = self._cw().get_metric_statistics(
                Namespace=namespace,
                MetricName="InvocationLatency",
                Dimensions=[{"Name": "AgentId", "Value": agent_id}],
                StartTime=start_time,
                EndTime=end_time,
                Period=86400,
                Statistics=["Average"],
                ExtendedStatistics=["p50", "p99"],
            )
            datapoints = resp.get("Datapoints", [])
            latency_p50 = 0.0
            # Was `latency_p99 = 0.0` plus a `.get("p99", latency_p50 * 2)` default below,
            # which fabricated a p99 by DOUBLING the p50 whenever CloudWatch returned a
            # datapoint with no p99 in it. Twice a median is not a 99th percentile — it is
            # an arbitrary multiple, and it fed straight into the DOWN/DEGRADED thresholds
            # in _compute_health_status, so an agent's health status could be decided by a
            # number nothing measured. None now, and the thresholds skip an absent p99.
            latency_p99: float | None = None
            if datapoints:
                dp = datapoints[0]
                latency_p50 = dp.get("ExtendedStatistics", {}).get("p50", dp.get("Average", 0))
                latency_p99 = dp.get("ExtendedStatistics", {}).get("p99")

            # Get invocation count and error rate
            resp_count = self._cw().get_metric_statistics(
                Namespace=namespace,
                MetricName="Invocations",
                Dimensions=[{"Name": "AgentId", "Value": agent_id}],
                StartTime=start_time,
                EndTime=end_time,
                Period=86400,
                Statistics=["Sum"],
            )
            invocations = int(
                resp_count.get("Datapoints", [{}])[0].get("Sum", 0)
                if resp_count.get("Datapoints")
                else 0
            )

            resp_errors = self._cw().get_metric_statistics(
                Namespace=namespace,
                MetricName="Errors",
                Dimensions=[{"Name": "AgentId", "Value": agent_id}],
                StartTime=start_time,
                EndTime=end_time,
                Period=86400,
                Statistics=["Sum"],
            )
            errors = int(
                resp_errors.get("Datapoints", [{}])[0].get("Sum", 0)
                if resp_errors.get("Datapoints")
                else 0
            )

            error_rate = (errors / invocations * 100) if invocations > 0 else 0.0
            success_rate = 100.0 - error_rate

            return AgentHealthMetrics(
                latency_p50_ms=latency_p50,
                latency_p99_ms=latency_p99,
                error_rate_pct=round(error_rate, 2),
                invocations_24h=invocations,
                success_rate_pct=round(success_rate, 2),
            )
        except (BotoCoreError, ClientError) as e:
            logger.debug(f"Could not get metrics for {agent_id}: {e}")
            return AgentHealthMetrics()

    def _compute_health_status(self, metrics: AgentHealthMetrics) -> AgentHealthStatus:
        """Compute health status from metrics."""
        if metrics.invocations_24h == 0:
            return AgentHealthStatus.UNKNOWN

        # latency_p99_ms is Optional now that an absent p99 is no longer fabricated from
        # the p50, and `None > 30000` raises in Python. An unmeasured p99 contributes
        # nothing to the verdict rather than silently passing as under-threshold.
        p99 = metrics.latency_p99_ms
        if metrics.error_rate_pct > 10 or (p99 is not None and p99 > 30000):
            return AgentHealthStatus.DOWN
        if metrics.error_rate_pct > 5 or (p99 is not None and p99 > 10000):
            return AgentHealthStatus.DEGRADED
        return AgentHealthStatus.HEALTHY

    def _compute_health_score(
        self, metrics: AgentHealthMetrics, status: AgentHealthStatus
    ) -> int:
        """Compute health score 0-100."""
        if status == AgentHealthStatus.UNKNOWN:
            return 50
        if status == AgentHealthStatus.DOWN:
            return max(0, 30 - int(metrics.error_rate_pct))
        if status == AgentHealthStatus.DEGRADED:
            return max(40, 70 - int(metrics.error_rate_pct * 2))

        # Healthy: base 80, adjust for error rate and latency
        score = 80
        score += min(10, int(metrics.success_rate_pct - 95))  # +10 for >95% success
        score += min(10, max(0, int((1000 - metrics.latency_p50_ms) / 100)))  # +10 for low latency
        return min(100, max(0, score))

    # =========================================================================
    # Incidents
    # =========================================================================

    def create_incident(
        self,
        req: IncidentCreate,
        created_by: Optional[str] = None,
        timestamp_source: Optional[str] = None,
    ) -> Incident:
        """Create a new incident, recording WHERE its detected_at came from.

        `detected_at` used to be stamped unconditionally with utcnow(), which made every
        derived duration a measurement of this API call rather than of the outage:
        ttd_minutes was structurally 0 (and so was never written at all), and ttr_minutes was
        the wall-clock gap between the POST and the PATCH. Neither is wrong to publish - a
        filing-to-resolution time is a real operational number - but publishing it as MTTR
        without saying which it is, is. Hence Incident.timestamp_source ("observed" /
        "asserted" / "stamped"; see that field for what each means).

        The TIER is decided by POST /incidents, which can see whether the request named an
        external detection source, and arrives here on `req.timestamp_source`. This method
        does not re-derive it - it only refuses the one combination that cannot be true:

          * no detected_at supplied  -> "stamped", unconditionally, whatever arrived. There is
            no onset to have observed or asserted, so a claim to either is false.
          * detected_at supplied but labelled "stamped" -> upgraded to "asserted", the weakest
            claim that is still accurate. A timestamp that WAS supplied was not self-stamped.

        `timestamp_source=` is an explicit override for in-process callers that have their own
        provenance (the intended one is an alarm-driven writer forwarding a
        StateUpdatedTimestamp) and therefore never pass through the route.
        """
        # pop() rather than reading req.detected_at / req.timestamp_source, because passing
        # either as a keyword alongside **req.model_dump() is a duplicate-keyword TypeError.
        # Defaulted so this still works against a payload shape that predates both fields.
        payload = req.model_dump()
        supplied_detected_at = payload.pop("detected_at", None)
        declared_source = payload.pop("timestamp_source", None)

        if supplied_detected_at is not None:
            detected_at = supplied_detected_at
            source = timestamp_source or declared_source or "asserted"
            if source == "stamped":
                source = "asserted"
        else:
            detected_at = datetime.utcnow()
            source = "stamped"

        incident = Incident(
            **payload,
            created_by=created_by,
            detected_at=detected_at,
            timestamp_source=source,
        )

        # ttd_minutes: (onset -> the moment we noticed). `created_at` is when this record was
        # filed, which is the moment we noticed, so the difference is a real detection
        # latency - but ONLY when the onset came from outside. With a stamped detected_at the
        # two are the same instant by construction, and writing the resulting ~0.0 would put
        # a green "0 minute detection time" on a quantity nobody measured. This is the first
        # writer this field has ever had; it stays None in the stamped case on purpose.
        if supplied_detected_at is not None:
            gap_minutes = (incident.created_at - detected_at).total_seconds() / 60
            # Floor at 0 rather than publishing a negative detection time. The model rejects a
            # future detected_at, so the only way here is sub-second skew between the
            # validator's `now` and the default_factory that stamped created_at microseconds
            # later; a real inversion cannot reach this line.
            incident.ttd_minutes = round(max(0.0, gap_minutes), 2)

        # Add initial timeline event
        incident.timeline.append(
            TimelineEvent(
                event_type="status_change",
                actor=created_by or "system",
                description=f"Incident created with status {incident.status.value}",
            )
        )

        # Store in DynamoDB
        item = {
            "pk": self.PK_INCIDENT,
            "sk": f"{incident.created_at.isoformat()}#{incident.id}",
            "id": incident.id,
            # Absent when the incident was not attributed - see _scope_attrs.
            **_scope_attrs(incident.scope_use_case_id),
            "data": json.dumps(incident.model_dump(mode="json")),
        }
        if not self._put_item(item):
            self._mem_incidents.insert(0, incident)

        invalidate_prefix(f"ops:incidents:{self.table_name}:")
        # incident_count_30d, mttr_minutes and mttd_minutes are all computed from the rows
        # this write just changed. See _invalidate_derived_metrics.
        self._invalidate_derived_metrics()
        return incident

    def get_incident(self, incident_id: str) -> Optional[IncidentResponse]:
        """Get a single incident by ID.

        A linear walk rather than a GetItem because the sort key is
        "{created_at}#{id}" and the id alone cannot build a Key. That makes the read
        ceiling load-bearing in a way the display lists' ceilings are not: a miss here is
        not a shorter list, it is a 404 for a record that exists, and update_incident /
        resolve_incident both route through this method. Hence _MAX_LOOKUP_SCAN rather than
        the 500 this used to pass, and a warning if even that is not enough - a silent None
        would look exactly like a deleted incident.
        """
        read = self._query_read(self.PK_INCIDENT, max_items=_MAX_LOOKUP_SCAN)
        for item in read.items:
            if item.get("id") == incident_id:
                incident = Incident.model_validate(json.loads(item["data"]))
                return IncidentResponse(incident=incident, live=True, source="dynamodb")

        # Fallback to memory
        incident = next((i for i in self._mem_incidents if i.id == incident_id), None)
        if incident:
            return IncidentResponse(incident=incident, live=False, source="memory")

        if read.truncated:
            logger.warning(
                "Incident %s not found within the first %d rows of the INCIDENT partition, "
                "which was truncated - reporting not-found for a record that may exist.",
                incident_id, _MAX_LOOKUP_SCAN,
            )
        return None

    def update_incident(
        self, incident_id: str, update: IncidentUpdate, updated_by: Optional[str] = None
    ) -> Optional[Incident]:
        """Update an existing incident."""
        resp = self.get_incident(incident_id)
        if not resp:
            return None

        incident = resp.incident
        update_data = update.model_dump(exclude_none=True)

        # Track status changes in timeline
        if "status" in update_data and update_data["status"] != incident.status:
            new_status = update_data["status"]
            incident.timeline.append(
                TimelineEvent(
                    event_type="status_change",
                    actor=updated_by or "system",
                    description=f"Status changed from {incident.status.value} to {new_status.value}",
                )
            )

            # Mark the resolution instant. A resolved_at supplied in the payload wins over
            # utcnow(): a condition can stop well before anyone gets round to filing the
            # update, and stamping the API-call time inflates every TTR by the paperwork
            # delay. update_data only carries the key when it was actually supplied
            # (exclude_none), so absence here really is absence.
            if new_status == IncidentStatus.RESOLVED:
                incident.resolved_at = update_data.get("resolved_at") or datetime.utcnow()

        # Apply updates
        for key, value in update_data.items():
            setattr(incident, key, value)
        incident.updated_at = datetime.utcnow()

        # TTR is derived, so it is recomputed AFTER the updates land rather than inside the
        # status branch above. Two bugs that ordering had: a resolved_at supplied alongside
        # status=resolved was overwritten into the record by the loop but the TTR had already
        # been computed from utcnow(), so the published duration disagreed with the two
        # timestamps beside it; and correcting a resolved_at on an already-resolved incident
        # (no status change, so the branch never ran) left the old TTR in place.
        if incident.resolved_at is not None:
            # detected_at is the onset when one was supplied and the filing time when it was
            # stamped - Incident.timestamp_source says which, so a consumer can tell an
            # outage duration from a ticket-open duration. created_at is the fallback only
            # for records written before detected_at existed.
            baseline = incident.detected_at or incident.created_at
            if incident.resolved_at >= baseline:
                incident.ttr_minutes = round(
                    (incident.resolved_at - baseline).total_seconds() / 60, 2
                )
            else:
                # A resolution that precedes the onset is not a fast fix, it is an
                # inconsistent pair. IncidentUpdate rejects this, so reaching it means the
                # record was written by something that bypassed the model; the write is still
                # accepted (refusing it would lose the operator's other edits) but TTR stays
                # unmeasured rather than going negative and dragging MTTR down with it.
                incident.ttr_minutes = None
                logger.warning(
                    "Incident %s has resolved_at %s before its baseline %s; leaving "
                    "ttr_minutes unmeasured rather than publishing a negative duration.",
                    incident.id, incident.resolved_at.isoformat(), baseline.isoformat(),
                )
                incident.timeline.append(
                    TimelineEvent(
                        event_type="note",
                        actor=updated_by or "system",
                        description=(
                            "Time-to-resolve left unmeasured: the recorded resolution time "
                            "precedes the recorded start of the condition."
                        ),
                    )
                )

        # Persist
        item = {
            "pk": self.PK_INCIDENT,
            "sk": f"{incident.created_at.isoformat()}#{incident.id}",
            "id": incident.id,
            # Carried forward, not just written on create: a PutItem REPLACES the item, so
            # omitting this on the update path would silently strip the attribution off any
            # incident that was edited after being scoped. This is also the only path that can
            # ADD attribution to a record filed before the field existed.
            **_scope_attrs(incident.scope_use_case_id),
            "data": json.dumps(incident.model_dump(mode="json")),
        }
        if not self._put_item(item):
            # Update in memory
            for i, mem_inc in enumerate(self._mem_incidents):
                if mem_inc.id == incident_id:
                    self._mem_incidents[i] = incident
                    break

        invalidate_prefix(f"ops:incidents:{self.table_name}:")
        # A resolution changes ttr_minutes, which IS mttr_minutes' only input. Without this
        # the MTTR tile served the pre-resolution mean for up to 300s beside an incident list
        # that already showed the incident closed.
        self._invalidate_derived_metrics()
        return incident

    def add_timeline_event(
        self, incident_id: str, event: TimelineEventCreate
    ) -> Optional[TimelineEvent]:
        """Add a timeline event to an incident."""
        resp = self.get_incident(incident_id)
        if not resp:
            return None

        incident = resp.incident
        timeline_event = TimelineEvent(**event.model_dump())
        incident.timeline.append(timeline_event)
        incident.updated_at = datetime.utcnow()

        # Persist
        item = {
            "pk": self.PK_INCIDENT,
            "sk": f"{incident.created_at.isoformat()}#{incident.id}",
            "id": incident.id,
            # Same replace-semantics reason as update_incident: appending a timeline event
            # rewrites the whole item, so the attribution has to be re-stated here too.
            **_scope_attrs(incident.scope_use_case_id),
            "data": json.dumps(incident.model_dump(mode="json")),
        }
        if not self._put_item(item):
            for i, mem_inc in enumerate(self._mem_incidents):
                if mem_inc.id == incident_id:
                    self._mem_incidents[i] = incident
                    break

        invalidate_prefix(f"ops:incidents:{self.table_name}:")
        # A timeline event does not move MTTR by itself, but it rewrites the incident row the
        # derived metrics are computed from, and the summary must never be able to describe a
        # version of a record that the incident list no longer serves.
        self._invalidate_derived_metrics()
        return timeline_event

    def list_incidents(
        self,
        status: Optional[str] = None,
        severity: Optional[str] = None,
        days: int = 30,
        limit: int = 50,
        page: int = 1,
        scope_use_case_id: Optional[str] = None,
    ) -> IncidentsListResponse:
        """List incidents with filters.

        `scope_use_case_id` narrows the list to incidents attributed to one registered use
        case, and makes the response an `IncidentsListScopedResponse` carrying
        `scope_filter`. A malformed id raises ValueError rather than matching nothing - see
        `scope_filter_id`.
        """
        scope = scope_filter_id(scope_use_case_id)
        cache_key = f"ops:incidents:{self.table_name}:{status or 'all'}:{severity or 'all'}:{days}:{limit}:{page}"
        if scope:
            # THE FILTER MUST BE IN THE KEY. These entries are keyed on the query, and
            # `should_cache=lambda r: r.live` means a filtered answer from a reachable table
            # IS cached - so a key that ignored this parameter would serve use case A's
            # incidents to a request for use case B for the whole 30s TTL, under a Live
            # badge, with a `scope_filter` block naming A. A cross-tenant read with its own
            # provenance attached. Appended rather than interpolated so the UNFILTERED key
            # above is unchanged and the hub keeps its existing entries.
            cache_key = f"{cache_key}:{_SCOPE_KEY_SEGMENT}:{scope}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_INCIDENTS,
            lambda: self._fetch_incidents(status, severity, days, limit, page, scope),
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_incidents(
        self,
        status: Optional[str] = None,
        severity: Optional[str] = None,
        days: int = 30,
        limit: int = 50,
        page: int = 1,
        scope_use_case_id: Optional[str] = None,
    ) -> IncidentsListResponse:
        """Fetch incidents from storage."""
        cutoff = datetime.utcnow() - timedelta(days=days)

        # Try DynamoDB. The four arms this used to spell out inline now live in
        # _store_provenance, which six other read paths in this file needed verbatim; the
        # archaeology for why `live = len(items) > 0` is wrong is recorded there. Folding
        # them together also picked up the truncation caveat this site never had: the read
        # is capped at 1000 rows and `total` below was published as an exact count.
        read = self._query_read(self.PK_INCIDENT, max_items=1000)
        incidents, source, live, store_note = self._store_rows(
            read,
            lambda item: Incident.model_validate(json.loads(item["data"])),
            self._mem_incidents,
            "incidents",
            "Incidents created now",
        )

        # Filter
        filtered = []
        for inc in incidents:
            if inc.created_at < cutoff:
                continue
            if status:
                try:
                    if inc.status != IncidentStatus(status):
                        continue
                except ValueError:
                    pass
            if severity:
                try:
                    if inc.severity != IncidentSeverity(severity):
                        continue
                except ValueError:
                    pass
            filtered.append(inc)

        # SCOPE FILTER, applied LAST of the local filters and over the PARSED MODEL.
        #
        # Last, because `scanned` below has to be the candidate set this request would
        # otherwise have returned - "of the incidents in your window, how many are
        # attributed at all" is the question a filtered zero raises, and a denominator that
        # included rows outside the window would not answer it. `candidates` keeps that set
        # alive for the window note further down, which must keep describing the
        # window/status/severity pass alone.
        #
        # Over the parsed model, not over the raw DynamoDB item's top-level attribute. The
        # two agree for every row the current writers produced (both come from the same
        # value), but `_store_rows` also unions in unpersisted rows from `_mem_incidents`,
        # which are models and have no item at all - filtering on the item attribute would
        # silently drop an operator's just-created incident from its own use case's list,
        # exactly when a failed `_put_item` means they most need to see it.
        candidates = filtered
        coverage: Optional[ScopeFilterCoverage] = None
        if scope_use_case_id:
            coverage = _scope_coverage(
                scope_use_case_id, candidates, lambda i: i.scope_use_case_id
            )
            filtered = [
                inc
                for inc in candidates
                if _scope_row_matches(inc.scope_use_case_id, scope_use_case_id)
            ]

        # Sort newest first
        filtered.sort(key=lambda x: x.created_at, reverse=True)

        # Calculate MTTR/MTTD.
        #
        # `is not None` on BOTH operands, not truthiness. `i.resolved_at and i.ttr_minutes`
        # silently dropped every incident whose measured ttr_minutes is 0.0 - a genuinely
        # instant resolution, which is exactly the datapoint an MTTR should be proudest of -
        # because 0.0 is falsy. It did not count as zero, it vanished from the denominator,
        # so a set of three incidents resolved in 0, 30 and 30 minutes reported MTTR=30
        # instead of 20. Measured-ness is `is not None` everywhere in this file for the same
        # reason.
        resolved = [
            i for i in filtered if i.resolved_at is not None and i.ttr_minutes is not None
        ]
        mttr = sum(i.ttr_minutes for i in resolved) / len(resolved) if resolved else None
        # MTTD stays None unless some incident actually carries a ttd_minutes. create_incident
        # now writes it whenever an external detected_at was supplied, and leaves it None when
        # the timestamp was stamped by this service - so an empty `detected` means "no onset
        # was ever observed", which is reported as not-measured rather than as 0.
        detected = [i for i in filtered if i.ttd_minutes is not None]
        mttd = (
            sum(i.ttd_minutes for i in detected) / len(detected) if detected else None
        )

        # Paginate
        total = len(filtered)
        start = (page - 1) * limit
        paginated = filtered[start : start + limit]

        # total=0 under live=True has two causes and the reader has to be able to tell them
        # apart: nothing is stored (already described by _store_provenance), or rows are
        # stored and the window/status/severity filters excluded all of them. The query is
        # unwindowed and unfiltered; everything above ran locally.
        #
        # `candidates`, not `filtered`: with a scope named, `filtered` can be empty because
        # of attribution rather than because of the window, and this sentence would then
        # claim a cause it did not measure. The scope note below owns that cause, and
        # unfiltered `candidates is filtered`, so this reads exactly as it always did.
        if live and incidents and not candidates:
            window = (
                f"{len(incidents)} incident(s) are stored but none matches the requested "
                f"window ({days}d) and filters, so the count of 0 is a real zero."
            )
            store_note = f"{store_note} {window}" if store_note else window

        if coverage is not None:
            scope_note = _scope_filter_note(coverage, "incidents")
            if scope_note:
                store_note = f"{store_note} {scope_note}" if store_note else scope_note

        fields: Dict[str, Any] = dict(
            incidents=paginated,
            total=total,
            page=page,
            page_size=limit,
            # `if mttr` was the same falsy-zero defect one line further on: a fleet whose
            # every incident resolved instantly has a measured MTTR of 0.0, and this reported
            # it as "not measured". _compute_metrics_summary already used `is not None` here,
            # so the two endpoints disagreed about the same quantity.
            mttr_minutes=round(mttr, 1) if mttr is not None else None,
            mttd_minutes=round(mttd, 1) if mttd is not None else None,
            live=live,
            source=source,
            note=store_note,
        )
        # The unfiltered path returns the SAME class it always returned, not a subclass with
        # an empty field. Byte-identical beats compatible.
        if coverage is None:
            return IncidentsListResponse(**fields)
        return IncidentsListScopedResponse(**fields, scope_filter=coverage)

    # =========================================================================
    # Alerts
    # =========================================================================

    def get_active_alerts(self) -> ActiveAlertsResponse:
        """Get active CloudWatch alarms."""
        cache_key = f"ops:alerts:active:{self.govern_region}"
        result, cached_at = get_or_load(
            cache_key, _TTL_ALERTS, self._fetch_active_alerts, should_cache=lambda r: r.live
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_active_alerts(self) -> ActiveAlertsResponse:
        """Fetch active alarms from CloudWatch, stamped with stored acknowledgements."""
        try:
            resp = self._cw().describe_alarms(StateValue="ALARM", MaxRecords=100)
            alarms = resp.get("MetricAlarms", [])

            # Get silences to check
            silences = self._get_active_silences()
            # Acknowledgements are AVA-side records (CloudWatch has no ack concept), so
            # they are read back from DynamoDB and stamped on. ack_note is not folded
            # into `live`: the alarm list itself is still measured from CloudWatch, and
            # flipping it to live=False because a secondary store is down would badge
            # real alarms as mock. The note carries the degradation instead.
            acks, ack_note = self._load_alert_acks()

            alerts = []
            for alarm in alarms:
                alarm_name = alarm.get("AlarmName", "")

                # Check if silenced
                silenced_until = None
                for silence in silences:
                    if fnmatch.fnmatch(alarm_name, silence.alarm_name_pattern):
                        silenced_until = silence.ends_at
                        break

                state_updated = alarm.get("StateUpdatedTimestamp")
                ack = self._resolve_ack(acks.get(self._alert_ack_sk(alarm_name)), state_updated)

                alerts.append(
                    Alert(
                        # The alarm NAME, not the alarm ARN. The ARN carries the AWS
                        # account id, and this id field was being returned unmasked
                        # right next to a masked alarm_arn - a masking bypass. The name
                        # is unique per account+region, so it is a stable key for the
                        # acknowledge path without leaking the account.
                        id=alarm_name or mask_account_id(alarm.get("AlarmArn")) or "",
                        alarm_name=alarm_name,
                        alarm_arn=mask_account_id(alarm.get("AlarmArn")),
                        state=AlertState.ALARM,
                        severity=self._infer_alert_severity(alarm_name),
                        metric_namespace=alarm.get("Namespace", ""),
                        metric_name=alarm.get("MetricName", ""),
                        dimensions={
                            d["Name"]: d["Value"] for d in alarm.get("Dimensions", [])
                        },
                        state_reason=alarm.get("StateReason", ""),
                        state_updated=state_updated,
                        acknowledged=ack is not None,
                        acknowledged_by=(ack or {}).get("acknowledged_by"),
                        acknowledged_at=_parse_datetime((ack or {}).get("acknowledged_at")),
                        silenced_until=silenced_until,
                    )
                )

            critical = sum(1 for a in alerts if a.severity == AlertSeverity.CRITICAL)
            high = sum(1 for a in alerts if a.severity == AlertSeverity.HIGH)

            return ActiveAlertsResponse(
                alerts=alerts,
                total=len(alerts),
                critical_count=critical,
                high_count=high,
                live=True,
                source="cloudwatch",
                note=ack_note,
            )
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"CloudWatch alarms unavailable: {e}")
            return ActiveAlertsResponse(
                alerts=[],
                total=0,
                live=False,
                source="cloudwatch-unavailable",
                note="CloudWatch alarms unreachable - check credentials.",
            )

    def _infer_alert_severity(self, alarm_name: str) -> AlertSeverity:
        """Infer severity from alarm name patterns."""
        name_lower = alarm_name.lower()
        if "critical" in name_lower or "sev1" in name_lower:
            return AlertSeverity.CRITICAL
        if "high" in name_lower or "sev2" in name_lower:
            return AlertSeverity.HIGH
        if "low" in name_lower or "sev4" in name_lower:
            return AlertSeverity.LOW
        return AlertSeverity.MEDIUM

    def get_alert_rules(self) -> AlertRulesResponse:
        """Get custom alert rules from DynamoDB.

        An account that has simply not defined any custom alert rules yet is the expected
        state here, not a degraded one, so it is the state the old `live = len(items) > 0`
        was most likely to misreport. See _store_provenance for the four arms.
        """
        read = self._query_read(self.PK_ALERT_RULE, max_items=200)
        rules, source, live, note = self._store_rows(
            read,
            lambda item: AlertRule.model_validate(json.loads(item["data"])),
            self._mem_alert_rules,
            "alert rules",
            "Alert rules created now",
        )
        return AlertRulesResponse(
            rules=rules, total=len(rules), live=live, source=source, note=note
        )

    def create_alert_rule(self, req: AlertRuleCreate) -> AlertRule:
        """Create a new alert rule."""
        rule = AlertRule(**req.model_dump())

        item = {
            "pk": self.PK_ALERT_RULE,
            "sk": rule.id,
            "id": rule.id,
            "data": json.dumps(rule.model_dump(mode="json")),
        }
        if not self._put_item(item):
            self._mem_alert_rules.append(rule)

        return rule

    # -------------------------------------------------------------------------
    # Alert acknowledgements
    #
    # CloudWatch has no acknowledgement primitive: an alarm has a state, a reason,
    # and a history, and nothing else that an operator can set to mean "seen, being
    # handled". The only AWS API that would change anything here is SetAlarmState,
    # and that is NOT an acknowledgement - it forcibly rewrites the alarm's state,
    # firing (or clearing) every action attached to it and being overwritten again on
    # the next metric evaluation. Using it would suppress real pages and corrupt the
    # alarm history, so it is deliberately not called anywhere in this service.
    #
    # An acknowledgement is therefore an AVA-side record: a durable row in the
    # operations DynamoDB table keyed to the alarm, written on ack and read back when
    # the alert list is built. That is a real write that survives a restart, and it
    # never claims the AWS alarm changed.
    # -------------------------------------------------------------------------

    def _alert_ack_sk(self, alarm_name: str) -> str:
        """Sort key for one alarm's acknowledgement.

        Region-qualified because CloudWatch alarm names are unique per account+region
        only; if the govern region set ever fans out, two regions can each have an
        alarm named "Bedrock-Errors" and they must not share an acknowledgement.
        """
        return f"{self.govern_region}#{alarm_name}"

    def _load_alert_acks(self) -> Tuple[Dict[str, dict], Optional[str]]:
        """Stored acknowledgements keyed by sort key, plus a degradation note.

        The note is not None whenever the returned map may be incomplete, so the
        caller can say "ack state unknown" instead of silently showing every alarm as
        unacknowledged - which would invite a second operator to re-ack it.

        A read capped at 500 rows broke exactly that invariant, silently: the acks past the
        cap were simply absent from the map, every alarm they covered rendered as
        unacknowledged, and `note` stayed None to say the map was complete. Hence
        _MAX_LOOKUP_SCAN and the truncation caveat below.
        """
        if not self.table_name:
            return dict(self._mem_alert_acks), (
                "Acknowledgements are not being persisted: no operations table is "
                "configured (set GOVERN_OPERATIONS_TABLE_NAME). They are held in memory "
                "and lost on restart."
            )

        read = self._query_read(self.PK_ALERT_ACK, max_items=_MAX_LOOKUP_SCAN)
        items = read.items
        if self._table_ok is False:
            return dict(self._mem_alert_acks), (
                f"Acknowledgement state may be incomplete: reading '{self.table_name}' in "
                f"{self.region} failed, so only acknowledgements made in this process are "
                "shown."
            )

        acks = {item["sk"]: item for item in items if item.get("sk")}
        # Acks that only ever reached memory (a write that failed) still reflect real
        # operator action, so they are merged in - but the caller is told they are not
        # durable rather than being shown a clean-looking list.
        unpersisted = [k for k in self._mem_alert_acks if k not in acks]
        for key in unpersisted:
            acks[key] = self._mem_alert_acks[key]
        caveats: List[str] = []
        if unpersisted:
            caveats.append(
                f"{len(unpersisted)} acknowledgement(s) were never written to "
                f"'{self.table_name}' and will be lost on restart."
            )
        if read.truncated:
            caveats.append(
                f"Only the first {len(read.items)} stored acknowledgement(s) were read - "
                "more exist, so an alarm shown as unacknowledged here may already have been "
                "acknowledged by someone else."
            )
        return acks, (" ".join(caveats) if caveats else None)

    @staticmethod
    def _resolve_ack(ack: Optional[dict], state_updated: Any) -> Optional[dict]:
        """Return the ack only if it still applies to the alarm's CURRENT firing.

        An acknowledgement is scoped to the transition it was made against. If the
        alarm has changed state since (recovered and re-fired), the stored ack is
        stale and the alert must show as unacknowledged again - otherwise silencing a
        flapping alarm once would hide every later firing of it forever.
        """
        if not ack:
            return None
        acked_epoch = ack.get("alarm_state_epoch")
        if acked_epoch is None or not isinstance(state_updated, datetime):
            # Nothing to compare against; the ack stands.
            return ack
        try:
            # +1s of slack: the epoch round-trips through DynamoDB as a Decimal, and a
            # sub-second difference here is the same transition, not a new one.
            if state_updated.timestamp() > float(acked_epoch) + 1.0:
                return None
        except (TypeError, ValueError):
            return ack
        return ack

    def _find_alert(self, alerts: List[Alert], alert_id: str) -> Optional[Alert]:
        """Match a caller-supplied alert id against the live alarm list.

        Accepts the alarm name (the current `Alert.id`) and also the tail of a
        CloudWatch alarm ARN, so a client still holding the previous ARN-shaped id
        gets its alarm instead of a misleading 404.
        """
        wanted = (alert_id or "").strip()
        if not wanted:
            return None
        arn_tail = wanted.rsplit(":alarm:", 1)[-1]
        for a in alerts:
            if wanted in (a.id, a.alarm_name) or a.alarm_name == arn_tail:
                return a
        return None

    def acknowledge_alert(
        self, alert_id: str, acknowledged_by: str
    ) -> Optional[AlertAckResult]:
        """Record an acknowledgement for a firing CloudWatch alarm.

        Returns None when no alarm currently in ALARM state matches `alert_id` (the
        route turns that into a 404). The returned live/source/note describe the
        acknowledgement's own storage, NOT the alarm: source="dynamodb" means the row
        is durable, source="memory" means the write failed and the acknowledgement
        will not survive a restart. The CloudWatch alarm is never modified.
        """
        resp = self.get_active_alerts()
        # Do not mutate `alert` in place: get_active_alerts hands back the object the
        # TTL cache still holds, so stamping the ack onto it would write into the cache
        # and make an unpersisted ack look real until the entry expired.
        alert = self._find_alert(resp.alerts, alert_id)
        if not alert:
            return None

        acked_at = datetime.utcnow()
        record = {
            "pk": self.PK_ALERT_ACK,
            "sk": self._alert_ack_sk(alert.alarm_name),
            "id": alert.alarm_name,
            "alarm_name": alert.alarm_name,
            "alarm_region": self.govern_region,
            "acknowledged_by": acknowledged_by,
            "acknowledged_at": acked_at.isoformat(),
            # The transition this ack applies to. See _resolve_ack.
            "alarm_state_updated": (
                alert.state_updated.isoformat() if alert.state_updated else None
            ),
            "alarm_state_epoch": (
                alert.state_updated.timestamp() if alert.state_updated else None
            ),
        }

        persisted = self._put_item(record)
        if persisted:
            live, source = True, "dynamodb"
            note = (
                f"Acknowledgement stored in '{self.table_name}' ({self.region}) and will "
                "survive a restart. The CloudWatch alarm in "
                f"{self.govern_region} is unchanged - CloudWatch has no acknowledgement "
                "API, so this is an AVA record against the alarm's current firing. It "
                "clears automatically if the alarm changes state again."
            )
        else:
            self._mem_alert_acks[record["sk"]] = record
            live = False
            source = "memory" if self.table_name else "not-configured"
            reason = (
                f"the write to '{self.table_name}' in {self.region} failed"
                if self.table_name
                else "no operations table is configured (GOVERN_OPERATIONS_TABLE_NAME)"
            )
            note = (
                f"NOT persisted: {reason}. The acknowledgement is held in memory only and "
                "will be lost on restart. The CloudWatch alarm is unchanged either way."
            )

        # The alert list caches acknowledgement state, so it has to be dropped or the
        # UI would keep showing the alarm as unacknowledged for up to _TTL_ALERTS.
        invalidate(f"ops:alerts:active:{self.govern_region}")

        return AlertAckResult(
            **{
                **alert.model_dump(),
                "acknowledged": True,
                "acknowledged_by": acknowledged_by,
                "acknowledged_at": acked_at,
                "live": live,
                "source": source,
                "note": note,
            }
        )

    # -------------------------------------------------------------------------
    # Alert silences
    #
    # Also AVA-side. CloudWatch cannot suppress an alarm without disabling its
    # actions (DisableAlarmActions), which is a different, more destructive thing: it
    # is not time-bounded, it is invisible in the alarm's state, and forgetting to
    # re-enable it silently disarms production paging. A silence here is a stored,
    # expiring pattern that this service applies when it builds the alert list.
    # -------------------------------------------------------------------------

    def create_silence(
        self, req: AlertSilenceCreate, created_by: Optional[str] = None
    ) -> AlertSilenceResult:
        """Create an alert silence, reporting where it was actually stored.

        `created_by` is the actor the ROUTE resolved (x-user-email header first, then
        req.created_by), matching create_incident's signature. It is preferred over
        req.created_by, which is now Optional and only a fallback for header-less callers.
        """
        # No None may reach storage. created_by is not part of the sort key
        # (f"{ends_at}#{id}"), but it is serialized into the row's `data` blob and
        # AlertSilence.created_by is a required str: a None would raise a ValidationError
        # here, before the write, so the silence would simply not happen. A row that
        # somehow stored null would then fail model_validate in _load_silences and be
        # dropped as "malformed" - suppressing nothing while looking created.
        actor = created_by or req.created_by or "unknown"
        silence = AlertSilence(
            alarm_name_pattern=req.alarm_name_pattern,
            reason=req.reason,
            created_by=actor,
            ends_at=datetime.utcnow() + timedelta(minutes=req.duration_minutes),
        )

        item = {
            "pk": self.PK_ALERT_SILENCE,
            "sk": f"{silence.ends_at.isoformat()}#{silence.id}",
            "id": silence.id,
            "data": json.dumps(silence.model_dump(mode="json")),
        }
        persisted = self._put_item(item)
        if persisted:
            live, source = True, "dynamodb"
            note = (
                f"Silence stored in '{self.table_name}' ({self.region}) and will survive a "
                f"restart. It suppresses matching alarms in AVA until "
                f"{silence.ends_at.isoformat()}Z; the CloudWatch alarms keep evaluating and "
                "their own actions (SNS, paging) are untouched."
            )
        else:
            self._mem_silences.append(silence)
            live = False
            source = "memory" if self.table_name else "not-configured"
            reason = (
                f"the write to '{self.table_name}' in {self.region} failed"
                if self.table_name
                else "no operations table is configured (GOVERN_OPERATIONS_TABLE_NAME)"
            )
            note = (
                f"NOT persisted: {reason}. The silence applies to this process only and "
                "will be lost on restart."
            )

        invalidate(f"ops:alerts:active:{self.govern_region}")

        return AlertSilenceResult(
            **{**silence.model_dump(), "live": live, "source": source, "note": note}
        )

    def _load_silences(self) -> Tuple[List[AlertSilence], List[str], bool, Optional[str]]:
        """All stored silences with provenance.

        Returns (silences, ddb_sort_keys, live, note). `ddb_sort_keys` is positional
        with `silences` and is "" for a silence that only exists in memory, so a
        writer knows whether there is a row to update.

        Silences from the in-memory fallback are UNIONED with the table's rather than
        being an either/or: a silence created while DynamoDB was down still represents
        real operator intent, and dropping it the moment the table recovered would
        resume the noise it was created to stop, with nothing in the response saying
        why. They expire on their own via ends_at.

        Reads to _MAX_LOOKUP_SCAN, not the 200 this used to pass, because expire_silence
        finds its target by walking this list: a silence past the ceiling could not be
        ended, and the 404 that produced looked exactly like one that had already expired.
        A truncated read is disclosed rather than swallowed - list_silences publishes
        `total`, so a page size would otherwise be presented as a count.
        """
        read = self._query_read(self.PK_ALERT_SILENCE, max_items=_MAX_LOOKUP_SCAN)
        silences: List[AlertSilence] = []
        keys: List[str] = []
        malformed = 0
        for item in read.items:
            try:
                silences.append(AlertSilence.model_validate(json.loads(item["data"])))
                keys.append(item.get("sk") or "")
            except (KeyError, ValueError):
                # Skipping the row is right - one bad row must not 500 the endpoint - but it
                # was only ever logged, so `total` under-reported under a Live badge and an
                # alarm the dropped row silences rendered as un-silenced. Counted and
                # disclosed below; a log line is not visible to whoever reads the response.
                malformed += 1
                logger.warning("Skipping malformed silence row: %s", item.get("sk"))

        known = {s.id for s in silences}
        unpersisted = [s for s in self._mem_silences if s.id not in known]
        silences.extend(unpersisted)
        keys.extend("" for _ in unpersisted)

        if not self.table_name:
            return silences, keys, False, (
                "Silences are not being persisted: no operations table is configured "
                "(set GOVERN_OPERATIONS_TABLE_NAME)."
            )
        if self._table_ok is False:
            return silences, keys, False, (
                f"Silence list may be incomplete: reading '{self.table_name}' in "
                f"{self.region} failed, so only silences created in this process are shown."
            )
        caveats: List[str] = []
        if unpersisted:
            caveats.append(
                f"{len(unpersisted)} silence(s) were never written to '{self.table_name}' "
                "and will be lost on restart."
            )
        if malformed:
            caveats.append(
                f"{malformed} stored silence row(s) could not be parsed and are omitted, so "
                "an alarm shown here as un-silenced may in fact be silenced."
            )
        if read.truncated:
            # Appended, not assigned: a truncated read and a failed write are independent,
            # and a reader deciding whether a given alarm is silenced needs both.
            caveats.append(
                f"Only the first {len(read.items)} stored silence(s) were read - more exist, "
                "so this list is incomplete and a silence missing from it may still be active."
            )
        return silences, keys, True, (" ".join(caveats) if caveats else None)

    def list_silences(self, include_expired: bool = False) -> AlertSilencesResponse:
        """List stored alert silences (active by default)."""
        silences, _, live, note = self._load_silences()
        now = datetime.utcnow()
        active = [s for s in silences if s.ends_at > now]
        shown = silences if include_expired else active
        shown = sorted(shown, key=lambda s: s.ends_at, reverse=True)

        # Same window-empty distinction the incident, change and breach lists carry: a
        # total of 0 has two causes, and "nothing was ever silenced" reads very differently
        # from "everything that was silenced has since expired, so those alarms are live
        # again". Appended so a truncation or unpersisted-write caveat is not overwritten.
        if live and silences and not shown:
            expired = (
                f"{len(silences)} silence(s) are stored and all have expired, so no alarm is "
                "currently silenced."
            )
            note = f"{note} {expired}" if note else expired

        return AlertSilencesResponse(
            silences=shown,
            total=len(shown),
            active_count=len(active),
            live=live,
            source="dynamodb" if live else ("memory" if self.table_name else "not-configured"),
            note=note,
        )

    def expire_silence(self, silence_id: str) -> Optional[AlertSilenceResult]:
        """End a silence now. Returns None if no such silence is stored."""
        silences, keys, _, _ = self._load_silences()
        found = next(
            ((s, keys[i]) for i, s in enumerate(silences) if s.id == silence_id), None
        )
        if not found:
            return None
        silence, sort_key = found

        now = datetime.utcnow()
        if silence.ends_at > now:
            silence.ends_at = now

        persisted = False
        if sort_key:
            # The sort key embeds the ORIGINAL end time, so the row is updated in place
            # rather than re-keyed: the sk is only an ordering hint, and whether a
            # silence is still in force is decided by the ends_at inside `data`. A
            # delete-then-put would briefly leave the silence in neither state.
            persisted = self._update_item(
                self.PK_ALERT_SILENCE,
                sort_key,
                {"data": json.dumps(silence.model_dump(mode="json"))},
            )
        if not persisted:
            for i, existing in enumerate(self._mem_silences):
                if existing.id == silence.id:
                    self._mem_silences[i] = silence
                    break
            else:
                self._mem_silences.append(silence)

        invalidate(f"ops:alerts:active:{self.govern_region}")

        if persisted:
            note = f"Silence ended in '{self.table_name}' ({self.region})."
            source, live = "dynamodb", True
        else:
            source = "memory" if self.table_name else "not-configured"
            live = False
            note = (
                "NOT persisted: the expiry was applied in memory only, so the silence "
                "returns on restart if its original row is still stored."
                if sort_key
                else "This silence only ever existed in memory; it has been ended there."
            )
        return AlertSilenceResult(
            **{**silence.model_dump(), "live": live, "source": source, "note": note}
        )

    def _get_active_silences(self) -> List[AlertSilence]:
        """Get currently active silences."""
        silences, _, _, _ = self._load_silences()
        now = datetime.utcnow()
        return [s for s in silences if s.ends_at > now]

    # =========================================================================
    # SLAs
    # =========================================================================

    def list_slas(self, scope_use_case_id: Optional[str] = None) -> SLAListResponse:
        """List SLAs with compliance status.

        `scope_use_case_id` narrows the TARGET population to one registered use case before
        any compliance is computed, so `total`, `targets_defined` and every count below are
        that initiative's, and makes the response an `SLAListScopedResponse` carrying
        `scope_filter`. A malformed id raises ValueError - see `scope_filter_id`.
        """
        scope = scope_filter_id(scope_use_case_id)
        cache_key = f"ops:slas:list:{self.table_name}"
        if scope:
            # See the comment in list_incidents: the filter has to be in the key or one use
            # case's targets are served for another. Note that `create_sla` must now drop
            # the scoped keys too - it used `invalidate()`, which matches EXACTLY and would
            # have left every scoped entry stale for the full 300s TTL.
            cache_key = f"{cache_key}:{_SCOPE_KEY_SEGMENT}:{scope}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_SLAS,
            lambda: self._fetch_slas(scope),
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _load_sla_targets(self) -> Tuple[List[SLATarget], bool, str, Optional[str]]:
        """Load SLA target definitions from DynamoDB, falling back to memory.

        Returns (targets, live, source, note) so every SLA read reports the same
        provenance. The `note` was added when this dropped `if items:` for the four arms
        in _store_provenance: the old form reported an account that simply has not defined
        any SLA targets as live=False / source="memory", which is what an unreachable table
        looks like, and there was no field in which to say which had happened.
        """
        read = self._query_read(self.PK_SLA, max_items=100)
        targets, source, live, note = self._store_rows(
            read,
            lambda item: SLATarget.model_validate(json.loads(item["data"])),
            self._mem_slas,
            "SLA targets",
            "SLA targets created now",
        )
        return targets, live, source, note

    def create_sla(self, req: SLATargetCreate) -> SLATarget:
        """Create an SLA target definition.

        REFUSES A TARGET THAT COULD NEVER BE EVALUATED, at authoring time rather than at
        evaluation time. Until 2026-11-23 `agents` was free-form and unchecked, so a target
        naming a classic Bedrock Agent was accepted, stored, and then reported unevaluated
        forever -- and the operator discovered it only by waiting for a compliance figure
        that was never coming.

        ONLY THE IMPOSSIBLE CASE IS REFUSED, and the line is drawn deliberately:

        * A CLASSIC BEDROCK AGENT is rejected. AWS dimensions Bedrock Agents' runtime
          metrics by Operation and Operation+ModelId only, with no agent identifier, so a
          per-agent SLA on one can never be computed by anyone. Storing it would create a
          permanently broken row.
        * A NAME THAT MATCHES NOTHING IS ALLOWED THROUGH. Authoring an SLA before deploying
          the agent it governs is a legitimate workflow, and rejecting it would make this
          validation worse than the gap it closes -- it would block real work to prevent a
          typo. The target evaluates as unevaluated with a reason naming the cause, which
          is the same place a typo surfaces.
        * AN AGENTCORE RUNTIME WITH NO SERIES YET IS ALLOWED, and is not even a warning:
          an agent that has not been invoked over this window is the normal state of a
          newly governed runtime.

        A FAILED INVENTORY READ DOES NOT BLOCK A CREATE. If the lookup is incomplete, an
        agent cannot be proven to be a classic Bedrock Agent, and refusing on an unproven
        classification would deny a legitimate target because a list call failed.
        """
        named = {a.strip().lower() for a in (req.agents or []) if a and a.strip()}
        if named:
            platforms, _complete = self._sla_known_agent_platforms()
            classic = sorted(n for n in named if platforms.get(n) == "bedrock-agent")
            if classic:
                raise ValueError(
                    f"{', '.join(classic)} "
                    f"{'is a classic Bedrock Agent' if len(classic) == 1 else 'are classic Bedrock Agents'}"
                    ", which cannot carry a per-agent SLA: AWS publishes Bedrock Agents' "
                    "runtime metrics dimensioned only by Operation and Operation+ModelId, "
                    "with no agent identifier, so one agent's latency or invocation count "
                    "cannot be separated from another's. This target could never be "
                    "evaluated, so it is refused here rather than stored and reported "
                    "unevaluated forever. Point it at an AgentCore runtime instead."
                )

        sla = SLATarget(**req.model_dump())

        item = {
            "pk": self.PK_SLA,
            "sk": sla.id,
            "id": sla.id,
            **_scope_attrs(sla.scope_use_case_id),
            "data": json.dumps(sla.model_dump(mode="json")),
        }
        if not self._put_item(item):
            self._mem_slas.append(sla)

        # TWO CALLS, because the unfiltered key is an exact string and the scoped ones are a
        # family. `invalidate()` matches EXACTLY - the module docstring on `invalidate_prefix`
        # records that passing a bare stem to it "matches nothing and fails silently" - so
        # the first line drops `ops:slas:list:<table>` and the second drops every
        # `ops:slas:list:<table>:scope:<uc>`. Doing it as one prefix call on
        # `f"ops:slas:list:{self.table_name}"` would also have matched a DIFFERENT table
        # whose name merely starts with this one's, which is why the scoped sweep carries
        # the `:scope:` separator.
        invalidate(f"ops:slas:list:{self.table_name}")
        invalidate_prefix(f"ops:slas:list:{self.table_name}:{_SCOPE_KEY_SEGMENT}:")
        # sla_compliance_pct is derived from this row. This was the ONLY writer in the file
        # that invalidated the summary; the others now do it too, via the same helper.
        self._invalidate_derived_metrics()
        return sla

    def _fetch_slas(self, scope_use_case_id: Optional[str] = None) -> SLAListResponse:
        """Fetch SLA targets and their compliance, omitting any that cannot be measured.

        An SLA whose compliance is None is dropped from `slas` rather than being emitted
        with a stand-in value. That is what makes the omission observable: `total` counts
        rows the caller can trust, the note names how many were dropped and why, and
        _compute_metrics_summary already keys off `sla_resp.slas` being empty to report
        sla_compliance_pct=None, so the honest zero propagates without a second edit.

        `total` and `targets_defined` are therefore DIFFERENT numbers on purpose: `total`
        counts rows in `slas` (evaluated), `targets_defined` counts rows that exist. With 2
        targets defined and 0 evaluatable a reader used to see only "0", which reads as "no
        SLAs configured" - the opposite of the truth, and unfalsifiable from the payload.
        """
        sla_targets, targets_live, source, store_note = self._load_sla_targets()

        # SCOPE FILTER, applied BEFORE any compliance is computed, for two reasons.
        #
        # Correctness: `total`, `targets_defined`, `compliant_count`, `at_risk_count`,
        # `breached_count` and `overall_compliance_pct` are all derived below from
        # `sla_targets`. Narrowing afterwards would leave an initiative's compliance
        # percentage computed over the whole account's targets - a number that looks like
        # the initiative's and is not.
        #
        # Cost: `_compute_sla_compliance` issues CloudWatch reads per target. Evaluating
        # targets that are about to be discarded is a bill with no reader.
        #
        # `scanned` is therefore the TARGETS DEFINED, which is the only candidate set this
        # endpoint has - it takes no window and no other filter.
        coverage: Optional[ScopeFilterCoverage] = None
        if scope_use_case_id:
            coverage = _scope_coverage(
                scope_use_case_id, sla_targets, lambda t: t.scope_use_case_id
            )
            sla_targets = [
                t
                for t in sla_targets
                if _scope_row_matches(t.scope_use_case_id, scope_use_case_id)
            ]

        compliances: List[SLACompliance] = []
        unmeasured: List[str] = []
        for sla in sla_targets:
            compliance = self._compute_sla_compliance(sla)
            if compliance is None:
                # The per-target reason, not just the name: "SOC availability (availability)"
                # told a reader nothing about whether this was a config mistake on their part
                # or a gap in the platform. _sla_unevaluated_reason answers that per target.
                unmeasured.append(
                    f"{sla.name} ({sla.metric_type}): {self._sla_unevaluated_reason(sla)}"
                )
            else:
                compliances.append(compliance)

        compliant = sum(1 for c in compliances if c.status == SLAStatus.COMPLIANT)
        at_risk = sum(1 for c in compliances if c.status == SLAStatus.AT_RISK)
        breached = sum(1 for c in compliances if c.status == SLAStatus.BREACHED)

        # None, not 0.0, when nothing was evaluated. A 0% compliance rate is the single most
        # alarming number this response can print and it used to stand in for "there is
        # nothing to comply with". SLAListResponse.overall_compliance_pct is Optional so the
        # distinction is now expressible on the wire rather than only in `note`.
        overall = (compliant / len(compliances) * 100) if compliances else None

        # `live` has to answer "is this response a measurement", and that is not the same
        # question as "did the target store answer".
        #
        #   no targets at all      -> targets_live. Nothing to comply with is a real
        #                             finding about a reachable store.
        #   some evaluated         -> targets_live. The rows present are measured.
        #   targets, none evaluated-> False, unconditionally. Every number below is then a
        #                             schema-required placeholder and the response
        #                             describes nothing that was measured, so it must not
        #                             carry a Live badge no matter how the store behaved.
        #
        # The caveat that used to sit here - `targets_live` being False for a measured zero,
        # because _load_sla_targets inferred live from `if items:` - is gone: that loader now
        # goes through _store_provenance, so "no SLA targets defined" against a reachable
        # table reports live=True and says so in `store_note`.
        live = targets_live if (not sla_targets or compliances) else False

        notes: List[str] = []
        if store_note:
            notes.append(store_note)
        if unmeasured:
            shown = " | ".join(unmeasured[:5])
            if len(unmeasured) > 5:
                shown = f"{shown} | +{len(unmeasured) - 5} more"
            # THE FIRST SENTENCE IS THE ONE THAT GETS READ, so it carries no field names.
            #
            # Observed on the live demo 2026-11-24: this note renders on the executive
            # Command Center and in AI Ops through a `truncate` / `line-clamp-2` box with
            # the full text in a title tooltip. That presentation is correct -- but it means
            # the reader sees whatever comes FIRST, and this sentence used to open
            # "...could not be evaluated and are omitted from `slas`: [DEMO] SOC runtime
            # availability (availability): availability would forward fleet health...".
            # So the visible portion was the most technical part of the whole note:
            # an API field name and a per-target implementation trace, on a GRC dashboard.
            #
            # Truncating harder would not have fixed it. The fix is ORDER: say the thing an
            # operator can act on, in their language, before any detail. The per-target
            # reasons are still published verbatim and still reachable -- they move behind
            # the truncation into the tooltip, which is where detail belongs.
            notes.append(
                f"{len(unmeasured)} of {len(sla_targets)} SLA target(s) could not be "
                "evaluated, so they are not counted in the compliance figures below."
            )
            notes.append(f"Why each one could not be evaluated: {shown}.")
            notes.append(_SLA_NO_MEASUREMENT_NOTE)
        if sla_targets and not compliances:
            notes.append(
                "NOT A MEASUREMENT: overall_compliance_pct is null and the compliant / "
                "at_risk / breached counts of 0 below are placeholders required by the "
                "response schema, not findings - nothing was evaluated."
            )
        elif not sla_targets:
            # "No SLA targets are defined" is a statement about the ACCOUNT, so it must not
            # be emitted for a filter that merely matched none of them - that would report
            # an unattributed estate as an empty one, which is the exact inversion the
            # coverage block exists to prevent. The scope note below says what really
            # happened; this sentence is only reached when the store itself is empty.
            if coverage is None or coverage.scanned == 0:
                notes.append(
                    "No SLA targets are defined, so there is nothing to evaluate and "
                    "overall_compliance_pct is null rather than 0%."
                )

        if coverage is not None:
            scope_note = _scope_filter_note(coverage, "SLA targets")
            if scope_note:
                notes.append(scope_note)

        fields: Dict[str, Any] = dict(
            slas=compliances,
            total=len(compliances),
            # How many targets EXIST, which is not how many could be evaluated. Independent of
            # `total` on purpose - see the docstring. Under a scope filter this is how many
            # exist FOR THIS USE CASE; `scope_filter.scanned` is how many exist at all.
            targets_defined=len(sla_targets),
            compliant_count=compliant,
            at_risk_count=at_risk,
            breached_count=breached,
            overall_compliance_pct=round(overall, 1) if overall is not None else None,
            live=live,
            source=source,
            note=" ".join(notes) if notes else None,
        )
        if coverage is None:
            return SLAListResponse(**fields)
        return SLAListScopedResponse(**fields, scope_filter=coverage)

    def get_sla_detail(self, sla_id: str) -> Optional[SLADetailResponse]:
        """Get detailed SLA information.

        Provenance comes from _load_sla_targets, same as list_slas. This used to run
        its own DynamoDB query, fall back to _mem_slas on a miss, and then report
        `live=True` either way - so a seeded in-memory SLA served the detail view under
        a Live badge. Going through the shared loader also keeps detail and list
        consistent: an SLA the list cannot show is no longer reachable via detail.

        `compliance` is None when it cannot be measured, and `live` is then False. It is
        NOT a 404: the SLA definition exists and is returned, only its evaluation is
        missing, and "SLA not found" would be a different and false statement. Returning
        the definition with compliance=None is why SLADetailResponse.compliance had to
        become Optional - there is no SLACompliance instance that is honest here, because
        current_value / status / error_budget_remaining_pct are all required and all
        unknowable (see _compute_sla_compliance).
        """
        sla_targets, targets_live, source, store_note = self._load_sla_targets()

        sla = next((s for s in sla_targets if s.id == sla_id), None)
        if not sla:
            return None

        compliance = self._compute_sla_compliance(sla)
        breaches = self._get_sla_breaches(sla_id)

        notes: List[str] = []
        if store_note:
            # Replaces a flat "Seeded SLA definition - no SLA targets are stored in DynamoDB
            # yet.", which was the wrong statement in two of the four store states and could
            # not be right in all of them: it named seeding as the cause whether the table
            # was absent, unreadable, or simply readable and empty.
            notes.append(store_note)
        if compliance is None:
            window_start, window_end = self._sla_window(sla)
            notes.append(
                f"compliance is null: this SLA's {sla.measurement_window} window "
                f"({window_start.isoformat(timespec='seconds')} to "
                f"{window_end.isoformat(timespec='seconds')}) has no measured "
                f"{sla.metric_type} value. {self._sla_unevaluated_reason(sla)} "
                f"{_SLA_NO_MEASUREMENT_NOTE}"
            )

        return SLADetailResponse(
            sla=sla,
            compliance=compliance,
            recent_breaches=breaches[:5],
            # Both halves have to hold: the definition came from the live store AND its
            # compliance was actually evaluated. Either one missing makes the response
            # something other than a measurement.
            live=targets_live and compliance is not None,
            source=source,
            note=" ".join(notes) if notes else None,
        )

    @staticmethod
    def _sla_window(sla: SLATarget) -> Tuple[datetime, datetime]:
        """(start, end) of an SLA's current measurement window.

        Kept - this part was never fabricated. The window is derived from
        sla.measurement_window and the clock, both of which are real.
        """
        now = datetime.utcnow()
        if sla.measurement_window == "monthly":
            start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        elif sla.measurement_window == "weekly":
            start = now - timedelta(days=now.weekday())
            start = start.replace(hour=0, minute=0, second=0, microsecond=0)
        elif sla.measurement_window == "daily":
            start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        else:
            start = now - timedelta(hours=1)
        return start, now

    def _latency_metric_series(self) -> List[Tuple[str, List[Dict[str, str]]]]:
        """Every (runtime, dimensions) Latency series in the namespace, cached.

        Thin wrapper over _sla_metric_series, kept as its own name because the latency
        evaluator and its tests reference it.

        WHY THIS IS NOT INLINE IN _latency_p99_for_target
        -------------------------------------------------
        It used to be, and that made the SLA report's cost O(number of SLAs) in full
        namespace enumerations. `list_metrics` cannot filter on a dimension PREFIX, and the
        Name dimension is '<runtime>::DEFAULT' while a target names '<runtime>', so the
        filtering has to happen client-side -- which meant paginating every Latency series
        in AWS/Bedrock-AgentCore once per SLA and discarding almost all of it each time.
        With 30+ runtimes publishing and several SLAs defined, that was the whole cost of
        the SLA compliance window: the GetMetricData calls are already one datapoint per
        series, so the enumeration dominated.

        The enumeration depends only on (namespace, metric, region) -- never on the SLA --
        so it is the same answer for every target in a report. Cached for _TTL_METRICS,
        matching the other periodic reads in this service, which collapses N enumerations
        into one per TTL window.

        Returns the raw `Dimensions` list per series rather than a dict, because
        GetMetricData needs that exact shape back and rebuilding it from a dict would drop
        any dimension this filter does not name.
        """
        return self._sla_metric_series(_SLA_LATENCY_METRIC)

    def _sla_metric_series(
        self, metric_name: str
    ) -> List[Tuple[str, List[Dict[str, str]]]]:
        """Every (runtime, dimensions) series for one metric in the namespace, cached.

        Cached per metric name: Latency, Invocations, UserErrors and SystemErrors each have
        their own enumeration, and they are NOT interchangeable - a runtime can publish
        Invocations without ever publishing UserErrors, and assuming one series set covers
        another would invent a zero where there is no series at all.
        """
        def _load() -> List[Tuple[str, List[Dict[str, str]]]]:
            out: List[Tuple[str, List[Dict[str, str]]]] = []
            cw = self._cw()
            paginator = cw.get_paginator("list_metrics")
            for page in paginator.paginate(
                Namespace=_SLA_LATENCY_NAMESPACE, MetricName=metric_name
            ):
                for m in page.get("Metrics", []):
                    dims = {d["Name"]: d["Value"] for d in m.get("Dimensions", [])}
                    # The dedup filter. See _latency_p99_for_target's docstring: AgentCore
                    # publishes each runtime metric twice, and the ComputeType-bearing copy
                    # is the wider aggregate we must not double-count.
                    if "Name" not in dims or "ComputeType" in dims:
                        continue
                    out.append((dims["Name"].split("::", 1)[0], m["Dimensions"]))
            return out

        series, _ = get_or_load(
            f"ops:sla:series:{metric_name}:{self.govern_region}", _TTL_METRICS, _load
        )
        return series

    def _compute_sla_compliance(self, sla: SLATarget) -> Optional[SLACompliance]:
        """Compliance for one SLA, or None when it cannot be measured.

        ALL FOUR TYPES are evaluated for real, from CloudWatch, each over the target's own
        measurement window and the runtimes the target itself names. (This paragraph said
        "AVAILABILITY still returns None ... 'this cannot be built from what AWS publishes'"
        until 2026-11-23. The distinction it drew is still a good one -- "we have not built
        this" and "this cannot be built" are different statements to an operator -- but
        availability turned out to be the FIRST kind, not the second: it was measurable from
        invocation outcomes all along, and only the fleet-health definition was impossible.)

        An unevaluated target still gets its own reason rather than a shared shrug; see
        _sla_unevaluated_reason, which names what is missing per metric type.

        Everything below the latency arm is the archaeology of why the None arms are None,
        kept because it is the argument against re-introducing a plausible-looking default.
        This method used to do:

            if sla.metric_type == "availability":
                current_value = 99.95            # Simulated
            elif sla.metric_type == "latency":
                current_value = 150              # ms
            elif sla.metric_type == "error_rate":
                current_value = 0.1              # %
            else:
                current_value = sla.target_value

            if sla.metric_type == "availability":
                current_value = 99.95            # Simulated
            elif sla.metric_type == "latency":
                current_value = 150              # ms
            elif sla.metric_type == "error_rate":
                current_value = 0.1              # %
            else:
                current_value = sla.target_value

        Three literals and a tautology, and then ~40 lines of real-looking arithmetic on
        top of them: a COMPLIANT/AT_RISK/BREACHED verdict, and an error budget computed
        as (allowed_downtime - actual_downtime) / allowed_downtime. Every one of those
        derived figures inherited the literal. 99.95 clears any availability target up to
        99.95, so an availability SLA was structurally incapable of reporting anything but
        COMPLIANT, with an error budget that moved only when the operator edited the
        TARGET. The `else current_value = sla.target_value` arm is the same defect stated
        outright - throughput SLAs were declared exactly on target, by construction.

        What made it invisible: it never raised, never logged, and the numbers were
        chosen to look plausible. `_load_sla_targets` reports live=True as soon as one SLA
        row exists in DynamoDB, and `_fetch_slas` passed that live straight through, so
        the first SLA anyone created would have put 99.95% availability and a green
        compliance badge on the dashboard under a Live badge. The reference account has 0
        rows in the SLA partition of fsi-control-plane-govern-operations (measured just
        now, us-east-2), which is the only reason this has not shipped a false green yet -
        the defect is latent, not absent, and one POST /govern/operations/sla arms it.

        Why error_rate and throughput are now computed, and what was rejected to get there:
        deriving them from _get_agent_metrics was considered and rejected - it is a fixed 24h
        snapshot that cannot answer a monthly window, its error_rate is 0.0 whenever
        invocations are 0, and its failure path returns an all-zero AgentHealthMetrics().
        Feeding that in would report "0% error rate, COMPLIANT" for an SLA whose agents
        emitted no datapoints at all, which is the same class of defect wearing a CloudWatch
        call as a disguise. The arms below are not that: they query Invocations, UserErrors
        and SystemErrors - metrics AWS actually publishes - at Sum over the target's own
        window for the runtimes the target itself names, and the 0/0 case is rejected
        EXPLICITLY (_evaluate_error_rate_sla returns None when the window recorded zero
        invocations, because an agent that never ran has not met its error-rate SLA, it has
        not been tested against it).

        AVAILABILITY IS COMPUTED NOW TOO, and the definition changed rather than the
        pipeline being built. This paragraph used to read "Why availability is still None:
        it would forward fleet health, a point-in-time healthy-agent ratio that is itself
        null ... That is a missing measurement pipeline, and a missing pipeline is not
        fixable by relabelling." The diagnosis was right about fleet health and wrong about
        the conclusion: availability does not have to mean "what fraction of agents answer
        a health probe". Measured as (Invocations - SystemErrors) / Invocations it answers
        the question an SLA actually asks -- did the service serve the calls it received --
        from series that already exist, with no new pipeline. Server-side failures only, so
        a caller's malformed requests cannot read as an outage.

        It has its own verdict function rather than reusing the throughput one, because
        availability is a floor with a hard ceiling of 100: `target * 1.1` is unreachable
        above 99.9, so every window including a perfect one would have read AT_RISK. See
        _sla_verdict_availability.

        Callers must treat None as "not evaluated": omit the row, drop `live` to False, and
        name _sla_unevaluated_reason(sla). They must NOT substitute a default.
        """
        # Clear any stale reason first: this target may have been unevaluatable on the
        # previous pass and evaluatable now, and a leftover reason would be published beside
        # a measured value.
        self._sla_unevaluated_reasons.pop(sla.id, None)
        # Same reason: a leftover sample size from a previous pass would be published
        # beside a value it was not computed from.
        self._sla_precision.pop(sla.id, None)

        metric_type = (sla.metric_type or "").strip().lower()
        evaluator = {
            "latency": self._evaluate_latency_sla,
            "error_rate": self._evaluate_error_rate_sla,
            "throughput": self._evaluate_throughput_sla,
            "availability": self._evaluate_availability_sla,
        }.get(metric_type)
        if evaluator is None:
            # All four declared metric types are evaluated now, so this arm is reached only
            # by an UNRECOGNISED type. The reason is derived lazily by
            # _sla_unevaluated_reason from the metric type.
            return None

        window_start, window_end = self._sla_window(sla)
        measured = evaluator(sla, window_start, window_end)
        if measured is None:
            # Every arm records its own reason in _sla_unevaluated_reasons before returning
            # None, so there is nothing to add here - and nothing to substitute.
            return None
        current_value, status, error_budget = measured

        # Only the ratio arms record precision, so these stay None for latency and
        # throughput rather than being padded with a meaningless denominator.
        sample_size, finest, precision_note = self._sla_precision.get(
            sla.id, (None, None, None)
        )

        return SLACompliance(
            sla_id=sla.id,
            sla_name=sla.name,
            target_value=sla.target_value,
            current_value=current_value,
            status=status,
            error_budget_remaining_pct=round(error_budget, 1),
            measurement_start=window_start,
            measurement_end=window_end,
            breaches_in_window=self._breaches_in_window(sla, window_start, window_end),
            sample_size=sample_size,
            finest_resolvable_pct=finest,
            precision_note=precision_note,
            # `metric_type` is the NORMALISED value the evaluator was selected with, not the
            # raw stored string: a target saved as " Latency " must not reach a consumer as
            # something its own switch cannot match, or the UI falls back to the percentage
            # default and the defect these fields exist to fix reappears.
            metric_type=metric_type,
            target_unit=(sla.target_unit or "").strip(),
            agents=list(sla.agents or []),
        )

    def _evaluate_latency_sla(
        self, sla: SLATarget, window_start: datetime, window_end: datetime
    ) -> Optional[Tuple[float, SLAStatus, float]]:
        """(p99 in the target's unit, status, error budget %) or None when unmeasurable.

        Each None arm records its own reason in _sla_unevaluated_reasons first.
        """
        # Unit before measurement: comparing a p99 in milliseconds against a target declared
        # in seconds would make every such SLA read as breached by 1000x, and a breached SLA
        # is acted on. An unrecognised unit is named, not guessed.
        unit = (sla.target_unit or "").strip().lower()
        per_ms = _SLA_LATENCY_UNITS_PER_MS.get(unit)
        if per_ms is None:
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target is declared in target_unit='{sla.target_unit}', which is not a "
                "time unit this evaluator recognises. CloudWatch publishes AgentCore Latency "
                f"in milliseconds; declare the target in one of "
                f"{', '.join(sorted(_SLA_LATENCY_UNITS_PER_MS))} so the comparison is "
                "dimensionally valid."
            )
            return None

        if sla.target_value <= 0:
            # The error budget below divides by target_value, and a non-positive latency
            # target has no meaning to divide by. Rejected rather than clamped.
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target_value is {sla.target_value}, and a latency target must be "
                "positive for a breach or an error budget to be defined against it."
            )
            return None

        p99_ms, reason = self._latency_p99_for_target(sla, window_start, window_end)
        if p99_ms is None:
            # A missing measurement is never COMPLIANT. This is the arm that keeps a silent
            # runtime - the one most likely to be broken - from scoring as if it were fast.
            self._sla_unevaluated_reasons[sla.id] = reason or (
                "no latency measurement could be read for this target."
            )
            return None

        current_value = p99_ms * per_ms

        # Lower is better for latency: the target is a ceiling. The error budget is headroom
        # below it expressed as a percentage of it - 1200ms against a 2000ms target has 40%
        # left. That is arithmetic on a measured value and a declared one, not a stand-in,
        # unlike the old version which derived it from the 99.95 literal so it moved only
        # when the operator edited the target.
        status, error_budget = self._sla_verdict_lower_is_better(
            current_value, sla.target_value, _SLA_LATENCY_AT_RISK_FRACTION
        )
        return round(current_value, 1), status, error_budget

    def _evaluate_error_rate_sla(
        self, sla: SLATarget, window_start: datetime, window_end: datetime
    ) -> Optional[Tuple[float, SLAStatus, float]]:
        """(error rate %, status, error budget %) or None when unmeasurable.

        The rate is (UserErrors + SystemErrors) / Invocations over the target's window,
        summed across the cohort. Both error families count: the split is informative
        elsewhere - every measured fleet failure to date is caller-side UserErrors - but an
        error budget is spent by either kind.
        """
        unit = (sla.target_unit or "").strip().lower()
        if unit not in _SLA_ERROR_RATE_UNITS:
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target is declared in target_unit='{sla.target_unit}', and an "
                "error-rate target has to say which. A percentage (1.0 meaning 1%) and a "
                "ratio (0.01 meaning 1%) differ by 100x, in the direction that turns a "
                "breach into a pass, so this is named rather than assumed - declare it as "
                f"one of {', '.join(sorted(_SLA_ERROR_RATE_UNITS))}."
            )
            return None

        if sla.target_value < 0:
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target_value is {sla.target_value}, and an error-rate ceiling cannot "
                "be negative."
            )
            return None
        if sla.target_value == 0:
            # The error budget divides by target_value. A 0% ceiling is a legitimate thing
            # to want, so it is refused with a reason rather than clamped into a number.
            self._sla_unevaluated_reasons[sla.id] = (
                "the target_value is 0%, so there is no error budget for a remaining "
                "percentage to be a fraction of. CloudWatch counts whole invocations, so "
                "the smallest meaningful ceiling is one error's worth of the window's "
                "invocation count."
            )
            return None

        sums, reason = self._sla_count_sums_for_target(sla, window_start, window_end)
        if not sums:
            self._sla_unevaluated_reasons[sla.id] = reason or (
                "no invocation or error counts could be read for this target."
            )
            return None

        invocations = sums.get(_SLA_INVOCATIONS_METRIC)
        if invocations is None:
            self._sla_unevaluated_reasons[sla.id] = (
                f"error series were returned for this target but no "
                f"{_SLA_INVOCATIONS_METRIC} series was, so the rate has no denominator. An "
                "error count without an invocation count is not a rate."
            )
            return None
        if invocations <= 0:
            # The trap this arm exists to avoid, and the exact reason the previous version
            # of this evaluator refused to use _get_agent_metrics: 0 errors over 0
            # invocations is 0/0, which is undefined, not 0%.
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target's agents recorded 0 {_SLA_INVOCATIONS_METRIC} between "
                f"{window_start.isoformat(timespec='seconds')} and "
                f"{window_end.isoformat(timespec='seconds')} ({sla.measurement_window} "
                "window), so the error rate is 0/0 - undefined, not 0%. An agent that never "
                "ran has not met its error-rate SLA; it has not been tested against it."
            )
            return None

        # A missing error series is NOT treated as zero errors. AgentCore publishes
        # UserErrors and SystemErrors alongside Invocations for any runtime that has been
        # invoked (SystemErrors is a measured 0 across this fleet, which is why the series
        # exists at all), so neither family coming back means the error side of this window
        # was not measured - and "0% errors, COMPLIANT" asserted from an absent series is
        # the false green this whole evaluator exists to prevent.
        present = [m for m in _SLA_ERROR_METRICS if m in sums]
        if not present:
            self._sla_unevaluated_reasons[sla.id] = (
                f"{int(invocations)} {_SLA_INVOCATIONS_METRIC} were measured for this "
                f"target's agents, but neither {' nor '.join(_SLA_ERROR_METRICS)} returned "
                "any datapoint over the same window, so the numerator is unmeasured. "
                "Reported as unevaluated rather than as a 0% error rate, which an absent "
                "series does not establish."
            )
            return None

        errors = sum(sums[m] for m in present)
        current_value = errors / invocations * 100
        status, error_budget = self._sla_verdict_lower_is_better(
            current_value, sla.target_value, _SLA_ERROR_RATE_AT_RISK_FRACTION
        )

        # Same precision disclosure as availability, and for the same reason: error_rate is
        # the other ratio over the invocation count. The allowance runs the other way - a
        # CEILING permits `target_value` of errors, where availability's FLOOR permits
        # `100 - target_value` - so a 0.1% ceiling over 38 invocations is unexpressible:
        # one error is 2.63%, i.e. 26x the ceiling, and the only readings are 0% or 2.63%.
        #
        # This was missing until 2026-11-23 while SLACompliance.sample_size already claimed
        # to be populated "for availability and error_rate", so the schema was overstating
        # what the error-rate arm published.
        self._record_sla_precision(
            sla,
            invocations,
            allowance=sla.target_value,
            allowance_of="errors",
            perfect_reading="0%",
            degraded_reading=lambda finest: f"{finest:.4g}%",
            target_kind="ceiling",
        )
        logger.info(
            "SLA %s error rate over %s window: %.2f%% (%d error(s) of %d invocation(s) "
            "from %s), target %s%s",
            sla.id, sla.measurement_window, current_value, int(errors), int(invocations),
            "+".join(present), sla.target_value, sla.target_unit,
        )
        return round(current_value, 2), status, error_budget

    def _evaluate_throughput_sla(
        self, sla: SLATarget, window_start: datetime, window_end: datetime
    ) -> Optional[Tuple[float, SLAStatus, float]]:
        """(invocation rate in the target's unit, status, error budget %) or None.

        The one metric type here whose target is a FLOOR rather than a ceiling - see
        _sla_verdict_higher_is_better.
        """
        unit = (sla.target_unit or "").strip().lower()
        seconds_per_unit = _SLA_THROUGHPUT_SECONDS_PER_UNIT.get(unit)
        if seconds_per_unit is None:
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target is declared in target_unit='{sla.target_unit}', which names no "
                "time denominator this evaluator recognises. A throughput target is a rate, "
                "and an invocation count over a monthly window compared against a per-hour "
                "floor would read as compliant by a factor of 720 - declare the unit as one "
                f"of {', '.join(sorted(_SLA_THROUGHPUT_SECONDS_PER_UNIT))}."
            )
            return None

        if sla.target_value <= 0:
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target_value is {sla.target_value}, and a throughput floor must be "
                "positive for a breach or an error budget to be defined against it."
            )
            return None

        sums, reason = self._sla_count_sums_for_target(sla, window_start, window_end)
        if not sums:
            self._sla_unevaluated_reasons[sla.id] = reason or (
                "no invocation counts could be read for this target."
            )
            return None

        invocations = sums.get(_SLA_INVOCATIONS_METRIC)
        if invocations is None:
            self._sla_unevaluated_reasons[sla.id] = (
                f"no {_SLA_INVOCATIONS_METRIC} series returned a datapoint for this "
                "target's agents over the window, so there is no count to turn into a rate."
            )
            return None

        # No zero-guard here, and the asymmetry with the error-rate arm above is deliberate:
        # a MEASURED zero throughput is real information and genuinely breaches any positive
        # floor, whereas a measured zero error count over zero invocations is 0/0. The
        # unmeasured case - no series, no datapoints - was already rejected above, so
        # reaching here with 0.0 means CloudWatch reported a zero, not an absence.
        window_seconds = max(1.0, (window_end - window_start).total_seconds())
        current_value = invocations / (window_seconds / seconds_per_unit)
        status, error_budget = self._sla_verdict_higher_is_better(
            current_value, sla.target_value, _SLA_THROUGHPUT_AT_RISK_MULTIPLE
        )
        logger.info(
            "SLA %s throughput over %s window: %.2f per %s (%d invocation(s) over %.0fs), "
            "floor %s%s",
            sla.id, sla.measurement_window, current_value, unit, int(invocations),
            window_seconds, sla.target_value, sla.target_unit,
        )
        return round(current_value, 2), status, error_budget

    def _evaluate_availability_sla(
        self, sla: SLATarget, window_start: datetime, window_end: datetime
    ) -> Optional[Tuple[float, SLAStatus, float]]:
        """(availability %, status, error budget remaining %) or None when unmeasurable.

        Availability is (Invocations - SystemErrors) / Invocations over the target's window,
        summed across the runtimes the target names. A FLOOR, like throughput, but with its
        own verdict function -- see _sla_verdict_availability for why neither sibling works.

        SYSTEM ERRORS ONLY. A caller sending malformed requests racks up UserErrors, and
        counting those would let a customer's own broken client report an AVA outage. See
        _SLA_AVAILABILITY_ERROR_METRIC.

        THIS REPLACES A STRUCTURAL REFUSAL, and the definition changed in the process. Until
        2026-11-23 availability was declared by the model and implemented nowhere: it was
        documented as forwarding FleetStatusSummary.pct_healthy, which is null whenever every
        discovered agent reports UNKNOWN health, and nothing samples health over time -- so
        the type could never be evaluated no matter what an operator did. It is now measured
        from invocation outcomes, which is a different question from fleet health and a
        better one for an SLA: it reports whether the service actually served, rather than
        whether a health probe answered.
        """
        unit = (sla.target_unit or "").strip().lower()
        if unit not in _SLA_AVAILABILITY_UNITS:
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target is declared in target_unit='{sla.target_unit}', and an "
                "availability target has to say which. A percentage (99.9 meaning 99.9%) "
                "and a ratio (0.999 meaning the same) differ by 100x in the direction that "
                "turns a breach into a pass, so this is named rather than assumed - declare "
                f"it as one of {', '.join(sorted(_SLA_AVAILABILITY_UNITS))}."
            )
            return None

        if sla.target_value <= 0 or sla.target_value > 100:
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target_value is {sla.target_value}, which is not a percentage an "
                "availability floor can be expressed as. It has to be greater than 0 and no "
                "more than 100 - a target above 100% could never be met by any window."
            )
            return None

        sums, reason = self._sla_count_sums_for_target(sla, window_start, window_end)
        if not sums:
            self._sla_unevaluated_reasons[sla.id] = reason or (
                "no invocation or error counts could be read for this target."
            )
            return None

        invocations = sums.get(_SLA_INVOCATIONS_METRIC)
        if invocations is None:
            self._sla_unevaluated_reasons[sla.id] = (
                f"no {_SLA_INVOCATIONS_METRIC} series returned a datapoint for this "
                "target's agents, so availability has no denominator. Availability is a "
                "ratio of served invocations to attempted ones, and neither is known here."
            )
            return None
        if invocations <= 0:
            # Same 0/0 refusal as the error-rate arm, and for the same reason: a service
            # nobody called is not 100% available, it is untested. Reporting 100% here would
            # be the single most flattering fabrication this evaluator could produce.
            self._sla_unevaluated_reasons[sla.id] = (
                f"the target's agents recorded 0 {_SLA_INVOCATIONS_METRIC} between "
                f"{window_start.isoformat(timespec='seconds')} and "
                f"{window_end.isoformat(timespec='seconds')} ({sla.measurement_window} "
                "window), so availability is 0/0 - undefined, not 100%. A service that was "
                "never called has not met its availability SLA; it has not been tested "
                "against it."
            )
            return None

        system_errors = sums.get(_SLA_AVAILABILITY_ERROR_METRIC)
        if system_errors is None:
            # A missing series is NOT zero errors. This is the same rule the error-rate arm
            # applies, and here it is the difference between a measured 100% and the most
            # believable false green in the product.
            self._sla_unevaluated_reasons[sla.id] = (
                f"{int(invocations)} {_SLA_INVOCATIONS_METRIC} were measured for this "
                f"target's agents, but no {_SLA_AVAILABILITY_ERROR_METRIC} series returned "
                "any datapoint over the same window, so the failure count is unmeasured. "
                "Reported as unevaluated rather than as 100% available, which an absent "
                "series does not establish - a runtime publishes this series once it has "
                "been invoked, so its absence alongside measured invocations means the "
                "window could not be read, not that nothing failed."
            )
            return None

        if system_errors > invocations:
            # Defensive: a ratio above 1 would render as a negative availability. Both
            # numbers are Sums over one batched call on one resolved runtime set, so this
            # should be unreachable -- log it rather than silently clamping to a plausible
            # figure, because it would mean the cohort resolution disagrees between metrics.
            logger.warning(
                "SLA %s availability: %s (%.0f) exceeds %s (%.0f) over the same window; "
                "clamping to 0%% available and reporting it, since a ratio above 1 would "
                "render as negative availability",
                sla.id, _SLA_AVAILABILITY_ERROR_METRIC, system_errors,
                _SLA_INVOCATIONS_METRIC, invocations,
            )

        served = max(0.0, invocations - system_errors)
        current_value = max(0.0, min(100.0, (served / invocations) * 100))
        status, error_budget = self._sla_verdict_availability(
            current_value, sla.target_value
        )

        self._record_sla_precision(
            sla,
            invocations,
            allowance=100.0 - sla.target_value,
            allowance_of="unavailability",
            perfect_reading="100%",
            degraded_reading=lambda finest: f"{100 - finest:.4g}%",
            target_kind="floor",
        )
        logger.info(
            "SLA %s availability over %s window: %.3f%% (%d served of %d %s, %d %s), "
            "floor %s%%, budget remaining %.1f%%",
            sla.id, sla.measurement_window, current_value, int(served), int(invocations),
            _SLA_INVOCATIONS_METRIC, int(system_errors), _SLA_AVAILABILITY_ERROR_METRIC,
            sla.target_value, error_budget,
        )
        # Three decimals, not two: an availability SLA lives in the third place. 99.95 and
        # 99.9 are different targets, and rounding to 99.9 would make a breach read as a pass.
        return round(current_value, 3), status, error_budget

    def _breaches_in_window(
        self, sla: SLATarget, window_start: datetime, window_end: datetime
    ) -> int:
        """Stored SLA_BREACH rows for this SLA that started inside its measurement window.

        SLACompliance.breaches_in_window is a plain `int`, so there is no shape in which this
        can say "not counted" - which is why the read's provenance is checked rather than the
        row count. A failed breach read returns 0 here exactly as the model default would,
        and that 0 is the one number on this object that may not be a measurement; the honest
        fix for that is making the field Optional, which is a model change.
        """
        resp = self.get_sla_breaches(days=90)
        if not resp.live:
            return 0
        return sum(
            1
            for b in resp.breaches
            if b.sla_id == sla.id and window_start <= b.breach_start <= window_end
        )

    def _latency_p99_for_target(
        self, sla: SLATarget, window_start: datetime, window_end: datetime
    ) -> Tuple[Optional[float], Optional[str]]:
        """(worst per-runtime p99 latency in ms, reason it is None) for an SLA's agents.

        Why the WORST and not the mean: percentiles do not average. The mean of five p99s is
        not the p99 of the five populations, and publishing it as one would be a fabricated
        statistic dressed as an aggregate. A cohort SLA ("the five soc* runtimes hold a 2000ms
        p99") is met only if every runtime in the cohort holds it, so the cohort figure is the
        worst member's p99 - a real number, measured, and the conservative direction.

        Why only the narrow `Name|Operation|Resource` dimension set: AWS/Bedrock-AgentCore
        publishes each runtime metric twice, under that set and under a wider
        `ComputeType|Name|Operation|Resource` one, and both carry `Name`. Accepting both is
        what double-counted the fleet's Invocations and Errors in
        govern_agentcore_service._fetch_agent_metrics. Here it could not move a max-of-p99,
        but it doubles the query cost and turns into a real defect the moment this rollup
        changes, so the same filter is applied.
        """
        wanted = {a.strip().lower() for a in (sla.agents or []) if a and a.strip()}
        if not wanted:
            return None, (
                "the target names no agents, so there is no population to measure. A latency "
                "SLA is evaluated over SLATarget.agents (AgentCore runtime names); "
                "SLATarget.services is not enough on its own because CloudWatch's per-runtime "
                "Latency series are keyed by runtime, not by service."
            )

        # CloudWatch wants an explicit instant. The rest of this service works in naive
        # utcnow(), and _sla_window returns naive bounds, so they are stamped as UTC here
        # rather than being handed to botocore ambiguously. The naive values are what reach
        # SLACompliance.measurement_start/_end, keeping this file internally consistent.
        start = window_start.replace(tzinfo=timezone.utc)
        end = window_end.replace(tzinfo=timezone.utc)
        window_seconds = max(60, int((end - start).total_seconds()))
        # One period spanning the whole window, so CloudWatch returns ONE genuine p99 per
        # series computed over every datapoint in the window - rather than a series of
        # per-hour p99s that would then have to be combined, which is the averaging problem
        # again. Rounded down to a multiple of 60 because GetMetricData requires it.
        period = max(60, (window_seconds // 60) * 60)

        try:
            cw = self._cw()
            queries: List[Dict[str, Any]] = []
            qid_runtime: Dict[str, str] = {}
            seen_dims: set = set()
            # The enumeration is shared, not per-SLA. See _latency_metric_series.
            for runtime, dimensions in self._latency_metric_series():
                name_dim = next(
                    (d["Value"] for d in dimensions if d["Name"] == "Name"), ""
                )
                # The Name dimension is '<runtime>::DEFAULT'. Match on the runtime, and
                # also accept the full dimension value so a target authored against
                # CloudWatch's own spelling still resolves.
                if runtime.lower() not in wanted and name_dim.lower() not in wanted:
                    continue
                # Belt and braces against an identical dimension set repeated across
                # list_metrics pages, which would otherwise be queried twice.
                fingerprint = tuple(sorted((d["Name"], d["Value"]) for d in dimensions))
                if fingerprint in seen_dims:
                    continue
                seen_dims.add(fingerprint)
                qid = f"q{len(queries)}"
                qid_runtime[qid] = runtime
                queries.append(
                    {
                        "Id": qid,
                        "MetricStat": {
                            "Metric": {
                                "Namespace": _SLA_LATENCY_NAMESPACE,
                                "MetricName": _SLA_LATENCY_METRIC,
                                "Dimensions": dimensions,
                            },
                            "Period": period,
                            "Stat": _SLA_LATENCY_STAT,
                        },
                        "ReturnData": True,
                    }
                )

            if not queries:
                # Distinct from "queried and empty" below, and the distinction is actionable:
                # this one usually means the target names a runtime that does not exist or has
                # never been invoked, which the operator can fix.
                # Classified by CAUSE, same helper the count path uses: "does not exist",
                # "is a classic Bedrock Agent and can never be measured per agent", and
                # "is an AgentCore runtime that has not been invoked" are three different
                # problems, and only the last one is the operator's to fix.
                return None, self._sla_no_series_reason(
                    wanted, f"a {_SLA_LATENCY_METRIC} series"
                )

            # Per-series p99s, keeping measured and unmeasured apart. A series CloudWatch
            # returned with no Values is not a fast runtime, it is an unmeasured one.
            per_runtime: Dict[str, float] = {}
            for k in range(0, len(queries), 450):
                resp = cw.get_metric_data(
                    MetricDataQueries=queries[k : k + 450], StartTime=start, EndTime=end
                )
                for r in resp.get("MetricDataResults", []):
                    vals = r.get("Values") or []
                    if not vals:
                        continue
                    runtime = qid_runtime.get(r["Id"], "?")
                    # max within a series too: a window that does not divide evenly by the
                    # period can yield more than one datapoint, and the worst of them is the
                    # one the SLA is about.
                    worst = max(vals)
                    prev = per_runtime.get(runtime)
                    per_runtime[runtime] = worst if prev is None else max(prev, worst)

            if not per_runtime:
                return None, (
                    f"the {len(queries)} {_SLA_LATENCY_METRIC} series matching this target's "
                    f"agents returned no datapoints between "
                    f"{window_start.isoformat(timespec='seconds')} and "
                    f"{window_end.isoformat(timespec='seconds')} "
                    f"({sla.measurement_window} window), so there is nothing to compare "
                    "against the target. An unmeasured latency is reported as unevaluated, "
                    "never as compliant."
                )

            worst_runtime = max(per_runtime, key=lambda r: per_runtime[r])
            logger.info(
                "SLA %s latency p99 over %s window: %.1fms (worst of %d measured runtime(s), "
                "%s), target %s%s",
                sla.id, sla.measurement_window, per_runtime[worst_runtime],
                len(per_runtime), worst_runtime, sla.target_value, sla.target_unit,
            )
            return per_runtime[worst_runtime], None
        except (BotoCoreError, ClientError, KeyError, ValueError) as e:
            # Logged with the real error and reported as unevaluated. The alternative - a
            # default - is how a permissions problem becomes a green SLA badge.
            logger.warning(
                "SLA %s latency evaluation failed against CloudWatch %s in %s: %s",
                sla.id, _SLA_LATENCY_NAMESPACE, self.govern_region, e,
            )
            return None, (
                f"CloudWatch {_SLA_LATENCY_NAMESPACE} could not be read in "
                f"{self.govern_region} (commonly: cloudwatch:ListMetrics / "
                "cloudwatch:GetMetricData not permitted, or the namespace absent in that "
                "region; the error is in the service log). Reported as unevaluated rather "
                "than defaulted."
            )

    def _sla_known_agent_platforms(self) -> Tuple[Dict[str, str], bool]:
        """({lowercased agent name: platform}, whether both inventories were read).

        NAMES AND PLATFORMS ONLY, deliberately not _fetch_all_agents_health: that pays one
        CloudWatch call per agent to compute health this classification does not need. Two
        cheap list calls instead, cached, and reached only on the path where an SLA has
        already failed to match any series -- so an evaluatable target never pays for it.

        THE BOOLEAN IS THE POINT. An empty map from a FAILED read would classify every
        named agent as "does not exist in this account", which is a confident wrong answer
        and the most misleading of the three verdicts this feeds. A partial read is
        reported as partial.
        """
        def _load() -> Tuple[Dict[str, str], bool]:
            out: Dict[str, str] = {}
            ok = True
            try:
                client = self._agentcore_client()
                token: Optional[str] = None
                while True:
                    resp = client.list_agent_runtimes(
                        **({"nextToken": token} if token else {})
                    )
                    for r in resp.get("agentRuntimes", []):
                        name = (r.get("agentRuntimeName") or "").strip()
                        if name:
                            out[name.lower()] = "agentcore-runtime"
                    token = resp.get("nextToken")
                    if not token:
                        break
            except Exception as exc:  # noqa: BLE001
                ok = False
                logger.warning("SLA agent classification: list_agent_runtimes failed: %s", exc)
            try:
                client = self._bedrock_agent_client()
                for page in client.get_paginator("list_agents").paginate():
                    for a in page.get("agentSummaries", []):
                        name = (a.get("agentName") or "").strip()
                        if name:
                            out[name.lower()] = "bedrock-agent"
            except Exception as exc:  # noqa: BLE001
                ok = False
                logger.warning("SLA agent classification: list_agents failed: %s", exc)
            return out, ok

        result, _ = get_or_load(
            f"ops:sla:agentplatforms:{self.govern_region}",
            _TTL_FLEET,
            _load,
            should_cache=lambda r: r[1],
        )
        return result

    def _sla_no_series_reason(self, wanted: set, metric_label: str) -> str:
        """Why no CloudWatch series matched this target's agents, by CAUSE not by symptom.

        THREE CAUSES THAT LOOK IDENTICAL IN THE RESPONSE AND NEED DIFFERENT ACTIONS. The
        text this replaces said "Only runtimes that have actually been invoked publish one,
        and the names must match the AgentCore runtime names", which asserts cause (c) for
        all three -- so an operator reading it about a classic Bedrock Agent is told to go
        invoke something, and no amount of invoking will ever help.

        (a) The name matches no agent in the account at all. Nothing to measure, and the
            target is probably referencing something deleted or mistyped. Measured
            2026-11-23: the seeded [DEMO] SOC targets named five agents that had been
            deleted, and the old text sent a reader looking for an invocation gap.

        (b) The name matches a CLASSIC BEDROCK AGENT. This can never be measured per agent,
            and that is AWS's design rather than a gap here. Bedrock Agents publish runtime
            metrics (InvocationCount, TotalTime, InvocationServerErrors, ...) dimensioned
            only by `Operation` and `Operation, ModelId` -- there is NO agent identifier
            dimension, so every agent's invocations are pooled account-wide per operation
            and cannot be attributed to one agent. The metric names differ from AgentCore's
            too (`InvocationCount` not `Invocations`, `TotalTime` not `Latency`), so this is
            not a namespace the evaluator could simply also read.
            Source: docs.aws.amazon.com/bedrock/latest/userguide/monitoring-agents-cw-metrics.html
            (read 2026-11-23).

        (c) The name matches an AgentCore runtime that has no series. THIS is the case the
            old text described, and the only one where invoking the runtime fixes it.
        """
        platforms, complete = self._sla_known_agent_platforms()
        unknown = sorted(n for n in wanted if n not in platforms)
        classic = sorted(n for n in wanted if platforms.get(n) == "bedrock-agent")
        agentcore = sorted(n for n in wanted if platforms.get(n) == "agentcore-runtime")

        parts: List[str] = [
            f"none of the {len(wanted)} agent(s) this target names has {metric_label} in "
            f"CloudWatch's {_SLA_LATENCY_NAMESPACE} namespace in {self.govern_region}."
        ]
        if agentcore:
            parts.append(
                f"{len(agentcore)} of them ({', '.join(agentcore)}) "
                f"{'is' if len(agentcore) == 1 else 'are'} AgentCore runtime(s) that exist "
                "but have published no series over this window - only a runtime that has "
                "actually been invoked publishes one, so invoking it is what closes this."
            )
        if classic:
            parts.append(
                f"{len(classic)} of them ({', '.join(classic)}) "
                f"{'is a' if len(classic) == 1 else 'are'} CLASSIC BEDROCK AGENT"
                f"{'' if len(classic) == 1 else 'S'}, which cannot be measured per agent at "
                "all: AWS publishes Bedrock Agents' runtime metrics dimensioned only by "
                "Operation and Operation+ModelId, with no agent identifier, so one agent's "
                "latency or invocation count cannot be separated from any other's. This is "
                "permanent and upstream - invoking the agent does not help, and no "
                "permission grant does either. Point the target at an AgentCore runtime, or "
                "measure these agents with an account-wide target instead of a per-agent one."
            )
        if unknown:
            parts.append(
                f"{len(unknown)} of them ({', '.join(unknown)}) "
                f"match{'es' if len(unknown) == 1 else ''} no agent in this account at all, "
                "as either an AgentCore runtime or a Bedrock Agent - so the name is "
                "referencing something deleted or mistyped, and there is nothing to measure "
                "under it."
            )
        if not complete:
            parts.append(
                "NOTE: at least one agent inventory read failed, so an agent reported here "
                "as matching nothing may simply not have been listed. Classification is "
                "incomplete rather than negative."
            )
        return " ".join(parts)

    def _sla_count_sums_for_target(
        self, sla: SLATarget, window_start: datetime, window_end: datetime
    ) -> Tuple[Dict[str, float], Optional[str]]:
        """({metric_name: Sum over the window across the SLA's agents}, reason it is empty).

        One batched GetMetricData for Invocations, UserErrors and SystemErrors together, so
        every count the error-rate verdict divides comes from the SAME window and the SAME
        resolved runtime set. Querying them separately would let a series appear or age out
        between calls and produce an error rate above 100%.

        Unlike _latency_p99_for_target this returns SUMS ACROSS the cohort rather than the
        worst member, and that difference is mathematical, not stylistic: a ratio of sums
        aggregates correctly (total_errors / total_invocations IS the cohort's error rate),
        whereas percentiles do not aggregate, which is why the latency path takes a max.

        An absent key means no series for that metric returned any datapoint - distinct from
        a key present with 0.0, which is a measured zero. Callers must keep those apart: zero
        errors over a thousand invocations is a 0% error rate; no error series at all over
        zero invocations is not measurable.
        """
        wanted = {a.strip().lower() for a in (sla.agents or []) if a and a.strip()}
        if not wanted:
            return {}, (
                "the target names no agents, so there is no population to count. An "
                "error_rate or throughput SLA is evaluated over SLATarget.agents (AgentCore "
                "runtime names); SLATarget.services is not enough on its own because "
                f"CloudWatch's per-runtime {_SLA_INVOCATIONS_METRIC} series are keyed by "
                "runtime, not by service."
            )

        start = window_start.replace(tzinfo=timezone.utc)
        end = window_end.replace(tzinfo=timezone.utc)
        window_seconds = max(60, int((end - start).total_seconds()))
        period = max(60, (window_seconds // 60) * 60)

        metrics = (_SLA_INVOCATIONS_METRIC,) + _SLA_ERROR_METRICS
        try:
            cw = self._cw()
            queries: List[Dict[str, Any]] = []
            qid_metric: Dict[str, str] = {}
            matched_any = False
            for metric_name in metrics:
                seen_dims: set = set()
                for runtime, dimensions in self._sla_metric_series(metric_name):
                    name_dim = next(
                        (d["Value"] for d in dimensions if d["Name"] == "Name"), ""
                    )
                    if runtime.lower() not in wanted and name_dim.lower() not in wanted:
                        continue
                    fingerprint = tuple(
                        sorted((d["Name"], d["Value"]) for d in dimensions)
                    )
                    if fingerprint in seen_dims:
                        continue
                    seen_dims.add(fingerprint)
                    matched_any = True
                    qid = f"c{len(queries)}"
                    qid_metric[qid] = metric_name
                    queries.append(
                        {
                            "Id": qid,
                            "MetricStat": {
                                "Metric": {
                                    "Namespace": _SLA_LATENCY_NAMESPACE,
                                    "MetricName": metric_name,
                                    "Dimensions": dimensions,
                                },
                                "Period": period,
                                "Stat": _SLA_COUNT_STAT,
                            },
                            "ReturnData": True,
                        }
                    )

            if not matched_any:
                return {}, self._sla_no_series_reason(
                    wanted,
                    f"an {_SLA_INVOCATIONS_METRIC} or error series",
                )

            sums: Dict[str, float] = {}
            for k in range(0, len(queries), 450):
                resp = cw.get_metric_data(
                    MetricDataQueries=queries[k : k + 450], StartTime=start, EndTime=end
                )
                for r in resp.get("MetricDataResults", []):
                    vals = r.get("Values") or []
                    if not vals:
                        continue
                    metric_name = qid_metric.get(r["Id"], "?")
                    # Summed, not maxed: a window that does not divide evenly by the period
                    # yields more than one datapoint and the total is all of them.
                    sums[metric_name] = sums.get(metric_name, 0.0) + float(sum(vals))

            if not sums:
                return {}, (
                    f"the {len(queries)} count series matching this target's agents returned "
                    f"no datapoints between {window_start.isoformat(timespec='seconds')} and "
                    f"{window_end.isoformat(timespec='seconds')} "
                    f"({sla.measurement_window} window), so there is nothing to compare "
                    "against the target. An unmeasured count is reported as unevaluated, "
                    "never as compliant."
                )
            return sums, None
        except (BotoCoreError, ClientError, KeyError, ValueError) as e:
            logger.warning(
                "SLA %s count evaluation failed against CloudWatch %s in %s: %s",
                sla.id, _SLA_LATENCY_NAMESPACE, self.govern_region, e,
            )
            return {}, (
                f"CloudWatch {_SLA_LATENCY_NAMESPACE} could not be read in "
                f"{self.govern_region} (commonly: cloudwatch:ListMetrics / "
                "cloudwatch:GetMetricData not permitted, or the namespace absent in that "
                "region; the error is in the service log). Reported as unevaluated rather "
                "than defaulted."
            )

    @staticmethod
    def _sla_verdict_lower_is_better(
        current_value: float, target_value: float, at_risk_fraction: float
    ) -> Tuple[SLAStatus, float]:
        """(status, error budget remaining %) for a target that is a CEILING.

        Latency and error rate share this shape exactly: breach above the target, AT_RISK
        within `at_risk_fraction` of it, and an error budget that is headroom below the
        target expressed as a percentage of it. Clamped to [0, 100] because a value at 3x
        the target does not mean -200% of a budget, it means the budget is gone.
        """
        if current_value > target_value:
            status = SLAStatus.BREACHED
        elif current_value > target_value * at_risk_fraction:
            status = SLAStatus.AT_RISK
        else:
            status = SLAStatus.COMPLIANT
        budget = max(
            0.0, min(100.0, (target_value - current_value) / target_value * 100)
        )
        return status, budget

    @staticmethod
    def _sla_verdict_higher_is_better(
        current_value: float, target_value: float, at_risk_multiple: float
    ) -> Tuple[SLAStatus, float]:
        """(status, error budget remaining %) for a target that is a FLOOR.

        Throughput is the one metric type here whose comparisons invert: an SLA promising
        "at least 100 invocations per hour" is breached by a value BELOW the target, and the
        budget is the headroom ABOVE it. Getting this backwards would have reported a silent
        runtime as comfortably compliant, which is the failure mode the whole evaluator
        exists to prevent, so it is a separate named function rather than a sign flip buried
        in a shared one.
        """
        if current_value < target_value:
            status = SLAStatus.BREACHED
        elif current_value < target_value * at_risk_multiple:
            status = SLAStatus.AT_RISK
        else:
            status = SLAStatus.COMPLIANT
        budget = max(
            0.0, min(100.0, (current_value - target_value) / target_value * 100)
        )
        return status, budget

    def _record_sla_precision(
        self,
        sla: SLATarget,
        invocations: float,
        *,
        allowance: float,
        allowance_of: str,
        perfect_reading: str,
        degraded_reading: Any,
        target_kind: str,
    ) -> None:
        """Record how fine a ratio metric's measurement actually is, for one SLA.

        A RATIO IS ONLY AS FINE AS ITS DENOMINATOR. One failure moves the figure by 100/N
        percentage points, so a target permitting less than that cannot be distinguished
        from a perfect score: the reading sits at perfection until it jumps a whole step,
        with nothing in between, and the error budget is all-or-nothing rather than
        something to burn down.

        Measured on the demo fleet 2026-11-23: N=38 over a monthly window, where an
        availability figure can only read 100% or 97.37%, under a 99.9% floor that permits
        0.1 points and would need N>=1000 to express.

        THE VALUE IS STILL PUBLISHED. It is correctly measured, and withholding a true
        number would be its own dishonesty; what is added is the thing that makes it
        readable - how many calls it rests on. The note is set ONLY when the target is
        actually tighter than the sample can express, so its presence is the signal rather
        than decoration on every row.

        SHARED BY BOTH RATIO ARMS, and extracted rather than duplicated because the two
        differ only in which direction the allowance runs - availability permits
        `100 - target` of unavailability, error_rate permits `target` of errors - and a
        copy would have drifted. It is NOT used by latency or throughput: a percentile has
        no invocation denominator, and throughput's denominator is TIME, so neither has a
        precision expressible in percentage points.
        """
        sample_size = int(invocations)
        if sample_size <= 0:
            # Unreachable from either caller (both refuse a zero denominator before
            # reaching here), and guarded anyway because the alternative is a ZeroDivision
            # inside an honesty disclosure.
            return
        finest = 100.0 / sample_size
        note: Optional[str] = None
        if 0 < allowance < finest:
            note = (
                f"this target permits {allowance:.4g} percentage point(s) of "
                f"{allowance_of}, but the window recorded only {sample_size} "
                f"invocation(s), so the smallest change this sample can express is "
                f"{finest:.4g} points - one failure. The measurement is real, but at this "
                f"volume the target can only ever read {perfect_reading} or "
                f"{degraded_reading(finest)}, and the error budget is all-or-nothing "
                f"rather than something to burn down. Expressing a {sla.target_value:g}% "
                f"{target_kind} needs at least "
                # round() BEFORE ceil(): 100/0.1 is 1000.0000000000001 in binary floating
                # point, so a bare ceil() reports 1001 for a target that 1000 invocations
                # express exactly. Off by one in the direction that overstates the
                # requirement, and invisible except at the round numbers operators
                # actually type (99.9, 99.99, 0.1).
                f"{math.ceil(round(100.0 / allowance, 6))} invocation(s) in the window."
            )
        self._sla_precision[sla.id] = (sample_size, round(finest, 4), note)

    @staticmethod
    def _sla_verdict_availability(
        current_value: float, target_value: float
    ) -> Tuple[SLAStatus, float]:
        """(status, error budget remaining %) for an availability target.

        A THIRD verdict function rather than a reuse of the two above, because availability
        is a floor with a hard CEILING of 100 and neither sibling survives that:

        * `_sla_verdict_higher_is_better` marks AT_RISK below `target * multiple`. For a
          99.9% target that is 109.89, which no availability value can reach, so every
          window -- a perfect 100% included -- would read AT_RISK and COMPLIANT would be
          unreachable.
        * Its budget, `(current - target)/target`, reports 0.1% remaining for a flawless
          100% against a 99.9% target. The honest answer is 100%: none of the permitted
          unavailability was spent.

        So the budget here is the standard SLO one. The allowance is the unavailability the
        target permits (100 - target); what is spent is the unavailability observed
        (100 - current); remaining is the unspent fraction of that allowance. A 99.9%
        target over a window measured at 99.95% has spent half its budget, which is the
        number an operator can act on -- unlike "0.05% above target".
        """
        if current_value < target_value:
            # Breached: more unavailability than the target permits. Budget is exhausted,
            # not negative -- a budget is a quantity remaining, and reporting -40% would
            # invite a consumer to render it as a bar.
            return SLAStatus.BREACHED, 0.0

        allowance = 100.0 - target_value
        if allowance <= 0:
            # A 100% target permits no unavailability, so there is no budget to be a
            # fraction of -- the same shape as the 0% error-rate ceiling refused above.
            # Reaching here means current >= 100, i.e. a genuinely perfect window, so the
            # verdict is COMPLIANT and the budget is reported as full rather than as 0/0.
            return SLAStatus.COMPLIANT, 100.0

        spent = max(0.0, 100.0 - current_value)
        remaining_fraction = max(0.0, min(1.0, (allowance - spent) / allowance))
        status = (
            SLAStatus.AT_RISK
            if remaining_fraction < _SLA_AVAILABILITY_BUDGET_AT_RISK_FRACTION
            else SLAStatus.COMPLIANT
        )
        return status, round(remaining_fraction * 100, 1)

    def _sla_unevaluated_reason(self, sla: SLATarget) -> str:
        """Why this SLA has no compliance value, as specifically as is actually known.

        Prefers the reason the last evaluation recorded - which is the precise one, since only
        the evaluator can tell "no series matched" from "series matched and returned nothing"
        from "CloudWatch refused" - and falls back to the per-metric-type explanation when
        there is no recorded reason (nothing was evaluated, or _compute_sla_compliance was
        substituted, as the tests do).

        Each of the three fallback arms names what is MISSING, not just that something is.
        "Not measured" alone leaves an operator seeding data they cannot make work.
        """
        recorded = self._sla_unevaluated_reasons.get(sla.id)
        if recorded:
            return recorded

        metric_type = (sla.metric_type or "").strip().lower()
        if metric_type == "availability":
            # Reachable only without a recorded reason - this type IS evaluated now, from
            # Invocations and SystemErrors at Sum over the target's own window. Until
            # 2026-11-23 this arm said availability would forward fleet health and was
            # therefore structurally unevaluatable; that is no longer true and the text was
            # replaced rather than softened, because it told operators to go fix a health
            # probe that has nothing to do with the measurement.
            return (
                "no availability measurement is recorded for this target. It is evaluated "
                f"as ({_SLA_INVOCATIONS_METRIC} - {_SLA_AVAILABILITY_ERROR_METRIC}) / "
                f"{_SLA_INVOCATIONS_METRIC} in {_SLA_LATENCY_NAMESPACE} over the target's "
                "own window, for the runtimes it names. The commonest causes of no value "
                "are a window with zero invocations (0/0 is undefined, not 100% - a service "
                "nobody called has not met its SLA), agents that name no AgentCore runtime "
                "publishing these series, or a target_unit that does not say whether the "
                "floor is a percentage or a ratio; see the service log for the specific "
                "cause of the last evaluation."
            )
        if metric_type == "error_rate":
            # Reachable only without a recorded reason - this type IS evaluated now, from
            # Invocations and the two error series at Sum over the target's own window.
            return (
                "no error-rate measurement is recorded for this target. It is evaluated from "
                f"{_SLA_INVOCATIONS_METRIC} and "
                f"{'/'.join(_SLA_ERROR_METRICS)} in {_SLA_LATENCY_NAMESPACE} over the "
                "target's own window, and the commonest causes of no value are a window with "
                "zero invocations (0/0 is undefined, not 0%) or a target_unit that does not "
                "say whether the ceiling is a percentage or a ratio; see the service log for "
                "the specific cause of the last evaluation."
            )
        if metric_type == "throughput":
            return (
                "no throughput measurement is recorded for this target. It is evaluated from "
                f"{_SLA_INVOCATIONS_METRIC} at Sum over the target's own window, divided by "
                "the time denominator target_unit names, and the commonest cause of no value "
                "is a target_unit that names no recognised denominator; see the service log "
                "for the specific cause of the last evaluation."
            )
        if metric_type == "latency":
            # Only reachable when the recorded reason is missing, e.g. a cached response
            # outliving the instance that computed it.
            return (
                "no p99 latency measurement is recorded for this target; see the service log "
                "for the specific cause of the last evaluation."
            )
        return (
            f"metric_type='{sla.metric_type}' is not one of the four types this evaluator "
            "knows (availability, latency, error_rate, throughput), so there is no series to "
            "measure it against."
        )

    def get_sla_breaches(self, days: int = 30) -> SLABreachesResponse:
        """Get SLA breaches in the time window.

        Provenance is read off `_table_ok`, not off the row count. This method used to
        open with

            items = self._query_items(self.PK_SLA_BREACH, limit=200)
            live = len(items) > 0

        which is the same three-states-into-two conflation already removed from
        _fetch_incidents, and it was worse here because zero breaches is the DESIRABLE
        state. An account with no SLA breaches is a healthy account, and it reported
        live=False, source="memory", note=None - identical to an account whose
        operations table is missing, denied, or throttled. Measured just now against
        the reference account: the SLA_BREACH partition of
        fsi-control-plane-govern-operations in us-east-2 returns Count=0 with the table
        ACTIVE and readable, so the old code badged a true, healthy, measured zero as
        an in-memory fallback and told the reader nothing about which it was.

        Downstream the conflation was load-bearing, not cosmetic:
        GovernPostureScoreService._calc_incident_response has to EXCLUDE SLA breaches
        from its denominator whenever this method reports live=False, precisely because
        it cannot tell empty from unreachable from out here - see the comment there.
        With the four arms below, live=True now means "the table answered", so that
        exclusion can be narrowed to the genuinely unknown cases.

        The four outcomes live in _store_provenance, which every store-backed read in this
        file now shares; they are, in the order they are tested:
          1. rows returned            -> live=True,  source="dynamodb"
          2. no table configured      -> live=False, source="not-configured"
          3. the query failed         -> live=False, source="memory", note names it
          4. query succeeded, 0 rows  -> live=True,  source="dynamodb", note says the
                                         zero is measured, not a failed lookup
        """
        read = self._query_read(self.PK_SLA_BREACH, max_items=200)
        # The union of unpersisted in-memory breaches into a live list, which used to be
        # spelled out here, is now what _store_rows does for every entity in this file - a
        # row lands in _mem_breaches only when a _put_item failed, so it is real operator
        # action (an acknowledgement or a resolution) the table does not have.
        breaches, source, live, store_note = self._store_rows(
            read,
            lambda item: SLABreach.model_validate(json.loads(item["data"])),
            self._mem_breaches,
            "SLA breaches",
            "Breach acknowledgements made now",
        )
        caveats = [store_note] if store_note else []

        cutoff = datetime.utcnow() - timedelta(days=days)
        filtered = [b for b in breaches if b.breach_start >= cutoff]
        filtered.sort(key=lambda x: x.breach_start, reverse=True)

        # total=0 under live=True has two causes and the caller must be able to tell them
        # apart: nothing is stored (already described above), or rows are stored but all of
        # them predate the window. Without this the second case looks like the first.
        #
        # Appended rather than assigned: overwriting `store_note` here used to drop the
        # unpersisted-rows caveat whenever both applied, which is the case where a reader
        # most needs both.
        if live and breaches and not filtered:
            caveats.append(
                f"{len(breaches)} SLA breach(es) are stored but none started within the "
                f"last {days} days, so the window count of 0 is a real zero."
            )

        return SLABreachesResponse(
            breaches=filtered,
            total=len(filtered),
            live=live,
            source=source,
            note=" ".join(caveats) if caveats else None,
        )

    def _get_sla_breaches(self, sla_id: str) -> List[SLABreach]:
        """Get breaches for a specific SLA."""
        resp = self.get_sla_breaches(days=90)
        return [b for b in resp.breaches if b.sla_id == sla_id]

    def _find_breach(self, breach_id: str) -> Tuple[Optional[SLABreach], Optional[str]]:
        """Locate a breach by id.

        Returns (breach, ddb_sort_key). The sort key is None when the record
        only exists in the in-memory fallback, so writers know where to persist.

        The ceiling is _MAX_LOOKUP_SCAN rather than the 200 the display list uses, for the
        same reason as get_incident: this is a lookup, not a page, and a walk that stops
        short does not return a shorter list - it returns the wrong answer. Here that is
        worse than a 404. A truncated miss falls through to _mem_breaches and then
        _persist_breach is handed sort_key=None, so acknowledging a breach past the ceiling
        would APPEND a second, in-memory copy while the real DynamoDB row stayed
        unacknowledged. Both callers (acknowledge_sla_breach, resolve_sla_breach) route here.
        """
        read = self._query_read(self.PK_SLA_BREACH, max_items=_MAX_LOOKUP_SCAN)
        for item in read.items:
            if item.get("id") == breach_id:
                return SLABreach.model_validate(json.loads(item["data"])), item.get("sk")

        if read.truncated:
            logger.warning(
                "Breach %s not found within the first %d rows of the SLA_BREACH partition, "
                "which was truncated - treating as unstored, which risks a duplicate write.",
                breach_id,
                _MAX_LOOKUP_SCAN,
            )

        breach = next((b for b in self._mem_breaches if b.id == breach_id), None)
        return breach, None

    def _persist_breach(self, breach: SLABreach, sort_key: Optional[str]) -> None:
        """Write a breach back to its original store (DynamoDB or memory)."""
        if sort_key is not None:
            item = {
                "pk": self.PK_SLA_BREACH,
                "sk": sort_key,
                "id": breach.id,
                "data": json.dumps(breach.model_dump(mode="json")),
            }
            if self._put_item(item):
                return

        for i, existing in enumerate(self._mem_breaches):
            if existing.id == breach.id:
                self._mem_breaches[i] = breach
                return
        self._mem_breaches.append(breach)

    def acknowledge_sla_breach(
        self, breach_id: str, acknowledged_by: str
    ) -> Optional[SLABreach]:
        """Acknowledge an SLA breach."""
        breach, sort_key = self._find_breach(breach_id)
        if not breach:
            return None

        breach.acknowledged = True
        breach.acknowledged_by = acknowledged_by
        breach.acknowledged_at = datetime.utcnow()
        self._persist_breach(breach, sort_key)
        return breach

    def resolve_sla_breach(
        self, breach_id: str, resolution_notes: str = ""
    ) -> Optional[SLABreach]:
        """Resolve an SLA breach.

        Sets the breach end time (which is what makes a breach 'resolved') and
        records the resolution notes as remediation.
        """
        breach, sort_key = self._find_breach(breach_id)
        if not breach:
            return None

        if breach.breach_end is None:
            breach.breach_end = datetime.utcnow()
        if resolution_notes:
            breach.remediation = resolution_notes
        self._persist_breach(breach, sort_key)
        return breach

    @staticmethod
    def _window_total_minutes(measurement_window: str, start: datetime) -> Optional[float]:
        """Total length of a measurement window in minutes."""
        if measurement_window == "hourly":
            return 60.0
        if measurement_window == "daily":
            return 1440.0
        if measurement_window == "weekly":
            return 7 * 1440.0
        if measurement_window == "monthly":
            return calendar.monthrange(start.year, start.month)[1] * 1440.0
        return None

    def get_sla_error_budgets(self) -> SLAErrorBudgetsResponse:
        """Surface the error-budget position for every SLA that has one.

        A budget row is emitted only for an SLA whose compliance was actually measured.
        SLAErrorBudget.current_value and .remaining_pct are both required floats, so
        there is no shape in which an unmeasured SLA can appear here honestly - it is
        omitted, and the note says how many were omitted and why.

        This used to emit a row for EVERY target, reading current_value and
        error_budget_remaining_pct straight out of the simulated compliance object. The
        old docstring was candid about it ("measured values behind each budget are still
        simulated pending CloudWatch wiring") and the response was pinned live=False,
        which was the right instinct and still not enough: the budget MINUTES were then
        derived from the simulated remaining_pct, so
        used_budget_minutes = total * (100 - 99.95-derived budget) / 100 produced a
        specific, plottable burn figure - "3.4 of 21.6 minutes consumed" - for an SLA
        nothing had measured. A caveat in a note does not make a fabricated number safe
        to chart; a MockDataBadge on an invented burn-down is still an invented
        burn-down. Omitting the row is the only version that cannot be misread.
        """
        targets, targets_live, source, store_note = self._load_sla_targets()

        budgets: List[SLAErrorBudget] = []
        unmeasured: List[str] = []
        for sla in targets:
            compliance = self._compute_sla_compliance(sla)
            if compliance is None:
                # Same per-target reason the list view publishes, so /sla and
                # /sla/error-budgets cannot give two different accounts of the same omission.
                unmeasured.append(
                    f"{sla.name} ({sla.metric_type}): {self._sla_unevaluated_reason(sla)}"
                )
                continue

            window_minutes = self._window_total_minutes(
                sla.measurement_window, compliance.measurement_start
            )

            total_minutes: Optional[float] = None
            used_minutes: Optional[float] = None
            if sla.metric_type == "availability" and window_minutes is not None:
                # Allowed downtime for the window is the only budget that can be
                # expressed in minutes; latency/error-rate budgets cannot.
                total_minutes = round(window_minutes * (100 - sla.target_value) / 100, 2)
                consumed_pct = max(0.0, 100.0 - compliance.error_budget_remaining_pct)
                used_minutes = round(total_minutes * consumed_pct / 100, 2)

            budgets.append(
                SLAErrorBudget(
                    sla_id=sla.id,
                    sla_name=sla.name,
                    metric_type=sla.metric_type,
                    measurement_window=sla.measurement_window,
                    target_value=sla.target_value,
                    current_value=compliance.current_value,
                    remaining_pct=compliance.error_budget_remaining_pct,
                    measurement_start=compliance.measurement_start,
                    measurement_end=compliance.measurement_end,
                    total_budget_minutes=total_minutes,
                    used_budget_minutes=used_minutes,
                )
            )

        avg_remaining = (
            round(sum(b.remaining_pct for b in budgets) / len(budgets), 1) if budgets else None
        )

        notes: List[str] = []
        if store_note:
            # Was "SLA targets are held in memory (DynamoDB unavailable)." gated on
            # `not targets_live and targets`, which asserted unavailability for the
            # not-configured case too and said nothing at all when the table answered with
            # zero rows. _load_sla_targets now reports which of the four it actually was.
            notes.append(store_note)
        if not targets:
            notes.append("No SLAs defined - nothing to budget.")
        if unmeasured:
            shown = " | ".join(unmeasured[:5])
            if len(unmeasured) > 5:
                shown = f"{shown} | +{len(unmeasured) - 5} more"
            notes.append(
                f"{len(unmeasured)} of {len(targets)} SLA target(s) have no error budget "
                f"and are omitted: {shown}."
            )
            notes.append(_SLA_NO_MEASUREMENT_NOTE)

        return SLAErrorBudgetsResponse(
            budgets=budgets,
            total=len(budgets),
            avg_remaining_pct=avg_remaining,
            # Rows that survive the loop are real measurements, so this is no longer
            # pinned False. Same three arms as _fetch_slas, deliberately identical so the
            # list and the budget view cannot disagree about provenance: no targets is a
            # measured zero (live follows the store), some budgets computed is measured,
            # and targets-with-no-budgets is not a measurement at all.
            live=targets_live if (not targets or budgets) else False,
            # Unconditional, like _fetch_slas. The comment above says the two views must not
            # disagree about provenance, and `source if budgets else "none"` broke exactly
            # that: with no SLA targets defined, /sla reported source="dynamodb" while
            # /sla/error-budgets reported source="none" from the same read of the same table.
            # "none" was also self-contradictory next to live=True, which is what that state
            # now correctly reports - a measurement sourced from nowhere. `source` names where
            # the input came from; whether anything could be computed from it is `live`'s job.
            source=source,
            note=" ".join(notes) if notes else None,
        )

    def get_sla_compliance_report(self, days: int = 30) -> SLAComplianceReportResponse:
        """Generate SLA compliance report.

        Every SLA figure here is forwarded from list_slas rather than recomputed, so the
        report inherits that method's honesty gating: with no SLA evaluated, `slas` is
        empty and `live` is False.

        The one number this method computes itself is avg_error_budget_remaining_pct, and it
        used to carry a fabricated floor: SLAComplianceReportResponse declared it
        `float = 100.0`, so with nothing to average the response reported a 100% error budget
        remaining - the most reassuring possible value for the case where nothing was
        measured. `live=False` plus a note was all that stood against it, and a note beside a
        number does not stop the number being read. The field is now Optional and this method
        forwards the None through, so "not measured" is expressible rather than approximated.
        """
        slas_resp = self.list_slas()
        breaches_resp = self.get_sla_breaches(days=days)

        now = datetime.utcnow()
        start = now - timedelta(days=days)

        avg_error_budget = (
            sum(s.error_budget_remaining_pct for s in slas_resp.slas) / len(slas_resp.slas)
            if slas_resp.slas
            else None
        )

        notes: List[str] = []
        if avg_error_budget is None:
            notes.append(
                "No SLA was evaluated, so avg_error_budget_remaining_pct and "
                "overall_compliance_pct are both null rather than stand-in values."
            )
        if slas_resp.note:
            notes.append(slas_resp.note)
        if breaches_resp.note:
            notes.append(f"Breach store: {breaches_resp.note}")

        return SLAComplianceReportResponse(
            report_period_start=start,
            report_period_end=now,
            slas=slas_resp.slas,
            overall_compliance_pct=slas_resp.overall_compliance_pct,
            total_breaches=breaches_resp.total,
            avg_error_budget_remaining_pct=(
                round(avg_error_budget, 1) if avg_error_budget is not None else None
            ),
            # Both stores have to be measurements for the report to be one: the breach
            # count is as much a part of this report as the compliance rows, and
            # get_sla_breaches can now say honestly whether it measured its zero.
            live=slas_resp.live and breaches_resp.live,
            source="computed",
            note=" ".join(notes) if notes else None,
        )

    # =========================================================================
    # On-Call
    # =========================================================================

    def get_current_oncall(self) -> CurrentOnCallResponse:
        """Get current on-call personnel."""
        cache_key = f"ops:oncall:current:{self.region}"
        result, cached_at = get_or_load(
            cache_key, _TTL_ONCALL, self._fetch_current_oncall, should_cache=lambda r: r.live
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_current_oncall(self) -> CurrentOnCallResponse:
        """Fetch current on-call from PagerDuty, falling back to the DynamoDB rota."""
        caveats: List[str] = []
        if self.pagerduty_api_key:
            try:
                return self._fetch_pagerduty_oncall()
            except Exception as e:
                # This fall-through used to be silent. With a key configured, the note
                # below resolved to None, so a PagerDuty outage was published as a clean
                # DynamoDB read - and the rota a reader then acted on was the locally
                # stored one, which is a different answer from the authoritative rota.
                # %r, not the raw message: this arm also catches failures raised while
                # reading PagerDuty's response, whose text quotes that response back. A
                # CR/LF in it would forge a second log line; repr escapes both.
                logger.warning("PagerDuty unavailable: %r", e)
                caveats.append(
                    "PagerDuty is configured but did not answer, so this is the locally "
                    "stored rota rather than the live PagerDuty one."
                )
        else:
            caveats.append("Configure PAGERDUTY_API_KEY for live PagerDuty integration.")

        read = self._query_read(self.PK_ONCALL, max_items=100)
        shifts, source, live, store_note = self._store_rows(
            read,
            lambda item: OnCallShift.model_validate(json.loads(item["data"])),
            self._mem_oncall_schedule,
            "on-call shifts",
            "Shifts created now",
        )
        if store_note:
            caveats.append(store_note)

        now = datetime.utcnow()
        current_shifts = [s for s in shifts if s.start_time <= now <= s.end_time]
        current_shifts.sort(key=lambda s: (s.is_override, s.person.escalation_level))

        # A stored rota with nobody covering this hour is a real measurement, and the only
        # one a reader can act on ("we have a gap right now"). `live = len(shifts) > 0` said
        # the opposite, and got the other direction wrong too: whenever a failed write had
        # left rows in _mem_oncall_schedule it badged that unpersisted memory as live.
        if live and shifts and not current_shifts:
            caveats.append(
                f"{len(shifts)} shift(s) are stored but none covers the current time, so "
                "nobody is on call right now."
            )

        primary = current_shifts[0].person if current_shifts else None
        secondary = current_shifts[1].person if len(current_shifts) > 1 else None
        shift_ends = current_shifts[0].end_time if current_shifts else None

        return CurrentOnCallResponse(
            primary=primary,
            secondary=secondary,
            schedule_name=current_shifts[0].schedule_name if current_shifts else None,
            shift_ends_at=shift_ends,
            # Lets the UI tell "no rotation was ever configured" apart from "rotations
            # exist and none covers this hour". Only the second is a coverage gap worth
            # alarming on; without this the UI had to parse `note` prose to know which,
            # so it alarmed on both and told tenants with no rotation that they had an
            # uncovered on-call shift.
            shifts_defined=len(shifts),
            live=live,
            source=source,
            note=" ".join(caveats) if caveats else None,
        )

    def _fetch_pagerduty_oncall(self) -> CurrentOnCallResponse:
        """Fetch on-call from PagerDuty API."""
        url = "https://api.pagerduty.com/oncalls?time_zone=UTC"
        # safe_fetch rather than urlopen: urllib's redirect handler carries
        # Authorization onto whatever host a 302 names, so one redirect off
        # api.pagerduty.com would hand this token to that host. fetch drops the
        # header when the origin changes, and refuses a non-2xx the way urlopen did.
        try:
            data = safe_fetch.fetch_json(
                url,
                headers={
                    "Authorization": f"Token token={self.pagerduty_api_key}",
                    "Content-Type": "application/json",
                },
                timeout=10,
            )
        except SafeFetchError as e:
            # The caller logs str(e), which is only the stable reason; the transport
            # specifics live in .detail and are the part worth diagnosing from. %r on
            # detail because it can quote an upstream-supplied string.
            #
            # Re-raising is what keeps the fall-back honest: _fetch_current_oncall
            # publishes the stored rota with a caveat rather than an empty live answer.
            # That covers safe_fetch's response_too_large too - a body cut at the cap is
            # not a shorter rota, it is an unanswered call.
            logger.warning("PagerDuty fetch refused: %s (%r)", e.reason, e.detail)
            raise

        oncalls = data.get("oncalls", [])
        if not oncalls:
            return CurrentOnCallResponse(live=True, source="pagerduty")

        primary_oncall = oncalls[0]
        user = primary_oncall.get("user", {})
        primary = OnCallPerson(
            id=user.get("id", ""),
            name=user.get("name", ""),
            email=user.get("email", ""),
            escalation_level=primary_oncall.get("escalation_level", 1),
        )

        secondary = None
        if len(oncalls) > 1:
            sec_oncall = oncalls[1]
            sec_user = sec_oncall.get("user", {})
            secondary = OnCallPerson(
                id=sec_user.get("id", ""),
                name=sec_user.get("name", ""),
                email=sec_user.get("email", ""),
                escalation_level=sec_oncall.get("escalation_level", 2),
            )

        return CurrentOnCallResponse(
            primary=primary,
            secondary=secondary,
            schedule_name=primary_oncall.get("schedule", {}).get("summary"),
            shift_ends_at=_parse_datetime(primary_oncall.get("end")),
            live=True,
            source="pagerduty",
        )

    def get_oncall_schedule(self, weeks: int = 1) -> OnCallScheduleResponse:
        """Get on-call schedule for the week."""
        now = datetime.utcnow()
        week_start = now - timedelta(days=now.weekday())
        week_start = week_start.replace(hour=0, minute=0, second=0, microsecond=0)
        week_end = week_start + timedelta(weeks=weeks)

        read = self._query_read(self.PK_ONCALL, max_items=100)
        shifts, source, live, note = self._store_rows(
            read,
            lambda item: OnCallShift.model_validate(json.loads(item["data"])),
            self._mem_oncall_schedule,
            "on-call shifts",
            "Shifts created now",
        )

        # Filter to the week
        filtered = [
            s
            for s in shifts
            if s.start_time < week_end and s.end_time > week_start
        ]
        filtered.sort(key=lambda s: s.start_time)

        # An empty week drawn from a non-empty rota is its own state, and without this it
        # reads as the empty-store case _store_provenance already describes. The query above
        # is unwindowed; the week filter runs here. Appended, not assigned, so an
        # unpersisted-rows caveat from _store_rows survives alongside it.
        if live and shifts and not filtered:
            window = (
                f"{len(shifts)} shift(s) are stored but none falls in the requested week, "
                "so this empty week is a real zero."
            )
            note = f"{note} {window}" if note else window

        return OnCallScheduleResponse(
            shifts=filtered,
            week_start=week_start,
            week_end=week_end,
            live=live,
            source=source,
            note=note,
        )

    def get_escalation_policies(self) -> EscalationPoliciesResponse:
        """Get escalation policies."""
        read = self._query_read(self.PK_ONCALL_POLICY, max_items=50)
        policies, source, live, note = self._store_rows(
            read,
            lambda item: EscalationPolicy.model_validate(json.loads(item["data"])),
            self._mem_policies,
            "escalation policies",
            "Policies created now",
        )
        return EscalationPoliciesResponse(
            policies=policies,
            total=len(policies),
            live=live,
            source=source,
            note=note,
        )

    # =========================================================================
    # Changes
    # =========================================================================

    def create_change(
        self, req: ChangeRecordCreate
    ) -> ChangeRecord:
        """Create a change record."""
        change = ChangeRecord(**req.model_dump())

        item = {
            "pk": self.PK_CHANGE,
            "sk": f"{change.requested_at.isoformat()}#{change.id}",
            "id": change.id,
            **_scope_attrs(change.scope_use_case_id),
            "data": json.dumps(change.model_dump(mode="json")),
        }
        if not self._put_item(item):
            self._mem_changes.insert(0, change)

        invalidate_prefix(f"ops:changes:{self.table_name}:")
        # change_count_30d and cfr_pct are computed from these rows, and cfr_pct's DENOMINATOR
        # is the change count - so a new change that was not invalidated here moved the
        # published change-failure rate without the summary noticing for up to 300s.
        self._invalidate_derived_metrics()
        return change

    def _find_change(self, change_id: str) -> Tuple[Optional[ChangeRecord], Optional[str]]:
        """Locate a change record by id, returning (change, ddb_sort_key).

        The sort key is None when the record only exists in the in-memory fallback, so the
        writer knows where to persist - same contract as _find_breach, and the same reason for
        the _MAX_LOOKUP_SCAN ceiling rather than the 500 the display list uses: the sort key is
        "{requested_at}#{id}", so the id alone cannot build a Key, and a walk that stops short
        does not return a shorter list, it returns the wrong answer. Here that is worse than a
        404 - a truncated miss would be handed sort_key=None and APPEND a second in-memory copy
        of the change while the real DynamoDB row kept its old status.
        """
        read = self._query_read(self.PK_CHANGE, max_items=_MAX_LOOKUP_SCAN)
        for item in read.items:
            if item.get("id") == change_id:
                return ChangeRecord.model_validate(json.loads(item["data"])), item.get("sk")

        if read.truncated:
            logger.warning(
                "Change %s not found within the first %d rows of the CHANGE partition, which "
                "was truncated - treating as unstored, which risks a duplicate write.",
                change_id, _MAX_LOOKUP_SCAN,
            )

        change = next((c for c in self._mem_changes if c.id == change_id), None)
        return change, None

    def update_change_status(
        self,
        change_id: str,
        update: ChangeStatusUpdate,
        actor: Optional[str] = None,
    ) -> Optional[ChangeRecord]:
        """Move a change record along a legal status edge, appending an audit line.

        Returns None for an unknown id - the same not-found convention as update_incident, so
        the PATCH route turns it into a 404. An ILLEGAL transition is a different answer and
        raises ChangeTransitionError instead (mapped to 409): "no such change" and "that
        change exists and cannot go there" must not arrive identically, or an operator is told
        their record was deleted when it had merely already been deployed.

        Legality is enforced here rather than in the route because only this layer has the
        stored record, which makes the check atomic with the write rather than leaving a
        read-validate-write gap.

        Every status write goes through this one method because three things have to happen
        together or the audit trail is wrong: the transition must be legal, the actor and
        reason must be recorded, and the derived metrics must be invalidated -
        OperationsMetricsSummary.cfr_pct counts ROLLED_BACK rows, so a rollback moves a
        published KPI, and this is the only route that can produce one.
        """
        change, sort_key = self._find_change(change_id)
        if change is None:
            return None

        old_status = change.status
        new_status = update.status
        if new_status not in CHANGE_STATUS_TRANSITIONS.get(old_status, frozenset()):
            raise ChangeTransitionError(change_id, old_status, new_status)

        reason = (update.reason or "").strip()
        if new_status in CHANGE_STATUSES_REQUIRING_REASON and not reason:
            # ChangeStatusUpdate's own model_validator is the primary gate and answers 422.
            # This is the defensive copy for any caller that builds the payload in process
            # rather than over HTTP: an unexplained rejection or rollback is not an audit
            # record, and rolled_back is the numerator of a published failure rate.
            raise ValueError(
                f"A reason is required when setting a change to '{new_status.value}'."
            )

        # The caller's explicit actor wins, then the payload's fallback, then "unknown". The
        # route resolves the header first, so this ordering just refuses to invent a principal:
        # create_change's sibling defect was a hardcoded "user" that read like a real one, so
        # nobody noticed the attribution was missing.
        who = (actor or update.actor or "unknown").strip() or "unknown"
        now = datetime.utcnow()

        change.status = new_status
        if new_status == ChangeStatus.APPROVED:
            change.approved_by = who
        elif new_status == ChangeStatus.DEPLOYED:
            change.deployed_by = who
            change.deployed_at = now
        elif new_status == ChangeStatus.ROLLED_BACK:
            change.rollback_at = now

        # Appended, never replaced: `notes` is the change's trail and an approval must not
        # erase the text that justified the request. ChangeRecord has no timeline list of its
        # own (unlike Incident), so this string IS the audit log.
        audit_line = (
            f"[{now.isoformat(timespec='seconds')}] {who} changed status "
            f"{old_status.value} -> {new_status.value}"
            + (f": {reason}" if reason else "")
        )
        change.notes = f"{change.notes}\n{audit_line}".strip() if change.notes else audit_line

        item = {
            "pk": self.PK_CHANGE,
            # The existing sort key when the row is stored, so this UPDATES the record rather
            # than writing a second copy under a fresh key. requested_at never changes, so
            # recomputing it is equivalent - but only for rows this process wrote, and a row
            # persisted by an older schema may not match.
            "sk": sort_key or f"{change.requested_at.isoformat()}#{change.id}",
            "id": change.id,
            # Re-stated on the transition path for the same reason as update_incident: the put
            # replaces the item, so a change approved after being scoped would otherwise lose
            # its attribution at exactly the moment it becomes interesting.
            **_scope_attrs(change.scope_use_case_id),
            "data": json.dumps(change.model_dump(mode="json")),
        }
        if not self._put_item(item):
            for i, existing in enumerate(self._mem_changes):
                if existing.id == change.id:
                    self._mem_changes[i] = change
                    break
            else:
                # The row lives in DynamoDB but the write back failed. Held in memory so the
                # operator's action stays visible for the cool-off window, during which
                # _store_rows serves the memory list and reports the store as unreachable.
                # Once the table answers again its (stale) row wins and this copy is dropped by
                # the id-union - the same limitation _persist_breach has, and the reason a
                # failed write is logged by _put_item rather than only reflected in a list.
                self._mem_changes.insert(0, change)

        invalidate_prefix(f"ops:changes:{self.table_name}:")
        self._invalidate_derived_metrics()
        return change

    def list_changes(
        self,
        days: int = 30,
        limit: int = 50,
        page: int = 1,
        scope_use_case_id: Optional[str] = None,
    ) -> ChangesListResponse:
        """List change records. ONE timeline: platform changes AND model changes.

        Model changes are PROJECTED in from the model change log, which is their system of
        record (`GET /govern/models/changes`). They are not duplicated into this table; see
        `services.govern_model_change_service.project_to_ops_changes` for why a second write
        was rejected.

        `scope_use_case_id` narrows the timeline to one registered use case and makes the
        response a `ChangesListScopedResponse` carrying `scope_filter`. NOTE WHAT THAT MEANS
        FOR THE PROJECTED HALF: `project_to_ops_changes` constructs its `ChangeRecord`s
        without a scope, and the model change log has no field to carry one, so EVERY
        projected row is unattributed and no backfill can change that. They are counted in
        `scope_filter.unattributed` and named in the note. A malformed id raises ValueError -
        see `scope_filter_id`.
        """
        scope = scope_filter_id(scope_use_case_id)
        cache_key = f"ops:changes:{self.table_name}:{days}:{limit}:{page}"
        if scope:
            # See the comment in list_incidents. `invalidate_prefix("ops:changes:<table>:")`
            # in create_change / update_change_status already sweeps these, because the
            # segment is appended inside that prefix rather than in front of it.
            cache_key = f"{cache_key}:{_SCOPE_KEY_SEGMENT}:{scope}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_CHANGES,
            lambda: self._fetch_changes(days, limit, page, scope_use_case_id=scope),
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_model_changes(self) -> Tuple[List[ChangeRecord], bool, Optional[str]]:
        """Model changes projected onto this timeline: `(rows, measured, note)`.

        `measured=False` means the model change store did not answer, and the rows are then
        EMPTY rather than absent-and-unexplained -- the caller appends the note so the
        timeline says "model changes could not be read" instead of quietly omitting them,
        which would read as "no model has changed".

        WITH ONE EXCEPTION, AND IT IS NOT A WEAKENING. An UNCONFIGURED store
        (`APPROVAL_REQUESTS_TABLE_NAME` unset) carries NO note, because no model change can
        be RECORDED at all in that configuration -- so there is nothing to be missing from
        this timeline, and a caveat saying rows might be hidden would be unfalsifiable. The
        configuration fact itself is published where someone looking for model changes will
        read it: `GET /govern/models/changes` says "APPROVAL_REQUESTS_TABLE_NAME is unset,
        so no model change can be RECORDED at all".

        This is the invariant `tests/test_govern_operations_store_provenance.py` already
        defends ("a complete read has nothing to caveat"), and that gate caught the first
        version of this method violating it. A caveat that does not apply is its own kind of
        dishonesty -- the same reasoning `_query_read`'s exact `truncated` flag is built on.

        Never raises. A dead model-change store must not take down the platform change log.
        """
        try:
            from services.govern_model_change_service import (
                STORE_NOT_CONFIGURED,
                GovernModelChangeService,
                project_to_ops_changes,
            )

            svc = GovernModelChangeService(region=self.govern_region or self.region)
            scan = svc.scan_changes()
            if not scan.measured:
                if scan.store == STORE_NOT_CONFIGURED:
                    # Nothing can exist, so nothing is missing. See the docstring.
                    return [], False, None
                return (
                    [],
                    False,
                    (
                        "Model changes could NOT be read from the model change store "
                        f"({scan.store or 'read failed'}), so none appear on this timeline. "
                        "That is an unread store, not an absence of model changes."
                    ),
                )
            rows = project_to_ops_changes(scan.records)
            if scan.truncated:
                return (
                    rows,
                    True,
                    (
                        f"The model change store's bounded scan was truncated, so the "
                        f"{len(rows)} model change(s) merged here are a FLOOR."
                    ),
                )
            return rows, True, None
        except Exception as e:  # noqa: BLE001
            logger.warning(
                "Operations: model change projection failed: %s: %s", type(e).__name__, e
            )
            return (
                [],
                False,
                (
                    f"Model changes could NOT be projected onto this timeline "
                    f"({type(e).__name__}), so none appear here. Not an absence of model "
                    "changes."
                ),
            )

    def _fetch_changes(
        self,
        days: int,
        limit: int,
        page: int,
        include_model_changes: bool = True,
        scope_use_case_id: Optional[str] = None,
    ) -> ChangesListResponse:
        """The change timeline.

        `include_model_changes=False` is used by `_compute_metrics_summary` ONLY, and the
        reason is an honesty property rather than a performance one: see that method.
        """
        cutoff = datetime.utcnow() - timedelta(days=days)

        read = self._query_read(self.PK_CHANGE, max_items=500)
        changes, source, live, note = self._store_rows(
            read,
            lambda item: ChangeRecord.model_validate(json.loads(item["data"])),
            self._mem_changes,
            "change records",
            "Change records created now",
        )

        model_rows: List[ChangeRecord] = []
        if include_model_changes:
            # `_measured` is deliberately unused: the note already encodes the distinction
            # the caller needs (a read failure caveats, an unconfigured store does not), and
            # the honest flag for the PLATFORM half of this timeline is `live` below. A
            # second measured flag on the response would imply two independent provenances
            # for one list.
            model_rows, _model_measured, model_note = self._fetch_model_changes()
            changes = list(changes) + model_rows
            if model_note:
                note = f"{note} {model_note}" if note else model_note
            if model_rows:
                # Both numbers, per the standing rule that a count never travels without
                # its denominator - and the cfr caveat with them, because the summary
                # endpoint's change_count_30d is computed over the platform rows alone and a
                # reader comparing the two surfaces would otherwise see an unexplained gap.
                merge = (
                    f"{len(model_rows)} of these change records are MODEL changes projected "
                    "from the model change log (change_type='model'); their system of record "
                    "is GET /govern/models/changes and PATCH /operations/changes/{id} cannot "
                    "reach them. They are EXCLUDED from change_count_30d and cfr_pct on "
                    "/operations/metrics/summary: a projected row can never be ROLLED_BACK, "
                    "so including it would enlarge the change-failure rate's denominator "
                    "without ever being able to be its numerator."
                )
                note = f"{note} {merge}" if note else merge

        # Filter and sort
        filtered = [c for c in changes if c.requested_at >= cutoff]
        filtered.sort(key=lambda x: x.requested_at, reverse=True)

        # SCOPE FILTER, after the window pass so `scanned` is this request's own candidate
        # set. See the same block in _fetch_incidents for why that is the honest denominator
        # and why the filter runs over the parsed model.
        candidates = filtered
        coverage: Optional[ScopeFilterCoverage] = None
        projected_unattributed = 0
        if scope_use_case_id:
            coverage = _scope_coverage(
                scope_use_case_id, candidates, lambda c: c.scope_use_case_id
            )
            # PROJECTED MODEL CHANGES CANNOT EVER CARRY A SCOPE, so they are a PERMANENT
            # part of `unattributed` rather than a backfill gap, and the note has to say
            # which it is. Counted by identity against `model_rows` rather than by
            # `change_type == 'model'`, because change_type is a free-form `str` on
            # ChangeRecord (deliberately - see its docstring) and a stored platform row is
            # free to carry that value.
            projected_ids = {c.id for c in model_rows}
            projected_unattributed = sum(
                1
                for c in candidates
                if c.id in projected_ids and normalize_uc_id(c.scope_use_case_id) is None
            )
            filtered = [
                c
                for c in candidates
                if _scope_row_matches(c.scope_use_case_id, scope_use_case_id)
            ]

        total = len(filtered)
        start = (page - 1) * limit
        paginated = filtered[start : start + limit]

        # Rows exist but all predate the window. Distinct from an empty store, which
        # _store_provenance has already described, and from an unreadable one. Appended so
        # an unpersisted-rows caveat from _store_rows is not lost.
        #
        # `candidates`, not `filtered`, for the reason given at the same line in
        # _fetch_incidents: with a scope named, an empty `filtered` may be an attribution
        # fact rather than a window fact, and this sentence must not claim a cause it did
        # not measure. Unfiltered, `candidates is filtered`.
        if live and changes and not candidates:
            window = (
                f"{len(changes)} change record(s) are stored but none was requested within "
                f"the last {days} days, so the window count of 0 is a real zero."
            )
            note = f"{note} {window}" if note else window

        if coverage is not None:
            extra = None
            if projected_unattributed:
                extra = (
                    f"{projected_unattributed} of the unattributed records are MODEL changes "
                    "projected from the model change log, which has no field for a use case "
                    "at all - those can never become attributed, by any backfill."
                )
            scope_note = _scope_filter_note(coverage, "change records", extra)
            if scope_note:
                note = f"{note} {scope_note}" if note else scope_note

        fields: Dict[str, Any] = dict(
            changes=paginated,
            total=total,
            page=page,
            page_size=limit,
            live=live,
            source=source,
            note=note,
        )
        if coverage is None:
            return ChangesListResponse(**fields)
        return ChangesListScopedResponse(**fields, scope_filter=coverage)

    def get_pending_changes(self) -> PendingChangesResponse:
        """Get changes pending approval."""
        read = self._query_read(self.PK_CHANGE, max_items=200)
        changes, source, live, note = self._store_rows(
            read,
            lambda item: ChangeRecord.model_validate(json.loads(item["data"])),
            self._mem_changes,
            "change records",
            "Change records created now",
        )

        pending = [c for c in changes if c.status == ChangeStatus.PENDING]
        pending.sort(key=lambda x: x.requested_at)

        # Nothing awaiting approval is the DESIRABLE state on this endpoint, so it is the
        # one the old `live = len(items) > 0` was most likely to badge as a broken store.
        # An empty approval queue drawn from stored rows is a measurement, not a fallback.
        if live and changes and not pending:
            empty_queue = (
                f"{len(changes)} change record(s) are stored and none is awaiting approval, "
                "so the empty queue is a real zero."
            )
            note = f"{note} {empty_queue}" if note else empty_queue

        return PendingChangesResponse(
            changes=pending, total=len(pending), live=live, source=source, note=note
        )

    # =========================================================================
    # Metrics
    # =========================================================================

    def get_metrics_summary(self) -> MetricsSummaryResponse:
        """Get summary of key operations metrics."""
        cache_key = f"ops:metrics:summary:{self.table_name}"
        result, cached_at = get_or_load(
            cache_key, _TTL_METRICS, self._compute_metrics_summary, should_cache=lambda r: r.live
        )
        return self._add_cache_stamp(result, cached_at)

    def _compute_metrics_summary(self) -> MetricsSummaryResponse:
        """Compute operations metrics from incidents, changes, alerts."""
        # Get incidents for MTTR/MTTD
        incidents_resp = self._fetch_incidents(days=30)
        # `is not None` on both operands. `i.resolved_at and i.ttr_minutes` dropped any
        # incident with a measured ttr_minutes of 0.0 out of the mean entirely, because 0.0 is
        # falsy - so an instantly-resolved incident did not pull MTTR down, it disappeared from
        # the denominator and pushed MTTR UP. Same defect, same fix, as _fetch_incidents.
        resolved = [
            i
            for i in incidents_resp.incidents
            if i.resolved_at is not None and i.ttr_minutes is not None
        ]
        # None when nothing was resolved. 0.0 rendered "0m" in SUCCESS GREEN under a
        # Live badge — the most flattering possible reading of "no incident has ever
        # been resolved". mttd below already did this correctly; mttr did not.
        mttr = (
            sum(i.ttr_minutes for i in resolved) / len(resolved) if resolved else None
        )

        # MTTD. None when no incident carries a ttd_minutes value. create_incident is now that
        # field's writer, but only for incidents filed with an EXTERNAL detected_at - so this
        # stays null for a store full of hand-filed incidents, which is correct: the gap
        # between two of our own API calls is not a detection latency. Reporting 0.0 here made
        # the UI render a green "Excellent" 0-minute detection time under a Live badge.
        detected = [i for i in incidents_resp.incidents if i.ttd_minutes is not None]
        mttd = (
            sum(i.ttd_minutes for i in detected) / len(detected) if detected else None
        )

        # Get changes for CFR.
        #
        # MODEL CHANGES ARE DELIBERATELY EXCLUDED HERE, and the reason is an honesty
        # property, not performance. `cfr_pct` is ROLLED_BACK over all changes in the
        # window. A projected model change is written to this timeline with
        # status=DEPLOYED and there is no route that can ever move it to ROLLED_BACK
        # (PATCH /operations/changes/{id} resolves ids out of this table's CHANGE
        # partition, which the projection never writes to). So every projected row would
        # join the DENOMINATOR while being structurally incapable of joining the
        # NUMERATOR - diluting the published change-failure rate in the flattering
        # direction, by an amount that grows with the size of the model change log.
        #
        # `change_count_30d` keeps the same population for the same reason: publishing a
        # count whose denominator differs from the rate computed beside it is how two
        # numbers from one service come to disagree with a Live badge on both. The merged
        # timeline's own count is on GET /operations/changes, whose note states both
        # figures and this exclusion.
        changes_resp = self._fetch_changes(
            days=30, limit=500, page=1, include_model_changes=False
        )
        total_changes = len(changes_resp.changes)
        failed_changes = sum(
            1 for c in changes_resp.changes if c.status == ChangeStatus.ROLLED_BACK
        )
        # None with no changes tracked: a 0% change-failure rate is the best number
        # this summary can print, and printing it for an empty denominator turns "we
        # track no changes" into "we never break anything".
        cfr = (failed_changes / total_changes * 100) if total_changes > 0 else None

        # Get alerts for 24h count
        alerts_resp = self.get_active_alerts()

        # Get SLA compliance. With no SLA evaluated there is nothing to measure, so this is
        # None instead of 0% (which would read as total non-compliance under a Live badge
        # driven by incidents/changes). `overall_compliance_pct` is itself Optional now and
        # is already None in exactly that case; the `if sla_resp.slas` test is kept because
        # it is the same predicate _fetch_slas uses, so the two can only agree.
        sla_resp = self._fetch_slas()
        sla_compliance = sla_resp.overall_compliance_pct if sla_resp.slas else None

        # Fleet health right now - NOT availability over the 30-day window the rest of
        # this summary uses. pct_healthy is a snapshot ratio; nothing samples agent
        # health over time, so there is no window to report it against.
        #
        # None when there is nothing to measure: no agents discovered, or every agent
        # resolved to UNKNOWN health (which is the current state - the CloudWatch health
        # probe finds no datapoints, so every agent lands in `unknown`). Sending the
        # resulting 0.0 through would render a 0% total-outage figure under a Live badge
        # for a fleet whose health was never actually determined.
        #
        # That rule used to be re-applied here because pct_healthy was a plain float that
        # could not express "not measured". It now is Optional and _fetch_fleet_status
        # applies the identical gate at source, so this forwards the None instead of
        # re-deriving it - one rule, one place, no way for the two to drift apart.
        fleet_resp = self._fetch_fleet_status()
        fleet = fleet_resp.summary
        availability = fleet.pct_healthy

        summary = OperationsMetricsSummary(
            mttr_minutes=round(mttr, 1) if mttr is not None else None,
            mttd_minutes=round(mttd, 1) if mttd is not None else None,
            cfr_pct=round(cfr, 1) if cfr is not None else None,
            fleet_health_pct=round(availability, 1) if availability is not None else None,
            incident_count_30d=incidents_resp.total,
            change_count_30d=total_changes,
            alert_count_24h=alerts_resp.total,
            sla_compliance_pct=sla_compliance,
        )

        return MetricsSummaryResponse(
            summary=summary,
            live=incidents_resp.live or changes_resp.live,
            source="computed",
        )

    def get_metrics_trends(self, days: int = 30) -> MetricsTrendsResponse:
        """Get historical trends for key metrics."""
        cache_key = f"ops:metrics:trends:{self.table_name}:{days}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_METRICS,
            lambda: self._compute_metrics_trends(days),
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _compute_metrics_trends(self, days: int) -> MetricsTrendsResponse:
        """Compute historical trends."""
        now = datetime.utcnow()
        start = now - timedelta(days=days)

        # Get all incidents in range
        incidents_resp = self._fetch_incidents(days=days, limit=1000)

        # Group incidents by day for trend
        incident_by_day: Dict[str, int] = defaultdict(int)
        for inc in incidents_resp.incidents:
            day = inc.created_at.strftime("%Y-%m-%d")
            incident_by_day[day] += 1

        incident_trend = MetricsTrend(
            metric_name="incident_count",
            unit="count",
            points=[
                MetricsTrendPoint(
                    timestamp=datetime.strptime(day, "%Y-%m-%d"),
                    value=float(count),
                )
                for day, count in sorted(incident_by_day.items())
            ],
        )

        # MTTR trend (weekly buckets)
        mttr_by_week: Dict[str, List[float]] = defaultdict(list)
        for inc in incidents_resp.incidents:
            # `if inc.ttr_minutes:` was the third instance of the falsy-zero defect: a week in
            # which every incident was resolved instantly produced no MTTR point at all, so the
            # best week on the chart was indistinguishable from a week with no data.
            if inc.ttr_minutes is not None:
                week = (inc.created_at - timedelta(days=inc.created_at.weekday())).strftime(
                    "%Y-%m-%d"
                )
                mttr_by_week[week].append(inc.ttr_minutes)

        mttr_trend = MetricsTrend(
            metric_name="mttr",
            unit="minutes",
            points=[
                MetricsTrendPoint(
                    timestamp=datetime.strptime(week, "%Y-%m-%d"),
                    value=round(sum(vals) / len(vals), 1),
                )
                for week, vals in sorted(mttr_by_week.items())
            ],
        )

        return MetricsTrendsResponse(
            trends=[incident_trend, mttr_trend],
            period_start=start,
            period_end=now,
            live=incidents_resp.live,
            source="computed",
        )

    # =========================================================================
    # Capacity
    # =========================================================================

    def get_capacity_quotas(
        self, service_code: str = "bedrock"
    ) -> CapacityQuotasResponse:
        """Get service quotas with usage."""
        cache_key = f"ops:capacity:quotas:{self.govern_region}:{service_code}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_CAPACITY,
            lambda: self._fetch_capacity_quotas(service_code),
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_capacity_quotas(self, service_code: str) -> CapacityQuotasResponse:
        """Fetch quotas from Service Quotas API, with usage read in PARALLEL.

        WHAT WAS ACTUALLY SLOW (measured, after one wrong guess)
        --------------------------------------------------------
        This endpoint took **32.7 seconds** cold -- the slowest call in the AI Ops surface by
        a factor of three, and the reason the operations view felt like it hung.

        The obvious suspect was the N+1: one synchronous CloudWatch `get_metric_statistics`
        per quota, issued from inside the pagination loop. It was not the cause. Timing the
        pagination in isolation against the same account: `list_service_quotas` alone took
        **21-23 seconds across 135 pages** for `bedrock`'s 1,106 quotas, which is the entire
        cost. botocore's default page size for this operation returns only ~8 items.

        So the fix is `PaginationConfig={"PageSize": 100}` -- 27 pages and 4.88s, a 4.3x
        saving. The usage lookups are fanned out over a bounded pool as well, which is a
        correct improvement but a small one; it is kept because the calls are independent and
        there is no reason to serialise them.

        A NUMBER THAT LOOKS WRONG AND IS NOT
        ------------------------------------
        105 quotas carry a UsageMetric, all 105 lookups succeed, and only ~4 report non-zero
        usage. Those zeros are genuine measurements, not swallowed failures. The ~1,000
        quotas with no UsageMetric are the ones whose 0% means "nothing publishes this",
        and `note` says so, because a capacity dashboard showing a wall of 0% invites exactly
        the wrong conclusion. Distinguishing the two in the UI would need `usage`/`usage_pct`
        to become Optional on QuotaUsage -- the treatment `sla_compliance_pct` already gets --
        plus frontend work. Out of scope here.
        """
        try:
            raw: List[Dict[str, Any]] = []
            paginator = self._sq().get_paginator("list_service_quotas")
            # PageSize is the whole fix. botocore's default page size for this operation
            # returns ~8 quotas per call, so `bedrock`'s 1,106 quotas took 135 round-trips
            # and 21-23 seconds. Measured against the same account: 135 pages / 21.02s at the
            # default, 27 pages / 4.88s at PageSize=100 -- a 4.3x saving for one argument.
            for page in paginator.paginate(
                ServiceCode=service_code, PaginationConfig={"PageSize": 100}
            ):
                raw.extend(page.get("Quotas", []))

            # Fan out only the quotas that actually carry a UsageMetric; the rest have
            # nothing to call and never did.
            with_metric = [q for q in raw if q.get("UsageMetric")]
            usage_by_code: Dict[str, float] = {}
            failed = 0
            if with_metric:
                def _usage(q: Dict[str, Any]) -> Tuple[str, Optional[float]]:
                    try:
                        return q.get("QuotaCode", ""), self._get_quota_usage(q["UsageMetric"])
                    except Exception:
                        # Swallowed as before to keep the response shape, but COUNTED now:
                        # silently returning 0.0 for a failed read is how a quota that could
                        # not be measured comes to look like a quota with plenty of headroom.
                        return q.get("QuotaCode", ""), None

                with ThreadPoolExecutor(max_workers=16) as pool:
                    for code, val in pool.map(_usage, with_metric):
                        if val is None:
                            failed += 1
                        else:
                            usage_by_code[code] = val

            quotas = []
            for q in raw:
                quota_value = q.get("Value", 0)
                usage = usage_by_code.get(q.get("QuotaCode", ""), 0.0)
                usage_pct = (usage / quota_value * 100) if quota_value > 0 else 0
                quotas.append(
                    QuotaUsage(
                        quota_code=q.get("QuotaCode", ""),
                        quota_name=q.get("QuotaName", ""),
                        service_code=service_code,
                        service_name=q.get("ServiceName", service_code),
                        value=quota_value,
                        usage=usage,
                        usage_pct=round(usage_pct, 1),
                        unit=q.get("Unit", "None"),
                        adjustable=q.get("Adjustable", False),
                        global_quota=q.get("GlobalQuota", False),
                        region=self.govern_region,
                    )
                )

            # Sort by usage percentage descending
            quotas.sort(key=lambda x: x.usage_pct, reverse=True)

            critical = sum(1 for q in quotas if q.usage_pct >= 90)
            warning = sum(1 for q in quotas if 75 <= q.usage_pct < 90)

            measured = len(usage_by_code)
            note = (
                f"{len(quotas)} quota(s) for '{service_code}' in {self.govern_region}. "
                f"{len(with_metric)} carry a usage metric: {measured} were read"
                + (f", {failed} could not be" if failed else "")
                + f". The other {len(quotas) - len(with_metric)} publish no usage metric at "
                "all, so their 0% means nothing measures them -- not that the capacity is idle."
            )

            return CapacityQuotasResponse(
                quotas=quotas,
                total=len(quotas),
                critical_count=critical,
                warning_count=warning,
                live=True,
                source="service-quotas",
                note=note,
            )
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"Service Quotas unavailable: {e}")
            return CapacityQuotasResponse(
                quotas=[],
                total=0,
                live=False,
                source="service-quotas-unavailable",
                note="Service Quotas API unreachable - check credentials.",
            )

    def _get_quota_usage(self, usage_metric: dict) -> float:
        """Get current usage for a quota from CloudWatch."""
        namespace = usage_metric.get("MetricNamespace", "")
        metric_name = usage_metric.get("MetricName", "")
        dimensions = [
            {"Name": k, "Value": v}
            for k, v in usage_metric.get("MetricDimensions", {}).items()
        ]

        resp = self._cw().get_metric_statistics(
            Namespace=namespace,
            MetricName=metric_name,
            Dimensions=dimensions,
            StartTime=datetime.utcnow() - timedelta(hours=1),
            EndTime=datetime.utcnow(),
            Period=3600,
            Statistics=["Maximum"],
        )

        datapoints = resp.get("Datapoints", [])
        if datapoints:
            return datapoints[0].get("Maximum", 0)
        return 0.0

    def get_capacity_alerts(self, threshold_pct: float = 75.0) -> CapacityAlertsResponse:
        """Get alerts for quotas approaching limits."""
        quotas_resp = self.get_capacity_quotas()

        alerts = []
        for q in quotas_resp.quotas:
            if q.usage_pct >= threshold_pct:
                severity = (
                    AlertSeverity.CRITICAL
                    if q.usage_pct >= 90
                    else AlertSeverity.HIGH
                    if q.usage_pct >= 80
                    else AlertSeverity.MEDIUM
                )

                alerts.append(
                    QuotaAlert(
                        quota_code=q.quota_code,
                        quota_name=q.quota_name,
                        service_code=q.service_code,
                        current_usage_pct=q.usage_pct,
                        threshold_pct=threshold_pct,
                        severity=severity,
                        message=f"{q.quota_name} at {q.usage_pct}% of limit ({q.usage}/{q.value} {q.unit})",
                    )
                )

        alerts.sort(key=lambda x: x.current_usage_pct, reverse=True)

        return CapacityAlertsResponse(
            alerts=alerts, total=len(alerts), live=quotas_resp.live, source="computed"
        )

    # =========================================================================
    # SSM Fleet Manager (READ-ONLY)
    #
    # These methods surface the Systems Manager fleet for governance review:
    # managed instances, the document/runbook catalog, and Run Command
    # history. They are strictly read-only: only describe_instance_information,
    # list_documents, and list_commands are called. No send_command,
    # start_automation_execution, or any other mutating SSM API is used.
    # =========================================================================

    def get_ssm_managed_instances(self) -> SsmManagedInstancesResponse:
        """List SSM managed instances (read-only)."""
        cache_key = f"ops:ssm:instances:{self.govern_region}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_SSM,
            self._fetch_ssm_managed_instances,
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_ssm_managed_instances(self) -> SsmManagedInstancesResponse:
        """Fetch managed instances via describe_instance_information."""
        try:
            instances: List[SsmManagedInstance] = []
            paginator = self._ssm().get_paginator("describe_instance_information")
            for page in paginator.paginate():
                for info in page.get("InstanceInformationList", []):
                    instances.append(
                        SsmManagedInstance(
                            instance_id=info.get("InstanceId", ""),
                            name=info.get("Name") or info.get("ComputerName"),
                            ping_status=info.get("PingStatus", "Unknown"),
                            platform_type=info.get("PlatformType"),
                            platform_name=info.get("PlatformName"),
                            agent_version=info.get("AgentVersion"),
                            ip_address=info.get("IPAddress"),
                            resource_type=info.get("ResourceType"),
                            last_ping_at=info.get("LastPingDateTime"),
                        )
                    )
            online = sum(1 for i in instances if i.ping_status == "Online")
            return SsmManagedInstancesResponse(
                instances=instances,
                total=len(instances),
                online_count=online,
                live=True,
                source="ssm",
            )
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"SSM describe_instance_information unavailable: {e}")
            return SsmManagedInstancesResponse(
                instances=[],
                total=0,
                online_count=0,
                live=False,
                source="ssm-unavailable",
                note="SSM managed instances unreachable - check credentials/permissions.",
            )

    def get_ssm_runbooks(self) -> SsmRunbooksResponse:
        """List SSM documents / runbooks (read-only)."""
        cache_key = f"ops:ssm:runbooks:{self.govern_region}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_SSM_DOCS,
            self._fetch_ssm_runbooks,
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_ssm_runbooks(self, max_docs: int = _SSM_DOC_CAP) -> SsmRunbooksResponse:
        """Fetch Command/Automation documents via list_documents.

        Includes Self- and Amazon-owned Command and Automation documents, bounded by BOTH
        an item cap and a wall-clock deadline, with the bound DISCLOSED on the response.

        Three things changed here, and the reasons are not interchangeable:

        1. `PaginationConfig={"MaxItems": ...}` instead of hand-breaking out of the page
           loop on `len(docs) >= max_docs`. Breaking out by hand leaves
           `PageIterator.resume_token` as None whether or not more data existed, so a
           hand-bounded walk CANNOT detect its own truncation (measured against botocore and
           documented in `core/aws_paging`). Letting the iterator stop itself is what makes
           `resume_token` meaningful. Crucially, an account holding exactly `max_docs`
           documents yields `resume_token is None` and is correctly reported as EXACT — a
           `len(docs) >= max_docs` test reports that same account as truncated, and the two
           cases are different claims.

        2. A `time.monotonic()` deadline across the whole walk. `ListDocuments` over
           Amazon-owned documents is thousands of items on any account; the item cap alone
           bounds the response size but not the request duration.

        3. Notes are MERGED, not assigned. The old code set `note` from a single
           `if len(docs) >= max_docs`, so the cap message was the only thing this field
           could carry and a deadline stop had nowhere to report. Two disclosures can now
           coexist, which matters because `get_ssm_runbooks` also appends a cache stamp to
           the same field.

        The two owners are walked in order and share one budget. `Self` first on purpose:
        it is the small set, it is the one an operator authored, and it is the one that must
        survive a budget that runs out. An owner never reached is a truncation, not an
        absence.
        """
        try:
            docs: List[SsmRunbookDoc] = []
            truncated = False
            timed_out = False
            owners_skipped: List[str] = []
            deadline = time.monotonic() + _SSM_DOC_BUDGET_S

            for owner in ("Self", "Amazon"):
                remaining = max_docs - len(docs)
                if remaining <= 0:
                    # The cap was filled by an earlier owner. More documents exist for this
                    # one and were never requested, which is a floor however the paginator
                    # for the previous owner ended.
                    owners_skipped.append(owner)
                    truncated = True
                    continue
                if time.monotonic() >= deadline:
                    owners_skipped.append(owner)
                    truncated = True
                    timed_out = True
                    continue

                paginator = self._ssm().get_paginator("list_documents")
                page_iter = paginator.paginate(
                    Filters=[
                        {"Key": "Owner", "Values": [owner]},
                        {"Key": "DocumentType", "Values": ["Command", "Automation"]},
                    ],
                    PaginationConfig={"MaxItems": remaining},
                )
                owner_timed_out = False
                for page in page_iter:
                    for d in page.get("DocumentIdentifiers", []):
                        docs.append(
                            SsmRunbookDoc(
                                name=d.get("Name", ""),
                                document_type=d.get("DocumentType", ""),
                                document_format=d.get("DocumentFormat"),
                                owner=mask_account_id(d.get("Owner")),
                                platform_types=d.get("PlatformTypes", []) or [],
                                target_type=d.get("TargetType"),
                                default_version=d.get("DocumentVersion"),
                            )
                        )
                    if time.monotonic() >= deadline:
                        # Stopping here forfeits resume_token for this owner (see the
                        # aws_paging note), so the truncation is recorded explicitly
                        # instead of being read back off the iterator.
                        owner_timed_out = True
                        truncated = True
                        timed_out = True
                        break
                if not owner_timed_out and page_iter.resume_token is not None:
                    # botocore stopped the walk at MaxItems and holds a token it declined
                    # to follow: documents genuinely remain.
                    truncated = True

            command_count = sum(1 for d in docs if d.document_type == "Command")
            automation_count = sum(1 for d in docs if d.document_type == "Automation")

            notes: List[str] = []
            if truncated:
                notes.append(
                    f"The Command/Automation document walk stopped after {len(docs)} "
                    f"document(s) (Self + Amazon owned), so every count here is a floor "
                    f"rather than a total."
                )
            if timed_out:
                notes.append(
                    f"It stopped on the {_SSM_DOC_BUDGET_S:.0f}s read budget, so how many "
                    f"documents were missed is unknown, not zero."
                )
            if owners_skipped:
                notes.append(
                    f"No documents were read for owner(s) {', '.join(owners_skipped)}; "
                    f"their absence from this catalogue is a gap in the read, not a fact "
                    f"about the account."
                )
            return SsmRunbooksResponse(
                runbooks=docs,
                total=len(docs),
                command_count=command_count,
                automation_count=automation_count,
                truncated=truncated,
                scanned=len(docs),
                live=True,
                source="ssm:ListDocuments (Self + Amazon, Command + Automation)",
                note=" ".join(notes) if notes else None,
            )
        except (BotoCoreError, ClientError) as e:
            logger.warning("SSM list_documents unavailable: %s", mask_account_id(str(e)))
            # Not a measured empty catalogue. `live=False` is what keeps this out of the
            # cache (`should_cache=lambda r: r.live`) and keeps the frontend from reading
            # `total: 0` as "this account has no remediation documents". `truncated` is
            # False because nothing was bounded — nothing was read at all.
            return SsmRunbooksResponse(
                runbooks=[],
                total=0,
                command_count=0,
                automation_count=0,
                truncated=False,
                scanned=0,
                live=False,
                source="ssm-unavailable",
                note="SSM document catalog unreachable - check credentials/permissions.",
            )

    def get_ssm_command_history(self, days: int = 7) -> SsmCommandHistoryResponse:
        """Get SSM Run Command execution history (read-only)."""
        cache_key = f"ops:ssm:commands:{self.govern_region}:{days}"
        result, cached_at = get_or_load(
            cache_key,
            _TTL_SSM,
            lambda: self._fetch_ssm_command_history(days),
            should_cache=lambda r: r.live,
        )
        return self._add_cache_stamp(result, cached_at)

    def _fetch_ssm_command_history(self, days: int) -> SsmCommandHistoryResponse:
        """Fetch command invocations via list_commands over the window."""
        try:
            invoked_after = (datetime.utcnow() - timedelta(days=days)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
            commands: List[SsmCommandRecord] = []
            paginator = self._ssm().get_paginator("list_commands")
            page_iter = paginator.paginate(
                Filters=[{"key": "InvokedAfter", "value": invoked_after}]
            )
            for page in page_iter:
                for c in page.get("Commands", []):
                    targets = c.get("TargetCount")
                    if targets is None:
                        targets = len(c.get("InstanceIds", []) or [])
                    commands.append(
                        SsmCommandRecord(
                            command_id=c.get("CommandId", ""),
                            document_name=c.get("DocumentName", ""),
                            status=c.get("Status", "Unknown"),
                            targets_count=int(targets or 0),
                            requested_at=c.get("RequestedDateTime"),
                            completed_at=None,  # not provided by list_commands
                            comment=c.get("Comment") or None,
                            error_count=c.get("ErrorCount"),
                        )
                    )
            commands.sort(
                key=lambda x: x.requested_at.timestamp() if x.requested_at else 0.0,
                reverse=True,
            )
            return SsmCommandHistoryResponse(
                commands=commands,
                total=len(commands),
                live=True,
                source="ssm",
            )
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"SSM list_commands unavailable: {e}")
            return SsmCommandHistoryResponse(
                commands=[],
                total=0,
                live=False,
                source="ssm-unavailable",
                note="SSM command history unreachable - check credentials/permissions.",
            )

    # =========================================================================
    # Helpers
    # =========================================================================

    def _add_cache_stamp(self, result, cached_at: float):
        """Add cache timestamp to response."""
        if not getattr(result, "live", False):
            return result
        age = time.time() - cached_at
        if age < 2:
            return result
        stamp = f"Cached {int(age)}s ago"
        # ttl_cache hands back the object it still holds, so mutating result.note
        # would append a stamp per hit and grow the cached note without bound.
        # model_copy swaps only this top-level scalar, leaving the cache entry intact.
        note = f"{result.note} - {stamp}" if result.note else stamp
        return result.model_copy(update={"note": note})

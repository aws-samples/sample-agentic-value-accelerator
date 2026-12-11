"""Govern Compliance service — DynamoDB-backed control attestations.

Storage scheme (single-table):
    pk = "COMPLIANCE#<framework_id>"    sk = "<control_id>"  -> attestation
    pk = "EVIDENCE#<framework_id>#<control_id>"  sk = "<evidence_id>" -> evidence

Supports:
- Manual attestation updates (pass/fail/in-progress)
- Evidence attachment (links, S3 URLs)
- Auto-detection from AWS services (guardrails, config rules, etc.)
- Audit trail of changes

Falls back to in-memory storage when DynamoDB table not provisioned.
"""

from __future__ import annotations

import logging
import time
import uuid
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Dict, List, Optional, Sequence, Set, Tuple

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import BotoCoreError, ClientError

from core.ai_alarm_scope import (
    AGENTCORE_ALARM_NAMESPACE_PREFIX,
    AI_ALARM_NAMESPACE_PREFIXES,
    AI_ALARM_NAMESPACES,
    CONSUMPTION_METRIC_WORDS,
    alarm_metric_names,
    alarm_namespaces,
    is_agentcore_alarm,
    is_ai_alarm,
    is_ai_namespace,
    is_consumption_alarm,
)
from core.aws_paging import PageResult, paginate_bounded
# The per-agent guardrail measurement and the single verdict table over it, shared with
# govern_controls_service._evaluate_bedrock_guardrails. See core/guardrail_coverage.py: this
# path is the dangerous half of that pair, because its verdict is PERSISTED as an attestation
# of record rather than recomputed on every read.
from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    COVERAGE_OUTCOME_PASS,
    NO_GUARDRAIL_IN_ACCOUNT,
    GuardrailCoverage,
    coverage_evidence_phrase,
    coverage_verdict,
    derive_guardrail_coverage,
)
#: The three RE-POINTED HKMA ART verdicts, shared with
#: govern_controls_service's `agent-inventory` / `audit-posture` / `macie` evaluators for
#: exactly the reason core/guardrail_coverage.py is shared: the frontend checklist drives
#: the other path, and until both paths ran one derivation the checklist tab could render a
#: green existence-proxy verdict beside the FAIL this path had already stored. The ladders,
#: the measurement shapes and the "what this cannot see" sentences live there; only the
#: AWS/aggregator call, the ControlStatus mapping and the per-kind wording stay here.
from core.hkma_art_verdicts import (
    ACCOUNTABILITY_SCOPE_NOTE,
    AUDIT_IMMUTABILITY_CONTROLS,
    AUDIT_LIFECYCLE_NOTE,
    INVENTORY_RESTRICTION_NOTE,
    INVOCATION_LOG_BUCKET_PREFIX,
    KILLSWITCH_APPLICABILITY_NOTE,
    KILLSWITCH_SCOPE_NOTE,
    MACIE_SCOPE_NOTE,
    MONITORING_INTERMEDIATE_STEP_NOTE,
    TESTING_SCOPE_NOTE,
    THIRD_PARTY_SCOPE_NOTE,
    VERDICT_ACCOUNTABILITY_NOT_MEASURED,
    VERDICT_ACCOUNTABILITY_PARTIALLY_RESOLVABLE,
    VERDICT_ACCOUNTABILITY_UNRESOLVABLE,
    VERDICT_AUDIT_LOGGING_ABSENT,
    VERDICT_AUDIT_LOGGING_UNDETERMINED,
    VERDICT_AUDIT_RECORDS_MUTABLE,
    VERDICT_INVENTORY_AGENTS_OUTSIDE,
    VERDICT_INVENTORY_EMPTY_FLEET,
    VERDICT_INVENTORY_PARTIAL_COVERAGE,
    VERDICT_KILLSWITCH_ARMABLE_AND_EXERCISED,
    VERDICT_KILLSWITCH_COVERAGE_UNPROVEN,
    VERDICT_KILLSWITCH_NOT_MEASURED,
    VERDICT_KILLSWITCH_ROLE_NOT_ARMABLE,
    VERDICT_MACIE_DISCOVERY_NOT_RUNNING,
    VERDICT_MACIE_UNMASKED_DATA_FOUND,
    VERDICT_MONITORING_AGENTCORE_PRESENT,
    VERDICT_MONITORING_NO_AI_ALARM,
    VERDICT_TESTING_NONE_EVIDENCED,
    VERDICT_TESTING_NOT_MEASURED,
    VERDICT_TESTING_PARTIAL_LIMBS,
    VERDICT_THIRD_PARTY_CONCENTRATED,
    VERDICT_THIRD_PARTY_PARTIAL,
    AuditRecordsPosture,
    InventoryCensus,
    KillSwitchContainment,
    OwnerAccountability,
    TestingAssurance,
    ThirdPartyRisk,
    accountability_coverage_phrase,
    accountability_granularity_phrase,
    accountability_method_phrase,
    audit_control_actions_phrase,
    audit_records_verdict,
    audit_roll_up_phrase,
    derive_audit_records,
    derive_inventory_census,
    derive_killswitch_containment,
    derive_macie_exposure,
    derive_monitoring_posture,
    derive_owner_accountability,
    derive_testing_assurance,
    derive_third_party_risk,
    inventory_coverage_phrase,
    inventory_dangling_phrase,
    inventory_verdict,
    killswitch_coverage_phrase,
    killswitch_exercise_phrase,
    killswitch_verdict,
    macie_own_sink_phrase,
    macie_types_phrase,
    macie_verdict,
    monitoring_allowlist_phrase,
    monitoring_estate_phrase,
    monitoring_scope_phrase,
    monitoring_verdict,
    owner_accountability_verdict,
    testing_coverage_phrase,
    testing_measured_phrase,
    testing_verdict,
    third_party_due_diligence_phrase,
    third_party_risks_phrase,
    third_party_verdict,
)
#: The AWS RAI Lens join, shared with govern_controls_service's `rai-posture` evaluator for
#: exactly the reason the two imports above are shared. `aws-rai-lens` measured 0 of its 35
#: controls while the eight-dimension Responsible-AI posture it could be evidenced from was
#: already published live; this module owns the control -> signal registry, the verdict
#: ladder over it, and the evidence string, so the rendered verdict and the PERSISTED one
#: cannot differ. The grading-vs-context rule it enforces is core/rai_dimension_verdicts's.
from core.rai_control_verdicts import (
    RAI_AUTODETECT_SOURCE,
    RAI_CONTROL_CLAIMS,
    RAI_FRAMEWORK_ID,
    VERDICT_RAI_NOT_MEASURED,
    VERDICT_RAI_SIGNAL_ABSENT,
    VERDICT_RAI_SIGNAL_NOT_GRADING,
    RaiSignalView,
    derive_rai_signals,
    rai_control_verdict,
    rai_evidence,
    rai_posture_region,
)
from core.security_utils import mask_account_id, mask_arn_in_text
from core.compliance_catalog import is_known_control
from core import aws_clients
from models.govern_compliance import (
    AutoDetectedAttestationUpdate,
    AutoDetectionResult,
    CompliancePosture,
    ControlAttestation,
    ControlAttestationUpdate,
    ControlStatus,
    Evidence,
    EvidenceCreate,
    EvidenceType,
    FrameworkSummary,
)
# Imported at module scope, and verified acyclic before doing so: govern_fleet_service
# imports only core/*, models/* and services.use_case_scope_resolver (whose own closure is
# core/* plus services.govern_data_source_probes). Nothing in it imports this module - the
# only reference anywhere is a docstring mention in core/guardrail_coverage.py - so the
# per-agent measurement can be joined directly rather than through a deferred import.
from services.govern_fleet_service import GovernFleetService
# The three measurement services the HKMA ART arms join. Same acyclicity check: each of
# these imports ONLY core/* , models/* and third-party packages - not one `services.`
# import between them - so none can reach back here. Verified by reading their import
# blocks, not assumed from the layering convention.
from services.govern_audit_posture_service import (
    GovernAuditPostureService,
    audit_evidence_table_names,
)
from services.govern_macie_service import GovernMacieService
from services.govern_pii_posture_service import GovernPiiPostureService
# The eight-dimension Responsible-AI posture the aws-rai-lens arm joins. Acyclicity checked
# the same way as the three above, by reading its import block rather than trusting the
# layering convention: at MODULE scope it imports only core/* and models/*, and every one of
# the five AVA measurements it reuses (fleet, PII posture, Automated Reasoning, audit
# posture, kill-switch probe) is a function-local import inside the method that needs it. So
# nothing in its closure can reach back here.
from services.govern_rai_posture_service import GovernRaiPostureService

logger = logging.getLogger(__name__)

# The shared verdict outcome, rendered in the vocabulary of a STORED attestation.
# ControlStatus has no "partial", and IN_PROGRESS is the honest landing place for it: the
# prerequisite exists and the coverage question is open, which is neither a pass nor an
# attested gap. The ladder that picks the outcome lives in core/guardrail_coverage.py and is
# shared with the evaluate path, so the two cannot drift on what a PASS costs.
_ATTESTATION_STATUS_BY_OUTCOME = {
    COVERAGE_OUTCOME_PASS: ControlStatus.PASS,
    COVERAGE_OUTCOME_FAIL: ControlStatus.FAIL,
    COVERAGE_OUTCOME_PARTIAL: ControlStatus.IN_PROGRESS,
}

# Confidence ceiling for a verdict that rests on ONE layer of a control that demands
# several. HKMA ART R.5.3 is the explicit case: its own text says institutions "should not
# rely solely on model instructions or filters", so a guardrail-coverage measurement is
# partial evidence for it however cleanly that measurement itself was taken. The shared
# ladder's 0.85/0.9 is confidence in the COVERAGE claim; this is confidence in the CONTROL
# claim, and the second is necessarily the smaller of the two.
_HKMA_LAYERED_EVIDENCE_CAP = 0.7

# How long a DynamoDB failure keeps this service on the in-memory fallback before the next
# request is allowed to re-probe the table.
#
# _table_ok used to be a one-way latch: the FIRST failure of any kind - a throttle, an
# expired credential mid-refresh, a few dropped packets - pinned the whole PROCESS to the
# in-memory dict for the rest of its life. Every attestation written after that answered 200
# and then vanished on the next restart, which is the same silent data loss the region fix
# in this file addressed, just triggered by a blip instead of a config error. Re-probing
# bounds a transient failure to this window instead of forever.
#
# The tradeoff is why this is 60s rather than 0. The probe is a DescribeTable call, so a
# HARD condition - table genuinely absent, IAM denied - would otherwise cost one control
# plane API call per request, forever. DescribeTable is throttled on a low account-wide
# limit shared with every other table, so hammering it during a real outage makes the outage
# worse for unrelated callers. 60s is short enough that a blip self-heals inside a single
# page refresh cycle, and long enough that a permanent misconfiguration costs ~1 call/minute
# instead of ~1 call/request.
_TABLE_RECHECK_COOLOFF_SECONDS = 60.0

# Per-request page sizes for auto-detection reads, each the API's real maximum rather than a
# round number. Verified against the botocore 1.43.10 service models.
_IAM_POLICY_PAGE = 1000       # iam:ListPolicies MaxItems max
_SECRETS_PAGE = 100           # secretsmanager:ListSecrets MaxResults max
_ALARM_PAGE = 100             # cloudwatch:DescribeAlarms MaxRecords max
_GUARDRAIL_PAGE = 1000        # bedrock:ListGuardrails maxResults max
_AGENT_PAGE = 1000            # bedrock-agent:ListAgents maxResults max
# config:DescribeConfigRules and apigateway:GetRestApis are deliberately absent. Neither
# declares a max in the service model, and this file must not be the place that guesses one -
# an over-max value is not rejected by botocore (its range_check() validates a parameter's
# min and never its max), so a guess would either be silently clamped or raise at runtime.
# Both are paged to completion at the service's own default page size instead, which makes
# the count exact without asserting a limit nobody here verified.

# Bound on any single auto-detection walk. Evidence counts are one line of text on a
# dashboard; none of them justifies an unbounded walk of a large account, and hitting the
# bound is disclosed by _count_phrase rather than swallowed.
_DETECT_MAX_ITEMS = 2000
_DETECT_BUDGET_S = 10.0

# Bounded fan-out caps for the per-resource measurements probes 2, 6 and 9 now make.
#
# Each of those turns one probe into a walk over resources, which is precisely the shape that
# GIL-starved this API once already, so every walk gets a small cap AND a wall-clock deadline.
# The cap is DISCLOSED in the evidence string whenever it bites: "throttling is configured on
# 3 of 3 stages examined" and "... on 3 of 300" are different claims and only the second
# needs the hedge. Same reasoning as `_count_phrase`.
_TRAIL_SCAN_CAP = 10          # cloudtrail:GetTrailStatus (+GetEventSelectors) per trail
_API_STAGE_SCAN_CAP = 10      # apigateway:GetStages per REST API
_BUDGET_ACTION_SCAN_CAP = 5   # budgets:DescribeBudgetActionsForBudget per budget
# Existence test only - the first page proves an action exists. Bounded anyway so a budget
# with a pathological number of actions cannot extend the walk.
_BUDGET_ACTION_MAX_ITEMS = 25

# The alarm-scope constants MOVED to core/ai_alarm_scope.py alongside the predicates that
# read them, and are re-exported here under the private names this module already used.
_AI_ALARM_NAMESPACE_PREFIXES = AI_ALARM_NAMESPACE_PREFIXES
_AI_ALARM_NAMESPACES = AI_ALARM_NAMESPACES
_AGENTCORE_ALARM_NAMESPACE_PREFIX = AGENTCORE_ALARM_NAMESPACE_PREFIX
_CONSUMPTION_METRIC_WORDS = CONSUMPTION_METRIC_WORDS

# CloudTrail resource-type prefix that marks a Bedrock DATA event selector, matched as a
# prefix rather than against a list of concrete type names (AWS::Bedrock::AgentAlias,
# AWS::Bedrock::Guardrail, ...). The published list grows, and a hardcoded one would silently
# stop recognising a correctly configured trail - the same bug class as a 0.95-confidence
# check that never read `IsLogging`.
_BEDROCK_RESOURCE_PREFIX = "aws::bedrock"

# Naming convention for this platform's own Bedrock invocation-log S3 sink, used ONLY to
# decide whether a Macie finding sits in data that A.I. use generated (HKMA-R-5.1) rather
# than in upstream source data. MOVED to core/hkma_art_verdicts, which now owns the prefix
# test as well as the prefix, so the evaluate path cannot match on a different convention
# than this one. Re-exported under the old private name because this module's own
# docstring and the HKMA comment block below refer to it. Same convention documented in
# govern_audit_posture_service, which measures that bucket's configuration directly - that
# is a THIRD statement of the string, left alone here as out of scope.
_INVOCATION_LOG_BUCKET_PREFIX = INVOCATION_LOG_BUCKET_PREFIX

#: Page size for the control-action feed read behind the HKMA R.4.3 and R.4.4 arms.
#:
#: 500 rather than the model's 200 default because both verdicts count buckets over it and
#: a page cap makes every one of those counts a FLOOR - the feed's own `truncated` flag says
#: so and both evidence strings carry it. Sized above the 82 records the live store holds,
#: with room to grow, rather than unbounded.
_CONTROL_ACTION_FEED_LIMIT = 500

#: Window for the vendor-concentration read behind the HKMA R.5.2 arm, in hours.
#:
#: 24, which is `GET /govern/invocations/aggregates`'s OWN default, pinned for two reasons.
#: The TTL cache is keyed on `(region, hours)`, so any other value opens a second Logs
#: Insights query instead of reusing the entry a warm page already paid for; and the window
#: IS the denominator of every share computed from it, so two surfaces reading two windows
#: would publish two different concentration percentages for one account.
_CONCENTRATION_WINDOW_HOURS = 24


def _mask(text) -> str:
    """Masked form of anything that reaches a log OR a PERSISTED evidence string.

    An AccessDenied from boto3 quotes the caller's own role ARN and account id, and these
    evidence strings are written into the attestation table, returned verbatim by
    POST /govern/compliance/auto-detect, and read back later as an attestation of record.

    `mask_s3_bucket` is deliberately not in the chain: it only rewrites `s3://` URIs, so it
    would not touch an account id embedded in a bare bucket name - which `mask_account_id`
    does. Both helpers are idempotent, so passing an already-masked string through again is
    harmless, which is what lets `_emit` apply this as a last line of defence.
    """
    return mask_account_id(mask_arn_in_text("" if text is None else str(text))) or ""


def _mask_exc(e: BaseException) -> str:
    return _mask(f"{type(e).__name__}: {e}")


def _cost_window(today: Optional[date] = None) -> Tuple[str, str]:
    """[start, end) for the Cost Explorer reachability probe, in YYYY-MM-DD.

    Replaces a HARDCODED Start="2026-07-01" / End="2026-07-20", which was two defects in one
    literal. It was already three months stale by 2026-10-22, so the probe interrogated a
    closed period nobody asked about; and Cost Explorer's retention is finite, so the literal
    would eventually fall out of it and start failing with a ValidationException that reads
    exactly like a permissions problem.

    Month-to-date, ending at the first of NEXT month so the current partial month is included.
    Same convention as GovernCostService._default_window(months=1, months_offset=0); computed
    locally rather than imported so this module does not take a dependency on the cost service
    for three lines of calendar arithmetic.
    """
    today = today or datetime.utcnow().date()
    start = today.replace(day=1)
    # +31 days from the first of any month always lands inside the next month, so .replace(1)
    # is the first of next month without needing a days-in-month table.
    end = (start + timedelta(days=31)).replace(day=1)
    return start.isoformat(), end.isoformat()


# The alarm classification MOVED to core/ai_alarm_scope.py and is re-exported here under
# the private names this module already used, so every call site below is unchanged.
#
# IT MOVED BECAUSE IT ACQUIRED A SECOND CALLER THAT HAS TO AGREE WITH IT. The ephemeral
# evaluate path had no access to these predicates and answered HKMA-R-4.2 from
# `total_alarms > 0` - a measured PASS at 0.85 beside this path's stored FAIL, on an
# account where ZERO of 76 alarms watch an AI namespace. See that module's docstring for
# the measurement, and core/hkma_art_verdicts.monitoring_verdict for the ladder both paths
# now run.
_alarm_namespaces = alarm_namespaces
_alarm_metric_names = alarm_metric_names
_is_ai_namespace = is_ai_namespace
_is_ai_alarm = is_ai_alarm
_is_agentcore_alarm = is_agentcore_alarm
_is_consumption_alarm = is_consumption_alarm


def _captures_bedrock_data_events(selectors: dict) -> bool:
    """True when a trail's event selectors put Bedrock DATA events in the audit record.

    Both selector shapes, verified against the botocore 1.43.108 GetEventSelectors output:
      * classic `EventSelectors[].DataResources[].Type` - a resource type string.
      * `AdvancedEventSelectors[].FieldSelectors[]` entries whose `Field` is "resources.type",
        with the type carried in `Equals` or `StartsWith`.

    Why this matters at all: CloudTrail MANAGEMENT events record Bedrock control-plane calls
    (CreateAgent, PutGuardrail). What makes a model or agent INVOCATION auditable is a Bedrock
    data-event selector, which is off by default. A trail without one is logging, and is
    logging nothing about AI activity.
    """
    for selector in selectors.get("EventSelectors") or []:
        for resource in (selector or {}).get("DataResources") or []:
            resource_type = str((resource or {}).get("Type") or "").lower()
            if resource_type.startswith(_BEDROCK_RESOURCE_PREFIX):
                return True
    for selector in selectors.get("AdvancedEventSelectors") or []:
        for field in (selector or {}).get("FieldSelectors") or []:
            if (field or {}).get("Field") != "resources.type":
                continue
            values = list(field.get("Equals") or []) + list(field.get("StartsWith") or [])
            if any(str(v).lower().startswith(_BEDROCK_RESOURCE_PREFIX) for v in values):
                return True
    return False


def _stage_sets_explicit_throttle(stage: dict) -> bool:
    """True when an API Gateway STAGE configures a positive request throttle.

    Throttling lives on a stage's `methodSettings`, not on the REST API - which is the whole
    reason "a REST API exists" was never evidence of rate limiting. Verified against the
    botocore 1.43.108 `Stage` shape: `methodSettings` is a map of method key ->
    `{throttlingRateLimit, throttlingBurstLimit, ...}`.

    API Gateway reports an UNSET throttle as -1 rather than omitting the key, so a POSITIVE
    value is the test. The account-level default throttle is deliberately not counted: it is
    an AWS default nobody configured, and crediting it as an implemented control is the same
    inference this fix exists to remove. `bool` is excluded explicitly because it is a subclass
    of `int` and `True > 0`.
    """
    for settings in (stage.get("methodSettings") or {}).values():
        for key in ("throttlingRateLimit", "throttlingBurstLimit"):
            value = (settings or {}).get(key)
            if isinstance(value, bool):
                continue
            if isinstance(value, (int, float, Decimal)) and value > 0:
                return True
    return False


def _count_phrase(read: PageResult, noun: str) -> str:
    """Render a count for a user-visible evidence string, hedging only when it is a floor.

    "at least 2000 custom IAM policies" and "2000 custom IAM policies" are different claims,
    and the hedge belongs in the same string as the number rather than in a separate field
    the renderer may drop.

    When the walk was complete, no hedge is added. That is the load-bearing half: a caveat
    on an exact count is unfalsifiable, because a reader cannot tell a reflexive caveat from
    a real one, and it teaches them to ignore both.
    """
    if read.complete:
        return f"{len(read.items)} {noun}"
    return f"at least {len(read.items)} {noun}"


def _utc_naive(value: datetime) -> datetime:
    """Drop tzinfo so two attestation timestamps are always comparable.

    Every writer in this service stamps datetime.utcnow(), i.e. naive UTC, and DynamoDB
    round-trips that as a naive ISO string. But /bulk-update takes free-form dicts and the
    table is writable by other tooling, so one offset-aware row is enough to make a naive vs
    aware comparison raise TypeError - which, inside list_attestations, would 500 /posture
    rather than degrade. Treating both as UTC is correct given the utcnow() convention.
    """
    return value.replace(tzinfo=None) if value.tzinfo is not None else value


def _to_ddb(value):
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _to_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_to_ddb(v) for v in value]
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, ControlStatus):
        return value.value
    if isinstance(value, EvidenceType):
        return value.value
    return value


def _from_ddb(value):
    if isinstance(value, Decimal):
        return float(value) if value % 1 else int(value)
    if isinstance(value, dict):
        return {k: _from_ddb(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_from_ddb(v) for v in value]
    return value


class GovernComplianceService:
    """Service for managing compliance attestations."""

    # In-memory fallback when DynamoDB not available
    _mem_attestations: Dict[str, ControlAttestation] = {}
    _mem_evidence: Dict[str, List[Evidence]] = {}
    # None = never probed, True = reachable, False = degraded since _table_failed_at.
    _table_ok: Optional[bool] = None
    # Monotonic timestamp of the failure that set _table_ok False; None whenever _table_ok is
    # not False. time.monotonic() and not datetime.utcnow() deliberately: a wall-clock step
    # (NTP correction, container clock skew) could otherwise place the failure in the future
    # and make the cool-off never expire, which would silently restore the permanent latch
    # this timestamp exists to remove.
    _table_failed_at: Optional[float] = None

    def __init__(self, table_name: str, region: str,
                 govern_region: Optional[str] = None,
                 fleet_service: Optional[GovernFleetService] = None,
                 audit_posture_service: Optional[GovernAuditPostureService] = None,
                 macie_service: Optional[GovernMacieService] = None,
                 pii_posture_service: Optional[GovernPiiPostureService] = None,
                 rai_posture_service: Optional[GovernRaiPostureService] = None,
                 resilience_service=None,
                 identity_center_service=None,
                 models_service=None,
                 invocations_service=None,
                 control_audit_service=None):
        # `region` is REQUIRED, deliberately. It used to default to "us-east-1", which is
        # not where this table lives (us-east-2), and the failure is silent and sticky: one
        # caller omitting the kwarg gets ResourceNotFoundException, latches the CLASS-level
        # _table_ok to False, and every correctly-configured instance in the process then
        # writes attestations to a dict that dies on restart while still answering 200.
        # That is exactly the data-loss bug this file was changed to fix, so there is no
        # default that is safe to guess - callers must resolve it via
        # region_config.table_region("GOVERN_COMPLIANCE").
        self.table_name = table_name
        # `region` is the home of the attestation TABLE only.
        self.region = region
        # `govern_region` is where the GOVERNED resources live (Bedrock guardrails, AgentCore
        # agents, CloudWatch alarms, Config, CloudTrail...) that _apply_auto_detection probes.
        # These are two different regions and must not share one field: the control plane's
        # tables are in AWS_REGION while the governed fleet is in GOVERN_AWS_REGION. Collapsing
        # them pointed all nine auto-detect scanners at the table's region, where the fleet does
        # not exist, and auto-detect quietly dropped from 25 detections to 11 - a false "no
        # evidence found" rather than an error. Same shape as GovernOperationsService.
        self.govern_region = (govern_region or "").strip() or region
        # The per-agent guardrail measurement joined by the guardrail auto-detect arm.
        # Injectable so a test can supply a fake fleet without reaching AWS; built lazily
        # otherwise, so constructing this service (which every compliance request does)
        # still costs nothing. Same pattern as GovernControlsService.
        self._fleet_service = fleet_service
        # The three measurement services the HKMA ART arms join, on the same terms as
        # `fleet_service`: injectable for tests, built lazily so the common case (every
        # read-only compliance request) pays nothing for them. Each carries its own
        # 300s TTL cache over its AWS reads, so a scan that runs behind a warm page or
        # the cache pre-warmer makes no additional AWS calls at all.
        self._audit_posture_service = audit_posture_service
        self._macie_service = macie_service
        self._pii_posture_service = pii_posture_service
        # The RAI posture behind the aws-rai-lens arm, on the same terms. Its TTL cache is
        # the one the endpoint pre-warmer already fills, so a scan that runs behind a warm
        # cache makes no additional AWS calls for it at all - which matters more here than
        # for the others, because a COLD read of that surface is 52-61s (measured
        # 2026-10-23) against a warm 0.1-3.4s.
        self._rai_posture_service = rai_posture_service
        # The five measurement services the HKMA arms added on 2026-10-28 join, on exactly
        # the same terms: injectable for tests, built lazily at the call site so a
        # read-only compliance request pays nothing for any of them. Each is TTL-cached at
        # its own service, and the armability probe shares ONE cache key with the two
        # posture surfaces, so a scan behind a warm page makes no extra AWS calls.
        self._resilience_service = resilience_service
        self._identity_center_service = identity_center_service
        self._models_service = models_service
        self._invocations_service = invocations_service
        self._control_audit_service = control_audit_service
        # Guarded because `region` is now configuration-driven. A typo'd
        # GOVERN_COMPLIANCE_TABLE_REGION makes boto3.resource raise InvalidRegionError right
        # here, before _check_table can report the degrade, which 500'd every compliance
        # endpoint on a one-character env-var mistake. Every self.table access in this class
        # sits behind _check_table(), so leaving it None and latching the flag routes those
        # callers to the in-memory fallback and the honest note instead of a stack trace.
        try:
            self._dynamodb = aws_clients.resource("dynamodb", region)
            self.table = self._dynamodb.Table(table_name)
        except Exception as e:
            logger.warning(
                "Compliance attestations are NOT being persisted: cannot address DynamoDB "
                "table %r in region %r (%s: %s). Check GOVERN_COMPLIANCE_TABLE_REGION / "
                "CONTROL_PLANE_TABLE_REGION / AWS_REGION. Falling back to in-memory storage "
                "- all attestations and evidence will be LOST on restart.",
                table_name, region, type(e).__name__, e,
            )
            self._dynamodb = None
            self.table = None
            # Starts the cool-off rather than latching permanently. This particular failure
            # (InvalidRegionError from a typo'd env var) is not going to fix itself, but the
            # flag is CLASS-level: latching it forever here also disabled persistence for
            # every correctly-configured sibling instance in the process. This instance stays
            # on the in-memory path unconditionally via the `self.table is None` check in
            # _check_table, so nothing retries in a hot loop on its behalf.
            GovernComplianceService._mark_table_unavailable()

    @classmethod
    def _mark_table_unavailable(cls) -> None:
        """Degrade to in-memory storage for at most _TABLE_RECHECK_COOLOFF_SECONDS."""
        cls._table_ok = False
        cls._table_failed_at = time.monotonic()

    @classmethod
    def _mark_table_available(cls) -> None:
        """Record a successful probe and clear the cool-off."""
        cls._table_ok = True
        cls._table_failed_at = None

    def _pk_attestation(self, framework_id: str) -> str:
        return f"COMPLIANCE#{framework_id}"

    def _pk_evidence(self, framework_id: str, control_id: str) -> str:
        return f"EVIDENCE#{framework_id}#{control_id}"

    def _key(self, framework_id: str, control_id: str) -> str:
        return f"{framework_id}#{control_id}"

    def _check_table(self) -> bool:
        """Check if DynamoDB table is available, re-probing after a cool-off.

        A failure degrades storage TEMPORARILY. See _TABLE_RECHECK_COOLOFF_SECONDS for why
        this is neither a permanent latch nor a probe on every request.
        """
        # Instance-level check first: _table_ok is class-level, so a sibling instance with a
        # valid region could have latched it True while THIS instance failed to build a
        # resource and has table=None. Reading the class flag first would then hand a None
        # back to callers that immediately dereference it.
        if self.table is None:
            return False
        if GovernComplianceService._table_ok is True:
            return True
        if GovernComplianceService._table_ok is False:
            failed_at = GovernComplianceService._table_failed_at
            if (
                failed_at is not None
                and (time.monotonic() - failed_at) < _TABLE_RECHECK_COOLOFF_SECONDS
            ):
                return False
            # Cool-off elapsed - fall through and re-probe. A missing failed_at (older
            # process state, or a False set by something that did not go through
            # _mark_table_unavailable) also falls through: probing once is cheaper than
            # inheriting the permanent latch.
        try:
            self.table.table_status
            if GovernComplianceService._table_failed_at is not None:
                # Log the recovery at WARNING to match the volume of the degrade warning.
                # An operator reading logs needs the END of a persistence outage as loudly as
                # the start, otherwise every degrade looks like it is still in effect and the
                # window in which attestations went to memory cannot be bounded.
                logger.warning(
                    "Compliance attestations are being persisted again: DynamoDB table %r in "
                    "%s is reachable. Attestations written during the outage are still only "
                    "in memory and will be LOST on restart.",
                    self.table_name,
                    self.region,
                )
            GovernComplianceService._mark_table_available()
            return True
        except (BotoCoreError, ClientError) as e:
            # WARNING, not info. This is data loss, not a configuration note: every
            # attestation written until the next successful probe lives in a class-level dict
            # and disappears on the next restart, while the API still answers 200. It was
            # logged at info for long enough that 24 real attestations were reported as
            # persisted and were not.
            # Name the region as well as the table - the failure mode that produced this was
            # a table that existed, in a different region than the one being asked.
            # BotoCoreError is caught alongside ClientError because the region is now
            # configuration-driven: a typo'd GOVERN_COMPLIANCE_TABLE_REGION raises
            # InvalidRegionError and a missing profile raises NoCredentialsError, neither of
            # which is a ClientError. Uncaught, they 500'd every compliance endpoint instead
            # of taking this honest fallback. Only ClientError carries `.response`.
            reason = (
                e.response.get("Error", {}).get("Code", "unknown")
                if isinstance(e, ClientError)
                else type(e).__name__
            )
            logger.warning(
                "Compliance attestations are NOT being persisted: DynamoDB table %r in %s is "
                "unavailable (%s). Falling back to in-memory storage for up to %.0fs - all "
                "attestations and evidence written in that window will be LOST on restart.",
                self.table_name,
                self.region,
                reason,
                _TABLE_RECHECK_COOLOFF_SECONDS,
            )
            GovernComplianceService._mark_table_unavailable()
            return False

    def attestation_store_is_persistent(self) -> bool:
        """Whether attestation reads and writes are reaching DynamoDB right now.

        A public reading of `_check_table()`, added so a route can state the provenance of
        an attestation COUNT without reaching into a private method. The distinction is not
        cosmetic: on the in-memory fallback the rows are this process's scratch space and
        disappear on restart, so a reconciliation report that called them persisted would be
        describing a record that does not exist. Probes with the same cool-off as every
        other caller, so this is not an extra round trip per request.
        """
        return self._check_table()

    # --- Attestation CRUD ---

    def _merge_memory_attestations(
        self, framework_id: str, rows: List[ControlAttestation]
    ) -> List[ControlAttestation]:
        """Overlay in-memory rows written during a storage outage onto a DynamoDB read.

        Storage can recover mid-process now (see _TABLE_RECHECK_COOLOFF_SECONDS), so both
        stores can hold part of one framework: whatever was written before the outage is in
        DynamoDB, whatever was written during it exists ONLY in the fallback dict. Reading
        DynamoDB alone would report those degrade-window attestations as not assessed, which
        turns a measured result into an unmeasured one - the same silent miss the permanent
        latch caused, moved from restart to recovery. Newer updated_at wins, so a
        post-recovery write is never masked by the stale memory copy it superseded.
        """
        prefix = f"{framework_id}#"
        merged = {r.control_id: r for r in rows}
        for key, mem_row in self._mem_attestations.items():
            if not key.startswith(prefix):
                continue
            stored = merged.get(mem_row.control_id)
            if stored is None or _utc_naive(mem_row.updated_at) > _utc_naive(stored.updated_at):
                merged[mem_row.control_id] = mem_row
        return list(merged.values())

    def get_attestation(self, framework_id: str, control_id: str) -> Optional[ControlAttestation]:
        """Get a single control attestation."""
        key = self._key(framework_id, control_id)

        if not self._check_table():
            return self._mem_attestations.get(key)

        try:
            resp = self.table.get_item(
                Key={"pk": self._pk_attestation(framework_id), "sk": control_id}
            )
            if "Item" not in resp:
                # Fall through to the in-memory shadow instead of returning None: a row
                # written while the table was unreachable lives only there, and .get() still
                # yields None when the control genuinely has no attestation anywhere.
                return self._mem_attestations.get(key)
            item = _from_ddb(resp["Item"])
            return ControlAttestation(**item)
        except ClientError as e:
            logger.error(f"Failed to get attestation: {e}")
            return self._mem_attestations.get(key)

    def list_attestations(self, framework_id: str) -> List[ControlAttestation]:
        """List all attestations for a framework."""
        if not self._check_table():
            return [a for k, a in self._mem_attestations.items() if k.startswith(f"{framework_id}#")]

        try:
            resp = self.table.query(
                KeyConditionExpression=Key("pk").eq(self._pk_attestation(framework_id))
            )
            rows = [ControlAttestation(**_from_ddb(item)) for item in resp.get("Items", [])]
            return self._merge_memory_attestations(framework_id, rows)
        except ClientError as e:
            logger.error(f"Failed to list attestations: {e}")
            return [a for k, a in self._mem_attestations.items() if k.startswith(f"{framework_id}#")]

    def upsert_attestation(
        self,
        framework_id: str,
        control_id: str,
        update: ControlAttestationUpdate,
        updated_by: str = "user",
    ) -> ControlAttestation:
        """Create or update a control attestation.

        PROVENANCE IS NOT INHERITED BY A HUMAN. `update` carries provenance only when it
        is an `AutoDetectedAttestationUpdate`, which only `_apply_auto_detection` builds;
        anything arriving from a route is the public `ControlAttestationUpdate` and cannot
        name those fields at all. The merge below applies only the fields a caller SET, so
        without the clearing step a human PUT that changed nothing but `status` would keep
        the probe's `auto_detected=True` and `auto_detection_source` off the existing row -
        and the UI renders that as "backend auto-detection (macie)". See
        `ControlAttestationUpdate`'s docstring for the measured shape of that bug.
        """
        existing = self.get_attestation(framework_id, control_id)
        # The type IS the authorisation to write provenance. Not a flag on the payload: an
        # omitted flag and a flag set False are indistinguishable to a merge that skips
        # None, which is precisely how the inheritance bug was reachable without a caller
        # ever naming the field.
        machine_authored = isinstance(update, AutoDetectedAttestationUpdate)

        now = datetime.utcnow()
        if existing:
            data = existing.model_dump()
            for field, value in update.model_dump(exclude_unset=True).items():
                if value is not None:
                    data[field] = value
            data["updated_at"] = now
            data["updated_by"] = updated_by
            if not machine_authored and update.status is not None:
                # A PERSON just authored this status, so the row's provenance is that
                # person - not whichever probe last touched it. Cleared rather than left
                # alone because the only thing `auto_detected` is read for is to claim the
                # status was MEASURED, and after this write it was not.
                #
                # Scoped to a status change on purpose: an owner/notes/due-date edit on a
                # machine-measured row leaves the measured status standing, so it is still
                # a measured row and relabelling it would under-report
                # `auto_detected_count` instead of over-reporting it.
                if data.get("auto_detected") or data.get("auto_detection_source"):
                    logger.info(
                        "Clearing auto-detection provenance on %s/%s: status was authored "
                        "by %r, superseding the %r measurement",
                        framework_id, control_id, updated_by,
                        data.get("auto_detection_source"),
                    )
                data["auto_detected"] = False
                data["auto_detection_source"] = None
            if update.status == ControlStatus.PASS and update.reviewed_by:
                data["last_reviewed"] = now
            attestation = ControlAttestation(**data)
        else:
            attestation = ControlAttestation(
                control_id=control_id,
                framework_id=framework_id,
                status=update.status or ControlStatus.NOT_STARTED,
                owner=update.owner,
                notes=update.notes,
                due_date=update.due_date,
                reviewed_by=update.reviewed_by,
                last_reviewed=now if update.status == ControlStatus.PASS else None,
                updated_at=now,
                updated_by=updated_by,
                # Carried explicitly. The `existing` branch above merges every set field
                # generically, but this branch names each one, so omitting these silently
                # dropped provenance on exactly the case auto-detection always hits: a
                # brand-new attestation.
                #
                # Read off the update only when the update is the scanner's type. A public
                # `ControlAttestationUpdate` has no such attribute at all, so there is
                # nothing here for a request body to reach - a new row authored by a person
                # is `auto_detected=False` by construction rather than by a check.
                auto_detected=bool(machine_authored and update.auto_detected),
                auto_detection_source=(
                    update.auto_detection_source if machine_authored else None
                ),
            )

        key = self._key(framework_id, control_id)

        if not self._check_table():
            self._mem_attestations[key] = attestation
            return attestation

        try:
            item = _to_ddb(attestation.model_dump(mode="json"))
            item["pk"] = self._pk_attestation(framework_id)
            item["sk"] = control_id
            self.table.put_item(Item=item)
        except ClientError as e:
            logger.error(f"Failed to upsert attestation: {e}")
            self._mem_attestations[key] = attestation

        return attestation

    def bulk_upsert(
        self,
        attestations: List[Dict],
        updated_by: str = "system",
    ) -> int:
        """Bulk upsert attestations (for auto-detection sync)."""
        count = 0
        for att in attestations:
            update = ControlAttestationUpdate(
                status=ControlStatus(att.get("status", "not-started")),
                owner=att.get("owner"),
                notes=att.get("notes"),
            )
            self.upsert_attestation(
                framework_id=att["framework_id"],
                control_id=att["control_id"],
                update=update,
                updated_by=updated_by,
            )
            count += 1
        return count

    # --- Evidence ---

    def add_evidence(
        self,
        framework_id: str,
        control_id: str,
        evidence: EvidenceCreate,
        uploaded_by: str,
    ) -> Evidence:
        """Add evidence to a control attestation."""
        ev = Evidence(
            id=str(uuid.uuid4())[:8],
            type=evidence.type,
            name=evidence.name,
            description=evidence.description,
            url=evidence.url,
            uploaded_at=datetime.utcnow(),
            uploaded_by=uploaded_by,
        )

        key = self._key(framework_id, control_id)

        if not self._check_table():
            if key not in self._mem_evidence:
                self._mem_evidence[key] = []
            self._mem_evidence[key].append(ev)
            # Also update the attestation's evidence list
            att = self._mem_attestations.get(key)
            if att:
                att.evidence.append(ev)
            return ev

        try:
            item = _to_ddb(ev.model_dump(mode="json"))
            item["pk"] = self._pk_evidence(framework_id, control_id)
            item["sk"] = ev.id
            self.table.put_item(Item=item)

            # Update attestation's evidence list
            self.table.update_item(
                Key={"pk": self._pk_attestation(framework_id), "sk": control_id},
                UpdateExpression="SET evidence = list_append(if_not_exists(evidence, :empty), :ev)",
                ExpressionAttributeValues={
                    ":ev": [_to_ddb(ev.model_dump(mode="json"))],
                    ":empty": [],
                },
            )
        except ClientError as e:
            logger.error(f"Failed to add evidence: {e}")
            if key not in self._mem_evidence:
                self._mem_evidence[key] = []
            self._mem_evidence[key].append(ev)

        return ev

    def list_evidence(self, framework_id: str, control_id: str) -> List[Evidence]:
        """List all evidence for a control."""
        key = self._key(framework_id, control_id)

        if not self._check_table():
            return self._mem_evidence.get(key, [])

        try:
            resp = self.table.query(
                KeyConditionExpression=Key("pk").eq(self._pk_evidence(framework_id, control_id))
            )
            rows = [Evidence(**_from_ddb(item)) for item in resp.get("Items", [])]
            # Same recovery case as _merge_memory_attestations: evidence uploaded while the
            # table was unreachable is only in the fallback dict, and an evidence item that
            # stops being listed reads as "this control has no proof".
            stored_ids = {r.id for r in rows}
            rows.extend(
                ev for ev in self._mem_evidence.get(key, []) if ev.id not in stored_ids
            )
            return rows
        except ClientError as e:
            logger.error(f"Failed to list evidence: {e}")
            return self._mem_evidence.get(key, [])

    # --- Framework Summary ---

    def get_framework_summary(self, framework_id: str, framework_name: str, total_controls: int) -> FrameworkSummary:
        """Compute summary stats for a framework."""
        stored = self.list_attestations(framework_id)

        # ORPHANED ATTESTATIONS ARE EXCLUDED FROM EVERY COUNT BELOW.
        #
        # These counts used to run over every stored row regardless of whether its
        # control_id exists in the catalog, which made the CONTROL ID CONTRACT violation
        # documented further up this file permanent rather than merely invisible. Measured
        # on 2026-10-23 against the live table: all 24 stored auto-detected rows were PASS,
        # and NINE of them carried ids this codebase no longer writes and the frontend
        # checklist cannot join on - `AIR-D-001`, `AIR-D-003`, `AIR-P-001`, `AIR-P-002`,
        # `AIR-P-003`, `AIR-P-005`, plus three nist-ai-rmf rows keyed by SECTION STRING
        # (`GOVERN 1.6`, `MANAGE 3.1`, `MEASURE 1.1`) rather than by id.
        #
        # Nothing renders those rows, so no human could see them - but they were counted,
        # so they inflated pass_count and coverage_pct, and a scan under corrected ids
        # writes NEW rows WITHOUT removing them (_apply_auto_detection upserts and never
        # deletes). Re-running auto-detection would therefore have ADDED honest verdicts
        # ALONGSIDE nine fabricated passes rather than replacing them.
        #
        # Excluding them here fixes it structurally, so it does not depend on a data
        # cleanup that would have to be repeated every time an id is corrected. The count
        # is surfaced on the response rather than dropped silently: a row nobody can render
        # is a defect worth seeing, not a detail to bury.
        attestations = [a for a in stored if is_known_control(framework_id, a.control_id)]
        orphaned = [a for a in stored if a not in attestations]
        if orphaned:
            logger.warning(
                "%s: %d stored attestation(s) carry a control_id absent from the catalog "
                "and are EXCLUDED from the counts: %s",
                framework_id, len(orphaned),
                ", ".join(sorted(a.control_id for a in orphaned)),
            )

        pass_count = sum(1 for a in attestations if a.status == ControlStatus.PASS)
        in_progress_count = sum(1 for a in attestations if a.status == ControlStatus.IN_PROGRESS)
        fail_count = sum(1 for a in attestations if a.status == ControlStatus.FAIL)
        # `assessed_count` is the denominator of coverage_pct, and it is NOT total_controls.
        # It used to be a local named `applicable`, computed as
        # (total_controls - not_started_count) and never returned, which is how "100%
        # coverage" could be reported off 2 of 16 controls with no way for a caller to see
        # the denominator. Return it.
        #
        # Counted DIRECTLY here rather than derived by subtracting from total_controls.
        #
        # total_controls arrives from FRAMEWORK_META, which until 2026-10-22 was a SECOND
        # hand-written control catalog that disagreed with the frontend's on both the counts
        # and the control ids - nist-ai-rmf was declared there as 15 against the checklist's
        # 62. The frontend PUTs attestations by its own control ids and the route gates on
        # framework_id only, so more controls could be attested than the metadata counted;
        # the subtraction then went negative and a clamp on it capped the DENOMINATOR while
        # leaving pass_count alone, so coverage_pct could report 126.7%.
        #
        # FRAMEWORK_META is now DERIVED from that same checklist (see
        # core/compliance_catalog.py), so the two sides enumerate one list of 826 controls
        # and the overflow is no longer reachable by that route. Counting the assessed
        # statuses directly is kept regardless: it makes pass_count <= assessed_count
        # structurally true, so coverage_pct cannot exceed 100% by construction rather than
        # by relying on the two catalogs continuing to agree.
        assessed_count = pass_count + in_progress_count + fail_count

        # The estate is at least as large as what has been attested against it.
        #
        # With the catalogs unified this clamp should never fire: total_controls is the
        # catalog's own count and an attestation can only be stored against a control id
        # from it. It stays because the write gate still checks framework_id and not
        # control_id, so a caller PUTting an invented control id can still push
        # len(attestations) past the catalog total - and when that happens the honest
        # response is a larger estate, not a percentage over 100.
        effective_total = max(total_controls, len(attestations))
        not_started_count = effective_total - assessed_count

        coverage_pct = (pass_count / assessed_count * 100) if assessed_count > 0 else 0.0
        assessed_pct = (assessed_count / effective_total * 100) if effective_total > 0 else 0.0

        last_updated = max((a.updated_at for a in attestations), default=None)

        return FrameworkSummary(
            framework_id=framework_id,
            framework_name=framework_name,
            # effective_total, not the raw metadata count, so the response is internally
            # consistent: a caller must never see assessed_count > total_controls.
            total_controls=effective_total,
            pass_count=pass_count,
            in_progress_count=in_progress_count,
            fail_count=fail_count,
            not_started_count=not_started_count,
            coverage_pct=round(coverage_pct, 1),
            assessed_count=assessed_count,
            assessed_pct=round(assessed_pct, 1),
            orphaned_attestation_count=len(orphaned),
            last_updated=last_updated,
        )

    def get_compliance_posture(self, frameworks: List[Dict[str, any]]) -> CompliancePosture:
        """Compute overall compliance posture across frameworks."""
        summaries = []
        for fw in frameworks:
            summary = self.get_framework_summary(
                framework_id=fw["id"],
                framework_name=fw["name"],
                total_controls=fw["total_controls"],
            )
            summaries.append(summary)

        total_controls = sum(s.total_controls for s in summaries)
        total_pass = sum(s.pass_count for s in summaries)
        total_gaps = sum(s.fail_count for s in summaries)

        # Count auto-detected — ORPHANS EXCLUDED, same rule as every count in
        # get_framework_summary.
        #
        # This was the last posture figure still computed over RAW stored rows, and it was
        # the one that made the inconsistency visible: measured live on 2026-10-26 the
        # response carried auto_detected_count=52 against total_assessed=50. A control
        # cannot be auto-detected without being assessed, so 52 > 50 is arithmetically
        # impossible for catalog-resident controls, and the surplus was exactly the 10
        # orphaned attestations (3 on nist-ai-rmf, keyed by SECTION STRING; 7 on finos-air,
        # keyed by retired AIR-D-* / AIR-P-* ids).
        #
        # Those rows are excluded from pass_count, assessed_count and every percentage, but
        # they were still inflating this one - so the "N auto-detected" disclosure in the UI
        # overstated the measured estate by 20%, and did so on the only number a reader
        # would use to judge how much of the posture was machine-verified.
        #
        # `_apply_auto_detection` upserts and never deletes, so a re-scan under corrected
        # ids ADDS honest rows alongside the orphans rather than replacing them. Filtering
        # here is therefore structural rather than something a data cleanup could settle:
        # the count stays correct across a re-scan, and across the next id correction.
        # `orphaned_attestation_count` on each FrameworkSummary is where the orphans remain
        # visible, because a stored row no UI can render is a defect worth seeing.
        auto_count = 0
        for fw in frameworks:
            for att in self.list_attestations(fw["id"]):
                if att.auto_detected and is_known_control(fw["id"], att.control_id):
                    auto_count += 1

        # Derive from the summaries' own clamped assessed_count so there is exactly one
        # definition of "assessed" in the response, rather than recomputing the
        # total_controls - not_started_count expression a second time here.
        total_assessed = sum(s.assessed_count for s in summaries)
        overall_pct = (total_pass / total_assessed * 100) if total_assessed > 0 else 0.0
        overall_assessed_pct = (total_assessed / total_controls * 100) if total_controls > 0 else 0.0
        total_not_assessed = max(0, total_controls - total_assessed)

        # THREE BUCKETS, ASSERTED, NOT ASSUMED.
        #
        # assessed + not_assessed == total is the whole contract of this response: it is
        # what stops a coverage percentage being published over a denominator that quietly
        # excludes the controls nobody looked at. Asserting it here means a future edit to
        # either term fails loudly instead of shipping a plausible fraction. The identity is
        # trivially true of the expression above, which is the point - it must STAY true.
        assert total_assessed + total_not_assessed == total_controls, (
            f"compliance posture buckets do not sum: {total_assessed} assessed + "
            f"{total_not_assessed} not assessed != {total_controls} total"
        )
        # An auto-detected control is necessarily an assessed one. This fired at 52 > 50
        # before orphans were filtered out of auto_count above; it is here so the next
        # version of that defect cannot reach a caller.
        assert auto_count <= total_assessed, (
            f"auto_detected_count ({auto_count}) exceeds total_assessed ({total_assessed}); "
            "a control cannot be auto-detected without being assessed - most likely an "
            "orphaned attestation is being counted"
        )

        return CompliancePosture(
            frameworks=summaries,
            overall_coverage_pct=round(overall_pct, 1),
            total_controls=total_controls,
            total_pass=total_pass,
            total_gaps=total_gaps,
            total_assessed=total_assessed,
            total_not_assessed=total_not_assessed,
            overall_assessed_pct=round(overall_assessed_pct, 1),
            auto_detected_count=auto_count,
            last_sync=datetime.utcnow(),
        )

    # --- Auto-detection ---

    def _fleet(self) -> GovernFleetService:
        """The fleet aggregator, built on first use.

        Built on `govern_region`, not `region`: the attestation table lives in the control
        plane's region while the agents whose guardrail attachment is being measured live in
        the governed one. GovernFleetService reads every governed region anyway (see
        `_scope_key`), so this is only its fallback.

        It carries its own 600s TTL cache (govern_fleet_service.py `_TTL`), so a
        request that already loaded the fleet view
        pays nothing here.
        """
        if self._fleet_service is None:
            self._fleet_service = GovernFleetService(region=self.govern_region)
        return self._fleet_service

    def _audit_posture(self) -> GovernAuditPostureService:
        """The non-repudiation posture, built on first use.

        Two regions, because this measurement spans two tiers: the governed estate's
        Bedrock/S3/CloudTrail/X-Ray configuration is read in `govern_region`, while AVA's
        own audit tables are DynamoDB tables with one home region each, read in `region`
        - the same region this service's attestation table lives in.

        `audit_evidence_table_names()` rather than a local list, deliberately: it is
        shared with the /govern/audit routes, and the table set is part of the
        measurement's cache key AND decides whether three of its controls are measured at
        all. Two surfaces constructing this service differently would publish two
        different audit-posture summaries for one account.
        """
        if self._audit_posture_service is None:
            self._audit_posture_service = GovernAuditPostureService(
                govern_region=self.govern_region,
                control_region=self.region,
                audit_table_names=audit_evidence_table_names(),
            )
        return self._audit_posture_service

    def _macie(self) -> GovernMacieService:
        """Macie sensitive-data discovery over the governed estate, built on first use."""
        if self._macie_service is None:
            self._macie_service = GovernMacieService(region=self.govern_region)
        return self._macie_service

    def _pii_posture(self) -> GovernPiiPostureService:
        """Guardrail PII configuration, built on first use.

        Enriches HKMA-R-5.1's evidence; it never decides that control's verdict. See the
        emit site for why the two are separable.
        """
        if self._pii_posture_service is None:
            self._pii_posture_service = GovernPiiPostureService(region=self.govern_region)
        return self._pii_posture_service

    def _rai_posture(self) -> GovernRaiPostureService:
        """The eight-dimension Responsible-AI posture, built on first use.

        THE REGION IS RESOLVED, NOT ASSUMED, and it has to match the evaluate path and the
        published surface exactly. `GET /govern/guardrails/rai-posture` reads
        `get_governed_regions()[0]`; this service's own `govern_region` is
        `settings.GOVERN_AWS_REGION`. The two are the same value on this deployment but
        they are not the same setting, and the posture service keys its TTL cache on the
        region string - so resolving it differently would read a DIFFERENT region's
        inventory, silently (Bedrock and SageMaker answer the wrong region with that
        region's empty inventory rather than an error) and at a 52-61s cold-read cost
        instead of hitting the entry the pre-warmer already filled.
        `core.rai_control_verdicts.rai_posture_region` is therefore shared with the
        evaluate path, and `tests/test_govern_rai_control_join.py` pins that the two
        construct the same region.
        """
        if self._rai_posture_service is None:
            self._rai_posture_service = GovernRaiPostureService(
                region=rai_posture_region(self.govern_region)
            )
        return self._rai_posture_service

    def _rai_signal_views(
        self,
    ) -> Tuple[Optional[Dict[str, RaiSignalView]], Optional[str]]:
        """The RAI posture's signals, indexed by id, for the aws-rai-lens arm.

        Returns `(views, None)` when the posture answered live, `(None, reason)` when it
        did not. The derivation is `core.rai_control_verdicts.derive_rai_signals`, shared
        with the evaluate path's `rai-posture` evaluator; only the call and its failure
        handling live here, because this is where the call happens.

        Broad `except` on purpose, for the same reason every other join in this file has
        one: whatever went wrong, the honest answer is "the Responsible-AI posture went
        unanswered", which this probe turns into writing NOTHING rather than a 500 on a
        scan whose other twelve probes are unaffected.
        """
        try:
            resp = self._rai_posture().get_posture()
        except Exception as e:  # noqa: BLE001 - any posture failure is the same answer
            reason = _mask_exc(e)
            logger.warning("RAI posture join failed: %s", reason)
            return None, reason

        return derive_rai_signals(resp)

    def _fleet_guardrail_coverage(self) -> Tuple[Optional[GuardrailCoverage], Optional[str]]:
        """Per-agent guardrail attachment from the fleet aggregator.

        Returns `(coverage, None)` when the fleet answered, `(None, reason)` when it did not.
        The derivation is `core.guardrail_coverage.derive_guardrail_coverage`, shared with the
        evaluate path; only the AWS call and its failure handling live here, because this is
        where the call happens.

        Sync, and called directly from `async def run_auto_detection`, which is what every
        other probe in that method already does with its boto3 client. `get_summary()` is TTL
        cached, so this is not a new blocking surprise - it is the same shape as the nine
        `boto3.client(...)` calls around it.
        """
        try:
            resp = self._fleet().get_summary()
        except Exception as e:  # noqa: BLE001 - any fleet failure is the same answer here
            # Broad on purpose: whatever went wrong, the honest answer is "coverage not
            # measured", which is a NON-PASSING verdict rather than a 500 on a scan whose
            # other eight probes are unaffected. Masked because a boto3 AccessDenied message
            # quotes the caller's own role ARN, and this reason is both logged and persisted
            # into the attestation's notes.
            reason = mask_account_id(mask_arn_in_text(f"{type(e).__name__}: {e}"))
            logger.warning("Fleet guardrail-coverage join failed: %s", reason)
            return None, reason

        return derive_guardrail_coverage(resp)

    def _fleet_inventory_census(self) -> Tuple[Optional[InventoryCensus], Optional[str]]:
        """The use-case inventory census over the governed fleet, for HKMA-A-3.

        Returns `(census, None)` when the fleet answered live, `(None, reason)` when it
        did not. A reason rather than a zeroed census for the same argument
        `derive_guardrail_coverage` makes: "0 agents outside the inventory" and "nobody
        asked" are different facts, and only the first could support a passing claim.

        The derivation is `core.hkma_art_verdicts.derive_inventory_census`, shared with
        the evaluate path's `agent-inventory` evaluator; only the AWS call and its failure
        handling live here, because this is where the call happens. The three-states-never-
        two rule the census encodes is documented on `InventoryCensus`.

        `get_summary()` is the same 600s-TTL-cached call the guardrail arm already makes,
        so this costs nothing extra in a single scan.
        """
        try:
            resp = self._fleet().get_summary()
        except Exception as e:  # noqa: BLE001 - any fleet failure is the same answer here
            reason = mask_account_id(mask_arn_in_text(f"{type(e).__name__}: {e}"))
            logger.warning("Fleet inventory-census join failed: %s", reason)
            return None, reason

        return derive_inventory_census(resp)

    def _audit_records_posture(self) -> Tuple[Optional[AuditRecordsPosture], Optional[str]]:
        """The R.4.4 inputs off the non-repudiation posture, for HKMA-R-4.4.

        Returns `(posture, None)` when the measurement answered, `(None, reason)` when it
        did not. The derivation is `core.hkma_art_verdicts.derive_audit_records`, shared
        with the evaluate path's `audit-posture` evaluator; only the call and its failure
        handling live here.

        Broad `except` on purpose, for the same reason `_fleet_guardrail_coverage` has
        one: whatever went wrong, the honest answer is "the records question went
        unanswered", which this probe turns into writing NOTHING rather than a 500 on a
        scan whose other eleven probes are unaffected.
        """
        try:
            resp = self._audit_posture().get_posture()
        except Exception as e:  # noqa: BLE001 - any posture failure is the same answer
            reason = _mask_exc(e)
            logger.warning("Audit-posture join failed: %s", reason)
            return None, reason

        # The SECOND limb, added 2026-10-28 and deliberately optional. R.4.4 asks for
        # auditable records across the adoption lifecycle, and until now this arm read only
        # the non-repudiation posture - which measures whether an INVOCATION can be traced
        # and whether its record can be rewritten. The durable control-action store answers
        # a different part of the same control: whether the governance ACTIONS taken on the
        # estate have an attributable record. Neither is the lifecycle documentation, which
        # is why the ceiling does not move.
        #
        # Passed as None when the feed did not answer, which DROPS the limb. An unreadable
        # log must never become "no governance action was ever recorded".
        return derive_audit_records(resp, self._control_action_feed())

    def _control_action_feed(self):
        """The durable control-action feed, or None when it did not answer.

        Shared by the R.4.3 and R.4.4 arms, and OPTIONAL to both. None covers every way of
        not answering - the store could not be addressed, the read raised, or the read
        returned `live=False` - because all three are the same answer for a verdict: drop
        the limb. What none of them may become is a feed reporting zero records, which is a
        real and very different finding about this estate.
        """
        try:
            from core import region_config
            from core.config import settings
            from services.govern_audit_service import GovernAuditService
            from services.govern_control_audit_service import (
                GovernControlAuditService,
            )

            if self._control_audit_service is None:
                self._control_audit_service = GovernControlAuditService(
                    GovernAuditService(
                        table_name=settings.GOVERN_AUDIT_TABLE_NAME,
                        region=region_config.table_region("GOVERN_AUDIT"),
                    )
                )
            feed = self._control_audit_service.feed(limit=_CONTROL_ACTION_FEED_LIMIT)
        except Exception as e:  # noqa: BLE001 - any failure drops the limb, never zeroes it
            logger.warning(
                "Control-action feed join failed, so the governance-action limb is "
                "DROPPED rather than measured as empty: %s",
                _mask_exc(e),
            )
            return None
        return feed if getattr(feed, "live", False) else None

    def _testing_assurance(self) -> Tuple[Optional[TestingAssurance], Optional[str]]:
        """The R.4.1 inputs off the resilience-assurance posture.

        Returns `(assurance, None)` when at least one of the three testing sub-limbs
        measured, `(None, reason)` when none did. Function-local import of the service for
        the same reason the others are module-scope and this one is not: that service
        imports `services.govern_assurance_reads`, and keeping the import at the call site
        keeps this module's import graph unchanged.
        """
        try:
            from services.govern_resilience_assurance_service import (
                GovernResilienceAssuranceService,
            )

            if self._resilience_service is None:
                self._resilience_service = GovernResilienceAssuranceService(
                    region=self.govern_region
                )
            resp = self._resilience_service.get_resilience_assurance()
        except Exception as e:  # noqa: BLE001 - any failure is the same answer here
            reason = _mask_exc(e)
            logger.warning("Resilience-assurance join failed: %s", reason)
            return None, reason

        return derive_testing_assurance(resp)

    def _killswitch_containment(
        self,
    ) -> Tuple[Optional[KillSwitchContainment], Optional[str]]:
        """The R.4.3 inputs: simulated armability, plus whether the switch was exercised.

        Read through the SHARED armability cache key that both posture surfaces use, so
        this control cannot publish a different armability than the posture does on the
        same screen - and so the 900s TTL is paid once per window across all of them.
        """
        try:
            from services.govern_agent_killswitch_service import (
                cached_fleet_killswitch_armability,
            )

            result, reason = cached_fleet_killswitch_armability(self.govern_region)
        except Exception as e:  # noqa: BLE001 - any failure is the same answer here
            reason = _mask_exc(e)
            logger.warning("Kill-switch armability join failed: %s", reason)
            return None, reason

        if result is None:
            return None, reason

        return derive_killswitch_containment(result, self._control_action_feed())

    def _owner_accountability(
        self,
    ) -> Tuple[Optional[OwnerAccountability], Optional[str]]:
        """The A-2 inputs off the Identity Center accountability measurement."""
        try:
            from services.govern_identity_center_service import (
                GovernIdentityCenterService,
            )

            if self._identity_center_service is None:
                self._identity_center_service = GovernIdentityCenterService(
                    region=self.govern_region
                )
            resp = self._identity_center_service.get_accountability()
        except Exception as e:  # noqa: BLE001 - any failure is the same answer here
            reason = _mask_exc(e)
            logger.warning("Owner-accountability join failed: %s", reason)
            return None, reason

        return derive_owner_accountability(resp)

    def _third_party_risk(self) -> Tuple[Optional[ThirdPartyRisk], Optional[str]]:
        """Three of R.5.2's four risks, joined from THREE surfaces.

        ONE ENDPOINT IS NOT ENOUGH AND THE OBVIOUS ONE IS MISLEADING.
        `/govern/models/continuity` reports `limbs_measured: 3 of 4`, but its fields are
        serving / failover / substitutability / exit - and serving (region fan-out) and
        failover (router fallback) are BOTH the CONTINUITY word. It has no concentration
        field, while its own `limbs_total` description names concentration. A probe reading
        only that endpoint would publish continuity twice and concentration never.

        Each surface is joined independently so one failure drops one of the regulator's
        four words rather than silencing the control.
        """
        concentration = None
        continuity = None
        artifact = None

        try:
            from services.govern_invocations_service import GovernInvocationsService

            if self._invocations_service is None:
                self._invocations_service = GovernInvocationsService(
                    region=self.govern_region
                )
            concentration = getattr(
                self._invocations_service.get_invocation_aggregates(
                    hours=_CONCENTRATION_WINDOW_HOURS
                ),
                "usage_concentration",
                None,
            )
        except Exception as e:  # noqa: BLE001 - one surface down drops one word
            logger.warning("Vendor-concentration join failed: %s", _mask_exc(e))

        try:
            from services.govern_models_service import GovernModelsService

            if self._models_service is None:
                self._models_service = GovernModelsService(region=self.govern_region)
            continuity = self._models_service.get_model_continuity()
        except Exception as e:  # noqa: BLE001
            logger.warning("Model-continuity join failed: %s", _mask_exc(e))

        assurance_resp = None
        try:
            from services.govern_resilience_assurance_service import (
                GovernResilienceAssuranceService,
            )

            if self._resilience_service is None:
                self._resilience_service = GovernResilienceAssuranceService(
                    region=self.govern_region
                )
            assurance_resp = self._resilience_service.get_resilience_assurance()
        except Exception as e:  # noqa: BLE001
            logger.warning("Compliance-report join failed: %s", _mask_exc(e))
        if assurance_resp is not None:
            artifact = getattr(assurance_resp, "aws_artifact", None)

        return derive_third_party_risk(concentration, continuity, artifact)

    def _macie_exposure(self):
        """The R.5.1 inputs off Macie, for HKMA-R-5.1.

        Returns `(exposure, None)` when Macie answered live, `(None, reason)` when it did
        not. The derivation is `core.hkma_art_verdicts.derive_macie_exposure`, shared with
        the evaluate path's `macie` evaluator; only the call and its failure handling live
        here. The invocation-log-sink prefix test happens inside that derivation, so the
        bucket NAME never crosses back into this module.
        """
        try:
            resp = self._macie().get_data_sensitivity()
        except Exception as e:  # noqa: BLE001 - any Macie failure is the same answer
            reason = _mask_exc(e)
            logger.warning("Macie data-sensitivity join failed: %s", reason)
            return None, reason

        return derive_macie_exposure(resp)

    # ─────────────────────────── HKMA ART: why these seven ───────────────────────────
    #
    # HKMA ART read 20 controls / 0 assessed / 0% while SEVEN of its controls declared an
    # `autoDetectSource` in the frontend checklist and every one of those probes answered
    # live. The cause was structural, not a missing feature: there are TWO independent
    # auto-detect paths, and only one of them reaches the stored posture.
    #
    #   * The UI checklist path reads `autoDetectSource` and POSTs /govern/controls/evaluate.
    #     Its verdicts are EPHEMERAL - useControlEvaluation.ts never persists one.
    #   * THIS path persists, and is what `assessed_count` counts. Its control -> source
    #     mapping is the hand-written table spread across the probes below, and the string
    #     "hkma" appeared in it zero times.
    #
    # So the fix is to add the HKMA arms here. What it is NOT is "add the seven pairs the
    # frontend already declares", because FIVE of those seven live verdicts were existence
    # proxies returning PASS - the generic per-source evaluators behind /evaluate ignore
    # `control_id` entirely, so a PASS from one evidences only that the source's subject
    # exists. Persisting those five would have put unearned evidence of record into the
    # attestation table: precisely the defect class removed from eight other probes, at the
    # cost of a regulator-facing framework rather than an internal one. Measured live before
    # this change:
    #
    #   HKMA-A-3     pass  bedrock-agents      "7 agents in registry"
    #   HKMA-R-4.2   pass  cloudwatch          "76 CloudWatch alarms"
    #   HKMA-R-4.4   pass  cloudtrail          "trail active; >=3950 AI API calls/24h"
    #   HKMA-R-5.1   pass  glue                "1 databases, 1 tables"   <- the one database
    #                                           is literally `aws:cloudtrail`, 0 rulesets
    #   HKMA-R-5.3   fail  bedrock-guardrails  real per-agent coverage
    #   HKMA-T-9     pass  sagemaker           "1 models registered, 1 endpoints"
    #
    # Each was re-decided against what the CONTROL claims rather than what the probe can
    # reach:
    #
    #   KEPT AT ITS SOURCE, because the measurement is already real:
    #     * R-5.3, T-7 -> bedrock-guardrails. The shared per-agent coverage ladder, reused
    #       verbatim. Capped below PASS - see _HKMA_LAYERED_EVIDENCE_CAP.
    #
    #   RE-POINTED, because a better measurement of the SAME claim exists in this codebase:
    #     * A-3 -> the fleet's use-case inventory census (30 in / 8 out of 38), replacing
    #       "agents exist". A-3 has TWO limbs and AVA measures one of them.
    #     * R-4.4 -> the audit POSTURE (21 measured non-repudiation controls), replacing
    #       "a CloudTrail trail exists". Object Lock absent and versioning never enabled
    #       are facts about whether the records are auditable; a trail existing is not.
    #     * R-5.1 -> Macie, replacing Glue. Glue passed on one database named
    #       `aws:cloudtrail` with zero data-quality rulesets, which is not data governance
    #       by any reading. Macie is ENABLED and has FINDINGS, which is a measured negative.
    #     * R-4.2 -> the AI-namespace alarm filter this file already computes, replacing the
    #       raw alarm count. 0 of 76 alarms watch an AI/agent namespace at all.
    #
    #   PROBE REMOVED, because no measurement in AVA speaks to the control:
    #     * T-9 (bias monitoring, customer redress, disclosure of A.I. use). Its
    #       `autoDetectSource: 'sagemaker'` is deleted from the frontend checklist. "1
    #       SageMaker model registered" is a non-sequitur for all three limbs, and the
    #       honest state of this control is NOT ASSESSED. Nothing is written here for it:
    #       hkma-art held zero stored attestations before this change (verified against the
    #       live table), so unlike the downgrades elsewhere in this file there is no
    #       fabricated PASS that silence would leave standing. Removing a wrong probe is
    #       the improvement; substituting a different existence check would not be.
    #
    # THE RE-POINTING LEFT THE OTHER PATH BEHIND, AND THAT IS NOW FIXED. For a while this
    # file wrote `agent-inventory` / `audit-posture` / `macie` while the frontend checklist
    # still declared `bedrock-agents` / `cloudtrail` / `glue` for the same three controls -
    # and POST /govern/controls/evaluate dispatches on exactly that string. So the
    # checklist tab kept running the three existence probes abandoned here and could draw a
    # green verdict beside the non-passing attestation stored below, on one screen, from one
    # account. Renaming the checklist values alone would not have fixed it either: an
    # unrecognised source falls through to EvaluationStatus.UNKNOWN, which loses a real
    # verdict. Both paths now run ONE derivation - core/hkma_art_verdicts.py, the same
    # arrangement core/guardrail_coverage.py already had for R-5.3/T-7 - and the three
    # checklist values were re-pointed to match. The ladder, the measurement shape and the
    # "what this cannot see" sentences are shared; only the per-kind wording below is this
    # file's. tests/test_govern_controls_hkma_parity.py asserts the two reach the same
    # status and confidence from the same inputs.
    #
    # The other 13 controls stay unmapped. Several are irreducibly non-technical - a
    # board-approved strategy (A-1), resources and training (R-6), documented
    # explainability (T-8) - and inventing an AWS proxy for those is the same error in a
    # new place.
    #
    # NO HKMA ARM BELOW CAN WRITE A PASS. That is a conclusion, not a policy: every one of
    # the six is conjunctive, and in each case at least one limb is a process or policy fact
    # that no AWS read can reach (A-3's restriction limb, R-4.4's lifecycle documentation,
    # R-5.1's contractual bars on provider re-use, R-4.2's intermediate-step oversight,
    # R-5.3/T-7's layers beyond a content filter). Each arm therefore carries the same
    # belt-and-braces guard the guardrail probe introduced: if a future edit routes a PASS
    # into one, it is logged at error and recorded as in-progress instead.
    #
    # CONTROL ID CONTRACT: every control_id below must be the `id` of a control in
    # COMPLIANCE_CENTER_FRAMEWORKS (frontend/src/components/govern/mockData.ts), because
    # useComplianceAttestations.ts merges by exactly that key - `attestations.get(fw.id +
    # ctrl.id)`. A spelling this file invents is not a display bug, it is a silent
    # correctness bug in the opposite direction from the usual one: the miss is
    # indistinguishable from "not assessed", so the control keeps its SEEDED status while the
    # page has already flipped to LIVE because other attestations did arrive. A seeded pass
    # then renders under a Live badge.
    #
    # Measured 2026-09-14, before this fix: 10 of 24 stored attestations used an id present
    # nowhere in that checklist - all 3 nist-ai-rmf rows (this file emitted the frontend's
    # `section` value, "GOVERN 1.6", where its `id` is "NIST-GV-1.6") and 7 of 11 finos-air
    # rows (AIR-D-### / AIR-P-###, prefixes that do not exist in the FINOS taxonomy at all;
    # the real families are AIR-OP/SEC/RC for risks and AIR-PREV/AIR-DET for mitigations).
    # The frontend's 46 FINOS entries are the complete published set - 23 risks (11 OP + 9
    # SEC + 3 RC) and 23 mitigations (15 PREV + 8 DET) - so any FINOS id outside those 46 is
    # necessarily wrong, not merely unlisted. Re-keyed by MEANING against each frontend
    # control's label, and cross-checked against the `autoDetectSource` that frontend already
    # declares for it, so each assertion below is one the checklist itself expects from this
    # exact AWS source.
    #
    # owasp-llm-top10 (LLM01-1 ...) and sr26-2 (GOV-1, USE-2) were verified to match already.
    #
    # THIS CONTRACT IS NOW ENFORCED, not merely stated. It was a comment with nothing behind
    # it from 2026-09-14 until the control catalogs were unified, which is why the ids could
    # drift in the first place. core/compliance_catalog.py makes the checklist readable from
    # Python, and tests/test_govern_compliance_catalog.py statically reads every
    # (framework_id, control_id) pair this method writes and asserts the catalog contains it.
    # One exemption exists, documented at its emit site below: finos-air / AIR-D-002 from the
    # aws-config probe, which has no correct FINOS control to attach to.
    #
    # EXISTENCE IS EVIDENCE FOR SOME CLAIMS AND FABRICATION FOR OTHERS. That distinction is the
    # organising rule for all nine probes below, and it used to be applied to exactly one.
    #
    # An existence check is honest evidence for a control whose claim IS existence or
    # readability - "mechanisms are in place to inventory AI systems" is established by the
    # inventory being enumerable, and nothing stronger is needed. It is FABRICATION for a
    # control whose claim is coverage, enforcement, configuration, or a negative: "rate
    # limiting implemented", "least privilege", "no secrets in system prompts" are not
    # established by a REST API, an IAM policy, or a secret existing somewhere.
    #
    # Eight probes asserted ControlStatus.PASS across twenty controls from the mere EXISTENCE
    # of an AWS resource, and `_apply_auto_detection` PERSISTS that verdict - so the claim
    # outlived the request that made it and a human reading the row could not tell that nothing
    # had been assessed. Each of the twenty was re-classified:
    #
    #   MEASURED (an existence check replaced by a real one, at the cost of one bounded call):
    #     * CloudTrail -> AIR-DET-001. `GetTrailStatus.IsLogging` plus a Bedrock DATA-event
    #       selector from `GetEventSelectors`. A stopped trail can no longer pass, and neither
    #       can a trail that records no AI activity.
    #     * API Gateway -> LLM10-1, AIR-PREV-008. `GetStages` -> `methodSettings`
    #       `throttlingRateLimit` / `throttlingBurstLimit` for the throttle, and the stage's
    #       own `webAclArn` for the WAF half of AIR-PREV-008 (free - same response).
    #     * CloudWatch -> the AI monitoring controls. Alarms are filtered to AI/agent
    #       namespaces before any of them is asserted, and AIR-DET-009's Denial-of-Wallet half
    #       needs a spend/token alarm specifically.
    #     * Cost Explorer -> LLM10-2. `budgets:DescribeBudgets` for the quota and
    #       `DescribeBudgetActionsForBudget` for the "circuit-breaker" in the control's own
    #       label. Cost Explorer being reachable is now only the prerequisite.
    #
    #   HONEST EXISTENCE (kept as a PASS because existence genuinely is the claim, with the
    #   confidence lowered to what an existence check supports and the evidence string stating
    #   what was and was not observed):
    #     * Bedrock Agents -> NIST-GV-1.6 ("mechanisms are in place to inventory AI systems"),
    #       sr26-2 GOV-1 ("model inventory maintained").
    #     * AWS Config -> AIR-D-002, whose claim is that configuration-compliance monitoring is
    #       configured.
    #
    #   DOWNGRADED (not measurable from this AWS read at all, so no PASS is written; the row
    #   carries IN_PROGRESS and an evidence string naming what is missing, which is strictly
    #   better than silence because it OVERWRITES the fabricated PASS the old probe persisted):
    #     * IAM -> AIR-PREV-012, LLM08-1, LLM06-1. One policy granting Action:* on Resource:*
    #       satisfied the old count.
    #     * Secrets Manager -> LLM07-1. The control asserts a NEGATIVE and the offered evidence
    #       was that secrets exist; the inference ran backwards.
    #     * Bedrock Agents -> AIR-OP-005 (FM versioning), LLM03-1 (model provenance). The
    #       ListAgents summary carries no foundation-model identifier at all.
    #     * CloudWatch -> AIR-OP-014 (alignment/goal drift), AIR-OP-019 (data quality and
    #       drift). An alarm existing is not a drift or data-quality monitor.
    #     * CloudTrail -> NIST-MG-3.1, which is about THIRD-PARTY entities.
    #
    # No control id was re-pointed to a different framework and none was invented to host a
    # measurement - see the CONTROL ID CONTRACT above. Where a measurement had no correct home,
    # the measurement was dropped, not the contract.
    #
    # The guardrail probe (step 1) was fixed first and is the model the rest follow. It joins
    # the fleet's per-agent attachment measurement and can only write a PASS when every fleet
    # agent was readable and every one of them has a guardrail attached. It is still not an
    # efficacy test - it reads attachment, not whether the attached guardrail blocks anything -
    # and a guardrail passed per request at invocation time is invisible to it, which its own
    # evidence string says. Every probe below inherits two of its rules: a FAILED read writes
    # NOTHING (an empty list after a failure is an artifact of the failure, not a fact about
    # the account), and any arm that can reach a PASS carries a belt-and-braces guard that
    # refuses to persist one when the measurement behind it is absent.

    # EVIDENCE COUNT CONTRACT: every `details` string below is user-visible - it is returned
    # verbatim by POST /govern/compliance/auto-detect and stored on the attestation row - so a
    # number in it is read as a measurement.
    #
    # Every one of these reads was a single capped page. `list_policies(MaxItems=10)` reported
    # "10 custom IAM policies defined" for any account with 10 or more, and the same shape
    # applied to Secrets Manager (MaxResults=10), CloudWatch alarms (MaxRecords=10), and API
    # Gateway (limit=10), while the Bedrock guardrails / Config rules / Bedrock agents reads
    # took whatever the service's DEFAULT page size happened to be and called it a total.
    #
    # That page-size fix left the verdicts alone: `if items:` is a correct EXISTENCE test even
    # from a capped page, since the first page proves existence whether or not more pages exist.
    # Where a bound is still hit, `_count_phrase` says "at least N" rather than implying a total.
    #
    # What a correct existence test cannot do is answer a COVERAGE question, which is the
    # separate defect fixed in step 1: `if guardrails:` proved guardrails existed and was then
    # written down as a per-agent attachment claim. Its count is still reported, as the
    # prerequisite it is; the verdict comes from the fleet join.

    def _emit(
        self,
        results: List[AutoDetectionResult],
        controls: Sequence[Tuple[str, str]],
        *,
        source: str,
        status: ControlStatus,
        confidence: float,
        details: str,
    ) -> None:
        """Record one verdict against each control in `controls`, and persist it.

        Factored out because a probe now writes MORE THAN ONE verdict: the same CloudWatch
        alarm read passes AIR-DET-004 and declines AIR-OP-014, which the old
        one-status-per-probe loop could not express at all - a probe had a single verdict and
        every control it touched inherited it.

        `details` is masked here as a last line of defence. It is returned verbatim by
        POST /govern/compliance/auto-detect and stored on the attestation row, so an AWS error
        quoted into it would persist the caller's own role ARN. The mask helpers are
        idempotent, so an already-masked string is unchanged.
        """
        safe = _mask(details)
        for framework_id, control_id in controls:
            result = AutoDetectionResult(
                control_id=control_id,
                framework_id=framework_id,
                detected_status=status,
                source=source,
                confidence=confidence,
                details=safe,
            )
            results.append(result)
            self._apply_auto_detection(result)

    async def run_auto_detection(self) -> List[AutoDetectionResult]:
        """Run auto-detection from AWS services and update attestations.

        Seventeen probes. Each one decides, per control, whether the thing it can actually
        read supports that control's claim - see the long comment above for the
        classification and for which of the twenty formerly-existence-based controls are now
        measured, kept as honest existence claims, or downgraded to a non-passing verdict.

        The HKMA ART arms (probes 10-16, plus the HKMA emits inside probes 1 and 5) have
        their own rationale block above, because that framework reached a stored posture of
        0/0 while seven of its controls already had live probes answering under a DIFFERENT
        code path. Probes 13-16 were added on 2026-10-28 and are a different kind of fix
        from 10-12: those re-pointed controls off existence proxies, while R.4.1, R.4.3, A.2
        and R.5.2 were measured by surfaces this product already published and graded by
        nothing - three of the four were green or in-progress on a DEMO SEED. Probe 17
        closes the same gap for `aws-rai-lens`, which reached 0 of 35 assessed while the
        eight-dimension Responsible-AI posture that can evidence twelve of them was already
        published live; its rationale block sits at its emit site.

        The first nine probes read AWS directly. The last eight JOIN measurements this
        codebase already makes properly - the audit posture, Macie, the fleet's use-case
        census, the resilience-assurance posture, simulated kill-switch armability, the
        Identity Center accountability join, model continuity plus measured vendor
        concentration, and the RAI posture - rather than deriving weaker second versions of
        them here.

        Two rules hold across all seventeen. A failed read writes NOTHING, because an empty
        item list after a failure is an artifact of the failure rather than a fact about the
        account - and for the joined services, a `live=False` response is such a failure.
        And every probe writes through `_apply_auto_detection`, which never overwrites a
        manual attestation.

        TEN OF THE TWENTY HKMA CONTROLS ARE NOW PROBED AND NONE OF THE TWENTY CAN PASS.
        Both numbers belong in one sentence: automating coverage here RAISES
        `auto_detected_count` and LOWERS `coverage_pct`, because every arm is capped below
        PASS and the rows it overwrites included seeded passes. That is the honesty property
        working rather than a regression.
        """
        results: List[AutoDetectionResult] = []

        # 1. Check Bedrock Guardrails
        #
        # EXISTENCE IS NOT COVERAGE, and this arm used to write the opposite DOWN. A non-empty
        # `list_guardrails` stamped ControlStatus.PASS at confidence 0.9 onto all five controls
        # below with the evidence "N guardrails configured". Three of them - AIR-PREV-003
        # (User/App/Model firewalling), AIR-PREV-017 (AI firewall implementation), LLM01-1
        # (prompt injection) - are prevention controls whose entire claim is about ATTACHMENT,
        # and a guardrail can exist in an account with nothing attached to it anywhere.
        #
        # The evaluate path (govern_controls_service) was fixed first. This one was the more
        # dangerous half: its verdict is persisted into the attestation table, read back later
        # as an attestation of record, and counted in the reported posture - so the claim
        # outlived the request that made it, and a human reading the row could not tell that
        # no agent had been looked at.
        #
        # The verdict now comes from the same shared ladder the evaluate path uses
        # (core.guardrail_coverage.coverage_verdict), and a PASS is written only when
        # `fully_covered` holds - every fleet agent readable AND every one of them protected.
        try:
            bedrock = aws_clients.client("bedrock", self.govern_region)
            gr_read = paginate_bounded(
                bedrock, "list_guardrails", "guardrails",
                page_size=_GUARDRAIL_PAGE,
                max_items=_DETECT_MAX_ITEMS, budget_s=_DETECT_BUDGET_S,
            )
            guardrails = gr_read.items
            # None means "write nothing", which is reserved for the one case where this probe
            # measured nothing at all.
            verdict = None
            detail = None
            coverage = None
            unavailable = None

            if gr_read.failed:
                # An empty `items` after a failure is an artifact of the failure, NOT a fact
                # about the account (see PageResult). "No guardrails exist" and "the call did
                # not answer" are different claims, and only the first is a finding - so this
                # writes nothing rather than attesting an absence it never observed.
                logger.warning(
                    "Guardrail auto-detection wrote nothing: %s",
                    mask_account_id(
                        mask_arn_in_text(gr_read.note or "list_guardrails failed")
                    ),
                )
            elif not guardrails:
                # Answerable from this one call: there is nothing in the account that COULD be
                # attached. The fleet is deliberately not consulted, matching the evaluate
                # path's first arm. This used to write nothing at all, which left any PASS a
                # previous run had stored in place after the guardrails were deleted.
                verdict = NO_GUARDRAIL_IN_ACCOUNT
                detail = (
                    "No Bedrock guardrails exist in this account/region, so none is attached "
                    "to any fleet agent. Per-agent coverage was not consulted: there is "
                    "nothing that could be attached."
                )
            else:
                coverage, unavailable = self._fleet_guardrail_coverage()
                verdict = coverage_verdict(coverage)
                if coverage is None:
                    # NOT a pass, and not silently downgraded either: the number that used to
                    # be the whole verdict is kept as the prerequisite it actually is.
                    detail = (
                        f"{_count_phrase(gr_read, 'guardrails')} exist in this account/region, "
                        f"but per-agent coverage was NOT measured ({unavailable}), so this "
                        "establishes no agent as protected"
                    )
                else:
                    # One phrase, shared with the evaluate path, so the two cannot describe the
                    # same measurement differently.
                    detail = (
                        f"{_count_phrase(gr_read, 'guardrails')} exist in this account/region; "
                        + coverage_evidence_phrase(coverage)
                    )

            if verdict is not None:
                status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                if status is ControlStatus.PASS and not (coverage and coverage.fully_covered):
                    # Belt and braces over the one thing this change exists to prevent. The
                    # ladder already gates PASS on `fully_covered`; if a future edit loosens
                    # it, this refuses to persist the pass rather than letting it reach the
                    # table.
                    logger.error(
                        "Refusing to write a PASS for guardrail coverage without full measured "
                        "coverage (verdict=%s); recording it as in-progress instead",
                        verdict.kind,
                    )
                    status = ControlStatus.IN_PROGRESS

                # All five carry the same verdict, as they did before: one guardrail-coverage
                # measurement is the evidence for all of them. What changed is that the verdict
                # is now that measurement rather than the existence check.
                for control in [
                    # "Prompt injection (direct and indirect) mitigated"
                    ("finos-air", "AIR-SEC-010"),
                    # was AIR-P-001 "input validation" -> "User/App/Model firewalling and
                    # filtering", whose seeded evidence is literally "Input guardrails".
                    ("finos-air", "AIR-PREV-003"),
                    # was AIR-P-002 "output filtering" -> "AI firewall implementation and
                    # management", seeded evidence "Guardrails firewall config". A configured
                    # guardrail IS the AI firewall doing the output content filtering, so this
                    # is a tighter evidence-to-claim link than the id it replaces; the
                    # alternative reading, AIR-OP-020 "reputational risk controls in place",
                    # needs an extra inference from content filters to reputational risk.
                    ("finos-air", "AIR-PREV-017"),
                    ("owasp-llm-top10", "LLM01-1"),
                    ("owasp-llm-top10", "LLM02-1"),
                ]:
                    result = AutoDetectionResult(
                        control_id=control[1],
                        framework_id=control[0],
                        detected_status=status,
                        source="bedrock-guardrails",
                        # From the shared ladder. 0.9 survives only for full measured coverage;
                        # the old 0.9 was attached to an existence check, which is the
                        # confidence claim this fix retires.
                        confidence=verdict.confidence,
                        details=detail,
                    )
                    results.append(result)
                    self._apply_auto_detection(result)

                # HKMA ART R.5.3 and T.7 take the SAME measurement and the same ladder -
                # the one thing this must not do is derive a second coverage verdict - but
                # they cannot inherit a PASS from it, so they are emitted separately.
                #
                # R.5.3 is "layered security and access controls against manipulation of
                # A.I. outcomes", and its own text says institutions "should not rely
                # solely on model instructions or filters". A guardrail IS a filter. So
                # full attachment across the fleet would evidence ONE named layer and
                # leave the control's access-control layer unmeasured; the guidance
                # explicitly refuses to accept the filter as sufficient assurance.
                #
                # T.7 is "accountability for A.I.-generated outputs ... with safeguards
                # against unreliable output AND defined conditions for withholding,
                # referring or blocking outputs from triggering actions". Guardrail
                # attachment evidences the safeguard limb. The defined-conditions limb is
                # a documented decision rule, which no AWS read returns.
                #
                # Both are therefore capped at IN_PROGRESS, which is the same
                # "a conjunctive control is not satisfied by half of it" rule AIR-DET-009
                # and AIR-PREV-008 already apply - applied here to a PASS rather than to a
                # half-measurement. The non-passing arms keep the ladder's outcome, since
                # a measured shortfall in a named layer is a genuine finding for a layered
                # control; only the confidence is capped.
                hkma_status = status
                if hkma_status is ControlStatus.PASS:
                    hkma_status = ControlStatus.IN_PROGRESS
                hkma_confidence = min(verdict.confidence, _HKMA_LAYERED_EVIDENCE_CAP)
                layering_caveat = (
                    " HKMA ART is explicit that institutions should not rely solely on "
                    "model instructions or filters, so guardrail coverage is PARTIAL "
                    "evidence for this control even at full attachment: the access-control "
                    "and data-access layers it also requires, and T.7's defined conditions "
                    "for withholding or referring an output before it triggers an action, "
                    "are not measured by this probe. This control can therefore never be "
                    "passed from here."
                )

                if hkma_status is ControlStatus.PASS:
                    # Unreachable - hkma_status was just forced off PASS. Kept so the
                    # invariant is enforced rather than merely intended, in the same shape
                    # as the guard above it.
                    logger.error(
                        "Refusing to write a PASS for an HKMA control from guardrail "
                        "coverage alone (verdict=%s); recording it as in-progress instead",
                        verdict.kind,
                    )
                    hkma_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [
                        # §R.5 Cyber risks. autoDetectSource 'bedrock-guardrails' in the
                        # frontend checklist, so this source is the one the checklist
                        # itself nominates for this control.
                        ("hkma-art", "HKMA-R-5.3"),
                        # §T.7. Same checklist source, same measurement.
                        ("hkma-art", "HKMA-T-7"),
                    ],
                    source="bedrock-guardrails",
                    status=hkma_status,
                    confidence=hkma_confidence,
                    details=detail + layering_caveat,
                )
        except Exception as e:
            # Masked: an AccessDenied from either boto3 call quotes the caller's role ARN.
            logger.warning(
                "Guardrails auto-detection failed: %s",
                mask_account_id(mask_arn_in_text(f"{type(e).__name__}: {e}")),
            )

        # 2. Check CloudTrail
        #
        # EXISTENCE WAS NOT EVEN LOGGING. This probe wrote PASS at confidence 0.95 - the
        # highest in the file - because `describe_trails` returned a trail, and it never asked
        # whether that trail was switched on. `StopLogging` leaves the resource in place and
        # `DescribeTrails` keeps returning it, so a trail can sit stopped indefinitely while
        # the loudest attestation in the table claims the account is audited.
        # `GetTrailStatus` answers that directly, in one call per trail.
        #
        # The second half is AI-SPECIFICITY. Management events record Bedrock control-plane
        # calls (CreateAgent, PutGuardrail); what makes model and agent INVOCATION auditable is
        # a Bedrock DATA-event selector, which is off by default. A trail with none is logging,
        # and is logging nothing about AI activity - so AIR-DET-001 now needs a trail that is
        # both logging AND carrying Bedrock data events.
        #
        # NIST-MG-3.1 is no longer passed from here and cannot be. Its label is "AI risks and
        # benefits from THIRD-PARTY entities are monitored" and the frontend checklist's own
        # autoDetectSource for it is 'config-rules', with seeded evidence "Vendor risk
        # monitoring". A trail in this account says nothing about a vendor. It is still
        # WRITTEN, as a non-passing verdict naming the gap, because the row has to be able to
        # overwrite the PASS this probe already persisted - staying silent leaves that standing.
        try:
            cloudtrail = aws_clients.client("cloudtrail", self.govern_region)
            # Deliberately NOT paged. cloudtrail:DescribeTrails takes no MaxResults and its
            # response shape carries no token at all (verified on botocore 1.43.108: output is
            # `trailList` alone), so one call returns every trail. This count was never capped
            # and needs no "at least" hedge.
            trails = cloudtrail.describe_trails().get("trailList", [])

            # Bounded fan-out: capped AND deadlined, so a hundred-trail organization account
            # cannot turn one probe into a hundred serial control-plane calls.
            deadline = time.monotonic() + _DETECT_BUDGET_S
            scanned = 0
            status_unreadable = 0
            logging_trails = 0
            bedrock_data_events = 0
            selectors_unreadable = 0

            for trail in trails[:_TRAIL_SCAN_CAP]:
                if time.monotonic() >= deadline:
                    break
                # ARN first: DescribeTrails includes SHADOW trails (a multi-region trail homed
                # in another region) and GetTrailStatus resolves a bare name only for a trail
                # homed here, so the ARN is the reference that works for both.
                ref = trail.get("TrailARN") or trail.get("Name")
                if not ref:
                    continue
                scanned += 1
                try:
                    is_logging = bool(cloudtrail.get_trail_status(Name=ref).get("IsLogging"))
                except (ClientError, BotoCoreError) as e:
                    # Per-trail, so one unreadable trail does not decide the whole probe - and
                    # it is counted, not swallowed, because "unreadable" must not look like
                    # "not logging".
                    status_unreadable += 1
                    logger.warning("GetTrailStatus failed for a trail: %s", _mask_exc(e))
                    continue
                if not is_logging:
                    continue
                logging_trails += 1
                try:
                    if _captures_bedrock_data_events(
                        cloudtrail.get_event_selectors(TrailName=ref)
                    ):
                        bedrock_data_events += 1
                except (ClientError, BotoCoreError) as e:
                    selectors_unreadable += 1
                    logger.warning("GetEventSelectors failed for a trail: %s", _mask_exc(e))

            cap_note = (
                f" Bounded scan: {scanned} of {len(trails)} trails examined "
                f"(cap {_TRAIL_SCAN_CAP})."
                if scanned < len(trails)
                else ""
            )
            unreadable_note = (
                f" Logging state was unreadable on {status_unreadable} trail(s)."
                if status_unreadable
                else ""
            )
            selector_note = (
                f" Event selectors were unreadable on {selectors_unreadable} trail(s)."
                if selectors_unreadable
                else ""
            )

            if not trails:
                # A SUCCESSFUL read establishing an absence. Different from a failed read,
                # which writes nothing at all.
                status = ControlStatus.IN_PROGRESS
                confidence = 0.8
                detail = (
                    "No CloudTrail trail exists in this account/region, so no API activity - "
                    "AI or otherwise - is being recorded here. Measured by "
                    "cloudtrail:DescribeTrails, which returns every trail in one call."
                )
            elif scanned and status_unreadable == scanned:
                status = ControlStatus.IN_PROGRESS
                confidence = 0.3
                detail = (
                    f"{len(trails)} CloudTrail trails exist, but the logging state of none of "
                    f"the {scanned} examined could be read, so whether anything is being "
                    f"recorded is NOT established - a trail's existence does not imply it is "
                    f"switched on.{unreadable_note}{cap_note}"
                )
            elif logging_trails == 0:
                status = ControlStatus.IN_PROGRESS
                confidence = 0.85
                detail = (
                    f"{len(trails)} CloudTrail trails exist and NONE of the {scanned} examined "
                    f"is logging (cloudtrail:GetTrailStatus IsLogging=false), so their "
                    f"existence records nothing. A stopped trail is still returned by "
                    f"DescribeTrails, which is all the previous check "
                    f"counted.{unreadable_note}{cap_note}"
                )
            elif bedrock_data_events == 0:
                status = ControlStatus.IN_PROGRESS
                confidence = 0.5
                detail = (
                    f"{logging_trails} of {scanned} CloudTrail trails examined are actively "
                    f"logging (GetTrailStatus IsLogging=true), but none carries a Bedrock "
                    f"DATA-event selector (AWS::Bedrock::*), so model and agent INVOCATIONS "
                    f"are absent from the audit record and AI data movement is not auditable "
                    f"from CloudTrail. Management events still record Bedrock control-plane "
                    f"calls.{selector_note}{unreadable_note}{cap_note}"
                )
            else:
                status = ControlStatus.PASS
                confidence = 0.6
                detail = (
                    f"{logging_trails} of {scanned} CloudTrail trails examined are actively "
                    f"logging (GetTrailStatus IsLogging=true) and {bedrock_data_events} of "
                    f"those carry a Bedrock DATA-event selector, so model and agent "
                    f"invocations reach the audit record. This measures the AUDIT RECORD only: "
                    f"no DLP content inspection, redaction or egress block was observed, so "
                    f"the control's prevention half is NOT "
                    f"evidenced.{selector_note}{unreadable_note}{cap_note}"
                )

            if status is ControlStatus.PASS and not (logging_trails and bedrock_data_events):
                # Belt and braces over the one thing this change exists to prevent, in the
                # same shape as the guardrail probe's guard. The arms above already gate the
                # PASS; if a future edit loosens one, this refuses to persist it.
                logger.error(
                    "Refusing to write a PASS for CloudTrail AI auditability without a "
                    "logging trail carrying Bedrock data events (logging=%d, "
                    "bedrock_data_events=%d); recording it as in-progress instead",
                    logging_trails, bedrock_data_events,
                )
                status = ControlStatus.IN_PROGRESS

            self._emit(
                results,
                [
                    # was AIR-D-001 "audit logging" -> "AI data leakage prevention and
                    # detection". Not a string mangle of AIR-D-001 into AIR-DET-001: this is
                    # the one frontend FINOS control that declares autoDetectSource
                    # 'cloudtrail', with seeded evidence "DLP + CloudTrail", so the checklist
                    # itself treats this source as this control's evidence.
                    ("finos-air", "AIR-DET-001"),
                ],
                source="cloudtrail",
                status=status,
                confidence=confidence,
                details=detail,
            )

            # Never a PASS from here. MANAGE 3.1 -> the frontend carries that string on
            # `section`; the join key is `id`. The id is correct and the SOURCE is wrong, which
            # is why this is a downgrade rather than a re-point.
            self._emit(
                results,
                [("nist-ai-rmf", "NIST-MG-3.1")],
                source="cloudtrail",
                status=ControlStatus.IN_PROGRESS,
                confidence=0.2,
                details=(
                    "NOT ASSESSED by this probe, recorded as such so the PASS an existence "
                    "check persisted here cannot stand. This control is 'AI risks and benefits "
                    "from third-party entities are monitored'; CloudTrail records API activity "
                    "in THIS account and establishes nothing about a vendor. Evidencing it "
                    "needs a third-party/vendor AI risk monitoring record - the frontend "
                    "checklist's own autoDetectSource for this control is 'config-rules', not "
                    "'cloudtrail'."
                ),
            )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            # A failed read writes NOTHING. An empty trail list after a failure is an artifact
            # of the failure, not a fact about the account. Masked: an AccessDenied quotes the
            # caller's own role ARN.
            logger.warning("CloudTrail auto-detection wrote nothing: %s", _mask_exc(e))

        # 3. Check AWS Config rules
        try:
            config = aws_clients.client("config", self.govern_region)
            # No page_size: DescribeConfigRules declares no maximum in the service model, so
            # botocore would raise PaginationError for a PageSize it has no limit key for.
            # Paged to completion at the service default instead, which is what makes the
            # count exact.
            rules_read = paginate_bounded(
                config, "describe_config_rules", "ConfigRules",
                max_items=_DETECT_MAX_ITEMS, budget_s=_DETECT_BUDGET_S,
            )
            rules = rules_read.items
            if rules_read.failed:
                # Same rule as every other probe: a failed read writes nothing.
                logger.warning(
                    "AWS Config auto-detection wrote nothing: %s",
                    _mask(rules_read.note or "describe_config_rules failed"),
                )
            else:
                # UNMAPPED, deliberately, and the only id in this file that is not a real
                # FINOS control. "N Config rules active" evidences continuous configuration
                # compliance monitoring, and none of the 46 published FINOS AIR controls means
                # that - the frontend annotates config-rules as an auto-detect source only on
                # NIST-MS-2.7, NIST-MG-3.1 and EU AI Act Art.15, never on a FINOS control.
                # Since the frontend carries the complete FINOS set, there is no correct FINOS
                # id to move this to, so inventing one (AIR-DET-002 does not appear in the
                # taxonomy anywhere in this repo) would be fabricating a control to host a
                # measurement.
                #
                # Left as-is rather than silently re-pointed: attaching it to EU AI Act Art.15
                # would render, but marking an EU AI Act article PASS because some Config rules
                # exist is a materially stronger claim than any other probe here makes. The row
                # therefore stays measured-but-not-displayable pending a decision on whether
                # this scanner should assert a FINOS control at all.
                #
                # It no longer collides, which it did until this change: the CloudWatch scanner
                # in step 5 also wrote sk="AIR-D-002" (as "anomaly detection"), so the second
                # write overwrote this one inside a single auto-detect run. Verified live on
                # 2026-09-14 - the stored AIR-D-002 row carried auto_detection_source
                # "cloudwatch", so the aws-config result was already being lost before it ever
                # reached the id-mismatch drop. That half is fixed: CloudWatch now writes
                # AIR-DET-009.
                #
                # KEPT AS A PASS, because for this row existence genuinely IS the claim:
                # "continuous configuration-compliance monitoring is configured" is established
                # by rules existing, and nothing stronger is needed for it. What changed is the
                # confidence (0.85 -> 0.5, which is what an existence check supports) and the
                # evidence string, which now states the two things the count does not show -
                # that no rule was shown to evaluate an AI/Bedrock resource, and that no rule's
                # own compliance RESULT was read, so the configuration being monitored is not
                # thereby compliant.
                if rules:
                    status = ControlStatus.PASS
                    confidence = 0.5
                    detail = (
                        f"{_count_phrase(rules_read, 'AWS Config rules')} active, so continuous "
                        "configuration-compliance MONITORING is configured - that existence is "
                        "the whole of this row's claim and the rule list is direct evidence for "
                        "it. Not shown: that any rule evaluates an AI, Bedrock or agent "
                        "resource, and that any evaluated resource is compliant (no rule's "
                        "compliance result was read)."
                    )
                else:
                    status = ControlStatus.IN_PROGRESS
                    confidence = 0.8
                    detail = (
                        "No AWS Config rules exist in this account/region, so there is no "
                        "continuous configuration-compliance monitoring to evidence."
                    )
                self._emit(
                    results,
                    [("finos-air", "AIR-D-002")],
                    source="aws-config",
                    status=status,
                    confidence=confidence,
                    details=detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning("AWS Config auto-detection wrote nothing: %s", _mask_exc(e))

        # 4. Check Bedrock Agents (inventory)
        #
        # THE ONLY PROBE WHERE EXISTENCE WAS PART-RIGHT, so it splits two ways rather than
        # being downgraded wholesale. Listing the agents genuinely does demonstrate a readable
        # inventory, which is exactly what NIST-GV-1.6 ("mechanisms are in place to inventory
        # AI systems") and sr26-2 GOV-1 ("model inventory maintained") claim - those keep a
        # PASS at an honest confidence with the scope stated.
        #
        # AIR-OP-005 ("foundation model versioning tracked and managed") and LLM03-1 ("model
        # provenance verified") do not survive. Verified against the botocore 1.43.108
        # ListAgents output shape: an `agentSummary` carries agentId, agentName, agentStatus,
        # description, updatedAt, latestAgentVersion and guardrailConfiguration - and NO
        # foundation-model identifier at all. So the read cannot name a model, let alone its
        # version or its provenance. `latestAgentVersion` is the AGENT's version, a different
        # object from the foundation model the control is about.
        try:
            bedrock_agent = aws_clients.client("bedrock-agent", self.govern_region)
            agents_read = paginate_bounded(
                bedrock_agent, "list_agents", "agentSummaries",
                page_size=_AGENT_PAGE,
                max_items=_DETECT_MAX_ITEMS, budget_s=_DETECT_BUDGET_S,
            )
            if agents_read.failed:
                logger.warning(
                    "Bedrock Agents auto-detection wrote nothing: %s",
                    _mask(agents_read.note or "list_agents failed"),
                )
            else:
                agents = agents_read.items
                inventory = _count_phrase(agents_read, "Bedrock Agents")
                if agents:
                    inventory_status = ControlStatus.PASS
                    inventory_confidence = 0.7
                    inventory_detail = (
                        f"{inventory} are enumerable from bedrock-agent:ListAgents, so an "
                        "AI-system inventory IS readable from the control plane - which is "
                        "this control's claim, and the listing is direct evidence for it. "
                        "Scope stated: classic Bedrock Agents only. AgentCore runtimes and "
                        "Lambda-hosted or self-hosted agents are not in this list, and nothing "
                        "here speaks to the control's 'resourced according to organizational "
                        "risk priorities' clause."
                    )
                    registry_confidence = 0.6
                    registry_detail = (
                        f"{inventory} are enumerable from bedrock-agent:ListAgents, so a "
                        "registry of deployed AI systems is maintained and readable. Read this "
                        "as an AGENT inventory, not a model inventory: the ListAgents summary "
                        "carries agentId, agentName, agentStatus and latestAgentVersion and no "
                        "foundation-model identifier at all, so this evidence names no model."
                    )
                else:
                    # A successful read establishing an absence: the API answered and there is
                    # nothing to inventory, which is not the same as an inventory mechanism
                    # being in place.
                    inventory_status = ControlStatus.IN_PROGRESS
                    inventory_confidence = 0.7
                    inventory_detail = (
                        "No Bedrock Agents exist in this account/region, so this probe observed "
                        "no AI system to inventory. bedrock-agent:ListAgents answering empty "
                        "shows the API is reachable, not that an inventory mechanism covers the "
                        "estate - AgentCore runtimes and self-hosted agents are invisible to it."
                    )
                    registry_confidence = 0.7
                    registry_detail = inventory_detail

                self._emit(
                    results,
                    [
                        # GOVERN 1.6 "AI system inventory" -> the frontend's id for it.
                        # Confirmed by matching on `section`: NIST-GV-1.6 carries section
                        # 'GOVERN 1.6' and declares autoDetectSource 'bedrock-agents'.
                        ("nist-ai-rmf", "NIST-GV-1.6"),
                    ],
                    source="bedrock-agents",
                    status=inventory_status,
                    confidence=inventory_confidence,
                    details=inventory_detail,
                )
                self._emit(
                    results,
                    [("sr26-2", "GOV-1")],
                    source="bedrock-agents",
                    status=inventory_status,
                    confidence=registry_confidence,
                    details=registry_detail,
                )
                self._emit(
                    results,
                    [("finos-air", "AIR-OP-005")],  # Foundation model versioning
                    source="bedrock-agents",
                    status=ControlStatus.IN_PROGRESS,
                    confidence=0.3,
                    details=(
                        f"NOT ESTABLISHED by this probe, recorded as such so the PASS an "
                        f"existence check persisted here cannot stand. {inventory} are "
                        "enumerable, but bedrock-agent:ListAgents returns no foundation-model "
                        "identifier or version - only the AGENT's own latestAgentVersion, which "
                        "is a different object. Evidencing foundation-model versioning needs "
                        "the per-agent GetAgent/GetAgentVersion model id plus a record of "
                        "version changes over time, neither of which this scan reads."
                    ),
                )
                self._emit(
                    results,
                    [("owasp-llm-top10", "LLM03-1")],  # Model provenance
                    source="bedrock-agents",
                    status=ControlStatus.IN_PROGRESS,
                    confidence=0.2,
                    details=(
                        f"NOT ESTABLISHED by this probe, recorded as such so the PASS an "
                        f"existence check persisted here cannot stand. {inventory} are "
                        "enumerable, and an agent list verifies neither a model's origin nor "
                        "anyone's verification of it. Provenance needs a supply-chain record - "
                        "model source, signature or attestation - which no Bedrock list API "
                        "returns."
                    ),
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning("Bedrock Agents auto-detection wrote nothing: %s", _mask_exc(e))

        # 5. Check CloudWatch for monitoring (performance metrics)
        #
        # NOTHING RESTRICTED THE ALARMS TO AI. Six controls - including AIR-OP-014 "alignment
        # drift" and AIR-OP-019 "data quality monitoring" - went PASS at confidence 0.85
        # because `describe_alarms` returned anything at all, which includes one alarm on an
        # unrelated RDS instance. The fix is a namespace filter (`_is_ai_alarm`) applied before
        # any AI monitoring control is asserted, and it is free: the namespace is already in
        # the response this probe reads.
        #
        # Three of the six keep a PASS, because for them a configured AI alarm IS the claim:
        # AIR-DET-004 "AI system observability", NIST-MS-1.1 "approaches and metrics for
        # measurement of AI risks are developed and documented", sr26-2 USE-2 "performance
        # monitoring active". An alarm on an AWS/Bedrock metric is a developed, documented,
        # active metric threshold on an AI system.
        #
        # AIR-DET-009 conjoins two claims - "AI system alerting AND Denial of Wallet (DoW)
        # spend monitoring" - so passing it on the alerting half alone is the same category
        # error at half scale. It now needs a spend/token alarm as well (`_is_consumption_alarm`,
        # which costs no extra call either).
        #
        # AIR-OP-014 and AIR-OP-019 are downgraded unconditionally. An alarm existing on an AI
        # namespace is not a goal-drift monitor and not a data-quality monitor; those need a
        # drift or quality METRIC and an evaluation pipeline behind it.
        try:
            cloudwatch = aws_clients.client("cloudwatch", self.govern_region)
            alarms_read = paginate_bounded(
                cloudwatch, "describe_alarms", "MetricAlarms",
                page_size=_ALARM_PAGE,
                max_items=_DETECT_MAX_ITEMS, budget_s=_DETECT_BUDGET_S,
            )
            if alarms_read.failed:
                logger.warning(
                    "CloudWatch auto-detection wrote nothing: %s",
                    _mask(alarms_read.note or "describe_alarms failed"),
                )
            else:
                alarms = alarms_read.items
                ai_alarms = [a for a in alarms if _is_ai_alarm(a)]
                consumption_alarms = [a for a in alarms if _is_consumption_alarm(a)]
                # The agentic subset, for HKMA-R-4.2 only. Free - same response.
                agentcore_alarms = [a for a in alarms if _is_agentcore_alarm(a)]
                ai_namespaces = sorted(
                    ns
                    for alarm in ai_alarms
                    for ns in _alarm_namespaces(alarm)
                    if _is_ai_namespace(ns)
                )
                total_phrase = _count_phrase(alarms_read, "CloudWatch alarms")
                # The allowlist's own limitation travels with every verdict, because it is the
                # one way this check can be wrong in the direction of a false negative.
                allowlist_note = (
                    " AI/agent namespaces are matched against an allowlist (AWS/Bedrock*, "
                    "AVA/*, AWS/SageMaker), so an alarm in a custom namespace is NOT counted "
                    "and this measurement under-reports rather than over-reports."
                )
                if ai_alarms:
                    scope = (
                        f"{len(ai_alarms)} of {total_phrase} watch an AI/agent namespace "
                        f"({', '.join(sorted(set(ai_namespaces)))})"
                    )
                else:
                    scope = f"NONE of {total_phrase} watches an AI/agent namespace"

                if ai_alarms:
                    monitoring_status = ControlStatus.PASS
                    monitoring_confidence = 0.6
                    monitoring_detail = (
                        f"{scope}, so a metric threshold is configured and active on an AI "
                        "system - which is this control's claim. Not shown: per-agent alarm "
                        "COVERAGE (no agent was checked for having an alarm), and whether any "
                        "alarm has ever fired or has an action attached."
                        + allowlist_note
                    )
                else:
                    monitoring_status = ControlStatus.IN_PROGRESS
                    monitoring_confidence = 0.7
                    monitoring_detail = (
                        f"{scope}, so no AI monitoring is evidenced here. The previous check "
                        "passed this control on the alarm count alone, which an alarm on an "
                        "unrelated resource satisfies." + allowlist_note
                    )

                self._emit(
                    results,
                    [
                        # MEASURE 1.1 -> NIST-MS-1.1, section 'MEASURE 1.1', autoDetectSource
                        # 'cloudwatch'.
                        ("nist-ai-rmf", "NIST-MS-1.1"),
                        ("sr26-2", "USE-2"),  # Performance monitoring active
                        # was AIR-D-003 "model monitoring" -> "AI system observability",
                        # seeded evidence "Langfuse + CloudWatch".
                        ("finos-air", "AIR-DET-004"),
                    ],
                    source="cloudwatch",
                    status=monitoring_status,
                    confidence=monitoring_confidence,
                    details=monitoring_detail,
                )

                # was AIR-D-002 "anomaly detection" -> "AI system alerting and Denial of Wallet
                # (DoW) spend monitoring", seeded evidence "Cost anomaly alerts". Both halves
                # are now required.
                if ai_alarms and consumption_alarms:
                    dow_status = ControlStatus.PASS
                    dow_confidence = 0.6
                    dow_detail = (
                        f"{scope}, and {len(consumption_alarms)} alarm(s) watch spend or token "
                        "consumption (AWS/Billing, or an AI-namespace token/cost metric such as "
                        "InputTokenCount), so both halves of this control - AI system alerting "
                        "and Denial-of-Wallet spend monitoring - are evidenced. Not shown: the "
                        "threshold's adequacy, or that an alarm action exists."
                        + allowlist_note
                    )
                elif ai_alarms:
                    dow_status = ControlStatus.IN_PROGRESS
                    dow_confidence = 0.4
                    dow_detail = (
                        f"{scope}, so the AI-alerting half of this control is evidenced, but NO "
                        "alarm watches spend or token consumption - no AWS/Billing alarm and no "
                        "AI-namespace token/cost metric alarm - so the Denial-of-Wallet half is "
                        "not. A conjunctive control is not satisfied by half of it."
                        + allowlist_note
                    )
                else:
                    dow_status = ControlStatus.IN_PROGRESS
                    dow_confidence = 0.7
                    dow_detail = (
                        f"{scope}, and {len(consumption_alarms)} alarm(s) watch spend or token "
                        "consumption, so neither the AI-alerting half nor an AI-scoped "
                        "Denial-of-Wallet threshold is evidenced here." + allowlist_note
                    )

                if dow_status is ControlStatus.PASS and not (ai_alarms and consumption_alarms):
                    # Belt and braces, same shape as the guardrail probe's guard.
                    logger.error(
                        "Refusing to write a PASS for AIR-DET-009 without both an AI-namespace "
                        "alarm and a spend/token alarm (ai=%d, consumption=%d); recording it "
                        "as in-progress instead",
                        len(ai_alarms), len(consumption_alarms),
                    )
                    dow_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("finos-air", "AIR-DET-009")],
                    source="cloudwatch",
                    status=dow_status,
                    confidence=dow_confidence,
                    details=dow_detail,
                )

                self._emit(
                    results,
                    [("finos-air", "AIR-OP-014")],  # Alignment / goal drift
                    source="cloudwatch",
                    status=ControlStatus.IN_PROGRESS,
                    confidence=0.2,
                    details=(
                        f"NOT ESTABLISHED by this probe, recorded as such so the PASS an "
                        f"existence check persisted here cannot stand. {scope} - and a metric "
                        "alarm existing is not a goal-drift monitor. Evidencing 'inadequate "
                        "system alignment prevented' needs an alignment or goal-drift metric "
                        "and the evaluation pipeline that produces it; CloudWatch alarms carry "
                        "no such metric in this account." + allowlist_note
                    ),
                )
                self._emit(
                    results,
                    [("finos-air", "AIR-OP-019")],  # Data quality and drift monitored
                    source="cloudwatch",
                    status=ControlStatus.IN_PROGRESS,
                    confidence=0.2,
                    details=(
                        f"NOT ESTABLISHED by this probe, recorded as such so the PASS an "
                        f"existence check persisted here cannot stand. {scope} - and a metric "
                        "alarm existing is not a data-quality or data-drift monitor. "
                        "Evidencing this needs a data-quality metric (a Glue/SageMaker "
                        "data-quality ruleset or model-monitor schedule) that this probe does "
                        "not read." + allowlist_note
                    ),
                )

                # HKMA ART R.4.2 - "on-going monitoring proportionate to the use
                # case, covering the entire process INCLUDING INTERMEDIATE STEPS for A.I.
                # that takes actions".
                #
                # THE LADDER MOVED TO core/hkma_art_verdicts.monitoring_verdict AND THE
                # SOURCE MOVED FROM `cloudwatch` TO `ai-monitoring`. Both halves were
                # needed and the second is the one that closes the hole. While this ladder
                # was written INLINE here, it was the only HKMA control with no shared
                # derivation - so the checklist path dispatched `cloudwatch` to the generic
                # `_evaluate_cloudwatch`, which never reads `control_id` and returns PASS at
                # 0.85 whenever `total_alarms > 0`. Measured live on 2026-10-28: a `pass` at
                # 0.85 from /govern/controls/evaluate beside this path's stored `fail`, on an
                # account where ZERO of 76 alarms watch an A.I. namespace. Re-pointing the
                # source means that generic evaluator is no longer REACHABLE for this
                # control, rather than merely no longer agreed with.
                #
                # `cloudwatch` is untouched and still serves the NIST, SR 26-2 and FINOS
                # monitoring controls above, where "monitoring is configured" genuinely is
                # the claim an alarm count establishes.
                #
                # The fleet size is joined (TTL-cached, already loaded by the guardrail arm
                # in this same scan) purely to give the alarm count a denominator: "0 AI
                # alarms" and "0 AI alarms over 38 agents" are the same fact and only the
                # second is legible as a coverage gap. It is EXCLUDED, not zeroed, when the
                # fleet does not answer.
                fleet_counts, fleet_unavailable = self._fleet_inventory_census()
                monitor_posture, _monitor_reason = derive_monitoring_posture(
                    alarms,
                    fleet_total=(
                        fleet_counts.total if fleet_counts is not None else None
                    ),
                )
                # One ladder, shared with the evaluate path's `ai-monitoring` evaluator.
                # The status and confidence are the shared verdict's; only the wording below
                # is this path's. See core/hkma_art_verdicts.py.
                monitor_verdict = monitoring_verdict(monitor_posture)
                monitor_status = _ATTESTATION_STATUS_BY_OUTCOME[monitor_verdict.outcome]
                monitor_confidence = monitor_verdict.confidence

                if monitor_posture is None:
                    # Unreachable from here: this arm only runs inside the `if alarms is not
                    # None` branch above, so the alarm read already answered. Kept because
                    # the shared derivation HAS this arm and a future caller restructuring
                    # the try block would otherwise fall into an f-string over None.
                    monitor_detail = (
                        f"CloudWatch alarms were NOT read ({fleet_unavailable}), so "
                        f"NEITHER limb of this control is evidenced - an absence of "
                        f"measurement, not an absence of monitoring."
                    )
                else:
                    scope_phrase = monitoring_scope_phrase(monitor_posture)
                    estate = monitoring_estate_phrase(monitor_posture)
                    if monitor_verdict.kind == VERDICT_MONITORING_NO_AI_ALARM:
                        monitor_detail = (
                            f"{scope_phrase}, so NO on-going monitoring of the A.I. estate "
                            f"is evidenced - neither of this control's two limbs.{estate} "
                            f"The previous check passed this control on the raw alarm "
                            f"count, which an alarm on an unrelated resource satisfies."
                        )
                    elif monitor_verdict.kind == VERDICT_MONITORING_AGENTCORE_PRESENT:
                        monitor_detail = (
                            f"{scope_phrase}, and {monitor_posture.agentcore} of them "
                            f"watch an AgentCore runtime namespace, so agent-level "
                            f"monitoring is configured.{estate}"
                        )
                    else:
                        monitor_detail = (
                            f"{scope_phrase}, so a metric threshold on an A.I. system "
                            f"exists and the final-outcome limb has some evidence. NO alarm "
                            f"watches an AgentCore runtime namespace "
                            f"({_AGENTCORE_ALARM_NAMESPACE_PREFIX}*), so nothing here "
                            f"speaks to the control's explicit requirement to cover A.I. "
                            f"that TAKES ACTIONS.{estate}"
                        )
                    monitor_detail += (
                        monitoring_allowlist_phrase()
                        + MONITORING_INTERMEDIATE_STEP_NOTE
                    )

                if monitor_status is ControlStatus.PASS:
                    # Unreachable twice over - the shared ladder has no passing arm and
                    # carries its own `_never_pass` - and kept because this is the guard in
                    # THIS path's vocabulary. An edit to _ATTESTATION_STATUS_BY_OUTCOME
                    # would be invisible to the ladder's guard and visible to this one.
                    logger.error(
                        "Refusing to write a PASS for HKMA-R-4.2 from a CloudWatch alarm "
                        "read (ai=%d, agentcore=%d); recording it as in-progress instead",
                        len(ai_alarms), len(agentcore_alarms),
                    )
                    monitor_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("hkma-art", "HKMA-R-4.2")],
                    source="ai-monitoring",
                    status=monitor_status,
                    confidence=monitor_confidence,
                    details=monitor_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning("CloudWatch auto-detection wrote nothing: %s", _mask_exc(e))

        # 6. Check Cost Explorer / Budgets (cost controls)
        #
        # THE WORST OF THE EIGHT. This wrote PASS with the evidence string "Cost Explorer
        # accessible for budget monitoring" - the only thing measured was that
        # `GetCostAndUsage` did not return an error. There was no budget, no quota and no limit
        # anywhere in it. The control is LLM10-2 "Token / cost quotas and budget
        # circuit-breakers", so the evidence named a thing ("budget monitoring") that the call
        # never looked for.
        #
        # It also carried a HARDCODED window, Start="2026-07-01" / End="2026-07-20" - already
        # three months stale, and on a path to falling out of Cost Explorer's retention and
        # failing with a ValidationException that reads like a permissions problem. See
        # `_cost_window`, which computes it from the current date.
        #
        # Now measured against the control's own two halves, using the same
        # sts:GetCallerIdentity + budgets:DescribeBudgets pattern GovernCostService.get_budgets
        # already uses: a budget with a limit is the QUOTA, and a budget ACTION is the
        # CIRCUIT-BREAKER. Cost Explorer reachability is demoted to the prerequisite it always
        # was, exactly as guardrail existence was in step 1.
        try:
            ce = aws_clients.client("ce", self.govern_region)
            start, end = _cost_window()
            # The result is deliberately unused: this call is the prerequisite (cost data is
            # readable), not the evidence. The evidence is the budget read below.
            ce.get_cost_and_usage(
                TimePeriod={"Start": start, "End": end},
                Granularity="MONTHLY",
                Metrics=["UnblendedCost"],
            )

            budgets_total = 0
            budgets_with_limit = 0
            budgets_examined_for_actions = 0
            budgets_with_action = 0
            budget_reason: Optional[str] = None
            budgets_phrase = ""
            try:
                account_id = aws_clients.client("sts", self.govern_region).get_caller_identity()["Account"]
                budgets_client = aws_clients.client("budgets", self.govern_region)
                # No page_size: DescribeBudgets declares a MaxResults whose maximum this file
                # has not verified, and guessing one is the move that started the page-size bug
                # class. Paged to completion at the service default instead.
                budgets_read = paginate_bounded(
                    budgets_client, "describe_budgets", "Budgets",
                    max_items=_DETECT_MAX_ITEMS, budget_s=_DETECT_BUDGET_S,
                    AccountId=account_id,
                )
                if budgets_read.failed:
                    # NOT an absence. An empty list after a failure is an artifact of the
                    # failure, so this becomes "not measured" rather than "no budget exists".
                    budget_reason = _mask(budgets_read.note or "describe_budgets failed")
                else:
                    budgets_total = len(budgets_read.items)
                    budgets_phrase = _count_phrase(budgets_read, "AWS Budgets")
                    for budget in budgets_read.items:
                        amount = (budget.get("BudgetLimit") or {}).get("Amount")
                        try:
                            if amount is not None and float(amount) > 0:
                                budgets_with_limit += 1
                        except (TypeError, ValueError):
                            # Amount is a STRING in the API shape; an unparseable one is not a
                            # limit, and must not be counted as one.
                            continue

                    deadline = time.monotonic() + _DETECT_BUDGET_S
                    for budget in budgets_read.items[:_BUDGET_ACTION_SCAN_CAP]:
                        if time.monotonic() >= deadline:
                            break
                        name = budget.get("BudgetName")
                        if not name:
                            continue
                        budgets_examined_for_actions += 1
                        actions_read = paginate_bounded(
                            budgets_client,
                            "describe_budget_actions_for_budget",
                            "Actions",
                            max_items=_BUDGET_ACTION_MAX_ITEMS,
                            budget_s=_DETECT_BUDGET_S,
                            AccountId=account_id,
                            BudgetName=name,
                        )
                        if actions_read.failed:
                            # Recorded once: it is the same missing permission every time, and
                            # repeating it per budget would bury the verdict.
                            budget_reason = budget_reason or _mask(
                                actions_read.note
                                or "describe_budget_actions_for_budget failed"
                            )
                            continue
                        if actions_read.items:
                            budgets_with_action += 1
                            # Existence test: one action is the whole finding, so stop walking.
                            break
            except Exception as e:  # noqa: BLE001 - any failure here is "not measured"
                # Masked: an AccessDenied from sts or budgets quotes the caller's role ARN, and
                # this reason is persisted into the attestation's notes.
                budget_reason = _mask_exc(e)

            # Budget NAMES are deliberately absent from every string below. They leak internal
            # org structure (which is why core.security_utils carries mask_budget_name at all),
            # and a count answers the control's question without them.
            window_note = (
                f" Cost Explorer answered for {start}..{end} (month to date), which is the "
                "prerequisite for this check and not its evidence."
            )
            token_note = (
                " No per-model or per-tenant TOKEN quota was examined: Bedrock service quotas "
                "and any application-side token limiter are outside this scan."
            )
            action_cap_note = (
                f" Budget actions were checked on {budgets_examined_for_actions} of "
                f"{budgets_total} budgets (cap {_BUDGET_ACTION_SCAN_CAP})."
                if budgets_total and budgets_examined_for_actions < budgets_total
                else ""
            )

            if budget_reason is not None and budgets_total == 0:
                status = ControlStatus.IN_PROGRESS
                confidence = 0.2
                detail = (
                    f"NOT MEASURED: AWS Budgets could not be read ({budget_reason}), so whether "
                    f"any cost quota or circuit-breaker exists is unknown - which is NOT the "
                    f"same as there being none.{window_note}{token_note}"
                )
            elif budgets_total == 0:
                status = ControlStatus.IN_PROGRESS
                confidence = 0.75
                detail = (
                    f"No AWS Budget is defined in this account (budgets:DescribeBudgets "
                    f"returned none), so no cost quota and no budget circuit-breaker exists. "
                    f"The previous check passed this control because Cost Explorer answered, "
                    f"which measures neither.{window_note}{token_note}"
                )
            elif budgets_with_action == 0:
                status = ControlStatus.IN_PROGRESS
                confidence = 0.5
                detail = (
                    f"{budgets_phrase} are defined and {budgets_with_limit} of them set a "
                    f"spend limit, so a cost THRESHOLD exists - but no budget ACTION was found "
                    f"on the budgets examined, so nothing enforces it. A budget without an "
                    f"action alerts; this control asks for a circuit-breaker."
                    + (
                        f" Budget actions were not fully readable ({budget_reason}), so an "
                        f"action may exist on a budget this scan could not check."
                        if budget_reason
                        else ""
                    )
                    + action_cap_note
                    + window_note
                    + token_note
                )
            else:
                status = ControlStatus.PASS
                confidence = 0.6
                detail = (
                    f"{budgets_phrase} are defined, {budgets_with_limit} of them set a spend "
                    f"limit, and a budget ACTION (budgets:DescribeBudgetActionsForBudget) is "
                    f"attached, so a cost quota and an enforcing circuit-breaker both exist. "
                    f"Not shown: the limit's adequacy, or whether the action has ever "
                    f"executed." + action_cap_note + window_note + token_note
                )

            if status is ControlStatus.PASS and budgets_with_action == 0:
                # Belt and braces, same shape as the guardrail probe's guard.
                logger.error(
                    "Refusing to write a PASS for LLM10-2 without a budget action "
                    "(budgets=%d, with_limit=%d, with_action=%d); recording it as in-progress "
                    "instead",
                    budgets_total, budgets_with_limit, budgets_with_action,
                )
                status = ControlStatus.IN_PROGRESS

            self._emit(
                results,
                [("owasp-llm-top10", "LLM10-2")],  # Token / cost quotas, budget circuit-breakers
                source="cost-explorer",
                status=status,
                confidence=confidence,
                details=detail,
            )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            # The Cost Explorer read itself failed, so this probe measured nothing at all and
            # writes nothing - not an absence, not a zero.
            logger.warning("Cost Explorer auto-detection wrote nothing: %s", _mask_exc(e))

        # 7. Check IAM for least privilege (access controls)
        try:
            iam = aws_clients.client("iam", self.govern_region)
            policies_read = paginate_bounded(
                iam, "list_policies", "Policies",
                page_size=_IAM_POLICY_PAGE,
                max_items=_DETECT_MAX_ITEMS, budget_s=_DETECT_BUDGET_S,
                Scope="Local",
            )
            if policies_read.failed:
                logger.warning(
                    "IAM auto-detection wrote nothing: %s",
                    _mask(policies_read.note or "list_policies failed"),
                )
            else:
                policies = policies_read.items
                count_phrase = _count_phrase(policies_read, "custom IAM policies")
                # ALL THREE DOWNGRADED. A single policy granting "Action": "*" on "Resource":
                # "*" satisfies `if policies:`, so the count cannot distinguish an account that
                # practises least privilege from one that has exactly one admin policy. Nor is
                # the gap closable from here at acceptable cost: deciding least privilege means
                # reading each policy DOCUMENT (iam:GetPolicyVersion, one call per policy) AND
                # the principals it is attached to AND what those principals actually need -
                # and even then a capped sample that finds no wildcard does not prove the
                # negative the control asserts. So no PASS is written, and the row says why.
                if policies:
                    detail_core = (
                        f"{count_phrase} are defined, which shows policy authoring is in use "
                        "and is NOT evidence of this control"
                    )
                else:
                    detail_core = (
                        "No customer-managed IAM policy exists in this account, so there is no "
                        "authored access-control artifact to assess here"
                    )
                shared_detail = (
                    f"NOT ESTABLISHED by this probe, recorded as such so the PASS an existence "
                    f"check persisted here cannot stand. {detail_core}: one policy granting "
                    'Action:"*" on Resource:"*" satisfies the same count. Deciding least '
                    "privilege requires each policy's DOCUMENT and the principals it is "
                    "attached to, neither of which this scan reads - and a sample with no "
                    "wildcard still would not prove the negative."
                )
                self._emit(
                    results,
                    [
                        # was AIR-P-003 "access control" -> "Role-based access control for AI
                        # data", seeded evidence "IAM + Cedar policies". The only frontend
                        # FINOS control declaring autoDetectSource 'iam'.
                        ("finos-air", "AIR-PREV-012"),
                        ("owasp-llm-top10", "LLM08-1"),  # KB / vector store access controls
                        ("owasp-llm-top10", "LLM06-1"),  # Action scope limited (least privilege)
                    ],
                    source="iam",
                    status=ControlStatus.IN_PROGRESS,
                    confidence=0.2,
                    details=shared_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning("IAM auto-detection wrote nothing: %s", _mask_exc(e))

        # 8. Check Secrets Manager (no secrets in prompts)
        #
        # THE INFERENCE RAN BACKWARDS. The control asserts a NEGATIVE - "no secrets/credentials
        # in system prompts" - and the evidence offered for it was that secrets EXIST somewhere
        # in the account, at confidence 0.8. An account can hold a thousand secrets in Secrets
        # Manager and still have one pasted into an agent's instruction text; the two facts are
        # independent. There is no AWS list API that establishes the absence of a credential
        # from a prompt, so this is downgraded rather than measured.
        #
        # METADATA ONLY, and it stays that way: `list_secrets` returns names and ARNs and never
        # a secret VALUE. This probe must never call GetSecretValue or BatchGetSecretValue.
        try:
            secretsmanager = aws_clients.client("secretsmanager", self.govern_region)
            secrets_read = paginate_bounded(
                secretsmanager, "list_secrets", "SecretList",
                page_size=_SECRETS_PAGE,
                max_items=_DETECT_MAX_ITEMS, budget_s=_DETECT_BUDGET_S,
            )
            if secrets_read.failed:
                logger.warning(
                    "Secrets Manager auto-detection wrote nothing: %s",
                    _mask(secrets_read.note or "list_secrets failed"),
                )
            else:
                if secrets_read.items:
                    observed = (
                        f"{_count_phrase(secrets_read, 'secrets')} are held in Secrets Manager "
                        "(names and ARNs only - no secret value is read), which shows a secret "
                        "STORE is in use"
                    )
                else:
                    observed = (
                        "No secret is held in Secrets Manager in this account/region, which if "
                        "anything weakens rather than supports the claim"
                    )
                self._emit(
                    results,
                    [("owasp-llm-top10", "LLM07-1")],  # No secrets/credentials in system prompts
                    source="secrets-manager",
                    status=ControlStatus.IN_PROGRESS,
                    confidence=0.2,
                    details=(
                        f"NOT ESTABLISHED by this probe, recorded as such so the PASS an "
                        f"existence check persisted here cannot stand. {observed} - and it "
                        "cannot establish the ABSENCE of a credential from a system prompt, "
                        "which is what this control asserts. The inference ran backwards: "
                        "secrets existing in a vault and a secret being pasted into an agent's "
                        "instruction text are independent facts. Evidencing this needs the "
                        "prompt templates and agent instructions scanned, which this probe does "
                        "not read."
                    ),
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning("Secrets Manager auto-detection wrote nothing: %s", _mask_exc(e))

        # 9. Check API Gateway (rate limiting)
        #
        # THE THROTTLE IS NOT ON THE API. This wrote PASS for "rate limiting implemented"
        # because a REST API existed, and throttling lives on a STAGE's `methodSettings`
        # (`throttlingRateLimit` / `throttlingBurstLimit`) - verified against the botocore
        # 1.43.108 `Stage` shape. An API with no stage, or a stage with every throttle at the
        # -1 "unset" value, satisfied the old check exactly as well as a correctly throttled
        # one. `GetStages` closes that gap at one call per API.
        #
        # AIR-PREV-008 "Quality of Service (QoS) and DDoS prevention" needs both halves, and
        # the second one is FREE: the same `Stage` response carries `webAclArn`, so a WAF web
        # ACL association is readable without another call. Its seeded evidence in the frontend
        # checklist is literally "Rate limits + WAF", which is now what is measured.
        try:
            apigateway = aws_clients.client("apigateway", self.govern_region)
            # No page_size, for the same reason as DescribeConfigRules: GetRestApis declares
            # no maximum for `limit` in the service model, and guessing one is exactly the
            # move that started this bug class.
            apis_read = paginate_bounded(
                apigateway, "get_rest_apis", "items",
                max_items=_DETECT_MAX_ITEMS, budget_s=_DETECT_BUDGET_S,
            )
            if apis_read.failed:
                logger.warning(
                    "API Gateway auto-detection wrote nothing: %s",
                    _mask(apis_read.note or "get_rest_apis failed"),
                )
            else:
                apis = apis_read.items
                # Bounded fan-out: capped AND deadlined. GetStages is not paginable (verified:
                # can_paginate("get_stages") is False) and returns every stage of one API in
                # one call, so the only walk to bound is the one over APIs.
                deadline = time.monotonic() + _DETECT_BUDGET_S
                apis_examined = 0
                apis_unreadable = 0
                stages_seen = 0
                throttled_stages = 0
                waf_stages = 0

                for api in apis[:_API_STAGE_SCAN_CAP]:
                    if time.monotonic() >= deadline:
                        break
                    api_id = api.get("id")
                    if not api_id:
                        continue
                    apis_examined += 1
                    try:
                        stages = apigateway.get_stages(restApiId=api_id).get("item", [])
                    except (ClientError, BotoCoreError) as e:
                        # Per-API, and counted: "unreadable" must not look like "unthrottled".
                        apis_unreadable += 1
                        logger.warning("GetStages failed for a REST API: %s", _mask_exc(e))
                        continue
                    for stage in stages:
                        stages_seen += 1
                        if _stage_sets_explicit_throttle(stage):
                            throttled_stages += 1
                        if stage.get("webAclArn"):
                            waf_stages += 1

                cap_note = (
                    f" Bounded scan: {apis_examined} of {len(apis)} REST APIs examined "
                    f"(cap {_API_STAGE_SCAN_CAP})."
                    if apis_examined < len(apis)
                    else ""
                )
                unreadable_note = (
                    f" Stages were unreadable on {apis_unreadable} API(s)."
                    if apis_unreadable
                    else ""
                )
                scope_note = (
                    " This does not establish that the AI endpoints are served through these "
                    "stages, and the ACCOUNT-level default throttle is not counted: it is an "
                    "AWS default nobody configured."
                )

                if not apis:
                    throttle_status = ControlStatus.IN_PROGRESS
                    throttle_confidence = 0.7
                    throttle_detail = (
                        "No API Gateway REST API exists in this account/region, so no API "
                        "Gateway throttling applies here and no rate limit is evidenced."
                    )
                elif stages_seen == 0:
                    throttle_status = ControlStatus.IN_PROGRESS
                    throttle_confidence = 0.6
                    throttle_detail = (
                        f"{_count_phrase(apis_read, 'API Gateway REST APIs')} exist, but the "
                        f"{apis_examined} examined have NO deployed stage, and throttling is a "
                        f"stage setting - so nothing is rate limited. An API with no stage "
                        f"satisfied the previous check."
                        f"{unreadable_note}{cap_note}"
                    )
                elif throttled_stages == 0:
                    throttle_status = ControlStatus.IN_PROGRESS
                    throttle_confidence = 0.75
                    throttle_detail = (
                        f"NONE of the {stages_seen} API Gateway stages examined (across "
                        f"{apis_examined} REST APIs) sets an explicit throttle: every "
                        f"methodSettings throttlingRateLimit / throttlingBurstLimit is unset, "
                        f"which API Gateway reports as -1. The API existing is what the "
                        f"previous check counted.{unreadable_note}{cap_note}"
                    )
                else:
                    throttle_status = ControlStatus.PASS
                    throttle_confidence = 0.6
                    throttle_detail = (
                        f"{throttled_stages} of {stages_seen} API Gateway stages examined "
                        f"(across {apis_examined} REST APIs) set an explicit request throttle "
                        f"in methodSettings (throttlingRateLimit / throttlingBurstLimit > 0), "
                        f"so rate limiting IS implemented."
                        f"{scope_note}{unreadable_note}{cap_note}"
                    )

                if throttle_status is ControlStatus.PASS and throttled_stages == 0:
                    # Belt and braces, same shape as the guardrail probe's guard.
                    logger.error(
                        "Refusing to write a PASS for LLM10-1 without a throttled stage "
                        "(stages=%d, throttled=%d); recording it as in-progress instead",
                        stages_seen, throttled_stages,
                    )
                    throttle_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("owasp-llm-top10", "LLM10-1")],  # Rate limiting implemented
                    source="api-gateway",
                    status=throttle_status,
                    confidence=throttle_confidence,
                    details=throttle_detail,
                )

                # was AIR-P-005 "rate limiting" -> "Quality of Service (QoS) and DDoS
                # prevention", seeded evidence "Rate limits + WAF". The frontend declares no
                # autoDetectSource on it, so this one is matched on label alone; API Gateway
                # stages are where the platform's request throttling actually lives.
                if not apis:
                    qos_status = ControlStatus.IN_PROGRESS
                    qos_confidence = 0.7
                    qos_detail = (
                        "No API Gateway REST API exists in this account/region, so neither the "
                        "QoS (stage throttle) nor the DDoS-prevention (stage WAF association) "
                        "half of this control is evidenced here."
                    )
                elif throttled_stages and waf_stages:
                    qos_status = ControlStatus.PASS
                    qos_confidence = 0.6
                    qos_detail = (
                        f"{throttled_stages} of {stages_seen} API Gateway stages examined set "
                        f"an explicit request throttle (QoS) and {waf_stages} have a WAF web "
                        f"ACL associated (stage webAclArn), so both halves of this control are "
                        f"evidenced. Not shown: the WAF's rule set, or that the throttle is "
                        f"sized for a volumetric attack.{scope_note}{unreadable_note}{cap_note}"
                    )
                elif throttled_stages:
                    qos_status = ControlStatus.IN_PROGRESS
                    qos_confidence = 0.4
                    qos_detail = (
                        f"{throttled_stages} of {stages_seen} API Gateway stages examined set "
                        f"an explicit request throttle, so the QoS half is evidenced - but NO "
                        f"examined stage has a WAF web ACL associated (stage webAclArn is "
                        f"empty), so the DDoS-prevention half is not. A conjunctive control is "
                        f"not satisfied by half of it.{unreadable_note}{cap_note}"
                    )
                else:
                    qos_status = ControlStatus.IN_PROGRESS
                    qos_confidence = 0.6
                    qos_detail = (
                        f"Neither half of this control is evidenced: no examined API Gateway "
                        f"stage sets an explicit request throttle, and {waf_stages} of "
                        f"{stages_seen} examined stages have a WAF web ACL associated. The "
                        f"previous check passed this because a REST API "
                        f"existed.{unreadable_note}{cap_note}"
                    )

                if qos_status is ControlStatus.PASS and not (throttled_stages and waf_stages):
                    logger.error(
                        "Refusing to write a PASS for AIR-PREV-008 without both a throttled "
                        "stage and a WAF association (throttled=%d, waf=%d); recording it as "
                        "in-progress instead",
                        throttled_stages, waf_stages,
                    )
                    qos_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("finos-air", "AIR-PREV-008")],  # QoS and DDoS prevention
                    source="api-gateway",
                    status=qos_status,
                    confidence=qos_confidence,
                    details=qos_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning("API Gateway auto-detection wrote nothing: %s", _mask_exc(e))

        # 10. HKMA ART A.3 - the A.I. use-case inventory, and the restriction of use
        #     outside it.
        #
        # RE-POINTED off bedrock-agent:ListAgents. "7 agents are in the registry" was the
        # whole evidence, which is an existence claim about Bedrock's own control plane and
        # says nothing about an INVENTORY in the sense A.3 means: a record of approved use
        # cases, with purpose, owner, provider, model, risk classification, lifecycle and
        # approval status. The fleet's use-case tag census measures exactly the binding
        # between a deployed agent and a registered use case, across BOTH platforms
        # (classic Bedrock agents and AgentCore runtimes), which ListAgents cannot see half
        # of.
        #
        # THE CONTROL HAS TWO LIMBS and AVA measures one. "Up-to-date inventory of A.I. use
        # cases approved for deployment" is the first; "with use of solutions not in the
        # inventory restricted" is the second, and nothing in this scan restricts anything.
        # So a complete inventory would still not pass this control, and an incomplete one
        # fails it on the limb that IS measured. Either way the restriction limb is named as
        # unevidenced rather than omitted.
        try:
            census, unavailable = self._fleet_inventory_census()
            if census is None:
                # A failed read writes NOTHING - same rule as every probe above. An
                # unanswered fleet is not an empty inventory. The shared ladder HAS a
                # not-measured arm (the evaluate path has to answer something), and this
                # path deliberately declines to write at all rather than use it; both are
                # non-passing, so the two never contradict each other on screen.
                logger.warning(
                    "HKMA inventory auto-detection wrote nothing: %s", _mask(unavailable)
                )
            else:
                total = census.total
                outside = census.not_in_inventory
                dangling = census.dangling
                inside = census.in_inventory
                # One ladder, shared with the evaluate path's `agent-inventory` evaluator.
                # The status and the confidence are the shared verdict's; only the wording
                # below is this path's. See core/hkma_art_verdicts.py.
                verdict = inventory_verdict(census)
                inventory_status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                inventory_confidence = verdict.confidence
                # The third state travels with the evidence whenever it is non-zero: an
                # agent tagged with a use-case id that resolves to NOTHING is neither
                # inventoried nor untagged, and collapsing it into either would be a
                # fabrication in one direction or the other.
                dangling_note = inventory_dangling_phrase(census)
                # The FOURTH state, on the same terms. An agent whose tag read was
                # refused is excluded from `outside`, so without this phrase the counts
                # would silently be floors. Shared so this path and the evaluate path
                # cannot describe the same coverage gap differently.
                coverage_note = inventory_coverage_phrase(census)
                restriction_note = INVENTORY_RESTRICTION_NOTE

                if verdict.kind == VERDICT_INVENTORY_EMPTY_FLEET:
                    inventory_detail = (
                        "The governed fleet read answered with zero agents, so there is no "
                        "deployed A.I. use case to inventory and the inventory's "
                        "completeness is not established either way. An inventory mechanism "
                        "covering an empty estate is not evidence that it covers a "
                        "populated one." + restriction_note
                    )
                elif verdict.kind == VERDICT_INVENTORY_AGENTS_OUTSIDE:
                    inventory_detail = (
                        f"{inside} of {census.measured} governed agents whose use-case tag "
                        f"was READ are bound to a registered A.I. use case; {outside} carry "
                        f"NO use-case tag at all, so they are running outside the inventory "
                        f"- which is the shadow-A.I. condition this control explicitly "
                        f"requires controls over.{dangling_note}{coverage_note} "
                        f"Measured from the use-case tag on each agent across both platforms "
                        f"(classic Bedrock agents and AgentCore runtimes). Not shown: whether "
                        f"the inventory records the attributes A.3 enumerates - purpose, "
                        f"provider, model, risk classification, lifecycle and approval status "
                        f"- which this probe does not read, nor whether third-party and "
                        f"embedded A.I. outside this fleet is inventoried at all."
                        + restriction_note
                    )
                elif verdict.kind == VERDICT_INVENTORY_PARTIAL_COVERAGE:
                    # Its own arm, because the `else` below asserts that ALL agents are
                    # bound. Reaching that sentence with unreadable agents in the fleet
                    # would read as a clean bill of health over an IAM gap.
                    inventory_detail = (
                        f"Every one of the {census.measured} governed agents whose use-case "
                        f"tag could be READ is bound to a registered A.I. use case, and "
                        f"none was found running outside the inventory.{coverage_note} The "
                        f"inventory limb is therefore NOT evidenced for this fleet: the "
                        f"agents that were not measured may or may not be bound, and this "
                        f"control cannot be satisfied by the ones that happened to be "
                        f"readable." + restriction_note
                    )
                else:
                    inventory_detail = (
                        f"All {total} governed agents are bound to a registered A.I. use "
                        f"case, so the inventory limb is evidenced for this fleet. Not "
                        f"shown: whether the inventory records the attributes A.3 enumerates "
                        f"- purpose, provider, model, risk classification, lifecycle and "
                        f"approval status - nor whether third-party and embedded A.I. "
                        f"outside this fleet is inventoried at all." + restriction_note
                    )

                if inventory_status is ControlStatus.PASS:
                    # Unreachable, twice over: the shared ladder has no passing arm and
                    # carries its own `_never_pass` guard, and `inventory_status` is that
                    # outcome mapped. Kept because it is the guard in THIS path's own
                    # vocabulary - an edit to _ATTESTATION_STATUS_BY_OUTCOME would be
                    # invisible to the ladder's guard and visible to this one.
                    logger.error(
                        "Refusing to write a PASS for HKMA-A-3 without evidence of the "
                        "restriction limb (total=%d, outside=%d, dangling=%d); recording it "
                        "as in-progress instead",
                        total, outside, dangling,
                    )
                    inventory_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("hkma-art", "HKMA-A-3")],
                    source="agent-inventory",
                    status=inventory_status,
                    confidence=inventory_confidence,
                    details=inventory_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning("HKMA inventory auto-detection wrote nothing: %s", _mask_exc(e))

        # 11. HKMA ART R.4.4 - auditable records across the adoption lifecycle.
        #
        # RE-POINTED off the CloudTrail existence probe, which passed this control on "a
        # trail is active". A trail being active is a fact about API logging; R.4.4 is
        # about whether the RECORDS support auditing and outcome tracing - which is a
        # question about what is captured and whether it can be altered afterwards.
        #
        # AVA already measures that properly, in govern_audit_posture_service: 21
        # non-repudiation controls, each by a real configuration read, each publishing the
        # exact API call behind it. Joining it here rather than re-deriving a second,
        # weaker version is the whole point - and the table set it is constructed with is
        # shared with the /govern/audit routes so the two surfaces cannot report different
        # summaries for one account.
        #
        # NEVER A PASS. The control's lifecycle half - risk assessment and selection
        # records, testing records, approvals, deployment records, material changes - is
        # documentation, and no AWS read returns it. The frontend checklist says the same
        # thing in its own note on this control: "The auto-detect probe evidences that an
        # audit trail exists; it does not evidence lifecycle documentation."
        try:
            records, unavailable = self._audit_records_posture()
            if records is None:
                # A degraded measurement writes NOTHING. The service returns a live=False
                # response rather than raising, so this is the branch that would otherwise
                # attest an absence nobody observed. The shared ladder has a not-measured
                # arm that the evaluate path uses because it must answer; this path
                # declines to write, and both are non-passing.
                logger.warning(
                    "HKMA auditable-records auto-detection wrote nothing: the audit "
                    "posture did not answer (%s)",
                    _mask(unavailable),
                )
            else:
                # One ladder, shared with the evaluate path's `audit-posture` evaluator.
                # Status and confidence are the shared verdict's; the wording is this
                # path's. See core/hkma_art_verdicts.py.
                verdict = audit_records_verdict(records)
                records_status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                records_confidence = verdict.confidence
                # The roll-up comes from the audit posture's own summary, so the two
                # surfaces cannot report different numbers for one account.
                roll_up = audit_roll_up_phrase(records)
                lifecycle_note = AUDIT_LIFECYCLE_NOTE
                absent_phrase = records.absent_phrase

                if verdict.kind == VERDICT_AUDIT_LOGGING_UNDETERMINED:
                    records_detail = (
                        f"Whether model invocation logging is enabled could NOT be "
                        f"determined, so whether any outcome-tracing record exists is "
                        f"unestablished - not absent. {roll_up}" + lifecycle_note
                    )
                elif verdict.kind == VERDICT_AUDIT_LOGGING_ABSENT:
                    records_detail = (
                        f"Bedrock model invocation logging is NOT enabled, so the prompts, "
                        f"model versions, configurations and inputs behind a material output "
                        f"are not recorded anywhere and outcome tracing is impossible by "
                        f"construction. {roll_up}" + lifecycle_note
                    )
                elif verdict.kind == VERDICT_AUDIT_RECORDS_MUTABLE:
                    records_detail = (
                        f"Bedrock model invocation logging IS enabled, so outcome-tracing "
                        f"records exist. They are NOT tamper-evident - absent: "
                        f"{absent_phrase}. A record can therefore be overwritten or deleted "
                        f"without leaving a trace, so the audit record cannot be relied on "
                        f"for the material or higher-risk outputs this control is about. "
                        f"{roll_up}" + lifecycle_note
                    )
                else:
                    records_detail = (
                        f"Bedrock model invocation logging IS enabled and "
                        f"{len(records.met_immutability)} of "
                        f"{len(AUDIT_IMMUTABILITY_CONTROLS)} immutability "
                        f"controls on the invocation-log bucket are met, so outcome-tracing "
                        f"records exist and are protected against silent alteration. "
                        f"{roll_up}" + lifecycle_note
                    )

                # The governance-action limb, appended to every arm. Its own three
                # outcomes - limb dropped, measured zero, populated - are inside that
                # phrase, which is why it is added unconditionally rather than guarded.
                records_detail += audit_control_actions_phrase(records)

                if records_status is ControlStatus.PASS:
                    # Unreachable twice over, same reasoning as the A-3 guard above: the
                    # shared ladder has no passing arm and the lifecycle half is not
                    # measurable from AWS at all.
                    logger.error(
                        "Refusing to write a PASS for HKMA-R-4.4 without lifecycle "
                        "documentation evidence (NR-01=%s, met=%d, not_met=%d); recording "
                        "it as in-progress instead",
                        records.logging_status, records.met, records.not_met,
                    )
                    records_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("hkma-art", "HKMA-R-4.4")],
                    source="audit-posture",
                    status=records_status,
                    confidence=records_confidence,
                    details=records_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning(
                "HKMA auditable-records auto-detection wrote nothing: %s", _mask_exc(e)
            )

        # 12. HKMA ART R.5.1 - data governance.
        #
        # RE-POINTED off Glue, which passed this control with "1 databases, 1 tables". The
        # one database is `aws:cloudtrail` - a CloudTrail Lake catalogue entry, not a
        # governed data domain - and there were ZERO data-quality rulesets behind it. That
        # is not data governance by any reading of R.5.1, and it is the single clearest
        # existence proxy of the seven: the probe would have passed identically on an empty
        # account that had ever enabled CloudTrail Lake.
        #
        # Macie is the on-point measurement and the frontend checklist already names it as
        # this control's AWS service. R.5.1 requires that personal-data exposure be
        # MINIMISED through masking or pseudonymous identifiers, so the question is whether
        # unmasked personal data is sitting in the estate's own storage - which is exactly
        # what Macie classification findings answer, and in the affirmative.
        #
        # THE FINDINGS ARE THE VERDICT, NOT THE PREREQUISITE. A measured positive here is a
        # measured control FAILURE: Macie answering live with sensitive-data findings means
        # personal data was located, unmasked, in S3. That is the rare case where the
        # honest verdict is a FAIL on direct evidence rather than an in-progress on absent
        # evidence.
        try:
            exposure, unavailable = self._macie_exposure()
            if exposure is None:
                # Includes the "macie2-partial" case, where some sub-read failed: a count
                # assembled from a partial read is not a fact about the account.
                logger.warning(
                    "HKMA data-governance auto-detection wrote nothing: Macie did not "
                    "answer (%s)",
                    _mask(unavailable),
                )
            else:
                # Guardrail PII configuration ENRICHES this evidence and never decides it.
                # Separable on purpose: the deciding measurement is what is in storage, and
                # a failed read of the guardrail configuration must not change the verdict
                # or silently contribute a zero. Unmeasured means the sentence is ABSENT.
                pii_phrase = ""
                try:
                    pii = self._pii_posture()
                    census = pii.get_posture().guardrail_census
                    if census is not None and census.measured:
                        pii_phrase = (
                            f" Separately, {census.with_pii_policy} of {census.measured} "
                            f"readable guardrails configure a PII policy "
                            f"({census.entity_types_configured} of "
                            f"{census.entity_types_available} entity types; "
                            f"{census.action_block_only} block-only, "
                            f"{census.action_anonymize_only} anonymise-only, "
                            f"{census.action_mixed} mixed), so inference-time masking IS "
                            f"configured - which is what makes the storage findings above "
                            f"a gap in coverage rather than an absent control: the "
                            f"configured masking is not reaching this data."
                        )
                except Exception as e:  # noqa: BLE001 - enrichment only, never the verdict
                    logger.warning(
                        "HKMA data-governance evidence omits the guardrail PII census: %s",
                        _mask_exc(e),
                    )

                scope_note = MACIE_SCOPE_NOTE

                # One ladder, shared with the evaluate path's `macie` evaluator. Status and
                # confidence are the shared verdict's; the wording is this path's. See
                # core/hkma_art_verdicts.py.
                verdict = macie_verdict(exposure)
                data_status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                data_confidence = verdict.confidence

                if verdict.kind == VERDICT_MACIE_DISCOVERY_NOT_RUNNING:
                    data_detail = (
                        f"Macie is reachable but its session status is "
                        f"{exposure.status or 'not reported'} rather than ENABLED, so no "
                        f"sensitive-data discovery is running over the data this estate "
                        f"uses and the presence or absence of unmasked personal data is "
                        f"UNKNOWN rather than clean." + pii_phrase + scope_note
                    )
                elif verdict.kind == VERDICT_MACIE_UNMASKED_DATA_FOUND:
                    # Both of these phrases are the shared module's. The bucket NAME is
                    # deliberately never written - these strings are persisted and
                    # API-returned - so only the conclusion is published, hedged twice:
                    # the match is on a naming CONVENTION, and over the bounded sample
                    # Macie's aggregate response exposes rather than over every finding.
                    types_phrase = macie_types_phrase(exposure)
                    own_sink_phrase = macie_own_sink_phrase(exposure)
                    data_detail = (
                        f"Macie is ENABLED and has {exposure.classification_findings} "
                        f"sensitive-data finding(s) across {exposure.affected_buckets} "
                        f"bucket(s), so personal or confidential data is present UNMASKED in "
                        f"the estate's storage. R.5.1 requires minimisation of personal-data "
                        f"exposure through masking or pseudonymous identifiers, and this is "
                        f"direct evidence against that."
                        + types_phrase
                        + own_sink_phrase
                        + pii_phrase
                        + scope_note
                    )
                else:
                    data_detail = (
                        "Macie is ENABLED and reports no sensitive-data findings, so "
                        "discovery is running and located no unmasked personal data in what "
                        "it scanned. That is the absence of a finding, not evidence of data "
                        "governance: it says nothing about which data types are approved for "
                        "which purposes, and Macie's own coverage depends on which buckets "
                        "its classification jobs reach." + pii_phrase + scope_note
                    )

                if data_status is ControlStatus.PASS:
                    # Unreachable twice over, same reasoning as the two guards above. The
                    # contractual and organisational limbs of R.5.1 are not measurable
                    # from AWS, so no arm may pass it.
                    logger.error(
                        "Refusing to write a PASS for HKMA-R-5.1 without evidence of the "
                        "approved-data-use and contractual limbs (status=%s, findings=%d); "
                        "recording it as in-progress instead",
                        exposure.status, exposure.classification_findings,
                    )
                    data_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("hkma-art", "HKMA-R-5.1")],
                    source="macie",
                    status=data_status,
                    confidence=data_confidence,
                    details=data_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning(
                "HKMA data-governance auto-detection wrote nothing: %s", _mask_exc(e)
            )

        # 13. HKMA ART R.4.1 - end-to-end testing, review and validation.
        #
        # NOT A RE-POINTING, unlike probes 10-12. R.4.1 held NO stored attestation and
        # declared no `autoDetectSource`, so it read `not-started` while
        # GET /govern/posture/resilience-assurance was already publishing
        # `limbs_measured 5 of 5, live=True` over the three AWS services that speak to it.
        # Nothing joined the two. So there is no fabricated pass to overwrite here and no
        # seeded row to retire - the choice at this control is between an honest measured
        # non-pass and silence, and silence leaves nothing standing.
        #
        # THREE SUB-LIMBS, EACH ITS OWN MEASURED ZERO ON THIS ESTATE: Fault Injection
        # Service for the control's "stressed conditions", the Well-Architected Tool for
        # "independent validation", and Resilience Hub for whether recovery was ever
        # assessed end to end.
        #
        # NEVER A PASS, and the reason is sharper here than on the other arms: this read
        # cannot see FUNCTIONAL pre-deployment testing at all. A team that tests every
        # release in a CI pipeline, a notebook or a staging account leaves no trace in any
        # of those three services. So the measured zero is scoped to the sub-limbs BY NAME,
        # the FAIL sits at 0.6 rather than 0.8, and TESTING_SCOPE_NOTE says so on every arm.
        try:
            assurance, unavailable = self._testing_assurance()
            if assurance is None:
                # A failed read writes NOTHING - same rule as every probe above. An
                # unanswered assurance surface is not an untested estate.
                logger.warning(
                    "HKMA testing-assurance auto-detection wrote nothing: %s",
                    _mask(unavailable),
                )
            else:
                # One ladder, shared with the evaluate path's `testing-assurance`
                # evaluator. Status and confidence are the shared verdict's; only the
                # wording is this path's. See core/hkma_art_verdicts.py.
                verdict = testing_verdict(assurance)
                testing_status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                testing_confidence = verdict.confidence
                measured_phrase = testing_measured_phrase(assurance)
                coverage_phrase = testing_coverage_phrase(assurance)

                if verdict.kind == VERDICT_TESTING_NONE_EVIDENCED:
                    testing_detail = (
                        f"{measured_phrase} All three sub-limbs answered and ALL THREE are "
                        f"measured zeros, so there is no AWS-attested stressed-condition "
                        f"test, no independent Well-Architected review and no end-to-end "
                        f"recovery assessment of anything in this account."
                    )
                elif verdict.kind == VERDICT_TESTING_PARTIAL_LIMBS:
                    testing_detail = (
                        f"{measured_phrase} Every sub-limb that could be READ found "
                        f"nothing, and at least one could not be read at all, so the "
                        f"absence is established only for what was measured and must not "
                        f"be read over the whole control.{coverage_phrase}"
                    )
                else:
                    testing_detail = (
                        f"{measured_phrase} At least one testing or validation artefact "
                        f"EXISTS, so this control has partial AWS-side evidence. An "
                        f"artefact existing is not a passing test: nothing here reads a "
                        f"result, an acceptance criterion, or who accepted the residual "
                        f"risk.{coverage_phrase}"
                    )
                testing_detail += TESTING_SCOPE_NOTE

                if testing_status is ControlStatus.PASS:
                    # Unreachable twice over, same reasoning as the A-3 guard above: the
                    # shared ladder has no passing arm and carries its own `_never_pass`,
                    # and this is that guard in THIS path's vocabulary.
                    logger.error(
                        "Refusing to write a PASS for HKMA-R-4.1 without acceptance "
                        "criteria or residual-risk acceptance (limbs_measured=%d, "
                        "evidence_found=%d); recording it as in-progress instead",
                        assurance.limbs_measured, assurance.evidence_found,
                    )
                    testing_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("hkma-art", "HKMA-R-4.1")],
                    source="testing-assurance",
                    status=testing_status,
                    confidence=testing_confidence,
                    details=testing_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning(
                "HKMA testing-assurance auto-detection wrote nothing: %s", _mask_exc(e)
            )

        # 14. HKMA ART R.4.3 - response and recovery, and the kill switch.
        #
        # THE BIGGEST HONESTY GAP IN THIS FRAMEWORK, AND IT RAN THE OTHER WAY. This control
        # was stored `pass` with `auto_detected=False` - a DEMO SEED, `updated_by`
        # ava-demo-seeder@example.invalid, not a human judgement - on the one row an
        # examiner opens to test "can you stop it?". Meanwhile the strongest-evidenced
        # capability in the product sat unwired: the switch was proven end to end four
        # times on 2026-10-28 (invoke ANSWERED -> arm -> AccessDeniedException on Converse
        # at ~9.5s -> disarm -> ANSWERED), with iam:ListRolePolicies read independently to
        # confirm the inline policy appeared and then went.
        #
        # SO THIS IS WIRING, NOT NEW MEASUREMENT. The armability signal already has a
        # second consumer with an existing never-pass ladder - core/rai_control_verdicts.py
        # joins it to RAI-CTRL-4 with `dispositive=True, confidence_cap=0.5` and the
        # gap_note "ARMABLE IS NOT ARMED" - and this arm copies that shape, cap included.
        #
        # NEVER A PASS, for three reasons any one of which would suffice: the deny list is
        # five literal Bedrock actions plus bedrock-agentcore:*, so InvokeFlow,
        # InvokeInlineAgent, RetrieveAndGenerate and InvokeModelWithBidirectionalStream are
        # OUTSIDE it and every non-Bedrock action the role retains still executes; the
        # control's other limb (credible fallback and recovery arrangements for
        # severe-but-plausible scenarios including third-party failures) is unmeasured
        # here; and HKMA incident reporting has no measurement anywhere in the product.
        try:
            containment, unavailable = self._killswitch_containment()
            if containment is None:
                # A failed read writes NOTHING. An unrun simulation is not an unarmable
                # switch - and this control going green off a probe that could not run is
                # the same failure mode the seeded pass already was.
                logger.warning(
                    "HKMA kill-switch auto-detection wrote nothing: %s",
                    _mask(unavailable),
                )
            else:
                # One ladder, shared with the evaluate path's `agent-killswitch` evaluator.
                verdict = killswitch_verdict(containment)
                ks_status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                ks_confidence = verdict.confidence
                ks_coverage = killswitch_coverage_phrase(containment)
                ks_exercise = killswitch_exercise_phrase(containment)

                if verdict.kind == VERDICT_KILLSWITCH_ROLE_NOT_ARMABLE:
                    ks_detail = (
                        f"At least one dedicated execution role is PROVEN NOT armable, so "
                        f"there is a governed agent this deployment could not contain "
                        f"during an incident - and that is the finding even though other "
                        f"roles are armable. {ks_coverage}{ks_exercise}"
                    )
                elif verdict.kind == VERDICT_KILLSWITCH_COVERAGE_UNPROVEN:
                    ks_detail = (
                        f"FLEET armability is UNKNOWN rather than true: some roles are "
                        f"proven armable and at least one could not be determined or was "
                        f"never reached. Partial coverage is not coverage. "
                        f"{ks_coverage}{ks_exercise}"
                    )
                elif verdict.kind == VERDICT_KILLSWITCH_ARMABLE_AND_EXERCISED:
                    ks_detail = (
                        f"Every dedicated execution role the fleet has was probed and is "
                        f"proven armable, AND the switch has been exercised on this "
                        f"estate. {ks_coverage}{ks_exercise}"
                    )
                else:
                    ks_detail = (
                        f"Every dedicated execution role the fleet has was probed and is "
                        f"proven armable, so the containment CAPABILITY is evidenced. "
                        f"{ks_coverage}{ks_exercise}"
                    )
                ks_detail += KILLSWITCH_APPLICABILITY_NOTE + KILLSWITCH_SCOPE_NOTE

                if ks_status is ControlStatus.PASS:
                    logger.error(
                        "Refusing to write a PASS for HKMA-R-4.3: the deny list is "
                        "partial, the fallback limb is unmeasured and incident reporting "
                        "is measured by nothing (armable=%s, roles_armable=%d); recording "
                        "it as in-progress instead",
                        containment.armable, containment.roles_armable,
                    )
                    ks_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("hkma-art", "HKMA-R-4.3")],
                    source="agent-killswitch",
                    status=ks_status,
                    confidence=ks_confidence,
                    details=ks_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning(
                "HKMA kill-switch auto-detection wrote nothing: %s", _mask_exc(e)
            )

        # 15. HKMA ART A.2 - accountability for each deployed A.I. use case.
        #
        # THE THEME THE STAKEHOLDER NAMED FIRST, AND IT HAD ZERO AUTOMATED COVERAGE. A-2
        # was stored `in-progress` with `auto_detected=False` - another demo seed - while
        # GET /govern/iam/identity-center/accountability was already publishing a
        # 3-of-3-limb measurement that answers the control's resolvability question
        # directly and graded nothing with it.
        #
        # WHAT THIS SETTLES, because it was the open question: AVA DOES record a named
        # owner and not merely a use-case identifier. The fleet model carries a business
        # owner and a technical owner separately. What it has no evidence of is that the
        # recorded STRING denotes an accountable human - 30 of 38 agents declare a business
        # owner, 0 of those 30 resolve to any identity in the 8-key directory, and the 30
        # declarations draw on only 7 distinct values, which reads as role titles.
        #
        # So wiring this converts a seeded `in-progress` into a MEASURED ZERO with a
        # published matching method: a stronger product story and a weaker compliance
        # story, which is the honest pair.
        #
        # NEVER A PASS: four of A.2's six limbs - the owner defining the system's
        # authority, risk-based intervention triggers, reviewers' authority to stop, and
        # assurance obtained through testing - are not AWS reads.
        try:
            ownership, unavailable = self._owner_accountability()
            if ownership is None:
                # A failed read writes NOTHING, and the subtle half is the DIRECTORY read:
                # without a directory to resolve against, every declared owner would come
                # back not_resolvable and this arm would publish a confident measured-zero
                # failure caused by a missing Identity Center instance.
                logger.warning(
                    "HKMA accountability auto-detection wrote nothing: %s",
                    _mask(unavailable),
                )
            else:
                # One ladder, shared with the evaluate path's `owner-accountability`
                # evaluator.
                verdict = owner_accountability_verdict(ownership)
                owner_status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                owner_confidence = verdict.confidence
                method_phrase = accountability_method_phrase(ownership)
                owner_coverage = accountability_coverage_phrase(ownership)
                granularity = accountability_granularity_phrase(ownership)

                if verdict.kind == VERDICT_ACCOUNTABILITY_UNRESOLVABLE:
                    owner_detail = (
                        f"{method_phrase} NOT ONE declared owner resolves to an identity, "
                        f"so the owner field is filled in and names nobody the directory "
                        f"knows. The accountability this control requires is ASSERTED and "
                        f"not evidenced.{granularity}{owner_coverage}"
                    )
                elif verdict.kind == VERDICT_ACCOUNTABILITY_PARTIALLY_RESOLVABLE:
                    owner_detail = (
                        f"{method_phrase} Some declared owners resolve and some do not, so "
                        f"accountability is evidenced for part of the estate only - and "
                        f"this control is about EACH deployed use case having an owner, "
                        f"which a subset does not satisfy.{granularity}{owner_coverage}"
                    )
                else:
                    owner_detail = (
                        f"{method_phrase} Every declared owner that was read resolves to a "
                        f"directory identity, so the assignment limb is evidenced for this "
                        f"fleet.{granularity}{owner_coverage}"
                    )
                owner_detail += ACCOUNTABILITY_SCOPE_NOTE

                if owner_status is ControlStatus.PASS:
                    logger.error(
                        "Refusing to write a PASS for HKMA-A-2: four of six limbs are not "
                        "AWS reads (declared=%d, resolvable=%d); recording it as "
                        "in-progress instead",
                        ownership.declared, ownership.resolvable,
                    )
                    owner_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("hkma-art", "HKMA-A-2")],
                    source="owner-accountability",
                    status=owner_status,
                    confidence=owner_confidence,
                    details=owner_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning(
                "HKMA accountability auto-detection wrote nothing: %s", _mask_exc(e)
            )

        # 16. HKMA ART R.5.2 - third-party dependency risk.
        #
        # THE SOLE CARRIER OF THIS FRAMEWORK'S ENTIRE THIRD-PARTY LIMB, and the likeliest
        # place in it to overclaim, because the four words the regulator uses are easy to
        # repeat and the evidence behind them is not. R.5.2 asks, verbatim, for an
        # assessment of "concentration, continuity, substitutability and exit risks".
        #
        # THREE SURFACES, AND THE OBVIOUS SINGLE READ IS ACTIVELY MISLEADING.
        # /govern/models/continuity reports `limbs_measured: 3 of 4`, but its four fields
        # are serving / failover / substitutability / exit_strategy - and serving (region
        # fan-out) and failover (router fallback) are BOTH the CONTINUITY word. It carries
        # no concentration field at all, while its own `limbs_total` field description names
        # concentration, which is how the mistake survives inspection. An arm reading only
        # that endpoint would publish CONTINUITY TWICE AND CONCENTRATION NEVER.
        # Concentration is on the invocations surface; due diligence is on the assurance
        # surface. Hence the three-way join.
        #
        # EXIT RISK IS STRUCTURALLY UNMEASURABLE and is reported as NOT ASSESSED, never as
        # zero - a zero reads as an absence of exit risk. `ExitContinuity.measured` is
        # hard-wired False because an exit strategy is a contractual artefact in a
        # vendor-management system of record, none is connected to this deployment, and no
        # Bedrock or Marketplace Catalog operation exposes one. Three of four is therefore
        # the permanent ceiling, not a pending integration.
        #
        # UNLIKE THE OTHER THREE NEW ARMS, THE SEEDED ROW HERE ALREADY SAID THE HONEST
        # THING (`fail`). What this buys is provenance: a measured verdict with its method
        # published, rather than a seeded one that happens to be right.
        try:
            risk, unavailable = self._third_party_risk()
            if risk is None:
                # All three surfaces failed. A failed read writes NOTHING: zero measured
                # risks is not a diversified estate.
                logger.warning(
                    "HKMA third-party auto-detection wrote nothing: %s",
                    _mask(unavailable),
                )
            else:
                # One ladder, shared with the evaluate path's `third-party-risk` evaluator.
                verdict = third_party_verdict(risk)
                tp_status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                tp_confidence = verdict.confidence
                risks_phrase = third_party_risks_phrase(risk)
                diligence_phrase = third_party_due_diligence_phrase(risk)

                if verdict.kind == VERDICT_THIRD_PARTY_CONCENTRATED:
                    tp_detail = (
                        f"Vendor concentration is at the CRITICAL tier on MEASURED usage, "
                        f"which is a direct, quantified finding against the first of the "
                        f"four risks this control names. {risks_phrase}{diligence_phrase}"
                    )
                elif verdict.kind == VERDICT_THIRD_PARTY_PARTIAL:
                    tp_detail = (
                        f"Only {risk.risks_measured} of the three measurable risks "
                        f"answered, so this control is partly assessed and the unmeasured "
                        f"words are NAMED rather than assumed benign. "
                        f"{risks_phrase}{diligence_phrase}"
                    )
                else:
                    tp_detail = (
                        f"All three measurable risks answered and none shows a "
                        f"critical-tier concentration. {risks_phrase}{diligence_phrase}"
                    )
                tp_detail += THIRD_PARTY_SCOPE_NOTE

                if tp_status is ControlStatus.PASS:
                    logger.error(
                        "Refusing to write a PASS for HKMA-R-5.2: exit risk is not "
                        "measurable from AWS and the contractual limbs are not AWS reads "
                        "(risks_measured=%d of 4, tier=%s); recording it as in-progress "
                        "instead",
                        risk.risks_measured, risk.concentration_tier,
                    )
                    tp_status = ControlStatus.IN_PROGRESS

                self._emit(
                    results,
                    [("hkma-art", "HKMA-R-5.2")],
                    source="third-party-risk",
                    status=tp_status,
                    confidence=tp_confidence,
                    details=tp_detail,
                )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning(
                "HKMA third-party auto-detection wrote nothing: %s", _mask_exc(e)
            )

        # 17. AWS Well-Architected Responsible AI Lens - the eight-dimension RAI posture.
        #
        # THE SAME STRUCTURAL GAP AS HKMA ART, ONE FRAMEWORK OVER. `aws-rai-lens` reported
        # `pass_count: 0, assessed_count: 0, not_started_count: 35, coverage_pct: 0.0`
        # (verified live 2026-10-23) while `GET /govern/guardrails/rai-posture` published a
        # measured verdict on all eight AWS Responsible-AI dimensions over 9 of 9 live
        # sources. Nothing joined the two: the string "rai" appeared in this method zero
        # times, and not one of the 35 controls declared an `autoDetectSource`, so the
        # checklist path could not reach them either.
        #
        # An earlier change the same day deleted 31 hardcoded `pass` literals from that
        # framework, which stopped the frontend asserting "31 of 35 passing" over a stored
        # zero. That was correct and it left the framework measuring nothing, which is what
        # this probe fixes.
        #
        # WHAT IS DIFFERENT FROM THE HKMA ARMS. Those re-point six controls off existence
        # proxies that were already returning a fabricated PASS. Here there is no fabricated
        # pass to overwrite - `aws-rai-lens` held ZERO stored attestations before this change
        # (verified against the live table, not assumed) - so the choice at each control is
        # between an honest measured non-pass and silence, and silence leaves nothing
        # standing. That makes it safe to apply the stricter rule below.
        #
        # TWELVE OF 35, AND THE OTHER 23 STAY UNMAPPED. The control -> signal registry is
        # core/rai_control_verdicts.RAI_CONTROL_CLAIMS, which also records why each of the
        # twelve is never-pass and why two controls an earlier note nominated (RAI-ROB-1,
        # RAI-TRANS-5) are deliberately absent: the only posture signal that speaks to either
        # is a CONTEXT signal, whose denominator is the customer's own evaluation activity
        # rather than the governed estate. Writing a row from one of those would be the
        # substitution HKMA-T-9's probe was DELETED rather than re-pointed to avoid.
        #
        # THE SAFETY MEASUREMENTS HAVE NO HOME, AND THAT IS REPORTED RATHER THAN FORCED. This
        # framework has seven pillars and no Safety pillar, so the two strongest signals on
        # the surface - per-agent guardrail attachment (0 of 7 readable agents) and
        # account-level enforced guardrail configurations (0) - have no control whose claim
        # they are. Attachment lands on RAI-ROB-2 because that control's own satisfying
        # artifact is "a guardrail content policy on the input path"; the enforcement count
        # rides along as context on the same row. Neither is pushed onto a Governance or
        # Privacy control to find it a home.
        #
        # AN UNMEASURED SIGNAL WRITES NOTHING, same as probes 10-12. The shared ladder HAS a
        # not-measured arm because the evaluate path has to answer something; this path
        # declines to write it, so a control whose deciding signal did not answer stays
        # genuinely NOT ASSESSED rather than being counted into `assessed_count` by a row
        # that measured nothing. Both are non-passing, so the two paths never contradict each
        # other on screen. All twelve deciding signals ARE measured on the reference account,
        # so this arm is exercised by tests rather than by today's estate.
        #
        # NO ARM HERE CAN WRITE A PASS, and as with HKMA that is a conclusion rather than a
        # policy: each of the twelve has a limb named in its own `gap_note` that no AWS read
        # returns. RAI-CTRL-4 is the one that would otherwise have slipped through - the
        # kill-switch armability probe measures 1 of 1, and a naive join would have made it
        # this framework's only green row. Armable is not armed, armed is not drilled, and
        # one simulated execution-role family is not the 18 the fleet shares.
        try:
            rai_views, rai_unavailable = self._rai_signal_views()
            if rai_views is None:
                # A failed read writes NOTHING - an unanswered posture is not an estate with
                # no responsible-AI controls.
                logger.warning(
                    "AWS RAI Lens auto-detection wrote nothing: %s", _mask(rai_unavailable)
                )
            else:
                for claim in RAI_CONTROL_CLAIMS:
                    view = rai_views.get(claim.signal_id)
                    context_views = [
                        rai_views.get(cid) for cid in claim.context_signal_ids
                    ]
                    # One ladder, shared with the evaluate path's `rai-posture` evaluator.
                    # The status, the confidence AND the evidence sentence are all the
                    # shared derivation's here - unlike the HKMA arms, where the two paths
                    # deliberately publish different-length prose. See rai_evidence.
                    verdict = rai_control_verdict(claim, view)

                    if verdict.kind in (
                        VERDICT_RAI_NOT_MEASURED,
                        VERDICT_RAI_SIGNAL_ABSENT,
                        VERDICT_RAI_SIGNAL_NOT_GRADING,
                    ):
                        logger.warning(
                            "AWS RAI Lens %s wrote nothing: its deciding signal %r did not "
                            "answer (%s), so the control stays not-assessed rather than "
                            "being counted as assessed by a row that measured nothing",
                            claim.control_id, claim.signal_id, verdict.kind,
                        )
                        continue

                    rai_status = _ATTESTATION_STATUS_BY_OUTCOME[verdict.outcome]
                    if rai_status is ControlStatus.PASS:
                        # Unreachable, twice over: the shared ladder's only passing arm is
                        # guarded by its own `_never_pass`, and this is that guard in THIS
                        # path's vocabulary - an edit to _ATTESTATION_STATUS_BY_OUTCOME
                        # would be invisible to the ladder's guard and visible to this one.
                        logger.error(
                            "Refusing to write a PASS for %s from the RAI posture signal "
                            "%r: the control has a limb no AWS read returns; recording it "
                            "as in-progress instead",
                            claim.control_id, claim.signal_id,
                        )
                        rai_status = ControlStatus.IN_PROGRESS

                    self._emit(
                        results,
                        # The id contract: every control_id here comes from
                        # RAI_CONTROL_CLAIMS, and because those are variables rather than
                        # literals the AST extractor in
                        # tests/test_govern_compliance_catalog.py cannot see them. The
                        # contract is enforced DYNAMICALLY instead, against the generated
                        # catalog, by tests/test_govern_rai_control_join.py.
                        [(RAI_FRAMEWORK_ID, claim.control_id)],
                        source=RAI_AUTODETECT_SOURCE,
                        status=rai_status,
                        confidence=verdict.confidence,
                        details=rai_evidence(claim, view, context_views, verdict),
                    )
        except Exception as e:  # noqa: BLE001 - a failed probe must not 500 the whole scan
            logger.warning("AWS RAI Lens auto-detection wrote nothing: %s", _mask_exc(e))

        return results

    def _apply_auto_detection(self, result: AutoDetectionResult):
        """Apply an auto-detection result to update attestation."""
        existing = self.get_attestation(result.framework_id, result.control_id)

        # Don't override manual attestations
        if existing and not existing.auto_detected and existing.status != ControlStatus.NOT_STARTED:
            return

        # The provenance flags travel WITH the update so the one write in
        # upsert_attestation persists them. They used to be stamped onto
        # _mem_attestations[key] after the write returned, which is a no-op whenever the
        # DynamoDB write succeeded and the key was therefore never in that dict. Two
        # consequences, both fixed here: posture under-reported auto_detected_count as 0,
        # and the guard above read auto_detected=False back from the store, so a control
        # this scanner had itself set to PASS looked like a MANUAL attestation and was
        # skipped forever after - auto-detection could not update its own prior results.
        # The scanner's own update type, which is the ONLY way `auto_detected=True` can
        # reach a stored row - see ControlAttestationUpdate's docstring. No route binds
        # this model, so a request body cannot claim a measurement it did not make.
        update = AutoDetectedAttestationUpdate(
            status=result.detected_status,
            notes=f"Auto-detected from {result.source}: {result.details}",
            auto_detected=True,
            auto_detection_source=result.source,
        )

        self.upsert_attestation(
            framework_id=result.framework_id,
            control_id=result.control_id,
            update=update,
            updated_by="auto-detection",
        )

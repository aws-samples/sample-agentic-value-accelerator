"""Reachability probes for every data source the Govern UI names.

WHY THIS EXISTS
---------------
The "AWS Data Sources" panel on the Govern landing page used to render 47 of its
50 rows from a hardcoded `status: 'live'` literal, so a visitor was told
"47/50 connected" about their own AWS account before any AWS call was made. This
module replaces those literals with one real call per source.

WHY THE PROBES DO NOT REUSE THE SERVICES' `.live` FLAG
-----------------------------------------------------
Every Govern service already returns an honest-degrade triple (live/source/note),
so forwarding `.live` looks like the obvious implementation. It is wrong here,
for two independent reasons:

1. `.live` answers "do I have data to display", not "is this integration
   reachable". Eighteen of the then-fifty services set `live=False` on a call that
   SUCCEEDED and returned zero rows — e.g. `govern_models_service.get_runtime_metrics`
   returns `live=False, source="no-data"` after a perfectly successful
   `cloudwatch:ListMetrics`. Forwarding that paints a working integration as
   disconnected, which is the opposite error from the one we are fixing.
2. The services deliberately swallow `ClientError` into a `live=False` fallback.
   By the time the route sees the object, "reachable but empty" and
   "AccessDenied" have collapsed into the same value and cannot be recovered.
   Measured example: all five AVA control-plane endpoints return HTTP 200 `[]`
   for a DynamoDB table that does not exist in the configured region, because
   `ResourceNotFoundException` is caught and rendered as "no items". Probing the
   service method would inherit that fail-open; probing the store does not.

So each probe here issues the single cheapest account-scoped call it can and
lets the exception propagate to `_classify`, which is the only place a status is
decided. There is no code path that can report a source connected without a
completed AWS call.

EVERY MAPPING IN THIS FILE WAS VERIFIED AGAINST A LIVE ACCOUNT
--------------------------------------------------------------
The client name, operation, parameter shape, and response key of every registered
probe were executed against a real account before being written down, because
several plausible-looking guesses were wrong in ways only a live call reveals:
`health:DescribeEventAggregates` takes a lower-case `aggregateField`,
`config:DescribeConfigRules` has no `Limit`, `ce:GetCostAndUsageWithResources`
rejects a query without `RESOURCE_ID` in Filter or GroupBy, and the AgentCore
metric namespace is `AWS/Bedrock-AgentCore` (hyphenated), not
`AWS/BedrockAgentCore`.

COST
----
Fifty-nine of the sixty-three probes are free (counted 2026-10-26 as
`len(PROBES)` and `billed_usd > 0`, not hand-maintained - an earlier "forty-six of
fifty" here outlived the catalog it described). The four Cost Explorer probes are billed
at $0.01 per request, so they carry a six-hour TTL (`_BILLED_TTL`) and the
endpoint reports `billed_usd` for the calls it actually made. Cost Explorer
reachability changes on the order of months; paying $0.04 every six hours to say
so honestly is the trade, and `/refresh` can force it for an operator.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    DataNotFoundError,
    NoCredentialsError,
    UnknownServiceError,
)

from core import region_config
from core.config import settings
from core import aws_clients
from core.security_utils import mask_aws_error

logger = logging.getLogger(__name__)


# --------------------------------------------------------------------------
# Status contract
# --------------------------------------------------------------------------

# `status` is the only source of truth. There is deliberately no boolean `live`
# field: a single boolean cannot separate "reachable and empty" (which counts as
# connected) from "reachable but the service is switched off" (which does not),
# and it was the coercion of exactly that boolean that produced the fail-open
# this module replaces.
STATUS_CONNECTED = "connected"              # call returned, >= 1 record
STATUS_CONNECTED_EMPTY = "connected_empty"  # call returned, 0 records — still connected
STATUS_DEGRADED = "degraded"                # fan-out: some sub-calls reached, some raised
STATUS_ACCESS_DENIED = "access_denied"      # authorization failure — our IAM gap
STATUS_NOT_ENABLED = "not_enabled"          # customer has not enabled/subscribed the service
STATUS_ERROR = "error"                      # anything else: throttle, timeout, unprovisioned
STATUS_NOT_PROBED = "not_probed"            # no probe registered, or no reachability signal

# Statuses that count toward the connected numerator. `connected_empty` is in
# here on purpose: a successful call that returns zero rows means the integration
# works and the estate is clean, which must not read as a broken pipe.
CONNECTED_STATUSES = frozenset({STATUS_CONNECTED, STATUS_CONNECTED_EMPTY})

# Every status, in display order. `summarize()` seeds its tally from this so the
# response always carries all seven keys — a status that happens to be absent
# reports an explicit 0 rather than vanishing and forcing callers to guess.
ALL_STATUSES: tuple[str, ...] = (
    STATUS_CONNECTED,
    STATUS_CONNECTED_EMPTY,
    STATUS_DEGRADED,
    STATUS_ACCESS_DENIED,
    STATUS_NOT_ENABLED,
    STATUS_ERROR,
    STATUS_NOT_PROBED,
)

# Read the structured error code, never the message. Message text is unstable
# across services and regions; the code is contractual.
DENIAL_CODES = frozenset({
    "AccessDenied",
    "AccessDeniedError",
    "AccessDeniedException",
    "AuthorizationError",
    "MissingAuthenticationToken",
    "NotAuthorized",
    "UnauthorizedAccess",
    "UnauthorizedOperation",
    "UnrecognizedClientException",
})

NOT_ENABLED_CODES = frozenset({
    "AWSOrganizationsNotInUseException",
    "BadRequestException",
    "DataUnavailableException",
    "InvalidAccessException",
    "MacieNotEnabledException",
    "OptInRequiredException",
    "OrganizationsNotInUseException",
    "SubscriptionRequiredException",
})

# Deliberately NOT in NOT_ENABLED_CODES. "The thing you named does not exist" is
# not the same claim as "you have not switched this service on", and conflating
# them hides a real defect: the four AVA control-plane tables raise
# ResourceNotFoundException because they are not provisioned in the configured
# region, which is ours to fix, not a customer opt-in. It maps to `error` with a
# `provision-resource` hint so it reads as broken rather than as switched off.
NOT_PROVISIONED_CODES = frozenset({
    "NoSuchEntity",
    "ResourceNotFoundException",
})

RETRYABLE_CODES = frozenset({
    "RequestLimitExceeded",
    "ThrottledException",
    "Throttling",
    "ThrottlingException",
    "TooManyRequestsException",
})

# Some services report "not enabled" as AccessDenied with an explanatory message
# (Macie is the standard example). Matching the message is only ever allowed to
# move a source from one non-green status to another non-green status — it can
# never promote anything to connected — so a false match cannot cause an
# overclaim, only a less precise remediation hint.
_NOT_ENABLED_HINTS = (
    "not enabled",
    "not subscribed",
    "is not authorized to perform this operation because the service is not",
    "no such subscription",
    "must enable",
    # Firewall Manager. Measured live 2026-10-23: fms:ListPolicies raises
    # AccessDeniedException "No default admin could be found for account <account> in
    # Region us-east-1", which is FMS saying no administrator account has been
    # DESIGNATED - a customer enablement step. None of the phrases above match it, so
    # without this entry the tile reads access_denied and sends an operator to fix an
    # IAM policy that is not broken.
    "no default admin",
    # AWS Control Tower. ListEnabledControls raises ResourceNotFoundException "you must
    # create a landing zone first", which is enablement rather than a missing resource.
    "you must create a landing zone first",
    # Cost Explorer resource-level granularity. Measured live on the demo account
    # 2026-11-18: ce:GetCostAndUsageWithResources raises AccessDeniedException
    # "Resource-level data granularity is an opt-in only feature. You can be enable this
    # feature from the PAYER account's Cost Explorer Settings page."
    #
    # THE SAME SHAPE AS "no default admin" ABOVE: an enablement gap wearing a denial's
    # error code. Without this entry the `cost-resources` tile read access_denied with a
    # `grant-iam` remediation, which sends an operator to add a `ce:` permission that is
    # already granted -- the probe's own sibling `cost-explorer` tile is connected on the
    # same credentials, so the IAM theory is disprovable from the same response.
    #
    # AND NO IAM CHANGE COULD EVER FIX IT. Verified against the AWS docs: resource-level
    # daily granularity is enabled in the Billing console under Cost Management
    # preferences, there is no `ce` API that sets it (the service exposes only
    # UpdateCostAllocationTagsStatus / UpdateCostCategoryDefinition / the anomaly
    # operations), it takes up to 48 HOURS to take effect, and it cannot be changed again
    # for 48 hours after saving. Telling someone to fix IAM here costs them the one lead
    # time they cannot compress.
    #
    # Anchored on "opt-in only feature" and deliberately NOT on the rest of the sentence:
    # the live message contains an AWS-side grammatical error ("You can be enable this
    # feature") which may be corrected at any time, and matching it would make this
    # classification depend on a typo persisting.
    "opt-in only feature",
    # Security Lake. Measured live on the demo account 2026-11-21:
    # securitylake:ListDataLakes raises AccessDeniedException "The request failed because
    # your account is not authorized to perform this operation." Security Lake refuses
    # because the account is not the organization's DELEGATED ADMINISTRATOR - an
    # Organizations-level enablement step, not a policy edit.
    #
    # THE THIRD INSTANCE OF THE SHAPE ABOVE, and the one with the strongest proof. The
    # same call run as an `AdministratorAccess` principal returns the IDENTICAL error with
    # the IDENTICAL message. An Admin principal cannot be missing an IAM action, so this
    # is positively NOT an IAM gap - and the `grant-iam` hint it used to carry was worse
    # than no hint, because the grant changes nothing and suspicion then falls on the
    # policy rather than on the hint. (The template even declares the action already, at
    # infrastructure/iam/ava-govern-role.yaml Sid SecurityLakeRead, on a role nothing
    # deploys - so an operator could "verify" the grant exists and still be stuck.)
    #
    # ANCHORED ON "your account", WHICH IS THE WHOLE DISCRIMINATOR. An IAM denial names
    # the PRINCIPAL and the ACTION ("User: arn:... is not authorized to perform:
    # securitylake:ListDataLakes"); a service-level denial talks about "your account" and
    # names no action. Matching the shorter "is not authorized to perform this operation"
    # alone would be wrong - that substring also appears in IAM-shaped messages, and this
    # demotion would then hide real IAM gaps behind an `enable-service` hint.
    #
    # The general rule, worth remembering beyond this entry: an `AccessDeniedException`
    # does NOT imply an IAM gap. Re-run the failing call as Admin; if Admin is denied too,
    # it is not IAM.
    "your account is not authorized to perform this operation",
)


# --------------------------------------------------------------------------
# Error sanitisation
# --------------------------------------------------------------------------

# Raw boto3 messages routinely embed the caller's ARN and 12-digit account id,
# e.g. "User: arn:aws:sts::<12-digit-account>:assumed-role/<role>/... is not
# authorized". The previous route returned `str(e)[:200]` straight into a
# VIEWER-visible field, publishing account identifiers to anyone who could load
# the page. Redact before the string leaves this module.
#
# THE MASKING IS NO LONGER IMPLEMENTED HERE, and that is the point. This module used to
# carry its own pair of regexes, and the account one had diverged from the canonical
# pattern in a way that leaked: it was `\b\d{12}\b`, and `\b` does not fire between an
# underscore and a digit, because `_` is a word character. So `AppTag_<12-digit-account>`
# - a live shape here, since AWS tag keys and generated resource names concatenate the id
# onto a prefix with `_` - walked straight through the sanitiser that exists to stop it.
# `core.security_utils._ACCOUNT_ID` uses digit lookarounds and has no such blind spot.
# One copy, so the next fix to the pattern reaches all 63 ProbeSpec rows and the two other
# modules that call in here.
#
# WHY THE COPY WAS LOCAL - checked before deleting it, and only one of the three candidate
# reasons was real:
#   - Import cycle? No. `core.security_utils` imports nothing but `re`, and this module
#     already imports `core.region_config`, `core.config` and `core.aws_clients`.
#   - A different truncation contract? YES, and that is the one thing this wrapper still
#     does. `sanitize_error_message` truncates to 100 chars and rewrites every `/`-path to
#     `[path]`, which is right for a published response and wrong here: it would eat the
#     resource path a probe's remediation text turns on, and callers need 240 (120 from
#     `govern_agentcore_service`). So the wrapper stays and the REGEXES go.
#   - Hot-loop cost? No. Each probe makes a network call behind a 5-minute TTL, and the
#     masking runs only on `_classify_exception`'s failure branch.
#
# One deliberate behaviour change: the markers move from `<arn>`/`<account>` to the
# canonical `[ARN:<resource-tail>]` / twelve asterisks. The canonical reduction keeps the
# resource tail on purpose - it names WHICH resource was denied, which is what an operator
# reading a red tile needs - and it is the disclosure level every other Govern surface
# already publishes. Nothing matches on the old markers: `_NOT_ENABLED_HINTS` scans the
# sanitised text, and none of those phrases spans an ARN or the account id.


def sanitize_error(message: str, limit: int = 240) -> str:
    """Strip account identifiers out of an AWS error message, for display OR a log.

    The masking is `core.security_utils.mask_aws_error`, which applies the documented
    order (ARNs first, then bare account ids). What stays here is this module's own
    contract and nothing else: collapse whitespace, because a probe error renders into a
    single-line tile, and truncate to a caller-chosen limit.
    """
    redacted = mask_aws_error(message or "") or ""
    redacted = " ".join(redacted.split())
    return redacted[:limit]


# --------------------------------------------------------------------------
# Probe primitives
# --------------------------------------------------------------------------


class ProbeNotEnabled(Exception):
    """Raised by a probe when the call succeeded but proved the service is off.

    Used where a 200 response carries the disablement in its body rather than in
    an error code — Compute Optimizer's enrollment status and Bedrock's
    invocation-logging configuration both work this way.
    """


class ProbeUnsupported(Exception):
    """Raised when no reachability signal can be produced for this source."""


@dataclass(frozen=True)
class ProbeReading:
    """What a successful probe observed.

    `exact_count` is populated only when the single call returns the COMPLETE
    set. For `MaxResults=1` samples and for paginated page-one reads it stays
    None, because a page length is not a total: `cloudwatch:ListMetrics` returns
    exactly 500 on this account, which is the page cap, not the metric count.
    Reporting that as a total would trade one fabricated number for another.
    """

    found: bool
    exact_count: Optional[int] = None
    unit: Optional[str] = None
    detail: Optional[str] = None
    subcalls_reached: Optional[int] = None
    subcalls_total: Optional[int] = None


# Region selector. The control plane and the governed fleet are deliberately in
# different regions here (AWS_REGION=us-east-2, GOVERN_AWS_REGION=us-east-1), so
# a probe pointed at the wrong one reports a real resource as missing. Each spec
# states which plane it belongs to rather than inheriting an ambient default.
REGION_GOVERN = "govern"    # governed AI resources (Bedrock, AgentCore, SageMaker)
REGION_CONTROL = "control"  # AVA's own control-plane stores
REGION_GLOBAL = "global"    # services with a single global endpoint

_GLOBAL_REGION = "us-east-1"

#: 5 min. Deliberately states no probe COUNT: the "46 free probes" this comment used to
#: claim was already wrong by thirteen when the registry reached 63, and a hand-maintained
#: number in a comment rots silently. The live split is `len(PROBE_SPECS)` against
#: `billed_usd > 0`, and the module docstring derives it rather than asserting it.
_FREE_TTL = 300
_BILLED_TTL = 21600  # 6 h for the 4 Cost Explorer probes ($0.01 each)
_FAILURE_TTL = 60    # never pin a transient failure for a full TTL


@dataclass(frozen=True)
class ProbeSpec:
    source_id: str          # matches the id rendered by DataSourceIndicator.tsx
    group: str
    label: str
    api: str                # the exact AWS API this probe calls
    boto_service: str
    region_kind: str
    call: Callable[[object], ProbeReading]
    #: For REGION_CONTROL DynamoDB probes: the settings prefix of the table being
    #: probed ("GUARDRAILS" for GUARDRAILS_TABLE_NAME). Lets the probe follow a
    #: per-table region override instead of assuming the control-plane default.
    table_key: Optional[str] = None
    #: When True, zero records is proof the service is switched off rather than
    #: proof of a clean estate — e.g. zero GuardDuty detectors or zero Detective
    #: graphs means the service was never enabled in this region.
    zero_means_not_enabled: bool = False
    #: Verbatim reason, when AWS has CLOSED this service to accounts without prior
    #: usage. Empty for everything still open.
    #:
    #: WHY THIS IS DECLARATIVE AND NOT DETECTED. The list call these probes make still
    #: SUCCEEDS and returns zero — the closure only bites on CREATE. So no exception
    #: reaches `_classify_exception` and the probe cannot discover the condition at all;
    #: it reads `connected_empty`, "reachable, 0 agents", which invites an operator to go
    #: create one. They cannot. Measured 2026-11-19 by trying:
    #:
    #:   bedrock:CreateAgent     "Bedrock Agents is in Maintenance Mode. New agent
    #:                            creation is not available for accounts without prior
    #:                            service usage."
    #:   CreateEventDataStore    "CloudTrail Lake is no longer accepting new customers."
    #:   CreateDataQualityJob    "This operation is in maintenance mode and is not
    #:     Definition             available to new customers."
    #:
    #: THE DISTINCTION IS THE WHOLE POINT: "empty because nobody configured it" is a gap
    #: somebody could close, and "empty because AWS will not let anyone start" is a
    #: permanent fact. They render identically without this field, and they imply
    #: opposite actions. A fifth instance — SageMaker Clarify — predates this field, and
    #: the LEGACY-model gate is the same family.
    closed_to_new_accounts: str = ""
    billed_usd: float = 0.0
    read_timeout: int = 10
    ttl: int = _FREE_TTL


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _day(offset: int) -> str:
    return (_now() + timedelta(days=offset)).strftime("%Y-%m-%d")


# --------------------------------------------------------------------------
# boto3 client pool
# --------------------------------------------------------------------------

#: Keyed on (service, region, read_timeout, credential epoch). The fourth element is the
#: ONLY one that is not obvious, and leaving it out is a bug that takes ~50 minutes to
#: appear: this dict lives for the life of the PROCESS (it is the backend's only
#: module-level client cache, verified 2026-10-23), while a client built under
#: AVA_GOVERN_ROLE_ARN holds its assumed credentials STATICALLY and does not follow a
#: re-assumption. Without the epoch, every probe would keep presenting the first expired
#: session and the whole status page would turn to ExpiredToken on a deployment that had
#: worked all along. See core.aws_clients.credential_epoch; it is None on the ambient
#: path, so the shipped default behaviour and the cache hit rate are unchanged.
_clients: dict[tuple[str, str, int, Optional[str]], object] = {}
_clients_lock = threading.Lock()
_account_id: Optional[str] = None
_account_lock = threading.Lock()


def _resolve_region(kind: str, table_key: Optional[str] = None) -> str:
    if kind == REGION_GOVERN:
        return settings.GOVERN_AWS_REGION or settings.AWS_REGION
    if kind == REGION_CONTROL:
        # A control-plane DynamoDB table can be relocated one table at a time
        # (GUARDRAILS_TABLE_REGION and friends), so probe the table's own home
        # region rather than the control-plane default. Probing the default is how
        # the guardrails table - provisioned, populated, and reachable - reported
        # as a hard error on the status page.
        if table_key:
            return region_config.table_region(table_key)
        return region_config.control_region()
    return _GLOBAL_REGION


def _client(service: str, region: str, read_timeout: int):
    """Cached boto3 client with a bounded timeout.

    A probe that hangs must not stall the whole status endpoint, so every client
    caps connect/read time and retries at most twice. Clients are cached because
    construction parses a JSON service model, which is far more expensive than
    the call itself.

    `region` is passed to core.aws_clients VERBATIM. That is what keeps the region
    tiers intact: `_resolve_region` above is still the only thing deciding whether a
    probe reads tier 1, tier 2 or the global endpoint, and aws_clients adds only the
    tier-3 pin (core.region_config.resolve_service_region) on top. Do not "simplify"
    this by letting aws_clients infer the region - a tier swap here reads an empty
    region and publishes a measured zero, with no exception to catch.
    """
    # Before the cache lookup, not after: the epoch is part of the key, and under a
    # scoped role resolving it is also what refreshes the session the client will be
    # built on. It can raise RoleAssumptionError, which is deliberate - the caller
    # (`_run_probe`) classifies that as a failed read rather than a measured zero.
    key = (service, region, read_timeout, aws_clients.credential_epoch())
    with _clients_lock:
        existing = _clients.get(key)
        if existing is not None:
            return existing
    cfg = BotoConfig(
        connect_timeout=4,
        read_timeout=read_timeout,
        retries={"max_attempts": 2, "mode": "standard"},
    )
    built = aws_clients.client(service, region, config=cfg)
    with _clients_lock:
        return _clients.setdefault(key, built)


def _caller_account() -> str:
    """Account id for APIs that require it as a parameter (Budgets).

    Held in memory only. It is never placed in a probe result — see
    `sanitize_error`, which strips account ids out of anything user-visible.
    """
    global _account_id
    with _account_lock:
        if _account_id is None:
            _account_id = _client("sts", _GLOBAL_REGION, 10).get_caller_identity()["Account"]
        return _account_id


# --------------------------------------------------------------------------
# Probe implementations
# --------------------------------------------------------------------------
#
# Each returns a ProbeReading on success and raises on failure. None of them
# catch ClientError: classification is _classify's job, and a probe that
# swallowed its own error would reintroduce the fail-open this module exists to
# remove.


def _sample(records: list, unit: str, exact: Optional[int] = None) -> ProbeReading:
    return ProbeReading(found=len(records) > 0, exact_count=exact, unit=unit)


# --- Amazon Bedrock -------------------------------------------------------

def _p_bedrock_models(c) -> ProbeReading:
    models = c.list_foundation_models().get("modelSummaries", [])
    # ListFoundationModels is not paginated, so this length IS the total.
    return ProbeReading(found=bool(models), exact_count=len(models), unit="models")


def _p_bedrock_runtime(c) -> ProbeReading:
    m = c.list_metrics(Namespace="AWS/Bedrock", MetricName="Invocations").get("Metrics", [])
    return _sample(m, "invocation metrics")


def _p_bedrock_guardrails(c) -> ProbeReading:
    return _sample(c.list_guardrails(maxResults=1).get("guardrails", []), "guardrails")


def _p_bedrock_evals(c) -> ProbeReading:
    return _sample(c.list_evaluation_jobs(maxResults=1).get("jobSummaries", []), "evaluation jobs")


def _p_bedrock_kbs(c) -> ProbeReading:
    return _sample(c.list_knowledge_bases(maxResults=1).get("knowledgeBaseSummaries", []), "knowledge bases")


def _p_bedrock_agents(c) -> ProbeReading:
    return _sample(c.list_agents(maxResults=1).get("agentSummaries", []), "agents")


def _p_bedrock_flows(c) -> ProbeReading:
    return _sample(c.list_flows(maxResults=1).get("flowSummaries", []), "flows")


def _p_bedrock_prompts(c) -> ProbeReading:
    return _sample(c.list_prompts(maxResults=1).get("promptSummaries", []), "prompts")


def _p_bedrock_invocation_logs(c) -> ProbeReading:
    # A 200 with no loggingConfig means Bedrock is reachable but model-invocation
    # logging was never switched on. That is a customer configuration gap, not an
    # empty result set, so it is not_enabled rather than connected_empty.
    cfg = c.get_model_invocation_logging_configuration().get("loggingConfig")
    if not cfg:
        raise ProbeNotEnabled("Bedrock model-invocation logging is not enabled in this region")
    destinations = [k for k in ("cloudWatchConfig", "s3Config") if cfg.get(k)]
    return ProbeReading(
        found=True,
        unit="log destinations",
        detail=f"logging to {', '.join(d.replace('Config', '') for d in destinations)}"
        if destinations else None,
    )


# --- Bedrock AgentCore ----------------------------------------------------

def _p_agentcore_runtimes(c) -> ProbeReading:
    return _sample(c.list_agent_runtimes(maxResults=1).get("agentRuntimes", []), "runtimes")


def _p_agentcore_memory(c) -> ProbeReading:
    return _sample(c.list_memories(maxResults=1).get("memories", []), "memory stores")


def _p_agentcore_gateways(c) -> ProbeReading:
    return _sample(c.list_gateways(maxResults=1).get("items", []), "gateways")


def _p_agentcore_policies(c) -> ProbeReading:
    # `policyEngines`, NOT `items`. This read `items` and so reported
    # "reachable, 0 policy engines, found: false" for an account that holds one ACTIVE
    # engine with two policies at enforcementMode ACTIVE - the single Cedar surface in
    # this estate that actually enforces anything, shown as empty.
    #
    # The trap is that `items` IS right for its neighbour: ListGateways and
    # ListGatewayTargets both use it while ListPolicyEngines, ListMemories,
    # ListWorkloadIdentities and ListAgentRuntimes each use their own name. A wrong key
    # cannot raise - `.get(key, [])` yields an empty list - so it degrades to a confident
    # measured zero, which is the one failure mode this file exists to avoid.
    # test_govern_data_source_probe_keys.py pins every key against the service model.
    return _sample(c.list_policy_engines(maxResults=1).get("policyEngines", []), "policy engines")


def _p_agentcore_identities(c) -> ProbeReading:
    return _sample(c.list_workload_identities(maxResults=1).get("workloadIdentities", []), "workload identities")


def _p_agentcore_registry(c) -> ProbeReading:
    # ListRegistryRecords requires a registryId, so it cannot be an account-scoped
    # reachability check. ListRegistries takes no required parameter and is the
    # correct entry point.
    return _sample(c.list_registries(maxResults=1).get("registries", []), "registries")


def _p_agentcore_metrics(c) -> ProbeReading:
    # Namespace is hyphenated. "AWS/BedrockAgentCore" silently returns zero
    # metrics, which would have rendered a working integration as empty.
    m = c.list_metrics(Namespace="AWS/Bedrock-AgentCore").get("Metrics", [])
    return _sample(m, "runtime metrics")


def _p_verified_permissions(c) -> ProbeReading:
    return _sample(c.list_policy_stores(maxResults=1).get("policyStores", []), "policy stores")


# --- Amazon SageMaker -----------------------------------------------------

def _p_sagemaker_registry(c) -> ProbeReading:
    # ModelPackageType="Both" IS LOAD-BEARING. Measured 2026-11-18 against a real
    # registry: the call WITHOUT it returns 0, and with "Versioned" returns 1.
    #
    # The API's default is Unversioned -- packages created standalone, outside any group.
    # But a SageMaker MODEL REGISTRY consists of VERSIONED packages inside model package
    # groups; that is what a registry is. So the defaulted call reports "0 model packages"
    # for an account whose registry is fully populated, and the tile reads
    # `connected_empty` -- "reachable, 0 model packages" -- which is a confident false
    # negative that an operator has no reason to doubt.
    #
    # Found by creating one and watching the tile stay empty: the fix was aimed one level
    # too high twice over (first a model package GROUP, which holds no packages of its
    # own, then a versioned package the default filter could not see).
    return _sample(
        c.list_model_packages(MaxResults=1, ModelPackageType="Both").get(
            "ModelPackageSummaryList", []),
        "model packages",
    )


def _p_sagemaker_cards(c) -> ProbeReading:
    return _sample(c.list_model_cards(MaxResults=1).get("ModelCardSummaries", []), "model cards")


def _p_sagemaker_endpoints(c) -> ProbeReading:
    return _sample(c.list_endpoints(MaxResults=1).get("Endpoints", []), "endpoints")


def _p_sagemaker_monitor(c) -> ProbeReading:
    return _sample(c.list_monitoring_schedules(MaxResults=1).get("MonitoringScheduleSummaries", []), "monitoring schedules")


# --- Security services ----------------------------------------------------

def _p_securityhub(c) -> ProbeReading:
    return _sample(c.get_findings(MaxResults=1).get("Findings", []), "findings")


def _p_guardduty(c) -> ProbeReading:
    """Detector existence is NOT findings-read coverage, so measure both.

    This probe used to call `guardduty:ListDetectors` and stop. A detector
    existing proves GuardDuty is switched on in this region; it proves nothing
    about the read this tile actually stands behind, which is FINDINGS -
    `govern_security_service._guardduty` pages `guardduty:ListFindings` and
    `GetFindings` under the role's `GuardDutyFindingsRead` statement. So the tile
    went CONNECTED on an existence check and the findings read was INFERRED from
    it: a reasoned verdict rendered as a measured one, and the exact shape the
    doctrine forbids (existence is not coverage).

    `GuardDutyFindingsRead` is also the one grant in the Govern role that
    `iam:SimulateCustomPolicy` cannot settle - it returns implicitDeny for a
    detector ARN with `Resource: "*"`, with a region wildcard, and pinned to the
    probe's own region, while the same action with no ResourceArns returns
    allowed (reproduced 2026-10-23, see infrastructure/iam/ava-govern-required-
    actions.md). The simulator says nothing in any configuration, so the only
    instrument that can measure this is the call itself.

    The second call is therefore made for real and its failure is NOT caught: a
    denial propagates to `_classify_exception`, which maps DENIAL_CODES to
    access_denied with a `grant-iam` remediation. A detector that is visible
    while its findings are unreadable now reads as denied instead of green.

    Deliberately reads no key off the ListFindings response. Proving the call is
    authorized is the whole point; a page length is not a total (see
    `ProbeReading`), so there is no honest count to publish here and claiming one
    would re-introduce the fabrication this change removes. `guardduty:ListFindings`
    is already derived for the IAM gate by pass B over `govern_security_service`,
    so leaving the spec's parsed action as ListDetectors loses no coverage there.
    """
    detectors = c.list_detectors(MaxResults=1).get("DetectorIds", [])
    if not detectors:
        # Must return before ListFindings, which requires a DetectorId. The spec's
        # zero_means_not_enabled turns this into not_enabled rather than a clean estate.
        return ProbeReading(found=False, unit="detectors")
    c.list_findings(DetectorId=detectors[0], MaxResults=1)
    return ProbeReading(
        found=True, unit="detectors",
        detail="guardduty:ListFindings authorized (measured, not inferred)",
    )


def _p_inspector(c) -> ProbeReading:
    # batch_get_account_status with no accountIds returns the caller's own status,
    # which distinguishes ENABLED from DISABLED without an AccessDenied guess.
    accounts = c.batch_get_account_status().get("accounts", [])
    enabled = [a for a in accounts if a.get("state", {}).get("status") == "ENABLED"]
    if accounts and not enabled:
        raise ProbeNotEnabled("Inspector is not enabled for this account")
    return ProbeReading(found=bool(enabled), unit="enabled accounts")


def _p_macie(c) -> ProbeReading:
    status = c.get_macie_session().get("status")
    if status != "ENABLED":
        raise ProbeNotEnabled(f"Macie session status is {status or 'unknown'}")
    return ProbeReading(found=True, unit="session")


def _p_access_analyzer(c) -> ProbeReading:
    return _sample(c.list_analyzers(maxResults=1).get("analyzers", []), "analyzers")


def _p_detective(c) -> ProbeReading:
    return _sample(c.list_graphs(MaxResults=1).get("GraphList", []), "behavior graphs")


# --- Observability --------------------------------------------------------

def _p_cloudwatch_metrics(c) -> ProbeReading:
    # Unfiltered ListMetrics answers "can we read CloudWatch metrics at all",
    # which is a different question from the AWS/Bedrock-scoped probe above.
    return _sample(c.list_metrics().get("Metrics", []), "metrics")


def _p_cloudwatch_logs(c) -> ProbeReading:
    return _sample(c.describe_log_groups(limit=1).get("logGroups", []), "log groups")


def _p_cloudtrail(c) -> ProbeReading:
    return _sample(c.lookup_events(MaxResults=1).get("Events", []), "events")


def _p_xray(c) -> ProbeReading:
    now = _now()
    summaries = c.get_trace_summaries(
        StartTime=now - timedelta(minutes=15), EndTime=now
    ).get("TraceSummaries", [])
    return ProbeReading(
        found=bool(summaries), unit="traces",
        detail="15-minute window" if not summaries else None,
    )


def _p_cloudtrail_lake(c) -> ProbeReading:
    return _sample(c.list_event_data_stores(MaxResults=1).get("EventDataStores", []), "event data stores")


def _p_aws_health(c) -> ProbeReading:
    # aggregateField is lower-case on this API, and there is no MaxResults.
    aggs = c.describe_event_aggregates(aggregateField="eventTypeCategory").get("eventAggregates", [])
    return ProbeReading(found=bool(aggs), exact_count=len(aggs), unit="event categories")


def _p_service_quotas(c) -> ProbeReading:
    return _sample(c.list_service_quotas(ServiceCode="bedrock", MaxResults=1).get("Quotas", []), "Bedrock quotas")


# --- Compliance & Config --------------------------------------------------

def _p_config(c) -> ProbeReading:
    recorders = c.describe_configuration_recorders().get("ConfigurationRecorders", [])
    if not recorders:
        raise ProbeNotEnabled("AWS Config has no configuration recorder in this region")
    return ProbeReading(found=True, exact_count=len(recorders), unit="configuration recorders")


def _p_config_rules(c) -> ProbeReading:
    # DescribeConfigRules has no Limit parameter; page one is the whole set on
    # accounts under the pagination threshold, so exact_count stays unset.
    rules = c.describe_config_rules().get("ConfigRules", [])
    return _sample(rules, "config rules")


def _p_config_conformance_packs(c) -> ProbeReading:
    """Can AVA read AWS Config CONFORMANCE PACKS - not ISO 42001 conformance records.

    `Limit=1` makes this a REACHABILITY probe and not a count, which is why
    `exact_count` stays unset even though zero is the honest answer on this account.
    A page length is not a total; the real count comes from
    `govern_config_conformance_packs_service`, which pages.

    `zero_means_not_enabled` is deliberately NOT set. Zero conformance packs is a
    perfectly normal state for an account with AWS Config fully enabled - the sibling
    `config` probe measures enablement by the configuration RECORDER - so demoting this
    tile to not_enabled would send an operator to switch on a service that is already on.
    Measured on the demo account 2026-11-30: 1 recorder recording, 160 Config rules, and
    0 conformance packs. `connected_empty` is the correct reading.
    """
    packs = c.describe_conformance_packs(Limit=1).get("ConformancePackDetails", [])
    return _sample(packs, "conformance packs")


def _p_securityhub_standards(c) -> ProbeReading:
    """Can AVA read Security Hub CSPM enabled STANDARDS - the control-posture population.

    A DIFFERENT READ FROM THE `securityhub` TILE, which calls `GetFindings`. Findings and
    standards fail independently: `GetFindings` answers on an account with zero standards
    enabled (it returns findings from GuardDuty, Inspector and the other integrations),
    and the grant for one does not imply the grant for the other. So a green findings tile
    says nothing about whether the control-level posture surface can be measured, which is
    exactly the "existence is not coverage" shape `_p_guardduty` records.

    `MaxResults=1` is a reachability sample, so `exact_count` stays unset.

    `zero_means_not_enabled` is NOT set, because zero enabled standards does not mean
    Security Hub is off - the hub can be enabled with no standard subscribed, which is how
    the demo account read until 2026-11-30. That distinction is the whole point of the
    surface this probe stands behind.
    """
    subs = c.get_enabled_standards(MaxResults=1).get("StandardsSubscriptions", [])
    return _sample(subs, "enabled standards")


def _p_resource_tags(c) -> ProbeReading:
    return _sample(c.get_resources(ResourcesPerPage=1).get("ResourceTagMappingList", []), "tagged resources")


def _p_security_lake(c) -> ProbeReading:
    region = _resolve_region(REGION_GOVERN)
    return _sample(c.list_data_lakes(regions=[region]).get("dataLakes", []), "data lakes")


def _p_trusted_advisor(c) -> ProbeReading:
    checks = c.describe_trusted_advisor_checks(language="en").get("checks", [])
    return ProbeReading(found=bool(checks), exact_count=len(checks), unit="checks")


# --- Cost management (the four `ce` probes are billed) --------------------

def _p_cost_explorer(c) -> ProbeReading:
    r = c.get_cost_and_usage(
        TimePeriod={"Start": _day(-2), "End": _day(0)},
        Granularity="DAILY",
        Metrics=["UnblendedCost"],
    ).get("ResultsByTime", [])
    return ProbeReading(found=bool(r), exact_count=len(r), unit="daily periods")


def _p_cost_resources(c) -> ProbeReading:
    # GetCostAndUsageWithResources rejects any query without RESOURCE_ID in the
    # Filter or GroupBy, and only supports the trailing 14 days.
    r = c.get_cost_and_usage_with_resources(
        TimePeriod={"Start": _day(-2), "End": _day(-1)},
        Granularity="DAILY",
        Metrics=["UnblendedCost"],
        Filter={"Dimensions": {"Key": "SERVICE", "Values": ["Amazon Bedrock"]}},
        GroupBy=[{"Type": "DIMENSION", "Key": "RESOURCE_ID"}],
    ).get("ResultsByTime", [])
    return ProbeReading(found=bool(r), unit="resource-level periods")


def _p_cost_forecast(c) -> ProbeReading:
    # Raises DataUnavailableException when the account lacks enough history,
    # which _classify maps to not_enabled rather than a red error.
    total = c.get_cost_forecast(
        TimePeriod={"Start": _day(1), "End": _day(30)},
        Metric="UNBLENDED_COST",
        Granularity="MONTHLY",
    ).get("Total")
    return ProbeReading(found=bool(total), unit="forecast")


def _p_cost_anomalies(c) -> ProbeReading:
    a = c.get_anomalies(
        DateInterval={"StartDate": _day(-30), "EndDate": _day(0)}
    ).get("Anomalies", [])
    return _sample(a, "anomalies")


def _p_budgets(c) -> ProbeReading:
    return _sample(
        c.describe_budgets(AccountId=_caller_account(), MaxResults=1).get("Budgets", []),
        "budgets",
    )


def _p_compute_optimizer(c) -> ProbeReading:
    status = c.get_enrollment_status().get("status")
    if status != "Active":
        raise ProbeNotEnabled(f"Compute Optimizer enrollment status is {status or 'unknown'}")
    return ProbeReading(found=True, unit="enrollment")


# --- AVA control-plane stores --------------------------------------------
#
# These probe DynamoDB directly rather than calling the AVA service methods,
# because those methods catch ResourceNotFoundException and return an empty
# list. Measured: all four of /api/v1/deployments, /prioritization,
# /business-cases and /service-approval/runs return HTTP 200 `[]` against a
# table that does not exist in the configured region. Probing the service would
# report a missing table as "reachable, no records".

def _ddb_probe(table_attr: str, unit: str) -> Callable[[object], ProbeReading]:
    def probe(c) -> ProbeReading:
        table = getattr(settings, table_attr, "") or ""
        if not table:
            raise ProbeUnsupported(f"{table_attr} is not configured")
        # Select=COUNT with Limit=1 costs a single eventually-consistent read and
        # answers found/empty without pulling any item content. describe_table's
        # ItemCount is not usable here: it is refreshed roughly every six hours.
        try:
            resp = c.scan(TableName=table, Limit=1, Select="COUNT")
        except ClientError as exc:
            # Re-raise, not swallow: only the message is rewritten, so the error
            # code still drives classification. DynamoDB's bare "Requested
            # resource not found" gives an operator nothing to act on; naming the
            # table and region does, and this is the failure mode that actually
            # occurs (these tables are missing from the configured region).
            if _err_code(exc) == "ResourceNotFoundException":
                exc.response["Error"]["Message"] = (
                    f"DynamoDB table '{table}' does not exist in {c.meta.region_name}"
                )
            raise
        return ProbeReading(found=resp.get("Count", 0) > 0, unit=unit)

    return probe


# --- Resilience & assurance ----------------------------------------------
#
# Every operation name and result key below was read out of the installed botocore
# service model (1.43.38) and then executed against the live account on
# 2026-10-23. test_govern_data_source_probe_keys.py re-derives the same check from
# the `api` strings, so a typo fails the gate instead of publishing a zero.
#
# Three of these are NOT zero on this account, which is why each is its own row
# rather than one "resilience" tile: 0 Well-Architected workloads next to 16
# available lenses, and 0 Resilience Hub apps next to 1 policy carrying four
# RTO/RPO pairs, are the findings. A merged tile would average them away.


def _p_wellarchitected_workloads(c) -> ProbeReading:
    # ListWorkloads is paginated, so page one is not a guaranteed total — but a page
    # shorter than MaxResults with no NextToken IS the whole set, which is the common
    # case and the one this account is in. exact_count is only claimed in that case.
    resp = c.list_workloads(MaxResults=50)
    workloads = resp.get("WorkloadSummaries", [])
    exact = None if resp.get("NextToken") else len(workloads)
    return ProbeReading(
        found=bool(workloads), exact_count=exact, unit="workloads",
        detail=None if workloads else "no AWS-attested Well-Architected review exists",
    )


def _p_wellarchitected_lenses(c) -> ProbeReading:
    resp = c.list_lenses(MaxResults=50)
    lenses = resp.get("LensSummaries", [])
    exact = None if resp.get("NextToken") else len(lenses)
    # Identified by ARN suffix, not by LensAlias: only 4 of the 16 official lenses on
    # this account populate LensAlias at all, so an alias match reports the Generative
    # AI Lens absent while it sits in the catalog.
    genai = any((l.get("LensArn") or "").endswith(":lens/genai") for l in lenses)
    return ProbeReading(
        found=bool(lenses), exact_count=exact, unit="lenses available",
        detail="includes the official Generative AI Lens" if genai else None,
    )


def _p_resiliencehub_apps(c) -> ProbeReading:
    return _sample(c.list_apps(maxResults=50).get("appSummaries", []), "applications")


def _p_resiliencehub_policies(c) -> ProbeReading:
    # THE RTO/RPO SOURCE. A continuity audit found zero hits for either term anywhere
    # in this codebase; `continuity_evidence` in govern_models_service.py is right that
    # no BEDROCK API publishes one, and this is not Bedrock. Measured live: 1 policy
    # carrying four pairs (Region RTO 14400s / RPO 3600s, AZ RTO 600s, Hardware 1800s,
    # Software 3600s).
    #
    # This probe COUNTS ONLY and deliberately does not reach in for the RTO values,
    # even though an earlier draft did and the numbers are real. `rtoInSecs` sits five
    # shapes deep (resiliencyPolicies -> ResiliencyPolicy -> policy -> FailurePolicy ->
    # rtoInSecs) and test_govern_data_source_probe_keys.py bounds its shape walk at
    # four levels, so a key that deep cannot be pinned against the service model - and
    # an unpinnable key in THIS file is precisely the thing that published "0 policy
    # engines" for an account holding one. The values belong to the resilience-assurance
    # read, where the model shape is explicit.
    #
    # `detail` NAMES THE UI PANEL, NOT THE API PATH. It used to read "on
    # /govern/posture/resilience-assurance", which is an /api/v1 path and NOT a frontend
    # route - App.tsx has no /govern/posture/* route at all. This string renders verbatim in
    # DataSourceIndicator, so it was directing a reader to a page that does not exist. The
    # values are now rendered by ResilienceAssurancePanel on the Govern landing page.
    resp = c.list_resiliency_policies(maxResults=50)
    policies = resp.get("resiliencyPolicies", [])
    exact = None if resp.get("nextToken") else len(policies)
    return ProbeReading(
        found=bool(policies), exact_count=exact, unit="resiliency policies",
        detail="RTO/RPO targets in the Resilience & Assurance panel" if policies else None,
    )


def _p_fis_templates(c) -> ProbeReading:
    # A TEMPLATE is a plan, not a drill. The experiment count lives on the assurance
    # endpoint; conflating the two here would let "fault injection is configured" read
    # as "fault injection was exercised".
    resp = c.list_experiment_templates(maxResults=50)
    templates = resp.get("experimentTemplates", [])
    exact = None if resp.get("nextToken") else len(templates)
    return ProbeReading(
        found=bool(templates), exact_count=exact, unit="experiment templates",
        detail=None if templates else "no resilience drill has ever been planned",
    )


def _p_wafv2_regional(c) -> ProbeReading:
    # Scope is REQUIRED on ListWebACLs and the two scopes are separate namespaces, so a
    # single probe cannot cover both. REGIONAL covers ALB / API Gateway / AppSync /
    # Cognito in the governed region.
    #
    # NextMarker IS NOT A TRUNCATION SIGNAL. Measured live: a scope holding exactly one
    # web ACL returns that ACL AND a NextMarker, and following the marker yields an
    # empty page. So exact_count is claimed from the page length rather than withheld
    # on the marker's presence - the opposite of the SCP walk's resume_token rule, for
    # an API that behaves the opposite way.
    acls = c.list_web_acls(Scope="REGIONAL", Limit=100).get("WebACLs", [])
    return ProbeReading(
        found=bool(acls), exact_count=len(acls), unit="REGIONAL web ACLs",
        detail=None if acls else "the WAF half of the QoS/DDoS control has nothing to evidence",
    )


def _p_wafv2_cloudfront(c) -> ProbeReading:
    # CLOUDFRONT scope is resolvable ONLY in us-east-1 - hence REGION_GLOBAL on the
    # spec, not REGION_GOVERN. Measured live: 0 REGIONAL but 1 CLOUDFRONT ACL carrying
    # 7 managed rule groups, so a REGIONAL-only probe would have reported this estate
    # as having no WAF at all.
    acls = c.list_web_acls(Scope="CLOUDFRONT", Limit=100).get("WebACLs", [])
    return ProbeReading(
        found=bool(acls), exact_count=len(acls), unit="CLOUDFRONT web ACLs",
        # Names the UI panel, not the API path - see _p_resiliencehub_policies.
        detail="rule counts and association in the Resilience & Assurance panel" if acls else None,
    )


def _p_artifact_reports(c) -> ProbeReading:
    # LISTING is a plain read. CAPTURE is not: GetReport requires a termToken that only
    # GetTermForReport issues, and that call returns the terms being agreed to. So this
    # probe proves the evidence catalog is enumerable, never that any report was taken.
    resp = c.list_reports(maxResults=50)
    reports = resp.get("reports", [])
    exact = None if resp.get("nextToken") else len(reports)
    return ProbeReading(
        found=bool(reports), exact_count=exact, unit="compliance reports",
        detail="page one; download needs a terms acceptance" if resp.get("nextToken") else None,
    )


# --- AI service census (fan-out) -----------------------------------------


def _p_ai_service_census(_c) -> ProbeReading:
    """One tile for the whole census rather than ten.

    Delegates to GovernAiServiceCensusService, which is TTL-cached for 15 minutes, so
    this row normally costs nothing and at worst costs one census. `ttl` on the spec
    matches that TTL so the probe cannot drive the census more often than the census
    caches. The client handed in is IGNORED - the service builds its own, per service -
    and is named `_c` to say so.

    Ten rows here instead of one would be the wrong trade: run_all_probes is pinned at
    max_workers=3 because this fan-out STARVES THE ASYNCIO EVENT LOOP (measured: /ping
    from 24ms to over 8s), and the census answers a single question.

    subcalls_reached/subcalls_total make the tile go DEGRADED when some services
    answered and some did not, which is the one state a boolean cannot express.
    """
    from services.govern_ai_service_census_service import GovernAiServiceCensusService

    census = GovernAiServiceCensusService().get_ai_service_census()
    if census.services_measured == 0:
        raise ProbeUnsupported(
            "no AI-service list call answered; see the Resilience & Assurance panel"
        )
    # "reads", NOT "services". `services_measured`/`services_total` are 13/13 on this
    # account, but there are TEN services behind those thirteen numbers - comprehend,
    # rekognition and forecast each contribute two list operations. The field names say
    # "services" and count READS, so rendering them as "13/13 services measured" overstated
    # the breadth of the census by three services. The denominator is right; only the noun
    # was wrong, and this string renders verbatim in DataSourceIndicator.
    #
    # The field names themselves are GovernAiServiceCensusService's and are not changed here;
    # the same mismatch is visible in that service's own `establishes` text, which says
    # "13 of the 13 measured services" and then lists ten names.
    return ProbeReading(
        found=bool(census.resources_found),
        exact_count=census.resources_found,
        unit="AI resources outside Bedrock",
        detail=(
            f"{census.services_measured}/{census.services_total} list reads answered"
            + ("; estate is measurably Bedrock-only in this region"
               if census.bedrock_only_supportable else "")
        ),
        subcalls_reached=census.services_measured,
        subcalls_total=census.services_total,
    )


# --- Data governance & org controls ---------------------------------------


def _p_datazone_domains(c) -> ProbeReading:
    # zero_means_not_enabled is deliberately NOT set. DataZone has no enable/disable
    # API - a domain IS the root container - so 0 domains is "not in use", which
    # `connected_empty` already renders honestly as "reachable, 0 domains". Claiming
    # not_enabled would assert a switch that does not exist.
    return _sample(c.list_domains(maxResults=25).get("items", []), "domains")


def _p_cleanrooms_collaborations(c) -> ProbeReading:
    return _sample(
        c.list_collaborations(maxResults=25).get("collaborationList", []), "collaborations"
    )


def _p_fms_policies(c) -> ProbeReading:
    # Measured live: AccessDeniedException "No default admin could be found for account
    # <account> in Region us-east-1". That is an ENABLEMENT gap wearing a denial's error
    # code, and `_NOT_ENABLED_HINTS` now carries "no default admin" so it classifies as
    # not_enabled with an enable-service remediation instead of sending someone to fix
    # an IAM policy that is fine.
    return _sample(c.list_policies(MaxResults=50).get("PolicyList", []), "firewall policies")


def _p_controltower_landing_zones(c) -> ProbeReading:
    # maxResults MUST BE 1. The botocore model declares min=1 AND max=1, and botocore
    # does not enforce integer ranges client-side, so maxResults=5 sails through and the
    # service answers BadRequestException "Invalid request body" - which is in
    # NOT_ENABLED_CODES, so OUR OWN PARAMETER BUG would have been published as the
    # finding "AWS Control Tower is not enabled". With maxResults=1 the real answer is 0
    # landing zones, independently confirmed by ListEnabledControls raising "you must
    # create a landing zone first".
    #
    # zero_means_not_enabled IS set here, unlike the rows above: without a landing zone
    # Control Tower genuinely is not set up, and the confirming API says so outright.
    return _sample(c.list_landing_zones(maxResults=1).get("landingZones", []), "landing zones")


# --------------------------------------------------------------------------
# The registry
# --------------------------------------------------------------------------

PROBE_SPECS: tuple[ProbeSpec, ...] = (
    # --- Amazon Bedrock (9) ---
    ProbeSpec("bedrock-models", "bedrock", "Foundation Models", "bedrock:ListFoundationModels",
              "bedrock", REGION_GOVERN, _p_bedrock_models),
    ProbeSpec("bedrock-runtime", "bedrock", "Runtime Metrics", "cloudwatch:ListMetrics (AWS/Bedrock)",
              "cloudwatch", REGION_GOVERN, _p_bedrock_runtime),
    ProbeSpec("bedrock-guardrails", "bedrock", "Guardrails", "bedrock:ListGuardrails",
              "bedrock", REGION_GOVERN, _p_bedrock_guardrails),
    ProbeSpec("bedrock-evals", "bedrock", "Model Evaluations", "bedrock:ListEvaluationJobs",
              "bedrock", REGION_GOVERN, _p_bedrock_evals),
    ProbeSpec("bedrock-kbs", "bedrock", "Knowledge Bases", "bedrock-agent:ListKnowledgeBases",
              "bedrock-agent", REGION_GOVERN, _p_bedrock_kbs),
    ProbeSpec("bedrock-agents", "bedrock", "Bedrock Agents", "bedrock-agent:ListAgents",
              "bedrock-agent", REGION_GOVERN, _p_bedrock_agents,
              closed_to_new_accounts=(
                  "AWS has closed Bedrock Agents to accounts without prior usage "
                  "(Maintenance Mode), so zero here is permanent, not unconfigured. "
                  "AgentCore is the successor")),
    ProbeSpec("bedrock-flows", "bedrock", "Flows", "bedrock-agent:ListFlows",
              "bedrock-agent", REGION_GOVERN, _p_bedrock_flows),
    ProbeSpec("bedrock-prompts", "bedrock", "Managed Prompts", "bedrock-agent:ListPrompts",
              "bedrock-agent", REGION_GOVERN, _p_bedrock_prompts),
    ProbeSpec("bedrock-invocation-logs", "bedrock", "Invocation Logging",
              "bedrock:GetModelInvocationLoggingConfiguration",
              "bedrock", REGION_GOVERN, _p_bedrock_invocation_logs),

    # --- Bedrock AgentCore (8) ---
    ProbeSpec("agentcore-runtimes", "agentcore", "Agent Runtimes", "bedrock-agentcore:ListAgentRuntimes",
              "bedrock-agentcore-control", REGION_GOVERN, _p_agentcore_runtimes),
    ProbeSpec("agentcore-memory", "agentcore", "Memory Stores", "bedrock-agentcore:ListMemories",
              "bedrock-agentcore-control", REGION_GOVERN, _p_agentcore_memory),
    ProbeSpec("agentcore-gateways", "agentcore", "Gateways", "bedrock-agentcore:ListGateways",
              "bedrock-agentcore-control", REGION_GOVERN, _p_agentcore_gateways),
    ProbeSpec("agentcore-policies", "agentcore", "Policy Engines", "bedrock-agentcore:ListPolicyEngines",
              "bedrock-agentcore-control", REGION_GOVERN, _p_agentcore_policies),
    ProbeSpec("agentcore-identities", "agentcore", "Workload Identities",
              "bedrock-agentcore:ListWorkloadIdentities",
              "bedrock-agentcore-control", REGION_GOVERN, _p_agentcore_identities),
    ProbeSpec("agentcore-registry", "agentcore", "Agent Registry", "agent-registry:ListRegistries",
              "agent-registry-control", REGION_GOVERN, _p_agentcore_registry),
    ProbeSpec("agentcore-metrics", "agentcore", "Runtime Metrics",
              "cloudwatch:ListMetrics (AWS/Bedrock-AgentCore)",
              "cloudwatch", REGION_GOVERN, _p_agentcore_metrics),
    ProbeSpec("verified-permissions", "agentcore", "Verified Permissions",
              "verifiedpermissions:ListPolicyStores",
              "verifiedpermissions", REGION_GOVERN, _p_verified_permissions),

    # --- Amazon SageMaker (4) ---
    ProbeSpec("sagemaker-registry", "sagemaker", "Model Registry", "sagemaker:ListModelPackages",
              "sagemaker", REGION_GOVERN, _p_sagemaker_registry),
    ProbeSpec("sagemaker-cards", "sagemaker", "Model Cards", "sagemaker:ListModelCards",
              "sagemaker", REGION_GOVERN, _p_sagemaker_cards),
    ProbeSpec("sagemaker-endpoints", "sagemaker", "Endpoints", "sagemaker:ListEndpoints",
              "sagemaker", REGION_GOVERN, _p_sagemaker_endpoints),
    ProbeSpec("sagemaker-monitor", "sagemaker", "Model Monitor", "sagemaker:ListMonitoringSchedules",
              "sagemaker", REGION_GOVERN, _p_sagemaker_monitor,
              closed_to_new_accounts=(
                  "AWS has closed SageMaker Model Monitor to new customers "
                  "(CreateDataQualityJobDefinition is in maintenance mode), so a "
                  "schedule cannot be created here however the endpoint is configured")),

    # --- Security services (7) ---
    ProbeSpec("securityhub", "security", "Security Hub", "securityhub:GetFindings",
              "securityhub", REGION_GOVERN, _p_securityhub, read_timeout=20),
    # Separate from the tile above ON PURPOSE - see _p_securityhub_standards. GetFindings
    # answers on an account with zero standards enabled, so it cannot stand behind the
    # control-posture surface.
    ProbeSpec("securityhub-standards", "security", "Security Hub CSPM Standards",
              "securityhub:GetEnabledStandards",
              "securityhub", REGION_GOVERN, _p_securityhub_standards, read_timeout=20),
    # Two calls, not one - see _p_guardduty. The parsed action stays ListDetectors
    # (both gates read `^service:Operation`); the parenthetical is what the user is
    # shown, and it is the second call that makes this tile's verdict measured.
    ProbeSpec("guardduty", "security", "GuardDuty", "guardduty:ListDetectors (then ListFindings)",
              "guardduty", REGION_GOVERN, _p_guardduty, zero_means_not_enabled=True),
    ProbeSpec("inspector", "security", "Inspector", "inspector2:BatchGetAccountStatus",
              "inspector2", REGION_GOVERN, _p_inspector),
    ProbeSpec("macie", "security", "Macie", "macie2:GetMacieSession",
              "macie2", REGION_GOVERN, _p_macie),
    ProbeSpec("access-analyzer", "security", "IAM Access Analyzer", "access-analyzer:ListAnalyzers",
              "accessanalyzer", REGION_GOVERN, _p_access_analyzer, zero_means_not_enabled=True),
    ProbeSpec("detective", "security", "Detective", "detective:ListGraphs",
              "detective", REGION_GOVERN, _p_detective, zero_means_not_enabled=True),

    # --- Observability (7) ---
    ProbeSpec("cloudwatch-metrics", "observability", "CloudWatch Metrics", "cloudwatch:ListMetrics",
              "cloudwatch", REGION_GOVERN, _p_cloudwatch_metrics),
    ProbeSpec("cloudwatch-logs", "observability", "CloudWatch Logs", "logs:DescribeLogGroups",
              "logs", REGION_GOVERN, _p_cloudwatch_logs),
    ProbeSpec("cloudtrail", "observability", "CloudTrail", "cloudtrail:LookupEvents",
              "cloudtrail", REGION_GOVERN, _p_cloudtrail),
    ProbeSpec("xray", "observability", "X-Ray", "xray:GetTraceSummaries",
              "xray", REGION_GOVERN, _p_xray),
    ProbeSpec("cloudtrail-lake", "observability", "CloudTrail Lake", "cloudtrail:ListEventDataStores",
              "cloudtrail", REGION_GOVERN, _p_cloudtrail_lake,
              closed_to_new_accounts=(
                  "AWS is no longer accepting new CloudTrail Lake customers, so an event "
                  "data store cannot be created in this account; existing customers are "
                  "unaffected")),
    ProbeSpec("aws-health", "observability", "AWS Health", "health:DescribeEventAggregates",
              "health", REGION_GLOBAL, _p_aws_health),
    ProbeSpec("service-quotas-ai", "observability", "AI Capacity Quotas",
              "servicequotas:ListServiceQuotas",
              "service-quotas", REGION_GOVERN, _p_service_quotas),

    # --- Compliance & Config (6) ---
    ProbeSpec("config", "compliance", "AWS Config", "config:DescribeConfigurationRecorders",
              "config", REGION_GOVERN, _p_config),
    ProbeSpec("config-rules", "compliance", "Config Rule Details", "config:DescribeConfigRules",
              "config", REGION_GOVERN, _p_config_rules),
    ProbeSpec("config-conformance-packs", "compliance", "Config Conformance Packs",
              "config:DescribeConformancePacks",
              "config", REGION_GOVERN, _p_config_conformance_packs),
    ProbeSpec("resource-tags", "compliance", "Resource Groups Tagging", "tag:GetResources",
              "resourcegroupstaggingapi", REGION_GOVERN, _p_resource_tags),
    ProbeSpec("security-lake", "compliance", "Security Lake", "securitylake:ListDataLakes",
              "securitylake", REGION_GOVERN, _p_security_lake),
    ProbeSpec("trusted-advisor", "compliance", "Trusted Advisor",
              "support:DescribeTrustedAdvisorChecks",
              "support", REGION_GLOBAL, _p_trusted_advisor, read_timeout=20),

    # --- Cost management (6; the four `ce` probes cost $0.01 per call) ---
    ProbeSpec("cost-explorer", "cost", "Cost Explorer", "ce:GetCostAndUsage",
              "ce", REGION_GLOBAL, _p_cost_explorer,
              billed_usd=0.01, ttl=_BILLED_TTL, read_timeout=20),
    ProbeSpec("cost-resources", "cost", "Resource-Level Cost", "ce:GetCostAndUsageWithResources",
              "ce", REGION_GLOBAL, _p_cost_resources,
              billed_usd=0.01, ttl=_BILLED_TTL, read_timeout=20),
    ProbeSpec("cost-forecast", "cost", "Cost Forecast", "ce:GetCostForecast",
              "ce", REGION_GLOBAL, _p_cost_forecast,
              billed_usd=0.01, ttl=_BILLED_TTL, read_timeout=20),
    ProbeSpec("cost-anomalies", "cost", "Cost Anomalies", "ce:GetAnomalies",
              "ce", REGION_GLOBAL, _p_cost_anomalies,
              billed_usd=0.01, ttl=_BILLED_TTL, read_timeout=20),
    ProbeSpec("budgets", "cost", "Budgets", "budgets:DescribeBudgets",
              "budgets", REGION_GLOBAL, _p_budgets),
    ProbeSpec("compute-optimizer", "cost", "Compute Optimizer", "compute-optimizer:GetEnrollmentStatus",
              "compute-optimizer", REGION_GOVERN, _p_compute_optimizer),

    # --- AVA control plane (5) ---
    ProbeSpec("ava-deployments", "ava", "Deployments", "dynamodb:Scan (deployments)",
              "dynamodb", REGION_CONTROL, _ddb_probe("DEPLOYMENTS_TABLE_NAME", "deployments"),
              table_key="DEPLOYMENTS"),
    ProbeSpec("ava-usecases", "ava", "Use Cases", "dynamodb:Scan (prioritization)",
              "dynamodb", REGION_CONTROL, _ddb_probe("PRIORITIZATION_TABLE_NAME", "use cases"),
              table_key="PRIORITIZATION"),
    ProbeSpec("ava-businesscases", "ava", "Business Cases", "dynamodb:Scan (business-cases)",
              "dynamodb", REGION_CONTROL, _ddb_probe("BUSINESS_CASES_TABLE_NAME", "business cases"),
              table_key="BUSINESS_CASES"),
    ProbeSpec("ava-approvals", "ava", "Service Approvals", "dynamodb:Scan (service-approval)",
              "dynamodb", REGION_CONTROL, _ddb_probe("SERVICE_APPROVAL_TABLE_NAME", "approval runs"),
              table_key="SERVICE_APPROVAL"),
    ProbeSpec("ava-guardrails", "ava", "Guardrail Configs", "dynamodb:Scan (guardrails)",
              "dynamodb", REGION_CONTROL, _ddb_probe("GUARDRAILS_TABLE_NAME", "guardrail templates"),
              table_key="GUARDRAILS"),

    # --- Resilience & assurance (8) ---
    #
    # Measured cost of adding these: 8 free calls at 0.9-1.4s each. At max_workers=3
    # that is roughly +3s on a COLD run of this endpoint, against the 58.9s a cold
    # 50-probe run measured on 2026-10-22. None carries a 20s read timeout, unlike
    # securityhub and trusted-advisor.
    ProbeSpec("wellarchitected-workloads", "resilience", "Well-Architected Workloads",
              "wellarchitected:ListWorkloads",
              "wellarchitected", REGION_GOVERN, _p_wellarchitected_workloads),
    ProbeSpec("wellarchitected-lenses", "resilience", "Well-Architected Lenses",
              "wellarchitected:ListLenses",
              "wellarchitected", REGION_GOVERN, _p_wellarchitected_lenses),
    ProbeSpec("resiliencehub-apps", "resilience", "Resilience Hub Applications",
              "resiliencehub:ListApps",
              "resiliencehub", REGION_GOVERN, _p_resiliencehub_apps),
    ProbeSpec("resiliencehub-policies", "resilience", "Resiliency Policies (RTO/RPO)",
              "resiliencehub:ListResiliencyPolicies",
              "resiliencehub", REGION_GOVERN, _p_resiliencehub_policies),
    ProbeSpec("fis-templates", "resilience", "Fault Injection Simulator",
              "fis:ListExperimentTemplates",
              "fis", REGION_GOVERN, _p_fis_templates),
    ProbeSpec("wafv2-regional", "resilience", "WAF (REGIONAL scope)",
              "wafv2:ListWebACLs",
              "wafv2", REGION_GOVERN, _p_wafv2_regional),
    # REGION_GLOBAL, not REGION_GOVERN: CLOUDFRONT-scope web ACLs are resolvable only
    # in us-east-1. Pointing this at the governed region would fail wherever the
    # governed region is not us-east-1 and read as a broken integration.
    ProbeSpec("wafv2-cloudfront", "resilience", "WAF (CLOUDFRONT scope)",
              "wafv2:ListWebACLs",
              "wafv2", REGION_GLOBAL, _p_wafv2_cloudfront),
    ProbeSpec("artifact-reports", "resilience", "AWS Artifact Reports",
              "artifact:ListReports",
              "artifact", REGION_GOVERN, _p_artifact_reports),

    # --- AI estate census (1 tile, 10 services) ---
    #
    # `api` deliberately carries NO `service:Operation` pair, because this row is not
    # one operation. test_govern_data_source_probe_keys.py derives its expectations by
    # parsing that pattern, so a non-matching string removes this row from its
    # parametrisation rather than skipping it with a misleading reason. The thirteen
    # result keys underneath are pinned against botocore by
    # tests/test_govern_ai_census.py instead.
    #
    # ttl matches the census service's own 15-minute TTL so the tile can never drive
    # the fan-out more often than the fan-out caches. read_timeout is 30 because a cold
    # census is 13 sequential calls.
    ProbeSpec("ai-service-census", "resilience", "AI Service Census (non-Bedrock)",
              "10 AWS AI services, 13 list operations",
              "comprehend", REGION_GOVERN, _p_ai_service_census,
              read_timeout=30, ttl=900),

    # --- Data governance & org controls (4) ---
    ProbeSpec("datazone-domains", "compliance", "Amazon DataZone", "datazone:ListDomains",
              "datazone", REGION_GOVERN, _p_datazone_domains),
    ProbeSpec("cleanrooms-collaborations", "compliance", "AWS Clean Rooms",
              "cleanrooms:ListCollaborations",
              "cleanrooms", REGION_GOVERN, _p_cleanrooms_collaborations),
    ProbeSpec("fms-policies", "compliance", "Firewall Manager", "fms:ListPolicies",
              "fms", REGION_GOVERN, _p_fms_policies),
    ProbeSpec("controltower-landing-zones", "compliance", "AWS Control Tower",
              "controltower:ListLandingZones",
              "controltower", REGION_GOVERN, _p_controltower_landing_zones,
              zero_means_not_enabled=True),
)

SPECS_BY_ID: dict[str, ProbeSpec] = {s.source_id: s for s in PROBE_SPECS}


# --------------------------------------------------------------------------
# Classification
# --------------------------------------------------------------------------


def _err_code(exc: BaseException) -> str:
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        return response.get("Error", {}).get("Code", "") or ""
    return ""


def _err_message(exc: BaseException) -> str:
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        return response.get("Error", {}).get("Message", "") or str(exc)
    return str(exc)


def _classify_reading(spec: ProbeSpec, reading: ProbeReading) -> tuple[str, Optional[str]]:
    """Turn a successful reading into a status plus a human detail line."""
    if reading.subcalls_total is not None and reading.subcalls_reached is not None:
        reached, total = reading.subcalls_reached, reading.subcalls_total
        if 0 < reached < total:
            return STATUS_DEGRADED, f"{reached}/{total} sub-calls reached"

    if reading.found:
        if reading.exact_count is not None:
            detail = f"{reading.exact_count} {reading.unit or 'records'}"
        else:
            detail = f"{spec.api.split(':', 1)[0]} returned {reading.unit or 'records'}"
        if reading.detail:
            detail = f"{detail} · {reading.detail}"
        return STATUS_CONNECTED, detail

    # Zero records. For most sources this is the clean-estate case the user
    # explicitly wants shown as connected. For the handful where zero rows IS
    # the disablement signal, it is not_enabled instead.
    if spec.zero_means_not_enabled:
        return STATUS_NOT_ENABLED, f"reachable · no {reading.unit or 'records'} — service not enabled here"
    detail = f"reachable · 0 {reading.unit or 'records'}"
    if reading.detail:
        detail = f"{detail} · {reading.detail}"
    return STATUS_CONNECTED_EMPTY, detail


def _classify_exception(exc: BaseException) -> tuple[str, Optional[str], Optional[str], str]:
    """Map an exception to (status, error_code, error_message, remediation)."""
    if isinstance(exc, ProbeNotEnabled):
        return STATUS_NOT_ENABLED, None, sanitize_error(str(exc)), "enable-service"
    if isinstance(exc, ProbeUnsupported):
        return STATUS_NOT_PROBED, None, sanitize_error(str(exc)), "none"
    if isinstance(exc, (UnknownServiceError, DataNotFoundError)):
        # No botocore service model for this API in the installed version, so no
        # reachability signal can exist. Not an error in the account.
        return STATUS_NOT_PROBED, None, "No botocore service model for this API", "upgrade-botocore"
    if isinstance(exc, NoCredentialsError):
        return STATUS_ERROR, "NoCredentials", "No AWS credentials available", "configure-credentials"

    code = _err_code(exc)
    message = sanitize_error(_err_message(exc))
    if code in DENIAL_CODES:
        lowered = message.lower()
        if any(hint in lowered for hint in _NOT_ENABLED_HINTS):
            # Demotion only: access_denied -> not_enabled. Both are non-green, so
            # a wrong match changes the remediation hint, never the count.
            return STATUS_NOT_ENABLED, code, message, "enable-service"
        return STATUS_ACCESS_DENIED, code, message, "grant-iam"
    if code in NOT_ENABLED_CODES:
        return STATUS_NOT_ENABLED, code, message, "enable-service"
    if code in NOT_PROVISIONED_CODES:
        return STATUS_ERROR, code, message, "provision-resource"
    if code in RETRYABLE_CODES:
        return STATUS_ERROR, code, message, "retry"
    if isinstance(exc, BotoCoreError):
        return STATUS_ERROR, type(exc).__name__, message, "retry"
    return STATUS_ERROR, code or type(exc).__name__, message, "investigate"


# --------------------------------------------------------------------------
# Execution + cache
# --------------------------------------------------------------------------

_cache: dict[str, tuple[dict, float]] = {}
_cache_lock = threading.Lock()


def clear_probe_cache() -> int:
    """Drop every cached probe result. Returns how many were dropped."""
    with _cache_lock:
        count = len(_cache)
        _cache.clear()
    return count


def run_probe(spec: ProbeSpec) -> dict:
    """Execute one probe and return its result dict. Never raises."""
    region = _resolve_region(spec.region_kind, spec.table_key)
    started = time.time()
    billed = 0.0
    try:
        client = _client(spec.boto_service, region, spec.read_timeout)
        billed = spec.billed_usd
        reading = spec.call(client)
        status, detail = _classify_reading(spec, reading)
        error_code = error_message = None
        remediation = "none"
        found = reading.found
        exact_count = reading.exact_count
    except Exception as exc:  # noqa: BLE001 - classification is the whole point
        status, error_code, error_message, remediation = _classify_exception(exc)
        detail = None
        found = None
        exact_count = None
        if status in (STATUS_NOT_PROBED,):
            billed = 0.0
        logger.info(
            "data-source probe %s -> %s (%s)", spec.source_id, status, error_code or "n/a"
        )

    # A CLOSED SERVICE'S ZERO IS QUALIFIED AT THE POINT OF PUBLICATION, not left to the
    # reader. Appended to `detail` as well as carried as its own field: `detail` is what
    # DataSourceIndicator renders today, so a surface that has not been taught the new
    # field still shows the reason rather than a bare "reachable, 0".
    #
    # Only applied to a non-failing read. If the call itself broke, THAT is the finding
    # and a closure note would bury it.
    closed = spec.closed_to_new_accounts
    if closed and status in (STATUS_CONNECTED_EMPTY, STATUS_CONNECTED):
        detail = f"{detail} · {closed}" if detail else closed
        remediation = "service-closed"

    return {
        "source_id": spec.source_id,
        "group": spec.group,
        "label": spec.label,
        "status": status,
        "api": spec.api,
        "region": region,
        "detail": detail,
        # Empty string for every service still open, so a consumer can branch on
        # truthiness without a lookup table of closed service names.
        "closed_to_new_accounts": closed,
        "found": found,
        "exact_count": exact_count,
        "error_code": error_code,
        "error": error_message,
        "remediation": remediation,
        "latency_ms": int((time.time() - started) * 1000),
        "billed_usd": billed,
        "checked_at": time.time(),
        "from_cache": False,
        "cache_age_s": 0,
    }


def _cached_or_run(spec: ProbeSpec) -> dict:
    ttl = spec.ttl
    with _cache_lock:
        entry = _cache.get(spec.source_id)
    if entry is not None:
        result, stored_at = entry
        # A failure is held for at most a minute: a transient throttle must not
        # be pinned for the full TTL, and a fixed IAM grant should show up fast.
        effective_ttl = ttl if result["status"] in CONNECTED_STATUSES else min(ttl, _FAILURE_TTL)
        age = time.time() - stored_at
        if age < effective_ttl:
            # Copy before stamping. The cache holds this dict, so mutating it
            # would accrete `cache_age_s` onto the stored entry on every hit.
            return {**result, "from_cache": True, "cache_age_s": int(age), "billed_usd": 0.0}

    result = run_probe(spec)
    with _cache_lock:
        _cache[spec.source_id] = (result, time.time())
    return result


def run_all_probes(max_workers: int = 3) -> dict[str, dict]:
    """Run every registered probe, in parallel, honouring the per-source cache.

    MAX_WORKERS IS 3 ON PURPOSE - do not raise it back to 12.

    boto3 is synchronous, so each worker holds the GIL between socket waits. At 12
    workers this fan-out does not merely take a long time, it STARVES THE ASYNCIO EVENT
    LOOP: measured 2026-10-22, /ping went from 24ms to over 8 SECONDS for roughly 50
    seconds while /govern/data-sources/status ran, and a single 25-second visit to
    /govern/operations left /ping unusable for about 100 seconds. That is the mechanism
    behind the 502 storms where every Govern endpoint failed at once.

    More workers also buy less than they appear to. The probes share per-source caches
    (`_cached_or_run` above), and the same fan-out measured 58.9s when it ran FIRST
    against cold caches versus 2.3s when it ran LAST after the other reads had filled
    them - so ordering dominates parallelism here by an order of magnitude. The frontend
    warmer was reordered to call this endpoint last for that reason.

    3 keeps enough overlap to hide socket latency without monopolising the interpreter.
    The real fix is making the probes async or moving this fan-out off the request path
    entirely; until then, bounding it is what keeps the rest of the API answering.
    """
    from concurrent.futures import ThreadPoolExecutor

    results: dict[str, dict] = {}
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        for result in pool.map(_cached_or_run, PROBE_SPECS):
            results[result["source_id"]] = result
    return results


def summarize(results: dict[str, dict], catalog_total: Optional[int] = None) -> dict:
    """Build the honest summary counts.

    The denominator is the number of sources actually PROBED, never the size of
    the catalog. A source with no reachability signal is removed from both the
    numerator and the denominator and surfaced as its own `not_probed` count, so
    it is neither claimed as working nor counted as a failure.

    The numerator is `reachable`, and the per-status tallies live in a nested
    `by_status` map keyed by the exact status strings. Those two namespaces are
    kept apart deliberately: an earlier draft published a flat summary with a
    top-level `connected` holding the numerator (43) next to a `connected_empty`
    of 7, while only 36 rows actually carried `status == "connected"`. Any
    consumer that summed the two flat fields got 50 - the catalog size - and
    reproduced the "50/50 connected" overclaim this module exists to remove.
    Read the numerator from `reachable`; read row tallies from `by_status`.
    """
    by_status: dict[str, int] = {s: 0 for s in ALL_STATUSES}
    for r in results.values():
        by_status[r["status"]] = by_status.get(r["status"], 0) + 1

    not_probed = by_status.get(STATUS_NOT_PROBED, 0)
    probed = len(results) - not_probed
    reachable = sum(by_status.get(s, 0) for s in CONNECTED_STATUSES)

    checked = [r["checked_at"] - r.get("cache_age_s", 0) for r in results.values()]
    return {
        "reachable": reachable,
        "by_status": by_status,
        "not_probed": not_probed,
        "probed": probed,
        "total": catalog_total if catalog_total is not None else len(results),
        # Green only when every probed source is connected AND nothing is
        # unprobeable. Any weaker rule lets an unverified source read as verified.
        "all_connected": probed > 0 and reachable == probed and not_probed == 0,
        "verified_at": min(checked) if checked else None,
        "stale": any(
            r.get("from_cache") and r.get("cache_age_s", 0) > SPECS_BY_ID[sid].ttl / 2
            for sid, r in results.items()
            if sid in SPECS_BY_ID
        ),
        "billed_usd": round(sum(r.get("billed_usd") or 0.0 for r in results.values()), 4),
        "regions": {
            "govern": _resolve_region(REGION_GOVERN),
            "control": _resolve_region(REGION_CONTROL),
            "global": _GLOBAL_REGION,
        },
    }

"""Audit posture — measure the non-repudiation controls, then score AGENTSEC05 against them.

Read-through, like govern_cost_service: there is no table and no write path. Every
value this service publishes comes from a live AWS configuration read that an auditor
can re-run from a shell, which is the entire point of the surface. It answers "prove
you have observability controls" with evidence instead of assertions.

── THE ONE RULE THIS FILE EXISTS TO ENFORCE ────────────────────────────────────────

Three outcomes of an AWS read, and they are three different facts:

  1. the call answered, and the answer is "present"          -> met / partial
  2. the call answered, and the answer is "absent"           -> not_met
  3. the call did not answer (denied, errored, resource gone) -> cannot_determine

Collapsing 3 into 2 is the worst thing this code could do. "We looked and the control
is absent" is a finding an auditor can act on; "we were not allowed to look" is a
finding about AVA's IAM, not about the customer's controls. Publishing the second as
the first manufactures findings out of permission gaps, and publishing the first as
the second hides real ones. So every probe here is classified explicitly, a denial can
only ever produce `cannot_determine`, and `Probe.ok` is the single bit that separates
"measured" from "unmeasured".

── THE SUBTLE PART: AN EMPTY BODY IS AN ANSWER ─────────────────────────────────────

Two of these APIs answer "never configured" with an HTTP 200 and a COMPLETELY EMPTY
body, which at the CLI looks indistinguishable from a call that silently failed:

  * `logs get-data-protection-policy`  — empty body means the log group exists and has
    no data protection policy. A log group that does not exist instead raises
    ResourceNotFoundException. Those are outcome 2 and outcome 3 respectively, and the
    code below pulls them apart explicitly. In boto3 the empty body surfaces as a
    response dict carrying only ResponseMetadata — no `policyDocument` key.
  * `s3api get-bucket-versioning` — empty body means versioning was NEVER enabled. A
    bucket with versioning switched on and then suspended returns Status=Suspended, so
    absence of the key is a real, distinct observation and not a failure.

A third family does the opposite — it signals absence with an *exception* — and those
codes are allowlisted per call in `_S3_ABSENT_CODES`, because for those specific calls
the error IS the measurement:
  ObjectLockConfigurationNotFoundError, NoSuchLifecycleConfiguration,
  NoSuchBucketPolicy, ServerSideEncryptionConfigurationNotFoundError.

Any error code not in that allowlist, including every member of `_DENIED_CODES`, is
outcome 3.

── WHAT NEVER LEAVES THIS SERVICE ──────────────────────────────────────────────────

No prompt content, no completion content, no log event bodies — configuration and
counts only. That is also why BP01 step 6 ("record initiator attributes on every
artifact") is reported `not_measurable` rather than measured: verifying it means
reading log event bodies, and this surface does not do that.

Account IDs and ARNs are masked on the way out via core.security_utils, and the
response is scrubbed once more as a whole in `_scrubbed()` before it is returned. Both
belts are deliberate: the invocation-log bucket name embeds the account ID
(`bedrock-invocation-logs-<account>-<region>`), and AWS error *messages* embed it too
("...for owner '<account>' cannot be found"), which is why only error CODES are ever
placed in evidence, never messages.

Regions come from core.region_config, never from literals: tier 2 (`GOVERN_AWS_REGION`)
holds the Bedrock/AgentCore estate and its CloudWatch, tier 1 (`control_region`) holds
AVA's own audit tables, and `organizations` is tier 3 and account-pinned.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from core import region_config
from core.config import settings
from core.security_utils import mask_account_id, mask_arn_in_text
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_audit_posture import (
    AgentSec05ConformanceResponse,
    ConformanceClause,
    ConformanceStep,
    HopCoverage,
    NonRepudiationPostureResponse,
    PostureControl,
    PostureSummary,
)

logger = logging.getLogger(__name__)

# Configuration moves on the scale of change management, not of traffic, so a 5-minute
# TTL is generous. It is applied to the MEASUREMENT (the ~25 AWS reads), not to the two
# responses — both endpoints are shaped from the same cached measurement, which is also
# what guarantees they can never disagree with each other.
_POSTURE_TTL = 300

# Bedrock's default invocation log group. Only a FALLBACK: the real group name is read
# out of the live logging configuration, so a customer who delivers somewhere else is
# measured at their own destination rather than at ours.
_DEFAULT_INVOCATION_LOG_GROUP = "/aws/bedrock/model-invocations"

# The Application Signals / AgentCore span group. It has NO leading slash — AWS creates
# it as `aws/spans`, not `/aws/spans`, and a prefix query with the slash returns an
# empty list rather than an error, which reads as "no tracing" when tracing is on.
_SPAN_LOG_GROUP = "aws/spans"

# AgentCore log-group families, used as evidence for per-hop tracing coverage.
_AGENTCORE_LOG_PREFIXES = ("/aws/bedrock-agentcore", "/aws/vendedlogs/bedrock-agentcore")

# Error codes that mean "we were not allowed to look". These can ONLY ever produce
# cannot_determine. Expired/absent credentials land here too: an unauthenticated read
# proves nothing about the account's controls.
_DENIED_CODES = frozenset({
    "AccessDenied",
    "AccessDeniedException",
    "AuthorizationError",
    "AuthFailure",
    "UnauthorizedOperation",
    "UnrecognizedClientException",
    "InvalidClientTokenId",
    "ExpiredToken",
    "ExpiredTokenException",
    "InvalidAccessKeyId",
    "SignatureDoesNotMatch",
})

# Per-call allowlist: for THESE calls the exception IS the measurement of absence, so
# it is outcome 2 (not_met), not outcome 3. Scoped per call on purpose — a blanket
# "NoSuch* means absent" rule would eventually swallow a real failure.
_S3_ABSENT_CODES = frozenset({
    "ObjectLockConfigurationNotFoundError",
    "NoSuchLifecycleConfiguration",
    "NoSuchBucketPolicy",
    "ServerSideEncryptionConfigurationNotFoundError",
})

# `get_object_retention` on a version that carries no retention answers with this code.
# It is the per-VERSION analogue of _S3_ABSENT_CODES: the error IS the measurement
# "this version is not retained". Kept separate from that frozenset because it is a
# statement about one object version, not about a bucket subresource, and because
# every OTHER code on this call has to stay unmeasured — see _sample_object_retention.
_OBJECT_RETENTION_ABSENT_CODE = "NoSuchObjectLockConfiguration"

# Bounds on the Object Lock COVERAGE sample. GetObjectRetention is one call PER object
# VERSION, so this is an N+1 behind a posture page. Both bounds are needed and neither
# subsumes the other: the cap bounds a large bucket, the deadline bounds a slow one.
# Versions past either bound are counted UNMEASURED, never as unretained.
_OBJECT_LOCK_SAMPLE = 50
_OBJECT_LOCK_BUDGET_S = 6.0

# The Object Lock default retention period, in days, that NR-06's remediation recommends.
#
# 120 is MEASURED, not chosen. Bedrock's invocation-logging configuration fans one logical
# record out to two sinks: this S3 bucket, and the CloudWatch log group
# `/aws/bedrock/model-invocations`. That log group carries `retentionInDays: 120` (read
# live in us-east-1 on 2026-10-26). Any other number on the S3 side would give one record
# two different lifetimes, so the half that expired first would silently become the real
# retention of the pair while the longer half still read as compliant.
#
# Re-derive it, do not trust this constant, if the log group's retention ever changes:
#   aws logs describe-log-groups --log-group-name-prefix /aws/bedrock/model-invocations \
#     --region <the region holding the Bedrock logging configuration> \
#     --query 'logGroups[].{name:logGroupName,retentionInDays:retentionInDays}'
_DEFAULT_RETENTION_DAYS = 120


# ─────────────────────────────────────────────────────────────────────────────────────
# AGENTSEC05 framework structure
# ─────────────────────────────────────────────────────────────────────────────────────
#
# Verbatim from the AWS Well-Architected Agentic AI Lens:
#
#   https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05.html
#   https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05-bp01.html
#   https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05-bp02.html
#
# Held as module-level data rather than inline in the scoring code so that the framework
# and AVA's verdict on it are separable: a lens revision edits this block, and a change
# in what AVA can measure edits the scoring functions. BP01 has 12 implementation steps,
# BP02 has 6, and the capability intent has 5 clauses. Every one of them is published,
# including the ones no API can measure — those are marked `not_measurable` with the
# reason in `source`, because a silently shortened checklist is how a conformance report
# flatters itself.

BP01_STEP_TITLES: Tuple[Tuple[str, str], ...] = (
    ("BP01-1", "Enable Amazon Bedrock model invocation logging"),
    ("BP01-2", "Mask sensitive data before it lands in long-term storage"),
    ("BP01-3", "Create a dedicated, append-only artifact bucket in a Log Archive account"),
    ("BP01-4", "Choose a retention-protection model"),
    ("BP01-5", "Capture full traces through AgentCore Observability"),
    ("BP01-6", "Record initiator attributes on every artifact"),
    ("BP01-7", "Apply a consistent artifact key schema"),
    ("BP01-8", "Deploy AgentCore Evaluations with drift alarms"),
    ("BP01-9", "Enable CloudTrail log file validation"),
    ("BP01-10", "Make artifacts queryable with Athena and AWS Glue"),
    ("BP01-11", "Implement tiered retention with automation"),
    ("BP01-12", "Encrypt all log and artifact storage"),
)

BP02_STEP_TITLES: Tuple[Tuple[str, str], ...] = (
    ("BP02-1", "Verify built-in AgentCore tracing"),
    ("BP02-2", "Instrument custom agents with ADOT"),
    ("BP02-3", "Propagate correlation IDs through async boundaries"),
    ("BP02-4", "Configure X-Ray sampling by risk"),
    ("BP02-5", "Visualize service maps and detect anomalies"),
    ("BP02-6", "Set trace retention"),
)

#: The five AGENTSEC05 capability-intent clauses.
CAPABILITY_INTENT_CLAUSES: Tuple[str, ...] = (
    "Agent decisions, reasoning chains, tool invocations and intermediate steps are "
    "captured to tamper-evident, queryable storage that sits outside the agent's own "
    "operational scope.",
    "Every logged action carries the initiating source that caused the agent to act — "
    "a human user session, an upstream event, a schedule, or another agent — so logged "
    "actions can be traced back to what triggered them.",
    "A single correlation identifier, independent of the tracing system's trace ID, "
    "survives asynchronous boundaries and connects every span, log and decision "
    "artifact generated during a request.",
    "Sensitive fields are masked or redacted before logs reach long-term storage, so "
    "completeness of behavioral records does not conflict with data protection "
    "obligations.",
    "Security investigators can reconstruct the complete chain of agent interactions "
    "for past requests, without relying on the agent's own account of its reasoning.",
)

#: The lens's own maturity ladder, as the measurable gate for each level. Each entry is
#: (level, name, [(control_id, …) that must all be met-or-partial]) plus the criteria at
#: that level that no API can measure. The level AVA reports is the highest level whose
#: measurable gate passes — see `_derive_maturity`. Stated as data so the verdict is
#: auditable: a reader can see exactly which observation moved the number.
_MATURITY_LADDER: Tuple[Tuple[int, str, Tuple[str, ...], Tuple[str, ...]], ...] = (
    (
        1,
        "Initial",
        (),
        (),
    ),
    (
        2,
        "Emerging",
        # "Bedrock model invocation logging is turned on … CloudTrail is turned on
        # across agent accounts."
        ("NR-01", "NR-09"),
        ("trace IDs generated within each service",),
    ),
    (
        3,
        "Defined",
        # "… delivered to a dedicated S3 bucket in a separate Log Archive account …
        # versioning turned on and bucket policies that deny delete and overwrite.
        # CloudTrail log file validation is on. CloudWatch Logs data protection masks
        # common sensitive patterns. … X-Ray produces end-to-end traces."
        ("NR-15", "NR-04", "NR-05", "NR-09", "NR-02", "NR-11"),
        (
            "AWS Distro for OpenTelemetry instruments agent code",
            "correlation IDs are propagated through Amazon SQS and Amazon EventBridge",
        ),
    ),
    (
        4,
        "Proactive",
        # "… AgentCore Observability captures session/trace/span hierarchies. AgentCore
        # Evaluations … with alarms on score drift. Tamper-evident retention … MFA
        # delete, and … S3 Object Lock … Athena with Glue Data Catalog makes the
        # artifact store queryable."
        ("NR-06", "NR-16", "NR-17"),
        ("standard investigation queries are documented",),
    ),
    (
        5,
        "Optimized",
        # "Tiered retention … automated S3 Lifecycle transitions tied to data
        # classification tags. KMS customer-managed keys with automatic rotation protect
        # all log destinations."
        ("NR-08", "NR-07"),
        (
            "investigation-time queries return answers within a defined window",
            "observability data feeds back into evaluation and guardrail tuning",
        ),
    ),
)


# ─────────────────────────────────────────────────────────────────────────────────────
# Probe and measurement records
# ─────────────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Probe:
    """The outcome of ONE AWS read.

    `ok` is the bit the whole module turns on. True means the call answered and `data`
    is authoritative — including when the answer is "absent", which is a measurement.
    False means the call did not answer, and every control that depends on this probe
    must report `cannot_determine`.

    `error_code` is the AWS error CODE only. Error MESSAGES are discarded at the point
    of capture because AWS embeds the account ID in them ("…for owner '<account>'
    cannot be found") and an audit response is the last place that should leak.
    """

    call: str
    ok: bool
    data: Mapping[str, Any] = field(default_factory=dict)
    error_code: Optional[str] = None

    @property
    def why(self) -> str:
        """A short, already-safe reason this probe did not answer."""
        return self.error_code or "call failed"

    def failure_reason(self, api: str) -> str:
        """Why this probe did not answer, as a phrase that drops into a sentence.

        `"AccessDeniedException on logs:DescribeLogGroups"` — the same shape
        `core.aws_paging.PageResult.failure_reason` publishes, so a reader meets one
        phrasing across the Govern surfaces. `why` is AWS's own error CODE, or our
        exception class name for a failure that never reached a service; the API subject
        is passed in because `call` is a whole re-runnable CLI line and is too long to
        sit mid-sentence. Neither half is ever synthesised, and neither carries an AWS
        error MESSAGE, which is where the account id lives.
        """
        return f"{self.why} on {api}"


@dataclass(frozen=True)
class Measurement:
    """Every probe behind one posture/conformance pair, plus the regions they covered.

    Frozen, and cached. Per the ttl_cache IMMUTABILITY CONTRACT a cache hit hands back
    the cache's own object, so nothing may mutate this — the responses are rebuilt from
    it on every request instead, which is cheap and keeps the two endpoints consistent.
    """

    probes: Mapping[str, Probe]
    govern_region: str
    control_region: str
    live: bool

    def probe(self, name: str) -> Probe:
        return self.probes.get(name) or Probe(call=f"<{name} not run>", ok=False, error_code="NotRun")

    @property
    def unmeasured(self) -> List[str]:
        return sorted(n for n, p in self.probes.items() if not p.ok)


# ─────────────────────────────────────────────────────────────────────────────────────
# Small pure helpers
# ─────────────────────────────────────────────────────────────────────────────────────


def _error_code(exc: BaseException) -> str:
    """The AWS error code for an exception, or its type name. Never its message."""
    if isinstance(exc, ClientError):
        code = (exc.response or {}).get("Error", {}).get("Code")
        if code:
            return str(code)
    return type(exc).__name__


def _safe(text: Optional[str]) -> str:
    """Mask ARNs then account IDs in one string. The order matters: mask_arn_in_text
    rewrites a whole ARN to its resource tail, and mask_account_id then catches any bare
    12-digit id left behind (e.g. inside an S3 bucket NAME, which is not an ARN)."""
    if not text:
        return ""
    return mask_account_id(mask_arn_in_text(text)) or ""


def _scrub(value: Any) -> Any:
    """Recursively mask every string in a dumped response.

    Defence in depth, not the primary mechanism: each evidence string is already built
    through `_safe`. This second pass is what makes "no response field can carry an
    unmasked account id" a structural property of the endpoint rather than a property of
    whoever wrote the most recent evidence string.
    """
    if isinstance(value, str):
        return _safe(value)
    if isinstance(value, dict):
        return {k: _scrub(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_scrub(v) for v in value]
    return value


def _summarize(controls: Sequence[PostureControl]) -> PostureSummary:
    counts = {"met": 0, "partial": 0, "not_met": 0, "cannot_determine": 0}
    for c in controls:
        counts[c.status] = counts.get(c.status, 0) + 1
    return PostureSummary(**counts)


def _all_or_nothing(good: int, bad: int, unreadable: int) -> str:
    """Status for a control that must hold across a FLEET of resources.

    The ordering encodes an asymmetry worth being explicit about: a measured gap cannot
    be undone by a resource we failed to read, so one observed failure is enough to
    establish not_met/partial. But a claim of `met` requires having read them ALL — if
    anything was unreadable, the most that can honestly be said is cannot_determine.
    """
    if bad > 0:
        return "partial" if good > 0 else "not_met"
    if unreadable > 0:
        return "cannot_determine"
    if good > 0:
        return "met"
    return "cannot_determine"


def _rollup(statuses: Sequence[str]) -> str:
    """Combine several control statuses into one step status.

    cannot_determine dominates: a step that depends on something unmeasured is itself
    unmeasured, and must not be scored as though the gap were observed.
    """
    if not statuses:
        return "cannot_determine"
    if any(s == "cannot_determine" for s in statuses):
        return "cannot_determine"
    if all(s == "met" for s in statuses):
        return "met"
    if all(s == "not_met" for s in statuses):
        return "not_met"
    return "partial"


def _span_bytes(lg: Probe) -> Optional[int]:
    """Bytes of span data the `log_groups` probe MEASURED, or None for unmeasured.

    One field, three facts, and the distance between two of them is why this function
    exists:

      None - nothing was measured. Either the read did not answer, or it answered with
             the span group PRESENT and no `storedBytes` in it. `describe-log-groups` is
             not obliged to return that field, and a group whose volume AWS declined to
             report is not a group measured empty.
      0    - the read answered and the span group is NOT THERE. Zero bytes of span data
             is the measurement, not a default, and on this surface a zero IS the
             finding, so it has to survive and keep scoring.
      N    - measured volume.

    This lives in ONE place because the file used to hold two opposite doctrines on this
    single field: `_hop_coverage` deliberately kept an AWS-omitted `storedBytes` as None,
    while the step-evidence and capability-clause prose beside it ran `… or 0` and
    published "0 bytes stored" — a measurement that does not exist, inside evidence an
    auditor is invited to re-run. `or 0` is wrong in BOTH directions at once: it turns an
    unmeasured value into a zero AND swallows a real zero into the same indistinguishable
    default, so neither value can be recovered from the other afterwards. Every caller
    reads this function so the two doctrines cannot drift apart again.
    """
    if not lg.ok:
        return None
    if lg.data.get("span") is None:
        # The read answered and the group is absent. 0 is the measurement.
        return 0
    # Group present. A `storedBytes` AWS omitted means we hold no byte count, which is
    # not the same fact as holding a zero, so it stays None.
    return (lg.data.get("span") or {}).get("stored_bytes")


def _bytes_held(stored_bytes: Optional[int]) -> str:
    """Render a byte count for evidence prose, with the unmeasured case SPELLED OUT.

    A measured zero renders as `0 bytes` and keeps being a finding. An unmeasured count
    renders as words containing no digit at all, so the two can never be confused by a
    reader — or by a test. The caller adds WHY it is unmeasured, because only the caller
    knows whether the read failed or the field was simply absent from an answer.
    """
    if stored_bytes is None:
        return "an unreported number of bytes"
    return f"{stored_bytes} bytes"


def _policy_tamper_shape(document: Optional[str]) -> Dict[str, Any]:
    """Counts and booleans from a bucket policy. NEVER the policy text.

    The document names principals, account IDs and ARNs, so only its shape crosses the
    boundary: how many statements, and whether any of them explicitly denies the two
    operations that would let an agent erase its own history.
    """
    try:
        parsed = json.loads(document or "")
    except (TypeError, ValueError):
        return {"parsed": False, "statements": 0, "denies_delete": False, "denies_overwrite": False}
    statements = parsed.get("Statement") or []
    if isinstance(statements, dict):
        statements = [statements]
    denies_delete = False
    denies_overwrite = False
    for stmt in statements:
        if not isinstance(stmt, dict) or str(stmt.get("Effect", "")).lower() != "deny":
            continue
        actions = stmt.get("Action") or []
        if isinstance(actions, str):
            actions = [actions]
        acts = [a.lower() for a in actions if isinstance(a, str)]
        for a in acts:
            if a in ("*", "s3:*") or a.startswith("s3:delete"):
                denies_delete = True
            if a in ("*", "s3:*") or a.startswith("s3:putobject"):
                denies_overwrite = True
    return {
        "parsed": True,
        "statements": len(statements),
        "denies_delete": denies_delete,
        "denies_overwrite": denies_overwrite,
    }


# ─────────────────────────────────────────────────────────────────────────────────────
# The audit-evidence table set
# ─────────────────────────────────────────────────────────────────────────────────────


def audit_evidence_table_names() -> List[str]:
    """Every table that holds audit evidence, as one list with one owner.

    Lives here rather than in the route because there are now TWO callers - the
    `/govern/audit` routes, and `govern_compliance_service.run_auto_detection`, which
    attests HKMA-R-4.4 ("auditable records") from this posture. Both must construct the
    service with the SAME table set, because `audit_table_names` is part of the
    measurement cache key AND decides whether NR-12/13/14 are measured at all: an empty
    list makes those three `cannot_determine` rather than `not_met`, which would move the
    met/partial/not_met summary. Two surfaces publishing two different audit-posture
    summaries for one account is the drift this function exists to make impossible.

    The TTL control in particular is only meaningful across the whole set: one table
    quietly expiring rows is the finding, so a short list would under-report rather than
    fail. Empty strings are dropped - an unset table name is a table that does not exist
    in this deployment, not a table named "".
    """
    names = [
        settings.GOVERN_AUDIT_TABLE_NAME,
        settings.GOVERN_OPERATIONS_TABLE_NAME,
        settings.GOVERN_COMPLIANCE_TABLE_NAME,
        settings.GOVERN_CONFORMANCE_TABLE_NAME,
        settings.GOVERN_SR26_TABLE_NAME,
        settings.GOVERN_ENFORCEMENT_TABLE_NAME,
        settings.GOVERN_A2A_TRUST_TABLE_NAME,
        settings.GOVERN_GRADUATION_TABLE_NAME,
        settings.GOVERN_VALIDATION_PANEL_TABLE_NAME,
    ]
    return [n for n in names if n]


# ─────────────────────────────────────────────────────────────────────────────────────
# Service
# ─────────────────────────────────────────────────────────────────────────────────────


class GovernAuditPostureService:
    """Measures the non-repudiation controls, then scores AGENTSEC05 against them.

    Constructed with explicit regions and table names (the route resolves them through
    core.region_config) so a test can pin every input and inject fakes into
    `self._clients` without patching boto3. Clients are built lazily and shared, keyed
    by `service@region`, because the same service is read in two regions here.
    """

    def __init__(
        self,
        govern_region: Optional[str] = None,
        control_region: Optional[str] = None,
        audit_table_names: Optional[Sequence[str]] = None,
    ) -> None:
        self.govern_region = (govern_region or region_config.get_governed_regions()[0]).strip()
        self.control_region = (control_region or region_config.control_region()).strip()
        self.audit_table_names: Tuple[str, ...] = tuple(audit_table_names or ())
        self._clients: Dict[str, Any] = {}
        self._client_lock = threading.Lock()

    # ── clients ────────────────────────────────────────────────────────────────────

    def _client(self, service: str, region: str) -> Any:
        """Built through core.aws_clients so the scoped-role path reaches this service.

        `region` IS REQUIRED AND IS PASSED VERBATIM, and this is the one service in the
        backend where that matters most: it deliberately reads the SAME service in TWO
        tiers - `self.govern_region` (tier 2, the fleet) and `self.control_region`
        (tier 1, AVA's own tables) - which is why the cache key is `service@region`
        rather than `service`. Never let the region default here. A tier swap does not
        raise; it reads the other region's inventory and the AGENTSEC05 score comes out
        measured and wrong.
        """
        key = f"{service}@{region}"
        with self._client_lock:
            client = self._clients.get(key)
            if client is None:
                client = aws_clients.client(service, region)
                self._clients[key] = client
            return client

    # ── probes ─────────────────────────────────────────────────────────────────────
    #
    # One method per AWS read. Each one owns its own try/except rather than sharing a
    # generic wrapper, because the empty-body-vs-exception rule is DIFFERENT per call
    # and a shared wrapper is exactly where that difference gets flattened.

    def _probe_bedrock_logging(self) -> Probe:
        region = self.govern_region
        call = f"bedrock get-model-invocation-logging-configuration --region {region}"
        try:
            resp = self._client("bedrock", region).get_model_invocation_logging_configuration()
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014 - order is intentional
            return Probe(call, False, error_code=_error_code(exc))

        # Not configured => HTTP 200 with no `loggingConfig`. That is an ANSWER, so
        # ok stays True and `configured` records the absence.
        cfg = resp.get("loggingConfig") or {}
        cw = cfg.get("cloudWatchConfig") or {}
        s3 = cfg.get("s3Config") or {}
        # A CloudWatch destination can itself carry a nested "large data delivery" S3
        # bucket; it is a different bucket from the direct s3Config one and is counted
        # as part of the CloudWatch destination, not as a third destination.
        destinations: List[str] = []
        if cw.get("logGroupName"):
            destinations.append("cloudwatch-logs")
        if s3.get("bucketName"):
            destinations.append("s3")
        return Probe(call, True, {
            "configured": bool(cfg),
            "destinations": destinations,
            "log_group": cw.get("logGroupName") or None,
            "bucket": s3.get("bucketName") or None,
            "key_prefix": s3.get("keyPrefix") or "",
            "text": bool(cfg.get("textDataDeliveryEnabled")),
            "image": bool(cfg.get("imageDataDeliveryEnabled")),
            "embedding": bool(cfg.get("embeddingDataDeliveryEnabled")),
            "video": bool(cfg.get("videoDataDeliveryEnabled")),
        })

    def _probe_log_group_data_protection(self, log_group: str) -> Probe:
        """THE subtle one. See the module docstring.

        `logs get-data-protection-policy` has three outcomes and they are not obvious:

          * response WITH `policyDocument`        -> a policy exists            (met)
          * response WITHOUT `policyDocument`     -> the group exists and has NO
            (an HTTP 200 with an empty body)         policy. MEASURED ABSENT.    (not_met)
          * ResourceNotFoundException             -> the group does not exist, so there
                                                     is nothing to read a policy from.
                                                     NOT an absence of a policy.
        """
        region = self.govern_region
        call = f"logs get-data-protection-policy --log-group-identifier {log_group} --region {region}"
        try:
            resp = self._client("logs", region).get_data_protection_policy(
                logGroupIdentifier=log_group
            )
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            code = _error_code(exc)
            # Deliberately NOT folded into "no policy": a missing group is a different
            # fact, and it is the fact that matters (there is no destination at all).
            return Probe(call, False, {"log_group": log_group}, error_code=code)

        has_policy = bool(resp.get("policyDocument"))
        return Probe(call, True, {
            "log_group": log_group,
            # True  => policy present.
            # False => EMPTY BODY. The group exists; no policy is attached. Measured.
            "has_policy": has_policy,
            "empty_body": not has_policy,
            "last_updated": resp.get("lastUpdatedTime"),
        })

    def _probe_account_data_protection(self) -> Probe:
        """Account-level data protection policy, in BOTH relevant regions.

        An account policy is per-region, so reading one region and reporting an
        account-wide verdict would be a claim about a region nobody looked at. If either
        region cannot be read, the probe is not ok — a policy in the unread region would
        change the answer.
        """
        regions = [self.govern_region]
        if self.control_region and self.control_region != self.govern_region:
            regions.append(self.control_region)
        call = (
            "logs describe-account-policies --policy-type DATA_PROTECTION_POLICY --region "
            + " / ".join(regions)
        )
        per_region: Dict[str, Optional[int]] = {}
        errors: Dict[str, str] = {}
        for region in regions:
            try:
                resp = self._client("logs", region).describe_account_policies(
                    policyType="DATA_PROTECTION_POLICY"
                )
            except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
                errors[region] = _error_code(exc)
                per_region[region] = None
                continue
            # An empty list here is an ANSWER: no account-level policy in that region.
            per_region[region] = len(resp.get("accountPolicies") or [])
        return Probe(
            call,
            ok=not errors,
            data={"per_region": per_region, "regions": regions, "errors": errors},
            error_code=next(iter(errors.values()), None),
        )

    def _probe_bucket_versioning(self, bucket: str) -> Probe:
        """The second empty-body case.

        `s3api get-bucket-versioning` on a bucket where versioning was NEVER enabled
        returns HTTP 200 with no body at all — no `Status` key in boto3. That is a
        measurement, not a failure. `Suspended` is a third, distinct state: versioning
        was turned on once and then turned off, which leaves old versions in place.
        MFADelete rides on the same call and is read here too (BP01 step 4 asks for it).
        """
        region = self.govern_region
        call = f"s3api get-bucket-versioning --bucket {bucket} --region {region}"
        try:
            resp = self._client("s3", region).get_bucket_versioning(Bucket=bucket)
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            return Probe(call, False, {"bucket": bucket}, error_code=_error_code(exc))
        status = resp.get("Status")
        return Probe(call, True, {
            "bucket": bucket,
            # None => EMPTY BODY => never enabled. Measured absent, not unmeasured.
            "status": status,
            "never_enabled": status is None,
            "mfa_delete": resp.get("MFADelete"),
        })

    def _probe_bucket_policy(self, bucket: str) -> Probe:
        region = self.govern_region
        call = f"s3api get-bucket-policy --bucket {bucket} --region {region}"
        try:
            resp = self._client("s3", region).get_bucket_policy(Bucket=bucket)
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            code = _error_code(exc)
            if code in _S3_ABSENT_CODES:  # NoSuchBucketPolicy: the error IS the answer
                return Probe(call, True, {"bucket": bucket, "present": False})
            return Probe(call, False, {"bucket": bucket}, error_code=code)
        shape = _policy_tamper_shape(resp.get("Policy"))
        return Probe(call, True, {"bucket": bucket, "present": True, **shape})

    def _probe_object_lock(self, bucket: str) -> Probe:
        """Object Lock EXISTENCE and, separately, retention COVERAGE.

        These are two different claims and this probe keeps them apart, because the
        bucket-level flag is routinely read as the control when it is only the
        precondition for it. AWS states the distinction directly: enabling Object Lock
        "makes [the bucket] capable of supporting immutable object protection. However,
        this flag alone doesn't lock any objects" (Applying Amazon S3 Object Lock at
        scale for petabytes of existing data). Two consequences this probe has to be
        able to express:

          * Enabled with NO default retention retains nothing at all. Every new object
            arrives unprotected unless the writer sets retention per object.
          * A default retention applies "to new objects placed in the specified bucket"
            (PutObjectLockConfiguration / DefaultRetention reference). It is NOT
            retroactive, so enabling it on a bucket that already holds objects leaves
            every pre-existing version deletable. A bucket can therefore report
            `enabled` with a default retention set and still have 0% of its stored
            history protected.

        So `enabled`/`mode`/`days` describe the configuration, and the `coverage_*`
        counts measure how many stored versions are actually retained. `ok` reflects
        the CONFIGURATION read only — the coverage sample carries its own
        `coverage_unmeasured` so a failed or truncated sample can never be read as
        "these versions are unprotected".
        """
        region = self.govern_region
        call = f"s3api get-object-lock-configuration --bucket {bucket} --region {region}"
        try:
            resp = self._client("s3", region).get_object_lock_configuration(Bucket=bucket)
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            code = _error_code(exc)
            if code in _S3_ABSENT_CODES:  # ObjectLockConfigurationNotFoundError
                return Probe(call, True, {
                    "bucket": bucket, "enabled": False,
                    **self._sample_object_retention(bucket, False),
                })
            return Probe(call, False, {"bucket": bucket}, error_code=code)
        cfg = resp.get("ObjectLockConfiguration") or {}
        rule = (cfg.get("Rule") or {}).get("DefaultRetention") or {}
        enabled = cfg.get("ObjectLockEnabled") == "Enabled"
        mode, days, years = rule.get("Mode"), rule.get("Days"), rule.get("Years")
        data: Dict[str, Any] = {
            "bucket": bucket,
            "enabled": enabled,
            "mode": mode,
            "days": days,
            "years": years,
            # A Mode with no period, or a period with no Mode, retains nothing. Both
            # halves are required by the API, so only the pair counts as configured.
            "default_retention_set": bool(mode and (days or years)),
        }
        data.update(self._sample_object_retention(bucket, enabled))
        return Probe(call, True, data)

    def _sample_object_retention(self, bucket: str, lock_enabled: bool) -> Dict[str, Any]:
        """COVERAGE: of the object versions stored, how many actually carry retention.

        Three buckets, and they sum exactly:

            coverage_retained + coverage_unretained + coverage_unmeasured
                == coverage_sampled

        asserted below. `coverage_unretained` is only ever incremented on an ANSWER —
        either a retention document with no Mode, or the
        `NoSuchObjectLockConfiguration` code, which is S3 confirming this version has
        no retention. Every other error code increments `coverage_unmeasured`, so a
        denial on `s3:GetObjectRetention` cannot masquerade as a measured finding that
        the evidence is unprotected.

        Not sampled at all when Object Lock is off: `get_object_retention` answers
        `InvalidRequest` ("Bucket is missing Object Lock Configuration") for every
        version, which would be 50 calls to learn something the configuration read
        already said. `coverage_applicable` records which of those two situations
        produced the zeros, because 0 retained means something different in each.
        """
        base: Dict[str, Any] = {
            "coverage_applicable": bool(lock_enabled),
            "coverage_sampled": 0,
            "coverage_retained": 0,
            "coverage_unretained": 0,
            "coverage_unmeasured": 0,
            "coverage_truncated": False,
            "coverage_list_error_code": None,
        }
        if not lock_enabled:
            return base

        region = self.govern_region
        try:
            s3 = self._client("s3", region)
            listed = s3.list_object_versions(Bucket=bucket, MaxKeys=_OBJECT_LOCK_SAMPLE)
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            # The version list is the sample FRAME. Without it there is no sample, and
            # that is unmeasured rather than a coverage of zero.
            base["coverage_list_error_code"] = _error_code(exc)
            return base

        versions = list(listed.get("Versions") or [])[:_OBJECT_LOCK_SAMPLE]
        base["coverage_truncated"] = bool(listed.get("IsTruncated"))
        retained = unretained = unmeasured = 0
        deadline = time.monotonic() + _OBJECT_LOCK_BUDGET_S

        for v in versions:
            key, vid = v.get("Key"), v.get("VersionId")
            if not key or not vid:
                unmeasured += 1
                continue
            if time.monotonic() >= deadline:
                unmeasured += 1
                continue
            try:
                r = s3.get_object_retention(Bucket=bucket, Key=key, VersionId=vid)
            except ClientError as exc:
                if _error_code(exc) == _OBJECT_RETENTION_ABSENT_CODE:
                    unretained += 1  # answered: this version carries no retention
                else:
                    unmeasured += 1
                continue
            except (BotoCoreError, Exception):  # noqa: B014
                unmeasured += 1
                continue
            if ((r.get("Retention") or {}).get("Mode")):
                retained += 1
            else:
                unretained += 1

        sampled = len(versions)
        # measured + unmeasured == total, as an assertion rather than a convention.
        assert retained + unretained + unmeasured == sampled, (
            "object-lock coverage buckets must partition the sample"
        )
        base.update({
            "coverage_sampled": sampled,
            "coverage_retained": retained,
            "coverage_unretained": unretained,
            "coverage_unmeasured": unmeasured,
        })
        return base

    def _probe_bucket_encryption(self, bucket: str) -> Probe:
        region = self.govern_region
        call = f"s3api get-bucket-encryption --bucket {bucket} --region {region}"
        try:
            resp = self._client("s3", region).get_bucket_encryption(Bucket=bucket)
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            code = _error_code(exc)
            if code in _S3_ABSENT_CODES:
                return Probe(call, True, {"bucket": bucket, "algorithm": None})
            return Probe(call, False, {"bucket": bucket}, error_code=code)
        rules = (resp.get("ServerSideEncryptionConfiguration") or {}).get("Rules") or []
        default = (rules[0].get("ApplyServerSideEncryptionByDefault") or {}) if rules else {}
        algorithm = default.get("SSEAlgorithm")
        key_id = default.get("KMSMasterKeyID")
        # Customer-managed is the claim BP01 step 12 makes, and it is NOT the same as
        # "encrypted". aws:kms with no KMSMasterKeyID is the AWS-managed aws/s3 key, so
        # a key id has to be present AND not be the aws/s3 alias.
        customer_managed = bool(
            algorithm in ("aws:kms", "aws:kms:dsse")
            and key_id
            and "alias/aws/s3" not in str(key_id)
        )
        return Probe(call, True, {
            "bucket": bucket,
            "algorithm": algorithm,
            "customer_managed_key": customer_managed,
            "bucket_key_enabled": bool(rules[0].get("BucketKeyEnabled")) if rules else False,
        })

    def _probe_bucket_lifecycle(self, bucket: str) -> Probe:
        region = self.govern_region
        call = f"s3api get-bucket-lifecycle-configuration --bucket {bucket} --region {region}"
        try:
            resp = self._client("s3", region).get_bucket_lifecycle_configuration(Bucket=bucket)
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            code = _error_code(exc)
            if code in _S3_ABSENT_CODES:  # NoSuchLifecycleConfiguration
                return Probe(call, True, {"bucket": bucket, "rules": 0, "transitions": 0})
            return Probe(call, False, {"bucket": bucket}, error_code=code)
        rules = resp.get("Rules") or []
        transitions = sum(len(r.get("Transitions") or []) for r in rules)
        classes = sorted({
            t.get("StorageClass")
            for r in rules
            for t in (r.get("Transitions") or [])
            if t.get("StorageClass")
        })
        return Probe(call, True, {
            "bucket": bucket,
            "rules": len(rules),
            "enabled_rules": sum(1 for r in rules if r.get("Status") == "Enabled"),
            "transitions": transitions,
            "storage_classes": classes,
            "has_archive_tier": any("GLACIER" in str(c).upper() or "DEEP" in str(c).upper() for c in classes),
        })

    def _probe_cloudtrail(self) -> Probe:
        """Trails, and the one control here that is actual cryptographic non-repudiation.

        LogFileValidationEnabled is what produces the SHA-256 digest files that prove a
        delivered log was not altered after the fact. `get-trail-status` is read as well
        because a trail with validation configured but `IsLogging=false` is producing no
        evidence at all, and the two calls disagree often enough to be worth both.
        Trail NAMES are published; trail ARNs and their S3 bucket names are not, because
        both embed the account id.
        """
        region = self.govern_region
        call = f"cloudtrail describe-trails + get-trail-status --region {region}"
        try:
            client = self._client("cloudtrail", region)
            resp = client.describe_trails()
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            return Probe(call, False, error_code=_error_code(exc))

        trails: List[Dict[str, Any]] = []
        status_errors = 0
        for t in resp.get("trailList") or []:
            arn = t.get("TrailARN") or t.get("Name")
            row: Dict[str, Any] = {
                "name": t.get("Name"),
                "multi_region": bool(t.get("IsMultiRegionTrail")),
                "organization": bool(t.get("IsOrganizationTrail")),
                "log_file_validation": bool(t.get("LogFileValidationEnabled")),
                "global_events": bool(t.get("IncludeGlobalServiceEvents")),
                "kms_encrypted": bool(t.get("KmsKeyId")),
                "cloudwatch_logs": bool(t.get("CloudWatchLogsLogGroupArn")),
                "is_logging": None,
                "digest_delivered": None,
            }
            try:
                st = client.get_trail_status(Name=arn)
                row["is_logging"] = bool(st.get("IsLogging"))
                row["digest_delivered"] = bool(st.get("LatestDigestDeliveryTime"))
            except (ClientError, BotoCoreError, Exception):  # noqa: B014
                status_errors += 1
            trails.append(row)

        validated = [t for t in trails if t["log_file_validation"]]
        return Probe(call, True, {
            "trails": len(trails),
            "validated": len(validated),
            "multi_region": sum(1 for t in trails if t["multi_region"]),
            "organization": sum(1 for t in trails if t["organization"]),
            "logging": sum(1 for t in trails if t["is_logging"]),
            "digests": sum(1 for t in trails if t["digest_delivered"]),
            "status_unreadable": status_errors,
            "names": [t["name"] for t in trails],
            "detail": trails,
        })

    def _probe_log_groups(self, invocation_group: str) -> Probe:
        """Retention on the invocation and span groups, plus the AgentCore group census.

        One paginated describe per prefix. Retention is the honest answer to "how long is
        the evidence actually kept": `retentionInDays` absent means never expire, which
        the lens treats as a cost problem rather than a control gap, so it is reported as
        a distinct value and not as a failure.
        """
        region = self.govern_region
        prefixes = (invocation_group, _SPAN_LOG_GROUP) + _AGENTCORE_LOG_PREFIXES
        call = f"logs describe-log-groups --log-group-name-prefix {{{', '.join(prefixes)}}} --region {region}"
        groups: Dict[str, Dict[str, Any]] = {}
        try:
            client = self._client("logs", region)
            for prefix in prefixes:
                token: Optional[str] = None
                while True:
                    kwargs: Dict[str, Any] = {"logGroupNamePrefix": prefix, "limit": 50}
                    if token:
                        kwargs["nextToken"] = token
                    page = client.describe_log_groups(**kwargs)
                    for g in page.get("logGroups") or []:
                        name = g.get("logGroupName")
                        if not name:
                            continue
                        groups[name] = {
                            "retention_days": g.get("retentionInDays"),
                            "stored_bytes": g.get("storedBytes"),
                        }
                    token = page.get("nextToken")
                    if not token:
                        break
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            return Probe(call, False, error_code=_error_code(exc))

        def _family(prefix: str) -> List[str]:
            return [n for n in groups if n.startswith(prefix)]

        return Probe(call, True, {
            "invocation_group": invocation_group,
            "invocation": groups.get(invocation_group),
            "span_group": _SPAN_LOG_GROUP,
            "span": groups.get(_SPAN_LOG_GROUP),
            "runtime_groups": len(_family("/aws/bedrock-agentcore/runtimes")),
            "memory_groups": len(_family("/aws/vendedlogs/bedrock-agentcore/memory")),
            "evaluation_groups": len(_family("/aws/bedrock-agentcore/evaluations")),
            "agentcore_groups": sum(len(_family(p)) for p in _AGENTCORE_LOG_PREFIXES),
        })

    def _probe_xray(self) -> Probe:
        """Trace segment destination + indexing rate, in both relevant regions.

        BP02 step 4 wants 100% of security-critical traces captured, so the indexing
        percentage is the measurement, not just "is X-Ray on". The destination matters
        separately: `CloudWatchLogs` is the Transaction Search path that makes spans
        queryable, `XRay` is the legacy trace store.
        """
        regions = [self.govern_region]
        if self.control_region and self.control_region != self.govern_region:
            regions.append(self.control_region)
        call = f"xray get-trace-segment-destination + get-indexing-rules --region {' / '.join(regions)}"
        per_region: Dict[str, Dict[str, Any]] = {}
        errors: Dict[str, str] = {}
        for region in regions:
            row: Dict[str, Any] = {"destination": None, "status": None, "indexing_percent": None}
            try:
                client = self._client("xray", region)
                dest = client.get_trace_segment_destination()
                row["destination"] = dest.get("Destination")
                row["status"] = dest.get("Status")
            except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
                errors[region] = _error_code(exc)
            try:
                rules = self._client("xray", region).get_indexing_rules()
                pcts = [
                    (r.get("Rule") or {}).get("Probabilistic", {}).get("DesiredSamplingPercentage")
                    for r in (rules.get("IndexingRules") or [])
                ]
                pcts = [p for p in pcts if p is not None]
                row["indexing_percent"] = max(pcts) if pcts else None
                row["indexing_rules"] = len(rules.get("IndexingRules") or [])
            except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
                errors.setdefault(region, _error_code(exc))
            per_region[region] = row
        return Probe(
            call,
            ok=bool(per_region) and len(errors) < len(regions),
            data={"per_region": per_region, "regions": regions, "errors": errors},
            error_code=next(iter(errors.values()), None),
        )

    def _probe_audit_tables(self) -> Probe:
        """PITR, deletion protection and TTL on AVA's own audit tables.

        TTL polarity is INVERTED relative to the other two: an enabled TTL on an audit
        table silently expires evidence, so TTL *disabled* is the passing state. That
        inversion is the reason this is measured at all — nothing warns you, the rows
        just stop being there.

        A table is recorded per dimension as True (good) / False (bad) / None
        (unreadable), and `_all_or_nothing` turns that into a status, so one denied
        describe can never be laundered into a finding.
        """
        region = self.control_region
        call = (
            "dynamodb describe-continuous-backups + describe-table + describe-time-to-live "
            f"--region {region}"
        )
        if not self.audit_table_names:
            return Probe(call, False, {"tables": []}, error_code="NoTablesConfigured")
        rows: List[Dict[str, Any]] = []
        errors = 0
        client = None
        try:
            client = self._client("dynamodb", region)
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            return Probe(call, False, error_code=_error_code(exc))

        for name in self.audit_table_names:
            row: Dict[str, Any] = {
                "name": name,
                "pitr": None,
                "deletion_protection": None,
                "ttl_absent": None,
                "ttl_attribute": None,
                "errors": [],
            }
            try:
                cb = client.describe_continuous_backups(TableName=name)
                desc = (cb.get("ContinuousBackupsDescription") or {})
                pitr = (desc.get("PointInTimeRecoveryDescription") or {}).get("PointInTimeRecoveryStatus")
                row["pitr"] = pitr == "ENABLED"
                row["pitr_status"] = pitr
            except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
                row["errors"].append(_error_code(exc))
            try:
                t = (client.describe_table(TableName=name).get("Table") or {})
                row["deletion_protection"] = bool(t.get("DeletionProtectionEnabled"))
                row["sse"] = (t.get("SSEDescription") or {}).get("SSEType")
            except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
                row["errors"].append(_error_code(exc))
            try:
                ttl = (client.describe_time_to_live(TableName=name).get("TimeToLiveDescription") or {})
                status = ttl.get("TimeToLiveStatus")
                # Good == no TTL. ENABLING counts as enabled: it will expire rows.
                row["ttl_absent"] = status in ("DISABLED", "DISABLING", None)
                row["ttl_status"] = status
                row["ttl_attribute"] = ttl.get("AttributeName")
            except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
                row["errors"].append(_error_code(exc))
            if row["errors"]:
                errors += 1
            rows.append(row)

        return Probe(call, ok=errors < len(rows) or not rows, data={
            "tables": rows,
            "table_count": len(rows),
            "tables_with_errors": errors,
        }, error_code=None if errors < len(rows) else "AllTablesUnreadable")

    def _probe_organizations(self) -> Probe:
        """Is there a separate Log Archive account for the artifact store to live in?

        `organizations` is tier 3 / account-pinned (see core.region_config), so the
        region is resolved rather than chosen. Account IDs are never published — only
        the COUNT of accounts and whether this is the management account, which is all
        the control needs and none of what the scanner forbids.
        """
        region = region_config.resolve_service_region("organizations", self.govern_region)
        call = f"organizations describe-organization + list-accounts --region {region}"
        try:
            client = self._client("organizations", region)
            org = (client.describe_organization() or {}).get("Organization") or {}
            accounts: List[Dict[str, Any]] = []
            token: Optional[str] = None
            while True:
                kwargs: Dict[str, Any] = {}
                if token:
                    kwargs["NextToken"] = token
                page = client.list_accounts(**kwargs)
                accounts.extend(page.get("Accounts") or [])
                token = page.get("NextToken")
                if not token:
                    break
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            return Probe(call, False, error_code=_error_code(exc))
        return Probe(call, True, {
            "in_organization": bool(org.get("Id")),
            "feature_set": org.get("FeatureSet"),
            "account_count": len(accounts),
            "active_accounts": sum(1 for a in accounts if a.get("Status") == "ACTIVE"),
            # Names only, never ids. Useful because "is one of these a Log Archive
            # account" is the actual question, and the answer is usually in the name.
            "account_names": sorted({str(a.get("Name") or "") for a in accounts if a.get("Name")}),
        })

    def _probe_glue_catalog(self) -> Probe:
        """Is the artifact store queryable? (BP01 step 10.)

        A Glue crawler over the artifact bucket plus a Data Catalog database is what
        turns raw S3 objects into something Athena can answer in minutes. Zero crawlers
        is a measured absence of the index, not of the data.
        """
        region = self.govern_region
        call = f"glue get-databases + list-crawlers --region {region}"
        try:
            client = self._client("glue", region)
            dbs = client.get_databases().get("DatabaseList") or []
            crawlers = client.list_crawlers().get("CrawlerNames") or []
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            return Probe(call, False, error_code=_error_code(exc))
        return Probe(call, True, {
            "databases": len(dbs),
            "database_names": sorted({str(d.get("Name") or "") for d in dbs if d.get("Name")}),
            "crawlers": len(crawlers),
        })

    def _probe_eval_alarms(self) -> Probe:
        """CloudWatch alarms on AgentCore evaluation scores (BP01 step 8, drift alarms).

        Counts alarms whose namespace or metric names the Bedrock/AgentCore evaluation
        surface. The total alarm count is carried too, so "0 drift alarms" can be read
        against "85 alarms exist" — which distinguishes "nobody alarms on anything" from
        "they alarm on plenty, just not on this".
        """
        region = self.govern_region
        call = f"cloudwatch describe-alarms --region {region}"
        try:
            client = self._client("cloudwatch", region)
            total = 0
            matching = 0
            token: Optional[str] = None
            while True:
                kwargs: Dict[str, Any] = {"AlarmTypes": ["MetricAlarm"], "MaxRecords": 100}
                if token:
                    kwargs["NextToken"] = token
                page = client.describe_alarms(**kwargs)
                for a in page.get("MetricAlarms") or []:
                    total += 1
                    hay = f"{a.get('Namespace') or ''} {a.get('MetricName') or ''}".lower()
                    if "bedrock" in hay or "agentcore" in hay or "evaluat" in hay:
                        matching += 1
                token = page.get("NextToken")
                if not token:
                    break
        except (ClientError, BotoCoreError, Exception) as exc:  # noqa: B014
            return Probe(call, False, error_code=_error_code(exc))
        return Probe(call, True, {"alarms_total": total, "agent_eval_alarms": matching})

    def _probe_agent_authorization(self) -> Probe:
        """Whether an agent-authorization layer EXISTS and whether it is in the request path.

        Those are different questions and the gap between them is the whole point of this
        probe. Measured on 2026-10-07 this account had an ACTIVE AgentCore policy engine
        whose 3 policies were all in ACTIVE enforcement mode, and a Verified Permissions
        store holding 49 Cedar policies naming 20 real agents — and *neither* was reachable
        from any request, because the only gateway had no policyEngineConfiguration. A
        control that counted policies would have reported that as governed.

        So `engines_attached_to_a_gateway` is the number that decides the control, not
        `policy_count`.

        The schema-consistency check is here for the same reason. A store with validation
        OFF accepts a policy that reads `context.toolName` when the schema never declared
        it; at evaluation time Cedar raises, the policy is skipped, and the caller gets a
        DENY that is indistinguishable from a rule-based deny unless the `errors` field is
        read. 21 of those 49 policies had exactly that defect. Comparing declared attributes
        against referenced ones catches it without needing to evaluate anything.
        """
        region = self.govern_region
        call = (
            f"bedrock-agentcore-control list-policy-engines|list-gateways + "
            f"verifiedpermissions list-policy-stores|get-schema|list-policies "
            f"--region {region}"
        )
        data: Dict[str, Any] = {
            "engines": 0, "engine_policies": 0, "gateways": 0,
            "gateways_with_engine": 0, "enforce_mode_gateways": 0,
            "stores": 0, "store_policies": 0, "validation_off_stores": 0,
            "stores_without_identity_source": 0,
            "policies_with_undeclared_attrs": 0, "undeclared_attrs": [],
            "partial": [],
        }
        answered = False

        try:  # AgentCore policy engines and gateway attachment
            ac = self._client("bedrock-agentcore-control", region)
            engines = ac.list_policy_engines().get("policyEngines") or []
            data["engines"] = len(engines)
            for e in engines:
                eid = e.get("policyEngineId") or e.get("id")
                if not eid:
                    continue
                try:
                    data["engine_policies"] += len(
                        ac.list_policies(policyEngineId=eid).get("policies") or []
                    )
                except Exception:
                    data["partial"].append("list-policies")
            gateways = ac.list_gateways().get("items") or []
            data["gateways"] = len(gateways)
            for g in gateways:
                gid = g.get("gatewayId") or g.get("gatewayIdentifier")
                if not gid:
                    continue
                try:
                    cfg = ac.get_gateway(gatewayIdentifier=gid).get("policyEngineConfiguration")
                except Exception:
                    data["partial"].append("get-gateway")
                    continue
                if cfg:
                    data["gateways_with_engine"] += 1
                    if str(cfg.get("mode") or "").upper() == "ENFORCE":
                        data["enforce_mode_gateways"] += 1
            answered = True
        except (ClientError, BotoCoreError, Exception):  # noqa: B014
            data["partial"].append("agentcore-policy")

        try:  # Verified Permissions stores, validation posture and schema consistency
            vp = self._client("verifiedpermissions", region)
            stores = vp.list_policy_stores().get("policyStores") or []
            data["stores"] = len(stores)
            for s in stores:
                sid = s.get("policyStoreId")
                if not sid:
                    continue
                try:
                    det = vp.get_policy_store(policyStoreId=sid)
                    if str((det.get("validationSettings") or {}).get("mode") or "").upper() != "STRICT":
                        data["validation_off_stores"] += 1
                    if not (vp.list_identity_sources(policyStoreId=sid).get("identitySources") or []):
                        data["stores_without_identity_source"] += 1
                except Exception:
                    data["partial"].append("get-policy-store")

                declared: set = set()
                try:
                    schema = json.loads(vp.get_schema(policyStoreId=sid).get("schema") or "{}")
                    for body in schema.values():
                        for spec in (body.get("actions") or {}).values():
                            ctx = ((spec.get("appliesTo") or {}).get("context") or {})
                            declared |= set((ctx.get("attributes") or {}).keys())
                except Exception:
                    data["partial"].append("get-schema")

                try:
                    token = None
                    while True:
                        kw: Dict[str, Any] = {"policyStoreId": sid, "maxResults": 50}
                        if token:
                            kw["nextToken"] = token
                        page = vp.list_policies(**kw)
                        for p in page.get("policies") or []:
                            data["store_policies"] += 1
                            try:
                                full = vp.get_policy(policyStoreId=sid, policyId=p["policyId"])
                                stmt = ((full.get("definition") or {}).get("static") or {}).get("statement") or ""
                            except Exception:
                                continue
                            used = set(re.findall(r"context\.([A-Za-z0-9_]+)", stmt))
                            missing = used - declared
                            if missing:
                                data["policies_with_undeclared_attrs"] += 1
                                data["undeclared_attrs"] = sorted(
                                    set(data["undeclared_attrs"]) | missing
                                )
                        token = page.get("nextToken")
                        if not token:
                            break
                except Exception:
                    data["partial"].append("list-policies-vp")
            answered = True
        except (ClientError, BotoCoreError, Exception):  # noqa: B014
            data["partial"].append("verifiedpermissions")

        if not answered:
            return Probe(call, False, error_code="AccessDenied")
        data["partial"] = sorted(set(data["partial"]))
        return Probe(call, True, data)

    # ── measurement ────────────────────────────────────────────────────────────────

    def _measure_cache_key(self) -> str:
        """Cache key covering EVERY input that can change the measurement.

        Both regions and the full table list are in the key. Leaving any of them out
        would let a measurement taken against one region be served for another, which on
        this surface means publishing one account's controls as another's — and
        region_config exists precisely because the wrong region answers 200 with the
        wrong inventory rather than failing.
        """
        tables = ",".join(self.audit_table_names)
        return f"audit:posture:measure:{self.govern_region}:{self.control_region}:{tables}"

    def _measure(self) -> Measurement:
        """Run every probe and cache the result. The only place AWS is touched."""
        measurement, _ = get_or_load(
            self._measure_cache_key(),
            _POSTURE_TTL,
            self._run_probes,
            should_cache=lambda m: m.live,
        )
        return measurement

    def _run_probes(self) -> Measurement:
        probes: Dict[str, Probe] = {}

        # Sequential first, because its answer names the resources every S3 and log-group
        # probe below then measures. Measuring Bedrock's DEFAULT destinations instead
        # would quietly report on a bucket the customer does not use.
        bedrock = self._probe_bedrock_logging()
        probes["bedrock_logging"] = bedrock
        log_group = (bedrock.data.get("log_group") if bedrock.ok else None) or _DEFAULT_INVOCATION_LOG_GROUP
        bucket = bedrock.data.get("bucket") if bedrock.ok else None

        tasks: Dict[str, Callable[[], Probe]] = {
            "log_group_dpp": lambda: self._probe_log_group_data_protection(log_group),
            "account_dpp": self._probe_account_data_protection,
            "cloudtrail": self._probe_cloudtrail,
            "log_groups": lambda: self._probe_log_groups(log_group),
            "xray": self._probe_xray,
            "audit_tables": self._probe_audit_tables,
            "organizations": self._probe_organizations,
            "glue": self._probe_glue_catalog,
            "eval_alarms": self._probe_eval_alarms,
            "agent_authz": self._probe_agent_authorization,
        }
        if bucket:
            tasks.update({
                "s3_versioning": lambda: self._probe_bucket_versioning(bucket),
                "s3_policy": lambda: self._probe_bucket_policy(bucket),
                "s3_object_lock": lambda: self._probe_object_lock(bucket),
                "s3_encryption": lambda: self._probe_bucket_encryption(bucket),
                "s3_lifecycle": lambda: self._probe_bucket_lifecycle(bucket),
            })

        with ThreadPoolExecutor(max_workers=8) as pool:
            futures = {name: pool.submit(fn) for name, fn in tasks.items()}
            for name, fut in futures.items():
                try:
                    probes[name] = fut.result()
                except Exception as exc:  # pragma: no cover - probes catch their own
                    probes[name] = Probe(call=f"<{name}>", ok=False, error_code=_error_code(exc))

        live = any(p.ok for p in probes.values())
        if not live:
            logger.warning(
                "Audit posture: no probe answered (%d attempted). Reporting live=False rather "
                "than a wall of not_met findings.", len(probes),
            )
        return Measurement(
            probes=probes,
            govern_region=self.govern_region,
            control_region=self.control_region,
            live=live,
        )

    # ── posture ────────────────────────────────────────────────────────────────────

    def get_posture(self) -> NonRepudiationPostureResponse:
        """Live read of the non-repudiation controls in place. Never raises."""
        try:
            m = self._measure()
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning("Audit posture measurement failed: %s", _error_code(exc))
            return NonRepudiationPostureResponse(
                controls=[], summary=PostureSummary(), live=False,
                source="unavailable",
                note=(
                    f"Nothing was measured ({_error_code(exc)}), so no control status is "
                    "published. An unmeasured control is not a failed control."
                ),
            )

        controls = self._build_controls(m)
        summary = _summarize(controls)
        note_bits: List[str] = []
        if not m.live:
            note_bits.append(
                "No AWS read answered, so every control is cannot_determine. This is a "
                "statement about AVA's access, not about the account's controls."
            )
        elif m.unmeasured:
            note_bits.append(
                f"{len(m.unmeasured)} of {len(m.probes)} AWS reads did not answer "
                f"({', '.join(m.unmeasured)}); the controls that depend on them are "
                "cannot_determine rather than not_met."
            )
        note_bits.append(
            f"Governed estate read in {m.govern_region}; AVA's own audit tables in "
            f"{m.control_region}. Every evidence_source is a command an auditor can re-run."
        )

        return self._scrubbed(NonRepudiationPostureResponse(
            controls=controls,
            summary=summary,
            live=m.live,
            source=(
                "live-aws-config: bedrock, logs, s3, cloudtrail, xray, dynamodb, "
                "organizations, glue, cloudwatch"
            ) if m.live else "unavailable",
            note=" ".join(note_bits) or None,
        ))

    def _build_controls(self, m: Measurement) -> List[PostureControl]:
        """Turn probes into controls. Every branch here is a classification, not a guess."""
        out: List[PostureControl] = []

        def add(
            cid: str, name: str, step: str, severity: str,
            probe: Probe, status: str, evidence: str, remediation: Optional[str] = None,
        ) -> None:
            # One choke point for the rule: a probe that did not answer can only ever
            # produce cannot_determine, whatever the caller computed.
            if not probe.ok:
                status = "cannot_determine"
                evidence = (
                    f"Not measured: {probe.why}. This is not evidence that the control is "
                    "absent — the call did not answer."
                )
                remediation = None
            out.append(PostureControl(
                id=cid, name=name, agentsec05_step=step, severity=severity,  # type: ignore[arg-type]
                status=status,  # type: ignore[arg-type]
                evidence=_safe(evidence),
                evidence_source=_safe(probe.call),
                remediation=_safe(remediation) or None,
            ))

        # NR-01 — Bedrock model invocation logging, and to how many destinations.
        p = m.probe("bedrock_logging")
        d = p.data
        dests = list(d.get("destinations") or [])
        if not d.get("configured"):
            st, ev = "not_met", (
                "Model invocation logging is NOT configured. The call returned an empty "
                "configuration, so this is a measured absence."
            )
            rem = "Enable Bedrock model invocation logging with both a CloudWatch Logs and an S3 destination."
        else:
            kinds = [k for k in ("text", "image", "embedding", "video") if d.get(k)]
            ev = (
                f"Enabled to {len(dests)} destination(s): {', '.join(dests) or 'none'}. "
                f"Log group {d.get('log_group') or 'n/a'}; S3 bucket {d.get('bucket') or 'n/a'}. "
                f"Data types delivered: {', '.join(kinds) or 'none'}."
            )
            st = "met" if len(dests) >= 2 else ("partial" if dests else "not_met")
            rem = None if st == "met" else (
                "BP01 step 1 asks for BOTH CloudWatch Logs (operational) and S3 (retention); "
                "add the missing destination."
            )
        add("NR-01", "Bedrock model invocation logging enabled", "BP01-1", "high", p, st, ev, rem)

        # NR-02 — data protection policy on the invocation log group. The subtle one.
        p = m.probe("log_group_dpp")
        if p.ok:
            if p.data.get("has_policy"):
                st, ev, rem = "met", (
                    f"A data protection policy is attached to {p.data.get('log_group')}."
                ), None
            else:
                st = "not_met"
                ev = (
                    f"{p.data.get('log_group')} exists and has NO data protection policy. "
                    "The API returned HTTP 200 with an empty body, which is this API's way "
                    "of confirming absence — a nonexistent group raises "
                    "ResourceNotFoundException instead, so this is a measurement."
                )
                rem = (
                    "Attach a CloudWatch Logs data protection policy to the invocation log "
                    "group to mask credentials and personal identifiers in prompts and "
                    "completions before they are retained."
                )
            add("NR-02", "CloudWatch Logs data protection policy on the invocation log group",
                "BP01-2", "high", p, st, ev, rem)
        else:
            # Spelled out rather than left to the generic branch, because the common
            # failure here is a MISSING GROUP, which is a different finding from a denial.
            missing = p.error_code == "ResourceNotFoundException"
            out.append(PostureControl(
                id="NR-02",
                name="CloudWatch Logs data protection policy on the invocation log group",
                agentsec05_step="BP01-2", status="cannot_determine", severity="high",
                evidence=_safe(
                    f"Log group {p.data.get('log_group')} was not found, so no policy can be "
                    "read from it. That is not the same as the group having no policy — and it "
                    "means there is no CloudWatch destination to protect (see NR-01)."
                    if missing else
                    f"Not measured: {p.why}. This is not evidence that the control is absent."
                ),
                evidence_source=_safe(p.call),
                remediation=_safe(
                    "Enable the CloudWatch Logs destination for invocation logging first, then "
                    "attach a data protection policy to it."
                ) if missing else None,
            ))

        # NR-03 — account-level data protection policy, both regions.
        p = m.probe("account_dpp")
        per = p.data.get("per_region") or {}
        with_policy = [r for r, n in per.items() if n]
        ev = "; ".join(
            f"{r}: {n if n is not None else 'unreadable'} account-level DATA_PROTECTION_POLICY"
            for r, n in per.items()
        ) or "no region read"
        if len(with_policy) == len(per) and per:
            st, rem = "met", None
        elif with_policy:
            st, rem = "partial", "Extend the account-level data protection policy to the remaining region."
        else:
            st, rem = "not_met", (
                "Add an account-level CloudWatch Logs data protection policy so new log "
                "groups are masked by default instead of per-group opt-in."
            )
        add("NR-03", "Account-level CloudWatch Logs data protection policy", "BP01-2",
            "medium", p, st, ev, rem)

        # ── S3 artifact store ──────────────────────────────────────────────────────
        #
        # When Bedrock reports no S3 destination there is no bucket to measure. That is a
        # measured absence of the artifact store itself (NR-01 answered), so these report
        # not_met against the bedrock probe rather than cannot_determine.
        bedrock_p = m.probe("bedrock_logging")
        has_bucket = bool(bedrock_p.ok and bedrock_p.data.get("bucket"))
        no_bucket_ev = (
            "No S3 destination is configured for invocation logging, so there is no "
            "long-term artifact bucket for this control to apply to."
        )

        # NR-04 — versioning. The second empty-body case.
        if has_bucket:
            p = m.probe("s3_versioning")
            if p.ok:
                status_val = p.data.get("status")
                if status_val == "Enabled":
                    st, ev, rem = "met", f"Versioning Enabled on {p.data.get('bucket')}.", None
                elif status_val == "Suspended":
                    st = "partial"
                    ev = (
                        f"Versioning is Suspended on {p.data.get('bucket')} — it was enabled "
                        "once, so existing versions survive, but new overwrites are no longer "
                        "versioned."
                    )
                    rem = "Re-enable versioning on the artifact bucket."
                else:
                    st = "not_met"
                    ev = (
                        f"Versioning was NEVER enabled on {p.data.get('bucket')}. "
                        "get-bucket-versioning returned HTTP 200 with an empty body, which for "
                        "this API is the confirmation of never-enabled rather than a failed call "
                        "(a Suspended bucket returns Status=Suspended). MFADelete: "
                        f"{p.data.get('mfa_delete') or 'not set'}."
                    )
                    rem = (
                        "Enable versioning on the artifact bucket; without it an overwrite "
                        "destroys the prior decision artifact with no recoverable copy."
                    )
            else:
                st, ev, rem = "not_met", "", None
            add("NR-04", "S3 versioning on the invocation-log bucket", "BP01-3", "high", p, st, ev, rem)

            # NR-05 — does the bucket policy deny delete and overwrite?
            p = m.probe("s3_policy")
            if p.ok:
                if not p.data.get("present"):
                    st = "not_met"
                    ev = "No bucket policy is attached (NoSuchBucketPolicy), so nothing denies delete or overwrite."
                    rem = "Attach a bucket policy that denies s3:DeleteObject and object overwrite to every principal except the log-archive administrator."
                else:
                    dd, do = bool(p.data.get("denies_delete")), bool(p.data.get("denies_overwrite"))
                    st = "met" if (dd and do) else ("partial" if (dd or do) else "not_met")
                    ev = (
                        f"Bucket policy present with {p.data.get('statements')} statement(s). "
                        f"Explicit Deny on delete: {dd}. Explicit Deny on overwrite: {do}. "
                        "(Shape only — the policy text is not published because it names "
                        "principals and account ids.)"
                    )
                    rem = None if st == "met" else (
                        "Add explicit Deny statements for s3:DeleteObject* and object overwrite. "
                        "An Allow-only policy leaves the agent's own role able to erase its history."
                    )
            else:
                st, ev, rem = "not_met", "", None
            add("NR-05", "S3 bucket policy denies delete and overwrite", "BP01-3", "high", p, st, ev, rem)

            # NR-06 — Object Lock. EXISTENCE IS NOT COVERAGE: the bucket-level flag is
            # the precondition for immutability, not immutability. It is possible to
            # hold `ObjectLockEnabled: Enabled` over a bucket where not one stored
            # version is retained, and the previous revision of this control reported
            # that as "met" — including when no default retention was configured at
            # all, which it printed as "retention not set" next to a green verdict.
            p = m.probe("s3_object_lock")
            if p.ok:
                if p.data.get("enabled"):
                    mode = p.data.get("mode")
                    # UNIT OR NOTHING. This was `days or years`, which printed a bare
                    # number: a GOVERNANCE default retention of 120 DAYS and one of 120
                    # YEARS both rendered as "default retention 120". That is a 365x
                    # difference in the claim being made to an auditor, carried by a
                    # string that cannot express it. The period is never published
                    # without its unit.
                    days, years = p.data.get("days"), p.data.get("years")
                    if days:
                        period = f"{days} day(s)"
                    elif years:
                        period = f"{years} year(s)"
                    else:
                        period = "not set"
                    sampled = int(p.data.get("coverage_sampled") or 0)
                    retained = int(p.data.get("coverage_retained") or 0)
                    unretained = int(p.data.get("coverage_unretained") or 0)
                    unmeasured = int(p.data.get("coverage_unmeasured") or 0)
                    list_err = p.data.get("coverage_list_error_code")
                    cov = (
                        f"Retention coverage over {sampled} sampled stored version(s): "
                        f"{retained} retained, {unretained} not retained, "
                        f"{unmeasured} unmeasured."
                    )
                    # THE SAMPLE IS NOT THE ESTATE. `coverage_truncated` says the bucket
                    # holds more versions than the bounded sample could reach, and it was
                    # measured and then dropped on the floor here - so a 50-of-15,897
                    # sample published "50 not retained" with nothing to stop a reader
                    # taking 50 for the population. Same error as the bucket flag standing
                    # in for retention, one level up: a sample standing in for the estate.
                    if p.data.get("coverage_truncated"):
                        cov += (
                            f" The sample is bounded at {sampled} version(s) and the bucket "
                            "holds MORE than were sampled, so these counts are a lower "
                            "bound on the work outstanding, not a census of the estate."
                        )

                    if not p.data.get("default_retention_set"):
                        # Enabled with no (Mode + period) pair retains nothing. This is
                        # the state that used to read as met.
                        st = "partial"
                        ev = (
                            "Object Lock is ENABLED on the bucket but no default retention "
                            "is configured, so a newly delivered log object is retained for "
                            "nothing. The bucket flag makes WORM possible; by itself it "
                            f"locks no object. {cov}"
                        )
                        rem = (
                            "Set a default retention on the bucket: GOVERNANCE mode plus "
                            f"{_DEFAULT_RETENTION_DAYS} days, which is the period the "
                            "sibling sink already uses (see _DEFAULT_RETENTION_DAYS - the "
                            "number is matched to a measurement, not chosen). Governance "
                            "mode keeps a privileged role able to lift a hold; compliance "
                            "mode cannot be undone by anyone, including the account root."
                        )
                    elif list_err:
                        st = "cannot_determine"
                        ev = (
                            f"Object Lock is enabled, mode {mode}, default retention "
                            f"{period}. Whether stored versions are actually retained was "
                            f"NOT measured: the version listing failed ({list_err}). "
                            "Configuration present; coverage unknown."
                        )
                        rem = None
                    elif sampled == 0:
                        st = "partial"
                        ev = (
                            f"Object Lock is enabled, mode {mode}, default retention "
                            f"{period}, and the bucket holds no object versions to retain. "
                            "The control is configured ahead of the data, which is the "
                            "right order, but no retained evidence exists yet."
                        )
                        rem = None
                    elif retained == 0:
                        st = "partial"
                        ev = (
                            f"Object Lock is enabled, mode {mode}, default retention "
                            f"{period}, and NONE of the sampled stored versions carries "
                            "retention. A default retention applies only to objects written "
                            "after it was set — it is not retroactive — so history that "
                            f"predates it stays deletable. {cov}"
                        )
                        rem = (
                            "Apply retention to the existing versions that must be preserved "
                            "(PutObjectRetention, or an S3 Batch Operations job for the whole "
                            "prefix). Enabling the bucket flag did not protect them."
                        )
                    elif unretained or unmeasured:
                        st = "partial"
                        ev = (
                            f"Object Lock enabled, mode {mode}, default retention {period}, "
                            f"and retention is present but not complete. {cov}"
                        )
                        rem = (
                            "Apply retention to the remaining versions, and confirm the "
                            "unmeasured ones rather than assuming them protected."
                        )
                    else:
                        st = "met"
                        ev = (
                            f"Object Lock enabled, mode {mode}, default retention {period}, "
                            f"and every sampled stored version carries retention. {cov}"
                        )
                        rem = None
                else:
                    st = "not_met"
                    ev = (
                        "Object Lock is not configured on the artifact bucket "
                        "(ObjectLockConfigurationNotFoundError, which for this call is the "
                        "confirmation of absence)."
                    )
                    rem = (
                        "BP01 step 4 allows either bucket-policy protection or Object Lock. With "
                        "NR-05 also absent, neither retention-protection model is in place; "
                        "consider governance mode (compliance mode is irreversible)."
                    )
            else:
                st, ev, rem = "not_met", "", None
            add("NR-06", "S3 Object Lock on the invocation-log bucket", "BP01-4", "medium", p, st, ev, rem)

            # NR-07 — default encryption, and whether the key is customer-managed.
            p = m.probe("s3_encryption")
            if p.ok:
                alg = p.data.get("algorithm")
                if not alg:
                    st, ev = "not_met", "No default encryption is configured on the artifact bucket."
                    rem = "Set default encryption to a customer-managed KMS key with rotation enabled."
                elif p.data.get("customer_managed_key"):
                    st, ev, rem = "met", (
                        f"Default encryption {alg} with a customer-managed KMS key; "
                        f"S3 Bucket Keys {'on' if p.data.get('bucket_key_enabled') else 'off'}."
                    ), None
                else:
                    st = "partial"
                    ev = (
                        f"Default encryption is {alg}, which is an AWS-managed key, not a "
                        "customer-managed KMS key. Encrypted at rest, but AVA's own key policy "
                        "does not gate access to the evidence."
                    )
                    rem = (
                        "BP01 step 12 asks for customer-managed KMS keys with rotation on every "
                        "logging destination; switch the bucket to SSE-KMS with a CMK."
                    )
            else:
                st, ev, rem = "not_met", "", None
            add("NR-07", "Customer-managed KMS encryption on the invocation-log bucket",
                "BP01-12", "medium", p, st, ev, rem)

            # NR-08 — lifecycle tiering.
            p = m.probe("s3_lifecycle")
            if p.ok:
                rules = p.data.get("rules") or 0
                if not rules:
                    st = "not_met"
                    ev = (
                        "No lifecycle configuration on the artifact bucket "
                        "(NoSuchLifecycleConfiguration), so nothing tiers or expires objects."
                    )
                    rem = "Add lifecycle rules transitioning to S3 Standard-IA then Glacier per the retention tier."
                elif p.data.get("has_archive_tier"):
                    st, ev, rem = "met", (
                        f"{rules} lifecycle rule(s), {p.data.get('transitions')} transition(s) to "
                        f"{', '.join(p.data.get('storage_classes') or [])}."
                    ), None
                else:
                    st, ev = "partial", (
                        f"{rules} lifecycle rule(s) but no archive-tier transition "
                        f"(classes seen: {', '.join(p.data.get('storage_classes') or []) or 'none'})."
                    )
                    rem = "Add a Glacier / Deep Archive transition for the long-term compliance tier."
            else:
                st, ev, rem = "not_met", "", None
            add("NR-08", "S3 lifecycle tiering on the invocation-log bucket", "BP01-11", "low", p, st, ev, rem)
        else:
            for cid, nm, step, sev in (
                ("NR-04", "S3 versioning on the invocation-log bucket", "BP01-3", "high"),
                ("NR-05", "S3 bucket policy denies delete and overwrite", "BP01-3", "high"),
                ("NR-06", "S3 Object Lock on the invocation-log bucket", "BP01-4", "medium"),
                ("NR-07", "Customer-managed KMS encryption on the invocation-log bucket", "BP01-12", "medium"),
                ("NR-08", "S3 lifecycle tiering on the invocation-log bucket", "BP01-11", "low"),
            ):
                add(cid, nm, step, sev, bedrock_p, "not_met", no_bucket_ev,
                    "Add an S3 destination to Bedrock model invocation logging first.")

        # NR-09 — CloudTrail log file validation. The real cryptographic control.
        p = m.probe("cloudtrail")
        d = p.data
        if p.ok:
            trails = d.get("trails") or 0
            validated = d.get("validated") or 0
            if not trails:
                st, ev = "not_met", "No CloudTrail trails exist, so there is no tamper-evident API audit trail."
                rem = "Create a multi-region organization trail with log file validation enabled."
            else:
                st = "met" if validated == trails and (d.get("logging") or 0) == trails else (
                    "partial" if validated else "not_met"
                )
                ev = (
                    f"{trails} trail(s): {', '.join(d.get('names') or [])}. "
                    f"LogFileValidationEnabled on {validated}/{trails}; "
                    f"IsMultiRegionTrail on {d.get('multi_region')}/{trails}; "
                    f"IsOrganizationTrail on {d.get('organization')}/{trails}; "
                    f"IsLogging on {d.get('logging')}/{trails}; "
                    f"digest files delivered for {d.get('digests')}/{trails}. "
                    "Digest delivery is the observable proof that SHA-256/RSA validation is "
                    "actually producing verifiable evidence, not merely switched on."
                )
                rem = None if st == "met" else (
                    "Enable log file validation (and logging) on every trail — without the digest "
                    "files there is no cryptographic proof a delivered log was not altered."
                )
                if d.get("status_unreadable"):
                    ev += f" ({d['status_unreadable']} trail status(es) unreadable.)"
        else:
            st, ev, rem = "not_met", "", None
        add("NR-09", "CloudTrail log file validation", "BP01-9", "high", p, st, ev, rem)

        # NR-10 — retention on the invocation and span groups.
        p = m.probe("log_groups")
        d = p.data
        if p.ok:
            inv, span = d.get("invocation"), d.get("span")
            parts: List[str] = []
            good = bad = unknown = 0
            for label, grp, nm in (("invocation", inv, d.get("invocation_group")), ("span", span, d.get("span_group"))):
                if grp is None:
                    parts.append(f"{nm}: group not present")
                    bad += 1
                    continue
                r = grp.get("retention_days")
                # The group IS present here (the `grp is None` case returned above), so a
                # missing `storedBytes` is an AWS omission, not an absent group. `or 0`
                # published it as "0 bytes stored" — a volume measurement AVA does not
                # hold, in evidence an auditor is told they can re-run. Status is unmoved
                # either way: it is derived from `r` alone.
                parts.append(
                    f"{nm}: retention {r if r else 'never expire'}, holding "
                    f"{_bytes_held(grp.get('stored_bytes'))}"
                )
                if r:
                    good += 1
                else:
                    unknown += 1
            st = _all_or_nothing(good, bad, unknown)
            ev = "; ".join(parts) + (
                ". The lens puts the CloudWatch hot tier at 30-90 days, with longer "
                "retention living in S3 and Glacier (see NR-08)."
            )
            rem = None if st == "met" else (
                "Set an explicit retention on every evidence log group — 'never expire' is "
                "unbounded cost, and a missing group means that tier produces no evidence."
            )
        else:
            st, ev, rem = "not_met", "", None
        add("NR-10", "CloudWatch log group retention (invocation and span groups)",
            "BP01-11", "medium", p, st, ev, rem)

        # NR-11 — X-Ray destination and indexing rate.
        p = m.probe("xray")
        per = p.data.get("per_region") or {}
        if p.ok:
            parts = []
            full = partial_ = 0
            for region, row in per.items():
                pct = row.get("indexing_percent")
                parts.append(
                    f"{region}: destination {row.get('destination') or 'unknown'} "
                    f"({row.get('status') or 'unknown'}), indexing "
                    f"{pct if pct is not None else 'unreadable'}%"
                )
                if pct == 100:
                    full += 1
                elif pct:
                    partial_ += 1
            st = "met" if full == len(per) and per else ("partial" if (full or partial_) else "not_met")
            ev = "; ".join(parts) + (
                ". BP02 step 4 wants 100% of security-critical traces indexed; a 0% rate means "
                "spans are emitted but not retrievable for investigation."
            )
            rem = None if st == "met" else (
                "Raise the X-Ray indexing rate to 100% for security-critical operations in every "
                "region the estate runs in."
            )
            if p.data.get("errors"):
                ev += f" ({len(p.data['errors'])} region(s) unreadable.)"
        else:
            st, ev, rem = "not_met", "", None
        add("NR-11", "X-Ray trace segment destination and indexing rate", "BP02-4", "medium", p, st, ev, rem)

        # ── AVA's own audit tables ────────────────────────────────────────────────
        p = m.probe("audit_tables")
        rows: List[Dict[str, Any]] = list(p.data.get("tables") or [])

        def _dim(key: str) -> Tuple[int, int, int, List[str]]:
            good = sum(1 for r in rows if r.get(key) is True)
            bad = [r["name"] for r in rows if r.get(key) is False]
            unknown = sum(1 for r in rows if r.get(key) is None)
            return good, len(bad), unknown, bad

        if p.ok and rows:
            g, b, u, names = _dim("pitr")
            st = _all_or_nothing(g, b, u)
            ev = (
                f"Point-in-time recovery ENABLED on {g}/{len(rows)} audit table(s) in "
                f"{m.control_region}; DISABLED on {b}"
                + (f" ({', '.join(names[:6])}{'…' if len(names) > 6 else ''})" if names else "")
                + (f"; {u} unreadable" if u else "")
                + ". Without PITR a bad write or an accidental truncation of the audit table is "
                "unrecoverable."
            )
            add("NR-12", "Point-in-time recovery on AVA's audit tables", "BP01-4", "high", p, st, ev,
                None if st == "met" else "Enable PITR on every table that holds audit evidence.")

            g, b, u, names = _dim("deletion_protection")
            st = _all_or_nothing(g, b, u)
            ev = (
                f"Deletion protection ENABLED on {g}/{len(rows)} audit table(s); disabled on {b}"
                + (f" ({', '.join(names[:6])}{'…' if len(names) > 6 else ''})" if names else "")
                + (f"; {u} unreadable" if u else "")
                + ". A single DeleteTable call ends the evidence trail."
            )
            add("NR-13", "Deletion protection on AVA's audit tables", "BP01-4", "high", p, st, ev,
                None if st == "met" else "Enable DeletionProtectionEnabled on every audit table.")

            g, b, u, names = _dim("ttl_absent")
            st = _all_or_nothing(g, b, u)
            ttl_on = [r for r in rows if r.get("ttl_absent") is False]
            ttl_detail = ", ".join(
                "{}:{}".format(r.get("name"), r.get("ttl_attribute") or "attribute?")
                for r in ttl_on[:6]
            )
            ev = (
                f"No TTL on {g}/{len(rows)} audit table(s). TTL ENABLED on {b}"
                + (f" ({ttl_detail})" if ttl_detail else "")
                + (f"; {u} unreadable" if u else "")
                + ". Polarity is inverted here on purpose: a TTL on an audit table silently "
                "expires evidence with no deletion event to review, so TTL-absent is the "
                "passing state."
            )
            add("NR-14", "No TTL silently expiring audit evidence", "BP01-11", "high", p, st, ev,
                None if st == "met" else (
                    "Remove the TTL from tables holding audit evidence, or move the expiring data "
                    "to a separate non-evidence table."
                ))
        else:
            for cid, nm, step in (
                ("NR-12", "Point-in-time recovery on AVA's audit tables", "BP01-4"),
                ("NR-13", "Deletion protection on AVA's audit tables", "BP01-4"),
                ("NR-14", "No TTL silently expiring audit evidence", "BP01-11"),
            ):
                add(cid, nm, step, "high", p, "cannot_determine", "", None)

        # NR-15 — is the artifact store outside the agent's own account?
        p = m.probe("organizations")
        if p.ok:
            n = p.data.get("account_count") or 0
            archive_like = [
                nm for nm in (p.data.get("account_names") or [])
                if any(k in nm.lower() for k in ("log", "archive", "audit"))
            ]
            if n > 1 and archive_like:
                st, rem = "partial", (
                    "An account that looks like a Log Archive exists; confirm the artifact bucket "
                    "actually lives there and that the agent's role cannot delete from it."
                )
            elif n > 1:
                st, rem = "partial", (
                    "The organization has more than one account but none is named like a Log "
                    "Archive; align with the AWS Security Reference Architecture."
                )
            else:
                st, rem = "not_met", (
                    "Create a separate Log Archive account and deliver decision artifacts and "
                    "CloudTrail there. In a single account the agent's own operational role is "
                    "in the same blast radius as its evidence."
                )
            ev = (
                f"Organization has {n} account(s) "
                f"({p.data.get('active_accounts')} active), feature set "
                f"{p.data.get('feature_set') or 'unknown'}. "
                f"Accounts named like a log archive: {len(archive_like)}. "
                "Account ids are deliberately not published; the count is what the control needs."
            )
        else:
            st, ev, rem = "not_met", "", None
        add("NR-15", "Decision artifacts stored outside the agent's own account", "BP01-3", "high", p, st, ev, rem)

        # NR-16 — queryable artifact index (Athena/Glue).
        p = m.probe("glue")
        if p.ok:
            c = p.data.get("crawlers") or 0
            db = p.data.get("databases") or 0
            # The crawler is the load-bearing half. A Data Catalog database on its own does
            # not index the artifact bucket — and the one that usually exists here is
            # CloudTrail Lake's own `aws:cloudtrail`, created by a different feature
            # entirely. Scoring `partial` off a database count would put the status in
            # contradiction with its own evidence sentence.
            st = "met" if (c and db) else ("partial" if c else "not_met")
            ev = (
                f"{db} Glue database(s), {c} crawler(s) in {m.govern_region}. "
                "Without a crawler over the artifact bucket there is no Athena-queryable index, "
                "so an investigation has to scan raw S3 objects."
            )
            rem = None if st == "met" else (
                "Point a Glue crawler at the artifact bucket and register the resulting tables so "
                "Athena can answer investigation queries in minutes."
            )
        else:
            st, ev, rem = "not_met", "", None
        add("NR-16", "Decision artifacts are queryable (Athena / Glue index)", "BP01-10", "medium", p, st, ev, rem)

        # NR-17 — drift alarms on evaluation scores.
        p = m.probe("eval_alarms")
        if p.ok:
            n = p.data.get("agent_eval_alarms") or 0
            total = p.data.get("alarms_total") or 0
            st = "met" if n else "not_met"
            ev = (
                f"{n} CloudWatch alarm(s) on a Bedrock/AgentCore/evaluation metric, out of "
                f"{total} metric alarm(s) in {m.govern_region}. The total is shown so '0' reads "
                "as 'they alarm on plenty, just not on agent behaviour' rather than 'alarming is off'."
            )
            rem = None if n else (
                "Publish AgentCore Evaluations scores to CloudWatch and alarm on score drift; "
                "without it behavioural regression is only visible retrospectively."
            )
        else:
            st, ev, rem = "not_met", "", None
        add("NR-17", "Drift alarms on agent evaluation scores", "BP01-8", "medium", p, st, ev, rem)

        # ── authorization decisions (NR-18..21) ───────────────────────────────────────
        # Added because a policy LAYER and an ENFORCED policy layer are different things,
        # and nothing here distinguished them. All four read one probe.
        p = m.probe("agent_authz")
        d = p.data

        # NR-18 — is any policy engine actually in a request path?
        if p.ok:
            eng = d.get("engines") or 0
            att = d.get("gateways_with_engine") or 0
            gws = d.get("gateways") or 0
            if eng and not att:
                st = "not_met"
                ev = (
                    f"{eng} policy engine(s) with {d.get('engine_policies') or 0} policy(ies) "
                    f"exist, and NONE of the {gws} gateway(s) has a policyEngineConfiguration. "
                    "The policies are therefore unreachable: nothing evaluates them on any "
                    "request. Policy count is not evidence of enforcement."
                )
                rem = (
                    "Attach the engine with update-gateway --policy-engine-configuration. "
                    "Measured 2026-10-07, doing so required bedrock-agentcore:AuthorizeAction "
                    "and PartiallyAuthorizeActions on BOTH the engine and the gateway ARNs, and "
                    "it took the gateway from 9 advertised tools to 0 because the engine's "
                    "policies forbid any request without a guardrail. Test behind a probe first."
                )
            elif att:
                st = "met" if (d.get("enforce_mode_gateways") or 0) == att else "partial"
                ev = (
                    f"{att} of {gws} gateway(s) reference a policy engine; "
                    f"{d.get('enforce_mode_gateways') or 0} in ENFORCE mode."
                )
                rem = None if st == "met" else (
                    "A gateway attached in a non-ENFORCE mode logs decisions without acting "
                    "on them; promote to ENFORCE once the deny rate is understood."
                )
            else:
                st = "not_met"
                ev = (
                    f"No policy engine exists in {m.govern_region} and {gws} gateway(s) are "
                    "present, so no agent authorization decision is being made at all."
                )
                rem = "Create a policy engine and attach it to the gateway(s) fronting agent tools."
        else:
            st, ev, rem = "not_met", "", None
        add("NR-18", "Agent authorization policy is in the request path",
            "BP01-6", "high", p, st, ev, rem)

        # NR-19 — schema validation on the Cedar store.
        if p.ok:
            stores = d.get("stores") or 0
            off = d.get("validation_off_stores") or 0
            if not stores:
                st, ev, rem = "not_met", (
                    f"No Cedar policy store in {m.govern_region}."
                ), "Create a policy store if agent authorization is to be expressed as Cedar."
            elif off:
                st = "not_met"
                ev = (
                    f"{off} of {stores} policy store(s) are NOT in STRICT validation mode, so a "
                    "policy referencing an entity, action or context attribute the schema never "
                    "declared is accepted silently."
                )
                rem = (
                    "Set validationSettings.mode=STRICT. Declare any missing attribute FIRST: "
                    "with STRICT on, put-schema validates existing policies and will refuse a "
                    "schema that invalidates them."
                )
            else:
                st, ev, rem = "met", (
                    f"All {stores} policy store(s) are in STRICT validation mode."
                ), None
        else:
            st, ev, rem = "not_met", "", None
        add("NR-19", "Cedar policy store enforces schema validation",
            "BP01-6", "medium", p, st, ev, rem)

        # NR-20 — policies that will error at evaluation rather than decide.
        if p.ok:
            bad = d.get("policies_with_undeclared_attrs") or 0
            tot = d.get("store_policies") or 0
            attrs = d.get("undeclared_attrs") or []
            if not tot:
                st, ev, rem = "not_met", "No Cedar policies to evaluate.", None
            elif bad:
                st = "not_met"
                ev = (
                    f"{bad} of {tot} policy(ies) reference context attribute(s) the schema does "
                    f"not declare ({', '.join(attrs)}). When a caller omits one, Cedar raises "
                    "while evaluating, the policy is skipped, and the request is DENIED with no "
                    "determining policy — a denial that looks identical to a rule-based deny "
                    "unless the caller inspects the errors field."
                )
                rem = (
                    "Declare the attribute in the schema AND guard each dereference with "
                    "`context has <attr> &&`. Cedar's && short-circuits, so the guard converts "
                    "an evaluation error into a clean, attributable deny."
                )
            else:
                st, ev, rem = "met", (
                    f"All {tot} policy(ies) reference only schema-declared context attributes, "
                    "so no decision can fail by raising instead of deciding."
                ), None
        else:
            st, ev, rem = "not_met", "", None
        add("NR-20", "Cedar policies decide rather than error",
            "BP01-6", "high", p, st, ev, rem)

        # NR-21 — can a decision be attributed to a real identity?
        if p.ok:
            stores = d.get("stores") or 0
            none_src = d.get("stores_without_identity_source") or 0
            if not stores:
                st, ev, rem = "not_met", "No Cedar policy store to bind an identity source to.", None
            elif none_src:
                st = "not_met"
                ev = (
                    f"{none_src} of {stores} policy store(s) have NO identity source, so the "
                    "principal in every decision is whatever the caller asserts rather than an "
                    "identity an IdP vouched for. Non-repudiation needs the latter."
                )
                rem = (
                    "Bind an identity source (Cognito or OIDC) and evaluate with "
                    "IsAuthorizedWithToken, so the principal is derived from a verified token."
                )
            else:
                st, ev, rem = "met", (
                    f"All {stores} policy store(s) have an identity source, so decision "
                    "principals are IdP-verified."
                ), None
        else:
            st, ev, rem = "not_met", "", None
        add("NR-21", "Authorization decisions bind to a verified identity",
            "BP02-2", "high", p, st, ev, rem)

        return out

    # ── conformance ────────────────────────────────────────────────────────────────

    def get_conformance(self) -> AgentSec05ConformanceResponse:
        """AVA's AGENTSEC05 conformance, derived from the measured posture. Never raises."""
        try:
            m = self._measure()
        except Exception as exc:  # pragma: no cover - defensive
            return AgentSec05ConformanceResponse(
                maturity_level=None,
                maturity_note=(
                    f"Nothing was measured ({_error_code(exc)}), so no maturity level is "
                    "derived. A level asserted without evidence is the thing this endpoint "
                    "exists to replace."
                ),
                capability_intent=[], bp01_steps=[], bp02_steps=[], hop_coverage=[],
                live=False, source="unavailable",
                note="No AWS read answered.",
            )

        posture = self.get_posture()
        by_id = {c.id: c for c in posture.controls}

        def status_of(*ids: str) -> str:
            return _rollup([by_id[i].status for i in ids if i in by_id])

        bp01 = self._bp01_steps(m, by_id, status_of)
        bp02 = self._bp02_steps(m, by_id, status_of)
        intent = self._capability_intent(m, by_id, status_of)
        hops = self._hop_coverage(m, by_id)
        level, level_note = self._derive_maturity(m, by_id)

        note_bits: List[str] = [
            "Step statuses are derived from the measured posture controls, not asserted; each "
            "step's `source` names the AWS call behind it, or says why no call can answer it.",
        ]
        if m.unmeasured:
            note_bits.append(
                f"{len(m.unmeasured)} AWS read(s) did not answer ({', '.join(m.unmeasured)}), so "
                "the steps that depend on them are cannot_determine."
            )
        unmeasurable = sum(1 for s in (*bp01, *bp02) if s.status == "not_measurable")
        note_bits.append(
            f"{unmeasurable} of {len(bp01) + len(bp02)} implementation steps are "
            "not_measurable from AWS configuration alone — they live in agent code or in "
            "documented process. They are listed rather than dropped so the checklist is not "
            "quietly shortened."
        )
        # Three buckets that add to the total, stated on the wire so a reader never has to
        # infer "unknown" as the remainder of two. traced + untraced + unknown == len(hops).
        traced = sum(1 for h in hops if h.coverage in ("full", "partial"))
        untraced = sum(1 for h in hops if h.coverage == "none")
        unknown_hops = sum(1 for h in hops if h.coverage == "unknown")
        note_bits.append(
            f"Hop coverage: {traced} traced (full or partial), {untraced} untraced, "
            f"{unknown_hops} unknown, of {len(hops)} boundaries — the three add to the "
            "total. Only the untraced rows are findings. An `unknown` row is a boundary no "
            "AWS configuration call can settle, or one whose read did not answer, and is "
            "never counted as untraced."
        )

        return self._scrubbed(AgentSec05ConformanceResponse(
            maturity_level=level,
            maturity_note=_safe(level_note),
            capability_intent=intent,
            bp01_steps=bp01,
            bp02_steps=bp02,
            hop_coverage=hops,
            live=m.live,
            source=(
                "derived from live-aws-config posture (bedrock, logs, s3, cloudtrail, xray, "
                "dynamodb, organizations, glue, cloudwatch) scored against AWS Well-Architected "
                "Agentic AI Lens AGENTSEC05"
            ) if m.live else "unavailable",
            note=" ".join(note_bits),
        ))

    def _bp01_steps(self, m: Measurement, by_id: Mapping[str, PostureControl], status_of) -> List[ConformanceStep]:
        titles = dict(BP01_STEP_TITLES)

        def step(key: str, status: str, evidence: str, source: str) -> ConformanceStep:
            return ConformanceStep(
                step=key, title=titles[key], status=status,
                evidence=_safe(evidence), source=_safe(source),
            )

        def ev(*ids: str) -> str:
            return " | ".join(f"{i}: {by_id[i].evidence}" for i in ids if i in by_id)

        def src(*ids: str) -> str:
            return " ; ".join(f"{i} <- {by_id[i].evidence_source}" for i in ids if i in by_id)

        lg = m.probe("log_groups")
        bl = m.probe("bedrock_logging")

        # BP01-5's evidence has FOUR renderings because the span group has four states,
        # and three of them used to collapse into the single string "present with 0 bytes
        # stored": the group absent, the group present holding a measured zero, and the
        # group present with a `storedBytes` AWS never sent. The first of those also
        # asserted "present" and "Traces ARE being captured" about a group the read had
        # just reported missing, and carried the "Scored partial" sentence while the
        # status said not_met. Each state now says only what was measured.
        span_bytes_01 = _span_bytes(lg)
        if not lg.ok:
            bp01_5_ev = f"Not measured: {lg.why}."
        elif lg.data.get("span") is None:
            bp01_5_ev = (
                f"AgentCore span group {lg.data.get('span_group')} is NOT PRESENT: the read "
                "answered and the group does not exist. That is a measured absence of span "
                "data rather than an unread field, and it is why this step is not_met and "
                f"not partial. {lg.data.get('runtime_groups')} runtime log group(s) and "
                f"{lg.data.get('memory_groups')} memory log group(s) do exist."
            )
        else:
            bp01_5_ev = (
                f"AgentCore span group {lg.data.get('span_group')} present, holding "
                f"{_bytes_held(span_bytes_01)}. "
                + (
                    "AWS returned the group with no `storedBytes` field, so the volume is "
                    "UNMEASURED — not a zero, and not evidence in either direction about "
                    "whether traces are flowing. "
                    if span_bytes_01 is None
                    else "Traces ARE being captured. " if span_bytes_01
                    else "A measured zero, not a missing value: nothing has been written "
                         "where AVA reads spans. "
                )
                + f"{lg.data.get('runtime_groups')} runtime log group(s) and "
                f"{lg.data.get('memory_groups')} memory log group(s). Scored partial, not "
                "met, because the step also asks for the full decision context to be "
                "written to a dedicated S3 artifact store at each significant decision "
                "point, and NR-04/NR-05 show that store is not append-only."
            )

        steps = [
            step("BP01-1", status_of("NR-01"), ev("NR-01"), src("NR-01")),
            step(
                "BP01-2", status_of("NR-02", "NR-03"), ev("NR-02", "NR-03")
                + " | The other half of this step — write-time masking inside agent code for "
                "destinations that do not mask themselves, notably S3 — is not measurable from "
                "AWS configuration.",
                src("NR-02", "NR-03") + " ; the agent-code half: no API exposes it",
            ),
            step("BP01-3", status_of("NR-15", "NR-04", "NR-05"), ev("NR-15", "NR-04", "NR-05"),
                 src("NR-15", "NR-04", "NR-05")),
            step("BP01-4", status_of("NR-06", "NR-05", "NR-12", "NR-13"),
                 ev("NR-06", "NR-05", "NR-12", "NR-13"), src("NR-06", "NR-05", "NR-12", "NR-13")),
            step(
                "BP01-5",
                # VERDICT UNCHANGED, and `runtime_groups` is deliberately gone from this
                # expression along with the `or 0` that wrapped it. Both halves were
                # checked before removing it. (1) `_probe_log_groups` sets
                # `runtime_groups` to a `len()` on every path where `ok` is True, so the
                # `or 0` could never fire. (2) Both arms of the old conditional returned
                # "partial" whenever `span` was truthy, so the count could not move the
                # verdict even if it had fired: not_met iff the group was absent, partial
                # otherwise. It was an `or 0` sitting on an unmeasured-count path with no
                # behaviour behind it — exactly the shape that gets copied into a path
                # where it DOES matter. Presence of the span GROUP is what this step
                # scores, and `is None` reads that directly.
                "cannot_determine" if not lg.ok else (
                    "not_met" if lg.data.get("span") is None else "partial"
                ),
                bp01_5_ev,
                lg.call,
            ),
            step(
                "BP01-6", "not_measurable",
                "Whether every artifact carries its initiating source (human session, event id, "
                "alarm ARN, calling agent id) is a property of the log RECORDS, not of any "
                "configuration.",
                "Not measurable here by design: verifying it requires reading log event bodies, "
                "and this surface publishes configuration and counts only — it never reads "
                "prompt, completion or log content.",
            ),
            step(
                "BP01-7",
                "cannot_determine" if not bl.ok else ("partial" if bl.data.get("bucket") else "not_met"),
                (
                    f"S3 delivery keyPrefix is "
                    f"{repr(bl.data.get('key_prefix')) if bl.data.get('key_prefix') else 'not set'}, "
                    "so objects land under Bedrock's own AWSLogs/<account>/"
                    "BedrockModelInvocationLogs/<region>/<date>/ layout. That is consistent and "
                    "predictable, but it is not the agentId / sessionId / timestamp / decisionType "
                    "schema this step asks for."
                ) if bl.ok and bl.data.get("bucket") else (
                    "No S3 artifact destination is configured, so no key schema applies."
                    if bl.ok else f"Not measured: {bl.why}."
                ),
                bl.call,
            ),
            step("BP01-8", status_of("NR-17"),
                 ev("NR-17") + (
                     f" | {m.probe('log_groups').data.get('evaluation_groups')} AgentCore "
                     "evaluation log group(s) exist, so evaluations have run; the missing half is "
                     "the alarm on score drift."
                     if m.probe("log_groups").ok else ""
                 ),
                 src("NR-17") + f" ; {m.probe('log_groups').call}"),
            step("BP01-9", status_of("NR-09"), ev("NR-09"), src("NR-09")),
            step("BP01-10", status_of("NR-16"),
                 ev("NR-16") + " | The step's second half — documenting standard investigation "
                 "queries for common security scenarios — is a process artifact.",
                 src("NR-16") + " ; documented-queries half: not measurable from any API"),
            step("BP01-11", status_of("NR-08", "NR-10", "NR-14"), ev("NR-08", "NR-10", "NR-14"),
                 src("NR-08", "NR-10", "NR-14")),
            step("BP01-12", status_of("NR-07"),
                 ev("NR-07") + " | KMS key rotation state is not read here because no "
                 "customer-managed key is in use on the artifact bucket to rotate.",
                 src("NR-07")),
        ]
        return steps

    def _bp02_steps(self, m: Measurement, by_id: Mapping[str, PostureControl], status_of) -> List[ConformanceStep]:
        titles = dict(BP02_STEP_TITLES)
        lg = m.probe("log_groups")
        xr = m.probe("xray")

        def step(key: str, status: str, evidence: str, source: str) -> ConformanceStep:
            return ConformanceStep(
                step=key, title=titles[key], status=status,
                evidence=_safe(evidence), source=_safe(source),
            )

        span = (lg.data.get("span") or {}) if lg.ok else {}
        span_bytes = _span_bytes(lg)
        return [
            step(
                "BP02-1",
                # VERDICT CHANGED, for the one state where the old expression read an
                # unmeasured value as an absence. `span.get("stored_bytes")` was tested
                # for truthiness, so a span group that IS present and for which AWS
                # returned no `storedBytes` scored not_met — "we looked and there is no
                # span data" — off a byte count that was never sent. That is a
                # manufactured finding, on the very field `_hop_coverage` below
                # deliberately keeps as None. Unmeasured can score neither met nor
                # not_met, so it is cannot_determine. A measured zero (group absent, or
                # group present and empty) still scores not_met exactly as before, and a
                # measured volume still scores met.
                "cannot_determine" if span_bytes is None else ("met" if span_bytes else "not_met"),
                (
                    f"{lg.data.get('span_group')} holds {_bytes_held(span_bytes)} of span "
                    f"data across {lg.data.get('runtime_groups')} AgentCore runtime group(s) "
                    f"and {lg.data.get('memory_groups')} memory group(s). "
                    + (
                        "AWS returned no `storedBytes` for that group, so whether "
                        "session/trace/span capture is running is UNMEASURED: the group "
                        "exists, and a group with no reported volume is not a group measured "
                        "empty."
                        if span_bytes is None
                        else "Session/trace/span capture is observably running." if span_bytes
                        else (
                            "Zero is the measurement, not a missing value: "
                            + ("the span group is not present at all."
                               if lg.data.get("span") is None
                               else "the group exists and is empty.")
                        )
                    )
                ) if lg.ok else f"Not measured: {lg.why}.",
                lg.call + "  (note: the span group is `aws/spans`, with NO leading slash — a "
                          "prefix query for `/aws/spans` returns an empty list, not an error)",
            ),
            step(
                "BP02-2", "not_measurable",
                "Whether non-AgentCore agents are instrumented with ADOT is a property of the "
                "agent's code and its OTEL exporter configuration.",
                "No AWS API reports which processes are ADOT-instrumented. Span volume in "
                "`aws/spans` proves SOMETHING is exporting, but not which agents are covered, so "
                "this is not inferred from it.",
            ),
            step(
                "BP02-3", "not_measurable",
                "Whether a correlation ID independent of the trace ID is propagated through SQS "
                "message attributes and EventBridge event detail is decided in application code.",
                "Not measurable from configuration: no API exposes message-attribute contents, and "
                "inspecting in-flight messages would mean reading payloads, which this surface "
                "does not do. This is the lens's top-listed anti-pattern, so it is reported as "
                "unknown rather than assumed either way.",
            ),
            step("BP02-4", status_of("NR-11"),
                 " | ".join(f"NR-11: {by_id[i].evidence}" for i in ("NR-11",) if i in by_id),
                 " ; ".join(f"NR-11 <- {by_id[i].evidence_source}" for i in ("NR-11",) if i in by_id)),
            step(
                "BP02-5",
                "cannot_determine" if not xr.ok else (
                    "partial" if any(
                        (r or {}).get("destination") == "CloudWatchLogs"
                        for r in (xr.data.get("per_region") or {}).values()
                    ) else "not_met"
                ),
                (
                    "Trace segment destination per region: "
                    + "; ".join(
                        f"{reg}={row.get('destination') or 'unknown'}"
                        for reg, row in (xr.data.get("per_region") or {}).items()
                    )
                    + ". A CloudWatchLogs destination is the Transaction Search path that backs "
                    "the service map and makes spans queryable from Logs Insights. Scored partial "
                    "because the step's second half — Logs Insights queries that detect anomalous "
                    "trace patterns — is a saved-query/process artifact no API enumerates as such."
                ) if xr.ok else f"Not measured: {xr.why}.",
                xr.call + " ; anomaly-query half: not measurable from any API",
            ),
            step(
                "BP02-6",
                "cannot_determine" if not lg.ok else ("met" if span.get("retention_days") else "not_met"),
                (
                    f"{lg.data.get('span_group')} retention: "
                    f"{span.get('retention_days') or 'never expire'} day(s). A trace retention "
                    "policy is configured."
                ) if lg.ok else f"Not measured: {lg.why}.",
                lg.call,
            ),
        ]

    def _capability_intent(self, m: Measurement, by_id: Mapping[str, PostureControl], status_of) -> List[ConformanceClause]:
        c = list(CAPABILITY_INTENT_CLAUSES)
        lg = m.probe("log_groups")
        # `captured` is a TRISTATE. None means the byte count was never measured — either
        # the read did not answer, or AWS returned the span group without a `storedBytes`
        # — and in that state neither "observed" nor "not observed" is a statement AVA
        # can make. `bool(lg.ok and (… or {}).get("stored_bytes"))` printed "not observed"
        # for BOTH unmeasured causes, which is a claim about an absence nobody observed.
        span_bytes = _span_bytes(lg)
        captured: Optional[bool] = None if span_bytes is None else bool(span_bytes)
        tamper = status_of("NR-04", "NR-05", "NR-06")
        outside = status_of("NR-15")
        queryable = status_of("NR-16")

        if captured is None:
            capture_word = (
                "NOT MEASURED — "
                + (
                    lg.failure_reason("logs:DescribeLogGroups") if not lg.ok
                    else "the span group is present and AWS returned no `storedBytes` for it"
                )
                + ", so neither `observed` nor `not observed` is a statement AVA can make"
            )
        else:
            capture_word = "observed" if captured else "not observed"

        # Why the clause's status says what it says, instead of one sentence asserting
        # that capture holds whatever was measured.
        capture_basis = (
            "the capture input is UNMEASURED, so this clause is cannot_determine rather "
            "than scored."
            if captured is None
            else "capture is the one that holds." if captured
            else "capture does not hold either — the span volume above is a measured zero. "
                 "This clause's status is derived from the tamper-evidence, scope and "
                 "queryability inputs only."
        )

        # VERDICT CHANGED for one state: capture unmeasured. The clause's own evidence
        # says it requires all four inputs, so a verdict reached while one of the four was
        # never measured is not a verdict about the clause — and `met` there would be a
        # pass claimed over a read that did not answer, which is the single thing this
        # module exists to prevent. cannot_determine dominates, as it does in `_rollup`.
        clause1_status = (
            "cannot_determine"
            if captured is None or "cannot_determine" in (tamper, outside, queryable)
            else ("met" if tamper == outside == queryable == "met" else "partial")
        )
        return [
            ConformanceClause(
                clause=c[0], status=clause1_status,
                evidence=_safe(
                    f"Capture: {capture_word} "
                    f"(invocation logging {by_id.get('NR-01').status if by_id.get('NR-01') else 'unknown'}, "
                    f"span volume {_bytes_held(span_bytes)}). "
                    f"Tamper-evident: {tamper} (NR-04 versioning, NR-05 deny-delete, NR-06 Object Lock). "
                    f"Outside the agent's operational scope: {outside} (NR-15). "
                    f"Queryable: {queryable} (NR-16). The clause requires all four; "
                    + capture_basis
                ),
            ),
            ConformanceClause(
                clause=c[1], status="not_measurable",
                evidence=_safe(
                    "Initiator attribution is a property of the log records, not of configuration. "
                    "See BP01-6: verifying it requires reading log event bodies, which this "
                    "surface does not do."
                ),
            ),
            ConformanceClause(
                clause=c[2], status="not_measurable",
                evidence=_safe(
                    "Correlation-ID survival across async boundaries is application behaviour. See "
                    "BP02-3. Reported unknown rather than assumed in either direction."
                ),
            ),
            ConformanceClause(
                clause=c[3], status=status_of("NR-02", "NR-03"),
                evidence=_safe(
                    f"NR-02: {by_id['NR-02'].evidence if 'NR-02' in by_id else 'unknown'} "
                    f"NR-03: {by_id['NR-03'].evidence if 'NR-03' in by_id else 'unknown'} "
                    "The S3 write-time masking half is not measurable from configuration."
                ),
            ),
            ConformanceClause(
                clause=c[4], status=_rollup([status_of("NR-09"), "partial"]),
                evidence=_safe(
                    f"API-action reconstruction: {status_of('NR-09')} — CloudTrail with log file "
                    "validation gives a tamper-evident record of what the agent's role DID. "
                    "Reasoning-chain reconstruction independent of the agent's own account depends "
                    "on clauses 1-3, two of which are not measurable, so this clause cannot be "
                    "scored met on evidence alone."
                ),
            ),
        ]

    def _hop_coverage(self, m: Measurement, by_id: Mapping[str, PostureControl]) -> List[HopCoverage]:
        """Per-boundary tracing coverage, in three buckets and never two.

        `coverage` has FOUR members, and the distance between two of them is the whole
        reason these rows exist:

          none     - MEASURED. The read answered, and the boundary it describes is not
                     traced. A finding an auditor can act on.
          unknown  - AVA holds no evidence either way, for one of two reasons: no AWS
                     configuration call can settle it (the A2A and async rows), or the
                     call that WOULD have settled it did not answer.

        That second reason is what this function used to get backwards. `d = lg.data if
        lg.ok else {}` blanked the dict when `describe-log-groups` FAILED; four `or 0`s
        then read the blank as zero; and three hops published `none` — a measured
        finding, rendered in rose under an "N hops have no audit trail" headline — off a
        read that never happened. On an audit record, manufacturing a finding is the same
        class of defect as manufacturing a pass, and a false finding is indistinguishable
        from the true ones sitting beside it.

        So the counts below are Optional and `None` means NOT READ. A measured zero is
        preserved and still scores `none`, because on this surface a zero IS the finding.
        `or 0` was wrong in both directions at once: it turned a failed read into a zero
        AND swallowed a real zero into the same indistinguishable default, so neither
        value could be recovered from the other.

        The two probes are scored independently. `log_groups` failing must not decide the
        Bedrock hop, and `bedrock_logging` failing must not decide the three log-group
        hops — one payload's liveness is never borrowed for another payload's verdict.
        There is consequently no all-or-nothing guard at the end any more: the old one
        only fired when BOTH probes failed, so a single-probe failure fell straight
        through it, and it published `none` six times under prose that denied measuring
        anything. Per-hop handling makes the guard both unnecessary and harmful.
        """
        lg = m.probe("log_groups")
        bl = m.probe("bedrock_logging")

        # None means NOT READ. 0 means read, and measured as zero. `or 0` collapsed those
        # two into one number; an `is None` test is what keeps them apart.
        runtime_groups: Optional[int] = lg.data.get("runtime_groups") if lg.ok else None
        memory_groups: Optional[int] = lg.data.get("memory_groups") if lg.ok else None
        span_group = lg.data.get("span_group") if lg.ok else None
        # `_span_bytes` is the one implementation of this three-way read, shared with the
        # step evidence and the capability clauses. It used to be inlined here and ONLY
        # here, which is how `… or 0` survived on the same field three functions away:
        # None unread, 0 measured-absent, N measured.
        span_bytes: Optional[int] = _span_bytes(lg)
        dests: Optional[int] = len(bl.data.get("destinations") or []) if bl.ok else None

        def _unread(probe: Probe, api: str) -> str:
            return (
                f"NOT MEASURED: {probe.failure_reason(api)}. `unknown`, not `none`: a read "
                "that did not answer has learned NOTHING about whether this boundary is "
                "traced, and absence of evidence is not evidence of absence. Re-run "
                f"`{probe.call}` with permission to get a verdict here."
            )

        lg_unread = _unread(lg, "logs:DescribeLogGroups")
        bl_unread = _unread(bl, "bedrock:GetModelInvocationLoggingConfiguration")

        # What was actually read for span volume, named so that an empty-because-the-reader
        # -is-span-only case cannot be mistaken for an empty-because-unread case.
        _span_only = (
            f"Note what was read: `{span_group}` only. AgentCore also emits to the "
            "per-agent runtime log group, and what lands there is OTLP LogRecords rather "
            "than spans, which a span-volume measurement does not see. So the finding is "
            "'no span data where AVA reads', which is the boundary AGENTSEC05 asks about, "
            "and not a claim that nothing whatsoever is emitted anywhere."
        )

        hop_caller = "caller -> agent (AgentCore Runtime InvokeAgentRuntime)"
        hop_model = "agent -> model (Bedrock InvokeModel / Converse)"
        hop_tool = "agent -> tool (AgentCore Gateway / Lambda)"
        hop_memory = "agent -> memory (AgentCore Memory)"

        out: List[HopCoverage] = []

        if runtime_groups is None or span_bytes is None:
            out.append(HopCoverage(hop=hop_caller, coverage="unknown", source=_safe(lg_unread)))
        else:
            out.append(HopCoverage(
                hop=hop_caller,
                coverage="partial" if runtime_groups and span_bytes else "none",
                source=_safe(
                    f"{lg.call} — MEASURED: {runtime_groups} runtime log group(s), "
                    f"{span_bytes} bytes of span data in `{span_group}`. " + (
                        "Partial: the entry span exists; whether the caller's own identity "
                        "rides on it is a record-level fact (BP01-6)."
                        if runtime_groups and span_bytes else
                        "This `none` is the read's own answer, not a failed read. " + _span_only
                    )
                ),
            ))

        if dests is None:
            out.append(HopCoverage(hop=hop_model, coverage="unknown", source=_safe(bl_unread)))
        else:
            out.append(HopCoverage(
                hop=hop_model,
                coverage="full" if dests >= 2 else ("partial" if dests else "none"),
                source=_safe(
                    f"{bl.call} — MEASURED: invocation logging to {dests} destination(s). " + (
                        "Full: every inference request and response is captured at both the "
                        "operational and the retention tier."
                        if dests >= 2 else
                        "Partial: one destination tier only, so the record exists but not at "
                        "both the operational and the retention tier."
                        if dests else
                        "This `none` is a measured absence: the call answered and reported no "
                        "invocation-logging destination at all."
                    )
                ),
            ))

        if span_bytes is None:
            out.append(HopCoverage(hop=hop_tool, coverage="unknown", source=_safe(lg_unread)))
        else:
            out.append(HopCoverage(
                hop=hop_tool,
                coverage="partial" if span_bytes else "none",
                source=_safe(
                    f"{lg.call} — MEASURED: {span_bytes} bytes in `{span_group}`, which is "
                    "where tool spans land. No API enumerates WHICH tool invocations are "
                    "instrumented, so this is never scored full. " + (
                        "" if span_bytes else
                        "This `none` is the read's own answer, not a failed read. " + _span_only
                    )
                ).strip(),
            ))

        if memory_groups is None:
            out.append(HopCoverage(hop=hop_memory, coverage="unknown", source=_safe(lg_unread)))
        else:
            out.append(HopCoverage(
                hop=hop_memory,
                coverage="partial" if memory_groups else "none",
                source=_safe(
                    f"{lg.call} — MEASURED: {memory_groups} memory APPLICATION_LOGS "
                    "group(s). " + (
                        "AgentCore emits memory spans by default; partial because retention "
                        "of those spans is the default window, not the artifact store."
                        if memory_groups else
                        "This `none` is a measured absence: the read answered and found no "
                        "log group under the AgentCore memory prefix."
                    )
                ),
            ))

        out.extend([
            HopCoverage(
                hop="agent -> agent (A2A / inter-agent call)",
                coverage="unknown",
                source=_safe(
                    "NOT MEASURABLE from AWS configuration: whether the original trace id and a "
                    "correlation id are forwarded on an inter-agent call is decided in agent code. "
                    "`unknown` means AVA HOLDS NO EVIDENCE of coverage — it is NOT an observation "
                    "that the hop is untraced. The authoritative statement is BP02-3, marked "
                    "not_measurable."
                ),
            ),
            HopCoverage(
                hop="async boundary (SQS message / EventBridge event)",
                coverage="unknown",
                source=_safe(
                    "NOT MEASURABLE from AWS configuration: correlation-ID propagation lives in "
                    "message attributes and event detail, and reading those would mean reading "
                    "payloads. `unknown` means AVA HOLDS NO EVIDENCE of coverage, NOT that "
                    "absence was observed. See BP02-3."
                ),
            ),
        ])
        # No all-or-nothing guard here on purpose. The one that used to sit at this line
        # fired only on `not lg.ok and not bl.ok`, so a single failed probe never reached
        # it — and when it did fire it rewrote all six rows to `none` under a `source`
        # that said "absence of evidence, not evidence of absence", i.e. prose denying the
        # verdict it was attached to. Each row above now reports its own probe's outcome,
        # which covers the partial-failure case the guard could not see and keeps the two
        # unmeasurable rows' more specific reason instead of overwriting it.
        return out

    def _derive_maturity(self, m: Measurement, by_id: Mapping[str, PostureControl]) -> Tuple[Optional[int], str]:
        """Walk the lens's maturity ladder against the measured controls.

        The level is the highest one whose measurable gate passes, where a gate control
        passes at `met` or `partial`. A `cannot_determine` gate control blocks the level
        AND is named in the note, because a level claimed over an unmeasured gate is the
        kind of flattering verdict this endpoint exists to replace.
        """
        if not m.live:
            return None, (
                "No AWS read answered, so no maturity level is derived. A level asserted "
                "without evidence would be exactly the unfalsifiable claim this surface "
                "replaces."
            )

        level = 1
        blockers: List[str] = []
        unmeasured: List[str] = []
        blocked_level: Optional[Tuple[int, str]] = None
        unmeasurable_at_blocked: Tuple[str, ...] = ()

        for lvl, name, gate, not_measurable in _MATURITY_LADDER:
            if lvl == 1:
                continue
            fails: List[str] = []
            unknown: List[str] = []
            for cid in gate:
                c = by_id.get(cid)
                if c is None or c.status == "cannot_determine":
                    unknown.append(cid)
                elif c.status == "not_met":
                    fails.append(cid)
            if fails or unknown:
                blocked_level = (lvl, name)
                blockers = fails
                unmeasured = unknown
                unmeasurable_at_blocked = not_measurable
                break
            level = lvl

        reached = next((n for l, n, _, _ in _MATURITY_LADDER if l == level), "Initial")
        parts = [f"Level {level} ({reached}), derived from the measured controls above."]
        if blocked_level:
            lvl, name = blocked_level
            if blockers:
                named = ", ".join(
                    f"{cid} ({by_id[cid].name})" for cid in blockers if cid in by_id
                )
                parts.append(
                    f"Level {lvl} ({name}) is blocked by {len(blockers)} MEASURED gap(s): {named}."
                )
            if unmeasured:
                parts.append(
                    f"{len(unmeasured)} level-{lvl} gate control(s) could not be measured "
                    f"({', '.join(unmeasured)}), so level {lvl} is not claimed — an unmeasured "
                    "control is not a passing one."
                )
            if unmeasurable_at_blocked:
                parts.append(
                    f"Level {lvl} additionally requires {len(unmeasurable_at_blocked)} criteri"
                    f"{'on' if len(unmeasurable_at_blocked) == 1 else 'a'} that no AWS API can "
                    f"measure ({'; '.join(unmeasurable_at_blocked)}); they are not counted for or "
                    "against."
                )
            if blockers:
                parts.append(
                    f"Because those gaps are measured rather than merely unknown, level {level} is "
                    "an evidenced ceiling, not a provisional reading."
                )
        return level, " ".join(parts)

    # ── masking ────────────────────────────────────────────────────────────────────

    def _scrubbed(self, response: Any) -> Any:
        """Final masking pass over the whole response.

        Belt and braces over the per-field `_safe` calls: it makes "no response field can
        carry an unmasked account id" a property of the ENDPOINT rather than of whoever
        wrote the newest evidence string. Rebuilds via validate on the dumped dict, so the
        cached Measurement is never touched (ttl_cache IMMUTABILITY CONTRACT).
        """
        try:
            return type(response).model_validate(_scrub(response.model_dump()))
        except Exception as exc:  # pragma: no cover - masking must not break the response
            logger.warning("Audit posture response scrub failed (%s); returning unscrubbed-safe fields", exc)
            return response

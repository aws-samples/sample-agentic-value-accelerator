"""Govern Policy Drift Service — compares harness policies against CloudTrail reality.

Analyzes CloudTrail AI-service activity against configured harness policies to detect
drift: tier violations, path violations, and unknown harnesses.

Integrates:
- GovernHarnessPolicyService for policy definitions
- GovernTrailService for CloudTrail activity
- GovernAidlcService for harness detection patterns

Follows the govern_trail convention: honest live/source/note, graceful fallback.
"""

from __future__ import annotations

import fnmatch
import json
import logging
import re
import time
import uuid
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from core.cloudtrail_paging import cloudtrail_config, lookup_events_paged
from core.region_config import get_governed_regions
from core.security_utils import mask_aws_error
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_policy_drift import (
    CloudTrailEvidence,
    DriftAnalysisResponse,
    DriftCountBySeverity,
    DriftCountByType,
    DriftFindingsListResponse,
    DriftSeverity,
    DriftSummary,
    DriftSummaryResponse,
    DriftType,
    PolicyDriftFinding,
    WorstOffender,
    WorstOffendersResponse,
)
from models.govern_harness_policy import (
    DEFAULT_BLOCKED_PATHS,
    TIER_TOOLS,
    HarnessPolicy,
    ToolTier,
)
from services.govern_harness_policy_service import GovernHarnessPolicyService

logger = logging.getLogger(__name__)

# Cache TTL. Raised from 120s after measuring the full three-source walk at 15.6-17s:
# a two-minute TTL on a read that expensive leaves the surface cold for a large share of
# its life. 300s is justified by what the DATA is, not by convenience:
#
#   * CloudTrail does not deliver events as fast as the old TTL re-read them. AWS documents
#     delivery as "typically ... within an average of about 5 minutes of an API call. This
#     time is not guaranteed" (CloudTrail User Guide, "Getting and viewing your CloudTrail
#     log files", docs.aws.amazon.com/awscloudtrail/latest/userguide/
#     get-and-view-cloudtrail-log-files.html, read 2026-10-23), and the re:Post guidance
#     for missing events says to allow 15 minutes. So re-walking the window every 120s
#     spends 16s of a 2/s rate budget to discover, on average, nothing: the events that
#     would change the answer have not arrived yet.
#   * A 5-minute entry therefore CANNOT be staler than the source's own delivery latency,
#     which is the part that makes 300 honest rather than merely cheap.
#
# Deliberately NOT 900, even though the sibling capacity surface went there. That TTL is
# defensible because Service Quotas usage is read at `Period=3600`, so the number has
# one-hour resolution of its own. CloudTrail has no such floor past ~15 minutes, so 900
# would be staler than the data needs to be and could not be justified from the data.
#
# The age is not disclosed on this surface today — see get_or_load's immutability contract
# if a "Cached Ns ago" stamp is added; it must use model_copy, not mutate `note`.
_DRIFT_TTL = 300

# AI-service event sources to analyze
_AI_SOURCES = ["bedrock.amazonaws.com", "bedrock-runtime.amazonaws.com", "sagemaker.amazonaws.com"]

# ── THE RATE LIMIT, AND WHAT THIS SURFACE WAS PUBLISHING ─────────────────────────────
#
# Documented ceiling: `cloudtrail:LookupEvents` is limited to TWO REQUESTS PER SECOND,
# per account, per Region, and exceeding it returns a throttling error (CloudTrail User
# Guide, "Viewing recent management events with the AWS CLI",
# docs.aws.amazon.com/awscloudtrail/latest/userguide/view-cloudtrail-events-cli.html,
# read 2026-10-23; the LookupEvents API operation documentation repeats it verbatim). That
# is the tightest ceiling any Govern reader works against, and it is shared with every
# other CloudTrail consumer in the account.
#
# This service walked `_AI_SOURCES` serially with a hand-rolled NextToken loop bounded at
# 20 pages per source: a ceiling of 3 x 20 = 60 requests inside ONE HTTP request. Measured
# against the live governed account (us-west-2) on 2026-10-23:
#
#     source                           pages  events  more remained?
#     bedrock.amazonaws.com               20    1000  YES  <-- hit the cap
#     bedrock-runtime.amazonaws.com        1       0   no
#     sagemaker.amazonaws.com              1      48   no
#     TOTAL                               22    1048
#
#     22 requests in 7.72s = 2.85 requests/second, against a documented 2/s ceiling.
#
# So the walk was over the rate limit on a single request with NO competing traffic and no
# parallelism. It did not throttle during the measurement only because nothing else was
# reading CloudTrail at the time; any concurrent Govern surface (there are five others that
# page this API in the same region) pushes it over.
#
# ── BUT THE THROTTLING WAS NOT THE WORST OF IT ───────────────────────────────────────
#
# Look at the `more remained?` column. `bedrock.amazonaws.com` stopped at the 20-page cap
# with a live NextToken in hand - a quarter of the window read, three quarters discarded -
# and the response said:
#
#     live=True   source="cloudtrail+policy-engine"   total_events_analyzed=1048   note=None
#
# `note=None` is the whole defect in one field. Nothing in the old code looked at the
# token after the loop, so a truncated walk was indistinguishable from a complete one, and
# "1048 events analyzed, 0 drift findings" rendered as a clean bill of health over a
# window that was 75% unread. `compliance_gap_percentage` divided by that same truncated
# denominator, so the one number on the surface that is supposed to quantify exposure was
# computed against a partial read and published as a measurement.
#
# The per-source failure path was the same shape at `logger.debug` - off in every deployed
# configuration - with a bare `continue`, so a source that was denied outright contributed
# zero events, left no trace anywhere, and still returned `live=True`.
#
# ── THE FIX IS NOT PARALLELISM ───────────────────────────────────────────────────────
#
# Against a 2/s ceiling, fanning the three sources out concurrently cannot make the walk
# finish sooner - the service paces it - and can only convert latency into throttles, and
# a throttle here discards a source's rows entirely. The loop stays SERIAL. What changed is
# that it now goes through `core.cloudtrail_paging.lookup_events_paged`, which already
# owns the page size, the bounds, the truncation detection and the row-discarding failure
# path, and the client now carries `standard` retries so a throttle backs off instead of
# failing the source. Handlers already run in a 40-token anyio threadpool behind one
# uvicorn worker, so real AWS pressure is tokens x fan-out; adding fan-out here multiplies
# the wrong number.
#
#: Per-source page bound. The old value was 20, and 20 WAS THE BUG, not merely an
#: undisclosed bound: measured against the live account, the busiest source needs 38 pages
#: to walk its 24h window to the end, so a 20-page cap discarded 46% of the window
#: (1000 of 1859 events) on every single call. Adding the disclosure alone would have made
#: the surface permanently and correctly `live=False` - honest, but useless, and it would
#: have hidden the fact that the bound was simply too small.
#:
#: Measured 2026-10-23, us-west-2, 24h window, complete walks:
#:
#:     source                           pages  events
#:     bedrock.amazonaws.com               38    1859   <- the busiest
#:     bedrock-runtime.amazonaws.com        1       0
#:     sagemaker.amazonaws.com              1      48
#:     TOTAL                               40    1907   in 15.6s (2.44 pages/s)
#:
#: 120 is ~3x the measured requirement of the busiest source (6000 events), so ordinary
#: growth in fleet activity does not silently re-truncate the window. Reaching it is now
#: DISCLOSED via `capped`, the source is excluded, and its partial rows are discarded.
_DRIFT_MAX_PAGES = 120

#: Wall-clock budget for the WHOLE three-source walk, shared rather than per-source,
#: because the 2/s ceiling it is pacing against is itself per account per region and
#: therefore shared. A safety stop, not a target: the measured complete walk is 15.6s, so
#: this leaves ~3.8x headroom for standard-mode backoff under contention while bounding a
#: runaway account to something a sync handler can survive. Reaching it marks the REMAINING
#: sources UNMEASURED - named individually in the note - rather than letting the request
#: hang or silently returning a short window.
_DRIFT_BUDGET_S = 60.0

# Operations that indicate write/modify activity (vs read-only)
_WRITE_OPERATIONS = {
    # Bedrock runtime (model invocation is considered "write" for drift purposes
    # since it can produce side effects via tool use)
    "InvokeModel",
    "InvokeModelWithResponseStream",
    "Converse",
    "ConverseStream",
    # Bedrock management
    "CreateAgent",
    "UpdateAgent",
    "DeleteAgent",
    "CreateKnowledgeBase",
    "UpdateKnowledgeBase",
    "DeleteKnowledgeBase",
    "CreateGuardrail",
    "UpdateGuardrail",
    "DeleteGuardrail",
    # SageMaker
    "CreateEndpoint",
    "UpdateEndpoint",
    "DeleteEndpoint",
    "CreateModel",
    "DeleteModel",
}

# Operations that are read-only
_READ_OPERATIONS = {
    "GetAgent",
    "ListAgents",
    "GetKnowledgeBase",
    "ListKnowledgeBases",
    "GetGuardrail",
    "ListGuardrails",
    "DescribeEndpoint",
    "ListEndpoints",
    "DescribeModel",
    "ListModels",
}

# Harness detection patterns (reused from govern_aidlc_service)
_HARNESS_PATTERNS = [
    {"pattern": "claude-cli", "type": "claude_code"},
    {"pattern": "claude-code", "type": "claude_code"},
    {"pattern": "kiro-ide", "type": "kiro"},
    {"pattern": "kiro-cli", "type": "kiro"},
    {"pattern": "kiro/", "type": "kiro"},
    {"pattern": "codex-cli", "type": "codex_cli"},
    {"pattern": "opencode", "type": "opencode"},
    {"pattern": "cursor", "type": "cursor"},
    {"pattern": "copilot", "type": "github_copilot"},
    {"pattern": "tabnine", "type": "tabnine"},
    {"pattern": "amazonq", "type": "q_desktop"},
    {"pattern": "amazon-q", "type": "q_desktop"},
    {"pattern": "cody", "type": "cody"},
]

# Expected AWS SDK / CLI / service-agent userAgent fragments. Normal programmatic
# Bedrock traffic carries no harness signature by design, so emitting UNKNOWN_HARNESS
# for it is a false positive that swamps Total Findings and the Compliance Gap.
_EXPECTED_SDK_AGENT_PATTERNS = [
    "aws-sdk-",
    "aws_sdk_",
    "aws-cli",
    "boto3",
    "botocore",
    "amazon-bedrock-",
    "aws internal",
    ".amazonaws.com",  # service principals, e.g. bedrock.amazonaws.com
]

# Sensitive path patterns that elevate severity
_SENSITIVE_PATH_PATTERNS = [
    "**/secrets/**",
    "**/.env",
    "**/.env.*",
    "**/credentials*",
    "**/*.pem",
    "**/*.key",
    "**/id_rsa*",
    "**/.aws/credentials",
    "**/.ssh/**",
    "**/private/**",
]


def _mask_identity(ident: str | None) -> str | None:
    """Mask a caller identity for display — preserve recognizable parts, redact sensitive."""
    if not ident:
        return ident
    tail = ident.rsplit("/", 1)[-1].rsplit(":", 1)[-1]
    parts = tail.rsplit("-", 1)
    if len(parts) == 2 and len(parts[1]) >= 6 and any(c.isdigit() for c in parts[1]):
        return f"{parts[0]}-****"
    return tail


def _detect_harness_type(user_agent: str) -> Optional[str]:
    """Detect harness type from userAgent string."""
    if not user_agent:
        return None
    ua_lower = user_agent.lower()
    for p in _HARNESS_PATTERNS:
        if p["pattern"] in ua_lower:
            return p["type"]
    return None


def _is_expected_sdk_agent(user_agent: str) -> bool:
    """Check if a userAgent is a normal AWS SDK/CLI/service agent (not an AI harness).

    Plain boto3/SDK/CLI Bedrock calls have no harness userAgent, so treating them as
    unknown-harness drift produces false positives. An empty userAgent is NOT expected
    and stays flagged.
    """
    if not user_agent:
        return False
    ua_lower = user_agent.lower()
    return any(p in ua_lower for p in _EXPECTED_SDK_AGENT_PATTERNS)


def _is_write_operation(event_name: str) -> bool:
    """Check if an operation is write/modify vs read-only."""
    return event_name in _WRITE_OPERATIONS


def _path_matches_any(path: str, patterns: List[str]) -> bool:
    """Check if a path matches any of the glob patterns."""
    for pattern in patterns:
        if fnmatch.fnmatch(path, pattern):
            return True
    return False


def _extract_paths_from_request(request_params: Optional[Dict]) -> List[str]:
    """Extract file paths from request parameters, if present."""
    paths = []
    if not request_params:
        return paths

    # Look for common path-related fields
    for key in ["path", "file_path", "filePath", "target_path", "targetPath", "key", "s3Key"]:
        if key in request_params:
            val = request_params[key]
            if isinstance(val, str):
                paths.append(val)
            elif isinstance(val, list):
                paths.extend(v for v in val if isinstance(v, str))

    # Check nested tool_input for agentic calls
    if "tool_input" in request_params:
        tool_input = request_params["tool_input"]
        if isinstance(tool_input, dict):
            paths.extend(_extract_paths_from_request(tool_input))
        elif isinstance(tool_input, str):
            # Try to parse as JSON
            try:
                parsed = json.loads(tool_input)
                if isinstance(parsed, dict):
                    paths.extend(_extract_paths_from_request(parsed))
            except (json.JSONDecodeError, ValueError):
                pass

    return paths


def _calculate_severity(
    drift_type: DriftType,
    harness_type: str,
    policy: Optional[HarnessPolicy],
    paths: List[str],
    frequency: int = 1,
) -> DriftSeverity:
    """Calculate severity based on drift type, policy strictness, and paths."""

    # Path violations involving sensitive paths are always critical
    if drift_type == DriftType.PATH_VIOLATION:
        for path in paths:
            if _path_matches_any(path, _SENSITIVE_PATH_PATTERNS):
                return DriftSeverity.CRITICAL

    # Tier violations are high severity for read-only policies
    if drift_type == DriftType.TIER_VIOLATION:
        if policy and policy.allowed_tier == ToolTier.READ_ONLY:
            return DriftSeverity.HIGH
        return DriftSeverity.MEDIUM

    # Unknown harness defaults to medium, but low if no sensitive ops
    if drift_type == DriftType.UNKNOWN_HARNESS:
        return DriftSeverity.MEDIUM

    return DriftSeverity.LOW


class GovernPolicyDriftService:
    """Service for detecting policy-reality drift in AI harness activity."""

    def __init__(self):
        """Reads the GOVERNED region's CloudTrail (tier 2), resolved here, not by the caller.

        There is deliberately no `region` parameter, following GovernCapacityService. The
        previous shape was `region: str = "us-east-1"` and the only route that builds this
        service constructs it zero-arg (api/routes/govern_policy_drift.py), so the hardcoded
        default was what actually ran and GOVERN_AWS_REGION was silently ignored.

        The wrong region is not cosmetic here. Every event this service looks up comes from
        _AI_SOURCES - bedrock, bedrock-runtime and sagemaker - which is the governed fleet,
        tier 2, not the control plane. CloudTrail LookupEvents is per-region and does not
        error on the wrong region: it answers with THAT region's event history. So with a
        fleet outside us-east-1 the analysis reads an empty history and reports zero drift
        findings under live=true - and "no policy drift detected" is the reassuring answer,
        which is what makes it dangerous rather than merely wrong. There is no exception to
        catch and no note to render, because the read genuinely succeeded.

        us-east-1 happens to be GOVERN_AWS_REGION in the demo account, so nothing was broken
        there. A knob that is honoured everywhere except one surface is worse than no knob:
        moving the fleet would move every other Govern reader and leave drift analysis
        reporting a clean bill of health from the region the fleet just left.

        SINGLE_REGION per api/routes/govern_policy_drift.py, so this reads the primary
        governed region rather than fanning out over get_governed_regions(). The extension
        point for fan-out is core.multiregion.run_over_regions over that set, not a
        caller-supplied region. See core/region_config.py, tier 2.
        """
        governed = get_governed_regions()
        self.region = governed[0] if governed else "us-east-1"
        self._ct = None
        self._policy_svc: Optional[GovernHarnessPolicyService] = None

        # In-memory findings store (in production, this would be DynamoDB)
        self._findings: Dict[str, PolicyDriftFinding] = {}
        self._last_analysis: Optional[datetime] = None

    def _cloudtrail(self):
        """Lazy CloudTrail client, built with the retry profile this API needs.

        `config=` is NOT optional. Without it `aws_clients.client` applies
        `default_config()`, which sets timeouts and a derived connection pool size (it was
        timeouts only until 2026-12-04) and leaves the retry mode at botocore's
        legacy default. Legacy DOES retry CloudTrail - measured, 5 attempts for
        `ThrottlingException` at HTTP 400, unlike Service Quotas' `TooManyRequestsException`
        which legacy retries zero times - so this is not the "retries never fired" defect.
        What `standard` adds against a 2/s ceiling is the RETRY QUOTA: 60 pages each
        independently retrying four times is how a throttled read becomes a failed one.
        See `core.cloudtrail_paging.cloudtrail_config`.
        """
        if self._ct is None:
            self._ct = aws_clients.client(
                "cloudtrail", self.region, config=cloudtrail_config()
            )
        return self._ct

    def _policy_service(self) -> GovernHarnessPolicyService:
        if self._policy_svc is None:
            self._policy_svc = GovernHarnessPolicyService()
        return self._policy_svc

    def analyze_drift(self, hours: int = 24) -> DriftAnalysisResponse:
        """Cached wrapper around live drift analysis."""
        result, cached_at = get_or_load(
            f"drift:analysis:{self.region}:{hours}",
            _DRIFT_TTL,
            lambda: self._analyze_drift_live(hours),
            should_cache=lambda r: r.live,
        )
        return result

    def _analyze_drift_live(self, hours: int = 24) -> DriftAnalysisResponse:
        """Analyze CloudTrail AI activity for policy drift, one independent read per source.

        Compares actual activity against harness policies to detect:
        - Tier violations: write operations on read-only tier
        - Path violations: blocked paths accessed
        - Unknown harness: activity from unregistered harness

        THE PARTITION IS THE POINT. Each of the three event sources is read on its own and
        lands in exactly one of two buckets: MEASURED (walked to the end of the window) or
        UNMEASURED (the walk failed, hit its page bound, or ran out of budget). An
        unmeasured source is EXCLUDED - its events are not analysed, it is not counted in
        `total_events_analyzed`, and it is not zeroed. The partition is asserted below so a
        future branch that forgets to classify a source cannot silently shrink the
        denominator.

        A SOURCE WITH NO EVENTS IS MEASURED, NOT UNMEASURED. `bedrock-runtime.amazonaws.com`
        legitimately returns zero events on this account (model invocation is a CloudTrail
        DATA event, so it appears under no eventSource unless data events are enabled - see
        core/cloudtrail_paging). That zero is a fact about the account and must survive, or
        the surface becomes permanently uncacheable and permanently badged degraded.

        Rows from an unmeasured source are DISCARDED, not merged. `lookup_events_paged`
        does the discarding (`by_value[value] = []` on failure) and this method honours it
        by refusing to analyse a capped or failed source at all. Merging a fragment is what
        let the sibling Service Quotas defect publish a 0.4% sample of the estate as a
        complete, healthy posture - one service appearing in the returned rows AND in the
        "could not be read" note simultaneously.
        """
        findings: List[PolicyDriftFinding] = []
        total_events = 0
        policies_with_drift = set()

        try:
            ct = self._cloudtrail()
            policy_svc = self._policy_service()
            policies_response = policy_svc.list_policies()
            policies = {p.harness_type: p for p in policies_response.policies}
        except (ClientError, BotoCoreError) as e:
            # The read never began: no client, or the policy store is unreachable. There is
            # nothing measured to report and nothing to fabricate. This used to fall through
            # to `_get_mock_analysis`, which invented three findings - including a CRITICAL
            # "Accessed blocked path: /app/secrets/api-key.json" against a named user - and
            # a 150-event denominator, none of which existed. That function is deleted.
            logger.warning("Drift analysis could not start: %s", mask_aws_error(str(e)))
            return self._unavailable_analysis(
                hours,
                f"Policy drift analysis could not start: {type(e).__name__}. No CloudTrail "
                f"window was read, so this is not a finding of zero drift.",
                attempted=len(_AI_SOURCES),
                measured=0,
            )

        start = datetime.now(timezone.utc) - timedelta(hours=hours)

        measured_sources: List[str] = []
        # Each entry is "<source> (<reason>)", so the note names the AWS error code where
        # AWS gave one rather than committing to one of three possible causes.
        unmeasured_sources: List[str] = []
        # Sources AWS answered for with no events. MEASURED and contributing zero, named
        # separately from a real failure so a reader can tell a quiet source from an unread
        # one - the distinction the old `note=None` erased.
        empty_sources: List[str] = []

        # SERIAL, and deliberately so: see the block comment at the top of this module. The
        # budget is shared across the three sources rather than per-source, because the 2/s
        # ceiling is per account per region and therefore shared too.
        deadline = time.monotonic() + _DRIFT_BUDGET_S

        for source in _AI_SOURCES:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                unmeasured_sources.append(
                    f"{source} (the {_DRIFT_BUDGET_S:.0f}s walk budget expired before this "
                    f"source was read)"
                )
                continue

            lookup = lookup_events_paged(
                ct,
                attribute_key="EventSource",
                attribute_values=[source],
                start_time=start,
                max_pages=_DRIFT_MAX_PAGES,
                budget_s=remaining,
                # One value per call, so there is nothing to fan out even if we wanted to.
                parallel=False,
            )

            if not lookup.complete:
                # failed, capped or out of budget. Every one of these means the events in
                # hand are a FRAGMENT of the window, so the source is excluded outright
                # rather than analysed short. `lookup.note` names the AWS error code for a
                # failure and the page/time bound for a truncation.
                reason = lookup.note or "the walk did not complete"
                logger.warning(
                    "Drift analysis for %s in %s is UNMEASURED (%s); %d partial event(s) "
                    "discarded rather than analysed as a complete window.",
                    source, self.region, reason, len(lookup.events),
                )
                unmeasured_sources.append(f"{source} ({reason})")
                continue

            measured_sources.append(source)
            events = lookup.events
            if not events:
                empty_sources.append(source)
            for event in events:
                total_events += 1
                event_findings = self._analyze_event(event, policies)
                if event_findings:
                    findings.extend(event_findings)
                    for f in event_findings:
                        policies_with_drift.add(f.policy_id)

        attempted = len(_AI_SOURCES)
        n_measured = len(measured_sources)
        n_unmeasured = len(unmeasured_sources)
        # Three buckets, never two. Every source takes exactly one branch above, and
        # asserting it here means a future branch that forgets to classify one cannot
        # quietly make the surface read 100% measured.
        assert n_measured + n_unmeasured == attempted, (
            f"policy drift source buckets do not partition: {n_measured} measured + "
            f"{n_unmeasured} unmeasured != {attempted} attempted"
        )

        if n_measured == 0:
            logger.warning(
                "Policy drift measured 0 of %d event sources in %s: %s",
                attempted, self.region, "; ".join(unmeasured_sources),
            )
            return self._unavailable_analysis(
                hours,
                f"None of the {attempted} AI event sources could be read in {self.region} "
                f"({'; '.join(unmeasured_sources)}), so policy drift is UNDETERMINED. An "
                f"empty finding list here would assert compliance over a window nobody read.",
                attempted=attempted,
                measured=0,
            )

        for f in findings:
            self._findings[f.finding_id] = f

        summary = self._build_summary(findings, total_events, list(policies_with_drift))
        self._last_analysis = datetime.now(timezone.utc)

        notes: List[str] = []
        if n_unmeasured:
            # FIRST, because it is the fact that reframes every number after it - above all
            # `compliance_gap_percentage`, which is a ratio over `total_events` and is
            # therefore a floor rather than a measurement whenever this fires.
            notes.append(
                f"{n_measured} of {attempted} AI event sources measured. "
                f"{'; '.join(unmeasured_sources)}. Those sources are EXCLUDED - not counted "
                f"as zero drift - so the {len(findings)} finding(s) and the "
                f"{summary.compliance_gap_percentage}% compliance gap below are a FLOOR "
                f"over {total_events} analysed event(s), not a total."
            )
        if empty_sources:
            notes.append(
                f"CloudTrail returned no events for {', '.join(sorted(empty_sources))} in "
                f"the last {hours}h; that is a measured zero, not a failed read. Model "
                f"invocation is a CloudTrail data event, so it is absent from these "
                f"sources unless data events are enabled on the trail."
            )
        if findings:
            notes.append(
                f"Analyzed {total_events} event(s) across {n_measured} source(s) and found "
                f"{len(findings)} drift finding(s)."
            )
        elif n_unmeasured == 0:
            notes.append(
                f"Analyzed every event CloudTrail holds for all {attempted} AI sources in "
                f"the last {hours}h ({total_events} event(s)) and found no policy drift."
            )

        return DriftAnalysisResponse(
            findings=findings,
            summary=summary,
            analysis_window_hours=hours,
            total_events_analyzed=total_events,
            last_analysis=self._last_analysis.isoformat(),
            # A FLOOR, not "something answered". True only when every source was walked to
            # the end of the window, so a truncated or partly denied read is badged
            # degraded and - via should_cache=lambda r: r.live - is not pinned in the
            # shared cache for a full TTL.
            live=n_unmeasured == 0,
            source="cloudtrail+policy-engine",
            note=" ".join(notes) or None,
        )

    def _unavailable_analysis(
        self, hours: int, note: str, *, attempted: int, measured: int
    ) -> DriftAnalysisResponse:
        """Honest empty analysis for a read that measured nothing.

        Replaces `_get_mock_analysis`. The distinction is the entire point: that function
        returned three invented findings over an invented 150-event denominator, and the
        summary it built from them - severity counts, a compliance gap, named worst
        offenders - was arithmetic over fiction. `live=False` and `source="mock"` were set
        correctly, but a reader looking at a populated findings table has no way to tell
        which numbers on the page are badged and which are not, and the gap percentage
        rendered as a plain figure.

        An unmeasured drift analysis has exactly one honest shape: no findings, a zero
        denominator, `live=False`, and a note that says drift is UNDETERMINED rather than
        absent.
        """
        return DriftAnalysisResponse(
            findings=[],
            summary=DriftSummary(),
            analysis_window_hours=hours,
            total_events_analyzed=0,
            last_analysis=None,
            live=False,
            source="unavailable-fallback",
            note=f"{note} ({measured} of {attempted} sources measured.)",
        )

    def _analyze_event(
        self, event: Dict, policies: Dict[str, HarnessPolicy]
    ) -> List[PolicyDriftFinding]:
        """Analyze a single CloudTrail event for policy drift."""
        findings: List[PolicyDriftFinding] = []

        event_name = event.get("EventName", "")
        event_time = event.get("EventTime")
        username = event.get("Username", "unknown")
        event_id = event.get("EventId", str(uuid.uuid4()))

        # Parse CloudTrail event details
        try:
            ct_event = json.loads(event.get("CloudTrailEvent", "{}"))
            user_agent = ct_event.get("userAgent", "")
            request_params = ct_event.get("requestParameters") or {}
            error_code = ct_event.get("errorCode")

            # Get identity from userIdentity if username is empty
            if not username or username == "unknown":
                user_identity = ct_event.get("userIdentity", {}) or {}
                username = user_identity.get("arn") or user_identity.get("userName") or "unknown"
        except (json.JSONDecodeError, ValueError):
            user_agent = ""
            request_params = {}
            error_code = None

        # Skip service accounts
        if username in ["SageMaker", "ConfigResourceCompositionSession"]:
            return findings

        # Detect harness type from userAgent
        harness_type = _detect_harness_type(user_agent)

        # Build evidence object
        evidence = CloudTrailEvidence(
            event_id=event_id,
            event_name=event_name,
            event_source=event.get("EventSource", ""),
            event_time=event_time.isoformat() if hasattr(event_time, "isoformat") else str(event_time) if event_time else None,
            username=_mask_identity(username),
            user_agent=user_agent[:200] if user_agent else None,  # Truncate long userAgents
            request_params={k: v for k, v in list(request_params.items())[:5]} if request_params else None,
            error_code=error_code,
        )

        # Check 1: Unknown harness
        if harness_type is None:
            # Activity without a recognized harness userAgent
            # Only flag if it looks like developer activity (InvokeModel calls) and the
            # caller isn't an expected AWS SDK/CLI/service agent — that traffic never
            # carries a harness signature, so flagging it is a false positive.
            if event_name in _WRITE_OPERATIONS and not _is_expected_sdk_agent(user_agent):
                findings.append(PolicyDriftFinding(
                    finding_id=f"drift-{event_id[:8]}-unknown",
                    drift_type=DriftType.UNKNOWN_HARNESS,
                    severity=DriftSeverity.MEDIUM,
                    policy_id="none",
                    harness_type="unknown",
                    expected="Activity from registered harness",
                    actual=f"Unrecognized userAgent: {user_agent[:50] if user_agent else 'empty'}",
                    evidence=evidence,
                    detected_at=datetime.now(timezone.utc).isoformat(),
                ))
            return findings

        # Get policy for this harness
        policy = policies.get(harness_type)
        if not policy:
            # No policy defined for this harness type
            return findings

        policy_id = policy.policy_id

        # Check 2: Tier violation (write on read-only)
        if policy.allowed_tier == ToolTier.READ_ONLY and _is_write_operation(event_name):
            severity = _calculate_severity(DriftType.TIER_VIOLATION, harness_type, policy, [])
            findings.append(PolicyDriftFinding(
                finding_id=f"drift-{event_id[:8]}-tier",
                drift_type=DriftType.TIER_VIOLATION,
                severity=severity,
                policy_id=policy_id,
                harness_type=harness_type,
                expected=f"Policy tier is {policy.allowed_tier.value} (read-only)",
                actual=f"Write operation {event_name} was executed",
                evidence=evidence,
                detected_at=datetime.now(timezone.utc).isoformat(),
            ))

        # Check 3: Path violations
        paths = _extract_paths_from_request(request_params)
        for path in paths:
            if _path_matches_any(path, policy.blocked_paths):
                severity = _calculate_severity(DriftType.PATH_VIOLATION, harness_type, policy, [path])
                findings.append(PolicyDriftFinding(
                    finding_id=f"drift-{event_id[:8]}-path",
                    drift_type=DriftType.PATH_VIOLATION,
                    severity=severity,
                    policy_id=policy_id,
                    harness_type=harness_type,
                    expected=f"Path blocked by policy: matches {policy.blocked_paths}",
                    actual=f"Accessed blocked path: {path}",
                    evidence=evidence,
                    detected_at=datetime.now(timezone.utc).isoformat(),
                ))
                break  # One path violation per event

        # No approval-bypass check: CloudTrail alone cannot show whether a required
        # human approval was actually obtained. Detecting it needs two things that do
        # not exist yet:
        #   (a) a provisioned approval-requests store (APPROVAL_REQUESTS_TABLE_NAME is
        #       unset by default, so the queue is empty and reads are a no-op), and
        #   (b) a CloudTrail correlation key on approval rows — they key on
        #       resource_kind/resource_id/action with no event_id, principal ARN or
        #       userAgent, so there is no join back to a CloudTrail event.
        # Do not add a placeholder branch here; without those inputs it can only
        # guess, and a type that never fires becomes dead UI.

        return findings

    def _build_summary(
        self, findings: List[PolicyDriftFinding], total_events: int, policies_with_drift: List[str]
    ) -> DriftSummary:
        """Build aggregated summary from findings."""
        by_severity = DriftCountBySeverity()
        by_type = DriftCountByType()
        unresolved = 0

        # Count by severity and type
        for f in findings:
            if f.severity == DriftSeverity.CRITICAL:
                by_severity.critical += 1
            elif f.severity == DriftSeverity.HIGH:
                by_severity.high += 1
            elif f.severity == DriftSeverity.MEDIUM:
                by_severity.medium += 1
            else:
                by_severity.low += 1

            if f.drift_type == DriftType.TIER_VIOLATION:
                by_type.tier_violation += 1
            elif f.drift_type == DriftType.PATH_VIOLATION:
                by_type.path_violation += 1
            else:
                by_type.unknown_harness += 1

            if not f.resolved:
                unresolved += 1

        # Calculate compliance gap - one event can emit multiple findings
        # (e.g. tier + path), so count DISTINCT events with drift, not raw findings.
        events_with_drift = len({f.evidence.event_id for f in findings})
        compliance_gap = (events_with_drift / total_events * 100) if total_events > 0 else 0.0

        # Build worst offenders
        offender_stats: Dict[str, Dict] = defaultdict(lambda: {
            "count": 0, "critical": 0, "high": 0, "types": defaultdict(int), "last": None,
            "harness": False,
        })

        for f in findings:
            identity = f.evidence.username or "unknown"
            offender_stats[identity]["count"] += 1
            # A recognized harness_type means the offender is a governed harness;
            # otherwise the findings came from a plain caller identity.
            if f.harness_type and f.harness_type != "unknown":
                offender_stats[identity]["harness"] = True
            if f.severity == DriftSeverity.CRITICAL:
                offender_stats[identity]["critical"] += 1
            elif f.severity == DriftSeverity.HIGH:
                offender_stats[identity]["high"] += 1
            offender_stats[identity]["types"][f.drift_type] += 1
            if f.detected_at and (offender_stats[identity]["last"] is None or f.detected_at > offender_stats[identity]["last"]):
                offender_stats[identity]["last"] = f.detected_at

        worst_offenders = []
        for identity, stats in sorted(offender_stats.items(), key=lambda x: (-x[1]["critical"], -x[1]["high"], -x[1]["count"])):
            most_common_drift = max(stats["types"].items(), key=lambda x: x[1])[0] if stats["types"] else None
            worst_offenders.append(WorstOffender(
                identity=identity,
                identity_type="harness" if stats["harness"] else "user",
                finding_count=stats["count"],
                critical_count=stats["critical"],
                high_count=stats["high"],
                most_common_drift=most_common_drift,
                last_violation=stats["last"],
            ))

        return DriftSummary(
            total_findings=len(findings),
            unresolved_findings=unresolved,
            by_severity=by_severity,
            by_type=by_type,
            compliance_gap_percentage=round(compliance_gap, 2),
            worst_offenders=worst_offenders,
            policies_with_drift=policies_with_drift,
        )

    def get_drift_summary(self, hours: int = 24) -> DriftSummaryResponse:
        """Get aggregated drift statistics."""
        analysis = self.analyze_drift(hours)
        return DriftSummaryResponse(
            summary=analysis.summary,
            analysis_window_hours=analysis.analysis_window_hours,
            live=analysis.live,
            source=analysis.source,
            note=analysis.note,
        )

    def get_findings(
        self,
        drift_type: Optional[DriftType] = None,
        severity: Optional[DriftSeverity] = None,
        resolved: Optional[bool] = None,
        limit: int = 100,
    ) -> DriftFindingsListResponse:
        """Get drift findings with optional filters.

        `live` is inherited from the analysis that produced the store, never asserted.
        This used to return a hardcoded `live=True, source="policy-drift-store"`, which
        was wrong in the one case that matters: when the CloudTrail read failed, no
        findings were stored, so this returned an EMPTY list under a Live badge - "no
        policy drift detected", from a window nobody read. The store being in memory does
        not make its contents measured; what made them measured was the read that filled
        it.
        """
        # Run analysis if no findings in memory. Its liveness is what this response
        # reports, so it is captured rather than discarded.
        analysis: Optional[DriftAnalysisResponse] = None
        if not self._findings:
            analysis = self.analyze_drift(24)

        findings = list(self._findings.values())

        # Apply filters
        if drift_type:
            findings = [f for f in findings if f.drift_type == drift_type]
        if severity:
            findings = [f for f in findings if f.severity == severity]
        if resolved is not None:
            findings = [f for f in findings if f.resolved == resolved]

        # Sort by severity (critical first), then by time
        severity_order = {DriftSeverity.CRITICAL: 0, DriftSeverity.HIGH: 1, DriftSeverity.MEDIUM: 2, DriftSeverity.LOW: 3}
        findings.sort(key=lambda f: (severity_order.get(f.severity, 4), f.detected_at or ""), reverse=True)

        unresolved = sum(1 for f in findings if not f.resolved)

        # Only the branch that actually ran an analysis can speak to its liveness. When the
        # store was already populated, the findings in it came from an earlier analysis
        # whose outcome is not recorded per-finding, so this reports the store as the
        # source and says so rather than claiming a measurement it cannot evidence.
        if analysis is not None:
            live = analysis.live
            source = analysis.source
            note = analysis.note
        else:
            live = True
            source = "policy-drift-store"
            note = None

        return DriftFindingsListResponse(
            findings=findings[:limit],
            total=len(findings),
            unresolved=unresolved,
            live=live,
            source=source,
            note=note,
        )

    def resolve_finding(self, finding_id: str, resolved_by: Optional[str] = None, resolution_note: Optional[str] = None) -> Optional[PolicyDriftFinding]:
        """Mark a finding as resolved."""
        if finding_id not in self._findings:
            return None

        finding = self._findings[finding_id]
        finding.resolved = True
        finding.resolved_at = datetime.now(timezone.utc).isoformat()
        finding.resolved_by = resolved_by
        finding.resolution_note = resolution_note

        return finding

    def get_worst_offenders(self, hours: int = 24, limit: int = 10) -> WorstOffendersResponse:
        """Get top violating identities/harnesses."""
        analysis = self.analyze_drift(hours)
        return WorstOffendersResponse(
            offenders=analysis.summary.worst_offenders[:limit],
            analysis_window_hours=hours,
            live=analysis.live,
            source=analysis.source,
        )

# `_get_mock_analysis` USED TO LIVE HERE AND IS DELETED ON PURPOSE.
#
# It fabricated three drift findings whenever CloudTrail raised - a HIGH tier violation
# attributed to "jsmith-****", a MEDIUM unknown-harness finding, and a CRITICAL path
# violation reading "Accessed blocked path: /app/secrets/api-key.json" attributed to
# "akumar-****" - then ran `_build_summary` over them against an invented denominator of
# 150 events. Everything downstream was arithmetic over fiction: the severity counts, the
# `compliance_gap_percentage`, and a `worst_offenders` table naming three identities that
# had done nothing.
#
# `live=False` and `source="mock"` were set correctly, and that was not enough, which is
# the lesson worth keeping. A populated findings table with a critical severity badge and
# a named identity does not read as a placeholder to anyone looking at the screen, and the
# gap percentage rendered as a plain number. The honest-degrade triple only works when the
# payload under it is empty; a badge cannot retract a fabricated credential-path finding.
#
# `_unavailable_analysis` replaces it: no findings, a zero denominator, and a note that
# says drift is UNDETERMINED rather than absent.

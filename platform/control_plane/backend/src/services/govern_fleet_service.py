"""Govern Fleet service — server-side aggregation for 10k+ scale.

Aggregates agent data from multiple sources into pre-computed rollups:
  - Bedrock Agents (classic)
  - Bedrock AgentCore runtimes
  - AVA deployments
  - Multi-cloud connector metadata (when available)

The aggregation mirrors the frontend fleetScaleData.ts functions but runs
server-side with caching, so the client never fetches raw agent lists.

Each source is independently graceful — one unavailable API never breaks the rest.
TTL-cached results with honest live/source/note flags.

Aggregated across the governed-region set (core.region_config), not a single region:
Bedrock Agents and AgentCore runtimes are governed resources, so a fleet read from
one region under-reports a fleet spread over several. Every response carries a
RegionProvenance block naming the regions queried and any that were unreachable, so
a smaller total can be told apart from a smaller fleet.
"""

from __future__ import annotations

import logging
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Dict, List, Optional

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from core import region_config
from core.config import settings
from core.incident_provenance import SEEDED_PREDICATE_NOTE, is_seeded_incident
from core.multiregion import provenance, run_over_regions
from core.region_config import get_governed_regions
from core.ttl_cache import get_or_load
from core.aws_paging import DENIAL_CODES
from core.execution_role_reading import (
    ROLE_NOT_READ,
    ExecutionRoleReading,
    classify_execution_role_arn,
    role_read_failure,
)
from core.use_case_scope import (
    AGENT_USE_CASE_TAG,
    SCOPE_TAGS_NOT_READ,
    ScopeTagReading,
    classify_scope_tags,
    no_arn_reading,
    scope_tag_failure,
)
from core import aws_clients
from core.agent_id import fleet_agent_id
from models.govern_region_provenance import RegionProvenance
from services.use_case_scope_resolver import UseCaseScopeResolver
from models.govern_fleet import (
    NOT_DETERMINED,
    ExceptionAgent,
    FleetExceptionsResponse,
    FleetInventoryResponse,
    FleetSegmentsResponse,
    FleetSummary,
    FleetSummaryResponse,
    GovernanceDistribution,
    InventoryRow,
    RiskDistribution,
    ScopeDistribution,
    SegmentRow,
)

logger = logging.getLogger(__name__)

# 10 min. Raised from 120s on 2026-10-27 because 120 < the 150s pre-warm interval, and an
# entry whose TTL is shorter than the interval CANNOT be kept hot - core/cache_prewarm.py
# documents that as a property of the interval rather than a race the sweep can lose, and
# `_protected_floor()` deliberately excludes such rows from the band it claims to protect.
# The consequence was measured on an idle box (threadpool 0/40, 0 queued): this entry served
# `govern/fleet/summary` in 38.6s. Warm it is 17-31ms, so the whole cost was the guaranteed
# cold window before every sweep.
#
# This TTL backs FOUR caches - summary, segments, exceptions and inventory - so all four
# paid it, and `/govern/fleet` was the one route of seventeen whose badges stayed flat at
# L0/D6/P4 with three spinners across samples at t+5/12/20/30/45s. That is what a cache that
# can never be read looks like from the browser.
#
# 600s puts it inside the protected band. It does NOT make the data staler than it already
# was: a 38.6s fill cannot deliver 2-minute-fresh fleet state to anyone, and the fleet here
# is 38 agents whose inventory does not churn minute to minute. Keep TTL > fill with
# headroom, and above the pre-warm interval, or the cache is decorative.
_TTL = 600
_RISK_THRESHOLDS = {"critical": 75, "high": 50, "medium": 25}

# Concurrency for the per-agent enrichment calls. Bounded rather than unbounded because
# this fans out one or two AWS calls per agent and a 10k fleet must not open 10k sockets;
# at this estate's size (38 agents) it collapses ~45 serial round trips into ~4 waves.
_ENRICH_WORKERS = 12

# The minimum number of risk inputs that must be MEASURED before a composite risk score is
# published. The score combines autonomy scope, environment, open incidents and policy
# attachment; with fewer than this many readable, the result says more about what is
# missing than about the agent, so it is reported as not-determined instead.
#
# Set to 4 (all of them) deliberately. A partial score is not a smaller truth, it is a
# different statistic wearing the same 0-100 label and the same four tier thresholds - an
# agent scored on policy alone tops out at 16 and lands in `low`, which reads as a clean
# bill of health for an agent nobody classified.
_RISK_MIN_MEASURED_INPUTS = 4


def _iso(v) -> str | None:
    return v.isoformat() if hasattr(v, "isoformat") else (str(v) if v else None)


def _aws_error_code(e: Exception) -> str:
    """The CONTRACTUAL AWS error code, or the exception class name when there is none.

    Lifted out of `_read_scope_tags`, which grew this exact ladder inline, because the
    role readings need the identical treatment and a second copy would be free to drift
    into `str(e)`. That matters more than it sounds: a `BotoCoreError` never reached the
    service, so it has no code and must not be GIVEN a synthetic one - the exception
    CLASS names the fault without implying AWS returned a decision. And the message is
    never substituted, because an AccessDenied message quotes the caller's own
    assumed-role ARN, which carries the 12-digit account id.
    """
    response = getattr(e, "response", None)
    if isinstance(response, dict):
        code = str((response.get("Error") or {}).get("Code") or "")
        if code:
            return code
    return type(e).__name__


def _risk_tier(score: Optional[int]) -> Optional[str]:
    """The tier a score falls in, or None when there is no score.

    Returns None rather than "low" for an unscored agent. The old signature took a plain
    int and every caller passed `agent.get("risk_score", 0)`, so an agent with no score
    was bucketed as LOW - the tier that reads as a clean bill of health.
    """
    if score is None:
        return None
    if score >= _RISK_THRESHOLDS["critical"]:
        return "critical"
    if score >= _RISK_THRESHOLDS["high"]:
        return "high"
    if score >= _RISK_THRESHOLDS["medium"]:
        return "medium"
    return "low"


def _attention_score(agent: dict) -> int:
    """Composite score driving exception queue ORDER (higher = more urgent).

    Unlike risk_score this stays a plain int, and that is deliberate: it is not published
    as a measurement of anything, it only sorts the queue. An unmeasured term contributes
    nothing, so the ordering is over whatever signals were actually read - which is a
    sensible ranking, where publishing the same number as a risk assessment would not be.

    `gov == "unknown"` still contributes 20, because an agent whose governance cannot be
    determined genuinely warrants a look; it just must not be ranked as though a violation
    had been observed.
    """
    gov_status = agent.get("governance_status", "unknown")
    gov = 100 if gov_status == "blocked" else (50 if gov_status == "review_needed" else (20 if gov_status == "unknown" else 0))

    env_val = agent.get("environment")
    env = 30 if env_val == "prod" else (10 if env_val == "pilot" else 0)

    scope_val = agent.get("scope_level")
    scope = (scope_val - 1) * 15 if scope_val is not None else 0

    incidents_val = agent.get("open_incidents")
    incidents = incidents_val * 25 if incidents_val is not None else 0

    # Only a MEASURED absence of policy adds urgency. `has_policy is None` means nobody
    # could read it, and the old `0 if agent.get("has_policy") else 20` charged those
    # agents the full penalty - indistinguishable from a confirmed unprotected agent.
    policy = 20 if agent.get("has_policy") is False else 0

    return gov + (agent.get("risk_score") or 0) + scope + incidents + env + policy


def _needs_attention(agent: dict) -> bool:
    """Does this agent need human attention?

    "Not determined" counts as needing attention - an agent you cannot prove is governed
    is exactly an exception - but the REASON string must say that rather than imply a
    violation. See _fetch_exceptions.
    """
    incidents = agent.get("open_incidents")
    return (
        agent.get("governance_status") != "compliant"
        or (incidents is not None and incidents > 0)
        or (agent.get("scope_level") == 4 and agent.get("environment") == "prod")
    )


#: Every attribute the `compliant` verdict requires, named once so the predicate, the
#: published method string and the test all read the same list.
COMPLIANCE_REQUIREMENTS = (
    "a healthy deployment status",
    "a MEASURED guardrail/policy attachment (has_policy is True)",
    "a MEASURED open-incident count of zero, excluding demo-seeded rows",
    "a use-case tag that RESOLVED against the registered use-case inventory "
    "(HKMA Principle A.3)",
    "a named accountable owner on that use case (HKMA Principle A.2)",
)

#: The sentence a response publishes so a reader can see what `compliant` was asserted
#: FROM. A bucket whose definition is not on the wire is a label, not a measurement.
COMPLIANCE_METHOD = (
    "`compliant` requires ALL of: " + "; ".join(COMPLIANCE_REQUIREMENTS)
    + ". Any one of those unmeasured yields `unknown`, which is NOT a violation count. "
    "Expect 0 compliant on an estate with no declared governance - that 0 is a measured "
    "shortfall, and `unknown` is the agents nobody could assess."
)


def _derive_governance_status(agent: dict) -> str:
    """Governance status from MEASURED attributes only; "unknown" when undeterminable.

    Two arms of an earlier version asserted verdicts from absent data:

      - `if not has_policy and (scope >= 3 or env == "prod")` ran against a hardcoded
        scope of 3 and a hardcoded env of "prod", so its condition was a constant.
      - `if status in ("PREPARED","READY","ACTIVE","AVAILABLE"): return "compliant"`
        declared an agent GOVERNANCE-COMPLIANT because its DEPLOYMENT status was healthy.
        Those are unrelated claims. A READY runtime with no policy, no owner and no
        declared scope is not compliant; it is unassessed.

    Removing the second one left `compliant` with NO REACHABLE CODE PATH AT ALL. This
    function was the bucket's only writer, so `governance.compliant` was 0 on every
    estate, by construction - a published label that no input could ever produce, which
    is the same defect class as a gate that cannot fail. It coloured a progress bar and
    fed `pct_compliant`, so "0% governed" was a constant masquerading as a measurement.

    THE REACHABLE DEFINITION, and why these five limbs. Every one is a POSITIVE
    measurement, never an absence read as a pass:

      status         healthy, from the platform's own list call
      has_policy     `is True` - a guardrail was READ on the resource. `None` (AgentCore
                     exposes no policy field) is unmeasured, and `not has_policy` would
                     have treated it as measured-absent.
      open_incidents `== 0` and NOT None - the Operations join succeeded and named no
                     non-seeded open incident for this agent (see _apply_open_incidents).
      use_case_name  the `ava:use-case-id` tag RESOLVED against the registered inventory.
                     Requires both the Tier 2 tag read and the Tier 1 registry read, so
                     an unreadable registry correctly yields `unknown` rather than a pass.
      owner          a named accountable owner declared on that use case.

    An agent satisfying all five has been measured as: running, guardrailed, incident-free,
    inside the approved inventory, and owned. That is a defensible `compliant`, and it is
    the strongest claim this estate's readable attributes support. Nothing weaker belongs
    in a bucket a progress bar is coloured from.

    The verdict ORDER matters: blocked beats review_needed beats compliant. A finding is
    never outranked by a pass.
    """
    status = agent.get("status", "")

    if status in ("FAILED", "INACTIVE", "STOPPED"):
        return "blocked"

    # The MEASURED bucket only. Demo-seeded incidents live in `open_incidents_seeded` and
    # must not produce a governance finding - see _apply_open_incidents.
    incidents = agent.get("open_incidents")
    if incidents is not None and incidents > 0:
        return "review_needed"

    # Measured False, not None: an unreadable policy state is not a finding.
    if agent.get("has_policy") is False:
        return "review_needed"

    if (
        agent.get("has_policy") is True
        and incidents == 0
        and agent.get("use_case_name")
        and agent.get("owner")
    ):
        return "compliant"

    return "unknown"


def _derive_risk_score(agent: dict) -> Optional[int]:
    """Composite risk 0-100, or None when too few inputs were measured.

    The four terms are autonomy scope, environment, open incidents and policy attachment.
    On a Bedrock/AgentCore estate the first three have no AWS source at all, so this
    returns None for every agent until an operator supplies a classification - which is
    the correct answer, and the reason the fleet's risk distribution now reports
    `not_determined` instead of putting all 38 agents in `high`.
    """
    scope_val = agent.get("scope_level")
    env_val = agent.get("environment")
    incidents_val = agent.get("open_incidents")
    policy_val = agent.get("has_policy")

    measured = sum(
        1 for v in (scope_val, env_val, incidents_val, policy_val) if v is not None
    )
    if measured < _RISK_MIN_MEASURED_INPUTS:
        return None

    score = 0
    score += (scope_val - 1) * 16
    score += 18 if env_val == "prod" else (8 if env_val == "pilot" else 0)
    score += incidents_val * 14
    score += 0 if policy_val else 16
    return min(100, score)


class GovernFleetService:
    def __init__(self, region: str = "us-east-1"):
        #: Fallback region, used only when the governed-region set is empty. The
        #: fleet is read per governed region (see _fetch_all_agents), so this is
        #: NOT the region the data comes from.
        self.region = region

    def _bedrock_agent(self, region: str):
        return aws_clients.client("bedrock-agent", region)

    def _agentcore(self, region: str):
        return aws_clients.client("bedrock-agentcore-control", region)

    def _bedrock(self, region: str):
        return aws_clients.client("bedrock", region)

    def _scope_key(self) -> str:
        """Cache-key component covering the whole governed set, not one region.

        Keying on self.region would serve a single-region aggregate after a region
        is pulled into governance, until the TTL happened to expire.
        """
        return ",".join(get_governed_regions() or [self.region])

    # ─────────────────── Data fetching (raw agent lists) ───────────────────

    def _blank_agent(self, region: str) -> dict:
        """The normalized agent shape with every governance attribute UNMEASURED.

        Each enricher fills in only what it actually read. Starting from None rather than
        from a plausible default is the whole fix for this service: the previous mapper
        stamped `scope_level=3`, `environment="prod"`, `model="Unknown"` and a per-platform
        `has_policy` literal onto every agent, so four of the five inputs to the risk and
        governance verdicts were constants - every agent scored identically and every
        distribution on the fleet page was a fabrication under a Live badge.
        """
        return {
            "id": None,
            "name": None,
            "platform": None,
            "status": "UNKNOWN",
            "provider": "aws",
            "region": region,
            "business_unit": None,
            # Measured where the platform exposes it; see the per-enricher comments.
            "model": None,
            "has_policy": None,
            "network_mode": None,
            # The `ava:use-case-id` tag, read off the resource. This is the intent anchor:
            # it binds the agent to a registered use case, and an agent whose tags were
            # READ and carry no such tag is the shadow-A.I. finding rather than a gap in
            # this service.
            "use_case_id": None,
            # HOW the line above was established, and whether it was established at all.
            # `use_case_id: None` is NOT self-describing: it is the value for a runtime
            # measured as untagged AND for one whose ListTagsForResource was refused, and
            # those are opposite facts. Without these three the summary counted a denial
            # as shadow A.I. - an alarming verdict manufactured from a permission error,
            # which then reached HKMA-A-3 as OUTCOME_FAIL at confidence 0.8.
            #
            # Starts at tags-not-read / False so an enricher that returns before reaching
            # the tag read cannot leave a falsy default that reads as a measured absence.
            "scope_source": SCOPE_TAGS_NOT_READ,
            "scope_live": False,
            "scope_note": None,
            # Declared by an operator on the registered use case, not measured from AWS,
            # and resolved in _fetch_all_agents once the tag is known. Kept in one block
            # because they share a provenance: `declared`, never `measured`.
            "use_case_name": None,
            "owner": None,
            "technical_owner": None,
            "lifecycle_status": None,
            "approval_status": None,
            "risk_classification": None,
            # Not published by AWS anywhere on a Bedrock/AgentCore estate - surveyed
            # across all 38 agents on the reference estate, on BOTH platforms. Populated
            # from the agent's registered use case when one is bound and declares them.
            # See FleetSummary's docstring.
            "environment": None,
            "scope_level": None,
            # The MEASURED bucket: open incidents naming this agent that are NOT demo
            # seed. None until `_apply_open_incidents` runs; 0 only ever means the join
            # succeeded. See that method for why the two buckets are separate.
            "open_incidents": None,
            "open_incidents_seeded": None,
            # ── the EXECUTION ROLE, and how it was established ──
            #
            # CARRIED AT ZERO MARGINAL AWS COST, which is the whole reason it lives here
            # rather than in a second fan-out. Both enrichers ALREADY make the call whose
            # response contains it and were discarding the field:
            #
            #   _enrich_classic_agent      bedrock-agent:GetAgent      -> agentResourceRoleArn
            #   _enrich_agentcore_runtime  GetAgentRuntime             -> roleArn
            #
            # `govern_inventory_gate_service._resolve_roles` pays one EXTRA call per agent
            # to learn the same thing (measured there at 5.94s for 38 agents). That walk
            # is not removed here - it serves the enforcement path, which must resolve the
            # role through the same resolver it writes to - but every READ-ONLY consumer
            # can now join on this instead of paying for a second resolution.
            #
            # `execution_role_source` is NOT decoration and `execution_role_arn: None` is
            # NOT self-describing - it is the value for an agent whose describe call was
            # DENIED and for one whose platform returned no role field, and those are
            # opposite facts needing opposite fixes (grant the read / fix the resource).
            # Same three-state discipline as `scope_source` above, and for the same
            # reason: a surface that reads the null without reading the source publishes
            # an IAM gap as an unconfigured agent.
            #
            # Starts at role-not-read / False so an enricher that returns before reaching
            # the describe cannot leave a falsy default that reads as a measured absence.
            "execution_role_arn": None,
            "execution_role_name": None,
            "execution_role_source": ROLE_NOT_READ,
            "execution_role_live": False,
            "execution_role_note": None,
        }

    def _enrichment_failed_agent(
        self,
        region: str,
        platform: str,
        agent_id: str,
        name: Optional[str],
        status: Optional[str],
        exc: Exception,
    ) -> dict:
        """The placeholder for an agent whose enricher raised outside its except clause.

        The agent IS in the estate - its id, name and status came from the list call that
        found it - so it keeps its row and its place in `total`. Everything the enricher
        would have measured stays unmeasured, which puts it in `inventory_unreadable`:
        its attribution was not established, which is not the same fact as carrying no
        tag. Previously the whole row was discarded and `total` shrank instead.

        The scope reading names the EXCEPTION CLASS, never the message: a message can
        carry an ARN or an account id, and `scope_tag_failure` is documented to take a
        contractual AWS code for exactly that reason. `denied=False` because no denial
        was reported - nothing reached AWS to be denied.
        """
        row = self._blank_agent(region)
        row.update({
            "id": agent_id,
            "name": name or agent_id,
            "platform": platform,
            "status": status or "UNKNOWN",
        })
        self._apply_scope_reading(
            row,
            scope_tag_failure(
                type(exc).__name__,
                f"{platform} enrichment",
                denied=False,
            ),
        )
        # Same treatment for the role, same reasoning. `role_read_failure` rather than
        # `role_not_read`: an attempt WAS made and it raised, which is a different fact
        # from nobody having looked, and leaving this on the role-not-read default would
        # have understated what went wrong on this row.
        self._apply_role_reading(
            row,
            role_read_failure(
                type(exc).__name__,
                f"{platform} enrichment",
                denied=False,
            ),
        )
        return row

    @staticmethod
    def _apply_scope_reading(row: dict, reading: ScopeTagReading) -> None:
        """Stamp a scope reading onto an agent row. The ONLY writer of these four keys.

        Replaces `_use_case_from_tags`, which returned a bare `Optional[str]` and so
        could not distinguish "tags read, no tag" from "the read was refused". Both
        arrived as None, and `_fetch_summary` then counted the refusal as an agent
        outside the inventory. The classification itself is
        `core.use_case_scope.classify_scope_tags` - the same function
        `govern_agentcore_service` uses - so the two services cannot disagree about
        what a tag map means.

        `use_case_id` is set ONLY from a completed read. A failure leaves it None with
        `scope_live=False`, which is what keeps the agent out of BOTH the tagged and the
        untagged bucket instead of silently landing in the alarming one.
        """
        row["use_case_id"] = reading.use_case_id
        row["scope_source"] = reading.source
        row["scope_live"] = reading.live
        row["scope_note"] = reading.note

    @staticmethod
    def _apply_role_reading(row: dict, reading: ExecutionRoleReading) -> None:
        """Stamp an execution-role reading onto an agent row. The ONLY writer of these five.

        Exact sibling of `_apply_scope_reading` above, and the reason is the same: the
        four keys must move together or a consumer can read a stale source beside a fresh
        null. `role_arn` is set ONLY from a completed read; a failure leaves it None with
        `execution_role_live=False`, which keeps the agent out of BOTH the has-role and
        the no-role bucket instead of silently landing in the alarming one.

        `execution_role_arn` holds the UNMASKED ARN and is INTERNAL. Nothing in
        `models/govern_fleet.py` carries it, and every response built off these rows is
        assembled field by field (`_fetch_summary`, `_fetch_inventory`, `_fetch_exceptions`
        and the heatmap all read named keys rather than splatting the dict), so adding it
        here publishes nothing. A consumer that wants to SHOW a role must publish
        `execution_role_name` or `mask_arn(...)` - the raw ARN carries the account id.
        """
        row["execution_role_arn"] = reading.role_arn
        row["execution_role_name"] = reading.role_name
        row["execution_role_source"] = reading.source
        row["execution_role_live"] = reading.live
        row["execution_role_note"] = reading.note

    def _read_scope_tags(
        self, client, arn: str, api: str
    ) -> tuple[ScopeTagReading, Optional[dict]]:
        """One `list_tags_for_resource` call, as a reading rather than an exception.

        Never raises: every outcome is a reading, including the failures. `api` is the
        IAM-shaped `<service>:<Operation>` string so the note names the grant an
        operator has to add. The denial decision is taken HERE, against the platform's
        canonical `core.aws_paging.DENIAL_CODES`, and passed to the pure helper.

        Returns the raw tag map ALONGSIDE the reading, and `None` for it when the read
        did not complete. The caller needs the same map for `business_unit`, and
        returning it is what avoids either a second API call or a shared cache - this
        runs inside a thread fan-out, where instance state would be a race. `None`
        rather than `{}` so the caller cannot read an unmeasured tag set as an empty one.

        The ARN is deliberately absent from every note - it names an account - so the
        note carries the operation and the error code instead, which is what is needed
        to fix an IAM gap.
        """
        try:
            tags = client.list_tags_for_resource(resourceArn=arn).get("tags") or {}
        except (BotoCoreError, ClientError) as e:
            response = getattr(e, "response", None)
            code = (
                str((response.get("Error") or {}).get("Code") or "") or None
                if isinstance(response, dict)
                else None
            )
            # A BotoCoreError never reached the service, so it has no contractual code
            # and must not be given a synthetic one; the exception CLASS names the fault
            # without implying AWS returned a decision.
            code = code or type(e).__name__
            logger.warning(
                "%s failed (%s); scope attribution is UNKNOWN for this agent, not absent",
                api,
                code,
            )
            return scope_tag_failure(code, api, denied=code in DENIAL_CODES), None
        return classify_scope_tags(tags), tags

    def _enrich_classic_agent(self, region: str, summary: dict) -> dict:
        """One classic Bedrock agent, with its real model, policy state and team tag.

        A failed read leaves the attribute None rather than substituting a value: an
        unreadable `guardrailConfiguration` is not the same fact as no guardrail attached.
        """
        agent_id = summary["agentId"]
        row = self._blank_agent(region)
        row.update({
            "id": fleet_agent_id("bedrock-agent", agent_id),
            "name": summary.get("agentName", agent_id),
            "platform": "bedrock-agent",
            "status": summary.get("agentStatus", "UNKNOWN"),
        })

        client = self._bedrock_agent(region)
        try:
            a = client.get_agent(agentId=agent_id)["agent"]
        except (BotoCoreError, ClientError) as e:
            logger.warning("GetAgent failed for %s in %s: %s", agent_id, region, e)
            # GetAgent is where this agent's ARN comes from, so losing it loses the tag
            # read too. Said explicitly rather than left on the tags-not-read default,
            # because the cause is a different one and the fix is a different grant.
            self._apply_scope_reading(
                row,
                no_arn_reading(
                    "bedrock-agent:GetAgent did not answer, and ListAgents summaries "
                    "carry no ARN, so there was no ARN to read tags on."
                ),
            )
            # GetAgent is ALSO where `agentResourceRoleArn` comes from, so the same
            # failure loses the role. Recorded as its own reading rather than left on the
            # role-not-read default: "we were refused" and "nobody asked" need different
            # fixes, and only the error code is carried (an AccessDenied MESSAGE quotes
            # the caller's assumed-role ARN, account id included).
            code = _aws_error_code(e)
            self._apply_role_reading(
                row,
                role_read_failure(
                    code, "bedrock-agent:GetAgent", denied=code in DENIAL_CODES
                ),
            )
            return row

        row["model"] = a.get("foundationModel") or None
        # ZERO ADDITIONAL AWS CALLS. `agentResourceRoleArn` is already in this response
        # and was being discarded. `govern_inventory_gate_service._resolve_roles` pays a
        # whole extra GetAgent per agent to learn the same thing; every read-only
        # consumer can now join on this field instead.
        self._apply_role_reading(
            row,
            classify_execution_role_arn(
                a.get("agentResourceRoleArn"), api="bedrock-agent:GetAgent"
            ),
        )
        # Presence of a guardrail association IS the policy signal, and its absence is a
        # MEASURED absence: GetAgent returns the whole agent, so a missing
        # guardrailConfiguration means none is attached. Measured against this estate: all
        # 7 classic agents return null, so the old hardcoded False was right by luck.
        row["has_policy"] = bool(a.get("guardrailConfiguration"))

        # GetAgent's full response DOES include agentArn, which is why this service can
        # attribute all 7 classic agents on the reference estate while
        # /govern/inventory-gate/status reports them unreadable: that surface reads only
        # ListAgents summaries, which carry no ARN.
        arn = a.get("agentArn")
        if not arn:
            self._apply_scope_reading(
                row,
                no_arn_reading("bedrock-agent:GetAgent returned no agentArn."),
            )
            return row

        # Was a bare log-and-continue, which left use_case_id at None and so made a
        # refused tag read indistinguishable from a measured absence.
        reading, tags = self._read_scope_tags(
            client, arn, "bedrock-agent:ListTagsForResource"
        )
        self._apply_scope_reading(row, reading)
        if tags is not None:
            # A real org dimension where the estate actually carries one.
            # business_unit used to be the literal platform name ("Bedrock Agents"),
            # which made the "by business unit" heatmap a by-platform chart wearing an
            # org label. Measured tag keys on this estate: team, project, role,
            # finopsmanaged - and no environment/env/stage tag, which is why
            # `environment` is declared on the use case rather than read here.
            #
            # Guarded on `tags is not None` so an unreadable tag set leaves this None
            # (unknown) rather than asserting the agent belongs to no team.
            row["business_unit"] = tags.get("team") or tags.get("project") or None
        return row

    def _enrich_agentcore_runtime(self, region: str, summary: dict) -> dict:
        """One AgentCore runtime, with its real network mode.

        `model` and `has_policy` stay None here BY CONSTRUCTION, not by omission:
        GetAgentRuntime returns arn/name/version/role/network/lifecycle/protocol/env-vars
        and nothing else. The model lives inside the container image, and there is no
        guardrail or policy field at all - which is why the previous hardcoded
        `has_policy=True` ("AgentCore has policy engine") was not merely unmeasured but
        affirmatively wrong.
        """
        runtime_id = summary["agentRuntimeId"]
        row = self._blank_agent(region)
        row.update({
            "id": fleet_agent_id("agentcore-runtime", runtime_id),
            "name": summary.get("agentRuntimeName", runtime_id),
            "platform": "agentcore-runtime",
            "status": summary.get("status", "UNKNOWN"),
        })
        client = self._agentcore(region)
        try:
            r = client.get_agent_runtime(agentRuntimeId=runtime_id)
        except (BotoCoreError, ClientError) as e:
            logger.warning("GetAgentRuntime failed for %s in %s: %s", runtime_id, region, e)
            # The role is lost with the describe, and that is a DIFFERENT fact from the
            # runtime exposing no role. Note this path still goes on to read tags off the
            # ARN from the LIST response, so attribution survives a failed describe while
            # the role does not - which is exactly why the two readings are separate.
            code = _aws_error_code(e)
            self._apply_role_reading(
                row,
                role_read_failure(
                    code,
                    "bedrock-agentcore-control:GetAgentRuntime",
                    denied=code in DENIAL_CODES,
                ),
            )
        else:
            # The one governance signal AgentCore does publish, and this view ignored it.
            row["network_mode"] = (r.get("networkConfiguration") or {}).get("networkMode") or None
            # ZERO ADDITIONAL AWS CALLS: `roleArn` is already in this response and was
            # being discarded. This is the cheapest definitive answer AWS offers for an
            # AgentCore runtime's role - the same field `resolve_execution_role` returns.
            self._apply_role_reading(
                row,
                classify_execution_role_arn(
                    r.get("roleArn"), api="bedrock-agentcore-control:GetAgentRuntime"
                ),
            )

        # AgentCore runtimes ARE taggable, and this service previously read tags only for
        # classic agents - so 27 of the 31 runtimes on the reference estate carried tags
        # nothing looked at. An earlier probe of mine concluded the opposite because it
        # passed a malformed ARN; bedrock-agentcore-control exposes
        # list/tag/untag-TagsForResource and they work on the runtime ARN.
        arn = summary.get("agentRuntimeArn")
        if not arn:
            self._apply_scope_reading(
                row,
                no_arn_reading(
                    "ListAgentRuntimes returned no agentRuntimeArn for this runtime."
                ),
            )
            return row

        reading, tags = self._read_scope_tags(
            client, arn, "bedrock-agentcore:ListTagsForResource"
        )
        self._apply_scope_reading(row, reading)
        if tags is not None:
            # `agentcore:project-name` is the toolkit's own tag and is the nearest
            # thing to an org dimension these runtimes carry. Guarded on
            # `tags is not None` for the same reason as the classic path: a refused read
            # must not assert that this runtime carries no team.
            row["business_unit"] = (
                tags.get("team")
                or tags.get("project")
                or tags.get("agentcore:project-name")
                or None
            )
        return row

    def _fetch_region_agents(self, region: str) -> tuple[List[dict], bool, List[str]]:
        """Agents in one region, normalized. Returns (agents, live, source_parts).

        The per-agent enrichment is fanned out across a bounded pool because it is one or
        two AWS calls PER AGENT (GetAgent + ListTagsForResource for classic,
        GetAgentRuntime for AgentCore). Serially that is ~45 round trips on this estate
        inside a request the UI waits on; the TTL is 120s, so a cold load must not cost
        tens of seconds. Each enricher is independently graceful, so one failure costs one
        agent's attributes rather than the region.
        """
        agents: List[dict] = []
        sources: List[str] = []
        live = False

        # 1) Bedrock Agents (classic)
        classic_summaries: List[dict] = []
        try:
            paginator = self._bedrock_agent(region).get_paginator("list_agents")
            for page in paginator.paginate():
                classic_summaries.extend(page.get("agentSummaries", []))
            live = True
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"Bedrock Agents unavailable in {region}: {e}")
            sources.append(f"Bedrock unavailable ({region})")
        else:
            classic = self._fan_out(
                lambda s: self._enrich_classic_agent(region, s),
                classic_summaries,
                lambda s, e: self._enrichment_failed_agent(
                    region, "bedrock-agent", fleet_agent_id("bedrock-agent", s.get("agentId")),
                    s.get("agentName"), s.get("agentStatus"), e,
                ),
            )
            agents.extend(classic)
            measured_models = sum(1 for a in classic if a["model"])
            sources.append(
                f"{len(classic)} Bedrock ({measured_models} model(s) read)"
            )

        # 2) AgentCore runtimes
        runtime_summaries: List[dict] = []
        try:
            paginator = self._agentcore(region).get_paginator("list_agent_runtimes")
            for page in paginator.paginate():
                runtime_summaries.extend(page.get("agentRuntimes", []))
            live = True
        except (BotoCoreError, ClientError) as e:
            logger.warning(f"AgentCore unavailable in {region}: {e}")
            sources.append(f"AgentCore unavailable ({region})")
        else:
            runtimes = self._fan_out(
                lambda s: self._enrich_agentcore_runtime(region, s),
                runtime_summaries,
                lambda s, e: self._enrichment_failed_agent(
                    region, "agentcore-runtime", fleet_agent_id("agentcore-runtime", s.get("agentRuntimeId")),
                    s.get("agentRuntimeName"), s.get("status"), e,
                ),
            )
            agents.extend(runtimes)
            measured_net = sum(1 for a in runtimes if a["network_mode"])
            sources.append(
                f"{len(runtimes)} AgentCore ({measured_net} network mode(s) read)"
            )

        return agents, live, sources

    @staticmethod
    def _fan_out(fn, items: List[dict], fallback) -> List[dict]:
        """Run an enricher over every item concurrently, dropping nothing.

        Order is not preserved and does not matter - every consumer either aggregates or
        re-sorts. An enricher that raises something outside its own except clause would
        otherwise lose the whole batch, so the result is collected per future.

        "DROPPING NOTHING" IS NOW TRUE. It was not before, and the docstring's own claim
        was the clue. Every enricher guards its AWS calls with a TYPED
        `except (BotoCoreError, ClientError)`, which is right - a synthetic error code
        must not be invented for a fault AWS never reported - but it means anything else
        (a response-shape `KeyError`, a `TypeError` from a None, a bug in a helper)
        escapes to here, where the row was LOGGED AND DISCARDED. `_fetch_summary` then
        took `total=len(agents)` over the survivors, so the fleet silently got smaller.
        Measured 2026-10-26 by raising a `RuntimeError` in 3 of the 31 AgentCore
        enrichers: total 38 -> 35, the four inventory buckets still partitioned
        (35 == 35 + 0) because the denominator shrank with them, and `source` reported
        "28 AgentCore" with no statement that 3 agents had been lost. Every derived
        percentage on the page was then over 35.
        That is the one failure the three-bucket rule exists to forbid - an unmeasured
        agent made indistinguishable from an agent that is not there - and it was
        invisible to the partition assertion by construction.

        So a failure now yields `fallback(item, exc)`: the agent's identity (which came
        from the LIST call and is therefore still known) with every governance attribute
        unmeasured. It keeps its place in `total` and lands in `inventory_unreadable`,
        because its attribution genuinely was not established. `fallback` is a required
        argument rather than defaulted: a future caller must choose a placeholder shape,
        not silently inherit the dropping behaviour again.
        """
        if not items:
            return []
        out: List[dict] = []
        with ThreadPoolExecutor(max_workers=min(_ENRICH_WORKERS, len(items))) as pool:
            futures = {pool.submit(fn, i): i for i in items}
            for future in as_completed(futures):
                item = futures[future]
                try:
                    out.append(future.result())
                except Exception as e:  # noqa: BLE001 - one agent must not cost the fleet
                    logger.warning(
                        "agent enrichment raised (%s); substituting a fully-unmeasured "
                        "placeholder so the agent keeps its place in the fleet total",
                        type(e).__name__,
                    )
                    try:
                        out.append(fallback(item, e))
                    except Exception as fe:  # noqa: BLE001
                        # The PLACEHOLDER failed too, so there is nothing honest to put in
                        # this agent's place. Returning a shorter list is the one outcome
                        # that must not happen - it publishes a smaller estate - so this
                        # fails the whole read loudly instead. A 500 is recoverable; a
                        # silently undercounted fleet under a Live badge is not.
                        raise AssertionError(
                            "fleet enrichment could not even build a placeholder for an "
                            f"agent ({type(e).__name__} then {type(fe).__name__}); "
                            "refusing to return a fleet that is short one agent, because "
                            "`total` is len(agents) and the shortfall would be invisible"
                        ) from fe
        if len(out) != len(items):
            # The invariant this function's name promises, asserted where both numbers are
            # in scope. Nothing published downstream can detect a breach: `total` is
            # `len(out)`, so a lost row shrinks the fleet AND its own denominator and the
            # partition check in `_fetch_summary` still passes. This is the only place the
            # two counts coexist, so it is the only place the guard can work.
            raise AssertionError(
                f"fleet enrichment lost {len(items) - len(out)} of {len(items)} agent(s); "
                "every item must yield a row or a placeholder, because a dropped agent "
                "silently shrinks the fleet total it would otherwise be counted in"
            )
        return out

    def _apply_open_incidents(self, agents: List[dict]) -> tuple[bool, str]:
        """Join each agent to its OPEN incidents from the Operations store.

        `open_incidents` was `None` for every agent with the note "this service joins no
        incident source", and that None is why `_derive_risk_score` returned None for the
        whole fleet - it is one of the four inputs the composite needs.

        The source is the Operations DynamoDB store, NOT PagerDuty. Both were checked:
        PagerDuty reports `live=False` ("not configured, so no incident lookup was
        attempted"), while the Operations store is live with real rows whose
        `affected_agents` lists are populated. Wiring the unconfigured connector would
        have produced a measured-looking zero from a feed that never ran.

        MATCHING, and its limits stated rather than hidden. `affected_agents` holds bare
        agent NAMES while this service keys on `<platform>-<id>`, so the join is on the
        agent's name - exact first, then the AgentCore `<project>_<target>` first
        segment, because the toolkit names a runtime `soctriage_soctriage` when project
        and target coincide and an incident naturally references `soctriage`. That second
        rule is a documented naming convention, not a fuzzy match: it compares whole
        segments and never does substring or prefix matching. Any reference that resolves
        to no agent is COUNTED AND REPORTED in the note rather than dropped, because an
        incident naming an agent nobody can find is its own finding.

        PROVENANCE. Seeded demo rows are split into `open_incidents_seeded` and kept out
        of `open_incidents`, which is the only one any derivation reads. See the long
        comment at the split below, and core/incident_provenance.py for the predicate.

        Returns `(live, note)`. `live=False` means the incident read failed, which keeps
        BOTH counters at None - unknown, not zero.
        """
        if not agents:
            return True, ""

        try:
            from services.govern_operations_service import GovernOperationsService

            # `region` is the TABLE's region (tier 1, control plane) while
            # `govern_region` is the governed fleet's - the operations route builds it
            # exactly this way, and getting them the wrong way round points the read at
            # an empty table in the wrong region.
            ops = GovernOperationsService(
                table_name=settings.GOVERN_OPERATIONS_TABLE_NAME,
                region=region_config.table_region("GOVERN_OPERATIONS"),
                govern_region=settings.GOVERN_AWS_REGION,
            )
            # `list_incidents`, not `get_incidents` - the latter does not exist, and
            # calling it was caught only because this join degrades honestly rather than
            # raising: the fleet reported "incident source unreadable" and left
            # open_incidents at None instead of publishing a zero.
            #
            # limit is raised above the default 50 because this is an aggregate over the
            # whole fleet, not a page of a UI list.
            resp = ops.list_incidents(days=90, limit=500)
        except Exception as e:  # noqa: BLE001 - the fleet must survive an ops outage
            logger.warning("Open-incident join unavailable: %s", e)
            return False, "incident source unreadable"

        if not resp.live:
            # Measured-unreadable, not measured-zero. Leaving open_incidents at None is
            # the whole point: a 0 here would read as an incident-free fleet.
            return False, f"incident source not live ({resp.source})"

        # Only OPEN incidents. A resolved incident is not a current risk input, and
        # counting history would make the score drift upward forever.
        open_states = {"open", "investigating", "identified", "monitoring"}

        # SEEDED ROWS DO NOT DRIVE A GOVERNANCE VERDICT.
        #
        # Measured 2026-10-24 and still true: all six incidents in the reference account's
        # Operations store are demo seed written by scripts/demo/seed_ai_ops_demo.py. They
        # come back from DynamoDB with `live: true`, which is the backend's honest answer
        # about the TRANSPORT and not about the rows, and this join had no provenance
        # filter at all. So those six plants produced `review_needed` in
        # `_derive_governance_status`, +14 each in `_derive_risk_score`, an entry in the
        # attention queue, and a `* 12` risk charge in the Agent Registry - while
        # /govern/operations, reading the SAME rows, correctly badged every one of them as
        # seeded demo data.
        #
        # Two counters, never one. `open_incidents` is the MEASURED bucket and is what
        # every derivation reads; `open_incidents_seeded` is published beside it so the
        # denominator is visible and a reader can see that "0 open" means "0 that are not
        # plants", not "the store was empty". The predicate is named in the note via
        # SEEDED_PREDICATE_NOTE - a split whose detector is not published is a number
        # nobody can check.
        name_to_count: Dict[str, int] = defaultdict(int)
        name_to_seeded: Dict[str, int] = defaultdict(int)
        open_total = open_seeded = 0
        for inc in resp.incidents:
            if (inc.status or "").lower() not in open_states:
                continue
            open_total += 1
            seeded = is_seeded_incident(inc.title, inc.tags)
            if seeded:
                open_seeded += 1
            bucket = name_to_seeded if seeded else name_to_count
            for ref in (inc.affected_agents or []):
                bucket[str(ref).strip().lower()] += 1

        def _lookup(table: Dict[str, int], name: str) -> tuple[Optional[int], Optional[str]]:
            """(count, matched key) for `name`, else the `<project>_<target>` head."""
            if name in table:
                return table[name], name
            # The AgentCore `<project>_<target>` convention: a runtime called
            # `soctriage_soctriage` is the `soctriage` an incident references.
            # Whole-segment comparison only.
            head = name.split("_", 1)[0]
            if head in table:
                return table[head], head
            return None, None

        affected = unresolved = 0
        matched_refs: set = set()
        for agent in agents:
            name = (agent.get("name") or "").strip().lower()
            if not name:
                agent["open_incidents"] = 0
                agent["open_incidents_seeded"] = 0
                continue
            count, key = _lookup(name_to_count, name)
            if key is not None:
                matched_refs.add(key)
            seeded_count, seeded_key = _lookup(name_to_seeded, name)
            if seeded_key is not None:
                matched_refs.add(seeded_key)
            # 0 is a MEASURED zero here: the incident read succeeded and named no
            # non-seeded incident for this agent. That is different from the None it
            # replaces, and different again from "the only rows naming it are plants",
            # which is `open_incidents == 0` with `open_incidents_seeded > 0`.
            agent["open_incidents"] = count or 0
            agent["open_incidents_seeded"] = seeded_count or 0
            if count:
                affected += 1

        # Over BOTH tables: a seeded incident naming an agent nobody can find is still a
        # dangling reference, and counting only the measured table would silently drop it.
        # Set difference rather than a length subtraction, so a stray entry in
        # `matched_refs` could never make this go negative.
        unresolved = len((set(name_to_count) | set(name_to_seeded)) - matched_refs)
        parts = [
            f"{affected} agent(s) with an open incident that is not demo seed "
            f"({open_total - open_seeded} of {open_total} open incident(s) measured, "
            f"{open_seeded} seeded; {SEEDED_PREDICATE_NOTE})"
        ]
        if unresolved:
            parts.append(
                f"{unresolved} incident agent reference(s) matched no agent in the fleet"
            )
        return True, ", ".join(parts)

    def _apply_declared_governance(self, agents: List[dict]) -> tuple[bool, str]:
        """Copy each bound use case's declared governance onto its agents.

        Returns `(live, note)` where `live` is False only when the declarations could not
        be READ. That distinction is the whole point: an unreadable prioritization table
        means every agent's owner, environment and autonomy scope is UNKNOWN, whereas a
        readable table with nothing declared means they were measured as undeclared. Both
        render as "not determined", but only the second is a statement about the estate.

        An agent tagged with a `uc-` id that no registered use case claims is left
        unbound and counted in the note. That is a DANGLING reference - a real finding,
        and a different one from having no tag at all - so it is named rather than
        silently treated as untagged.
        """
        if not agents:
            return True, ""

        try:
            resolver = UseCaseScopeResolver(
                table_name=settings.PRIORITIZATION_TABLE_NAME,
                region=region_config.table_region("PRIORITIZATION"),
            )
            gov_map, live, note = resolver.governance_map()
        except (BotoCoreError, ClientError, ValueError) as e:
            logger.warning("Declared governance could not be resolved: %s", e)
            for agent in agents:
                agent["governance_declarations_live"] = False
            return False, "declared governance unavailable"

        tagged = bound = dangling = 0
        for agent in agents:
            # Stamped on every agent so the aggregations can tell "no owner declared"
            # from "declarations unreadable" without threading another return value
            # through _fetch_all_agents' four callers.
            agent["governance_declarations_live"] = live
            uc_id = agent.get("use_case_id")
            if not uc_id:
                continue
            tagged += 1
            declared = gov_map.get(uc_id)
            if declared is None:
                # Keep the tag on the agent: it is evidence of intent, and blanking it
                # would hide the dangling reference from the exception queue.
                dangling += 1
                continue
            bound += 1
            agent["use_case_name"] = declared.name
            agent["owner"] = declared.business_owner
            agent["technical_owner"] = declared.technical_owner
            agent["lifecycle_status"] = declared.status
            agent["approval_status"] = declared.go_no_go
            agent["risk_classification"] = declared.risk_score
            # The two attributes AWS cannot supply. Only overwrite when actually
            # declared - a bound use case that leaves them blank must not clobber the
            # None with a None-shaped "measurement".
            if declared.deployment_environment:
                agent["environment"] = declared.deployment_environment
            if declared.autonomy_scope_level:
                agent["scope_level"] = declared.autonomy_scope_level

        if not live:
            return False, f"declared governance unreadable ({note})"

        parts = [f"{tagged}/{len(agents)} agents tagged to a use case"]
        if bound:
            parts.append(f"{bound} resolved")
        if dangling:
            parts.append(f"{dangling} tagged to an unregistered use case")
        return True, ", ".join(parts)

    def _fetch_all_agents(self) -> tuple[List[dict], bool, str, RegionProvenance]:
        """Fetch agents across every governed region, normalized to a common shape.

        The fan-out happens here rather than at the four endpoints because all four
        aggregate the same raw list. Merging four already-aggregated responses would
        mean averaging percentages and re-bucketing distributions per region; fanning
        out at the source means the aggregation code is untouched and correct by
        construction. Every agent carries the region it was read from.

        Returns (agents, live, source_note, region_provenance).
        """
        results = run_over_regions(self._fetch_region_agents)
        # _fetch_region_agents returns (agents, live, sources), not a response model, so
        # liveness has to be read out of the tuple. Without live_of the default reads a
        # `live` field off the result, finds none, and marks EVERY region degraded — the
        # fleet reported "no live data from us-east-1" while serving 36 live agents.
        prov = provenance(results, live_of=lambda res: bool(res[1]))

        agents: List[dict] = []
        source_parts: List[str] = []
        live = False
        for region, res in results:
            if res is None:
                source_parts.append(f"{region} unreachable")
                continue
            region_agents, region_live, region_sources = res
            agents.extend(region_agents)
            live = live or region_live
            if region_sources:
                source_parts.append(f"{region}: {' · '.join(region_sources)}")

        # Apply each agent's DECLARED governance before deriving anything from it: the
        # risk score and governance verdict below read environment and scope_level, so
        # resolving the use-case binding afterwards would compute both from the
        # pre-declaration state and cache the result.
        gov_live, gov_note = self._apply_declared_governance(agents)
        if gov_note:
            source_parts.append(gov_note)

        # Also before the derivations: open_incidents is the fourth risk input, so
        # joining it afterwards would compute every score from the pre-join state.
        inc_live, inc_note = self._apply_open_incidents(agents)
        if inc_note:
            source_parts.append(inc_note)
        _ = inc_live

        # Enrich with derived fields
        for agent in agents:
            if "governance_status" not in agent:
                agent["governance_status"] = _derive_governance_status(agent)
            if "risk_score" not in agent:
                agent["risk_score"] = _derive_risk_score(agent)

        # A fleet read that succeeded against AWS but could not read the declarations is
        # still live - the agents are real - so `live` is not downgraded here. The note
        # names the gap instead, because that is the honest shape: the inventory is
        # measured, its governance attributes are unknown rather than undeclared.
        _ = gov_live

        source_note = " | ".join(source_parts) if source_parts else "No sources available"
        return agents, live, source_note, prov

    # ─────────────────── Summary aggregation ───────────────────

    def get_summary(self) -> FleetSummaryResponse:
        result, cached_at = get_or_load(
            f"fleet:summary:{self._scope_key()}", _TTL,
            self._fetch_summary, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_summary(self) -> FleetSummaryResponse:
        agents, live, source_note, prov = self._fetch_all_agents()

        summary = FleetSummary(
            total=len(agents),
            governance=GovernanceDistribution(),
            risk=RiskDistribution(),
            scope=ScopeDistribution(),
            live=live,
            source=source_note,
        )

        # Denominators for the Optional counters. Each one is published only if at least
        # one agent contributed a real measurement to it, so a 0 that IS published always
        # means a measured zero rather than an unanswered question.
        policy_measured = unprotected = 0
        net_measured = public_net = 0
        incidents_measured = incidents_total = incidents_seeded_total = 0
        blast_radius_measurable = prod_full_agency = 0
        ownerless = 0

        for agent in agents:
            # Governance
            gov = agent.get("governance_status", "unknown")
            if gov == "compliant":
                summary.governance.compliant += 1
            elif gov == "review_needed":
                summary.governance.review_needed += 1
            elif gov == "blocked":
                summary.governance.blocked += 1
            else:
                summary.governance.unknown += 1

            # Risk. The `else` arm used to catch both "scored below 25" and "not scored at
            # all" and call both of them `low`.
            tier = _risk_tier(agent.get("risk_score"))
            if tier == "critical":
                summary.risk.critical += 1
            elif tier == "high":
                summary.risk.high += 1
            elif tier == "medium":
                summary.risk.medium += 1
            elif tier == "low":
                summary.risk.low += 1
            else:
                summary.risk.not_determined += 1

            # Scope
            scope = agent.get("scope_level")
            if scope == 1:
                summary.scope.l1_no_agency += 1
            elif scope == 2:
                summary.scope.l2_prescribed += 1
            elif scope == 3:
                summary.scope.l3_supervised += 1
            elif scope == 4:
                summary.scope.l4_full_agency += 1
            else:
                summary.scope.not_determined += 1

            # Policy. Only a MEASURED absence counts as unprotected; the rest are counted
            # as unmeasured so the two can never be read as the same number.
            has_policy = agent.get("has_policy")
            if has_policy is None:
                summary.policy_unmeasured += 1
            else:
                policy_measured += 1
                if has_policy is False:
                    unprotected += 1

            network_mode = agent.get("network_mode")
            if network_mode:
                net_measured += 1
                if network_mode.upper() == "PUBLIC":
                    public_net += 1

            incidents = agent.get("open_incidents")
            if incidents is not None:
                incidents_measured += 1
                incidents_total += incidents
            # Tallied from its own field, not inferred. The two buckets are measured by
            # the SAME read, so they share `incidents_measured` as their denominator - but
            # summing them into one number would undo the split this exists to publish.
            seeded_incidents = agent.get("open_incidents_seeded")
            if seeded_incidents is not None:
                incidents_seeded_total += seeded_incidents

            # Blast radius needs BOTH inputs; counted only where both were measured.
            if scope is not None and agent.get("environment") is not None:
                blast_radius_measurable += 1
                if agent.get("environment") == "prod" and scope == 4:
                    prod_full_agency += 1

            # Inventory binding, FOUR states. `scope_live` is read FIRST and
            # `use_case_id` second, and that order is the whole fix: an agent whose tag
            # read was DENIED also has `use_case_id is None`, so testing the id first
            # buckets it with the agents that genuinely carry no tag - the shadow-A.I.
            # bucket. "We were not allowed to look" is not "you are not in the
            # inventory". Same ordering, and the same reason, as
            # govern_agentcore_service.partition_scope.
            #
            # `use_case_name` is set only when the tag RESOLVED against the
            # prioritization table, which is what separates a bound agent from a
            # dangling reference.
            if not agent.get("scope_live"):
                summary.inventory_unreadable += 1
            elif not agent.get("use_case_id"):
                summary.not_in_inventory += 1
            elif agent.get("use_case_name") or agent.get("owner"):
                summary.in_inventory += 1
            else:
                summary.dangling_use_case_refs += 1

            if not agent.get("owner"):
                ownerless += 1

            if _needs_attention(agent):
                summary.needs_attention += 1

        # None, not 0, when the declarations were never read: 0 ownerless agents is a
        # strong claim (every agent has a named accountable owner) and an unreadable
        # prioritization table does not establish it.
        declarations_live = bool(agents and agents[0].get("governance_declarations_live"))
        summary.ownerless = ownerless if declarations_live else None

        summary.unprotected = unprotected if policy_measured else None
        summary.public_network = public_net if net_measured else None
        summary.open_incidents = incidents_total if incidents_measured else None
        # Same denominator, same read. None together with the measured half, so a
        # consumer can never see one bucket without the other.
        summary.open_incidents_seeded = (
            incidents_seeded_total if incidents_measured else None
        )
        summary.prod_full_agency = prod_full_agency if blast_radius_measurable else None

        # THE SPLIT BETWEEN in_inventory AND dangling_use_case_refs IS NOT MEASURED BY
        # THE SAME READ AS THE REST, and until now nothing said so.
        #
        # `not_in_inventory` needs only the TIER 2 tag read. The in/dangling split needs a
        # TIER 1 read as well - the prioritization table, in AVA's own control-plane
        # region - and that read fails independently. `declarations_live` above already
        # knows when it did, and was already used to None out `ownerless`; it was simply
        # not applied one bucket over.
        #
        # Measured 2026-10-26 by running this service with Tier 1 pointed at a region with
        # no prioritization table: `in_inventory` collapsed 30 -> 0 and
        # `dangling_use_case_refs` went 0 -> 30, with `live` True, `inventory_unreadable`
        # 0 and the partition assertion below satisfied throughout. Thirty correctly
        # tagged agents published as broken references - an alarming verdict manufactured
        # from a failed read, which is the same defect this file's own comments describe
        # catching in `not_in_inventory`.
        #
        # The flag is published rather than the buckets being merged, because both facts
        # are worth keeping: the agents ARE tagged (measured, Tier 2) and the tag's
        # resolution is unknown (Tier 1 unread). A consumer must not render
        # `dangling_use_case_refs` as a finding while this is False.
        summary.use_case_resolution_measured = declarations_live

        # The honest denominator, and the self-check that the four buckets partition the
        # fleet. Asserted rather than trusted: this cannot fail while the loop above is
        # the only writer, which is exactly why it is worth asserting - a future edit
        # that tallies one of these counts independently gets caught here instead of
        # publishing a split that does not add up. Same contract, and the same reason, as
        # govern_agentcore_service.ScopePartition.partitions.
        summary.inventory_measured = (
            summary.in_inventory
            + summary.not_in_inventory
            + summary.dangling_use_case_refs
        )
        if summary.inventory_measured + summary.inventory_unreadable != summary.total:
            raise AssertionError(
                "fleet inventory buckets do not partition the fleet: "
                f"{summary.in_inventory} in + {summary.not_in_inventory} absent + "
                f"{summary.dangling_use_case_refs} dangling + "
                f"{summary.inventory_unreadable} unreadable != {summary.total} total"
            )
        if summary.inventory_unreadable:
            # Disclosed on the aggregate, not only in the per-agent rows: whoever reads
            # the shadow-A.I. count has to be able to see that it is a floor. Written to
            # BOTH carriers because they are separate strings - `summary.source` was
            # already built from source_note at construction, so appending to the local
            # alone would leave the nested summary silently without the caveat.
            codes = sorted({
                a.get("scope_source")
                for a in agents
                if not a.get("scope_live") and a.get("scope_source")
            })
            source_note = (
                f"{source_note} | {summary.inventory_unreadable} of {summary.total} "
                f"agent(s) had no readable {AGENT_USE_CASE_TAG} tag "
                f"({', '.join(codes)}), so the inventory counts cover "
                f"{summary.inventory_measured} agent(s) and are FLOORS; those agents are "
                "UNKNOWN, not untagged."
            )
            summary.source = source_note

        # ── THE METHOD, NAMED ON THE WIRE ──
        #
        # Two Govern surfaces publish an in-inventory count over the same estate and they
        # DISAGREE: this one and /govern/inventory-gate/status. Both are honest and
        # neither is a correction of the other - they use different readers, and the
        # difference is exactly the classic Bedrock agents. Saying so here, in a field a
        # viewer sees, is the fix: picking one number silently would be worse than
        # publishing both with their methods attached.
        summary.inventory_method = (
            "Attribution read per agent from the resource's own tags. Classic Bedrock "
            "agents cost an extra bedrock-agent:GetAgent first, because "
            "bedrock-agent:ListAgents summaries carry NO ARN field and tags can only be "
            "read on an ARN; GetAgent's full response does include agentArn. AgentCore "
            "runtimes need no extra call - ListAgentRuntimes already returns "
            "agentRuntimeArn. /govern/inventory-gate/status reads only the ListAgents "
            "summaries, so every classic agent lands in its UNREADABLE bucket and its "
            "in-inventory count is LOWER than this one by the number of classic agents "
            "in the fleet. Compare inventory_measured before comparing in_inventory."
        )
        if not summary.use_case_resolution_measured:
            # The in/dangling split is a TIER 1 read and it failed. Said on the wire,
            # because `dangling_use_case_refs` renders as a finding and on this path it is
            # not one. See the comment on `use_case_resolution_measured` above for the
            # 30 -> 0 / 0 -> 30 measurement that found this.
            source_note = (
                f"{source_note} | The use-case REGISTRY could not be read, so the split "
                f"between in-inventory and dangling references is UNMEASURED: the "
                f"{summary.in_inventory + summary.dangling_use_case_refs} agent(s) that "
                "DO carry a use-case tag could not be resolved against it. "
                "dangling_use_case_refs is not a finding on this reading. "
                f"not_in_inventory ({summary.not_in_inventory}) is unaffected - it needs "
                "only the tag read."
            )
            summary.source = source_note

        # Denominator is the DETERMINED agents, not the fleet. Over the fleet, 7 review-
        # needed agents and 31 undeterminable ones would render 0% compliant - which reads
        # as a fleet-wide failure rather than as 31 unanswered questions.
        determined = (
            summary.governance.compliant
            + summary.governance.review_needed
            + summary.governance.blocked
        )
        summary.pct_compliant = (
            round((summary.governance.compliant / determined) * 100) if determined else None
        )
        # WHAT `compliant` MEANS, on the wire. The bucket had no reachable code path at
        # all until 2026-11-02, so "0% governed" was a constant; publishing the predicate
        # is what lets a reader tell a measured shortfall from an unreachable label.
        source_note = f"{source_note} | {COMPLIANCE_METHOD}"
        summary.source = source_note

        return FleetSummaryResponse(
            summary=summary,
            live=live,
            source=source_note,
            note=prov.summary(),
            regions=prov,
        )

    # ─────────────────── Segments (grouped aggregation) ───────────────────

    def get_segments(self, group_by: str = "businessUnit") -> FleetSegmentsResponse:
        result, cached_at = get_or_load(
            f"fleet:segments:{self._scope_key()}:{group_by}", _TTL,
            lambda: self._fetch_segments(group_by), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_segments(self, group_by: str) -> FleetSegmentsResponse:
        agents, live, source_note, prov = self._fetch_all_agents()

        # Every key falls back to NOT_DETERMINED rather than to a plausible value. The
        # environment lens in particular used to default to "dev", which put the entire
        # fleet in a "dev" segment on a heatmap an operator reads to find prod exposure.
        def _bu(a: dict) -> str:
            return a.get("business_unit") or NOT_DETERMINED

        key_fn = {
            "businessUnit": _bu,
            "provider": lambda a: a.get("provider") or NOT_DETERMINED,
            "environment": lambda a: a.get("environment") or NOT_DETERMINED,
        }.get(group_by, _bu)

        buckets: dict[str, dict] = defaultdict(lambda: {
            "total": 0, "compliant": 0, "review_needed": 0, "blocked": 0,
            "unknown": 0, "critical": 0, "high": 0
        })

        for agent in agents:
            key = key_fn(agent)
            b = buckets[key]
            b["total"] += 1

            # FOUR buckets, the same four `_fetch_summary` tallies. The `unknown` arm was
            # missing entirely, so the three published counts did not sum to `total` and
            # nothing on the row said why. Same `else` shape as the summary's loop, so the
            # two aggregations cannot disagree about which bucket an agent is in.
            gov = agent.get("governance_status")
            if gov == "compliant":
                b["compliant"] += 1
            elif gov == "review_needed":
                b["review_needed"] += 1
            elif gov == "blocked":
                b["blocked"] += 1
            else:
                b["unknown"] += 1

            # None tier contributes to neither bucket. A segment's critical+high can
            # therefore be 0 while its total is large, which is the honest shape: those
            # agents are unscored, not low-risk.
            tier = _risk_tier(agent.get("risk_score"))
            if tier == "critical":
                b["critical"] += 1
            elif tier == "high":
                b["high"] += 1

        def _pct(d: dict) -> Optional[int]:
            """Share of the DETERMINED agents, or None. Never a share of the segment.

            This divided by `d["total"]` and returned 0 for an empty one, so a segment of
            agents nobody could assess published `0% compliant` - a measured fleet-wide
            failure manufactured from unanswered questions, in the red band of a heatmap
            cell. `FleetSummary.pct_compliant` has divided by the determined set, and
            returned None when there is none, since it was written; this row simply never
            got the same treatment.
            """
            determined = d["compliant"] + d["review_needed"] + d["blocked"]
            if not determined:
                return None
            return round((d["compliant"] / determined) * 100)

        segments = [
            SegmentRow(
                key=key,
                total=d["total"],
                compliant=d["compliant"],
                review_needed=d["review_needed"],
                blocked=d["blocked"],
                unknown=d["unknown"],
                critical=d["critical"],
                high=d["high"],
                pct_compliant=_pct(d),
            )
            for key, d in buckets.items()
        ]
        segments.sort(key=lambda s: s.total, reverse=True)

        # The partition, asserted where both numbers are in scope. A future edit that
        # tallies one bucket independently gets caught here rather than publishing a split
        # that does not add up - which is exactly the state this row shipped in, with
        # `unknown` missing and no consumer able to detect the shortfall.
        for seg in segments:
            if (
                seg.compliant + seg.review_needed + seg.blocked + seg.unknown
                != seg.total
            ):
                raise AssertionError(
                    f"segment {seg.key!r} governance buckets do not partition it: "
                    f"{seg.compliant} compliant + {seg.review_needed} review + "
                    f"{seg.blocked} blocked + {seg.unknown} unknown != {seg.total} total"
                )

        return FleetSegmentsResponse(
            group_by=group_by,
            segments=segments,
            live=live,
            # The method travels with the numbers, same as on /fleet/summary: a
            # `pct_compliant` whose denominator is not published is unreadable.
            source=f"{source_note} | {COMPLIANCE_METHOD}",
            note=prov.summary(),
            regions=prov,
        )

    # ─────────────────── Exception queue ───────────────────

    def get_exceptions(self, limit: int = 100, filter_key: Optional[str] = None) -> FleetExceptionsResponse:
        result, cached_at = get_or_load(
            f"fleet:exceptions:{self._scope_key()}:{limit}:{filter_key or 'all'}", _TTL,
            lambda: self._fetch_exceptions(limit, filter_key), should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_exceptions(self, limit: int, filter_key: Optional[str]) -> FleetExceptionsResponse:
        agents, live, source_note, prov = self._fetch_all_agents()

        if filter_key:
            agents = [a for a in agents if a.get("business_unit") == filter_key]

        needing_attention = [a for a in agents if _needs_attention(a)]
        total_needing = len(needing_attention)

        # Sort by attention score descending, take top N
        needing_attention.sort(key=_attention_score, reverse=True)
        queue_agents = needing_attention[:limit]

        queue = []
        for a in queue_agents:
            # Every reason names a MEASURED fact or names the measurement that is missing.
            # "no policy" used to fire on `not a.get("has_policy")`, which is true for an
            # unreadable policy state as well as a confirmed absent one - so an operator
            # saw a confident finding where the honest statement is "I could not check".
            reasons = []
            gov = a.get("governance_status")
            if gov == "blocked":
                reasons.append("blocked")
            elif gov == "review_needed":
                reasons.append("review needed")
            elif gov == "unknown":
                reasons.append("governance not determined")

            if a.get("has_policy") is False:
                reasons.append("no policy attached")
            elif a.get("has_policy") is None:
                reasons.append("policy state unreadable")

            incidents = a.get("open_incidents")
            if incidents:
                reasons.append(f"{incidents} open incident{'s' if incidents > 1 else ''}")
            else:
                # The seeded bucket NEVER becomes a flag - it is disclosed only when the
                # measured bucket is empty, so an operator reading "no open incidents" can
                # see that rows naming this agent do exist and are plants. On the
                # reference estate all six incidents are seeded, so without this sentence
                # the queue silently drops every incident reference it has.
                seeded = a.get("open_incidents_seeded")
                if seeded:
                    reasons.append(
                        f"{seeded} open incident reference(s) naming this agent are demo "
                        "seed and are excluded from every verdict"
                    )

            if a.get("scope_level") is None:
                reasons.append("no autonomy scope declared")
            elif a.get("scope_level") == 4 and a.get("environment") == "prod":
                reasons.append("prod full-agency")

            if (a.get("network_mode") or "").upper() == "PUBLIC":
                reasons.append("public network mode")

            queue.append(ExceptionAgent(
                id=a["id"],
                name=a["name"],
                business_unit=a.get("business_unit") or NOT_DETERMINED,
                environment=a.get("environment"),
                provider=a.get("provider") or "unknown",
                scope_level=a.get("scope_level"),
                governance_status=a.get("governance_status", "unknown"),
                risk_score=a.get("risk_score"),
                open_incidents=a.get("open_incidents"),
                open_incidents_seeded=a.get("open_incidents_seeded"),
                has_policy=a.get("has_policy"),
                network_mode=a.get("network_mode"),
                # Forwarded, not dropped. _apply_declared_governance resolves these onto
                # the agent and the summary's `ownerless` count already reads `owner`;
                # omitting them here meant the per-agent view an operator actually reads
                # returned None for every one of them.
                use_case_id=a.get("use_case_id"),
                use_case_name=a.get("use_case_name"),
                owner=a.get("owner"),
                technical_owner=a.get("technical_owner"),
                lifecycle_status=a.get("lifecycle_status"),
                approval_status=a.get("approval_status"),
                risk_classification=a.get("risk_classification"),
                attention_score=_attention_score(a),
                reasons=reasons,
                region=a.get("region"),
            ))

        return FleetExceptionsResponse(
            queue=queue,
            queue_size=len(queue),
            total_needing_attention=total_needing,
            limit=limit,
            filter_key=filter_key,
            live=live,
            source=source_note,
            note=prov.summary(),
            regions=prov,
        )

    # ─────────────────── Inventory breakdown ───────────────────

    def get_inventory(self) -> FleetInventoryResponse:
        result, cached_at = get_or_load(
            f"fleet:inventory:{self._scope_key()}", _TTL,
            self._fetch_inventory, should_cache=lambda r: r.live,
        )
        if result.live and (time.time() - cached_at) >= 2:
            stamp = f"Cached {int(time.time() - cached_at)}s ago"
            # ttl_cache hands back the object it still holds, so mutating result.note
            # would append a stamp per hit and grow the cached note without bound.
            # model_copy swaps only this top-level scalar, leaving the cache entry intact.
            result = result.model_copy(
                update={"note": f"{result.note} · {stamp}" if result.note else stamp}
            )
        return result

    def _fetch_inventory(self) -> FleetInventoryResponse:
        agents, live, source_note, prov = self._fetch_all_agents()
        total = len(agents) or 1

        # By model. Agents with no readable model are counted separately rather than
        # pooled into an "Unknown" row - which is what the previous version did, and on
        # this estate that row held the ENTIRE fleet because `model` was the literal
        # string "Unknown" for every agent.
        model_counts: dict[str, int] = defaultdict(int)
        model_not_determined = 0
        for a in agents:
            model = a.get("model")
            if model:
                model_counts[model] += 1
            else:
                model_not_determined += 1
        by_model = [
            InventoryRow(key=k, count=v, pct_of_fleet=round((v / total) * 100))
            for k, v in model_counts.items()
        ]
        by_model.sort(key=lambda r: r.count, reverse=True)

        # By provider
        provider_counts: dict[str, int] = defaultdict(int)
        for a in agents:
            provider_counts[a.get("provider") or NOT_DETERMINED] += 1
        by_provider = [
            InventoryRow(key=k, count=v, pct_of_fleet=round((v / total) * 100))
            for k, v in provider_counts.items()
        ]
        by_provider.sort(key=lambda r: r.count, reverse=True)

        return FleetInventoryResponse(
            by_model=by_model,
            model_not_determined=model_not_determined,
            by_provider=by_provider,
            live=live,
            source=source_note,
            note=prov.summary(),
            regions=prov,
        )

    # ─────────────────── Component lineage (HKMA Annex C(b)) ───────────────────

    def get_agent_lineage(self, agent_id: str, region: Optional[str] = None):
        """An agent's measured component lineage, with the unreadable classes named.

        See AgentLineageResponse for what is measurable and why the gaps are reported
        rather than omitted.
        """
        # mask_account_id, NOT mask_s3_bucket, for the artifact bucket. mask_s3_bucket
        # only rewrites `s3://...` URIs and leaves a bare bucket NAME untouched - and
        # AgentCore's build buckets embed the account id in the name
        # (`bedrock-agentcore-codebuild-sources-<account>-<region>`), so the first live
        # call to this endpoint published the account id. Caught in verification.
        from core.security_utils import mask_account_id, mask_arn
        from models.govern_fleet import AgentLineageResponse, LineageComponent

        target_region = region or (get_governed_regions() or [self.region])[0]
        bare = agent_id[len("agentcore-"):] if agent_id.startswith("agentcore-") else agent_id
        components: List[LineageComponent] = []
        unmeasured: List[str] = []

        try:
            ctl = self._agentcore(target_region)
            r = ctl.get_agent_runtime(agentRuntimeId=bare)
        except (BotoCoreError, ClientError) as e:
            return AgentLineageResponse(
                agent_id=agent_id,
                live=False,
                source="unavailable",
                note=(
                    f"GetAgentRuntime failed ({type(e).__name__}); no lineage was read. An "
                    "empty component list here means UNKNOWN, not that the agent has no "
                    "dependencies."
                ),
            )

        src = "bedrock-agentcore-control:GetAgentRuntime"

        if r.get("roleArn"):
            components.append(LineageComponent(
                kind="execution-role",
                identifier=mask_arn(r["roleArn"]) or "",
                detail=(
                    "Determines every AWS resource this agent can reach, and is what the "
                    "agent kill switch denies."
                ),
                source=src,
            ))

        env = r.get("environmentVariables") or {}
        if env.get("BEDROCK_AGENTCORE_MEMORY_ID"):
            name = env.get("BEDROCK_AGENTCORE_MEMORY_NAME")
            components.append(LineageComponent(
                kind="memory",
                identifier=env["BEDROCK_AGENTCORE_MEMORY_ID"],
                detail=(
                    "AgentCore memory store"
                    + (f" ({name})" if name else "")
                    + ". Holds conversation state, so it is in scope for the data-governance "
                      "review HKMA Principle R.5.1 requires."
                ),
                source=src,
            ))

        artifact = (r.get("agentRuntimeArtifact") or {}).get("codeConfiguration") or {}
        s3 = (artifact.get("code") or {}).get("s3") or {}
        if s3.get("bucket"):
            entry = artifact.get("entryPoint") or []
            components.append(LineageComponent(
                kind="code-artifact",
                identifier=mask_account_id(
                    f"s3://{s3['bucket']}/{s3.get('prefix', '')}"
                ) or "",
                detail=(
                    f"runtime={artifact.get('runtime', 'unknown')}"
                    + (f", entryPoint={' '.join(entry)}" if entry else "")
                    + ". The deployed code, and the only place this agent's model choice exists."
                ),
                source=src,
            ))

        wid = (r.get("workloadIdentityDetails") or {}).get("workloadIdentityArn")
        if wid:
            components.append(LineageComponent(
                kind="workload-identity",
                identifier=mask_arn(wid) or "",
                detail="The identity this agent presents to AgentCore services.",
                source=src,
            ))

        net = (r.get("networkConfiguration") or {}).get("networkMode")
        if net:
            components.append(LineageComponent(
                kind="network",
                identifier=net,
                detail=(
                    "PUBLIC: outbound traffic is not confined to a VPC."
                    if net.upper() == "PUBLIC"
                    else "Network mode as configured."
                ),
                source=src,
            ))

        if r.get("platformVersion"):
            components.append(LineageComponent(
                kind="platform",
                identifier=str(r["platformVersion"]),
                detail="AgentCore platform version serving this runtime.",
                source=src,
            ))

        # Gateways and tool targets. Enumerated at the ACCOUNT level because no AWS API
        # maps a runtime to the gateways it calls, so these are the tools available in the
        # account rather than proven dependencies of this agent. Said plainly in
        # `unmeasured` below, because an incident analyst would otherwise read a tool list
        # as this agent's blast radius.
        try:
            resp = ctl.list_gateways()
            gateways = resp.get("items") or resp.get("gateways") or []
            for g in gateways:
                gid = g.get("gatewayId") or g.get("id") or "?"
                attached = bool(g.get("policyEngineConfiguration"))
                components.append(LineageComponent(
                    kind="gateway",
                    identifier=gid,
                    detail=(
                        "Cedar policy engine ATTACHED: tool calls are evaluated."
                        if attached
                        else "No policy engine attached, so no Cedar policy is evaluated "
                             "on this gateway's tool calls."
                    ),
                    source="bedrock-agentcore-control:ListGateways",
                ))
                try:
                    targets = ctl.list_gateway_targets(gatewayIdentifier=gid).get("items", [])
                except (BotoCoreError, ClientError):
                    unmeasured.append(f"tool targets for gateway {gid} could not be listed")
                    continue
                for t in targets:
                    components.append(LineageComponent(
                        kind="tool-target",
                        identifier=t.get("name") or t.get("targetId") or "?",
                        detail="A tool group reachable through the gateway above.",
                        source="bedrock-agentcore-control:ListGatewayTargets",
                    ))
            if gateways:
                unmeasured.append(
                    "which of the gateways above THIS agent actually calls: no AWS API maps "
                    "a runtime to its gateways, so they are account-level rather than proven "
                    "dependencies of this agent"
                )
        except (BotoCoreError, ClientError) as e:
            unmeasured.append(f"gateways and tool targets ({type(e).__name__})")

        unmeasured.append(
            "the model this agent invokes: it is chosen inside the code artifact and no "
            "control-plane API returns it"
        )
        unmeasured.append(
            "third-party services called outbound: nothing enumerates them, so HKMA "
            "Principle R.5 third-party risk has to be assessed from the code and the "
            "contracts rather than from this graph"
        )

        return AgentLineageResponse(
            agent_id=agent_id,
            agent_name=r.get("agentRuntimeName"),
            platform="agentcore-runtime",
            components=components,
            unmeasured=unmeasured,
            live=True,
            source=src,
            note=(
                f"{len(components)} measured component(s); {len(unmeasured)} component "
                "class(es) could not be read and are listed in `unmeasured`. This is not a "
                "complete dependency graph and must not be presented as one."
            ),
        )

"""Govern Region Discovery — scan enabled AWS regions for governed-AI resources.

Probes each enabled region IN PARALLEL (bounded pool, fast-fail timeouts) for
Bedrock guardrails, AgentCore runtimes/identities/gateways, Bedrock knowledge bases,
and Bedrock invocation activity, so the UI can surface active-but-ungoverned regions
and prompt the operator to bring them under governance.

Serial cross-region scanning is too slow (services like bedrock-agentcore-control do
not exist in every region and block), so every probe uses a short connect/read timeout
with no retries, and regions are probed concurrently. Result is TTL-cached.
"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor

import boto3
from botocore.config import Config

from core.aws_paging import paginate_bounded
from core.region_config import get_governed_regions
from core.config import settings
from core.ttl_cache import get_or_load
from core import aws_clients
from models.govern_regions import RegionDiscoveryResponse, RegionSignal

logger = logging.getLogger(__name__)

_TTL = 300  # 5 min — discovery is expensive; regions change rarely
_MAX_WORKERS = 10

# Fallback when ec2:DescribeRegions is unavailable — the Bedrock-capable regions.
_FALLBACK_REGIONS = [
    "us-east-1", "us-east-2", "us-west-2", "us-west-1",
    "eu-central-1", "eu-west-1", "eu-west-2", "eu-west-3", "eu-north-1",
    "ap-south-1", "ap-southeast-1", "ap-southeast-2",
    "ap-northeast-1", "ap-northeast-2", "ap-northeast-3",
    "ca-central-1", "sa-east-1",
]


class GovernRegionDiscoveryService:
    def __init__(self, control_region: str | None = None):
        self.control_region = control_region or settings.AWS_REGION
        # Fast-fail so probing a region that lacks a service doesn't block the scan.
        self._cfg = Config(connect_timeout=3, read_timeout=6, retries={"max_attempts": 1})

    def _enabled_regions(self) -> list[str]:
        try:
            ec2 = aws_clients.client("ec2", self.control_region, config=self._cfg)
            resp = ec2.describe_regions()
            regions = [
                r["RegionName"]
                for r in resp.get("Regions", [])
                if r.get("OptInStatus") in ("opt-in-not-required", "opted-in")
            ]
            return regions or _FALLBACK_REGIONS
        except Exception as e:
            logger.info("describe_regions unavailable (%s); using fallback region list", e)
            return _FALLBACK_REGIONS

    def _count(self, client, op_name: str, result_key: str, region: str) -> int:
        """Page a list call to completion within a bound and return the true count.

        THIS WAS ONE PAGE UNTIL 2026-11-12, AND IT PUBLISHED A WRONG NUMBER ON SCREEN.
        The previous implementation was `resp = fn(); return len(resp.get(k))` -- a single
        call with no `maxResults` and no token threading, so it returned the service's
        default page and called it a total. Measured against this account on 2026-11-12:
        `list_agent_runtimes()` unpaginated returns **10**, the paginated truth is **31**.
        `RegionDiscoveryPrompt.tsx:24` renders `agent_runtimes` verbatim, so the surface
        was telling an operator there were 10 agents in a region holding 31. All five
        operations this helper serves are `can_paginate() is True` (verified per client on
        2026-11-12: bedrock.list_guardrails, bedrock-agent.list_knowledge_bases, and
        bedrock-agentcore-control's list_agent_runtimes / list_workload_identities /
        list_gateways), so none of them needed the manual-token variant.

        FAILURE MUST STILL RAISE, and this is the subtle part of the change.
        `paginate_bounded` returns `failed=True` instead of raising, but every caller here
        sits in a `try/except Exception: pass` that leaves `probed_ok` False so the region
        is reported `reachable=False`. Swallowing the failure would set `probed_ok = True`
        and publish an UNREACHABLE region as reachable with a measured-looking 0 -- a
        failed read turned into a negative finding, on an inverted metric where 0 is the
        most flattering answer available. So a failed walk is re-raised to preserve the
        existing reachability semantics exactly.

        The budget is deliberately tighter than the module default (5000 items / 25 s):
        this runs once per operation per enabled region, so a generous per-call budget
        multiplies across the whole scan.
        """
        res = paginate_bounded(
            client, op_name, result_key, max_items=2000, budget_s=8.0
        )
        if res.failed:
            raise RuntimeError(f"{op_name} failed in {region}: {res.error}")
        if res.truncated or res.timed_out:
            # KNOWN DISCLOSURE GAP, recorded rather than silently accepted: the count
            # below is a FLOOR and the response has nowhere honest to say so.
            # `RegionSignal.note` exists but `RegionDiscoveryPrompt.tsx` renders only the
            # counts, so writing to `note` would be a second unread field rather than a
            # disclosure. Surfacing it needs that component, which is owned elsewhere.
            logger.warning(
                "region discovery: %s in %s is a FLOOR (truncated=%s timed_out=%s, %d collected) — "
                "the rendered count understates the region",
                op_name, region, res.truncated, res.timed_out, len(res.items),
            )
        return len(res.items)

    def _probe(self, region: str) -> RegionSignal:
        sig = RegionSignal(region=region)
        probed_ok = False

        # Bedrock guardrails
        try:
            bedrock = aws_clients.client("bedrock", region, config=self._cfg)
            sig.guardrails = self._count(bedrock, "list_guardrails", "guardrails", region)
            probed_ok = True
        except Exception:
            pass

        # AgentCore runtimes / identities / gateways
        try:
            ac = aws_clients.client("bedrock-agentcore-control", region, config=self._cfg)
            sig.agent_runtimes = self._count(ac, "list_agent_runtimes", "agentRuntimes", region)
            sig.workload_identities = self._count(ac, "list_workload_identities", "workloadIdentities", region)
            # `list_gateways` returns its page under `items` — verified against this
            # account on 2026-11-12, where the response keys are exactly `['items']`. The
            # replaced call passed `"items", "gateways"` and took the first list-valued
            # key present; `gateways` was never the key, so that alternative was dead.
            sig.gateways = self._count(ac, "list_gateways", "items", region)
            probed_ok = True
        except Exception:
            pass

        # Bedrock knowledge bases
        try:
            agent = aws_clients.client("bedrock-agent", region, config=self._cfg)
            sig.knowledge_bases = self._count(agent, "list_knowledge_bases", "knowledgeBaseSummaries", region)
            probed_ok = True
        except Exception:
            pass

        # Bedrock invocation activity (cheap presence check)
        try:
            cw = aws_clients.client("cloudwatch", region, config=self._cfg)
            metrics = cw.list_metrics(Namespace="AWS/Bedrock", MetricName="Invocations")
            sig.has_bedrock_activity = len(metrics.get("Metrics", [])) > 0
            probed_ok = True
        except Exception:
            pass

        sig.resource_total = (
            sig.guardrails + sig.agent_runtimes + sig.workload_identities
            + sig.gateways + sig.knowledge_bases
        )
        sig.reachable = probed_ok
        if not probed_ok:
            sig.note = "No governed-AI services reachable in this region."
        return sig

    def discover(self) -> RegionDiscoveryResponse:
        # Cache only the expensive region probes; overlay the governed set FRESH so a
        # "pull region into governance" action reflects immediately (no TTL wait).
        signals, _ = get_or_load(
            "region:scan", _TTL, self._scan_signals,
            should_cache=lambda sigs: any(s.reachable for s in sigs),
        )
        governed = set(get_governed_regions())

        overlaid = [s.model_copy(update={"governed": s.region in governed}) for s in signals]
        # Sort: most resources first, then name — the interesting regions float up.
        overlaid.sort(key=lambda s: (-s.resource_total, s.region))

        # A region is a "pull-in" candidate when it has real signals but isn't governed.
        discovered_ungoverned = [
            s.region for s in overlaid
            if not s.governed and (s.resource_total > 0 or s.has_bedrock_activity)
        ]

        return RegionDiscoveryResponse(
            regions=overlaid,
            governed_regions=sorted(governed),
            discovered_ungoverned=discovered_ungoverned,
            regions_scanned=len(overlaid),
            live=True,
            source="region-discovery",
            note=(
                f"{len(discovered_ungoverned)} region(s) with governed-AI activity are not yet under governance."
                if discovered_ungoverned else "All regions with governed-AI activity are under governance."
            ),
        )

    def _scan_signals(self) -> list[RegionSignal]:
        """Probe every enabled region in parallel (cached; governed flags applied later)."""
        regions = self._enabled_regions()
        with ThreadPoolExecutor(max_workers=_MAX_WORKERS) as pool:
            return list(pool.map(self._probe, regions))

"""EUC (End User Computing) agentic-tool governance service.

Inventories agentic AI tooling in the hands of the workforce — Amazon Quick on
desktop, Copilot, ChatGPT desktop — and scores it by CAPABILITY rather than by
product name. See `models/govern_euc.py` for why this is a separate record shape
from `govern_developer_ai` rather than an extension of it.

## Where records come from — three channels, read not required

AVA ships no endpoint agent and should not require a specific one, because the
customers who need citizen-developer governance already run something on the
laptop. So the service READS what they already have, fanning out over three
independent collectors (see `govern_euc_collectors.py`):

    CloudWatch Logs   the CloudWatch agent tails a redacted device digest and
                      ships it to a log group; read with Logs Insights.
    SSM Inventory     custom inventory via GetInventory — point-in-time state.
    DynamoDB          whatever posted to POST /govern/euc/ingest (Intune, Jamf,
                      EDR, a Lambda normalising a vendor webhook).

They run concurrently and independently: an unconfigured or broken channel never
suppresses a working one, and each reports its own outcome in prose. Records
seen by two channels are MERGED as corroboration rather than double-counted.

## The liveness contract

`live` is True only when at least one channel actually returned a record.
Specifically NOT when an API call merely succeeded — an empty log group, an
unregistered inventory type and an absent table all mean "we have not looked at
your fleet", and none of them may render under a Live badge. This mirrors the
fix applied to `_detect_shadow_ai`, where a reachable-but-unprovisioned
CloudWatch namespace was reported as live.

A first-run deployment therefore returns `live=False`, `records=[]`, and a note
naming what to connect, per channel. That is the correct and useful answer, and
it is deliberately preferred over seeding example rows.
"""

from __future__ import annotations

import logging
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple

from core.ttl_cache import get_or_load
from models.govern_developer_ai import CoverageRatioModel
from models.govern_euc import (
    CollectorSource,
    EucAgentRecord,
    EucCapability,
    EucCoverage,
    EucInventoryResponse,
    IdentityConfidence,
    PermissionState,
    SanctionState,
    SdlcProvenance,
)
from services.govern_euc_quick import QuickCloudTrailCollector
from services.govern_euc_collectors import (
    CloudWatchLogsCollector,
    CollectorResult,
    DynamoDbCollector,
    SsmInventoryCollector,
    describe_parse_failure,
)

logger = logging.getLogger(__name__)

_EUC_TTL = 300

# Capability weights. Ordered by what an attacker or a careless user can actually
# do with the capability, not by how alarming it sounds.
_CAPABILITY_WEIGHT: Dict[EucCapability, int] = {
    # Arbitrary local process execution with caller-supplied environment
    # variables, on the one path that emits no cloud audit record. Nothing else
    # here is comparable.
    EucCapability.LOCAL_EXEC: 40,
    # --- Authoring. A citizen developer is producing software that runs. ---
    # Authoring against a system of record is a production change made outside
    # change management, which is why it outranks the rest of this group.
    EucCapability.DATA_SOURCE_BINDING: 30,
    # Blast radius: an unreviewed artifact becomes a colleague's dependency.
    EucCapability.AGENT_PUBLISHING: 28,
    # Persists and fires unattended, so a mistake repeats on a schedule.
    EucCapability.AUTOMATION_AUTHORING: 25,
    # Outbound impersonation of the human.
    EucCapability.MAIL_SEND: 25,
    # Code reaching a runtime with no review, scan or pipeline in the path.
    EucCapability.CODE_AUTHORING: 20,
    # Acts with no human present, using grants made once.
    EucCapability.SCHEDULED_AUTONOMY: 20,
    # Reads SaaS systems of record; actions land outside AWS telemetry.
    EucCapability.SAAS_CONNECTOR: 15,
    # Bypasses folder grants entirely, so a grant attestation overstates it.
    EucCapability.TEMP_DIR_ACCESS: 12,
    # Content leaves the device into a searchable index — residency/retention.
    EucCapability.KNOWLEDGE_INDEX: 10,
    EucCapability.LOCAL_FILE_READ: 8,
    # Admin-created, per-connector permissions exist. The governed path.
    EucCapability.REMOTE_MCP: 5,
}

# Capabilities that mean this principal is authoring software, which is what
# makes the SDLC-provenance question apply at all.
_AUTHORING_CAPABILITIES = frozenset({
    EucCapability.CODE_AUTHORING,
    EucCapability.AUTOMATION_AUTHORING,
    EucCapability.AGENT_PUBLISHING,
    EucCapability.DATA_SOURCE_BINDING,
})

# Applied ONLY when the agent actually authors something. Authoring with no
# engineering control in the path is the headline risk of citizen-developer
# tooling: software is running that no review, scan or pipeline ever saw.
_SDLC_MULTIPLIER: Dict[SdlcProvenance, float] = {
    SdlcProvenance.GOVERNED: 1.0,
    SdlcProvenance.PARTIAL: 1.15,
    SdlcProvenance.NONE: 1.4,
    # Uncollected provenance is not clean provenance.
    SdlcProvenance.UNKNOWN: 1.2,
}

# An always-allow grant means the capability fires with no human in the loop.
_PERMISSION_MULTIPLIER: Dict[PermissionState, float] = {
    PermissionState.ALWAYS_ALLOW: 1.0,
    PermissionState.ASK_EACH_TIME: 0.5,
    PermissionState.ALWAYS_DENY: 0.0,
    # Deliberately NOT 0. An uncollected permission is not a denied one, and
    # scoring it as safe is how an unmanaged device looks compliant.
    PermissionState.UNKNOWN: 0.7,
}


class GovernEucService:
    """Inventory and risk-score workforce agentic tooling."""

    def __init__(
        self,
        region: Optional[str] = None,
        table_name: Optional[str] = None,
        log_group: Optional[str] = None,
        ssm_type_name: Optional[str] = None,
        log_group_arns=None,
    ):
        def _setting(name: str, fallback: str) -> str:
            try:
                from core.config import settings  # local import; keeps import graph shallow
                return getattr(settings, name, "") or fallback
            except Exception:  # pragma: no cover - config optional at import time
                return fallback

        self.region = region or _setting("AWS_REGION", "") or _setting("aws_region", "us-east-2")
        self.table_name = table_name or _setting(
            "euc_agents_table_name", "fsi-control-plane-euc-agents"
        )
        # Where the CloudWatch agent ships the redacted device digest.
        self.log_group = log_group or _setting(
            "euc_digest_log_group", "/ava/govern/euc/agent-digest"
        )
        # Tier 2 — where the customer's Quick tenant and governed estate live. The
        # control-plane region holds AVA's own tables and is NOT where Quick runs; this
        # repo has already shipped one silent-empty-region incident from conflating the
        # two, so the Quick collector is pointed at tier 2 explicitly.
        self.govern_region = _setting("GOVERN_AWS_REGION", "") or self.region

        # SSM custom inventory type the device-side script registers.
        self.ssm_type_name = ssm_type_name or _setting(
            "euc_ssm_inventory_type", "Custom:AvaEucAgents"
        )
        # Cross-account centralisation: log group ARNs in linked OAM source
        # accounts, for when laptops report into a central logging account rather
        # than the one AVA runs in. Empty means single-account, which is the
        # common case and stays the default. Accepts a list or a comma-separated
        # string, since the setting arrives as a string from the environment.
        if log_group_arns is None:
            log_group_arns = _setting("euc_digest_log_group_arns", "")
        if isinstance(log_group_arns, str):
            log_group_arns = log_group_arns.split(",")
        self.log_group_arns = [a.strip() for a in log_group_arns if a and a.strip()]

    # ------------------------------------------------------------- collectors

    def _collectors(self) -> List[object]:
        """The four channels, in the order their detail lines are reported.

        Built per call rather than cached on the instance so a config change
        takes effect without a process restart, and so a boto client created in
        one thread is never reused across the fan-out below.
        """
        return [
            CloudWatchLogsCollector(self.region, self.log_group, self.log_group_arns),
            SsmInventoryCollector(self.region, self.ssm_type_name),
            DynamoDbCollector(self.region, self.table_name),
            # Amazon Quick's cloud side. Reads the GOVERNED-fleet region, not the
            # control-plane one: the Quick tenant lives with the customer's estate,
            # and pointing LookupEvents at the wrong region does not raise — it
            # quietly returns another region's (empty) history.
            QuickCloudTrailCollector(self.govern_region),
        ]

    def _gather(self, days: int) -> List[CollectorResult]:
        """Run every collector concurrently; one failing never suppresses another.

        Each collector already converts its own failure into an unreachable
        result with a prose reason, so this only has to guard against an
        unexpected exception escaping one of them.
        """
        end_dt = datetime.now(timezone.utc)
        start_dt = end_dt - timedelta(days=days)
        end_ms = int(end_dt.timestamp() * 1000)
        start_ms = end_ms - days * 86_400_000

        def run(c) -> CollectorResult:
            try:
                if isinstance(c, CloudWatchLogsCollector):
                    return c.collect(start_ms, end_ms)
                # CloudTrail LookupEvents takes datetimes, not epoch millis. Passing
                # the wrong unit does not raise — it silently asks for a window in
                # 1970 and returns nothing, which would read as a clean tenant.
                if isinstance(c, QuickCloudTrailCollector):
                    return c.collect(start_dt, end_dt)
                return c.collect()
            except Exception as e:  # pragma: no cover - defensive
                # Not `%s, e`. SsmInventoryCollector builds its records outside a
                # try, so a wrongly typed inventory row surfaces here as a pydantic
                # ValidationError — whose str() embeds `input_value=<raw row
                # content>`. This log line goes to AVA's own CloudWatch log group,
                # which has no redaction filters, so only the type and the failing
                # field names are named. See describe_parse_failure.
                logger.warning(
                    "EUC collector %s raised: %s on field(s) %s",
                    type(c).__name__, type(e).__name__, describe_parse_failure(e),
                )
                return CollectorResult(
                    CollectorSource.MANUAL, [], False,
                    f"{type(c).__name__} raised unexpectedly, so this channel is unknown "
                    f"rather than empty.",
                )

        collectors = self._collectors()
        with ThreadPoolExecutor(max_workers=len(collectors)) as pool:
            return list(pool.map(run, collectors))

    @staticmethod
    def _merge(results: List[CollectorResult]) -> List[EucAgentRecord]:
        """Merge records across channels on (endpoint_id, tool, principal).

        Two channels seeing the same agent is corroboration, not duplication, so
        the merged record carries BOTH collectors and the union of capabilities.
        Where the two disagree on a scalar, the more severe value wins: a channel
        that cannot see a capability must never downgrade one that can.
        """
        merged: Dict[Tuple[Optional[str], str, Optional[str]], EucAgentRecord] = {}

        for res in results:
            for rec in res.records:
                key = (
                    rec.endpoint.endpoint_id if rec.endpoint else None,
                    rec.tool,
                    rec.principal,
                )
                existing = merged.get(key)
                if existing is None:
                    merged[key] = rec
                    continue

                for c in rec.collectors:
                    if c not in existing.collectors:
                        existing.collectors.append(c)

                seen = {(c.capability, c.permission) for c in existing.capabilities}
                for cap in rec.capabilities:
                    if (cap.capability, cap.permission) not in seen:
                        existing.capabilities.append(cap)
                        seen.add((cap.capability, cap.permission))

                # Prefer a real identity over an unattributable one, and a known
                # provenance over an uncollected one — but never the reverse.
                if existing.identity_confidence is IdentityConfidence.UNATTRIBUTABLE:
                    existing.identity_confidence = rec.identity_confidence
                    existing.principal = existing.principal or rec.principal
                if existing.sdlc_provenance is SdlcProvenance.UNKNOWN:
                    existing.sdlc_provenance = rec.sdlc_provenance
                if existing.sanction is SanctionState.UNKNOWN:
                    existing.sanction = rec.sanction
                if existing.artifacts_authored is None:
                    existing.artifacts_authored = rec.artifacts_authored
                # An unmanaged sighting is the more severe reading and wins.
                if existing.endpoint and rec.endpoint and not rec.endpoint.managed:
                    existing.endpoint.managed = False
                if rec.last_seen and (not existing.last_seen or rec.last_seen > existing.last_seen):
                    existing.last_seen = rec.last_seen

        return list(merged.values())

    # --------------------------------------------------------------- scoring

    def score_record(self, record: EucAgentRecord) -> EucAgentRecord:
        """Derive `risk_score`, `needs_attention` and `attention_reason`.

        Returns `risk_score=None` — never 0 — when too little was collected to
        score honestly. An unscored agent is not a safe agent, and a 0 here would
        sort it to the bottom of every risk-ranked view.
        """
        if not record.capabilities:
            record.risk_score = None
            record.needs_attention = True
            record.attention_reason = (
                "No capabilities collected, so this agent cannot be risk-scored. "
                "Connect an endpoint collector for this device."
            )
            return record

        score = 0.0
        for cap in record.capabilities:
            weight = _CAPABILITY_WEIGHT.get(cap.capability, 5)
            score += weight * _PERMISSION_MULTIPLIER.get(cap.permission, 0.7)

        # Authoring software with no engineering control in the path. Applied
        # only when the agent authors, so a read-only productivity tool is not
        # penalised for an SDLC question that does not apply to it.
        authoring = [
            c for c in record.capabilities
            if c.capability in _AUTHORING_CAPABILITIES
            and c.permission is not PermissionState.ALWAYS_DENY
        ]
        if authoring:
            score *= _SDLC_MULTIPLIER.get(record.sdlc_provenance, 1.2)

        # An action nobody can be named for is worse than the same action
        # attributed, because it cannot be reviewed with the person who took it.
        if record.identity_confidence is IdentityConfidence.UNATTRIBUTABLE:
            score *= 1.25
        elif record.identity_confidence is IdentityConfidence.INFERRED:
            score *= 1.1

        # An unmanaged device yields no permission state, so its grants are
        # assumptions. Managed-ness is evidence quality, not just hygiene.
        if record.endpoint is not None and not record.endpoint.managed:
            score *= 1.15

        if record.sanction is SanctionState.UNSANCTIONED:
            score *= 1.3

        record.risk_score = max(0, min(100, int(round(score))))

        reasons: List[str] = []
        exec_caps = [
            c for c in record.capabilities
            if c.capability is EucCapability.LOCAL_EXEC
            and c.permission is not PermissionState.ALWAYS_DENY
        ]
        if exec_caps:
            reasons.append(
                "can execute a local process with caller-supplied environment "
                "variables, and this path emits no cloud audit record"
            )
        if authoring and record.sdlc_provenance in (
            SdlcProvenance.NONE, SdlcProvenance.UNKNOWN
        ):
            what = ", ".join(sorted(c.capability.value for c in authoring))
            reasons.append(
                f"authors software ({what}) with "
                + (
                    "no engineering control in the path — no review, scan, pipeline "
                    "or change record stood between authoring and running"
                    if record.sdlc_provenance is SdlcProvenance.NONE
                    else "no collected SDLC provenance, so whether any review or scan "
                         "applied is unknown rather than satisfied"
                )
            )
        if record.sanction is SanctionState.UNSANCTIONED:
            reasons.append("tool is not sanctioned")
        if record.identity_confidence is IdentityConfidence.UNATTRIBUTABLE:
            reasons.append("actions cannot be attributed to a named person")
        if record.endpoint is not None and not record.endpoint.managed:
            reasons.append("device is not under endpoint management")

        record.needs_attention = bool(reasons) or record.risk_score >= 50
        record.attention_reason = (
            "; ".join(reasons).capitalize() + "." if reasons
            else (f"Risk score {record.risk_score}." if record.needs_attention else None)
        )
        return record

    # -------------------------------------------------------------- assembly

    def _build_coverage(
        self, records: List[EucAgentRecord], known_devices: int
    ) -> EucCoverage:
        """Coverage with denominators retained, and blind spots stated in words."""
        endpoints_seen = {
            r.endpoint.endpoint_id for r in records if r.endpoint is not None
        }
        with_permissions = sum(
            1 for r in records
            if any(c.permission is not PermissionState.UNKNOWN for c in r.capabilities)
        )
        identified = sum(
            1 for r in records
            if r.identity_confidence is IdentityConfidence.FEDERATED
        )
        cloud_tools = [
            r for r in records if CollectorSource.CLOUDTRAIL in r.collectors
        ]

        def ratio(covered: int, total: int, label: str, unit: str, note: Optional[str] = None):
            return CoverageRatioModel(
                covered=covered,
                total=total,
                label=label,
                unit=unit,
                pct=(round(100.0 * covered / total, 1) if total else None),
                complete=bool(total and covered >= total),
                note=note,
            )

        blind_spots: List[str] = []
        if not records:
            blind_spots.append(
                "No endpoint collector has reported. Nothing about workforce agentic "
                "tooling is known — this is absence of collection, not absence of risk."
            )
        if not cloud_tools:
            blind_spots.append(
                "No cloud-side audit is contributing. Amazon Quick MANAGEMENT events "
                "(authoring a Flow or agent, sharing one, binding a data source) need no "
                "setup — CloudTrail Event history is always on and holds 90 days — so an "
                "empty result for THOSE means the tenant saw no such activity in the "
                "window. Connector ACTIONS are a different matter and are NOT covered "
                "either way: InvokeAction is a CloudTrail data event, data events never "
                "appear in LookupEvents, and the selectors are off by default. So an "
                "absence of mail_send or saas_connector USE is absence of that recording, "
                "not evidence the action did not happen."
            )
        else:
            # Management events are contributing. That does NOT cover connector ACTIONS,
            # and the distinction decides whether "no mail_send" is a finding or a gap:
            # InvokeAction is a DATA event, and data events are categorically absent from
            # LookupEvents, so no amount of reading the management channel will surface
            # them. They exist only in a trail's destination.
            blind_spots.append(
                "Quick management events are contributing, but connector ACTIONS are a "
                "separate channel. InvokeAction is a CloudTrail data event, and data "
                "events never appear in LookupEvents — they exist only in a trail's "
                "destination (CloudWatch Logs, or S3 via Athena) and the selectors are "
                "OFF by default. So an absence of mail_send or saas_connector USE here is "
                "absence of that recording, not evidence the action did not happen."
            )
        unmanaged = [r for r in records if r.endpoint is not None and not r.endpoint.managed]
        if unmanaged:
            blind_spots.append(
                f"{len(unmanaged)} device(s) are observed but unmanaged, so their permission "
                f"states are assumptions rather than collected facts."
            )
        blind_spots.append(
            "Third-party SaaS connector actions (Slack, Outlook, Gmail) execute outside AWS "
            "and are not visible to any AWS-native signal. They need the SaaS audit API."
        )
        if records:
            blind_spots.append(
                "Local MCP servers configured by the user are visible only in on-device "
                "config; they produce no cloud record, so an endpoint collector is the only "
                "way to see them."
            )

        # The two silent zeros. Both are structural — no device-side collector can populate
        # either — and both read as a clean result if they are not named, because the UI
        # renders an absent capability and an uncounted artifact identically to a measured
        # zero. Stated only when the data actually is absent, so a producer that CAN see
        # these (a Quick admin API, CloudTrail on quicksight.amazonaws.com, a server-side
        # sharing feed) removes the caveat by supplying the fact.
        if records and not any(
            c.capability is EucCapability.AGENT_PUBLISHING
            for r in records for c in r.capabilities
        ):
            blind_spots.append(
                "No record carries agent_publishing — whether a citizen developer SHARED an "
                "authored agent with colleagues. That is a server-side fact no device-side "
                "collector can observe, so this is unmeasured rather than zero: the "
                "blast-radius capability is missing from every risk score here, not absent "
                "from your estate. It needs a cloud-side signal (CloudTrail on "
                "quicksight.amazonaws.com, or the tool's own admin API)."
            )
        if records and all(r.artifacts_authored is None for r in records):
            blind_spots.append(
                "artifacts_authored is uncounted on every record. Nothing on a device is "
                "window-scoped, so a device collector reports null rather than a count — how "
                "MUCH unreviewed automation each person authored is unknown, not zero."
            )

        return EucCoverage(
            endpoints=ratio(
                len(endpoints_seen), known_devices, "Devices reporting", "devices",
                None if known_devices else
                "No device denominator is available. Supply the managed-device count from "
                "your MDM to turn this into a real percentage.",
            ),
            permissions=ratio(
                with_permissions, len(records), "Agents with collected permissions", "agents"
            ),
            cloud_telemetry=ratio(
                len(cloud_tools), len(records), "Records with cloud action audit", "records"
            ),
            identity=ratio(
                identified, len(records), "Records resolved to a directory principal", "records"
            ),
            unattributable_actions=sum(
                1 for r in records
                if r.identity_confidence is IdentityConfidence.UNATTRIBUTABLE
            ),
            blind_spots=blind_spots,
        )

    # ----------------------------------------------------------------- public

    def get_inventory(self, days: int = 30, known_devices: int = 0) -> EucInventoryResponse:
        """Cached EUC agent inventory."""
        key = f"govern:euc:inventory:{self.region}:{self.table_name}:{days}:{known_devices}"
        result, _cached_at = get_or_load(
            key, _EUC_TTL,
            lambda: self._build_inventory(days, known_devices),
            should_cache=lambda r: r.live,
        )
        return result

    def _build_inventory(self, days: int, known_devices: int) -> EucInventoryResponse:
        results = self._gather(days)

        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        records: List[EucAgentRecord] = []
        for rec in self._merge(results):
            if rec.last_seen is not None:
                last = rec.last_seen
                if last.tzinfo is None:
                    last = last.replace(tzinfo=timezone.utc)
                if last < cutoff:
                    continue
            records.append(self.score_record(rec))

        records.sort(key=lambda r: (r.risk_score is not None, r.risk_score or 0), reverse=True)
        coverage = self._build_coverage(records, known_devices)

        # Per-channel prose, always reported — a working channel must not hide a
        # broken one, and a broken one must not be mistaken for an empty fleet.
        channel_lines = "; ".join(f"{r.source.value}: {r.detail}" for r in results)
        reachable_sources = [r.source.value for r in results if r.reachable]
        contributing = sorted({r.source.value for r in results if r.records})

        if not records:
            any_reachable = bool(reachable_sources)
            return EucInventoryResponse(
                records=[],
                total_records=0,
                coverage=coverage,
                window_days=days,
                live=False,
                source=("no-collector-data" if any_reachable else "no-collector"),
                note=(
                    f"No workforce device has reported, so nothing about citizen-developer "
                    f"tooling is known. This is absence of collection, NOT evidence that your "
                    f"workforce runs no agentic tooling. Channel by channel — {channel_lines} "
                    f"Wire any one of them: ship a redacted device digest to CloudWatch Logs, "
                    f"register the SSM custom inventory type, or POST to "
                    f"/api/v1/govern/euc/ingest."
                ),
            )

        by_capability: Counter = Counter()
        for r in records:
            for c in r.capabilities:
                by_capability[c.capability.value] += 1

        # SDLC provenance is counted over AUTHORING agents only — the question
        # does not apply to a read-only productivity tool, and including those
        # would dilute the figure with agents that author nothing.
        authoring_records = [
            r for r in records
            if any(
                c.capability in _AUTHORING_CAPABILITIES
                and c.permission is not PermissionState.ALWAYS_DENY
                for c in r.capabilities
            )
        ]
        by_sdlc = Counter(r.sdlc_provenance.value for r in authoring_records)

        return EucInventoryResponse(
            records=records,
            total_records=len(records),
            by_tool=dict(Counter(r.tool for r in records)),
            by_capability=dict(by_capability),
            by_sanction=dict(Counter(r.sanction.value for r in records)),
            by_identity_confidence=dict(
                Counter(r.identity_confidence.value for r in records)
            ),
            by_sdlc_provenance=dict(by_sdlc),
            authoring_agents=len(authoring_records),
            authoring_without_sdlc_control=by_sdlc.get(SdlcProvenance.NONE.value, 0),
            needs_attention_count=sum(1 for r in records if r.needs_attention),
            endpoints_reporting=len(
                {r.endpoint.endpoint_id for r in records if r.endpoint is not None}
            ),
            coverage=coverage,
            window_days=days,
            live=True,
            source="+".join(contributing) if contributing else "euc-collector",
            note=(
                f"{len(records)} agent record(s) from "
                f"{len({r.endpoint.endpoint_id for r in records if r.endpoint})} reporting "
                f"device(s) via {', '.join(contributing)}. Read the coverage ratios before "
                f"the findings: this counts what collectors reported, not the whole "
                f"workforce. Channel by channel — {channel_lines}"
            ),
        )

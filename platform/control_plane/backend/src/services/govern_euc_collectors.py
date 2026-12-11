"""Collectors that turn real endpoint telemetry into EUC agent records.

AVA ships no endpoint agent, and requiring one would be the wrong answer: the
customers who need citizen-developer governance already run something on the
laptop. So this module reads the channels they already have, and each collector
is independent — one failing or being unconfigured never suppresses the others.

    CloudWatchLogsCollector  the CloudWatch agent tails a redacted digest file
                             and ships it to a log group. Read with Logs
                             Insights. Near-real-time; answers "what changed".
    SsmInventoryCollector    SSM custom inventory via GetInventory. Point-in-
                             time fleet state; answers "what is true now".
    DynamoDbCollector        whatever posted to POST /govern/euc/ingest —
                             Intune, Jamf, an EDR feed, a Lambda.

## Why the CloudWatch agent is the transport and not the collector

The agent is a log tailer. Pointing it at the on-device config directory fails
three ways: config files are rewritten rather than appended (so the agent
re-ships whole files on every edit), it has no inventory semantics at all (no
"file changed" event, no mtime, no listing), and raw agentic-tool config
contains MCP environment variable VALUES, which is where credentials live.

So the contract is: a scheduled script on the device redacts the config down to
one JSON line and appends it to a dedicated file; the agent tails that. Env var
NAMES and counts only, never values. See
docs/ava-govern-euc-endpoint-telemetry.md.

## The shape difference that matters

CloudWatch Logs carries one JSON object per line, so it can hold the nested
`capabilities` array directly — same schema as the ingest endpoint.

SSM custom inventory **cannot**: Inventory accepts flat string key-values only.
So the SSM collector expects ONE ROW PER (device, tool, capability) and groups
them back into records here. That is not a workaround to hide; it is why the
two collectors have different parsers.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Dict, List, NamedTuple, Optional, Tuple

import boto3
from botocore.exceptions import BotoCoreError, ClientError
from pydantic import ValidationError

from core.security_utils import mask_arn
from core import aws_clients
from models.govern_euc import (
    CollectorSource,
    EucAgentCapability,
    EucAgentRecord,
    EucCapability,
    EucEndpoint,
    IdentityConfidence,
    PermissionState,
    SanctionState,
    SdlcProvenance,
)

logger = logging.getLogger(__name__)

_INSIGHTS_TIMEOUT_S = 25.0
_INSIGHTS_POLL_S = 1.0

# Logs Insights row cap for the digest query. This interacts with the device-side
# cadence and it is not a cosmetic number: the collector script appends one line
# per (tool, principal) EVERY 15 MINUTES, so a 30-day window holds ~2,880
# duplicate lines per device per tool. `sort @timestamp desc | limit N` therefore
# returns only the newest N lines, which is roughly N / (lines-per-cycle) cycles of
# fleet history. Up to ~one cycle's worth of devices the whole fleet is covered;
# beyond that, coverage degrades linearly — at 10k devices a 1,000-row cap sees
# ~1,000 of them and the remaining 9,000 read as devices that never reported,
# which is the "absence of collection looks like a clean estate" failure this
# module exists to prevent. Insights caps `limit` at 10,000.
#
# So: raised to the documented maximum, AND truncation is now detected and stated
# in the prose detail rather than left silent. The real fix beyond that is
# server-side de-duplication in the query (parse the endpoint id out of @message
# and `dedup` on it) so one row per device per tool is returned instead of 2,880;
# that is not done here because the query change is not verifiable from this
# repo, and a silently wrong query is worse than a stated cap.
_MAX_DIGEST_ROWS = 10000


class CollectorResult(NamedTuple):
    """One collector's outcome, kept separate so the caller can report honestly.

    `reachable=False` means the channel could not be read or is not configured —
    which is NOT the same as reading it and finding nothing. The service reports
    the two differently, because "no collector wired" and "collector wired and
    your fleet is clean" are opposite conclusions.
    """

    source: CollectorSource
    records: List[EucAgentRecord]
    reachable: bool
    detail: str
    """One sentence, reviewer-legible, naming what happened. Surfaced in the
    response note and the UI, so it must read as prose and not as a status code."""


# ──────────────────────────────────────────────────────────────────────────────
# Shared parsing
# ──────────────────────────────────────────────────────────────────────────────

def describe_parse_failure(exc: Exception) -> str:
    """Name the fields that failed to parse. NEVER their values.

    `pydantic.ValidationError` subclasses `ValueError`, and its `str()` embeds
    `input_value=<the raw input>` for every field that failed. So logging the
    exception itself copies untrusted field CONTENT — out of a device digest, out
    of an SSM inventory row, out of whatever a third-party collector pushed into
    the ingest table — into AVA's own container log. That log is shipped to
    CloudWatch Logs by the ECS awslogs driver, where NONE of the digest log
    group's redaction filters apply, so a credential that arrived in a wrongly
    typed field would land in a log group nobody is filtering.

    The field NAME is what a reviewer needs in order to fix the producer; the
    value adds nothing a reviewer can act on. A `KeyError` is safe to name in
    full because its argument is the literal key this module asked for, not data.
    """
    if isinstance(exc, ValidationError):
        fields = {
            ".".join(str(p) for p in (err.get("loc") or ())) or "<root>"
            for err in exc.errors()
        }
        return ", ".join(sorted(fields)) or "<unknown>"
    if isinstance(exc, KeyError):
        return ", ".join(str(a) for a in exc.args) or "<unknown>"
    return "<unknown>"


def _capability(raw: dict) -> Optional[EucAgentCapability]:
    """Parse one capability. Returns None rather than guessing an unknown value."""
    try:
        return EucAgentCapability(
            capability=EucCapability(raw["capability"]),
            permission=PermissionState(raw.get("permission") or "unknown"),
            sanction=SanctionState(raw.get("sanction") or "unknown"),
            evidence=raw.get("evidence") or "Reported by collector without evidence text.",
            detail=raw.get("detail"),
            last_exercised=raw.get("last_exercised"),
        )
    except (KeyError, ValueError, TypeError):
        return None


def declared_capability_count(obj: dict) -> int:
    """How many capability entries the producer CLAIMED to send.

    Compared against the parsed record's capability count to detect the silent
    drop `_capability` performs on an unrecognised value. Shape-tolerant on
    purpose, because the thing being measured is a producer that got the shape
    wrong: a single-element array that serialised as a JSON object counts as the
    entries it holds, and a bare string counts as one claim rather than as its
    own character count.
    """
    raw = obj.get("capabilities")
    if raw is None:
        return 0
    if isinstance(raw, (list, tuple, dict)):
        return len(raw)
    return 1


def _record_from_object(obj: dict, source: CollectorSource) -> Optional[EucAgentRecord]:
    """Build a record from a nested JSON object (the digest / ingest shape)."""
    try:
        ep_raw = obj.get("endpoint") or {}
        endpoint = None
        if ep_raw.get("endpoint_id"):
            endpoint = EucEndpoint(
                endpoint_id=str(ep_raw["endpoint_id"]),
                collector=source,
                hostname=mask_arn(ep_raw["hostname"]) if ep_raw.get("hostname") else None,
                os_platform=ep_raw.get("os_platform"),
                os_version=ep_raw.get("os_version"),
                managed=bool(ep_raw.get("managed", False)),
                owner_principal=(
                    mask_arn(ep_raw["owner_principal"]) if ep_raw.get("owner_principal") else None
                ),
                identity_confidence=IdentityConfidence(
                    ep_raw.get("identity_confidence") or "unattributable"
                ),
                last_seen=ep_raw.get("last_seen"),
            )

        caps = [c for c in (_capability(c) for c in obj.get("capabilities") or []) if c]

        return EucAgentRecord(
            principal=mask_arn(obj["principal"]) if obj.get("principal") else None,
            identity_confidence=IdentityConfidence(
                obj.get("identity_confidence") or "unattributable"
            ),
            tool=str(obj["tool"]),
            tool_version=obj.get("tool_version"),
            vendor=obj.get("vendor"),
            endpoint=endpoint,
            collectors=[source],
            capabilities=caps,
            sanction=SanctionState(obj.get("sanction") or "unknown"),
            sdlc_provenance=SdlcProvenance(obj.get("sdlc_provenance") or "unknown"),
            artifacts_authored=(
                int(obj["artifacts_authored"])
                if obj.get("artifacts_authored") is not None else None
            ),
            first_seen=obj.get("first_seen"),
            last_seen=obj.get("last_seen"),
        )
    except (KeyError, ValueError, TypeError) as e:
        # The exception object is deliberately not logged — see
        # describe_parse_failure for why the field name goes in and the value
        # never does.
        logger.warning(
            "Skipping malformed EUC digest object: %s on field(s) %s",
            type(e).__name__, describe_parse_failure(e),
        )
        return None


# ──────────────────────────────────────────────────────────────────────────────
# CloudWatch Logs
# ──────────────────────────────────────────────────────────────────────────────

class CloudWatchLogsCollector:
    """Reads redacted agent digests the CloudWatch agent shipped to a log group.

    Expects one JSON object per log event, same schema as the ingest endpoint.
    The query pulls `@message` raw and parses it here rather than using Insights'
    own JSON extraction, because `capabilities` is a nested array and Insights
    flattens poorly — parsing in Python keeps the nesting intact.

    ## Centralising across accounts

    Laptops usually report into a central logging account rather than the account
    AVA runs in. Pass `log_group_arns` to query linked source accounts through
    CloudWatch cross-account observability: set up an OAM sink in the monitoring
    account, link each source account to it, then run AVA against the monitoring
    account. `StartQuery` is documented to work from a monitoring account against
    a linked source account.

    Two constraints that bite:

    - `StartQuery` accepts EXACTLY ONE of `logGroupName`, `logGroupNames` or
      `logGroupIdentifiers`. So ARNs and the plain name are mutually exclusive,
      which is why this picks one below rather than passing both.
    - For a CROSS-ACCOUNT StartQuery the monitoring-account principal needs
      `logs:StartQuery` on `Resource: "*"`. Scoping that statement to the log
      group ARN is explicitly NOT supported and fails — a least-privilege policy
      written the obvious way silently breaks cross-account collection. The
      source account's own sharing role is where you restrict log groups.
    """

    def __init__(self, region: str, log_group: str, log_group_arns: Optional[List[str]] = None):
        self.region = region
        self.log_group = log_group
        # Cross-account log group ARNs, when AVA runs in an OAM monitoring account.
        # Stripped here as well as at the caller: a whitespace-only entry is
        # truthy, so filtering on truthiness alone lets a trailing comma in the
        # setting become a bogus cross-account selector that queries nothing.
        self.log_group_arns = [a.strip() for a in (log_group_arns or []) if a and a.strip()]

    @property
    def target(self) -> str:
        """What this collector is reading, for the prose detail line."""
        if self.log_group_arns:
            return (
                f"{len(self.log_group_arns)} cross-account log group(s) via CloudWatch "
                f"cross-account observability"
            )
        return self.log_group

    def _logs(self):
        return aws_clients.client("logs", self.region)

    def _run_insights(self, start: int, end: int, query: str) -> Tuple[List[list], Optional[str]]:
        """Bounded poll. Returns (rows, error). Stops our own query on timeout."""
        logs = self._logs()
        # Exactly one log-group selector is permitted per StartQuery.
        selector = (
            {"logGroupIdentifiers": self.log_group_arns}
            if self.log_group_arns
            else {"logGroupName": self.log_group}
        )
        try:
            qid = logs.start_query(
                startTime=start, endTime=end, queryString=query, **selector,
            )["queryId"]
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code == "ResourceNotFoundException":
                return [], "log-group-absent"
            return [], f"start-failed:{code}"
        except BotoCoreError:
            return [], "start-failed"

        waited = 0.0
        while waited < _INSIGHTS_TIMEOUT_S:
            try:
                resp = logs.get_query_results(queryId=qid)
            except (ClientError, BotoCoreError):
                return [], "results-failed"
            status = resp.get("status")
            if status == "Complete":
                return resp.get("results", []), None
            if status in ("Failed", "Cancelled", "Timeout"):
                return [], f"query-{str(status).lower()}"
            time.sleep(_INSIGHTS_POLL_S)
            waited += _INSIGHTS_POLL_S

        try:
            logs.stop_query(queryId=qid)
        except (ClientError, BotoCoreError):
            pass
        return [], "query-timeout"

    def collect(self, start_ms: int, end_ms: int) -> CollectorResult:
        query = (
            "fields @timestamp, @message"
            ' | filter @message like /"tool"/'
            " | sort @timestamp desc"
            f" | limit {_MAX_DIGEST_ROWS}"
        )
        rows, err = self._run_insights(start_ms // 1000, end_ms // 1000, query)

        if err == "log-group-absent":
            return CollectorResult(
                CollectorSource.CLOUDWATCH_LOGS, [], False,
                f"CloudWatch log group {self.target} does not exist, so no CloudWatch "
                f"agent is shipping endpoint digests. Nothing was read from this channel.",
            )
        if err:
            return CollectorResult(
                CollectorSource.CLOUDWATCH_LOGS, [], False,
                f"CloudWatch Logs Insights could not be read ({err}); endpoint digests are "
                f"unknown rather than absent. Check logs:StartQuery permission.",
            )

        records: List[EucAgentRecord] = []
        malformed = 0
        dropped_caps = 0
        for row in rows:
            msg = next((f.get("value") for f in row if f.get("field") == "@message"), None)
            if not msg:
                continue
            try:
                obj = json.loads(msg)
            except (ValueError, TypeError):
                malformed += 1
                continue
            rec = _record_from_object(obj, CollectorSource.CLOUDWATCH_LOGS)
            if rec:
                # An unrecognised `capability` or `permission` string drops THAT
                # capability and keeps the record, so the event never counts as
                # malformed and the risk signal quietly shrinks — a record that
                # loses local_exec loses the highest weight in the enum, and one
                # that loses every entry is reported as "cannot be risk-scored"
                # rather than as a producer bug. Counted here, where the raw
                # object is still in hand, so the drop is named in the detail
                # instead of being invisible. The offending value is NOT logged:
                # it is producer-supplied content, and the rule in
                # describe_parse_failure applies to it too.
                dropped_caps += declared_capability_count(obj) - len(rec.capabilities)
                records.append(rec)
            else:
                malformed += 1

        detail = (
            f"{len(records)} digest event(s) read from {self.target} "
            f"via Logs Insights."
        )
        if malformed:
            detail += (
                f" {malformed} event(s) could not be parsed and were skipped rather than "
                f"guessed — check the collector script's output format."
            )
        if dropped_caps:
            detail += (
                f" {dropped_caps} capability entr(ies) inside otherwise valid events named "
                f"a capability or permission outside the enum and were dropped rather than "
                f"guessed, so those agents are scored on less than the device reported — "
                f"fix the producer's vocabulary."
            )
        if len(rows) >= _MAX_DIGEST_ROWS:
            # Truncation must never be silent. The device script re-appends the same
            # record every 15 minutes, so the window fills with duplicates and the
            # cap is reached by duplicate volume long before the fleet is large. The
            # rows returned are the NEWEST ones, so the devices that fall off the end
            # are simply missing — and a missing device reads as a device with no
            # agentic tooling, which is the opposite conclusion.
            detail += (
                f" The Logs Insights row cap of {_MAX_DIGEST_ROWS} was reached, so this "
                f"is the newest slice of the window and not the whole fleet: devices "
                f"outside the slice are unreported, not clean. Shorten the window, or "
                f"lengthen the device-side collection interval so fewer duplicate "
                f"digest lines compete for the cap."
            )
        if not records and not malformed:
            detail = (
                f"{self.target} exists but contains no agent digest events in the window. "
                f"Verify the device-side script is running and the CloudWatch agent is "
                f"tailing its output file."
            )
        return CollectorResult(CollectorSource.CLOUDWATCH_LOGS, records, True, detail)


# ──────────────────────────────────────────────────────────────────────────────
# SSM Inventory
# ──────────────────────────────────────────────────────────────────────────────

class SsmInventoryCollector:
    """Reads SSM custom inventory via GetInventory.

    SSM Inventory accepts FLAT STRING key-values only — it is documented as
    metadata-only and "doesn't access proprietary information or data". So a
    nested `capabilities` array cannot be stored. The device-side script emits
    one row per (device, tool, capability) and this collector groups them back
    into records.

    Paging note: GetInventory caps MaxResults at 50, so the fleet is paged.
    """

    _PAGE = 50

    def __init__(self, region: str, type_name: str):
        self.region = region
        self.type_name = type_name

    def _ssm(self):
        return aws_clients.client("ssm", self.region)

    def collect(self) -> CollectorResult:
        ssm = self._ssm()
        entities: List[dict] = []
        token: Optional[str] = None
        try:
            while True:
                kwargs: dict = {
                    "ResultAttributes": [{"TypeName": self.type_name}],
                    "MaxResults": self._PAGE,
                }
                if token:
                    kwargs["NextToken"] = token
                resp = ssm.get_inventory(**kwargs)
                entities.extend(resp.get("Entities", []))
                token = resp.get("NextToken")
                if not token:
                    break
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            # Measured against a real account: an unregistered custom inventory
            # type comes back as InvalidResultAttributeException, NOT the
            # InvalidTypeNameException the name suggests. Getting this wrong
            # reported an unconfigured collector as a broken one, which sends an
            # operator debugging permissions instead of registering the type.
            if code in (
                "InvalidResultAttributeException",
                "InvalidTypeNameException",
                "InvalidParameters",
            ):
                return CollectorResult(
                    CollectorSource.SSM_INVENTORY, [], False,
                    f"SSM inventory type {self.type_name} is not registered, so no managed "
                    f"node is reporting agentic-tool inventory. Nothing was read from this "
                    f"channel — this is an unconfigured collector, not a clean fleet.",
                )
            return CollectorResult(
                CollectorSource.SSM_INVENTORY, [], False,
                f"SSM GetInventory failed ({code}); managed-node inventory is unknown "
                f"rather than absent.",
            )
        except BotoCoreError:
            return CollectorResult(
                CollectorSource.SSM_INVENTORY, [], False,
                "SSM was unreachable; managed-node inventory is unknown rather than absent.",
            )

        # Group flat rows into records, keyed the same way the service dedupes.
        grouped: Dict[Tuple[str, str, Optional[str]], EucAgentRecord] = {}
        skipped = 0

        for entity in entities:
            device_id = entity.get("Id") or "unknown"
            content = ((entity.get("Data") or {}).get(self.type_name) or {}).get("Content") or []
            for row in content:
                tool = row.get("tool")
                if not tool:
                    skipped += 1
                    continue
                principal = row.get("principal") or None
                key = (device_id, tool, principal)

                if key not in grouped:
                    grouped[key] = EucAgentRecord(
                        principal=mask_arn(principal) if principal else None,
                        identity_confidence=_safe_identity(row.get("identity_confidence")),
                        tool=tool,
                        tool_version=row.get("tool_version") or None,
                        vendor=row.get("vendor") or None,
                        endpoint=EucEndpoint(
                            endpoint_id=device_id,
                            collector=CollectorSource.SSM_INVENTORY,
                            os_platform=row.get("os_platform") or None,
                            os_version=row.get("os_version") or None,
                            # A node reporting through SSM inventory IS managed by
                            # definition — it ran an association to get here.
                            managed=True,
                            identity_confidence=_safe_identity(row.get("identity_confidence")),
                        ),
                        collectors=[CollectorSource.SSM_INVENTORY],
                        capabilities=[],
                        sanction=_safe_enum(SanctionState, row.get("sanction")),
                        sdlc_provenance=_safe_enum(SdlcProvenance, row.get("sdlc_provenance")),
                        artifacts_authored=_safe_int(row.get("artifacts_authored")),
                        last_seen=row.get("last_seen") or None,
                    )

                cap = _capability({
                    "capability": row.get("capability"),
                    "permission": row.get("permission"),
                    "sanction": row.get("sanction"),
                    "evidence": row.get("evidence")
                    or f"SSM custom inventory {self.type_name} on {device_id}",
                    "detail": row.get("detail"),
                })
                if cap:
                    grouped[key].capabilities.append(cap)
                elif row.get("capability"):
                    skipped += 1

        records = list(grouped.values())
        detail = (
            f"{len(records)} agent record(s) grouped from {len(entities)} managed node(s) "
            f"reporting SSM inventory type {self.type_name}."
        )
        if skipped:
            detail += f" {skipped} row(s) were skipped as unparseable rather than guessed."
        if not records:
            detail = (
                f"SSM inventory type {self.type_name} is registered but no managed node "
                f"reported an agentic-tool row. Verify the inventory association is running "
                f"— note a node assigned two inventory associations runs NEITHER."
            )
        return CollectorResult(CollectorSource.SSM_INVENTORY, records, True, detail)


# ──────────────────────────────────────────────────────────────────────────────
# DynamoDB (the push / ingest store)
# ──────────────────────────────────────────────────────────────────────────────

class DynamoDbCollector:
    """Reads whatever an external collector posted into the ingest table.

    This is the channel for producers with no AWS-native path — Intune, Jamf, an
    EDR feed, or a Lambda normalising a vendor webhook.
    """

    def __init__(self, region: str, table_name: str):
        self.region = region
        self.table_name = table_name

    def collect(self) -> CollectorResult:
        try:
            table = aws_clients.resource("dynamodb", self.region).Table(self.table_name)
            items: List[dict] = []
            kwargs: dict = {}
            while True:
                resp = table.scan(**kwargs)
                items.extend(resp.get("Items", []))
                key = resp.get("LastEvaluatedKey")
                if not key:
                    break
                kwargs["ExclusiveStartKey"] = key
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code == "ResourceNotFoundException":
                return CollectorResult(
                    CollectorSource.MANUAL, [], False,
                    f"The {self.table_name} ingest table does not exist, so no pushed "
                    f"inventory is available. Provision it and post to "
                    f"POST /api/v1/govern/euc/ingest.",
                )
            return CollectorResult(
                CollectorSource.MANUAL, [], False,
                f"The {self.table_name} ingest table could not be read ({code}); pushed "
                f"inventory is unknown rather than absent.",
            )
        except BotoCoreError:
            return CollectorResult(
                CollectorSource.MANUAL, [], False,
                f"The {self.table_name} ingest table was unreachable; pushed inventory is "
                f"unknown rather than absent.",
            )

        records: List[EucAgentRecord] = []
        skipped = 0
        dropped_caps = 0
        for item in items:
            declared = item.get("collector")
            source = CollectorSource.MANUAL
            if declared:
                try:
                    source = CollectorSource(declared)
                except ValueError:
                    source = CollectorSource.MANUAL
            rec = _record_from_object(item, source)
            if rec:
                # Same silent-drop path as the digest channel, and more likely here:
                # this table is written by third-party producers (Intune, Jamf, a
                # Lambda normalising a vendor webhook) whose vocabulary nobody in
                # this repo controls. A capability outside the enum keeps the record
                # and loses the entry, so count it instead of leaving it invisible.
                dropped_caps += declared_capability_count(item) - len(rec.capabilities)
                records.append(rec)
            else:
                skipped += 1

        detail = f"{len(records)} pushed record(s) from {self.table_name}."
        if skipped:
            detail += f" {skipped} malformed item(s) skipped rather than guessed."
        if dropped_caps:
            detail += (
                f" {dropped_caps} capability entr(ies) named a capability or permission "
                f"outside the enum and were dropped rather than guessed, so those agents "
                f"are scored on less than the producer sent."
            )
        if not records:
            detail = (
                f"{self.table_name} is reachable but empty. No external collector has "
                f"pushed inventory — absence of collection, not a clean estate."
            )
        return CollectorResult(CollectorSource.MANUAL, records, True, detail)


# ──────────────────────────────────────────────────────────────────────────────
# Small safe coercions. Each returns the UNKNOWN member, never a clean default.
# ──────────────────────────────────────────────────────────────────────────────

def _safe_identity(value) -> IdentityConfidence:
    try:
        return IdentityConfidence(value)
    except (ValueError, TypeError):
        return IdentityConfidence.UNATTRIBUTABLE


def _safe_enum(enum_cls, value):
    try:
        return enum_cls(value)
    except (ValueError, TypeError):
        return enum_cls.UNKNOWN


def _safe_int(value) -> Optional[int]:
    """None, never 0 — 'uncounted' and 'built nothing' are opposite readings."""
    try:
        return int(value) if value is not None and str(value) != "" else None
    except (ValueError, TypeError):
        return None

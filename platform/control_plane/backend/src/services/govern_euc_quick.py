"""Amazon Quick — the cloud side of citizen-developer governance.

Complements the device-side digest collector rather than duplicating it. The digest
proves what is CONFIGURED on a laptop; CloudTrail proves what was actually DONE in
the Quick tenant. That is exactly why `CollectorSource.CLOUDWATCH_LOGS` and
`CollectorSource.CLOUDTRAIL` are separate members — letting device configuration
masquerade as evidence of use is the conflation this whole surface exists to avoid.

## Two channels, because one API cannot see both

`cloudtrail:LookupEvents` returns **management events only** (plus Insights events);
AWS documents data events as categorically absent from it. That single fact splits
Quick's cloud side in two, and getting it wrong means building a collector that
returns nothing while looking healthy:

- **Management events** — `CreateFlow`, `UpdateAgent`, `Update*Access`,
  `CreateDataSource`, `Querydatabase` … Readable here with **no customer setup at
  all**: Event history is always on and retains 90 days. This module reads them.

- **`InvokeAction` (a DATA event)** — the only record that a connector actually ran,
  and therefore the only proof of `mail_send` / `saas_connector` *use*. **Not
  readable via LookupEvents at any cost.** It exists only in a trail's destination,
  so it needs the trail shipping to CloudWatch Logs (then Logs Insights — the same
  mechanism the digest collector already uses) or to S3 (then Athena).

So this module also **probes whether the data-event selectors are configured** and
reports that separately. "No connector action was recorded" and "you never turned on
the recording" are opposite conclusions, and only the first is a finding about the
customer's estate.

## What it can never tell you

Third-party SaaS connector actions (Slack, Outlook, Gmail) execute SaaS-side over
OAuth. No AWS-native signal observes them — not this one, not the device digest. That
gap is reported honestly in the EUC coverage blind spots and is closed only by each
provider's own audit API, which is a per-tenant integration the customer owns.
"""

from __future__ import annotations

import json
import logging
from typing import Dict, List, Optional, Tuple

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from core.security_utils import mask_arn
from core import aws_clients
from models.govern_euc import (
    CollectorSource,
    EucAgentCapability,
    EucAgentRecord,
    EucCapability,
    IdentityConfidence,
    PermissionState,
    SdlcProvenance,
)
from services.govern_euc_collectors import CollectorResult

logger = logging.getLogger(__name__)

_QUICK_EVENT_SOURCE = "quicksight.amazonaws.com"

# Quick management-event names, paged on the EventName axis.
#
# EventName, NOT EventSource. This repo measured that the EventSource axis returns
# zero for bedrock-runtime and only control-plane noise for bedrock, which is why
# every other cut in govern_developer_ai_service.py was migrated to EventName.
# Repeating the EventSource mistake here would return nothing while looking fine.
#
# This is a CANDIDATE list, not an AWS-published enumeration. AWS documents only the
# naming pattern — "the operation name (such as CreateFlow or UpdateAgent) matches
# the feature it relates to" — and states new names appear as features launch. So an
# event Quick added recently lands in the "nothing found" bucket rather than being
# detected, and `collect()` says so instead of implying the list is exhaustive.
_AUTHORING_EVENTS = ("CreateFlow", "UpdateFlow", "CreateAgent", "UpdateAgent")
_SHARING_EVENTS = ("UpdateDashboardAccess", "UpdateAnalysisAccess", "UpdateDatasetAccess")
_DATA_BINDING_EVENTS = ("CreateDataSource", "UpdateDataSource", "Querydatabase")

EVENT_CAPABILITY: Dict[str, EucCapability] = {
    **{e: EucCapability.AUTOMATION_AUTHORING for e in _AUTHORING_EVENTS},
    # Sharing is the blast-radius capability, and the one the DEVICE collector
    # deliberately never emits: sharing state is server-side, so inferring it from
    # "an agent exists on this laptop" would invent the finding. Here it becomes
    # observable honestly.
    **{e: EucCapability.AGENT_PUBLISHING for e in _SHARING_EVENTS},
    **{e: EucCapability.DATA_SOURCE_BINDING for e in _DATA_BINDING_EVENTS},
}

# Resource types whose DATA events carry connector invocations. The casing differs
# per type in AWS's own docs and that is intentional — put-event-selectors errors on
# the wrong form — so these are written exactly as documented.
DATA_RESOURCE_TYPES = (
    "AWS::Quicksight::ActionConnector",
    "AWS::QuickSight::Flow",
    "AWS::QuickSight::FlowSession",
)


class QuickCloudTrailCollector:
    """Reads Quick tenant activity: who authored, shared, and bound what to which data."""

    # LookupEvents is throttled to two requests per second per account per Region, so
    # the candidate names are walked serially rather than fanned out.
    _LOOKUP_PARALLEL = False

    def __init__(self, region: str, trail_name: Optional[str] = None):
        self.region = region
        # None means "probe every trail in the Region". Naming one skips discovery,
        # which matters in an account with many trails.
        self.trail_name = trail_name

    def _ct(self):
        return aws_clients.client("cloudtrail", self.region)

    # ------------------------------------------------------------ data-event probe

    def probe_data_events(self) -> Tuple[bool, str]:
        """Is any trail configured to capture Quick connector data events?

        Returns `(configured, prose)`. Data events are OFF by default, so this is the
        whole difference between an honest zero and a silent blind spot.
        """
        ct = self._ct()
        try:
            if self.trail_name:
                names = [self.trail_name]
            else:
                names = [
                    t["Name"]
                    for t in ct.describe_trails().get("trailList", [])
                    if t.get("Name")
                ]
        except (ClientError, BotoCoreError) as e:
            return False, (
                f"Could not list CloudTrail trails ({type(e).__name__}), so whether Quick "
                f"connector auditing is enabled is unknown rather than disabled."
            )

        if not names:
            return False, (
                "No CloudTrail trail exists in this Region. Quick MANAGEMENT events are "
                "still readable from the always-on 90-day Event history, but connector "
                "actions (InvokeAction) cannot be recorded at all without a trail."
            )

        for name in names:
            try:
                sel = ct.get_event_selectors(TrailName=name)
            except (ClientError, BotoCoreError):
                continue
            for adv in sel.get("AdvancedEventSelectors") or []:
                for fs in adv.get("FieldSelectors") or []:
                    if fs.get("Field") != "resources.type":
                        continue
                    if any(v in DATA_RESOURCE_TYPES for v in (fs.get("Equals") or [])):
                        return True, (
                            f"Quick data events are configured on trail {name}, so connector "
                            f"invocations are being recorded. Read them from that trail's "
                            f"destination — LookupEvents cannot return data events."
                        )

        return False, (
            "No trail captures Quick data events, so connector actions such as sending mail "
            "as the user are NOT recorded anywhere. Absence of mail_send here is absence of "
            "auditing, not absence of the action. Enable advanced event selectors on "
            "AWS::Quicksight::ActionConnector — see "
            "docs/ava-govern-euc-endpoint-telemetry.md."
        )

    # ----------------------------------------------------------------- collection

    def collect(self, start, end) -> CollectorResult:
        from core.cloudtrail_paging import lookup_events_paged

        names = tuple(EVENT_CAPABILITY.keys())
        try:
            lookup = lookup_events_paged(
                self._ct(),
                attribute_key="EventName",
                attribute_values=names,
                start_time=start,
                end_time=end,
                parallel=self._LOOKUP_PARALLEL,
            )
        except (ClientError, BotoCoreError) as e:
            return CollectorResult(
                CollectorSource.CLOUDTRAIL, [], False,
                f"CloudTrail LookupEvents failed ({type(e).__name__}); Quick tenant "
                f"activity is unknown rather than absent.",
            )

        records = self.records_from_events(lookup.events)
        _configured, data_prose = self.probe_data_events()

        if not lookup.events:
            detail = (
                f"No Quick management events in the window. Checked {len(names)} candidate "
                f"event names on the EventName axis; that list follows AWS's documented "
                f"naming pattern and is not an exhaustive enumeration, so an event name "
                f"Quick added recently would also produce this result. {data_prose}"
            )
        else:
            detail = (
                f"{len(records)} Quick record(s) from {len(lookup.events)} management "
                f"event(s) across {len(names)} candidate event name(s). {data_prose}"
            )
        if lookup.note:
            detail += f" {lookup.note}"

        # Reachable: LookupEvents answered. Management-event history is always on, so a
        # successful empty read IS a measurement — unlike the data-event channel, whose
        # configuration state is reported separately in the prose above.
        return CollectorResult(CollectorSource.CLOUDTRAIL, records, True, detail)

    @staticmethod
    def records_from_events(events: List[dict]) -> List[EucAgentRecord]:
        """Group Quick events into one record per principal.

        Identity is the load-bearing field here. Quick yields BOTH shapes in a single
        tenant: IAM Identity Center users carry `onBehalfOf`, while users provisioned
        directly by Quick log as `userIdentity.type == "Unknown"`. The second maps to
        UNATTRIBUTABLE rather than being guessed at — an action nobody can be named for
        is a governance finding in its own right, not a row to quietly drop.
        """
        by_principal: Dict[Optional[str], EucAgentRecord] = {}

        for ev in events:
            raw = ev.get("CloudTrailEvent")
            parsed: dict = {}
            if isinstance(raw, str):
                try:
                    parsed = json.loads(raw)
                except (ValueError, TypeError):
                    parsed = {}

            source = parsed.get("eventSource") or _QUICK_EVENT_SOURCE
            if source != _QUICK_EVENT_SOURCE:
                continue

            name = ev.get("EventName") or parsed.get("eventName") or ""
            cap_kind = EVENT_CAPABILITY.get(name)
            if cap_kind is None:
                continue

            ident = parsed.get("userIdentity") or {}
            on_behalf = ident.get("onBehalfOf") or {}
            if on_behalf.get("userId"):
                principal = mask_arn(str(on_behalf["userId"]))
                confidence = IdentityConfidence.FEDERATED
            elif str(ident.get("type") or "").lower() == "unknown":
                # Legacy Quick-provisioned user. Documented to arrive as Unknown.
                principal, confidence = None, IdentityConfidence.UNATTRIBUTABLE
            elif ev.get("Username"):
                principal = mask_arn(str(ev["Username"]))
                confidence = IdentityConfidence.INFERRED
            else:
                principal, confidence = None, IdentityConfidence.UNATTRIBUTABLE

            when = ev.get("EventTime")
            rec = by_principal.get(principal)
            if rec is None:
                rec = EucAgentRecord(
                    principal=principal,
                    identity_confidence=confidence,
                    tool="Amazon Quick",
                    vendor="AWS",
                    # No endpoint: this is tenant-side activity. Inventing a device id
                    # would assert an attribution the cloud signal cannot support, and
                    # the parser only builds an endpoint when endpoint_id is truthy.
                    endpoint=None,
                    collectors=[CollectorSource.CLOUDTRAIL],
                    capabilities=[],
                    # Neither channel can see this: proving a Flow passed review needs a
                    # join against repo and change systems CloudTrail does not carry.
                    sdlc_provenance=SdlcProvenance.UNKNOWN,
                    first_seen=when,
                    last_seen=when,
                )
                by_principal[principal] = rec
            else:
                if when and (not rec.last_seen or when > rec.last_seen):
                    rec.last_seen = when
                if when and (not rec.first_seen or when < rec.first_seen):
                    rec.first_seen = when

            existing = next((c for c in rec.capabilities if c.capability is cap_kind), None)
            if existing is None:
                rec.capabilities.append(EucAgentCapability(
                    capability=cap_kind,
                    # A management event proves the action HAPPENED. It says nothing about
                    # whether a grant permits it in future, which is a different question,
                    # so permission stays UNKNOWN rather than being upgraded to
                    # always_allow on the strength of one occurrence.
                    permission=PermissionState.UNKNOWN,
                    evidence=f"CloudTrail {name} on {_QUICK_EVENT_SOURCE}",
                    detail=f"Observed management event: {name}",
                    # Unlike the device channel, this IS observed usage, so the timestamp
                    # is a real measurement rather than None.
                    last_exercised=when,
                ))
            elif when and (not existing.last_exercised or when > existing.last_exercised):
                existing.last_exercised = when

        return list(by_principal.values())

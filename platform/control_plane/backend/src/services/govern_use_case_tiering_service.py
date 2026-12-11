"""The Govern-owned use-case risk TIER store, and the derive that feeds it.

WHAT THIS SERVICE IS FOR
------------------------
`models/govern_use_case_tiering.py` holds the methodology - ten factors, the max rule, the
Tier 4 qualifying predicate, and the five control dimensions with POLICIES and TESTING
resolved cumulatively. All of that is pure and testable with no AWS. This service does the
two things that need a store:

  * READ the signed tier record for a use case, and publish it beside the tier TODAY's
    methodology computes from the record's own scores, plus the delta between them.
  * WRITE a tier assignment: ten factor scores, an approver, an optional rationale. The
    server derives the tier and stamps the date. A caller cannot name either.

WHICH TABLE, AND WHY NOT A NEW ONE
----------------------------------
The existing Govern operations table, under its own partition key `PK_USE_CASE_TIER`. The
convention is already established there - `pk` is the entity type (`INCIDENT`, `SLA`,
`CHANGE`, `USECASE_LIFECYCLE`, ...) and `sk` is the row id - and
`GovernUseCaseLifecycleService.PK_USE_CASE_LIFECYCLE` is the direct precedent, including the
reasoning for why a dedicated table is NOT provisioned: the live `fsi-control-plane-*`
tables are declared inline with pk/sk and no indexes, while the richer dynamodb module that
carries the scope GSIs is instantiated under a name prefix the backend does not read. A new
table therefore means a Terraform change and a deploy before a single row can be written,
and provisioning it in that module would produce a table the backend cannot see.

If this ever needs its own table, add a `GOVERN_USE_CASE_TIER_TABLE_NAME` setting defaulting
to the operations table name and thread it through `__init__`; every read and write here goes
through `self.table_name`, so that is the only change required.

AN ABSENT RECORD IS NOT TIER 1
------------------------------
The same three-state discipline the lifecycle store uses, for a sharper reason. A use case
with no tier record has not been assessed, and `tier=None` is the only honest answer:

  * a record exists                      -> `approved=True`, `recorded_tier` set
  * no record at all                     -> `approved=False`, `recorded_tier=None`,
                                            `computed.tier=None` with all ten factors unscored
  * the table could not be read           -> `live=False`, and whether a tier exists is UNKNOWN

The middle case is the one that must not collapse into "Tier 1 Low". Measured on this estate
(2026-11-24): all 10 use cases have every one of their 26 existing prioritization sub-scores
still at the model default of 3, so a scoring surface that treats a default as data hands
back a confident mid-scale assessment for a form nobody has opened. That is the failure this
whole module is shaped to avoid, and it is why `compute_tier` takes a max over SCORED factors
only and returns None when there are none.

A RECORDED TIER AND A COMPUTED TIER ARE DIFFERENT CLAIMS
--------------------------------------------------------
`UseCaseTierResponse` carries both, separately, always. A computed tier is arithmetic under a
factor set the operator has NOT confirmed; a recorded tier is something a named person signed
on a date. They disagree when nobody has signed, and they can disagree after a signature if
the factor set has since been recalibrated - which is why every record stores the factor-set
fingerprint it was signed under and the delta reports the mismatch explicitly rather than
re-reading old scores under new names.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import Any, Dict, Optional

from botocore.exceptions import ClientError

from core import aws_clients
from core.ttl_cache import get_or_load, invalidate
from core.use_case_scope import normalize_uc_id
from models.govern_use_case_tiering import (
    ALL_TIERS,
    FACTOR_IDS,
    FACTOR_SET_FINGERPRINT,
    FACTOR_SET_STATUS,
    RISK_FACTORS,
    ComputedTier,
    RevalidationDue,
    RiskTier,
    TierAssignmentRequest,
    TierDelta,
    TieringMethodologyResponse,
    TierProposalRequest,
    TierProposalStoreSnapshot,
    TierStoreSnapshot,
    UseCaseTierProposal,
    UseCaseTierRecord,
    UseCaseTierResponse,
    cadence_for,
    compute_tier,
    effective_controls,
    revalidation_anchor,
    revalidation_due,
)

logger = logging.getLogger(__name__)

# Short, and for the same reason the lifecycle store's is short: this is written through the
# UI, and a tier that has just been signed must appear on the next read rather than a minute
# later. The write invalidates the key anyway; the TTL only bounds how stale a read can be
# when another process did the writing.
_TTL_TIER = 30


class GovernUseCaseTieringService:
    """Reads and writes the signed risk tier of a use case."""

    PK_USE_CASE_TIER = "USECASE_TIER"
    #: A SEPARATE PARTITION, not a second sort key under the record's. A proposal is not an
    #: evidence artifact, and the strongest available guarantee that one can never be read as
    #: a signed record is that the Query which loads records cannot see it at all.
    PK_USE_CASE_TIER_PROPOSAL = "USECASE_TIER_PROPOSAL"

    def __init__(
        self, table_name: str, region: str = "us-east-1", lifecycle_service=None
    ) -> None:
        self.table_name = table_name
        self.region = region
        # OPTIONAL, and it costs the REVALIDATION BLOCK rather than any tier. The tier
        # itself is readable from this service's own store; the revalidation clock needs the
        # lifecycle history to know when the system was last confirmed fit, and with no
        # lifecycle service that is reported as UNKNOWN with a stated reason rather than as
        # "current" - which would assert that a whole portfolio had been re-checked.
        self.lifecycle = lifecycle_service
        self._dynamodb = None
        self._table = None
        # In-memory fallback, mirroring the lifecycle and operations services. Keyed by
        # uc-id, so a fallback write is still idempotent per use case.
        self._mem: Dict[str, UseCaseTierRecord] = {}
        # The proposal fallback, kept SEPARATE from `_mem` for the same reason the partition
        # is separate: one dict holding both types would need a type check at every read.
        self._mem_proposals: Dict[str, UseCaseTierProposal] = {}
        # REQ-09's attestations. A THIRD separate dict for the same reason the second one
        # exists: one container holding three artefact types would need a type check at
        # every read, and only one of the three is a tier.
        self._mem_security_reqs: Dict[str, Any] = {}
        # Set False by a failed table call so a response can say live=False rather than
        # reporting an unread store as an un-tiered portfolio.
        self._table_ok: Optional[bool] = None

    # ── table access ────────────────────────────────────────────────────────

    def _get_table(self):
        """The boto3 Table, built lazily.

        `_table` is the attribute the tests patch, and it is the attribute this method
        actually consults - which is the point. The standing failure in this repo is a test
        that patches a GUESSED accessor name, silently patches nothing, and reaches a live
        table; `tests/conftest.py` blocks the traffic, but only after the test has already
        stopped testing what it thinks it is.
        """
        if self._table is None and self.table_name:
            if self._dynamodb is None:
                self._dynamodb = aws_clients.resource("dynamodb", self.region)
            self._table = self._dynamodb.Table(self.table_name)
        return self._table

    def _cache_key(self, suffix: str) -> str:
        return f"govern:uctier:{suffix}:{self.table_name}"

    # ── serialisation ───────────────────────────────────────────────────────

    def _to_item(self, record: UseCaseTierRecord) -> Dict[str, Any]:
        """The whole record as JSON in `data`, plus promoted attributes.

        The promoted attributes are WRITE-ONLY, exactly as in the lifecycle, operations and
        prioritization services: `_from_item` rehydrates from `data` alone, so a promoted
        copy can never become a second, divergent source of truth for the tier. They exist so
        a future server-side filter ("every Tier 4 use case") has something to filter on
        without parsing JSON.

        `tier` is promoted as a string, not a number, because DynamoDB would return a numeric
        attribute as a `Decimal` and a Decimal tier compared against an int tier is the kind
        of silent mismatch that makes a filter return nothing.
        """
        return {
            "pk": self.PK_USE_CASE_TIER,
            "sk": record.use_case_id,
            "use_case_id": record.use_case_id,
            "tier": str(int(record.tier)) if record.tier is not None else "none",
            "approver": record.approver,
            "recorded_at": record.recorded_at.isoformat(),
            "factor_set_fingerprint": record.factor_set_fingerprint,
            "data": json.dumps(record.model_dump(mode="json")),
        }

    @staticmethod
    def _from_item(item: Dict[str, Any]) -> Optional[UseCaseTierRecord]:
        """Rehydrate from `data`. Returns None on a row this code cannot parse.

        None rather than raising: one malformed row must not take out the whole tier read.
        The caller counts what it could not parse and publishes that count, so a corrupt row
        is visible as a gap rather than as an outage - and, for an evidence artifact, an
        unparseable record is itself a finding worth surfacing.
        """
        raw = item.get("data")
        if not raw:
            return None
        try:
            return UseCaseTierRecord(**json.loads(raw))
        except Exception:  # noqa: BLE001 - any parse/validation failure is the same gap
            logger.warning(
                "unparseable use-case tier row sk=%s", item.get("sk"), exc_info=True
            )
            return None

    # ── reads ───────────────────────────────────────────────────────────────

    def _load_all(self) -> TierStoreSnapshot:
        """Every tier record on the partition, as a snapshot carrying its own `live`.

        A Query on the partition, not a Scan: `pk` is the partition key, so every tier row is
        one Query away. The Plan-side services all Scan because their rows are spread across
        partitions; this one does not have to and should not.

        `source` is TRI-STATE and load-bearing - see `TierStoreSnapshot` for why a boolean
        cannot carry it. The merge rule is `updated_at`-free here because a tier record is
        REPLACED rather than appended to: the newest write for a use case is the record, so
        a fallback copy wins over a stored one only when it is newer by `recorded_at`.
        """
        table = self._get_table()
        if table is None:
            return TierStoreSnapshot(
                records=dict(self._mem), unparseable=0, source="memory", live=False
            )

        records: Dict[str, UseCaseTierRecord] = {}
        unparseable = 0
        try:
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": "pk = :pk",
                "ExpressionAttributeValues": {":pk": self.PK_USE_CASE_TIER},
            }
            while True:
                resp = table.query(**kwargs)
                for item in resp.get("Items", []):
                    rec = self._from_item(item)
                    if rec is None:
                        unparseable += 1
                        continue
                    records[rec.use_case_id] = rec
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            self._table_ok = True
            # MERGED BY RECENCY, for the reason the lifecycle service records at length: a
            # rule of "whatever reached DynamoDB wins" makes a failed write invisible even to
            # the process that made it, so the very next read in the same process contradicts
            # the response it just returned. A fallback row is newer than the stored one it
            # failed to overwrite, so it wins; a stored row written by ANOTHER process later
            # is newer still, so it wins.
            merged = dict(records)
            for uc_id, mem_row in self._mem.items():
                stored = merged.get(uc_id)
                if stored is None or mem_row.recorded_at > stored.recorded_at:
                    merged[uc_id] = mem_row
            return TierStoreSnapshot(
                records=merged, unparseable=unparseable, source="dynamodb", live=True
            )
        except ClientError:
            logger.warning("use-case tier query failed", exc_info=True)
            self._table_ok = False
            return TierStoreSnapshot(
                records=dict(self._mem),
                unparseable=unparseable,
                source="unavailable",
                live=False,
            )

    def all_tier_records(self) -> TierStoreSnapshot:
        """Cached `_load_all`. Cached ONLY when the table answered.

        `should_cache=lambda r: r.live` is the honesty hook, and `TierStoreSnapshot.live` is
        True only for `source="dynamodb"`. So an `unavailable` result is returned to this
        caller but never stored - one transient DynamoDB failure cannot pin the whole surface
        to "unreadable" for a TTL window - and a `memory` result is not stored either,
        because the dict IS the store and caching a snapshot of it would serve a stale copy
        of something already in this process.
        """
        snapshot, _cached_at = get_or_load(
            self._cache_key("all"),
            _TTL_TIER,
            self._load_all,
            should_cache=lambda r: r.live,
        )
        return snapshot

    # ── proposals: the unsigned half ────────────────────────────────────────

    def _to_proposal_item(self, proposal: UseCaseTierProposal) -> Dict[str, Any]:
        """A proposal row. Same write-only-promotion rule as `_to_item`.

        `approver` IS DELIBERATELY NOT A PROMOTED ATTRIBUTE HERE, where the record promotes
        it. A proposal has no approver, and promoting an empty one would put the attribute on
        the row - at which point a filter for "rows with an approver" starts matching
        proposals, and `tier_is_signed`-shaped logic written against the attribute rather
        than the type would read a proposal as signed.
        """
        return {
            "pk": self.PK_USE_CASE_TIER_PROPOSAL,
            "sk": proposal.use_case_id,
            "use_case_id": proposal.use_case_id,
            "tier": str(int(proposal.tier)) if proposal.tier is not None else "none",
            "proposed_at": proposal.proposed_at.isoformat(),
            "factor_set_fingerprint": proposal.factor_set_fingerprint,
            "data": json.dumps(proposal.model_dump(mode="json")),
        }

    @staticmethod
    def _from_proposal_item(item: Dict[str, Any]) -> Optional[UseCaseTierProposal]:
        """Rehydrate a proposal from `data`. None on a row this code cannot parse."""
        raw = item.get("data")
        if not raw:
            return None
        try:
            return UseCaseTierProposal(**json.loads(raw))
        except Exception:  # noqa: BLE001 - any parse/validation failure is the same gap
            logger.warning(
                "unparseable use-case tier PROPOSAL row sk=%s",
                item.get("sk"),
                exc_info=True,
            )
            return None

    def _load_all_proposals(self) -> TierProposalStoreSnapshot:
        """Every proposal on the proposal partition. Mirrors `_load_all`.

        Merged by recency on `proposed_at`, for the reason `_load_all` gives: a rule of
        "whatever reached DynamoDB wins" makes a failed write invisible to the process that
        made it, so the next read contradicts the response just returned.
        """
        table = self._get_table()
        if table is None:
            return TierProposalStoreSnapshot(
                proposals=dict(self._mem_proposals),
                unparseable=0,
                source="memory",
                live=False,
            )

        proposals: Dict[str, UseCaseTierProposal] = {}
        unparseable = 0
        try:
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": "pk = :pk",
                "ExpressionAttributeValues": {":pk": self.PK_USE_CASE_TIER_PROPOSAL},
            }
            while True:
                resp = table.query(**kwargs)
                for item in resp.get("Items", []):
                    prop = self._from_proposal_item(item)
                    if prop is None:
                        unparseable += 1
                        continue
                    proposals[prop.use_case_id] = prop
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            self._table_ok = True
            merged = dict(proposals)
            for uc_id, mem_row in self._mem_proposals.items():
                stored = merged.get(uc_id)
                if stored is None or mem_row.proposed_at > stored.proposed_at:
                    merged[uc_id] = mem_row
            return TierProposalStoreSnapshot(
                proposals=merged,
                unparseable=unparseable,
                source="dynamodb",
                live=True,
            )
        except ClientError:
            logger.warning("use-case tier proposal query failed", exc_info=True)
            self._table_ok = False
            return TierProposalStoreSnapshot(
                proposals=dict(self._mem_proposals),
                unparseable=unparseable,
                source="unavailable",
                live=False,
            )

    def all_proposals(self) -> TierProposalStoreSnapshot:
        """Cached `_load_all_proposals`. Cached ONLY when the table answered.

        Same `should_cache=lambda r: r.live` hook as `all_tier_records`, and the gate reads
        this once per readiness evaluation rather than per use case - a per-use-case read
        would turn one Query into N.
        """
        snapshot, _cached_at = get_or_load(
            self._cache_key("proposals"),
            _TTL_TIER,
            self._load_all_proposals,
            should_cache=lambda r: r.live,
        )
        return snapshot

    def propose_tier(
        self, use_case_id: str, req: TierProposalRequest
    ) -> UseCaseTierProposal:
        """Record an UNSIGNED proposal. The SERVER derives the tier and stamps the date.

        Identical derive to `record_tier` - `compute_tier` and nothing else - so a proposal
        and the record it becomes cannot disagree about what the scores mean. The ONE
        difference is that nothing here names an approver, and that difference is the point.

        THE PROPOSAL IS NOT DELETED WHEN A TIER IS LATER SIGNED, deliberately. It is the
        provenance of the signature: "these ten scores were assessed by A in the Plan
        workflow and signed by B" is a materially better audit trail than a record that
        appears to have sprung from its approver. The gate consults the RECORD first, so a
        surviving proposal can never downgrade a signed tier - which is a property worth
        testing rather than assuming, because the ordering is the only thing enforcing it.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            raise ValueError(
                f"{str(use_case_id)!r} is not a use-case anchor ('uc-' + 10 lowercase hex). "
                "No tier proposal was recorded."
            )

        computed = compute_tier(req.factor_scores)
        scores = {fid: req.factor_scores.get(fid) for fid in FACTOR_IDS}

        proposal = UseCaseTierProposal(
            use_case_id=uc_id,
            tier=computed.tier,
            tier_label=computed.tier_label,
            factor_scores=scores,
            proposed_at=datetime.utcnow(),
            proposed_by=req.actor or "unknown",
            rationale=req.rationale,
            determined_by=computed.determined_by,
            provisional=computed.provisional,
            unscored_factors=list(computed.unscored_factors),
            factor_set_fingerprint=FACTOR_SET_FINGERPRINT,
            factor_set_status=FACTOR_SET_STATUS,
        )

        table = self._get_table()
        stored = False
        if table is not None:
            try:
                table.put_item(Item=self._to_proposal_item(proposal))
                stored = True
                self._table_ok = True
            except ClientError:
                logger.warning(
                    "use-case tier proposal write failed uc=%s", uc_id, exc_info=True
                )
                self._table_ok = False
        if not stored:
            self._mem_proposals[uc_id] = proposal

        invalidate(self._cache_key("proposals"))
        return proposal

    def get_proposal(self, use_case_id: str) -> Optional[UseCaseTierProposal]:
        """One use case's proposal, or None. Reads the cached bulk snapshot.

        None is AMBIGUOUS here and the caller must not read it as "nobody proposed one": the
        snapshot's `live` says whether the store answered. The gate checks that before
        concluding anything, which is why it takes the snapshot rather than calling this.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return None
        return self.all_proposals().proposals.get(uc_id)

    # ── REQ-09: per-tier security-requirements attestations ─────────────────

    def _to_sr_item(self, att) -> Dict[str, Any]:
        """An attestation row. Same write-only-promotion rule as the other two artefacts."""
        from models.govern_use_case_security_requirements import (
            PK_USE_CASE_SECURITY_REQUIREMENTS,
        )

        return {
            "pk": PK_USE_CASE_SECURITY_REQUIREMENTS,
            "sk": att.use_case_id,
            "use_case_id": att.use_case_id,
            "tier_at_identification": str(int(att.tier_at_identification)),
            "identified_by": att.identified_by,
            "identified_at": att.identified_at.isoformat(),
            "control_set_fingerprint": att.control_set_fingerprint,
            "data": json.dumps(att.model_dump(mode="json")),
        }

    @staticmethod
    def _from_sr_item(item: Dict[str, Any]):
        """Rehydrate from `data`. None on a row this code cannot parse.

        None rather than raising, for the reason the sibling parsers give: one malformed row
        must not take out the whole read. The caller COUNTS what it could not parse.
        """
        from models.govern_use_case_security_requirements import (
            SecurityRequirementsAttestation,
        )

        raw = item.get("data")
        if not raw:
            return None
        try:
            return SecurityRequirementsAttestation(**json.loads(raw))
        except Exception:  # noqa: BLE001 - any parse/validation failure is the same gap
            logger.warning(
                "unparseable security-requirements row sk=%s", item.get("sk"), exc_info=True
            )
            return None

    def _load_all_security_requirements(self):
        """Every attestation on its partition. Mirrors `_load_all` / `_load_all_proposals`."""
        from models.govern_use_case_security_requirements import (
            PK_USE_CASE_SECURITY_REQUIREMENTS,
            SecurityRequirementsStoreSnapshot,
        )

        table = self._get_table()
        if table is None:
            return SecurityRequirementsStoreSnapshot(
                attestations=dict(self._mem_security_reqs),
                unparseable=0,
                source="memory",
                live=False,
            )

        found: Dict[str, Any] = {}
        unparseable = 0
        try:
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": "pk = :pk",
                "ExpressionAttributeValues": {":pk": PK_USE_CASE_SECURITY_REQUIREMENTS},
            }
            while True:
                resp = table.query(**kwargs)
                for item in resp.get("Items", []):
                    att = self._from_sr_item(item)
                    if att is None:
                        unparseable += 1
                        continue
                    found[att.use_case_id] = att
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            self._table_ok = True
            merged = dict(found)
            for uc_id, mem_row in self._mem_security_reqs.items():
                stored = merged.get(uc_id)
                if stored is None or mem_row.identified_at > stored.identified_at:
                    merged[uc_id] = mem_row
            return SecurityRequirementsStoreSnapshot(
                attestations=merged, unparseable=unparseable,
                source="dynamodb", live=True,
            )
        except ClientError:
            logger.warning("security-requirements query failed", exc_info=True)
            self._table_ok = False
            return SecurityRequirementsStoreSnapshot(
                attestations=dict(self._mem_security_reqs),
                unparseable=unparseable,
                source="unavailable",
                live=False,
            )

    def all_security_requirements(self):
        """Cached `_load_all_security_requirements`. Cached ONLY when the table answered."""
        snapshot, _cached_at = get_or_load(
            self._cache_key("securityreqs"),
            _TTL_TIER,
            self._load_all_security_requirements,
            should_cache=lambda r: r.live,
        )
        return snapshot

    def record_security_requirements(self, use_case_id: str, req):
        """Record that a named person identified this use case's per-tier requirements.

        THE SERVER SUPPLIES THE TIER, THE CONTROL SET AND THE DATE. A caller cannot name any
        of the three, and the request model refuses a body carrying them. The reason is
        sharper here than for a tier assignment: a caller who could name the control set
        could attest to requirements that are not the ones their tier demands - an
        attestation to the wrong thing that reads exactly like a correct one.

        REFUSES WHEN THERE IS NO TIER, which is the one hard refusal in this path.
        "Identified per risk tier" has no referent without a tier, so recording one would
        store an attestation against nothing. REQ-07 is the requirement that asks for the
        tier; this one is downstream of it by construction.
        """
        from models.govern_use_case_security_requirements import (
            SecurityRequirementsAttestation,
            control_set_fingerprint,
        )

        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            raise ValueError(
                f"{str(use_case_id)!r} is not a use-case anchor ('uc-' + 10 lowercase hex). "
                "No attestation was recorded."
            )

        record = self.all_tier_records().records.get(uc_id)
        tier = getattr(record, "tier", None) if record is not None else None
        if tier is None:
            raise ValueError(
                "This use case has no recorded risk tier, so there is no per-tier control "
                "set to identify. Record a tier first (POST /{use_case_id}/tier); an "
                "attestation against no tier would be evidence of nothing."
            )

        cs = effective_controls(tier)
        demanded = (list(cs.policies or []) + list(getattr(cs, "testing", None) or []))
        att = SecurityRequirementsAttestation(
            use_case_id=uc_id,
            tier_at_identification=tier,
            tier_label_at_identification=cs.tier_label,
            control_set_fingerprint=control_set_fingerprint(tier),
            controls_confirmed=list(req.controls_confirmed or []),
            controls_demanded_at_identification=len(demanded),
            identified_by=req.identified_by,
            identified_at=datetime.utcnow(),
            recorded_by=req.actor or "unknown",
            rationale=req.rationale,
        )

        table = self._get_table()
        stored = False
        if table is not None:
            try:
                table.put_item(Item=self._to_sr_item(att))
                stored = True
                self._table_ok = True
            except ClientError:
                logger.warning(
                    "security-requirements write failed uc=%s", uc_id, exc_info=True
                )
                self._table_ok = False
        if not stored:
            self._mem_security_reqs[uc_id] = att

        invalidate(self._cache_key("securityreqs"))
        return att

    def get_security_requirements(self, use_case_id: str):
        """One use case's attestation, or None. None is AMBIGUOUS - check the snapshot's
        `live` before concluding nobody identified anything. The gate does."""
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return None
        return self.all_security_requirements().attestations.get(uc_id)

    # ── the methodology document ────────────────────────────────────────────

    def get_methodology(self) -> TieringMethodologyResponse:
        """The whole methodology: factors, tiers, controls, both rules, and the provenance.

        Pure - no store, no AWS - so `live` is True and `source` is "static", the same
        property `GET /stages` publishes for the lifecycle axis. The thing that is NOT settled
        is the factor SET, and that is carried by `provenance` rather than by `live`: `live`
        describes whether the READ happened, and conflating "we could read this" with "this is
        confirmed" is how a provisional factor set would acquire the authority of a signed one.

        The four control sets are built by `effective_controls`, which resolves POLICIES and
        TESTING cumulatively. The response therefore publishes EFFECTIVE sets, so a client
        cannot render a Tier 4 use case as needing one test.
        """
        return TieringMethodologyResponse(
            tiers=[effective_controls(tier) for tier in ALL_TIERS],
            factors=list(RISK_FACTORS),
        )

    # ── one use case's tier ─────────────────────────────────────────────────

    def get_tier(self, use_case_id: str) -> UseCaseTierResponse:
        """The signed record if one exists, the recomputed tier, and the delta.

        THE RECOMPUTE IS OVER THE RECORD'S OWN STORED SCORES, not over anything re-derived
        from the use case. That is what makes the delta meaningful: both tiers come from the
        same ten numbers, so a disagreement can only mean the METHODOLOGY moved - or that
        nobody has signed anything, which is the case on every use case here today.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return self._invalid_id_response(use_case_id)

        snapshot = self.all_tier_records()
        record = snapshot.records.get(uc_id)

        if snapshot.source == "unavailable" and record is not None:
            # THE TABLE IS UNREADABLE BUT THIS PROCESS HOLDS A FALLBACK ROW FOR THIS USE
            # CASE, so serve it. Until 2026-11-25 this arm was reached on `source ==
            # "unavailable"` ALONE and discarded the `record` fetched one line above, which
            # reintroduced the exact defect `_load_all`'s merge comment says it exists to
            # prevent: "a failed write invisible even to the process that made it, so the
            # very next read in the same process contradicts the response it just returned".
            # Reproduced before fixing - POST returned `recorded_tier: 3` and the immediate
            # GET returned null, while `snapshot.records` held the row the whole time. The
            # merge was working; this short-circuit threw its result away.
            #
            # `live=False` and the note still say the table could not be read, so nothing
            # here claims durability. An operator is told their tier exists AND that it is
            # not persisted - which is two true things, where the old answer was one false
            # one.
            computed = compute_tier(record.factor_scores)
            return UseCaseTierResponse(
                use_case_id=uc_id,
                recorded=record,
                recorded_tier=record.tier,
                approved=True,
                computed=computed,
                computed_tier=computed.tier,
                delta=self._delta(record, computed),
                revalidation=self._revalidation(uc_id, record.tier),
                live=False,
                source="memory",
                note=(
                    "The tier table could not be read, so this tier comes from this "
                    "process's in-memory fallback - written here because a durable write "
                    "failed. It is REAL (somebody recorded it) and NOT DURABLE: it is "
                    "invisible to every other process and does not survive a restart, so "
                    "it is not evidence. Re-record it once the table is reachable."
                ),
            )

        if snapshot.source == "unavailable":
            # UNKNOWN, not un-tiered. A zero-state rendered here would tell an operator that
            # a use case they tiered last week has no tier.
            return UseCaseTierResponse(
                use_case_id=uc_id,
                recorded=None,
                recorded_tier=None,
                approved=False,
                computed=compute_tier({}),
                computed_tier=None,
                delta=TierDelta(
                    agree=None,
                    reason=(
                        "The tier store could not be read, so whether this use case has a "
                        "recorded tier is UNKNOWN. This is not the same as un-tiered - do "
                        "not render it as 'not assessed'."
                    ),
                ),
                # No readable tier means no cadence, so the revalidation clock is unknown
                # too - and for the STORE's reason, not the use case's. Passed explicitly
                # rather than letting `_revalidation` infer it from a None tier, which
                # would blame the absence on an un-tiered use case.
                revalidation=revalidation_due(
                    None,
                    None,
                    history_unreadable_reason=(
                        "The tier store could not be read, so this use case's cadence is "
                        "unknown and no revalidation due date can be computed. This is not "
                        "'up to date' and not 'no tier recorded'."
                    ),
                ),
                live=False,
                source="unavailable",
                note=(
                    "The tier store could not be read, so whether this use case has a "
                    "recorded tier is UNKNOWN. Nothing on this response is a measurement of "
                    "this use case's tier; the computed block reports all ten factors "
                    "unscored because no scores could be loaded, NOT because none exist."
                ),
            )

        if record is None:
            computed = compute_tier({})
            return UseCaseTierResponse(
                use_case_id=uc_id,
                recorded=None,
                recorded_tier=None,
                approved=False,
                computed=computed,
                computed_tier=computed.tier,
                delta=TierDelta(
                    agree=None,
                    recorded_tier=None,
                    computed_tier=computed.tier,
                    reason=(
                        "This use case has never been tiered: there is no record, so no "
                        "factor has been scored and there is nothing to compute a tier from. "
                        "Deliberately NOT reported as Tier 1 Low - an unassessed use case is "
                        "not a low-risk one, and defaulting it would claim an assessment "
                        "nobody made. POST the ten factor scores with an approver to tier it."
                    ),
                ),
                # Computed even with no tier: the arm still states WHY there is no due
                # date, and "no tier recorded" is a different reason from "never deployed".
                revalidation=self._revalidation(uc_id, None),
                live=snapshot.live,
                source=snapshot.source,
                note=(
                    None
                    if snapshot.live
                    else (
                        "Read from this process's in-memory store because no tier table is "
                        "configured. Correct for this process and invisible to every other "
                        "one; it does not survive a restart."
                    )
                ),
            )

        computed = compute_tier(record.factor_scores)
        return UseCaseTierResponse(
            use_case_id=uc_id,
            recorded=record,
            recorded_tier=record.tier,
            approved=True,
            computed=computed,
            computed_tier=computed.tier,
            delta=self._delta(record, computed),
            revalidation=self._revalidation(uc_id, record.tier),
            live=snapshot.live,
            source=snapshot.source,
            note=(
                None
                if snapshot.live
                else (
                    "Read from this process's in-memory store because no tier table is "
                    "configured. A tier record held only in memory is not durable evidence."
                )
            ),
        )

    def _revalidation(self, uc_id: str, recorded_tier: Optional[RiskTier]) -> RevalidationDue:
        """When this use case is next due for revalidation, per its tier's cadence.

        ONLY THE RECORDED TIER SETS A CADENCE. A computed tier is arithmetic over the
        registry's factor scores, and every use case in this estate carries defaults - so a
        computed cadence would invent a review obligation from a form nobody filled in. Same
        refusal the effective-approver resolution makes, for the same reason.
        """
        cadence = cadence_for(recorded_tier) if recorded_tier is not None else None

        if self.lifecycle is None:
            return revalidation_due(
                cadence,
                None,
                history_unreadable_reason=(
                    "No lifecycle service is wired into this tiering engine, so when this "
                    "use case was last confirmed fit could not be read and no due date can "
                    "be stated. This is not 'up to date'."
                ),
            )
        try:
            records, _unparseable, source = self.lifecycle.all_lifecycles()
        except Exception:  # noqa: BLE001 - any failure is the same unknown
            logger.warning("lifecycle read failed for revalidation cadence", exc_info=True)
            records, source = {}, "unavailable"
        if source == "unavailable":
            return revalidation_due(
                cadence,
                None,
                history_unreadable_reason=(
                    "The lifecycle store could not be read, so when this use case was last "
                    "confirmed fit is UNKNOWN and no revalidation due date can be computed. "
                    "Reported as unknown rather than current: an unreadable history must "
                    "not publish a portfolio as up to date."
                ),
            )

        lifecycle = records.get(uc_id) if isinstance(records, dict) else None
        anchored_at, anchor_stage = revalidation_anchor(
            getattr(lifecycle, "history", None) or []
        )
        return revalidation_due(
            cadence, anchored_at, anchor_stage=anchor_stage
        )

    @staticmethod
    def _delta(record: UseCaseTierRecord, computed: ComputedTier) -> TierDelta:
        """Compare what was signed against what today's methodology computes.

        Three outcomes, each a different action for the reader:

          * they agree and the factor set is unchanged - nothing to do.
          * they agree but the factor set has MOVED - the record is still evidence of what
            was signed, and is no longer evidence about the current methodology. It needs
            re-signing even though the number happens to match.
          * they disagree - say by how much and in which direction, because a recorded tier
            BELOW the computed one is an under-controlled use case and the opposite is merely
            conservative.
        """
        drifted = record.factor_set_fingerprint != FACTOR_SET_FINGERPRINT
        agree = record.tier == computed.tier
        if agree and not drifted:
            reason = (
                "The recorded tier and the recomputed tier agree, under the same factor set "
                "the record was signed under."
            )
        elif agree and drifted:
            reason = (
                "The tiers agree, but the FACTOR SET has changed since this record was "
                "signed (recorded under "
                f"{record.factor_set_fingerprint!r}, current is "
                f"{FACTOR_SET_FINGERPRINT!r}). The agreement is a coincidence of numbers, not "
                "evidence that the signature covers today's methodology - the scores were "
                "given against different factors or different anchors. Re-sign it."
            )
        elif record.tier is None or computed.tier is None:
            reason = (
                "One side has no tier at all "
                f"(recorded={record.tier!r}, computed={computed.tier!r}), so they cannot be "
                "compared as higher or lower. A record with no tier was signed with nothing "
                "scored; a computed tier of null means the stored scores are all unscored."
            )
        else:
            direction = "BELOW" if record.tier < computed.tier else "above"
            reason = (
                f"The recorded tier ({record.tier_label}) is {direction} the tier today's "
                f"methodology computes from the same ten scores ({computed.tier_label}). "
                + (
                    "The factor set has also changed since signing, which is the likely "
                    "cause. "
                    if drifted
                    else "The factor set is unchanged, so the rules themselves moved. "
                )
                + (
                    "A recorded tier below the computed one means the use case is running "
                    "under a lighter control set than the methodology now calls for."
                    if record.tier < computed.tier
                    else "A recorded tier above the computed one is conservative rather than "
                    "unsafe, but it is still a disagreement somebody should resolve."
                )
            )
        return TierDelta(
            agree=agree,
            recorded_tier=record.tier,
            computed_tier=computed.tier,
            factor_set_changed_since_signing=drifted,
            reason=reason,
        )

    def _invalid_id_response(self, use_case_id: object) -> UseCaseTierResponse:
        """A malformed anchor is answered without a lookup, and says so.

        Reported as `live=False, source="invalid-id"` rather than as "no tier": no lookup was
        attempted, so this is not a statement about whether the use case has been tiered.
        """
        return UseCaseTierResponse(
            use_case_id=str(use_case_id),
            recorded=None,
            recorded_tier=None,
            approved=False,
            computed=compute_tier({}),
            computed_tier=None,
            delta=TierDelta(
                agree=None,
                reason=(
                    f"{str(use_case_id)!r} is not a use-case anchor, so no tier was looked up."
                ),
            ),
            revalidation=revalidation_due(
                None,
                None,
                history_unreadable_reason=(
                    f"{str(use_case_id)!r} is not a use-case anchor, so no lifecycle history "
                    "was read and no revalidation due date was computed."
                ),
            ),
            live=False,
            source="invalid-id",
            note=(
                f"{str(use_case_id)!r} is not a use-case anchor. An anchor is 'uc-' followed "
                "by exactly 10 lowercase hex characters. No lookup was attempted, so this is "
                "not a statement about whether the use case exists or has been tiered."
            ),
        )

    # ── the write ───────────────────────────────────────────────────────────

    def record_tier(
        self, use_case_id: str, req: TierAssignmentRequest
    ) -> UseCaseTierResponse:
        """Record a tier assignment. The SERVER derives the tier and stamps the date.

        Four things are deliberately not taken from the request:

          * THE TIER. Derived by `compute_tier` from the ten factor scores, here and nowhere
            else. The request model has no tier field and refuses a body carrying one, so
            this is shut at both ends: a caller who could name the tier would be naming the
            approver, the control set and the revalidation cadence with it.
          * THE DATE. `datetime.utcnow()` at the moment of the write. A caller-supplied date
            on an evidence artifact is a caller-supplied audit trail.
          * `determined_by` / `provisional` / `unscored_factors`. All read off the derive, so
            a record cannot claim it was decided by a rule that did not decide it.
          * THE FACTOR-SET FINGERPRINT. Stamped from the current factor set, so a later read
            can tell whether the methodology has moved since the signature.

        A record is written for a partially-scored assessment rather than refused, and that
        is a considered trade: refusing would push an assessor towards filling the gaps with
        a plausible number, which is exactly the failure mode this module exists to prevent.
        The record is marked `provisional` with the missing factors NAMED, and the derived
        tier is a floor.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            raise ValueError(
                f"{str(use_case_id)!r} is not a use-case anchor ('uc-' + 10 lowercase hex). "
                "No tier was recorded."
            )

        # DERIVED HERE. `compute_tier` normalises the score map to all ten keys, so the
        # record carries every factor id with null for the unscored ones - the shape the
        # evidence requirement asks for ("its ten factor scores").
        computed = compute_tier(req.factor_scores)
        scores = {fid: req.factor_scores.get(fid) for fid in FACTOR_IDS}

        record = UseCaseTierRecord(
            use_case_id=uc_id,
            tier=computed.tier,
            tier_label=computed.tier_label,
            factor_scores=scores,
            approver=req.approver,
            # Stamped by the server, never by the caller.
            recorded_at=datetime.utcnow(),
            # `audit_actor` resolves to the literal "unknown" when there is no verified
            # principal, and the route only overrides the body's actor with a REAL identity -
            # "unknown" is truthy, so a naive `if actor` would have overwritten a usable
            # dev-auth actor with the placeholder. This fallback is the last resort, and it is
            # recorded rather than refused: a tier assignment with no attributable submitter
            # is still evidence of an approval, because `approver` is separate and required.
            recorded_by=req.actor or "unknown",
            rationale=req.rationale,
            determined_by=computed.determined_by,
            provisional=computed.provisional,
            unscored_factors=list(computed.unscored_factors),
            factor_set_fingerprint=FACTOR_SET_FINGERPRINT,
            factor_set_status=FACTOR_SET_STATUS,
        )

        table = self._get_table()
        stored = False
        if table is not None:
            try:
                table.put_item(Item=self._to_item(record))
                stored = True
                self._table_ok = True
            except ClientError:
                logger.warning("use-case tier write failed uc=%s", uc_id, exc_info=True)
                self._table_ok = False
        if not stored:
            self._mem[uc_id] = record

        invalidate(self._cache_key("all"))

        notes = []
        if not stored:
            notes.append(
                "THIS TIER RECORD WAS NOT PERSISTED. "
                + (
                    "The tier table did not accept the write, so the record exists in this "
                    "process only: it will be lost on restart, no other process can see it, "
                    "and it is NOT durable evidence of an approval. Re-record it once the "
                    "store is reachable."
                    if self.table_name
                    else "No tier table is configured, so this process's in-memory store is "
                    "the intended store here. Correct for this process, invisible to every "
                    "other one, and not durable evidence."
                )
            )
        if computed.provisional:
            notes.append(
                f"PROVISIONAL TIER: {len(computed.unscored_factors)} of {len(FACTOR_IDS)} "
                f"factors are unscored ({', '.join(computed.unscored_factors)}). Because the "
                "rule is a max over the factor scores, the recorded tier is a FLOOR - scoring "
                "the missing factors can only raise it."
            )
        notes.append(
            "The tier was DERIVED from the factor scores by the methodology and the date was "
            "stamped by the server. Neither was taken from the request. The factor set is "
            f"{FACTOR_SET_STATUS} - see `methodology` on this response."
        )

        return UseCaseTierResponse(
            use_case_id=uc_id,
            recorded=record,
            recorded_tier=record.tier,
            approved=True,
            computed=computed,
            computed_tier=computed.tier,
            delta=self._delta(record, computed),
            # Recomputed on the WRITE response too, so a tier assignment immediately shows
            # the due date it just created. A write that returned a stale or absent cadence
            # would make the operator reload to see the consequence of their own action.
            revalidation=self._revalidation(uc_id, record.tier),
            live=stored,
            source="dynamodb" if stored else "memory",
            note=" ".join(notes),
        )

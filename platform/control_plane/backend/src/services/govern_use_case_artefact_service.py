"""The Govern-owned per-use-case ARTEFACT store.

WHAT THIS SERVICE IS FOR
------------------------
`models/govern_use_case_artefacts.py` holds the vocabulary - the four kinds, the evidence
ladder, the record shape, the digest claim, the supersession rule. All of that is pure and
testable with no AWS. This service does the three things that need a store:

  * READ every artefact recorded for a use case, as four signals (one per kind) a gate can
    judge, with the supersession chain behind each.
  * WRITE one artefact record, APPEND-ONLY: the server stamps the date, generates the id,
    derives the evidence strength and the digest, and resolves which record this one
    supersedes. A caller names none of those.
  * Publish the taxonomy, so no UI restates the four kinds or the disclaimers.

WHICH TABLE, AND WHY NOT A NEW ONE
----------------------------------
The existing Govern operations table, under its own partition key `PK_USE_CASE_ARTEFACT`.
The convention is already established there - `pk` is the entity type (`INCIDENT`, `SLA`,
`CHANGE`, `USECASE_LIFECYCLE`, `USECASE_TIER`, ...) and `sk` is the row id - and
`GovernUseCaseLifecycleService.PK_USE_CASE_LIFECYCLE` plus
`GovernUseCaseTieringService.PK_USE_CASE_TIER` are the two direct precedents, including the
reasoning for why a dedicated table is NOT provisioned: the live `fsi-control-plane-*` tables
are declared inline with pk/sk and no indexes, while the richer dynamodb module that carries
the scope GSIs is instantiated under a name prefix the backend does not read. A new table
therefore means a Terraform change and a deploy before a single row can be written, and
provisioning it in that module would produce a table the backend cannot see.

If this ever needs its own table, add a `GOVERN_USE_CASE_ARTEFACT_TABLE_NAME` setting
defaulting to the operations table name and thread it through `__init__`; every read and
write here goes through `self.table_name`, so that is the only change required.

THE SORT KEY CARRIES THREE SEGMENTS AND THAT IS NOT DECORATION
--------------------------------------------------------------
`sk` is `<uc-id>#<kind>#<artefact_id>`. The lifecycle and tier stores both use the bare
`uc-id`, because each holds exactly ONE row per use case and a write REPLACES it. This store
is append-only and holds many rows per use case, so the id has to be in the key or a second
recording would overwrite the first - which is precisely the supersession-by-deletion this
module refuses. The uc-id and kind lead so a future `begins_with` Query can fetch one use
case, or one use case's one kind, without scanning the partition.

AN ABSENT RECORD IS NOT A FAILED CONTROL
----------------------------------------
The same three-state discipline, and the reason is the gate mapping. A use case with no
threat-model record has not recorded one, and `absent` is the honest answer:

  * a current record exists                 -> `recorded`, verdict met
  * the store answered, no record           -> `absent`, a MEASURED absence, verdict unmet
  * the store could not be read             -> `unknown`, verdict UNMEASURABLE
  * the anchor was malformed                -> `unknown`, with no lookup attempted

The third case is the one that must not collapse into the second. `absent` is a control
finding somebody has to close; `unknown` is an outage. Reporting an outage as a missing
threat model manufactures a governance failure out of a DynamoDB error, and it is
indistinguishable from the real thing by inspection.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from botocore.exceptions import ClientError

from core import aws_clients
from core.ttl_cache import get_or_load, invalidate
from core.use_case_scope import normalize_uc_id, scope_item_attrs
from models.govern_use_case_artefacts import (
    ARTEFACT_KIND_SPECS,
    ARTEFACT_KIND_SPECS_BY_KIND,
    ARTEFACT_KINDS,
    CONTENT_DIGEST_CLAIM,
    EVIDENCE_STRENGTH_ORDER,
    STRENGTH_OF_REFERENCE,
    ArtefactKind,
    ArtefactRecord,
    ArtefactRecordRequest,
    ArtefactSignal,
    ArtefactStoreSnapshot,
    ArtefactTaxonomyResponse,
    ArtefactVerdict,
    EvidenceStrength,
    ReferenceKind,
    UseCaseArtefactsResponse,
    content_digest,
    new_artefact_id,
)

logger = logging.getLogger(__name__)

# Short, and for the reason the lifecycle and tier stores' TTLs are short: this store is
# written through the UI, and an artefact that has just been recorded must appear on the next
# read rather than a minute later. The write invalidates the key anyway; the TTL only bounds
# how stale a read can be when ANOTHER process did the writing.
_TTL_ARTEFACTS = 30

#: The three rungs as published data. Built from the enum order plus the kind map, so a new
#: reference kind or a new rung cannot appear in one and be missing from the other.
_LADDER_MEANING: Dict[EvidenceStrength, Tuple[str, str]] = {
    EvidenceStrength.ASSERTED: (
        "Somebody recorded that the artefact exists and named it. There is no locator, so "
        "AVA holds a claim and nothing else.",
        "That the artefact exists. Nobody outside the person who typed this can check it "
        "from the record alone.",
    ),
    EvidenceStrength.REFERENCED: (
        "A machine-resolvable locator was recorded - a URL or an S3 URI. Somebody else can "
        "go and look.",
        "That anything is there. AVA HAS NOT RESOLVED THE LOCATOR: the link can 404, the "
        "key can be absent, the page can be a stub. A locator's existence is not the "
        "object's existence.",
    ),
    EvidenceStrength.HELD: (
        "The artefact's text is in this store, with a SHA-256 over it that any reader can "
        "recompute from the same response.",
        "That the text is adequate, current, or that it is what it says it is. The digest "
        "is not tamper-evidence - it travels in the same unsigned record as the content.",
    ),
}

#: The supersession rule, published on the taxonomy so a UI cannot restate it loosely.
_SUPERSESSION_RULE = (
    "APPEND-ONLY. Recording an artefact of a kind that already has one creates a NEW record "
    "that supersedes the previous one; nothing is edited and nothing is deleted, so the "
    "superseded record keeps its own author, date and digest. A gate reads the CURRENT "
    "record alone - a superseded record is evidence that an artefact existed at a point in "
    "time, not that one exists for the system as it is now. Re-recording therefore cannot "
    "make a met requirement unmet: once a kind has any record there is always a current one. "
    "There is no retraction path, deliberately - walking a governance verdict backwards with "
    "no audit of why is worse than a visible mistake, and the correct response to a wrong "
    "artefact is to record a right one, which leaves both in the chain."
)


def _a(phrase: str) -> str:
    """`"a threat model"` / `"an architecture document"`.

    Exists because the first draft interpolated a bare "a " in front of a kind label and
    drove the surface, which produced "nobody has recorded a architecture document" in a
    field an operator reads. A vowel check is crude - it is wrong for "a one-off" and "an
    hour" - and it is correct for all four labels this store has, which are the only strings
    it is ever applied to. Stated rather than left as a lurking generality.
    """
    return ("an " if phrase[:1].lower() in "aeiou" else "a ") + phrase


class GovernUseCaseArtefactService:
    """Reads and writes the per-use-case governance artefact records."""

    PK_USE_CASE_ARTEFACT = "USECASE_ARTEFACT"

    def __init__(self, table_name: str, region: str = "us-east-1") -> None:
        self.table_name = table_name
        self.region = region
        self._dynamodb = None
        self._table = None
        # In-memory fallback, mirroring the lifecycle, tier and operations services. Keyed by
        # `artefact_id` rather than by use case, because this store is APPEND-ONLY: two
        # records for one use case and kind are two rows, so a per-use-case dict would make a
        # fallback write overwrite the record it was meant to supersede.
        self._mem: Dict[str, ArtefactRecord] = {}
        # Set False by a failed table call so a response can say live=False rather than
        # reporting an unread store as a use case with no artefacts.
        self._table_ok: Optional[bool] = None

    # ── table access ────────────────────────────────────────────────────────

    def _get_table(self):
        """The boto3 Table, built lazily.

        `_table` is the attribute the tests patch, and it is the attribute this method
        actually consults - which is the point. The standing failure in this repo is a test
        that patches a GUESSED accessor name (`_ddb`, `_dynamo`), silently patches nothing,
        and reaches a live table; `tests/conftest.py` blocks the traffic, but only after the
        test has already stopped testing what it thinks it is.
        """
        if self._table is None and self.table_name:
            if self._dynamodb is None:
                self._dynamodb = aws_clients.resource("dynamodb", self.region)
            self._table = self._dynamodb.Table(self.table_name)
        return self._table

    def _cache_key(self, suffix: str) -> str:
        return f"govern:ucartefact:{suffix}:{self.table_name}"

    # ── serialisation ───────────────────────────────────────────────────────

    @classmethod
    def sort_key(cls, record: ArtefactRecord) -> str:
        """`<uc-id>#<kind>#<artefact_id>`. One definition, used by the write and the tests.

        Three segments because this store is APPEND-ONLY - see the module docstring. The
        uc-id and kind lead so a future `begins_with` Query can narrow to one use case, or
        one use case's one kind, without reading the whole partition.
        """
        return f"{record.use_case_id}#{record.kind.value}#{record.artefact_id}"

    def _to_item(self, record: ArtefactRecord) -> Dict[str, Any]:
        """The whole record as JSON in `data`, plus promoted attributes.

        The promoted attributes are WRITE-ONLY, exactly as in the lifecycle, tier,
        operations and prioritization services: `_from_item` rehydrates from `data` alone, so
        a promoted copy can never become a second, divergent source of truth. They exist so a
        future server-side filter ("every use case with no threat model") has something to
        filter on without parsing JSON.

        `content` IS NOT PROMOTED, and that is deliberate rather than an omission. Inline
        artefact text is up to 60k characters; a promoted copy would double the item size for
        a filter nobody would ever run over a document body. It lives in `data` only.

        THE SCOPE ATTRIBUTE COMES FROM `core.use_case_scope.scope_item_attrs`, NOT FROM A
        LITERAL HERE, and that is the one place this store deviates from the lifecycle and
        tier stores beside it. Those two promote a bare `use_case_id`, which predates the
        shared helper; `scope_item_attrs` emits `scope_use_case_id` - the attribute name the
        `scope-use-case-index` GSI is keyed on, and the name `Incident`, `Change`, `SLATarget`
        and the approvals and conditions stores all write. Using it buys two properties the
        literal cannot:

          * ONE definition of the sparse-write rule. The helper's docstring records that four
            copies of it already existed and that `{"scope_use_case_id": None}` serialises as
            a DynamoDB NULL - a STORED VALUE, which makes an unattributed record look like a
            record attributed to nothing in particular. Worse, once a GSI is keyed on the
            attribute, a NULL or empty key value makes DynamoDB reject the ENTIRE PutItem, so
            a plain create becomes a 500 the day the index lands.
          * The same attribute name as every other scoped store, so one GSI serves all of
            them rather than this one needing its own.

        The helper is SPARSE and returns `{}` for a value that does not normalize. That
        cannot happen here - the anchor is validated and required on the record - and if it
        ever did, the item would simply carry no promoted scope attribute while `sk` and
        `data` still hold the id. `_from_item` reads `data` alone, so the read is unaffected
        either way.
        """
        return {
            "pk": self.PK_USE_CASE_ARTEFACT,
            "sk": self.sort_key(record),
            **scope_item_attrs(record.use_case_id),
            "kind": record.kind.value,
            "artefact_id": record.artefact_id,
            "evidence_strength": record.evidence_strength.value,
            "recorded_at": record.recorded_at.isoformat(),
            "data": json.dumps(record.model_dump(mode="json")),
        }

    @staticmethod
    def _from_item(item: Dict[str, Any]) -> Optional[ArtefactRecord]:
        """Rehydrate from `data`. Returns None on a row this code cannot parse.

        None rather than raising: one malformed row must not take out the whole artefact
        read. The caller counts what it could not parse and publishes that count, so a
        corrupt row is visible as a gap rather than as an outage - and for an evidence store
        an unparseable record is itself a finding worth surfacing.
        """
        raw = item.get("data")
        if not raw:
            return None
        try:
            return ArtefactRecord(**json.loads(raw))
        except Exception:  # noqa: BLE001 - any parse/validation failure is the same gap
            logger.warning(
                "unparseable use-case artefact row sk=%s", item.get("sk"), exc_info=True
            )
            return None

    # ── reads ───────────────────────────────────────────────────────────────

    @staticmethod
    def _group(records: List[ArtefactRecord]) -> Dict[str, List[ArtefactRecord]]:
        """Group into `(uc, kind) -> chain`, NEWEST FIRST.

        Sorted by `(recorded_at, artefact_id)` descending, and the tiebreak is load-bearing
        rather than tidiness: two records written inside the same `utcnow()` tick would
        otherwise sort by whatever order the Query returned them in, so "which record is
        current" would differ between two reads of the same store. The id is the stable
        second key, which makes the answer deterministic even though it is arbitrary between
        the two - and a deterministic arbitrary answer is what stops a gate verdict flapping.
        """
        chains: Dict[str, List[ArtefactRecord]] = {}
        for record in records:
            key = ArtefactStoreSnapshot.chain_key(str(record.use_case_id), record.kind)
            chains.setdefault(key, []).append(record)
        for chain in chains.values():
            chain.sort(key=lambda r: (r.recorded_at, r.artefact_id), reverse=True)
        return chains

    def _load_all(self) -> ArtefactStoreSnapshot:
        """Every artefact row on the partition, as a snapshot carrying its own `live`.

        A Query on the partition, not a Scan: `pk` is the partition key, so every artefact
        row is one Query away. The Plan-side services all Scan because their rows are spread
        across partitions; this one does not have to and should not.

        `source` is TRI-STATE and load-bearing - see `ArtefactStoreSnapshot` for why a
        boolean cannot carry it.

        THE MERGE RULE IS A UNION, NOT A REPLACE, AND THAT IS A REAL DIFFERENCE FROM THE
        LIFECYCLE AND TIER STORES. Those two hold one row per use case and merge by recency,
        because a fallback row is a failed overwrite of a stored row for the SAME key. This
        store is append-only, so a fallback row is a row that is simply MISSING from DynamoDB
        - there is nothing it was trying to overwrite. Merging by recency per use case would
        therefore DELETE records: a fallback threat-model record and a stored architecture
        record for one use case are both real, and picking the newer would drop one.

        The property both rules exist to preserve is identical and is preserved here: a
        failed durable write stays visible to the process that made it, so the very next read
        in the same process cannot contradict the response the write just returned. That was
        the defect the lifecycle service records at length, and it is the reason a per-id
        union is correct here rather than lazy.

        An id present on BOTH sides takes the newer `recorded_at`, which is a retry landing
        twice; `>=` would churn the object for no gain, so the stored copy wins a tie.
        """
        table = self._get_table()
        if table is None:
            return ArtefactStoreSnapshot(
                records=self._group(list(self._mem.values())),
                unparseable=0,
                source="memory",
                live=False,
            )

        stored: Dict[str, ArtefactRecord] = {}
        unparseable = 0
        try:
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": "pk = :pk",
                "ExpressionAttributeValues": {":pk": self.PK_USE_CASE_ARTEFACT},
            }
            while True:
                resp = table.query(**kwargs)
                for item in resp.get("Items", []):
                    record = self._from_item(item)
                    if record is None:
                        unparseable += 1
                        continue
                    stored[record.artefact_id] = record
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            self._table_ok = True

            merged = dict(stored)
            for artefact_id, mem_row in self._mem.items():
                existing = merged.get(artefact_id)
                if existing is None or mem_row.recorded_at > existing.recorded_at:
                    merged[artefact_id] = mem_row
            return ArtefactStoreSnapshot(
                records=self._group(list(merged.values())),
                unparseable=unparseable,
                source="dynamodb",
                live=True,
            )
        except ClientError:
            logger.warning("use-case artefact query failed", exc_info=True)
            self._table_ok = False
            return ArtefactStoreSnapshot(
                records=self._group(list(self._mem.values())),
                unparseable=unparseable,
                source="unavailable",
                live=False,
            )

    def all_artefacts(self) -> ArtefactStoreSnapshot:
        """Cached `_load_all`. Cached ONLY when the table answered.

        `should_cache=lambda r: r.live` is the honesty hook, and `ArtefactStoreSnapshot.live`
        is True only for `source="dynamodb"`. So an `unavailable` result is returned to this
        caller but never stored - one transient DynamoDB failure cannot pin the whole surface
        to "unreadable" for a TTL window - and a `memory` result is not stored either,
        because the dict IS the store and caching a snapshot of it would serve a stale copy
        of something already in this process.
        """
        snapshot, _cached_at = get_or_load(
            self._cache_key("all"),
            _TTL_ARTEFACTS,
            self._load_all,
            should_cache=lambda r: r.live,
        )
        return snapshot

    # ── the taxonomy ────────────────────────────────────────────────────────

    def get_taxonomy(self) -> ArtefactTaxonomyResponse:
        """The four kinds, the evidence ladder, the digest claim, the supersession rule.

        Pure - no store, no AWS - so `live` is True and `source` is "static", the same
        property `GET /stages` and `GET /tiering/methodology` publish. That says the READ
        happened; it is NOT a claim that any artefact exists anywhere, and the note says so
        because "live" beside a list of governance artefact kinds is exactly the sort of
        badge a reader can take as a statement about their estate.
        """
        return ArtefactTaxonomyResponse(
            kinds=list(ARTEFACT_KIND_SPECS),
            kind_count=len(ARTEFACT_KINDS),
            evidence_ladder=[
                {
                    "strength": strength.value,
                    "means": _LADDER_MEANING[strength][0],
                    "does_not_claim": _LADDER_MEANING[strength][1],
                    "reference_kinds": ", ".join(
                        sorted(
                            rk.value
                            for rk, s in STRENGTH_OF_REFERENCE.items()
                            if s is strength
                        )
                    ),
                }
                for strength in EVIDENCE_STRENGTH_ORDER
            ],
            content_digest_claim=CONTENT_DIGEST_CLAIM,
            supersession_rule=_SUPERSESSION_RULE,
            live=True,
            source="static",
            note=(
                "This describes the PLATFORM and says nothing about any use case. `live` "
                "here means the taxonomy was read, which it always is - it is code. Four "
                "kinds exist because four requirements in the approval-gate table have no "
                "signal without them, named on each kind."
            ),
        )

    # ── the signals a gate judges ───────────────────────────────────────────

    def artefact_signal(
        self, use_case_id: str, kind: ArtefactKind
    ) -> ArtefactSignal:
        """ONE kind's signal for one use case. The narrow gate-facing entry point.

        Costs a full store read (cached, 30s TTL), so a caller wanting more than one kind
        should use `artefact_signals` rather than calling this four times - four calls are
        four cache lookups within a TTL window and four Queries across one, and the four
        could then straddle a write and disagree with each other.

        Returns a signal in EVERY state; it never raises and never returns None. The verdict
        is three-valued (`recorded` / `absent` / `unknown`) precisely so there is nothing a
        caller has to represent with an exception.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return self._invalid_id_signal(use_case_id, kind)
        return self._signal_from(uc_id, kind, self.all_artefacts())

    def artefact_signals(self, use_case_id: str) -> List[ArtefactSignal]:
        """All four kinds' signals for one use case, off ONE store read.

        ALWAYS FOUR, in `ARTEFACT_KINDS` order, whatever the verdicts. A filtered list would
        make "three of four recorded" indistinguishable from "three of three", and an empty
        list reads as "nothing is required of this use case" rather than "nothing has been
        recorded" - the same distinction `UseCaseArtefactsResponse` enforces with its
        accounting identity.

        The four come off ONE snapshot so they cannot straddle a write and disagree.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return [self._invalid_id_signal(use_case_id, k) for k in ARTEFACT_KINDS]
        snapshot = self.all_artefacts()
        return [self._signal_from(uc_id, k, snapshot) for k in ARTEFACT_KINDS]

    def _signal_from(
        self, uc_id: str, kind: ArtefactKind, snapshot: ArtefactStoreSnapshot
    ) -> ArtefactSignal:
        """Build one signal from an already-loaded snapshot.

        THE ORDER OF THE ARMS MATTERS AND THE FIRST ONE IS THE ONE THAT GETS MISSED. A
        `source == "unavailable"` check placed BEFORE the chain lookup discards a fallback
        record this process holds - which is exactly the defect
        `GovernUseCaseTieringService.get_tier` carried until 2026-11-25: its unavailable arm
        was reached on the source alone and threw away the `record` fetched one line above,
        so a POST returned a tier and the immediate GET returned null while the merge had
        been working the whole time. So the chain is read FIRST and the unavailable arm only
        applies when there is nothing to serve.
        """
        chain = snapshot.records.get(ArtefactStoreSnapshot.chain_key(uc_id, kind), [])
        spec = ARTEFACT_KIND_SPECS_BY_KIND[kind]

        if not chain:
            if snapshot.source == "unavailable":
                # UNKNOWN, not absent. A zero-state here would tell an operator that a use
                # case whose threat model they recorded last week has none - a control
                # finding manufactured out of a DynamoDB error.
                return ArtefactSignal(
                    kind=kind,
                    verdict=ArtefactVerdict.UNKNOWN,
                    live=False,
                    source="unavailable",
                    observed=(
                        "The artefact store could not be read, so whether "
                        f"{_a(spec.label.lower())} has been recorded for this use case is "
                        "UNKNOWN."
                    ),
                    claim=(
                        "Nothing. No read completed, so this signal is not a measurement of "
                        "this use case."
                    ),
                    does_not_claim=(
                        f"That no {spec.label.lower()} has been recorded. An unreadable "
                        "store and an empty one are different facts, and this is the first "
                        f"one - {spec.gate_requirement_id} must read this as UNMEASURABLE, "
                        "never as unmet."
                    ),
                    note=(
                        "The artefact store could not be read and this process holds no "
                        "fallback record for this kind, so nothing can be said either way."
                    ),
                )
            return ArtefactSignal(
                kind=kind,
                verdict=ArtefactVerdict.ABSENT,
                live=snapshot.live,
                source=snapshot.source,
                observed=(
                    f"The artefact store was read and holds no {spec.label.lower()} record "
                    "for this use case."
                ),
                claim=(
                    f"That no {spec.label.lower()} has been recorded for this use case in "
                    "AVA. A MEASURED absence."
                ),
                does_not_claim=(
                    f"That no {spec.label.lower()} exists. AVA only knows what has been "
                    "recorded here; an artefact produced and never recorded is invisible to "
                    "this store, so this is a statement about the record and not about the "
                    "work."
                ),
                note=(
                    None
                    if snapshot.live
                    else (
                        "Read from this process's in-memory store because no artefact table "
                        "is configured. Correct for this process and invisible to every "
                        "other one; it does not survive a restart."
                    )
                ),
            )

        current, *superseded = chain
        held = current.reference_kind is ReferenceKind.INLINE_TEXT
        where = (
            "its text is held in this store"
            if held
            else f"it points at {current.reference_kind.value} {current.reference!r}"
        )
        return ArtefactSignal(
            kind=kind,
            verdict=ArtefactVerdict.RECORDED,
            current=current,
            superseded=list(superseded),
            superseded_count=len(superseded),
            evidence_strength=current.evidence_strength,
            age_days=current.age_days,
            # `live` IS ABOUT THE READ. An `unavailable` source with a fallback record is
            # serving something REAL that is NOT DURABLE, so the verdict stands and `live` is
            # False with the note saying which of those two things is true.
            live=snapshot.live,
            source="memory" if snapshot.source == "unavailable" else snapshot.source,
            observed=(
                f"{spec.label} {current.title!r} recorded {current.recorded_at.date()} by "
                f"{current.recorded_by}, authored by {current.author}; "
                f"{current.evidence_strength.value} evidence ({where})."
                + (
                    f" {len(superseded)} earlier record(s) superseded."
                    if superseded
                    else ""
                )
            ),
            claim=spec.what_a_record_proves,
            does_not_claim=spec.what_a_record_does_not_prove,
            note=(
                None
                if snapshot.source == "dynamodb"
                else (
                    "The artefact store could not be read, so this record comes from this "
                    "process's in-memory fallback - written here because a durable write "
                    "failed. It is REAL (somebody recorded it) and NOT DURABLE: it is "
                    "invisible to every other process and does not survive a restart, so it "
                    "is not evidence. Re-record it once the store is reachable."
                    if snapshot.source == "unavailable"
                    else "Read from this process's in-memory store because no artefact "
                    "table is configured. A record held only in memory is not durable "
                    "evidence."
                )
            ),
        )

    @staticmethod
    def _invalid_id_signal(use_case_id: object, kind: ArtefactKind) -> ArtefactSignal:
        """A malformed anchor is answered without a lookup, and says so.

        `unknown` rather than `absent`, and `source="invalid-id"` rather than any store
        value: no lookup was attempted, so this is not a statement about whether the use case
        has recorded anything. The same shape `GET /{id}/lifecycle` and `GET /{id}/tier` use.
        """
        spec = ARTEFACT_KIND_SPECS_BY_KIND[kind]
        return ArtefactSignal(
            kind=kind,
            verdict=ArtefactVerdict.UNKNOWN,
            live=False,
            source="invalid-id",
            observed=(
                f"{str(use_case_id)!r} is not a use-case anchor, so no artefact lookup was "
                "attempted."
            ),
            claim="Nothing. No lookup was attempted.",
            does_not_claim=(
                f"That no {spec.label.lower()} has been recorded, and not that the use case "
                "does not exist. Neither question was asked."
            ),
            note=(
                f"{str(use_case_id)!r} is not a use-case anchor. An anchor is 'uc-' "
                "followed by exactly 10 lowercase hex characters."
            ),
        )

    # ── one use case's whole artefact picture ───────────────────────────────

    def get_artefacts(self, use_case_id: str) -> UseCaseArtefactsResponse:
        """All four signals plus the counts that partition them.

        `recorded + absent + unknown == kind_count` is an accounting identity, not three
        independent tallies: the counts are derived from the same `signals` list the response
        carries, so a kind cannot be dropped from the list and from a count together without
        the sum breaking. A gate asserts the identity.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            signals = [self._invalid_id_signal(use_case_id, k) for k in ARTEFACT_KINDS]
            return self._respond(
                str(use_case_id),
                signals,
                unparseable=0,
                live=False,
                source="invalid-id",
                note=(
                    f"{str(use_case_id)!r} is not a use-case anchor. An anchor is 'uc-' "
                    "followed by exactly 10 lowercase hex characters. No lookup was "
                    "attempted, so this is not a statement about whether the use case "
                    "exists or has recorded any artefact."
                ),
            )

        snapshot = self.all_artefacts()
        signals = [self._signal_from(uc_id, k, snapshot) for k in ARTEFACT_KINDS]
        return self._respond(
            uc_id,
            signals,
            unparseable=snapshot.unparseable,
            live=snapshot.live,
            source=snapshot.source,
            note=self._store_note(snapshot),
        )

    @staticmethod
    def _store_note(snapshot: ArtefactStoreSnapshot) -> Optional[str]:
        if snapshot.source == "dynamodb":
            return (
                f"{snapshot.unparseable} stored row(s) could not be parsed and are counted "
                "rather than hidden; an unparseable evidence record is itself a finding."
                if snapshot.unparseable
                else None
            )
        if snapshot.source == "unavailable":
            return (
                "The artefact store could not be read. Any record shown comes from this "
                "process's in-memory fallback and is NOT durable; any kind with no record "
                "is reported UNKNOWN rather than absent, because an unreadable store and an "
                "empty one are different facts."
            )
        return (
            "Read from this process's in-memory store because no artefact table is "
            "configured. Correct for this process and invisible to every other one; it does "
            "not survive a restart, so nothing here is durable evidence."
        )

    @staticmethod
    def _respond(
        use_case_id: str,
        signals: List[ArtefactSignal],
        *,
        unparseable: int,
        live: bool,
        source: str,
        note: Optional[str],
    ) -> UseCaseArtefactsResponse:
        """Assemble the response, deriving the three counts from `signals` themselves.

        DERIVED, never passed in. Counting independently of the list is how a surface ends up
        reporting four signals and a total of three; the identity test that asserts
        `recorded + absent + unknown == kind_count` only means something because both sides
        come from one place.
        """
        by_verdict = {v: 0 for v in ArtefactVerdict}
        for signal in signals:
            by_verdict[signal.verdict] += 1
        return UseCaseArtefactsResponse(
            use_case_id=use_case_id,
            signals=signals,
            kind_count=len(ARTEFACT_KINDS),
            recorded=by_verdict[ArtefactVerdict.RECORDED],
            absent=by_verdict[ArtefactVerdict.ABSENT],
            unknown=by_verdict[ArtefactVerdict.UNKNOWN],
            unparseable=unparseable,
            live=live,
            source=source,
            note=note,
        )

    # ── the write ───────────────────────────────────────────────────────────

    def record_artefact(
        self, use_case_id: str, req: ArtefactRecordRequest
    ) -> UseCaseArtefactsResponse:
        """Record one artefact. APPEND-ONLY: nothing is edited and nothing is deleted.

        Six things are deliberately not taken from the request:

          * THE ID. `new_artefact_id()` here and nowhere else. A caller who could choose it
            could name an id that already exists and displace a stored record, which is the
            supersession-by-deletion this module refuses.
          * THE DATE. `datetime.utcnow()` at the moment of the write. A caller-supplied date
            on an evidence record is a caller-supplied audit trail.
          * THE EVIDENCE STRENGTH. Derived from `reference_kind` via
            `STRENGTH_OF_REFERENCE`. A caller who could name it could promote their own
            assertion to HELD and the response would say the store holds a document it has
            never seen.
          * THE DIGEST. Computed over the content actually stored. This is the specific thing
            this repo got wrong once - a `crypto.getRandomValues()` published under the label
            "Integrity Hash (SHA-256)" - so the value and the bytes it covers are produced in
            the same expression and the record's own validator re-checks the pair.
          * `recorded_by`. From `audit_actor` via the route.
          * `supersedes`. Resolved from the store: whichever record of this kind is currently
            newest for this use case. A caller cannot nominate what they are replacing.

        REFUSED ON AN UNREADABLE STORE, which is the one judgement call here and it goes the
        other way from the lifecycle service's. `transition` refuses on `unavailable` because
        it computes a NEW stage from the CURRENT one, so an unread current stage makes the
        history entry's `from_stage` potentially false. This write computes nothing from the
        store except `supersedes`, and getting that wrong is a broken chain pointer rather
        than a false claim - so the write PROCEEDS, with `supersedes` left null and the
        reason stated on the response. Refusing would mean an operator cannot record a threat
        model during a DynamoDB blip, which is worse than a chain that has to be re-derived
        by date (which the read already does: the chain is sorted by `recorded_at`, not by
        following `supersedes`).
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            raise ValueError(
                f"{str(use_case_id)!r} is not a use-case anchor ('uc-' + 10 lowercase hex). "
                "No artefact was recorded."
            )

        snapshot = self.all_artefacts()
        chain = snapshot.records.get(
            ArtefactStoreSnapshot.chain_key(uc_id, req.kind), []
        )
        # NULL WHEN THE STORE COULD NOT BE READ, rather than null-because-first. The two are
        # different facts and the response note says which one applies; a chain pointer
        # invented from an unread store would assert a supersession that may not exist.
        supersedes = (
            chain[0].artefact_id
            if chain and snapshot.source != "unavailable"
            else None
        )

        inline = req.reference_kind is ReferenceKind.INLINE_TEXT
        content = req.content if inline else None
        record = ArtefactRecord(
            artefact_id=new_artefact_id(),
            use_case_id=uc_id,
            kind=req.kind,
            title=req.title,
            reference_kind=req.reference_kind,
            reference=None if inline else req.reference,
            content=content,
            # COMPUTED IN THE SAME EXPRESSION AS THE CONTENT IT COVERS, so the two cannot
            # come from different places. The record's own validator recomputes and compares.
            content_sha256=content_digest(content) if content is not None else None,
            evidence_strength=STRENGTH_OF_REFERENCE[req.reference_kind],
            author=req.author,
            reviewed_by=req.reviewed_by,
            method=req.method,
            # The LENS's own location, carried through on the same route as `method` so the
            # declared standard and where it is published cannot be persisted independently.
            lens_reference=req.lens_reference,
            notes=req.notes,
            # `audit_actor` resolves to the literal "unknown" when there is no verified
            # principal, and the route only overrides the body's actor with a REAL identity -
            # "unknown" is truthy, so a naive `if actor` would have overwritten a usable
            # dev-auth actor with the placeholder. This fallback is the last resort and it is
            # recorded rather than refused: an artefact record with no attributable submitter
            # is still evidence of what was produced, because `author` is separate and
            # required.
            recorded_by=req.actor or "unknown",
            # Stamped by the server, never by the caller.
            recorded_at=datetime.utcnow(),
            supersedes=supersedes,
        )

        table = self._get_table()
        stored = False
        if table is not None:
            try:
                table.put_item(Item=self._to_item(record))
                stored = True
                self._table_ok = True
            except ClientError:
                logger.warning(
                    "use-case artefact write failed uc=%s kind=%s",
                    uc_id,
                    req.kind.value,
                    exc_info=True,
                )
                self._table_ok = False
        if not stored:
            self._mem[record.artefact_id] = record

        invalidate(self._cache_key("all"))

        response = self.get_artefacts(uc_id)
        notes: List[str] = []
        if not stored:
            notes.append(
                "THIS ARTEFACT RECORD WAS NOT PERSISTED. "
                + (
                    "The artefact table did not accept the write, so the record exists in "
                    "this process only: it will be lost on restart, no other process can "
                    "see it, and it is NOT durable evidence. This process CAN see it - the "
                    "read path unions the fallback in by id - so the signal below is real "
                    "and not durable, which are two true things where the old shape of this "
                    "answer would have been one false one. Re-record it once the store is "
                    "reachable."
                    if self.table_name
                    else "No artefact table is configured, so this process's in-memory "
                    "store is the intended store here. Correct for this process, invisible "
                    "to every other one, and not durable evidence."
                )
            )
        if snapshot.source == "unavailable":
            notes.append(
                "The store could not be read before this write, so `supersedes` is null "
                "even if an earlier record of this kind exists. That is a missing chain "
                "pointer and not a claim that this is the first record: the read orders the "
                "chain by `recorded_at` rather than by following `supersedes`, so the "
                "current record is still identified correctly."
            )
        elif supersedes is not None:
            notes.append(
                f"This record SUPERSEDES {supersedes}, which is kept with its own author, "
                "date and digest. Nothing was edited or deleted. A gate reads the current "
                "record alone, so superseding does not accumulate credit - and it cannot "
                "make this requirement unmet, because there is always a current record once "
                "a kind has any."
            )
        notes.append(
            f"The id, the date, the evidence strength ({record.evidence_strength.value}) "
            "and the digest were derived by the server. None was taken from the request. "
            + ARTEFACT_KIND_SPECS_BY_KIND[req.kind].what_a_record_does_not_prove
        )
        if response.note:
            notes.append(response.note)

        # `live` AND `source` BOTH MOVE, together, for the reason `record_tier` sets both:
        # a response that said `source="dynamodb"` beside `live=False` would leave a reader
        # unable to tell which half to believe. A failed durable write is `memory` on both,
        # and the note says whether that is because no table is configured or because a
        # configured one refused the write - two different fixes.
        return response.model_copy(
            update={
                "live": stored and response.live,
                "source": response.source if stored else "memory",
                "note": " ".join(notes),
            }
        )

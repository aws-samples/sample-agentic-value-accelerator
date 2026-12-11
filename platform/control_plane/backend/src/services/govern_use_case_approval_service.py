"""Reads approval decisions BACK by use case: the read half of the REQ-17 / REQ-20 join.

WHY A SERVICE AND NOT A QUERY PARAMETER ON `GET /approval-requests/list`
-----------------------------------------------------------------------
Because the honest answer needs the DENOMINATOR, and a filtered list cannot carry one.
`GET /approval-requests/list` already scans this table and returns everything in it; adding
`?scope_use_case_id=` would return the matching rows and nothing else, so a caller seeing
zero rows could not tell "no decision was taken about this use case" from "decisions were
taken and nobody attributed them". `infrastructure/modules/dynamodb/main.tf` states the
rule this surface inherits:

    "Any count, rate or cost derived from one of these indexes must therefore be labelled
     as a count of attributed rows and must publish the unattributed remainder beside it
     ... Rendering '0 incidents' for an initiative that has sixteen is worse than rendering
     nothing."

So every per-use-case figure this service returns travels with the store-wide attributed /
unattributed / truncated census it is a fraction of.

A SCAN, AND THERE IS NO ALTERNATIVE TODAY
-----------------------------------------
`core/model_decision_store.py` records the measured table shape:
`fsi-control-plane-approval-requests`, keys `[('request_id','HASH')]`, **0 GSIs**. So there
is no index on `scope_use_case_id` and a Scan is the only enumeration available. Naming a
`scope-use-case-index` here would NOT be a slow query - it would be a `ValidationException`
("The table does not have the specified index"), which this service would classify as an
unreadable store, so every approval lookup would report attribution as permanently UNKNOWN
while Terraform reported a healthy index. That is quoted from the same Terraform preamble,
and it is why the filter is local and the Scan is paginated and capped.

THE ROWS THIS DELIBERATELY DOES NOT COUNT
-----------------------------------------
`is_queue_row` is applied, imported from `core.model_decision_store` rather than reproduced,
so this reader's definition of the table's contents cannot drift from the queue's own. The
table holds model-retirement tombstones and model-change-log entries under the same
partition; those are decision-LOG rows, not approval requests, and counting them would mean
a model retirement showed up as an approval decision about a use case.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from botocore.exceptions import ClientError

from core import aws_clients
from core.model_decision_store import (
    DECISION_PROVENANCE_AUTO,
    DECISION_PROVENANCE_RECORDED,
    DECISION_PROVENANCE_UNKNOWN,
    is_queue_row,
    row_decision_provenance,
    row_is_decided,
    row_review_body,
    row_scope_use_case_id,
)
from core.ttl_cache import get_or_load
from core.use_case_scope import normalize_uc_id
from models.govern_use_case_approvals import (
    ApprovalDecisionRecord,
    ApprovalScopeCoverage,
    PolicyEvidenceCensus,
    UseCaseApprovalsResponse,
)

logger = logging.getLogger(__name__)

#: Matches `_TTL_LIFECYCLE` / `_TTL_CONDITIONS`. An approval decision that has just been
#: recorded must become visible to the gate quickly - `approval_requests.py` already carries
#: a whole helper (`_invalidate_model_spine`) written because a 600s cache made a real
#: approval invisible to the loop that enforces it, and the operator concluded the write had
#: failed. 30s, not 600.
_TTL_APPROVALS = 30

#: Scan pages before the read is declared truncated. The table measured ItemCount=0, so this
#: is a ceiling rather than a working limit; it exists because an unbounded Scan on a table
#: that one day holds a million rows is a request that never returns. 20 pages at DynamoDB's
#: 1MB page is ~20MB of rows.
#:
#: TRUNCATION IS PUBLISHED, NOT ABSORBED, and for this signal the direction matters: a short
#: read LOWERS the count of attributed decisions, which a gate would read as "no decision was
#: recorded" - a false UNMET. So `truncated` forces the verdict to None rather than to a
#: smaller number. Same rule `_eval_no_incidents` applies to its own 1000-row cap.
_MAX_SCAN_PAGES = 20

SOURCE_DYNAMODB = "dynamodb"
SOURCE_UNAVAILABLE = "unavailable"
SOURCE_NOT_CONFIGURED = "not-configured"
SOURCE_INVALID_ID = "invalid-id"


def _tally_policy_evidence(item: Dict[str, Any], ev: Dict[str, int]) -> None:
    """Classify ONE queue row under both policy-evidence signals. Mutates `ev` in place.

    EACH SIGNAL PARTITIONS THE ROW EXACTLY ONCE, which is what makes the two identities in
    `PolicyEvidenceCensus` checkable. `fields_store_unreadable` is the one overlay: a row
    counted there is ALSO counted in one of the four field buckets, because "the policy
    store could not be read" qualifies a verdict rather than replacing it.

    THE TRI-STATE IS LOAD-BEARING AND `bool()` WOULD DESTROY IT. `policy_evaluated` is
    `Optional[bool]`: True, False and ABSENT are three different facts, and `if not
    item.get("policy_evaluated")` would merge absent with False - turning every legacy row
    into a WIRING gap it was never measured for. Measured 2026-12-02, that mistake would
    have reported 89 wiring gaps where the honest answer is 89 unmeasured rows. So the test
    is `is True` / `is False` against an explicit sentinel, never truthiness.
    """
    _MISSING = object()

    evaluated = item.get("policy_evaluated", _MISSING)
    governed = item.get("governed", _MISSING)
    if evaluated is _MISSING or evaluated is None:
        ev["fields_absent"] += 1
    elif evaluated is False:
        ev["fields_wiring_gap"] += 1
    elif governed is True:
        ev["fields_governed"] += 1
    else:
        # Evaluated, and `governed` is False or unstated. Unstated-with-evaluated is a
        # malformed row rather than a match, so it counts as a gap: the safe direction is to
        # report a possible gap, never to credit an unproven policy match.
        ev["fields_policy_gap"] += 1
    if item.get("policy_read_ok", _MISSING) is False:
        ev["fields_store_unreadable"] += 1

    # `verdict_snapshot` must be NON-EMPTY to count. Measured 2026-12-02: the 54 rows with
    # no policy carry the KEY with an empty map, so a bare `in item` test would have scored
    # all 89 rows as having a snapshot and reported zero gaps - a presence check on a field
    # that is always present.
    has_id = bool(str(item.get("policy_id") or "").strip())
    snap = item.get("verdict_snapshot")
    has_snap = bool(snap) if isinstance(snap, dict) else bool(str(snap or "").strip())
    if has_id and has_snap:
        ev["evidence_complete"] += 1
    elif has_id or has_snap:
        ev["evidence_partial"] += 1
    else:
        ev["evidence_absent"] += 1
        if str(item.get("status") or "").strip().lower() == "approved":
            ev["approved_without_evidence"] += 1


@dataclass(frozen=True)
class ApprovalScopeRead:
    """One Scan of the approval store, grouped by use case. THE method a gate should call.

    Frozen because it is shared by value between a portfolio sweep and the per-use-case
    responses built from it; a consumer must not be able to mutate the census another
    consumer is about to read.

    `live` is about THE READ, not the rows. `live=True` with an empty `by_use_case` is a
    measured absence - the store was read and nothing is attributed. `live=False` is
    ignorance. A consumer that tests `by_use_case` without testing `live` first reports an
    unreadable table as a clean governance sheet, which is the alarming direction because
    that sheet is the gate's evidence.
    """

    #: uc-id -> the attributed queue rows, newest first.
    by_use_case: Dict[str, List[ApprovalDecisionRecord]] = field(default_factory=dict)
    #: Queue rows carrying NO attribution at all, any status. Makes every zero a floor.
    unattributed_total: int = 0
    #: Of those, the ones carrying a RECORDED approve/deny decision. The sharper floor:
    #: one of these could be the very decision a use case is being graded on.
    unattributed_decided: int = 0
    #: Queue rows read store-wide. The denominator.
    store_total: int = 0
    #: Non-queue rows skipped (retirement tombstones, change-log entries). Counted so the
    #: store total can be reconciled against a raw table count without the two looking
    #: contradictory.
    skipped_non_queue: int = 0
    #: THE POLICY-EVIDENCE CENSUS, counted during the same scan rather than from the rows.
    #: Counts, not rows, for the reason `unattributed_decided` is a count: `by_use_case`
    #: keeps only the ATTRIBUTED rows, so a store-wide question cannot be answered from this
    #: object after the fact. Keeping every unattributed row instead would make a frozen
    #: value object carry the whole table.
    policy_evidence: Dict[str, int] = field(default_factory=dict)
    live: bool = False
    truncated: bool = False
    source: str = SOURCE_UNAVAILABLE
    #: Why the read is not usable. None only when `live` is True and `truncated` is False.
    reason: Optional[str] = None

    @property
    def attributed_total(self) -> int:
        """Queue rows carrying an attribution. Derived, so it cannot disagree."""
        return sum(len(rows) for rows in self.by_use_case.values())

    @property
    def usable(self) -> bool:
        """True when a per-use-case COUNT may be published as a measurement.

        Requires the read to have completed AND reached the end of the table. A truncated
        read is live - something was measured - but every count off it is a floor, so this
        is deliberately stricter than `live`. The two are separate properties because a
        caller that wants to RENDER the rows it got should use `live`, while a caller
        deciding a gate verdict must use this.
        """
        return self.live and not self.truncated


class GovernUseCaseApprovalService:
    """Groups approval-queue rows by the use case they were attributed to."""

    def __init__(self, table_name: str, region: str = "us-east-1") -> None:
        self.table_name = table_name
        self.region = region
        self._dynamodb = None
        self._table = None

    def _get_table(self):
        if self._table is None and self.table_name:
            if self._dynamodb is None:
                self._dynamodb = aws_clients.resource("dynamodb", self.region)
            self._table = self._dynamodb.Table(self.table_name)
        return self._table

    def _cache_key(self) -> str:
        # Keyed on the TABLE, matching every other Govern store. Two services pointed at
        # two tables must not serve each other's decisions.
        return f"govern:ucapprovals:all:{self.table_name}"

    # ── row adaptation ──────────────────────────────────────────────────────

    @staticmethod
    def _last_decision(item: Dict[str, Any]) -> Dict[str, Any]:
        """The entry that produced this row's current status, or `{}`.

        `{}` rather than None so the three `.get` calls at the call site do not each need a
        None guard. The LAST entry, because `_record_decision` appends; see
        `row_decision_provenance` for the same choice and its reason.
        """
        entries = item.get("decisions")
        if not isinstance(entries, list) or not entries:
            return {}
        last = entries[-1]
        return last if isinstance(last, dict) else {}

    @classmethod
    def _to_record(cls, item: Dict[str, Any], uc_id: str) -> Optional[ApprovalDecisionRecord]:
        """Adapt one stored row. None when it cannot be adapted.

        None rather than raising, matching `_from_item` in the conditions and lifecycle
        stores: one malformed row must not take out the whole read. The caller counts what
        it could not adapt - a row silently dropped out of a decision count is a false
        "nobody decided", which is the direction that matters here.

        `str(... or "")` on every text field is not defensive padding. These rows come off a
        Scan of a table written by two modules across several generations, so a value can be
        a DynamoDB Decimal, a None, or absent; coercing here keeps a single odd attribute
        from failing the pydantic construction and dropping a real decision.
        """
        try:
            decision = cls._last_decision(item)
            decided = row_is_decided(item)
            return ApprovalDecisionRecord(
                request_id=str(item.get("request_id") or ""),
                scope_use_case_id=uc_id,
                review_body=row_review_body(item),
                resource_kind=str(item.get("resource_kind") or ""),
                resource_id=str(item.get("resource_id") or ""),
                resource_label=str(item.get("resource_label") or ""),
                action=str(item.get("action") or ""),
                status=str(item.get("status") or "pending"),
                decided=decided,
                # None ONLY when there is no decision entry at all. `ApprovalDecisionRecord`
                # refuses `decided=True` with a None provenance, so a decided row always
                # names one - `unknown` when the row predates the field.
                provenance=row_decision_provenance(item),
                decided_by=(str(decision.get("by")) if decision.get("by") else None),
                decided_at=(str(decision.get("at")) if decision.get("at") else None),
                decision_comment=(
                    str(decision.get("comment")) if decision.get("comment") else None
                ),
                requested_by=str(item.get("requested_by") or ""),
                created_at=str(item.get("created_at") or ""),
                required_role=str(item.get("required_role") or ""),
                policy_id=str(item.get("policy_id") or ""),
                policy_name=str(item.get("policy_name") or ""),
                # Carried through as None when ABSENT rather than coerced to False. The
                # three states are `enqueue_approval`'s own, and its comment states the
                # rule: "an audit trail must not upgrade 'unknown provenance' to 'a policy
                # approved it'". The inverse applies here - False is a claim that the
                # policy store was read and nothing matched.
                governed=cls._tri_bool(item.get("governed")),
                policy_evaluated=cls._tri_bool(item.get("policy_evaluated")),
                policy_read_ok=cls._tri_bool(item.get("policy_read_ok")),
                policy_reason=(
                    str(item.get("policy_reason")) if item.get("policy_reason") else None
                ),
            )
        except Exception:  # noqa: BLE001 - any adaptation failure is the same gap
            logger.warning(
                "unadaptable approval row request_id=%s", item.get("request_id"), exc_info=True
            )
            return None

    @staticmethod
    def _tri_bool(value: Any) -> Optional[bool]:
        """None for an ABSENT field, bool otherwise. Never coerces absence to False.

        An absent `governed` means the row does not carry the field; a stored `False` means
        the policy store was read and no rule matched. Those need different fixes - wire the
        engine vs. write a rule - and `test_approval_queue_records_why.py` exists because
        collapsing them once already cost this repo an unmeasurable governance gap.
        """
        return None if value is None else bool(value)

    # ── the read ────────────────────────────────────────────────────────────

    def _load(self) -> ApprovalScopeRead:
        if not self.table_name:
            return ApprovalScopeRead(
                live=False,
                source=SOURCE_NOT_CONFIGURED,
                reason=(
                    "APPROVAL_REQUESTS_TABLE_NAME is not configured, so no approval "
                    "decision can be read for any use case. Whether a decision was "
                    "recorded is UNKNOWN, not no."
                ),
            )
        table = self._get_table()
        if table is None:
            return ApprovalScopeRead(
                live=False,
                source=SOURCE_NOT_CONFIGURED,
                reason=(
                    "No approval-requests table handle could be built, so no approval "
                    "decision can be read for any use case. Unknown, not no."
                ),
            )

        by_uc: Dict[str, List[ApprovalDecisionRecord]] = {}
        unattributed_total = 0
        unattributed_decided = 0
        store_total = 0
        skipped_non_queue = 0
        unadaptable = 0
        truncated = False
        # Counted over EVERY queue row, attributed or not, because "did a policy decide this
        # approval?" is a store-wide question and an unattributed row is still an approval.
        ev = {k: 0 for k in (
            "fields_governed", "fields_policy_gap", "fields_wiring_gap", "fields_absent",
            "fields_store_unreadable", "evidence_complete", "evidence_absent",
            "evidence_partial", "approved_without_evidence",
        )}
        try:
            kwargs: Dict[str, Any] = {}
            for _page in range(_MAX_SCAN_PAGES):
                resp = table.scan(**kwargs)
                for item in resp.get("Items", []) or []:
                    if not is_queue_row(item):
                        skipped_non_queue += 1
                        continue
                    store_total += 1
                    _tally_policy_evidence(item, ev)
                    uc_id = row_scope_use_case_id(item)
                    if uc_id is None:
                        # SPARSE BY CONTRACT, so absence is the normal unattributed shape -
                        # not "", not NULL. An unattributed row is never handed to the use
                        # case that happened to be asked about: that is a fabricated join,
                        # and it is worse than the zero it replaces because it is
                        # unfalsifiable from the response.
                        unattributed_total += 1
                        if (
                            row_is_decided(item)
                            and row_decision_provenance(item) == DECISION_PROVENANCE_RECORDED
                        ):
                            unattributed_decided += 1
                        continue
                    record = self._to_record(item, uc_id)
                    if record is None:
                        unadaptable += 1
                        continue
                    by_uc.setdefault(uc_id, []).append(record)
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            else:
                # The for-loop exhausted its page budget WITHOUT breaking, i.e. a
                # LastEvaluatedKey is still outstanding. `for/else` rather than a flag
                # because the condition is exactly "the loop never broke".
                truncated = True
        except ClientError as exc:
            code = (
                exc.response.get("Error", {}).get("Code", "")
                if getattr(exc, "response", None)
                else ""
            )
            logger.warning("approval store scan failed", exc_info=True)
            return ApprovalScopeRead(
                live=False,
                source=SOURCE_UNAVAILABLE,
                reason=(
                    f"The approval store could not be read ({code or 'an AWS error'} on "
                    "dynamodb:Scan), so whether an approval decision was recorded for a "
                    "use case is UNKNOWN. An empty result here is the absence of a "
                    "measurement, not the absence of approvals."
                ),
            )

        for rows in by_uc.values():
            # Newest first, deterministic on a tie. `created_at` is an ISO string so a
            # lexical sort is a chronological one; `request_id` breaks ties so two rows
            # created in the same second do not reshuffle between reads.
            rows.sort(key=lambda r: (r.created_at, r.request_id), reverse=True)

        reason = None
        if truncated:
            reason = (
                f"The approval store Scan stopped after {_MAX_SCAN_PAGES} pages with more "
                "rows outstanding, so every count is a FLOOR. A zero for a use case could "
                "be contradicted by the rows that were not read, which would make a gate "
                "verdict of 'no approval decision recorded' false."
            )
        elif unadaptable:
            reason = (
                f"{unadaptable} attributed row(s) could not be adapted and are missing "
                "from the counts below, so an attributed count is a floor. A dropped row "
                "lowers a decision count, which reads as 'nobody decided'."
            )
        return ApprovalScopeRead(
            by_use_case=by_uc,
            unattributed_total=unattributed_total,
            unattributed_decided=unattributed_decided,
            policy_evidence=ev,
            store_total=store_total,
            skipped_non_queue=skipped_non_queue,
            live=True,
            # An unadaptable row is the same kind of incompleteness as a short page: the
            # population read is smaller than the population stored. Reported through the
            # same flag so one `usable` test covers both rather than every consumer having
            # to learn a second one.
            truncated=truncated or unadaptable > 0,
            source=SOURCE_DYNAMODB,
            reason=reason,
        )

    def all_decisions(self) -> ApprovalScopeRead:
        """Cached `_load`. Cached ONLY when the store answered completely.

        `should_cache` is the honesty hook, the same one `all_lifecycles` and
        `all_conditions` use: an unavailable result is returned to this caller but never
        stored, so one transient failure cannot pin every use case to "unknown" for a TTL
        window. A TRUNCATED result is not cached either, and that is the extra condition
        here - a short read is a transient-ish condition (a growing table, a throttle) and
        caching it would freeze a floor in place as if it were a measurement.

        THIS IS THE METHOD A PORTFOLIO-WIDE GATE SWEEP SHOULD CALL. One Scan serves every
        use case.
        """
        result, _cached_at = get_or_load(
            self._cache_key(),
            _TTL_APPROVALS,
            self._load,
            should_cache=lambda r: r.usable,
        )
        return result

    # ── per-use-case ────────────────────────────────────────────────────────

    def get_approvals(self, use_case_id: str) -> UseCaseApprovalsResponse:
        """One use case's approval decisions, with the store-wide floors beside them.

        The verdict rules, all four of which are enforced by
        `UseCaseApprovalsResponse` rather than trusted to this function:

          * no verdict on a dead read,
          * no verdict on a truncated read,
          * `decision_recorded=True` requires at least one RECORDED decision, so an
            audit-only auto-approval cannot satisfy it,
          * the provenance buckets must sum to approved+denied.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return UseCaseApprovalsResponse(
                use_case_id=str(use_case_id),
                live=False,
                source=SOURCE_INVALID_ID,
                note=(
                    f"{str(use_case_id)!r} is not a use-case anchor. An anchor is 'uc-' "
                    "followed by exactly 10 lowercase hex characters. No lookup was "
                    "attempted, so this is NOT a statement about whether an approval "
                    "decision exists."
                ),
            )

        read = self.all_decisions()
        rows = list(read.by_use_case.get(uc_id) or [])

        pending = sum(1 for r in rows if r.status == "pending")
        approved = sum(1 for r in rows if r.status == "approved")
        denied = sum(1 for r in rows if r.status == "denied")
        withdrawn = sum(1 for r in rows if r.status in ("cancelled", "expired"))
        decided_rows = [r for r in rows if r.decided]
        recorded = [r for r in decided_rows if r.provenance == DECISION_PROVENANCE_RECORDED]
        auto = sum(1 for r in decided_rows if r.provenance == DECISION_PROVENANCE_AUTO)
        unknown = sum(
            1 for r in decided_rows if r.provenance == DECISION_PROVENANCE_UNKNOWN
        )

        # Bodies that RECORDED a decision, de-duplicated case-insensitively but published
        # in their stored spelling. Case-insensitive because "MRM Committee" and "MRM
        # committee" are one body typed twice, and two entries would make a consumer think
        # two bodies reviewed it; the stored spelling is kept because correcting an
        # institution's capitalisation is not this service's job.
        #
        # WHICH SPELLING SURVIVES IS A RULE, NOT AN ACCIDENT OF ROW ORDER, and it had to be
        # made one: `rows` is sorted newest-first, so a bare `setdefault` published whichever
        # spelling happened to sort first among rows sharing a `created_at` second. Two reads
        # of the same data could then disagree about the rendered name of a committee.
        #
        # THE MOST RECENTLY RECORDED SPELLING WINS. `recorded` inherits the newest-first
        # order, so the first occurrence of a body IS its latest spelling - which is the
        # defensible choice: if an institution has started writing "Model Risk Committee",
        # that is the name to show. The `(created_at, request_id)` sort makes it total, so a
        # tie is broken deterministically rather than by dict iteration order.
        seen: Dict[str, str] = {}
        for r in recorded:
            if r.review_body:
                seen.setdefault(r.review_body.strip().lower(), r.review_body.strip())
        bodies = sorted(seen.values())

        notes: List[str] = []
        if read.reason:
            notes.append(read.reason)
        if read.usable:
            if not recorded:
                notes.append(
                    "No approve/deny decision recorded by an approver is attributed to "
                    "this use case."
                )
            if auto:
                notes.append(
                    f"{auto} attributed row(s) are audit-only AUTO-approvals written at "
                    "creation by the registry or deploy path, not decisions anybody took; "
                    "they are counted separately and never as recorded decisions."
                )
            if unknown:
                notes.append(
                    f"{unknown} attributed decided row(s) predate the decision-provenance "
                    "field, so whether an approver recorded them is unknown."
                )
            if read.unattributed_decided:
                notes.append(
                    f"STORE-WIDE, {read.unattributed_decided} recorded decision(s) carry no "
                    "use-case attribution at all - the attribute is omitted rather than "
                    "nulled when a row is unattributed - so any of them could be about this "
                    "use case. Any zero above is a floor, not a measurement. Attribute them "
                    "via POST /approval-requests/{request_id}/attribute."
                )
            elif read.unattributed_total:
                notes.append(
                    f"Store-wide, {read.unattributed_total} queue row(s) carry no use-case "
                    "attribution, though none of them carries a recorded decision."
                )

        return UseCaseApprovalsResponse(
            use_case_id=uc_id,
            approvals=rows,
            total=len(rows),
            pending=pending,
            approved=approved,
            denied=denied,
            withdrawn=withdrawn,
            decided_recorded=len(recorded),
            decided_auto=auto,
            decided_unknown=unknown,
            decided_review_bodies=bodies,
            # None on a dead OR truncated read; the response model refuses anything else.
            decision_recorded=(bool(recorded) if read.usable else None),
            unattributed_decided=read.unattributed_decided,
            unattributed_total=read.unattributed_total,
            store_total=read.store_total,
            truncated=read.truncated,
            live=read.live,
            source=read.source,
            note=(" ".join(notes) if notes else None),
        )

    def coverage(self) -> ApprovalScopeCoverage:
        """The store-wide attribution census: how much of the approval store joins at all.

        The number that makes this whole workstream auditable. A field that is declared and
        never populated looks identical, from a gate's point of view, to a field that does
        not exist. This endpoint is how an operator sees the difference without reading the
        table.

        THE CAUTIONARY CASE THAT USED TO BE CITED HERE HAS BEEN FIXED. This read
        "`BusinessCase.scope_use_case_id` is the cautionary case - validated, written by
        the backend, and never populated by any frontend path, which
        `models/govern_use_case_gates.py` records as REQ-05's blocker". The "never
        populated by any frontend path" half is false as of commit `65470b9a`:
        `frontend/src/components/business_cases/BusinessCaseDrawer.tsx` carries a use-case
        picker and sends the anchor on create AND on update, omitting the key entirely
        when nothing was chosen. Measured live after it landed: 7 business cases, exactly
        1 attributed, with the anchor verified by RE-READING it rather than inferred from
        the create response.

        THE PRINCIPLE IS WHY THIS METHOD EXISTS AND IT DID NOT DEPEND ON THAT EXAMPLE.
        `BusinessCase` is now the better illustration rather than a weaker one: 1 of 7 is
        exactly the state that reads as "wired" from the source and as "almost nothing"
        from the data, and only a census tells them apart. A writer existing is not
        evidence that rows carry the join.

        `attribution_rate` is None over an empty store rather than 0.0, because 0 of 0 is
        undefined and rendering it as 0% would report a perfect wiring failure for a store
        that simply holds nothing yet. The model enforces that.
        """
        read = self.all_decisions()
        if not read.live:
            return ApprovalScopeCoverage(
                live=False, source=read.source, note=read.reason
            )
        attributed = read.attributed_total
        notes: List[str] = []
        if read.reason:
            notes.append(read.reason)
        if read.store_total == 0:
            notes.append(
                "The approval store holds no queue rows, so there is nothing to attribute "
                "and no attribution rate to state. This is a measured empty store, not a "
                "wiring failure - but it also means neither REQ-17 nor REQ-20 can be met "
                "for any use case yet."
            )
        elif attributed == 0:
            notes.append(
                f"NONE of the {read.store_total} queue row(s) carries a use-case "
                "attribution, so no approval decision joins to any use case. The field "
                "exists and is validated; nothing has populated it. That is a wiring gap, "
                "not an empty store."
            )
        evidence = self._policy_evidence_census(read, notes)
        return ApprovalScopeCoverage(
            by_use_case={uc: len(rows) for uc, rows in read.by_use_case.items()},
            store_total=read.store_total,
            attributed_total=attributed,
            unattributed_total=read.unattributed_total,
            unattributed_decided=read.unattributed_decided,
            attribution_rate=(
                round(attributed / read.store_total, 4) if read.store_total else None
            ),
            policy_evidence=evidence,
            truncated=read.truncated,
            live=True,
            source=read.source,
            note=(" ".join(notes) if notes else None),
        )

    @staticmethod
    def _policy_evidence_census(
        read: ApprovalScopeRead, notes: List[str]
    ) -> Optional[PolicyEvidenceCensus]:
        """Build the census from the counts the scan already took, and NARRATE the gap.

        A rate without a sentence beside it gets read as a score. `60.7%` means "three fifths
        of the approval history cannot name the policy that approved it", and an operator
        should not have to reconstruct that from a float.
        """
        ev = read.policy_evidence
        if not ev:
            # The scan ran before this census existed, or returned no counts. Publishing a
            # zeroed census would assert "no gaps" over rows nobody classified.
            return None
        total = read.store_total
        fields_present = total - ev.get("fields_absent", 0)
        gaps = ev.get("fields_wiring_gap", 0) + ev.get("fields_policy_gap", 0)
        census = PolicyEvidenceCensus(
            store_total=total,
            fields_governed=ev.get("fields_governed", 0),
            fields_policy_gap=ev.get("fields_policy_gap", 0),
            fields_wiring_gap=ev.get("fields_wiring_gap", 0),
            fields_absent=ev.get("fields_absent", 0),
            fields_store_unreadable=ev.get("fields_store_unreadable", 0),
            evidence_complete=ev.get("evidence_complete", 0),
            evidence_absent=ev.get("evidence_absent", 0),
            evidence_partial=ev.get("evidence_partial", 0),
            approved_without_evidence=ev.get("approved_without_evidence", 0),
            fields_coverage_rate=(round(fields_present / total, 4) if total else None),
            # None, not 0.0, when NO row carries the fields. 0/0 is undefined and 0.0 would
            # read as "no governance gaps" for a signal that has measured nothing.
            field_gap_rate=(round(gaps / fields_present, 4) if fields_present else None),
            evidence_absent_rate=(
                round(ev.get("evidence_absent", 0) / total, 4) if total else None
            ),
        )
        if total and census.fields_absent == total:
            notes.append(
                f"NONE of the {total} queue row(s) carries `policy_evaluated`, so the "
                "wiring-gap/policy-gap split cannot be measured at all and "
                "`field_gap_rate` is null rather than zero. The current writer sets those "
                "fields on every row, so this means no stored row was written by it - the "
                "signal is forward-looking, not clean."
            )
        if census.approved_without_evidence:
            notes.append(
                f"{census.approved_without_evidence} of the {total} queue row(s) are "
                "APPROVED while carrying neither a policy id nor a verdict snapshot, so "
                "nothing in the record says which policy approved them. Read that as a "
                "governance gap, not as an approval."
            )
        if census.evidence_partial:
            notes.append(
                f"{census.evidence_partial} row(s) carry exactly one of policy id / "
                "verdict snapshot. Counted separately: an id without a snapshot cannot "
                "prove what the policy SAID, and a snapshot without an id cannot say which "
                "policy it was."
            )
        return census

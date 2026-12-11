"""The Govern-owned approval-conditions store for registered use cases.

WHICH TABLE, AND WHY NOT A NEW ONE
----------------------------------
The existing Govern operations table, under its own partition key
`PK_USE_CASE_CONDITION`. That table's convention is already `pk` = entity type
(`INCIDENT`, `SLA`, `CHANGE`, `ALERT_RULE`, `USECASE_LIFECYCLE`, ...) and `sk` = the row
id, and it is provisioned and reachable in both the local-compose region and the deployed
one. `services/govern_use_case_lifecycle_service.py` records the measured constraint that
makes a dedicated table the wrong answer and it applies verbatim here: the live
`fsi-control-plane-*` tables are declared inline in
`infrastructure/environments/dev/main.tf` with pk/sk and NO indexes, while the richer
`infrastructure/modules/dynamodb` module - the one carrying the `scope-use-case-index`
GSIs - is instantiated under a name prefix the backend does NOT read. So a new table means
a Terraform change and a deploy before a single row can be written, and provisioning it in
that module would produce a table the backend cannot see.

If this ever needs its own table, add a `GOVERN_USE_CASE_CONDITIONS_TABLE_NAME` setting
defaulting to the operations table name and thread it through `__init__`; every read and
write here already goes through `self.table_name`, so that is the only change required.

THE SORT KEY IS `<uc-id>#<condition-id>`, AND THAT IS A PREFIX QUERY, NOT A CONVENIENCE
---------------------------------------------------------------------------------------
Many conditions per use case, so the id cannot be the whole sort key as it is for the
lifecycle (one row per use case). Compounding the anchor into the FRONT of the sort key
means one use case's conditions are a `begins_with` away rather than a filter over the
whole partition - and it keeps a condition id from having to be globally unique to be
addressable, since the anchor disambiguates it.

`_load_all` still reads the WHOLE partition in one paginated Query, because every caller
that matters needs it: the gate's portfolio sweep grades all use cases at once, and the
per-use-case read is served out of the same cached snapshot (30s) rather than paying a
second round trip. The per-use-case `begins_with` path exists and is used by the WRITE path
only, where freshness beats sharing - see `_load_one`.

AN EMPTY RESULT IS NOT AN ANSWER UNTIL YOU KNOW THE READ HAPPENED
-----------------------------------------------------------------
`source` is tri-state for the same reason the lifecycle store's is, and the lifecycle
store's docstring records that it was a boolean until driving it exposed the conflation:

  * `"dynamodb"`   - the table answered. The result is authoritative.
  * `"memory"`     - no table is CONFIGURED (`table_name` empty, as in unit tests and any
                     environment without the setting). This process's dict IS the intended
                     store, so a write is legitimate and must be allowed.
  * `"unavailable"` - a table IS configured and the call FAILED. Whether this use case has
                     conditions is UNKNOWN, so a verification must be refused rather than
                     computed against a state this process never saw.

That third arm is the one that makes REQ-21 and REQ-29 honest. "No conditions recorded" and
"we could not read the conditions" are different answers, and the first is the one that
looks like a finding.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from botocore.exceptions import ClientError

from core import aws_clients
from core.ttl_cache import get_or_load, invalidate
from core.use_case_scope import normalize_uc_id
from models.govern_use_case_conditions import (
    SOURCE_DYNAMODB,
    SOURCE_INVALID_ID,
    SOURCE_MEMORY,
    SOURCE_UNAVAILABLE,
    ApprovalCondition,
    ConditionCreate,
    ConditionState,
    ConditionVerifyRequest,
    UseCaseConditionsResponse,
    UseCaseConditionsSummary,
)

logger = logging.getLogger(__name__)

#: Matches `_TTL_LIFECYCLE`. Short because this store is written through the UI and a stale
#: board is what makes two operators verify the same condition twice.
_TTL_CONDITIONS = 30


class ConditionNotFoundError(LookupError):
    """No such condition under this use case. Mapped to 404 by the route.

    Carries BOTH ids, because the two failure modes behind it need different fixes: a wrong
    condition id is a stale board, and a right condition id under the wrong use case is a
    caller joining two records that are not related.
    """

    def __init__(self, use_case_id: str, condition_id: str) -> None:
        self.use_case_id = use_case_id
        self.condition_id = condition_id
        super().__init__(
            f"No condition {condition_id!r} is recorded against use case {use_case_id!r}. "
            "Either it was never created, it belongs to a different use case, or someone "
            "has since removed it. Reload the conditions for this use case rather than "
            "retrying."
        )


class ConditionAlreadyVerifiedError(ValueError):
    """The condition is already verified. Mapped to 409 by the route.

    A SECOND verification is refused rather than applied, and that is the point: applying
    it would overwrite the first verifier and the first instant with the second, destroying
    the only record of who actually checked the obligation and when. The original
    verification is quoted in the message so the caller can see it is not a retry that was
    lost - this is the shape `_record_decision` already uses for an approval that has
    already been decided.
    """

    def __init__(self, condition_id: str, by: Optional[str], at: Optional[datetime]) -> None:
        self.condition_id = condition_id
        self.verified_by = by
        self.verified_at = at
        when = at.isoformat() if isinstance(at, datetime) else "an unrecorded time"
        who = by or "an unrecorded actor"
        super().__init__(
            f"Condition {condition_id!r} was already verified by {who} at {when}. "
            "Recording a second verification would replace the first verifier and instant, "
            "which is the only evidence that anybody independent checked this obligation. "
            "If the first verification was wrong, that is a finding to record, not an "
            "overwrite."
        )


class ConditionsStoreUnavailableError(RuntimeError):
    """A write was attempted while the conditions store could not be read.

    Distinct from `ConditionNotFoundError` for the reason
    `LifecycleStoreUnavailableError` spells out: a 404 says "that does not exist", an
    unavailable store says "nobody can see what exists". Reporting the second as the first
    would tell an operator their condition had been deleted.

    A RuntimeError rather than a ValueError because nothing about the REQUEST is invalid -
    the same payload would have been accepted a second earlier. The route maps it to 503.
    """

    def __init__(self, what: str) -> None:
        super().__init__(
            f"The use-case conditions store could not be read, so {what} was refused "
            "rather than applied. Applying it would mean writing a row computed from a "
            "state this process never saw - at best a lost update, at worst a second "
            "verification that silently replaces the first. Retry once the store is "
            "reachable."
        )


class GovernUseCaseConditionsService:
    """Reads and writes the approval conditions attached to a use case."""

    PK_USE_CASE_CONDITION = "USECASE_CONDITION"

    def __init__(self, table_name: str, region: str = "us-east-1") -> None:
        self.table_name = table_name
        self.region = region
        self._dynamodb = None
        self._table = None
        # In-memory fallback, mirroring the lifecycle and operations services. Keyed
        # (uc_id, condition_id) so a fallback write is idempotent per condition.
        self._mem: Dict[Tuple[str, str], ApprovalCondition] = {}
        # Set False by a failed table call so a response can say `live=False` instead of
        # reporting an empty store as a measured one.
        self._table_ok: Optional[bool] = None

    # ── table access ────────────────────────────────────────────────────────

    def _get_table(self):
        if self._table is None and self.table_name:
            if self._dynamodb is None:
                self._dynamodb = aws_clients.resource("dynamodb", self.region)
            self._table = self._dynamodb.Table(self.table_name)
        return self._table

    def _cache_key(self, suffix: str) -> str:
        # Keyed on the TABLE, matching `GovernUseCaseLifecycleService._cache_key`. Two
        # services pointed at two tables must not serve each other's conditions.
        return f"govern:ucconditions:{suffix}:{self.table_name}"

    # ── serialisation ───────────────────────────────────────────────────────

    @staticmethod
    def _sort_key(use_case_id: str, condition_id: str) -> str:
        """`<uc-id>#<condition-id>`. See the module docstring for why it is compound."""
        return f"{use_case_id}#{condition_id}"

    def _to_item(self, cond: ApprovalCondition) -> Dict[str, Any]:
        """The whole record as JSON in `data`, plus promoted attributes.

        The promoted attributes are WRITE-ONLY, exactly as in the lifecycle, operations and
        prioritization services: `_from_item` rehydrates from `data` alone, so a promoted
        copy can never become a second, divergent source of truth for the state. They exist
        so a future server-side filter (or the scope GSI, when it lands) has something to
        filter on without parsing JSON.

        `scope_use_case_id` is promoted under the PLATFORM spelling - the same attribute
        name `Incident`, `SLATarget`, `ChangeRecord` and `EvalRun` already store - so one
        future index covers all of them. It is written unconditionally and NOT through
        `scope_item_attrs`, which is the one place this store legitimately differs from
        those: a condition without a use case is not a sparsely-attributed record, it is
        not a record at all, and `ApprovalCondition` makes the field required.

        BOTH SPELLINGS ARE WRITTEN, ON PURPOSE, AND THIS IS NOT A DIVERGENCE TO CLEAN UP.
        The item below carries `use_case_id` AND `scope_use_case_id`, set from the same
        value in the same literal, and has done since this file was created (the dual write
        is in the file-creating commit, not a later patch, so NO row this store has ever
        written carries only one of them - which is what makes the back-compat question
        below answerable from the code rather than from a table scan). Reviewed 2026-11-29
        as a suspected latent join bug and it is not one:

          * NEITHER IS A READ DEPENDENCY. `_from_item` rehydrates from `data` alone and the
            only server-side narrowing is `begins_with(sk, ...)` on `<uc-id>#<condition-id>`.
            A reader that found nothing under one spelling would find nothing under the
            other either, because no reader of this store uses either attribute.
          * The bare `use_case_id` is the spelling the lifecycle and tier stores beside this
            one promote, and it IS read as a top-level attribute elsewhere in the platform -
            `use_case_scope_resolver` and `govern_use_case_portfolio_service` project it off
            the prioritization table. It is the older convention, not a typo.
          * So writing both costs one short string per item and keeps a future reader of
            either convention correct. Dropping `use_case_id` would be a rename with no
            upside against persisted governance records, where the failure mode is recorded
            approval conditions reading as "no conditions documented".

        Pinned by `tests/test_govern_use_case_conditions.py::
        test_adding_a_condition_stores_the_platform_scope_spelling`, which asserts BOTH.
        """
        return {
            "pk": self.PK_USE_CASE_CONDITION,
            "sk": self._sort_key(cond.use_case_id, cond.condition_id),
            "use_case_id": cond.use_case_id,
            "scope_use_case_id": cond.use_case_id,
            "condition_id": cond.condition_id,
            "state": cond.state.value,
            "updated_at": (cond.verified_at or cond.set_at).isoformat(),
            "data": json.dumps(cond.model_dump(mode="json")),
        }

    @staticmethod
    def _from_item(item: Dict[str, Any]) -> Optional[ApprovalCondition]:
        """Rehydrate from `data`. Returns None on a row this code cannot parse.

        None rather than raising, matching the lifecycle store: one malformed row must not
        take out the whole portfolio read. The caller COUNTS what it could not parse and
        publishes that count, so a corrupt row is visible as a gap rather than as an
        outage - and, for this store specifically, so an unparseable condition can never be
        silently dropped out of a "all conditions verified" denominator.
        """
        raw = item.get("data")
        if not raw:
            return None
        try:
            return ApprovalCondition(**json.loads(raw))
        except Exception:  # noqa: BLE001 - any parse/validation failure is the same gap
            logger.warning(
                "unparseable use-case condition row sk=%s", item.get("sk"), exc_info=True
            )
            return None

    # ── reads ───────────────────────────────────────────────────────────────

    def _query(self, sk_prefix: Optional[str]) -> Tuple[List[ApprovalCondition], int, str]:
        """Paginated partition Query, optionally narrowed by sort-key prefix.

        A Query on the partition, never a Scan: `pk` is the partition key, so every
        condition row is one Query away. The Plan-side services all Scan because their rows
        are spread across partitions; this one does not have to and should not.

        Paginates to exhaustion rather than taking the first page. There is no cap, and
        that is a deliberate difference from the incident read (which caps at 1000 and
        reports truncation): the number of conditions on a governed portfolio is bounded by
        how many a committee imposes, and a TRUNCATED conditions read cannot be reported as
        a floor the way an incident count can - a missing unverified condition flips
        `all_verified` from False to True, i.e. truncation here manufactures a PASS. If
        this partition ever grows enough to matter, the cap must come with the verdict going
        None, not with a smaller count.
        """
        table = self._get_table()
        if table is None:
            rows = [
                cond
                for (uc_id, _cid), cond in self._mem.items()
                if sk_prefix is None or self._sort_key(uc_id, cond.condition_id).startswith(sk_prefix)
            ]
            return rows, 0, SOURCE_MEMORY

        records: List[ApprovalCondition] = []
        unparseable = 0
        try:
            expr = "pk = :pk"
            values: Dict[str, Any] = {":pk": self.PK_USE_CASE_CONDITION}
            if sk_prefix is not None:
                expr += " AND begins_with(sk, :skp)"
                values[":skp"] = sk_prefix
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": expr,
                "ExpressionAttributeValues": values,
            }
            while True:
                resp = table.query(**kwargs)
                for item in resp.get("Items", []):
                    cond = self._from_item(item)
                    if cond is None:
                        unparseable += 1
                        continue
                    records.append(cond)
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            self._table_ok = True
        except ClientError:
            logger.warning(
                "use-case conditions query failed prefix=%s", sk_prefix, exc_info=True
            )
            self._table_ok = False
            return [], unparseable, SOURCE_UNAVAILABLE

        # MERGED BY RECENCY, not by source, for the reason the lifecycle store records: the
        # old `{**mem, **stored}` rule made a failed write invisible even to the process
        # that made it. A fallback row is newer than the stored one it failed to overwrite,
        # so it wins; a stored row written by ANOTHER process later is newer still, so it
        # wins - which is the cross-process property without blinding this process to its
        # own unwritten state.
        by_key = {(c.use_case_id, c.condition_id): c for c in records}
        for key, mem_row in self._mem.items():
            if sk_prefix is not None and not self._sort_key(*key).startswith(sk_prefix):
                continue
            stored = by_key.get(key)
            if stored is None or self._stamp(mem_row) > self._stamp(stored):
                by_key[key] = mem_row
        return list(by_key.values()), unparseable, SOURCE_DYNAMODB

    @staticmethod
    def _stamp(cond: ApprovalCondition) -> datetime:
        """The condition's last-touched instant: its verification if any, else its creation.

        Used only to decide a merge. `verified_at` is the later of the two by construction
        (the model forbids one without the state that follows it), so this is a max without
        needing to be written as one.
        """
        return cond.verified_at or cond.set_at

    def _load_all(self) -> Tuple[Dict[str, List[ApprovalCondition]], int, str]:
        """({uc_id: [conditions]}, unparseable_count, source). Whole partition."""
        rows, unparseable, source = self._query(None)
        grouped: Dict[str, List[ApprovalCondition]] = {}
        for cond in rows:
            grouped.setdefault(cond.use_case_id, []).append(cond)
        for conds in grouped.values():
            # Newest first, matching every other list on this surface. Ties broken by id so
            # the order is deterministic - two conditions recorded in the same second must
            # not reshuffle between two reads of the same data.
            conds.sort(key=lambda c: (c.set_at, c.condition_id), reverse=True)
        return grouped, unparseable, source

    def all_conditions(self) -> Tuple[Dict[str, List[ApprovalCondition]], int, str]:
        """Cached `_load_all`. Cached ONLY when the table answered.

        `should_cache` is the honesty hook, same as `all_lifecycles`: an `unavailable`
        result is returned to this caller but never stored, so one transient DynamoDB
        failure cannot pin the whole portfolio to "unreadable" for a TTL window. `memory`
        is not cached either - the dict IS the store, so caching a snapshot of it would
        serve a stale copy of something already in this process.

        THIS IS THE METHOD A PORTFOLIO-WIDE GATE SWEEP SHOULD CALL. One Query serves every
        use case; calling `get_conditions` per use case would be N identical reads of one
        partition, and the gate service's portfolio path grades the whole registry.
        """
        (grouped, unparseable, source), _ = get_or_load(
            self._cache_key("all"),
            _TTL_CONDITIONS,
            self._load_all,
            should_cache=lambda r: r[2] == SOURCE_DYNAMODB,
        )
        return grouped, unparseable, source

    def get_conditions(self, use_case_id: str) -> UseCaseConditionsResponse:
        """One use case's conditions, with the two gate questions answered separately.

        Served out of the cached whole-partition snapshot, so a board rendering one use
        case after a portfolio sweep pays nothing. See `UseCaseConditionsResponse` for why
        `documented` and `all_verified` are separate `Optional[bool]`s and why neither can
        be True over an empty population.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return UseCaseConditionsResponse(
                use_case_id=str(use_case_id),
                live=False,
                source=SOURCE_INVALID_ID,
                note=(
                    f"{str(use_case_id)!r} is not a use-case anchor. An anchor is 'uc-' "
                    "followed by exactly 10 lowercase hex characters. No lookup was "
                    "attempted, so this is NOT a statement about whether the use case has "
                    "conditions."
                ),
            )

        grouped, _unparseable, source = self.all_conditions()
        if source == SOURCE_UNAVAILABLE:
            return UseCaseConditionsResponse(
                use_case_id=uc_id,
                live=False,
                source=SOURCE_UNAVAILABLE,
                note=(
                    "The conditions store could not be read, so whether this use case has "
                    "approval conditions - and whether they are discharged - is UNKNOWN. "
                    "This is NOT 'no conditions recorded'; do not render it as a clean "
                    "sheet, and do not read the empty list below as a measurement."
                ),
            )

        conds = list(grouped.get(uc_id) or [])
        total = len(conds)
        verified = sum(1 for c in conds if c.state is ConditionState.VERIFIED)
        unverified = total - verified
        live = source == SOURCE_DYNAMODB

        if total == 0:
            # MEASURED ABSENCE. `documented=False` is a real finding - REQ-21 is unmet, and
            # somebody can fix it by recording the conditions. `all_verified=None` is NOT
            # the same kind of statement: there is no population for "all" to range over,
            # so REQ-29 has nothing to be true or false of. This asymmetry between two
            # fields read off one fact is the whole point of the pair, and it is the exact
            # case the source platform got wrong in the other direction.
            note = (
                "A successful read found NO approval conditions recorded against this use "
                "case. 'Conditions documented' is therefore unmet - that is a measured "
                "absence, not an unknown. 'All conditions verified' has NO verdict: there "
                "is nothing for the claim to range over, and reporting it as satisfied is "
                "the `all([]) == True` defect the source platform shipped."
            )
            if not live:
                note = (
                    "Read from this process's in-memory store because no conditions table "
                    "is configured, and it holds nothing for this use case. Correct for "
                    "this process and invisible to every other one; it does not survive a "
                    "restart."
                )
            return UseCaseConditionsResponse(
                use_case_id=uc_id,
                conditions=[],
                total=0,
                verified=0,
                unverified=0,
                documented=False if live else None,
                all_verified=None,
                live=live,
                source=source,
                note=note,
            )

        if not live:
            # A `memory` read with rows. The rows are real for this process, but publishing
            # a verdict off them would assert a governance fact that no other process - and
            # no restart of this one - can see. The counts travel; the verdicts do not.
            return UseCaseConditionsResponse(
                use_case_id=uc_id,
                conditions=conds,
                total=total,
                verified=verified,
                unverified=unverified,
                documented=None,
                all_verified=None,
                live=False,
                source=source,
                note=(
                    "Read from this process's in-memory store because no conditions table "
                    "is configured. The conditions below are real for this process and "
                    "invisible to every other one, and they do not survive a restart - so "
                    "no gate verdict is published off them."
                ),
            )

        return UseCaseConditionsResponse(
            use_case_id=uc_id,
            conditions=conds,
            total=total,
            verified=verified,
            unverified=unverified,
            documented=True,
            all_verified=unverified == 0,
            live=True,
            source=source,
            note=(
                None
                if unverified == 0
                else (
                    f"{unverified} of {total} recorded condition(s) are still unverified. "
                    "'All conditions verified' is unmet, which is a measured finding rather "
                    "than an unknown."
                )
            ),
        )

    def summary(self) -> UseCaseConditionsSummary:
        """Portfolio-wide conditions in one read, for a board row per use case.

        Only use cases WITH conditions appear in `by_use_case`. That is deliberate: this
        store cannot enumerate the registry, so an entry of `{total: 0}` for every other
        use case would be a claim about a population this service never saw. A consumer
        that needs "which use cases have none" joins against the registry itself and gets
        an honest answer; one that reads absence from this map gets no answer, which is
        correct.
        """
        grouped, unparseable, source = self.all_conditions()
        if source == SOURCE_UNAVAILABLE:
            return UseCaseConditionsSummary(
                unparseable_rows=unparseable,
                live=False,
                source=SOURCE_UNAVAILABLE,
                note=(
                    "The conditions store could not be read. Every figure below is zero "
                    "because nothing was measured, NOT because no conditions exist."
                ),
            )
        by_uc = {
            uc_id: {
                "total": len(conds),
                "verified": sum(1 for c in conds if c.state is ConditionState.VERIFIED),
                "unverified": sum(1 for c in conds if c.state is not ConditionState.VERIFIED),
            }
            for uc_id, conds in grouped.items()
        }
        return UseCaseConditionsSummary(
            by_use_case=by_uc,
            use_cases_with_conditions=len(by_uc),
            total_conditions=sum(v["total"] for v in by_uc.values()),
            unparseable_rows=unparseable,
            live=source == SOURCE_DYNAMODB,
            source=source,
            note=(
                None
                if source == SOURCE_DYNAMODB
                else (
                    "Read from this process's in-memory store because no conditions table "
                    "is configured. It does not survive a restart and no other process can "
                    "see it."
                )
            ),
        )

    # ── writes ──────────────────────────────────────────────────────────────

    def _load_one(self, uc_id: str) -> Tuple[Dict[str, ApprovalCondition], str]:
        """UNCACHED per-use-case read, by sort-key prefix. For the write path only.

        Deliberately not served out of `all_conditions`' 30s snapshot. A verification
        decided from a 30-second-old view can silently replace a verification somebody else
        recorded 10 seconds ago - and unlike a stale lifecycle board, there is no
        `expected_current_stage` on this request for the caller to have been wrong about.
        A fresh `begins_with` Query over one use case's conditions is a single round trip.
        """
        rows, _unparseable, source = self._query(f"{uc_id}#")
        return {c.condition_id: c for c in rows}, source

    def add_condition(
        self, use_case_id: str, req: ConditionCreate, actor: str
    ) -> ApprovalCondition:
        """Record a new condition. Returns the stored condition.

        NOT GUARDED ON A READ, unlike `verify_condition`, and the asymmetry is the point: a
        create computes nothing from existing state, so an unreadable store cannot make it
        wrong - it can only make it fail, which the fallback handles. Refusing a create on
        an unreadable store would lose the one thing the operator was trying to write down.

        `actor` comes from the route's `audit_actor`, never from the body. `ConditionCreate`
        does not declare a `set_by` field at all, so there is nothing for a caller to
        supply.

        NO DUPLICATE-TEXT CHECK, deliberately. Two conditions with the same words can be
        two genuine obligations from two committees, and silently collapsing them would drop
        one obligation on the floor; the condition ids keep them distinct and the UI renders
        both.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            raise ValueError(
                f"{str(use_case_id)!r} is not a use-case anchor ('uc-' + 10 lowercase hex)."
            )
        cond = ApprovalCondition(
            use_case_id=uc_id,
            text=req.text.strip(),
            set_by=actor,
            set_at=datetime.utcnow(),
            source_approval_request_id=(req.source_approval_request_id or "").strip() or None,
        )
        self._persist(cond)
        return cond

    def verify_condition(
        self,
        use_case_id: str,
        condition_id: str,
        req: ConditionVerifyRequest,
        actor: str,
    ) -> ApprovalCondition:
        """Record that a condition has been verified as discharged.

        FOUR REFUSALS, each its own type so the route maps it to its own status code:

          * a malformed anchor            -> ValueError (400)
          * an unreadable store           -> ConditionsStoreUnavailableError (503)
          * no such condition             -> ConditionNotFoundError (404)
          * already verified              -> ConditionAlreadyVerifiedError (409)

        The ORDER matters and is not alphabetical. The store check runs BEFORE the lookup,
        because an unreadable store produces an empty map and would otherwise surface as
        "no such condition" - telling an operator their condition has been deleted when the
        truth is that nobody can see it. That is the same inversion
        `GovernUseCaseLifecycleService.transition` guards against by checking
        `source == "unavailable"` before computing anything.

        The already-verified check runs before the write, so the FIRST verifier and instant
        survive. See `ConditionAlreadyVerifiedError` for why replacing them is worse than
        refusing.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            raise ValueError(
                f"{str(use_case_id)!r} is not a use-case anchor ('uc-' + 10 lowercase hex)."
            )
        existing, source = self._load_one(uc_id)
        if source == SOURCE_UNAVAILABLE:
            raise ConditionsStoreUnavailableError(
                f"verifying condition {condition_id!r}"
            )
        cond = existing.get((condition_id or "").strip())
        if cond is None:
            raise ConditionNotFoundError(uc_id, str(condition_id))
        if cond.state is ConditionState.VERIFIED:
            raise ConditionAlreadyVerifiedError(
                cond.condition_id, cond.verified_by, cond.verified_at
            )

        verified = cond.model_copy(
            update={
                "state": ConditionState.VERIFIED,
                "verified_by": actor,
                "verified_at": datetime.utcnow(),
                "verification_note": (req.note or "").strip() or None,
            }
        )
        # Re-validate rather than trusting `model_copy`, which does NOT run validators.
        # The state/actor invariant is the whole integrity story of this record, so it is
        # re-asserted on the value that is about to be written rather than on the inputs
        # that were used to build it.
        verified = ApprovalCondition(**verified.model_dump())
        self._persist(verified)
        return verified

    def _persist(self, cond: ApprovalCondition) -> None:
        """Write to DynamoDB, falling back to this process's dict. Invalidates the cache.

        The fallback mirrors the lifecycle store: a configured-but-failing table leaves the
        row in `_mem`, where `_query` will merge it back by recency, and every read off it
        reports `live=False` so no gate verdict is published from a row no other process can
        see. The alternative - raising - would lose an operator's condition because of a
        transient DynamoDB error, which is the one outcome worse than an invisible one.
        """
        table = self._get_table()
        stored = False
        if table is not None:
            try:
                table.put_item(Item=self._to_item(cond))
                stored = True
                self._table_ok = True
            except ClientError:
                logger.warning(
                    "use-case condition write failed uc=%s condition=%s",
                    cond.use_case_id,
                    cond.condition_id,
                    exc_info=True,
                )
                self._table_ok = False
        if not stored:
            self._mem[(cond.use_case_id, cond.condition_id)] = cond
        # AFTER the write, not before: clearing first would make the next read expensive and
        # still leave it serving the pre-write answer if the write then failed.
        invalidate(self._cache_key("all"))

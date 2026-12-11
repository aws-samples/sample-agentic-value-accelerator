"""The Govern-owned use-case lifecycle store.

WHY GOVERN OWNS THIS AND PLAN DOES NOT
--------------------------------------
Operator decision, 2026-11-24: the governed lifecycle lives in a Govern-owned store keyed
by the `uc-<10hex>` anchor, and `models/prioritization.py` is read-only to this module.
That keeps `UseCaseStatus` - the Plan module's declared disposition, written by Plan's own
UI and rendered by `Prioritization.tsx` - exactly as it is, and adds the governed position
beside it rather than on top of it. Nothing in Plan changes.

WHICH TABLE, AND WHY NOT A NEW ONE
----------------------------------
This writes to the existing Govern operations table under its own partition key,
`PK_USE_CASE_LIFECYCLE`. That table already follows exactly this convention - `pk` is the
entity type (`INCIDENT`, `SLA`, `CHANGE`, `ALERT_RULE`, ...) and `sk` is the row id - and
it is already provisioned and reachable in both the local-compose region and the deployed
one.

A dedicated table was the obvious alternative and was rejected on a measured constraint,
not on taste: the live `fsi-control-plane-*` tables are declared inline in
`infrastructure/environments/dev/main.tf` with pk/sk and NO indexes, while the richer
`infrastructure/modules/dynamodb` module - the one carrying the `scope-use-case-index`
GSIs - is instantiated under a different name prefix and is NOT what the backend reads.
So provisioning a new table means a Terraform change and a deploy before a single row can
be written, and provisioning it *in that module* would produce a table the backend cannot
see. Reusing the operations table needs neither.

If this ever needs its own table, add a `GOVERN_USE_CASE_LIFECYCLE_TABLE_NAME` setting that
defaults to the operations table name and thread it through `__init__`; every read and
write here already goes through `self.table_name`, so that is the only change required.

AN ABSENT RECORD IS NOT STAGE ONE
---------------------------------
A lifecycle row is created lazily, on the first transition. So three states exist and the
response keeps them apart: a record with a stage (`governed=True`), no record at all
(`governed=False, stage=None`), and a table that could not be read (`live=False` with a
note). The third is the one Plan's own services get wrong - `prioritization_service.py`
and `business_case_service.py` both swallow `ResourceNotFoundException` and return empty,
so an unreadable table and an empty one are indistinguishable to their callers. This
service refuses to make that trade: a failed read says so.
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
from models.govern_use_case_lifecycle import (
    LIFECYCLE_TRANSITIONS,
    STAGES_REQUIRING_REASON,
    LifecycleStage,
    LifecycleTransitionError,
    LifecycleTransitionRequest,
    StageHistoryEntry,
    UseCaseLifecycle,
    UseCaseLifecycleResponse,
    is_lifecycle_transition_legal,
    is_promotion,
    new_lifecycle,
)

logger = logging.getLogger(__name__)

# Short, because this store is written through the UI and a stale board is what causes a
# conflicting transition. The optimistic-concurrency guard on the request exists precisely
# because even 30s is long enough for two operators to disagree.
_TTL_LIFECYCLE = 30


class LifecycleConflictError(ValueError):
    """The caller's `expected_current_stage` did not match the stored stage.

    Separate from LifecycleTransitionError because the two need different HTTP codes and
    say different things to an operator: a 400 means "that move is not allowed", a 409
    means "that move might be fine, but you were looking at a stale board". Collapsing
    them would tell someone their transition is illegal when it is merely late.
    """

    def __init__(self, expected: LifecycleStage, actual: Optional[LifecycleStage]) -> None:
        self.expected = expected
        self.actual = actual
        super().__init__(
            f"This use case is at {actual.value if actual else 'no stage (ungoverned)'!r}, "
            f"not {expected.value!r} as the request assumed. Someone else has moved it "
            "since this view was loaded. Reload and decide again rather than retrying - "
            "the transition that is correct from the new stage may be a different one."
        )


class PromotionNotReadyError(ValueError):
    """The promotion-readiness policy REFUSED this transition.

    UNRAISEABLE TODAY, AND DELIBERATELY DEFINED ANYWAY. The policy ships in ADVISORY mode
    (`EnforcementMode.ADVISORY`), so `_record_promotion_policy_decision` records every
    decision and refuses nothing. This type exists so that enabling enforcement is an edit
    to the POLICY TABLE - `DEFAULT_DISPOSITIONS` or `STAGE_OVERRIDES` in
    `models/govern_use_case_promotion_policy` - rather than a change to the transition path.
    That was the operator's requirement: "we don't want to block anything now, but we want to
    be able to via policy and code later."

    A ValueError, matching `LifecycleTransitionError`, because the REQUEST is the thing being
    refused: this payload is not acceptable in this state. Distinct from
    `LifecycleTransitionError` because the two send a reader to different places - an illegal
    move means read the transition table, an unready promotion means look at the gate.

    Carries the whole decision rather than a message, so a route can render WHICH
    requirements bound the refusal and which rule produced it. A refusal that cannot name its
    binding requirement is one an operator can only obey, not satisfy.
    """

    def __init__(self, decision) -> None:
        self.decision = decision
        blocking = [
            r.requirement_id
            for r in getattr(decision, "requirements", [])
            if getattr(r.disposition, "value", None) != "allow"
        ]
        super().__init__(
            f"Promotion to {decision.to_stage.value!r} was refused by the readiness policy "
            f"({decision.matched_by}). Requirements not satisfied: "
            f"{', '.join(blocking) or 'none named'}."
        )


class LifecycleStoreUnavailableError(RuntimeError):
    """A transition was attempted while the lifecycle store could not be read.

    Distinct from LifecycleConflictError, which this used to be raised as - and that was
    wrong in a way worth recording. A conflict says "someone else moved this"; an
    unavailable store says "nobody knows where this is". Reporting the second as the first
    blames a concurrent operator for an infrastructure failure, and sends the reader to
    reload a board that will not help.

    A RuntimeError rather than a ValueError because nothing about the REQUEST is invalid -
    the same payload would have been accepted a second earlier. The route maps it to 503.
    """

    def __init__(self) -> None:
        super().__init__(
            "The use-case lifecycle store could not be read, so this transition was "
            "refused rather than applied. Applying it would mean computing a new stage "
            "from a current stage nobody could see, and recording a history entry whose "
            "'from' stage might be false. Retry once the store is reachable."
        )


class GovernUseCaseLifecycleService:
    """Reads and writes the governed lifecycle position of a use case."""

    PK_USE_CASE_LIFECYCLE = "USECASE_LIFECYCLE"

    def __init__(self, table_name: str, region: str = "us-east-1") -> None:
        self.table_name = table_name
        self.region = region
        self._dynamodb = None
        self._table = None
        # In-memory fallback, mirroring the operations service. Keyed by uc-id so a
        # fallback write is still idempotent per use case.
        self._mem: Dict[str, UseCaseLifecycle] = {}
        # Set False by a failed table call so a response can say `live=False` instead of
        # reporting an empty portfolio as a measured one.
        self._table_ok: Optional[bool] = None

    # ── table access ────────────────────────────────────────────────────────

    def _get_table(self):
        if self._table is None and self.table_name:
            if self._dynamodb is None:
                self._dynamodb = aws_clients.resource("dynamodb", self.region)
            self._table = self._dynamodb.Table(self.table_name)
        return self._table

    def _cache_key(self, suffix: str) -> str:
        return f"govern:uclifecycle:{suffix}:{self.table_name}"

    # ── serialisation ───────────────────────────────────────────────────────

    def _to_item(self, lc: UseCaseLifecycle) -> Dict[str, Any]:
        """The whole record as JSON in `data`, plus promoted attributes.

        The promoted attributes are WRITE-ONLY, exactly as in the operations and
        prioritization services: `_from_item` rehydrates from `data` alone, so a promoted
        copy can never become a second, divergent source of truth for the stage. They exist
        so a future server-side filter has something to filter on without parsing JSON.
        """
        return {
            "pk": self.PK_USE_CASE_LIFECYCLE,
            "sk": lc.use_case_id,
            "use_case_id": lc.use_case_id,
            "stage": lc.stage.value,
            "updated_at": lc.updated_at.isoformat(),
            "data": json.dumps(lc.model_dump(mode="json")),
        }

    @staticmethod
    def _from_item(item: Dict[str, Any]) -> Optional[UseCaseLifecycle]:
        """Rehydrate from `data`. Returns None on a row this code cannot parse.

        None rather than raising: one malformed row must not take out the whole portfolio
        read. The caller counts what it could not parse and publishes that count, so a
        corrupt row is visible as a gap rather than as an outage.
        """
        raw = item.get("data")
        if not raw:
            return None
        try:
            return UseCaseLifecycle(**json.loads(raw))
        except Exception:  # noqa: BLE001 - any parse/validation failure is the same gap
            logger.warning(
                "unparseable use-case lifecycle row sk=%s", item.get("sk"), exc_info=True
            )
            return None

    # ── reads ───────────────────────────────────────────────────────────────

    def _load_all(self) -> Tuple[Dict[str, UseCaseLifecycle], int, str]:
        """({uc_id: lifecycle}, unparseable_count, source).

        `source` is TRI-STATE and that is load-bearing, not cosmetic:

        * `"dynamodb"` - the table answered. The result is authoritative.
        * `"memory"`   - no table is CONFIGURED (`table_name` is empty, as in unit tests
          and any environment without the setting). This process's own dict is the
          intended store, so a transition is legitimate and must be allowed.
        * `"unavailable"` - a table IS configured and the call FAILED. The current stage is
          unknown, so a transition must be refused rather than computed from a state this
          process never saw.

        It was a boolean (`answered`) until driving it exposed the conflation: an empty
        `table_name` reported the same `False` as a `ClientError`, so every transition in
        every environment without a table - including the whole unit-test path - was
        refused with a conflict error that blamed a concurrent operator for an absent
        setting. The two states need different answers, so one flag could not carry them.

        A Query on the partition, not a Scan: `pk` is the partition key, so every lifecycle
        row is one Query away. The Plan-side services all Scan because their rows are
        spread across partitions; this one does not have to and should not.
        """
        table = self._get_table()
        if table is None:
            return dict(self._mem), 0, "memory"

        records: Dict[str, UseCaseLifecycle] = {}
        unparseable = 0
        try:
            kwargs: Dict[str, Any] = {
                "KeyConditionExpression": "pk = :pk",
                "ExpressionAttributeValues": {":pk": self.PK_USE_CASE_LIFECYCLE},
            }
            while True:
                resp = table.query(**kwargs)
                for item in resp.get("Items", []):
                    lc = self._from_item(item)
                    if lc is None:
                        unparseable += 1
                        continue
                    records[lc.use_case_id] = lc
                nxt = resp.get("LastEvaluatedKey")
                if not nxt:
                    break
                kwargs["ExclusiveStartKey"] = nxt
            self._table_ok = True
            # MERGED BY RECENCY, not by source, and the previous rule was wrong in a way
            # that made the fallback useless.
            #
            # It was `{**self._mem, **records}` - "a row that reached DynamoDB is
            # authoritative over a copy this process kept when a write failed earlier".
            # Defensible for cross-process correctness, and it meant a failed write was
            # invisible even to the process that made it: with a stored row at Ideation and
            # `put_item` raising, `transition` returned `stage=Prototype, source=memory` and
            # the very next `get_lifecycle` in the same process returned Ideation. The
            # response note claimed "other processes cannot see it", which understated it.
            #
            # `updated_at` decides instead. A fallback row is newer than the stored one it
            # failed to overwrite, so it wins; a stored row written by ANOTHER process after
            # this one's fallback is newer still, so it wins - which is the cross-process
            # property the old rule was reaching for, without blinding this process to its
            # own unwritten state.
            merged = dict(records)
            for uc_id, mem_row in self._mem.items():
                stored = merged.get(uc_id)
                if stored is None or mem_row.updated_at > stored.updated_at:
                    merged[uc_id] = mem_row
            return merged, unparseable, "dynamodb"
        except ClientError:
            logger.warning("use-case lifecycle query failed", exc_info=True)
            self._table_ok = False
            return dict(self._mem), unparseable, "unavailable"

    def all_lifecycles(self) -> Tuple[Dict[str, UseCaseLifecycle], int, str]:
        """Cached `_load_all`. Cached ONLY when the table answered.

        `should_cache` is the honesty hook: an `unavailable` result is returned to this
        caller but never stored, so one transient DynamoDB failure cannot pin the whole
        portfolio to "unreadable" for the length of a TTL window. `memory` is not cached
        either - the dict IS the store, so caching a snapshot of it would serve a stale
        copy of something already in this process.
        """
        (records, unparseable, source), _ = get_or_load(
            self._cache_key("all"),
            _TTL_LIFECYCLE,
            self._load_all,
            should_cache=lambda r: r[2] == "dynamodb",
        )
        return records, unparseable, source

    def get_lifecycle(self, use_case_id: str) -> UseCaseLifecycleResponse:
        """One use case's lifecycle, with the three states kept apart."""
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            return UseCaseLifecycleResponse(
                use_case_id=str(use_case_id),
                stage=None,
                governed=False,
                live=False,
                source="invalid-id",
                note=(
                    f"{str(use_case_id)!r} is not a use-case anchor. An anchor is "
                    "'uc-' followed by exactly 10 lowercase hex characters. No lookup was "
                    "attempted, so this is not a statement about whether the use case exists."
                ),
            )

        records, _unparseable, source = self.all_lifecycles()
        lc = records.get(uc_id)

        if source == "unavailable":
            return UseCaseLifecycleResponse(
                use_case_id=uc_id,
                stage=None,
                governed=False,
                live=False,
                source="unavailable",
                note=(
                    "The lifecycle store could not be read, so whether this use case is "
                    "governed is unknown. This is NOT the same as ungoverned - do not "
                    "render it as 'not started'."
                ),
            )

        if lc is None:
            return UseCaseLifecycleResponse(
                use_case_id=uc_id,
                stage=None,
                governed=False,
                live=source == "dynamodb",
                source=source,
                note=(
                    "This use case has never entered the governed lifecycle. Deliberately "
                    "reported as no stage rather than as 'Ideation': entering the "
                    "lifecycle is a decision somebody records, and defaulting it would "
                    "claim a decision nobody made."
                ),
            )

        return UseCaseLifecycleResponse(
            use_case_id=uc_id,
            stage=lc.stage,
            governed=True,
            history=lc.history,
            days_in_stage=lc.days_in_stage,
            legal_next_stages=sorted(
                LIFECYCLE_TRANSITIONS.get(lc.stage, frozenset()),
                key=lambda s: s.value,
            ),
            live=source == "dynamodb",
            source=source,
            note=(
                None
                if source == "dynamodb"
                else (
                    "Read from this process's in-memory store because no lifecycle table "
                    "is configured. Correct for this process and invisible to every other "
                    "one; it does not survive a restart."
                )
            ),
        )

    # ── writes ──────────────────────────────────────────────────────────────

    def _record_promotion_policy_decision(self, uc_id, current, req) -> None:
        """Evaluate the promotion-readiness policy and RECORD it. Never refuses, never raises.

        ADVISORY BY OPERATOR DECISION (2026-12-01): the mechanism is live, the refusal is
        not. Turning blocking on is an edit to `DEFAULT_DISPOSITIONS` / `STAGE_OVERRIDES`,
        not a code change here.

        THREE PROPERTIES THIS METHOD IS BUILT AROUND, in priority order.

        1. IT CANNOT BREAK A PROMOTION. Everything is inside one `except Exception`. While
           nothing is being enforced, a bug in the policy must not cost an operator a
           transition - that trade reverses the day blocking is enabled, and the `BLOCKING`
           branch below is where the re-raise belongs.
        2. THE SCOPE CHECK RUNS FIRST, BEFORE ANY READ. `policy_scope` is pure dict lookups,
           while `get_readiness` is a real fan-out. Entry, suspension and decommission are
           therefore free, which matters because this sits in a WRITE path and this repo has
           already killed the single-worker backend with a burst of concurrent requests.
        3. THE READ MUST DESCRIBE THE GATE BEING ENTERED. `UseCaseReadinessResponse` carries
           the requirements of `next_stage`, NOT of an arbitrary stage. If the caller is
           moving somewhere other than `next_stage`, those results describe a DIFFERENT gate,
           so they are discarded rather than dispositioned - `decide_promotion` then marks
           every requirement of the real target as unevaluated, which is the honest outcome.
           Passing them through would have graded one gate with another gate's answers.
        """
        try:
            # `Disposition` AS WELL AS `EnforcementMode`, and the omission would have been
            # invisible AND disabling. The refusal branch tests `decision.disposition is not
            # Disposition.ALLOW`; without the import that is a `NameError` raised inside this
            # method's own broad `except Exception`, which would log "promotion policy
            # evaluation failed" and let the transition through. Enforcement would read as
            # configured on every surface and fire never. Third missing-import-on-an-
            # error-path on this branch, and the only one that silently switches a control off.
            from models.govern_enforcement import Disposition, EnforcementMode
            from models.govern_use_case_promotion_policy import (
                decide_promotion,
                enforcement_mode_for,
                policy_scope,
            )

            in_scope, scope_reason = policy_scope(current, req.to_stage)
            if not in_scope:
                logger.info(
                    "promotion policy uc=%s %s->%s mode=advisory disposition=allow "
                    "matched_by=%s (no readiness read performed)",
                    uc_id,
                    getattr(current, "value", None),
                    req.to_stage.value,
                    scope_reason,
                )
                return

            results = []
            stage_matched = False
            readiness_live = False
            try:
                # The SAME factory the route uses, deliberately. Building a second
                # GovernUseCaseGateService here would give it a second TTL cache, and this
                # repo already records the "two gate services pointed at two caches" defect.
                # `include_live_signals` is left at its default: the live fan-out is 38-66s
                # cold, and a promotion must not wait on it. Requirements that need it come
                # back `unmeasurable:not-requested`, which the policy disposes of explicitly.
                from api.routes.govern_use_case_portfolio import get_gate_service

                readiness = get_gate_service().get_readiness(uc_id)
            except Exception:  # noqa: BLE001 - an unreadable gate engine is a POLICY input
                logger.warning("promotion policy: readiness unreadable uc=%s", uc_id,
                               exc_info=True)
                readiness = None

            if readiness is not None:
                readiness_live = bool(getattr(readiness, "live", False))
                stage_matched = getattr(readiness, "next_stage", None) == req.to_stage
                if stage_matched and readiness_live:
                    if getattr(readiness, "requirements_apply", True):
                        results = list(getattr(readiness, "requirements", []) or [])
                    else:
                        # The gate engine says this use case is out of scope for
                        # requirements at all, with a stated reason. Respect it rather than
                        # grading it as a wall of unreadable signals.
                        logger.info(
                            "promotion policy uc=%s %s->%s mode=advisory disposition=allow "
                            "matched_by=requirements-not-applicable reason=%s",
                            uc_id,
                            getattr(current, "value", None),
                            req.to_stage.value,
                            getattr(readiness, "not_applicable_reason", None),
                        )
                        return

            # THE MODE IS DERIVED FROM THE POLICY, NOT HARDCODED, and that is a correctness
            # fix rather than a tidy-up. This read `mode=EnforcementMode.ADVISORY`, so
            # setting a DENY in `STAGE_OVERRIDES` would have computed `would_block=True`,
            # rendered "would block" on the surface, written it to the audit trail - and
            # refused nothing. An operator would have set the dial, seen evidence it was
            # working, and been wrong. One dial now: the table decides both the disposition
            # and whether it is enforced.
            decision = decide_promotion(
                current, req.to_stage, results, mode=enforcement_mode_for(req.to_stage)
            )

            # PERSIST FIRST, THEN LOG. A log line is not an audit trail: it is not queryable
            # per use case, it does not survive log retention, and a counterfactual cannot be
            # computed from it. The durable record is what makes "how many promotions would
            # this policy have refused?" answerable from real traffic.
            from models.govern_use_case_promotion_record import record_from_decision

            record = record_from_decision(
                decision,
                uc_id,
                actor=getattr(req, "actor", None),
                readiness_described_this_gate=bool(stage_matched and readiness_live),
            )
            recorded = self._persist_promotion_decision(record)

            # ONE STRUCTURED LINE PER DECISION as well, because a log is readable when the
            # table is not. `would_block` is the field to count; `unreadable_allowed` is the
            # fail-open rate, which is the number that keeps fail-open honest.
            logger.info(
                "promotion policy uc=%s %s->%s mode=%s disposition=%s would_block=%s "
                "matched_by=%s unreadable_allowed=%s not_evaluated=%s readiness_live=%s "
                "stage_matched=%s requirements=%d decision_id=%s recorded=%s",
                uc_id,
                getattr(current, "value", None),
                req.to_stage.value,
                decision.enforcement_mode.value,
                decision.disposition.value,
                decision.would_block,
                decision.matched_by,
                decision.allowed_on_unreadable_signal,
                ",".join(decision.requirements_not_evaluated) or "-",
                readiness_live,
                stage_matched,
                len(decision.requirements),
                record.decision_id,
                recorded,
            )

            # REFUSE ONLY ON A NON-ALLOW DISPOSITION, and getting this wrong was a real bug
            # that sat here unreachable. The branch tested the MODE alone, so the moment a
            # gate started enforcing it would have refused EVERY transition into that stage -
            # including a fully compliant one - making the gate impassable rather than strict.
            # A branch that has never been reachable has never been right; enabling
            # enforcement is exactly when that gets discovered, which is why the first thing
            # done here was to read it rather than trust it.
            if (
                decision.enforcement_mode is EnforcementMode.BLOCKING
                and decision.disposition is not Disposition.ALLOW
            ):
                # A REFUSAL WE COULD NOT RECORD STILL REFUSES. Refusing is the safe direction,
                # and the operator sees the error in the moment, so it is not an unreviewable
                # refusal - only an unlogged one, which `recorded=False` in the line above
                # states.
                #
                # CHANGED FROM THE FIRST DESIGN, which refused ANY unrecordable decision
                # under BLOCKING, including an ALLOW. That would have made the audit store a
                # single point of failure for governance throughput: one DynamoDB hiccup and
                # no compliant use case can advance. It would also be the first thing an
                # operator disabled, taking the real control with it. An ALLOW now proceeds
                # with `recorded=False` logged loudly, exactly as in advisory mode - a gap in
                # the trail, not a refusal nobody can explain.
                raise PromotionNotReadyError(decision)
        except (PromotionNotReadyError, LifecycleStoreUnavailableError):
            # BOTH are deliberate refusals and must survive the broad handler below. Listing
            # them is not defensive tidiness: `except Exception` written one line later would
            # swallow the very refusals this method exists to raise once blocking is on, and
            # the symptom would be a control that silently permits everything.
            raise
        except Exception:  # noqa: BLE001 - advisory: a policy bug must not cost a transition
            logger.warning(
                "promotion policy evaluation failed uc=%s (transition NOT blocked)",
                uc_id,
                exc_info=True,
            )

    #: Cap on one read of the decision log. A latency guard, not a product limit - the
    #: trail grows with every transition and an unbounded query would eventually dominate
    #: the request. Exceeding it sets `truncated=True`; it is never silently dropped.
    MAX_DECISIONS_READ = 500

    def read_promotion_decisions(
        self, use_case_id: Optional[str] = None, limit: Optional[int] = None
    ) -> "Any":
        """Recorded decisions, newest first, WITH whether the read succeeded.

        `use_case_id` narrows to one use case via `begins_with` on the sort key - which is
        why the key is `<uc-id>#<iso>#<decision-id>` rather than a bare timestamp.

        THE THREE STATES ARE KEPT APART, because two of them produce an empty list:

          * read succeeded, nothing recorded -> `[]`, `decisions_measured=True`. A FINDING:
            no transition has been evaluated yet.
          * read FAILED -> `[]`, `decisions_measured=False`, `truncated=None`. An unanswered
            question, not a measurement.
          * no table configured -> same as a failed read, with a note saying which.

        This repo already shipped the opposite on `GET /govern/enforcement/decisions`, where
        a failed read and an empty log were byte-identical on the wire - on an enforcement
        audit trail, which is the worst place for that ambiguity.
        """
        # `BotoCoreError` is imported HERE as well as in `_persist_promotion_decision`, and
        # that duplication is deliberate rather than untidy: it is referenced in the `except`
        # below, and a name resolved only inside a sibling method is a `NameError` that waits
        # for the first real transport failure to appear. The module imported fine without it.
        from botocore.exceptions import BotoCoreError
        from models.govern_use_case_promotion_record import (
            PK_PROMOTION_DECISION,
            PromotionDecisionLog,
            PromotionDecisionRecord,
        )

        cap = self.MAX_DECISIONS_READ if limit is None else max(1, min(limit, self.MAX_DECISIONS_READ))
        uc_id = normalize_uc_id(use_case_id) if use_case_id else None
        if use_case_id and uc_id is None:
            return PromotionDecisionLog(
                records=[], decisions_measured=False, live=False, truncated=None,
                source="invalid-id",
                note=(
                    f"{str(use_case_id)!r} is not a use-case anchor, so no lookup was "
                    "attempted. This is not a statement about whether decisions exist."
                ),
            )

        table = self._get_table()
        if table is None:
            return PromotionDecisionLog(
                records=[], decisions_measured=False, live=False, truncated=None,
                note="no lifecycle table is configured, so no decision log can be read",
            )

        kwargs: Dict[str, Any] = {
            "KeyConditionExpression": "pk = :pk",
            "ExpressionAttributeValues": {":pk": PK_PROMOTION_DECISION},
            # Newest first: the sort key starts with the use-case id, so this is only a true
            # chronological ordering WITHIN one use case. Across use cases it is
            # lexicographic, which is why the records are re-sorted by `recorded_at` below
            # rather than trusted from the key.
            "ScanIndexForward": False,
            "Limit": cap + 1,  # one extra, purely to detect truncation
        }
        if uc_id is not None:
            kwargs["KeyConditionExpression"] = "pk = :pk AND begins_with(sk, :sk)"
            kwargs["ExpressionAttributeValues"][":sk"] = f"{uc_id}#"

        try:
            resp = table.query(**kwargs)
        except (ClientError, BotoCoreError):
            logger.warning("promotion decision log unreadable", exc_info=True)
            return PromotionDecisionLog(
                records=[], decisions_measured=False, live=False, truncated=None,
                note="the promotion decision log could not be read",
            )

        items = list(resp.get("Items") or [])
        truncated = len(items) > cap
        items = items[:cap]

        records: List[PromotionDecisionRecord] = []
        unparseable = 0
        for item in items:
            try:
                records.append(PromotionDecisionRecord(**json.loads(item["data"])))
            except (KeyError, ValueError, TypeError):
                # NAMED, not dropped silently: a row an operator believes is in the trail
                # must not vanish without a count.
                unparseable += 1
        records.sort(key=lambda r: r.recorded_at, reverse=True)

        notes = []
        if truncated:
            notes.append(
                f"capped at {cap} decisions; there is more history than this, so any count "
                f"derived from it is a FLOOR"
            )
        if unparseable:
            notes.append(f"{unparseable} stored decision(s) could not be parsed and are NOT shown")

        return PromotionDecisionLog(
            records=records,
            decisions_measured=True,
            live=True,
            truncated=truncated,
            note="; ".join(notes) or None,
        )

    def _persist_promotion_decision(self, record) -> bool:
        """Append one decision to the operations table. Returns whether it was WRITTEN.

        SHARES THE OPERATIONS TABLE under its own `pk`, rather than needing a table of its
        own. The argument is `fsi-control-plane-govern-caller-rules`: declared in Terraform,
        never applied, absent in both regions - so a feature keyed to a new table is a feature
        that silently does not exist.

        `sk` is `<uc-id>#<iso-timestamp>#<decision-id>` so one use case's history is a
        `begins_with` query rather than a scan, and so the ordering is chronological without a
        second index. The decision id is in the key because two decisions for one use case can
        share a timestamp at second resolution.

        RETURNS A BOOLEAN RATHER THAN RAISING, because the caller's behaviour differs by mode:
        advisory logs `recorded=False` and proceeds, blocking refuses. No in-memory fallback
        on purpose - a decision log that exists only in this process would report an empty
        history to every other reader, which is the "failed read looks like an empty log"
        defect this record type was shaped to avoid.
        """
        # Deferred, and not for style: `govern_use_case_promotion_record` imports the
        # lifecycle MODEL, and a module-scope import here would close the cycle. Covered by
        # `test_deferred_imports_resolve.py`, which resolves every deferred target in a
        # subprocess - no import gate that reads the module graph can see these.
        from botocore.exceptions import BotoCoreError
        from models.govern_use_case_promotion_record import PK_PROMOTION_DECISION

        table = self._get_table()
        if table is None:
            return False
        try:
            payload = record.model_dump(mode="json")
            table.put_item(
                Item={
                    "pk": PK_PROMOTION_DECISION,
                    "sk": f"{record.use_case_id}#{payload['recorded_at']}#{record.decision_id}",
                    # Promoted attributes are WRITE-ONLY, matching `_to_item`: rehydration
                    # reads `data` alone, so a promoted copy can never become a second,
                    # divergent source of truth. They exist so a future server-side filter
                    # has something to filter on without parsing JSON.
                    "use_case_id": record.use_case_id,
                    "to_stage": record.to_stage.value,
                    "disposition": record.disposition.value,
                    "would_block": record.would_block,
                    "data": json.dumps(payload),
                }
            )
            return True
        except (ClientError, BotoCoreError, TypeError, ValueError):
            logger.warning(
                "promotion decision NOT recorded uc=%s decision=%s",
                record.use_case_id,
                record.decision_id,
                exc_info=True,
            )
            return False

    def transition(
        self, use_case_id: str, req: LifecycleTransitionRequest
    ) -> UseCaseLifecycleResponse:
        """Move a use case to a new stage, or refuse and say why.

        Four refusals, each a different fact and each raised as its own type so the route
        can map them to different status codes:

        * a malformed anchor -> ValueError (422 at the model boundary, before reaching here)
        * a stale caller view -> LifecycleConflictError (409)
        * an illegal move -> LifecycleTransitionError (400)
        * a missing required reason -> ValueError (400)

        The order matters. The conflict check runs BEFORE the legality check, because when
        both are true the conflict is the more useful message: telling someone their move
        is illegal, when the real problem is that the stage moved underneath them, sends
        them to look at the transition table instead of at the board.
        """
        uc_id = normalize_uc_id(use_case_id)
        if uc_id is None:
            raise ValueError(
                f"{str(use_case_id)!r} is not a use-case anchor ('uc-' + 10 lowercase hex)."
            )

        records, _unparseable, source = self.all_lifecycles()
        if source == "unavailable":
            # REFUSE rather than create, and ONLY in this arm. A write computed from an
            # unreadable current state would overwrite a stage this process never saw, and
            # the history entry it appended would assert a `from_stage` that may be false.
            # `memory` deliberately falls through: there the dict IS the store, so the
            # current stage is known exactly and a transition is legitimate.
            raise LifecycleStoreUnavailableError()

        existing = records.get(uc_id)
        current = existing.stage if existing else None

        # ── promotion-readiness policy ──────────────────────────────────────────
        # PLACED HERE, NOT BESIDE THE TOPOLOGY CHECK, and the placement is the whole point.
        # An audit of every path that can mutate a stage found that `is_lifecycle_transition
        # _legal` sits inside the `else:` arm below, so a check written next to it is DEAD
        # CODE for every use case with no existing record - and that arm accepts ANY stage.
        # `POST /{id}/transition` with `to_stage: "Deployed"` on an unknown anchor is a live
        # OPERATOR-role route, which makes it the most reachable path of all. Evaluating
        # above the branch covers both arms.
        #
        # ADVISORY: this RECORDS and never refuses. See `govern_use_case_promotion_policy`.
        self._record_promotion_policy_decision(uc_id, current, req)

        if req.expected_current_stage is not None and req.expected_current_stage != current:
            raise LifecycleConflictError(req.expected_current_stage, current)

        if req.to_stage in STAGES_REQUIRING_REASON and not (req.reason or "").strip():
            raise ValueError(
                f"Moving a use case to {req.to_stage.value!r} requires a reason. Both "
                "terminal stages do: they remove a use case from the portfolio's active "
                "population permanently, and an unexplained row there is a number nobody "
                "can defend in a review."
            )

        now = datetime.utcnow()
        if existing is None:
            # ENTERING the lifecycle. Any stage is a legal entry point, deliberately: a use
            # case that is already deployed and is only now being governed must be
            # recordable at Deployed rather than walked through eleven fictional
            # transitions that never happened. The history makes the entry explicit - its
            # single entry has from_stage=None - so an entry at Deployed is never mistaken
            # for a journey through the stages before it.
            lc = new_lifecycle(uc_id, req.to_stage, req.actor, req.reason)
        else:
            if not is_lifecycle_transition_legal(existing.stage, req.to_stage):
                raise LifecycleTransitionError(existing.stage, req.to_stage)
            lc = existing.model_copy(
                update={
                    "stage": req.to_stage,
                    "updated_at": now,
                    "history": [
                        *existing.history,
                        StageHistoryEntry(
                            stage=req.to_stage,
                            at=now,
                            actor=req.actor,
                            reason=req.reason,
                            from_stage=existing.stage,
                            # Derived here, never taken from the request: a caller must not
                            # be able to label an ordinary step as a promotion.
                            promoted=is_promotion(existing.stage, req.to_stage),
                        ),
                    ],
                }
            )

        table = self._get_table()
        stored = False
        if table is not None:
            try:
                table.put_item(Item=self._to_item(lc))
                stored = True
                self._table_ok = True
            except ClientError:
                logger.warning(
                    "use-case lifecycle write failed uc=%s", uc_id, exc_info=True
                )
                self._table_ok = False
        if not stored:
            self._mem[uc_id] = lc

        invalidate(self._cache_key("all"))

        return UseCaseLifecycleResponse(
            use_case_id=uc_id,
            stage=lc.stage,
            governed=True,
            history=lc.history,
            days_in_stage=lc.days_in_stage,
            legal_next_stages=sorted(
                LIFECYCLE_TRANSITIONS.get(lc.stage, frozenset()), key=lambda s: s.value
            ),
            live=stored,
            source="dynamodb" if stored else "memory",
            note=(
                None
                if stored
                else (
                    "The transition was applied in this process only - the lifecycle table "
                    "did not accept the write, so it will be lost on restart and no other "
                    "process can see it. This process CAN see it: the read path merges the "
                    "fallback by `updated_at`, so the newer unwritten stage wins over the "
                    "stale stored one. Re-apply it once the store is reachable."
                )
            ),
        )

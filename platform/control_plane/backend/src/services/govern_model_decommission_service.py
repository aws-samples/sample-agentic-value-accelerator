"""The model decommission store: OUR retirement decisions, written once and kept.

ONE TABLE, NOT TWO, AND THE REASONING IS NOT "FEWER TABLES IS TIDIER".

A retirement is a decision about a model. So is an approval. The store that already holds
the second one -- `fsi-control-plane-approval-requests`, keyed `resource_kind="model"` +
`resource_id=<canonical model id>` -- already has exactly the right shape, and measured by
boto3 `describe_table` in us-east-2 on 2026-11-03 it holds:

    fsi-control-plane-approval-requests   keys=[('request_id','HASH')]   ItemCount=0   no GSI

Four reasons a second table would have been worse, in descending order of how much they
would have cost:

  1. THE SPINE ALREADY SCANS THIS TABLE. `_fetch_decisions` in
     govern_model_onboarding_service.py needs approvals AND tombstones on every load. One
     table means one scan serves both; two tables doubles the latency of the slowest
     endpoint in the module (33s cold) and doubles the number of reads that can fail
     independently, for no new information.
  2. TWO STORES MEANS TWO ANSWERS TO "DID THE STORE ANSWER". The honesty property this
     module rests on is that a failed read is never a negative finding. Splitting the read
     creates a state where approvals are measured and retirements are not, which every
     consumer then has to handle -- a branch that exists only because of the schema.
  3. APPROVE AND DECOMMISSION ARE ORDERABLE AGAINST EACH OTHER. "Approved in March,
     retired in November" is one timeline. Across two tables it is a join on a timestamp.
  4. A second table is a second provisioning step, a second region-resolution site, and a
     second place for the region to be wrong. `table_region()`'s own docstring records that
     this repo ALREADY has tables reached on two different region resolutions from
     different routes, which is a split control plane rather than a relocation.

So: a `decision_type` discriminator. `"approve"` (or absent, for the rows the generic
`POST /approval-requests` writes) and `"decommission"`.

WHAT THAT COSTS, STATED RATHER THAN DISCOVERED LATER. Rows in this table are read by
`api/routes/approval_requests.py` -- `GET /approval-requests/list` and
`GET /approval-requests/summary/counts` -- which scan it and return everything. A
decommission row would have appeared in the Approval Queue as a mystery item and inflated
`summary_counts.total`. Both now filter on `decision_type`; see `is_queue_row` below, which
is the single predicate they share with this module so the two cannot drift. The
approve/deny/cancel path needed no change and that was verified rather than assumed:
`_record_decision` 409s on any row whose `status != "pending"`, and these are written
`status="decommissioned"`.

WHY A SCAN IS ACCEPTABLE, AND WHAT BOUNDS IT. The table is `request_id` HASH with NO GSI,
so there is no index on `resource_kind`, on `decision_type`, or on anything else -- a Scan
is the only way to enumerate decisions, and adding a GSI is a Terraform change outside this
module (and `modules/dynamodb` is a known trap in this repo: it manages tables nothing
reads, while the live `fsi-control-plane-*` tables are declared inline in
`environments/dev/main.tf` with zero GSIs). At the expected volume -- one row per model
decision, so a few hundred over the life of the estate against an estate of ~134 models --
a Scan is a single 1MB page. It is bounded at `_SCAN_MAX_PAGES` pages regardless, and the
result says `truncated` when the bound is hit so `total` reads as a FLOOR rather than a
total. Past a few thousand decisions this needs a GSI on `decision_type`; that is the
trigger, written down here so it is a decision and not a surprise.

IDEMPOTENCY: ONE TOMBSTONE PER MODEL, BY CONSTRUCTION. `decision_id_for(model_id)` is a
pure function of the canonical model id, and the put is conditional on
`attribute_not_exists(request_id)`. A retry -- identical payload or not -- therefore
cannot create a second row, which matters more here than on a typical write path: a
duplicate tombstone would inflate the retired-model count, and that count is the headline
number of the register. The first decision stands; see the v1 limitation on
`ModelDecommissionRecord`.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core.model_decision_store import (
    DECISION_TYPE_APPROVE,
    DECISION_TYPE_DECOMMISSION,
    RESOURCE_KIND_MODEL,
    is_queue_row,
)
from core.model_id import canonical_model_id
from models.govern_model_decommission import (
    DecommissionUsageSnapshot,
    ModelDecommissionPlan,
    ModelDecommissionRecord,
    ModelDecommissionRegister,
    ModelDecommissionRequest,
    ModelDecommissionResult,
)

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# The vocabulary. Every literal that crosses a store or an API boundary lives here so a
# reader and a writer cannot disagree about it.
# ---------------------------------------------------------------------------

# `DECISION_TYPE_APPROVE`, `DECISION_TYPE_DECOMMISSION`, `RESOURCE_KIND_MODEL` and
# `is_queue_row` are imported from `core.model_decision_store` above and RE-EXPORTED here.
#
# They used to be defined in this module, which was right while there were two kinds of row
# and one writer of the non-queue kind. The model change log added a third kind and a second
# writer, and `is_queue_row`'s old body -- `(decision_type or "approve") != "decommission"`
# -- would have classed every change row as a queue row. A one-value exclusion extended by a
# second writer is exactly how two readers of one table come to disagree, so the vocabulary
# and the predicate moved to a module both writers own.
#
# Re-exported rather than relocated-and-repointed because `is_queue_row` and these constants
# are imported from HERE by tests and by api/routes/approval_requests.py's history; breaking
# those imports would have been a wide, mechanical diff with no behavioural content.

#: Terminal `status` for a tombstone. NOT one of `approval_requests.STATUSES`, on purpose:
#: a retirement is never pending, never awaiting a vote, and must not be approvable. The
#: 409 in `_record_decision` (status != "pending") is what enforces that, and it needed no
#: change to do so.
DECOMMISSION_STATUS = "decommissioned"

#: `action` on the stored row.
DECOMMISSION_ACTION = "decommission"

#: `action` on the AUDIT event. The reporting filter, published in the register response
#: so a surface does not have to guess it.
AUDIT_ACTION = "model-decommission"

#: Prefix of the deterministic key. Readable on purpose -- an examiner reading the raw
#: DynamoDB item should be able to see which model a row is about without a lookup table,
#: and a model id is not a secret (`canonical_model_id` has already stripped any ARN,
#: which is what removes the account id).
DECISION_ID_PREFIX = "mdec-"

#: Pages of Scan to walk before giving up and declaring the result a floor. 20 pages is
#: ~20MB, which is four orders of magnitude above the expected volume; the bound exists so
#: a misconfigured table pointing at something enormous degrades honestly instead of
#: hanging the endpoint. The loop this read replaced (the spine's own `_fetch_approvals`,
#: now `_fetch_decisions`, which delegates here) was an unbounded `while True`.
_SCAN_MAX_PAGES = 20

#: Current stored schema version. Bumped only when a reader must branch.
SCHEMA_VERSION = 1

#: Newest audit events the reconciliation reads. `GovernAuditService.query_events` applies
#: this as a server-side `Limit` over a newest-first single-partition query, so it is a
#: WINDOW, not a filter: a retirement older than the newest `_AUDIT_SCAN_LIMIT` CONFIG
#: events falls outside it and its audit row cannot be found, making `audit_backed` a
#: FLOOR. The register's note says so whenever the window could be binding. Measured
#: 2026-11-03: the live `fsi-control-plane-govern-audit` table holds 102 items in total, so
#: the window is two orders of magnitude clear of binding today -- but "not binding today"
#: is not the same as "cannot bind", which is why it is disclosed rather than assumed away.
_AUDIT_SCAN_LIMIT = 1000


def _invalidate_onboarding_spine(cid: str, what: str) -> None:
    """Drop the cached onboarding spine after a retirement write. NEVER RAISES.

    THE DEFECT CLASS, measured on 2026-11-12 against the approval path next door: a
    governance decision landed in DynamoDB and `GET /govern/models/onboarding` went on
    serving the pre-write answer, which read as a FAILED WRITE rather than as a stale read.
    A retirement is the same shape with a wider blast radius, because a tombstone is a
    member of the spine's population union rather than just a flag on a row.

    THE IMPORT IS LAZY, and not for startup cost. `govern_model_onboarding_service`
    imports THIS module -- inside `_fetch_decisions`, so that the writer of a retirement
    and the reader of it cannot disagree about the discriminator -- and a module-level
    import back would make the pair a cycle the moment anybody hoisted that one.

    Swallowed and logged, because the retirement has already landed: the record is on file
    whether or not a process-local cache was tidied, and a 500 here would report a
    successful, idempotent, audited write as a failure.
    """
    try:
        from services.govern_model_onboarding_service import invalidate_onboarding_cache

        dropped = invalidate_onboarding_cache()
        logger.info(
            "Model %s for %r dropped %d cached onboarding spine key(s)", what, cid, dropped
        )
    except Exception as e:  # noqa: BLE001 - the record already landed; see the docstring
        logger.warning(
            "Model %s for %r did NOT invalidate the onboarding spine cache (%s: %s), so "
            "/govern/models/onboarding may keep listing it as a live candidate for up to "
            "its TTL", what, cid, type(e).__name__, e,
        )


def _invalidate_drift_cache(cid: str, what: str) -> None:
    """Drop the cached evaluation-drift response after a retirement write. NEVER RAISES.

    A SECOND CACHE IN FRONT OF A FIXED ONE REINSTATES THE DEFECT IT FIXED, which is the
    whole reason this exists separately from the helper above.
    `services/govern_model_drift_service.py` keeps its OWN 600s cache over a response whose
    population it reads out of the spine, and it EXCLUDES rows with
    `decommissioned is True`. So after the spine-cache fix landed the two surfaces
    disagreed in a new place: `/govern/models/onboarding` reported the model retired
    immediately, and `/govern/model-drift` went on serving its pre-retirement answer for
    up to its own TTL. For a model with no evaluation history that means publishing it as a
    live row that needs one, counted in `models_total`, in `drift_never_evaluated` and in
    the staleness roll-up -- growing a defect count by retiring a model, the exact
    inversion the exclusion was added to prevent. For a model WITH evaluation history the
    row survives by design and its metadata should go null; stale, it keeps claiming the
    model is in production use. See `invalidate_drift_cache` for both arms.

    SEPARATE FROM `_invalidate_onboarding_spine`, NOT MERGED INTO IT, so that a failure of
    either drop cannot skip the other. Each is best-effort around a write that has already
    landed.

    THE IMPORT IS LAZY for the same reason as the one above: the drift service imports the
    onboarding service, which imports THIS module, so a module-level import back would
    close a cycle the moment anybody hoisted one of those.

    Swallowed and logged, because the retirement has already landed: a 500 here would
    report a successful, idempotent, audited write as a failure.
    """
    try:
        from services.govern_model_drift_service import invalidate_drift_cache

        dropped = invalidate_drift_cache()
        logger.info(
            "Model %s for %r dropped %d cached drift key(s)", what, cid, dropped
        )
    except Exception as e:  # noqa: BLE001 - the record already landed; see the docstring
        logger.warning(
            "Model %s for %r did NOT invalidate the model-drift cache (%s: %s), so "
            "/govern/model-drift may keep listing it as a live row needing an evaluation "
            "for up to its TTL", what, cid, type(e).__name__, e,
        )


def decision_id_for(model_id: str) -> str:
    """The deterministic decision id for a model. PURE -- no clock, no uuid, no I/O.

    This is the `clientRequestToken`-equivalent for this write path, and determinism is
    what makes a retry safe: the id is a function of the canonical model id alone, so the
    SAME model always maps to the SAME DynamoDB key and a conditional put is the whole
    idempotency mechanism.

    DELIBERATELY NOT derived from the reason or the timestamp. Including either would make
    "retire model X" with a corrected reason land as a SECOND tombstone for one model,
    which would inflate the retired-model count -- the one number this register exists to
    publish. The trade is that v1 cannot correct a recorded reason; that limitation is
    stated on the record model rather than hidden behind a key that silently permits
    duplicates.
    """
    return f"{DECISION_ID_PREFIX}{canonical_model_id(model_id)}"


def _as_int(value: Any) -> Optional[int]:
    """DynamoDB numbers arrive as `Decimal` through the resource API. None stays None.

    `is None` rather than falsiness: a stored 0 invocation count is a real measurement and
    must survive the round trip as 0, not become null.
    """
    if value is None or isinstance(value, bool):
        return None if value is None else int(value)
    if isinstance(value, Decimal):
        return int(value)
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _as_bool(value: Any) -> Optional[bool]:
    """Tri-state. A stored absence must come back as None, never as False."""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, Decimal):
        return bool(int(value))
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("true", "1"):
            return True
        if low in ("false", "0"):
            return False
        return None
    return bool(value)


def _clean(value: Optional[str], limit: int) -> Optional[str]:
    if value is None:
        return None
    out = str(value).strip()[:limit]
    return out or None


def record_from_item(item: Dict[str, Any]) -> Optional[ModelDecommissionRecord]:
    """Parse one stored tombstone. Returns None for a row that is not one.

    Tolerant of a missing `decided_at` or a missing snapshot -- a malformed row is still
    evidence that a decision was made, and dropping it would UNDERCOUNT retirements, which
    on this register is the flattering direction.

    THE `decision_type` TEST IS POSITIVE, NOT A NEGATION OF `is_queue_row`. It used to be
    `if is_queue_row(item): return None`, which was sound while "not a queue row" and "a
    retirement" were the same thing. They stopped being the same thing on 2026-11-04, when
    the model change log added a third `decision_type` to this table: a `model_change` row
    is not a queue row either, so the negation alone would have parsed every change log
    entry AS A RETIREMENT and inflated the register's headline count with them. A positive
    discriminator test cannot acquire that defect when a fourth kind is added.
    """
    if (str(item.get("decision_type") or "")).strip().lower() != DECISION_TYPE_DECOMMISSION:
        return None
    cid = canonical_model_id(item.get("resource_id") or "")
    if not cid:
        return None

    snap_raw = item.get("observed_at_decision") or {}
    snapshot = None
    if isinstance(snap_raw, dict) and snap_raw:
        snapshot = DecommissionUsageSnapshot(
            observed_at=_clean(snap_raw.get("observed_at"), 64),
            invocations_measured=_as_bool(snap_raw.get("invocations_measured")),
            invocations=_as_int(snap_raw.get("invocations")),
            in_use=_as_bool(snap_raw.get("in_use")),
            window_hours=_as_int(snap_raw.get("window_hours")),
        )

    return ModelDecommissionRecord(
        decision_id=str(item.get("request_id") or decision_id_for(cid)),
        model_id=cid,
        display_name=_clean(item.get("resource_label"), 240),
        # A stored row with an empty reason should not be silently prettified: the
        # placeholder NAMES the defect so it is findable, rather than rendering blank.
        reason=_clean(item.get("reason"), 2000) or "(no reason recorded on this row)",
        actor=_clean(item.get("decided_by") or item.get("requested_by"), 240) or "unknown",
        decided_at=_clean(item.get("decided_at") or item.get("created_at"), 64),
        successor_model_id=_clean(item.get("successor_model_id"), 400),
        audit_event_id=_clean(item.get("audit_event_id"), 120),
        observed_at_decision=snapshot,
        schema_version=_as_int(item.get("schema_version")) or SCHEMA_VERSION,
    )


class ModelDecisions:
    """The result of ONE scan of the decision store: approvals and tombstones together.

    Not a dataclass only because it carries a derived accessor the spine wants. The two
    `measured` facts are the SAME fact -- one read produced both -- and that is said out
    loud rather than implied, because publishing two independent-looking flags off one read
    is how a consumer comes to believe it has two reads.
    """

    __slots__ = ("approvals", "decommissions", "measured", "truncated", "store")

    def __init__(
        self,
        approvals: Dict[str, bool],
        decommissions: Dict[str, ModelDecommissionRecord],
        measured: bool,
        truncated: bool,
        store: Optional[str],
    ) -> None:
        self.approvals = approvals
        self.decommissions = decommissions
        self.measured = measured
        self.truncated = truncated
        self.store = store


class GovernModelDecommissionService:
    """Reads and (only on an explicit confirmed apply) writes model retirement decisions.

    `region` is the GOVERNED region, used solely to name the context a decision was taken
    in. The decision STORE's region is resolved independently through
    `region_config.table_region("APPROVAL_REQUESTS")`, which is the same resolution the
    onboarding spine's reader uses -- and that identity is load-bearing. A writer that
    resolved the region differently from the reader would put a tombstone in a table the
    register cannot see, and the register would then truthfully report "the store answered
    and holds no retirement decisions" over a decision that had definitely been written.
    """

    def __init__(self, region: str = "us-east-1"):
        self.region = region

    # ------------------------------------------------------------------
    # Store plumbing
    # ------------------------------------------------------------------

    @staticmethod
    def table_name() -> str:
        from core.config import settings

        return getattr(settings, "APPROVAL_REQUESTS_TABLE_NAME", "") or ""

    @staticmethod
    def table_region() -> str:
        from core.region_config import table_region

        return table_region("APPROVAL_REQUESTS")

    def _table(self):
        """A fresh handle per call, NOT a process-lifetime memo.

        `aws_clients.process_cached` would hold assumed credentials statically under a
        scoped role and start raising ExpiredToken ~50 minutes in -- the reason
        `approval_requests._table()` documents the same choice. This path is called at most
        once per endpoint hit, so construction cost is irrelevant beside that.
        """
        from core import aws_clients

        return aws_clients.resource("dynamodb", self.table_region()).Table(self.table_name())

    # ------------------------------------------------------------------
    # READ: one scan, both decision kinds
    # ------------------------------------------------------------------

    def scan_model_decisions(self) -> ModelDecisions:
        """Every `resource_kind="model"` decision in the store, split by `decision_type`.

        AN UNPROVISIONED STORE IS UNKNOWN, NOT EMPTY. `APPROVAL_REQUESTS_TABLE_NAME`
        defaults to `""` (core/config.py), in which case this returns `measured=False` and
        every downstream `approved` / `decommissioned` is None. Returning empty dicts with
        `measured=True` would publish "nothing is approved and nothing was retired" as a
        measured finding about an estate where no decision can be RECORDED at all.
        """
        approvals: Dict[str, bool] = {}
        decommissions: Dict[str, ModelDecommissionRecord] = {}

        name = self.table_name()
        if not name:
            return ModelDecisions(
                approvals, decommissions, False, False, "decision-store-not-configured"
            )

        rows: List[Dict[str, Any]] = []
        truncated = False
        try:
            table = self._table()
            key = None
            for _page in range(_SCAN_MAX_PAGES):
                kwargs = {"ExclusiveStartKey": key} if key else {}
                resp = table.scan(**kwargs)
                rows.extend(resp.get("Items", []) or [])
                key = resp.get("LastEvaluatedKey")
                if not key:
                    break
            else:
                # The for-else fires only when the page budget was exhausted without the
                # scan finishing. `total` is a floor from here on.
                truncated = bool(key)
        except (ClientError, BotoCoreError) as e:
            logger.warning("Decommission: decision store read failed: %s", type(e).__name__)
            return ModelDecisions(approvals, decommissions, False, False, None)
        except Exception as e:  # noqa: BLE001 - a broken store read must degrade, not 500
            logger.warning("Decommission: decision store read failed: %s", type(e).__name__)
            return ModelDecisions(approvals, decommissions, False, False, None)

        for r in rows:
            if (r.get("resource_kind") or "") != RESOURCE_KIND_MODEL:
                continue
            cid = canonical_model_id(r.get("resource_id") or "")
            if not cid:
                continue
            if is_queue_row(r):
                approved = (r.get("status") or "").lower() == "approved"
                # Any approval wins over a pending/denied row for the same model: the
                # question this column answers is "is there a recorded approval", and a
                # later denial does not erase an earlier approval having existed. A
                # supersession model would need an explicit decided_at ordering the
                # store's v1 schema does not guarantee.
                approvals[cid] = approvals.get(cid, False) or approved
                continue
            rec = record_from_item(r)
            if rec is None:
                continue
            prev = decommissions.get(cid)
            # The conditional put makes a duplicate impossible for rows this module wrote.
            # A duplicate can still arrive by a hand-written item, and then the EARLIEST
            # decision is the one on file -- the record is append-only, so the first
            # decision is the decision, and `or` on a missing timestamp keeps the
            # comparison total.
            if prev is None or (rec.decided_at or "") < (prev.decided_at or ""):
                decommissions[cid] = rec

        return ModelDecisions(approvals, decommissions, True, truncated, "approval-store")

    # ------------------------------------------------------------------
    # PLAN
    # ------------------------------------------------------------------

    def build_plan(
        self,
        req: ModelDecommissionRequest,
        *,
        context: Optional[Dict[str, Any]] = None,
        decisions: Optional[ModelDecisions] = None,
    ) -> ModelDecommissionPlan:
        """What an apply would write, plus the live context for the decision. NO WRITES.

        `context` is supplied by the CALLER (the route reads the onboarding spine for it)
        rather than fetched here, and that is a dependency direction, not laziness: the
        spine imports this service for its decision read, so a read back the other way
        would be an import cycle.

        `context=None` is NOT the same as an empty context. None means the caller could not
        read the spine at all, which sets `context_measured=False` and leaves every live
        field null -- so the plan says "I cannot tell you whether this model is in
        production" instead of implying it is not.
        """
        cid = canonical_model_id(req.model_id)
        successor = canonical_model_id(req.successor_model_id or "") or None
        did = decision_id_for(cid)
        name = self.table_name()

        blocking: List[str] = []
        warnings: List[str] = []

        if not cid:
            blocking.append(
                f"'{req.model_id}' does not reduce to a canonical model id, so there is no "
                "join key to record a decision against."
            )
        if not name:
            blocking.append(
                "APPROVAL_REQUESTS_TABLE_NAME is unset, so no decision can be RECORDED. "
                "This is the same reason the onboarding spine reports approval state as "
                "unknown rather than negative."
            )
        if successor and successor == cid:
            blocking.append(
                "The successor is the same model as the one being retired, which would "
                "record a model as its own replacement."
            )

        if decisions is None:
            decisions = self.scan_model_decisions()
        existing = decisions.decommissions.get(cid) if decisions.measured else None
        already = existing is not None
        if not decisions.measured and name:
            warnings.append(
                "the decision store did not answer, so this plan cannot tell you whether a "
                "retirement is ALREADY recorded for this model. The conditional put makes "
                "an apply safe regardless -- it will report the existing record rather "
                "than overwrite it."
            )

        ctx = context or {}
        context_measured = context is not None
        in_use = ctx.get("in_use")
        invocations = ctx.get("invocations")
        window = ctx.get("invocation_window_hours")

        if not context_measured:
            warnings.append(
                "the live context read did not answer, so whether this model is in "
                "PRODUCTION USE is UNKNOWN. It is not known to be unused."
            )
        elif in_use is True:
            # THE WARNING THIS WHOLE PLAN ARM EXISTS FOR. Both numbers, per the standing
            # rule that a count never travels without its denominator.
            warnings.append(
                f"THIS MODEL IS IN PRODUCTION USE: {invocations} invocation(s) in the last "
                f"{window} hours, per the /aws/bedrock/model-invocations log group. "
                "Retiring it records a decision; it does NOT stop the traffic."
            )
        elif in_use is None:
            warnings.append(
                "the invocation read did not answer, so production use is UNKNOWN for this "
                "model -- null, not zero."
            )

        if successor and ctx.get("known_model_ids") is not None:
            if successor not in set(ctx.get("known_model_ids") or []):
                warnings.append(
                    f"the named successor '{successor}' is not in the current model "
                    "population. Not blocking -- a successor may be a model this account "
                    "cannot yet see, or not a Bedrock model at all -- but it is also what a "
                    "typo looks like."
                )

        item = None
        if cid and name:
            item = self._build_item(
                cid=cid,
                display_name=_clean(ctx.get("display_name"), 240) or cid,
                reason=req.reason,
                successor=successor,
                actor="<resolved at apply time>",
                decided_at="<stamped at apply time>",
                context=ctx if context_measured else None,
            )

        return ModelDecommissionPlan(
            model_id=cid or req.model_id,
            decision_id=did,
            table_name=name or None,
            table_region=self.table_region() if name else None,
            item=item,
            writes=0 if (blocking or already) else 1,
            already_recorded=already,
            existing=existing,
            in_catalog=ctx.get("in_catalog"),
            lifecycle=ctx.get("lifecycle"),
            eol_date=ctx.get("eol_date"),
            in_use=in_use,
            invocations=invocations,
            invocation_window_hours=window,
            context_measured=context_measured,
            blocking=blocking,
            warnings=warnings,
        )

    def _build_item(
        self,
        *,
        cid: str,
        display_name: str,
        reason: str,
        successor: Optional[str],
        actor: str,
        decided_at: str,
        context: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        """The literal stored item.

        Shared by the plan and the apply, so the dry run shows the item that gets written
        rather than a description of it -- if these were two code paths, the only thing a
        reviewer could verify is that somebody wrote both carefully.

        WHAT THE PLAN CANNOT SHOW, said precisely rather than glossed: six values are not
        known until the apply runs -- `decided_by` / `requested_by` (resolved from the
        authenticated caller), and `decided_at` / `created_at` / `updated_at` /
        `observed_at_decision.observed_at` (one timestamp, stamped once). The plan passes
        explicit `<resolved at apply time>` / `<stamped at apply time>` placeholders for
        them, which is why they read as placeholders rather than as plausible values a
        reviewer might take for real. Every other field -- including the reason, the
        successor, the key and the usage snapshot -- is byte-identical between the two arms.

        The queue-compatible fields (`created_at`, `updated_at`, `status`, `requested_by`,
        `action`) are populated even though `is_queue_row` excludes this row from the
        queue: an unfiltered future reader of this table gets a well-formed row rather than
        one with holes in it.

        NO AWS LIFECYCLE FACTS. `lifecycle`, `eol_date` and `legacy_at` are deliberately
        absent -- they are read live from `list_foundation_models` and a copy here would be
        a second source for a date AWS can move.
        """
        snapshot: Dict[str, Any] = {
            "observed_at": decided_at,
            # The flag is stored even when the read failed, because "the operator retired
            # this model while blind to its usage" is itself a finding an examiner wants.
            "invocations_measured": bool((context or {}).get("invocations_measured")),
            "window_hours": (context or {}).get("invocation_window_hours"),
            "in_use": (context or {}).get("in_use"),
            "invocations": (context or {}).get("invocations"),
        }
        return {
            "request_id": decision_id_for(cid),
            "decision_type": DECISION_TYPE_DECOMMISSION,
            "schema_version": SCHEMA_VERSION,
            "resource_kind": RESOURCE_KIND_MODEL,
            "resource_id": cid,
            "resource_label": display_name,
            "action": DECOMMISSION_ACTION,
            "status": DECOMMISSION_STATUS,
            "reason": reason,
            "successor_model_id": successor or "",
            "decided_by": actor,
            "decided_at": decided_at,
            # `requested_by` and `created_at` mirror the approval rows so a generic reader
            # attributes and sorts this row correctly.
            "requested_by": actor,
            "created_at": decided_at,
            "updated_at": decided_at,
            "decided_in_region": self.region,
            "observed_at_decision": snapshot,
            # The one-element decision list, same shape `_record_decision` appends, so an
            # examiner reading either kind of row finds the decision in the same place.
            "decisions": [
                {
                    "by": actor,
                    "outcome": DECOMMISSION_STATUS,
                    "comment": reason,
                    "at": decided_at,
                }
            ],
            "audit_event_id": "",
        }

    # ------------------------------------------------------------------
    # APPLY
    # ------------------------------------------------------------------

    def apply(
        self,
        req: ModelDecommissionRequest,
        *,
        actor: str,
        context: Optional[Dict[str, Any]] = None,
        spine: Any = None,
        before: Optional[Any] = None,
    ) -> ModelDecommissionResult:
        """Record the retirement, then its audit event, then its change-log entry.

        `spine` and `before` exist only for the CHANGE LOG entry this now auto-writes, and
        both are passed in rather than read here. The route has already loaded the
        onboarding spine for its own plan, and reading it again would double the latency of
        the slowest endpoint in the module (33s cold) for data the caller is holding. `before`
        is a `models.govern_model_change.ModelStateSnapshot`, typed `Any` so this module does
        not import the change models just to annotate a pass-through parameter.

        BOTH DEFAULT TO None, AND THAT IS NOT SILENT. A service-level caller that omits them
        still gets a change-log entry; it simply carries no pre-change state, and the entry's
        own `state_capture_note` says so. A null snapshot with a stated reason is a finding; a
        null snapshot with no reason is a hole.

        ORDER, AND WHY IT IS THIS WAY. The DynamoDB put happens FIRST and the audit append
        second, best-effort. Reversing them would allow an examiner-facing audit row
        claiming a retirement that never landed -- a forged record is worse than a missing
        one. With this order the worst case is a recorded retirement whose audit row is
        only buffered, and the response SAYS SO via `audit_durable`.

        The response is honest about a no-op: `already_recorded` with `applied=false`. An
        apply that found the record already there did not write anything and must not claim
        it did.
        """
        plan = self.build_plan(req, context=context)
        note_parts: List[str] = []

        if plan.blocking:
            return ModelDecommissionResult(
                applied=False, dry_run=False, plan=plan, record=plan.existing,
                live=False, source="model-decommission-store",
                note="apply refused: " + "; ".join(plan.blocking),
            )

        if plan.already_recorded:
            return ModelDecommissionResult(
                applied=False, dry_run=False, plan=plan, record=plan.existing,
                live=True, source="model-decommission-store",
                note=(
                    f"a retirement decision is already on file for {plan.model_id} "
                    f"(decision {plan.decision_id}); nothing was written. The record is "
                    "append-only and the earlier decision stands."
                ),
            )

        cid = canonical_model_id(req.model_id)
        now = datetime.now(timezone.utc).isoformat()
        item = self._build_item(
            cid=cid,
            display_name=_clean((context or {}).get("display_name"), 240) or cid,
            reason=req.reason,
            successor=canonical_model_id(req.successor_model_id or "") or None,
            actor=actor,
            decided_at=now,
            context=context,
        )

        try:
            self._table().put_item(
                Item=item,
                # THE IDEMPOTENCY MECHANISM. A retry of this call re-derives the same
                # `request_id` and lands here, where the condition fails -- so a double
                # submit cannot create a second tombstone and cannot inflate the retired
                # count.
                ConditionExpression="attribute_not_exists(request_id)",
            )
        except ClientError as e:
            if (e.response.get("Error", {}).get("Code") or "") == "ConditionalCheckFailedException":
                # The record appeared between the plan and the put -- a concurrent apply.
                # Re-read so the caller gets the record that actually won, rather than the
                # one it tried to write.
                #
                # INVALIDATE HERE TOO, even though THIS call wrote nothing: a tombstone
                # that was not on file when `build_plan` read the store now is, so any
                # cached spine in this process predates it. The condition failing is proof
                # the row exists, which is the only fact the cache needs.
                #
                # BOTH PROJECTIONS, for the same reason: the drift surface excludes
                # retired rows out of its own separately-cached response, so dropping only
                # the spine leaves /govern/model-drift publishing a model this process has
                # just proven was retired.
                _invalidate_onboarding_spine(cid, "concurrent retirement")
                _invalidate_drift_cache(cid, "concurrent retirement")
                fresh = self.scan_model_decisions().decommissions.get(cid)
                return ModelDecommissionResult(
                    applied=False, dry_run=False, plan=plan, record=fresh,
                    live=True, source="model-decommission-store",
                    note=(
                        "a retirement decision for this model was written concurrently, so "
                        "this call wrote nothing. The decision on file is the one returned."
                    ),
                )
            logger.warning(
                "Decommission: put_item failed for %s: %s", plan.decision_id, type(e).__name__
            )
            return ModelDecommissionResult(
                applied=False, dry_run=False, plan=plan, record=None,
                live=False, source="model-decommission-store",
                note=f"the decision store rejected the write ({type(e).__name__}); nothing was recorded",
            )
        except Exception as e:  # noqa: BLE001
            logger.warning(
                "Decommission: put_item failed for %s: %s", plan.decision_id, type(e).__name__
            )
            return ModelDecommissionResult(
                applied=False, dry_run=False, plan=plan, record=None,
                live=False, source="model-decommission-store",
                note=f"the decision store could not be written ({type(e).__name__}); nothing was recorded",
            )

        # THE TOMBSTONE IS NOW VISIBLE TO EVERY SURFACE THAT PROJECTS THE SPINE. A
        # retirement is the write with the widest reach into the cached response: the
        # tombstone is a member of the population union, so it moves `rows`,
        # `funnel.decommissioned`, `funnel.population_rows` AND `funnel.total` (downwards)
        # at once. Without this, `/onboarding` went on listing the model as a live
        # candidate for up to the spine's 600s TTL -- and the register at
        # `/decommissions`, which reads the store directly, disagreed with it the whole
        # time.
        #
        # AFTER the put, BEFORE the audit append: the audit write is best-effort and may
        # fail, and a retirement whose audit row did not land is still a retirement the
        # spine must show.
        #
        # AND THE DRIFT PROJECTION, which has its own 600s cache over its own population.
        # Dropping only the spine was the state of this line until 2026-11-12, and it left
        # `/govern/model-drift` serving its pre-retirement answer -- for a never-evaluated
        # model, still counting it in `models_total` and `drift_never_evaluated`, so the
        # act of retiring a model GREW a defect count on one surface while shrinking it on
        # the other.
        _invalidate_onboarding_spine(cid, "retirement")
        _invalidate_drift_cache(cid, "retirement")

        record = record_from_item(item)
        audit_event_id, audit_durable = self._append_audit(
            record=record, plan=plan, actor=actor
        )
        audit_linked: Optional[bool] = None
        if audit_event_id:
            audit_linked = self._link_audit(plan.decision_id, audit_event_id)
            if record is not None:
                record = record.model_copy(update={"audit_event_id": audit_event_id})
            if audit_durable is False:
                note_parts.append(
                    "the retirement IS recorded, but its audit event only reached the "
                    "in-memory buffer and will be lost on the next restart"
                )
            if audit_linked is False:
                note_parts.append(
                    "the back-link from the record to the audit event did not land; the "
                    f"audit event itself carries evidence=\"decision_id={plan.decision_id}\", "
                    "so the two remain joinable from the audit side"
                )
        else:
            note_parts.append(
                "NO AUDIT EVENT WAS APPENDED for this retirement, so it is recorded in the "
                "decision store and absent from the examiner-facing audit log"
            )

        # THE CHANGE LOG ENTRY. A retirement is a change, and until 2026-11-04 nothing in
        # this backend recorded one: the register answers "what did we retire", and only the
        # change log answers "what changed, when, in what order, and what state did it
        # leave". This is the first of the two auto-writes, and it runs AFTER the audit
        # append so it can back-link to that event rather than appending a second one for a
        # single decision.
        change = self._record_change(
            record=record, plan=plan, actor=actor, spine=spine, before=before,
            audit_event_id=audit_event_id,
        )
        if change is not None and change.note:
            note_parts.append(change.note)

        if plan.warnings:
            note_parts.extend(plan.warnings)

        return ModelDecommissionResult(
            applied=True, dry_run=False, plan=plan, record=record,
            audit_event_id=audit_event_id,
            audit_durable=audit_durable,
            audit_linked=audit_linked,
            change_record_id=(change.change_id if change is not None else None),
            change_recorded=(change.written if change is not None else False),
            live=True, source="model-decommission-store + govern-audit + model-change-log",
            note="; ".join(note_parts) if note_parts else None,
        )

    def _record_change(
        self,
        *,
        record: Optional[ModelDecommissionRecord],
        plan: ModelDecommissionPlan,
        actor: str,
        spine: Any,
        before: Optional[Any],
        audit_event_id: Optional[str],
    ) -> Optional[Any]:
        """Auto-write the `decommissioned` entry in the model change log. NEVER RAISES.

        IDEMPOTENT ON THE DECISION. The change id is
        `change_id_for(model_id, DECOMMISSIONED, cause_id=decision_id)`, and the decision id
        is itself a pure function of the canonical model id -- so a retried apply (which
        this method is never reached by, because `already_recorded` short-circuits above)
        and a concurrent one both land on the same key behind the same
        `attribute_not_exists(request_id)` condition. Two locks on one row, which is right:
        a duplicated change-log entry would double-count a single retirement on the one
        timeline that is supposed to say what happened.

        BACK-LINKS RATHER THAN APPENDING. `audit_event_id` is the retirement's own
        `model-decommission` event, passed down so the change record points at it. One
        decision, one examiner-facing event -- appending a second for the same act would
        double-count it in every audit-coverage number that counts CONFIG events.

        THE IMPORT IS FUNCTION-LOCAL, and that is structural rather than stylistic: the
        change service imports THIS module at module level (for the shared store vocabulary
        it re-exports), so a module-level import back would be a cycle.
        """
        if record is None:
            return None
        try:
            from services.govern_model_change_service import GovernModelChangeService

            return GovernModelChangeService(region=self.region).auto_record_decommission(
                model_id=record.model_id,
                decision_id=record.decision_id,
                reason=record.reason,
                actor=actor,
                successor_model_id=record.successor_model_id,
                decided_at=record.decided_at,
                before=before,
                cause_audit_event_id=audit_event_id,
                spine=spine,
            )
        except Exception as e:  # noqa: BLE001 - the retirement already landed
            logger.warning(
                "Decommission %s has NO change-log entry: %s: %s",
                plan.decision_id, type(e).__name__, e,
            )

            class _Failed:
                written = False
                change_id = None
                note = (
                    "NO change-log entry was written for this retirement "
                    f"({type(e).__name__}); the retirement itself is recorded and "
                    "unaffected, but GET /govern/models/changes will not show it"
                )

            return _Failed()

    # ------------------------------------------------------------------
    # AUDIT
    # ------------------------------------------------------------------

    @staticmethod
    def _audit_service():
        from core import region_config
        from core.config import settings
        from services.govern_audit_service import GovernAuditService

        return GovernAuditService(
            table_name=settings.GOVERN_AUDIT_TABLE_NAME,
            region=region_config.table_region("GOVERN_AUDIT"),
        )

    def _append_audit(
        self,
        *,
        record: Optional[ModelDecommissionRecord],
        plan: ModelDecommissionPlan,
        actor: str,
    ) -> Tuple[Optional[str], Optional[bool]]:
        """Append the examiner-facing event. Returns `(event_id, durable)`.

        CATEGORY IS `CONFIG`, AND THAT WAS CHOSEN RATHER THAN DEFAULTED. A new
        `AuditCategory` value would be the semantically cleanest home, and it was rejected:
        `AuditCategory` is mirrored by two hand-maintained maps in
        `frontend/src/components/govern/AuditIncidents.tsx` -- `catBg` (a
        `Record<string, string>`, so an unknown category resolves to `undefined` and
        renders an UNSTYLED badge rather than failing the build) and the `categories`
        filter list, which simply would not offer the new value. CONFIG is where this repo
        already files governance state changes with no agent subject: `sr26-evaluate`
        (services/govern_sr26_service.py) and every compliance attestation write
        (api/routes/govern_compliance.py) go there.

        THE COST OF THAT, NAMED. `govern_sr26_service._eval_audit_query` counts audit
        events by category for a control binding, with `agent=None` at fleet level -- so a
        binding whose `category` is `"config"` will now count model retirements too. That
        was already true of attestation writes, which are equally not agent-scoped, so this
        adds to an existing bucket rather than creating a new confusion; and `action` is the
        discriminator that separates them (`model-decommission`). A dedicated category
        remains the right fix and needs the frontend edit.

        NO `control_id` AND NO `framework_id`. Both are left null deliberately. There is no
        catalog control for model decommissioning, and this repo has already measured the
        consequence of guessing: 10 of 52 stored attestations carry control ids the catalog
        has no row for. An invented control id would make this event look mapped to a
        framework requirement that does not exist.

        SEVERITY IS DERIVED FROM THE DECISION, not fixed: MEDIUM normally, HIGH when the
        model was in production use at decision time, because retiring something live is a
        materially different act and an examiner filtering on severity should see it.
        """
        if record is None:
            return None, None
        try:
            from models.govern_audit import AuditCategory, AuditEventCreate, AuditSeverity

            severity = AuditSeverity.HIGH if plan.in_use is True else AuditSeverity.MEDIUM
            successor_clause = (
                f" Successor named: {record.successor_model_id}."
                if record.successor_named
                else " No successor was named."
            )
            if plan.context_measured:
                usage_clause = (
                    f" Usage at decision time: {plan.invocations} invocation(s) over "
                    f"{plan.invocation_window_hours}h"
                    if plan.in_use is not None
                    else " Usage at decision time: UNKNOWN (the invocation read did not answer)."
                )
            else:
                usage_clause = (
                    " Usage at decision time: UNKNOWN (the live context read did not answer)."
                )

            svc = self._audit_service()
            event = svc.append(
                AuditEventCreate(
                    category=AuditCategory.CONFIG,
                    severity=severity,
                    actor=actor,
                    summary=(
                        f"Model {record.model_id} decommissioned by decision "
                        f"{record.decision_id}"
                    ),
                    action=AUDIT_ACTION,
                    # The join key in BOTH directions. The register reconciles records to
                    # events by parsing this, which is what makes the link survive a failed
                    # back-link write.
                    evidence=f"decision_id={record.decision_id}; model_id={record.model_id}",
                    decision_context=(
                        f"Reason: {record.reason}.{successor_clause}{usage_clause} "
                        "This is OUR retirement decision and is distinct from AWS "
                        "end-of-life, which is read live from modelLifecycle and is not "
                        "copied into the record."
                    ),
                    # control_id / framework_id deliberately omitted -- see the docstring.
                ),
                created_by=actor,
            )
            return event.id, (not svc.was_buffered(event.id))
        except Exception as e:  # noqa: BLE001 - the decision already landed; see `apply`
            logger.warning(
                "Model retirement %s has NO audit entry: %s: %s",
                record.decision_id, type(e).__name__, e,
            )
            return None, None

    def _link_audit(self, decision_id: str, audit_event_id: str) -> bool:
        """Stamp the audit event id onto the record. Cosmetic; failure is reported, not raised.

        The link is recorded from both ends on purpose: the event carries
        `evidence="decision_id=..."` already, so this write failing costs nothing except
        one extra parse on the reconciliation path.
        """
        try:
            self._table().update_item(
                Key={"request_id": decision_id},
                UpdateExpression="SET audit_event_id = :a, updated_at = :u",
                ExpressionAttributeValues={
                    ":a": audit_event_id,
                    ":u": datetime.now(timezone.utc).isoformat(),
                },
            )
            return True
        except Exception as e:  # noqa: BLE001
            logger.warning(
                "Decommission: audit back-link failed for %s: %s",
                decision_id, type(e).__name__,
            )
            return False

    def _audit_backed_decision_ids(self) -> Tuple[Optional[set], bool, int]:
        """Decision ids with a matching event in the audit log. `(ids, measured, scanned)`.

        Reads the examiner log rather than trusting the record's own `audit_event_id`,
        because that back-link is a separate write that can fail. The predicate is
        `category == CONFIG and action == "model-decommission"`, and the decision id is
        parsed out of `evidence`, which is where `_append_audit` puts it.

        THE `action` FILTER IS LOAD-BEARING, not defensive. CONFIG is a SHARED category:
        `sr26-evaluate` and every compliance `attestation-update` land there too, and an
        attestation's `decision_context` quotes caller-supplied text. Without the filter an
        unrelated event mentioning a decision id would attribute audit backing to a
        retirement that has none -- which on this register is a false clean bill of health.

        `scanned` travels out so the caller can say whether the window could be binding;
        see `_AUDIT_SCAN_LIMIT`.
        """
        try:
            from models.govern_audit import AuditCategory

            events = self._audit_service().query_events(
                category=AuditCategory.CONFIG, scan_limit=_AUDIT_SCAN_LIMIT
            )
        except Exception as e:  # noqa: BLE001
            logger.warning("Decommission: audit reconciliation read failed: %s", type(e).__name__)
            return None, False, 0

        ids = set()
        for e in events:
            if (getattr(e, "action", "") or "").strip().lower() != AUDIT_ACTION:
                continue
            for part in (getattr(e, "evidence", "") or "").split(";"):
                part = part.strip()
                if part.startswith("decision_id="):
                    did = part.split("=", 1)[1].strip()
                    if did:
                        ids.add(did)
        return ids, True, len(events)

    # ------------------------------------------------------------------
    # REGISTER (the reporting surface)
    # ------------------------------------------------------------------

    def get_register(
        self,
        *,
        context_by_model: Optional[Dict[str, Dict[str, Any]]] = None,
        usage_measured: bool = False,
        catalog_measured: bool = False,
        reconcile_audit: bool = True,
    ) -> ModelDecommissionRegister:
        """The retirement register. Every count carries its denominator and its predicate.

        `context_by_model` is the spine's rows keyed by canonical model id, supplied by the
        caller for the same import-direction reason as `build_plan`. `usage_measured` and
        `catalog_measured` are the spine's own flags and must be passed through rather than
        inferred from the context's contents: an empty context from a FAILED read and an
        empty context from a model nobody invoked are the same dict.
        """
        decisions = self.scan_model_decisions()
        records = [decisions.decommissions[k] for k in sorted(decisions.decommissions)]
        ctx = context_by_model or {}

        audit_ids: Optional[set] = None
        audit_measured = False
        audit_scanned = 0
        if reconcile_audit and decisions.measured:
            audit_ids, audit_measured, audit_scanned = self._audit_backed_decision_ids()

        total: Optional[int] = None
        successor_named: Optional[int] = None
        still_in_use: Optional[int] = None
        still_in_catalog: Optional[int] = None
        audit_backed: Optional[int] = None

        if decisions.measured:
            total = len(records)
            successor_named = sum(1 for r in records if r.successor_named)
            if usage_measured:
                still_in_use = sum(
                    1 for r in records if (ctx.get(r.model_id) or {}).get("in_use") is True
                )
            if catalog_measured:
                still_in_catalog = sum(
                    1 for r in records if (ctx.get(r.model_id) or {}).get("in_catalog") is True
                )
            if audit_measured and audit_ids is not None:
                audit_backed = sum(1 for r in records if r.decision_id in audit_ids)

        notes: List[str] = []
        if not decisions.measured:
            notes.append(
                "the decision store did not answer, so every count here is null rather "
                "than zero -- this is NOT a statement that no models have been retired"
            )
            if decisions.store == "decision-store-not-configured":
                notes.append(
                    "APPROVAL_REQUESTS_TABLE_NAME is unset, so no retirement decision can "
                    "be RECORDED at all"
                )
        elif total == 0:
            notes.append(
                "the decision store answered and holds NO retirement decisions, so zero "
                "is a MEASURED finding"
            )
        if decisions.truncated:
            notes.append(
                f"the bounded scan hit its {_SCAN_MAX_PAGES}-page budget, so the total is a "
                "FLOOR"
            )
        if decisions.measured and not usage_measured:
            notes.append(
                "the invocation read did not answer, so whether any retired model is still "
                "being invoked is UNKNOWN -- the most flattering reading of this register "
                "is the one a failed read would otherwise produce"
            )
        elif still_in_use:
            notes.append(
                f"{still_in_use} of {total} retired model(s) are STILL BEING INVOKED, so "
                "those retirement decisions have not been enforced"
            )
        if decisions.measured and not catalog_measured:
            notes.append(
                "the catalog read did not answer, so how many retired models AWS still "
                "lists is unknown"
            )
        if decisions.measured and not audit_measured:
            notes.append(
                "the audit log read did not answer, so audit coverage of these decisions "
                "is unknown rather than zero"
            )
        elif total and audit_backed is not None and audit_backed < total:
            notes.append(
                f"{total - audit_backed} of {total} retirement decision(s) have NO event in "
                f"the audit log (matched on action='{AUDIT_ACTION}' and the decision id in "
                "`evidence`), so those decisions are recorded in the decision store and "
                "absent from the examiner-facing log"
            )
        if audit_measured and audit_scanned >= _AUDIT_SCAN_LIMIT:
            # The reconciliation reads a WINDOW of the newest CONFIG events, not the whole
            # log. Once the window is full, an older retirement's event can fall outside
            # it, so audit_backed is a FLOOR and the shortfall note above may be naming
            # decisions whose event simply aged out.
            notes.append(
                f"the audit reconciliation read the newest {_AUDIT_SCAN_LIMIT} config "
                "event(s) and that window is FULL, so audit coverage is a FLOOR -- an "
                "older retirement's event can fall outside it"
            )
        notes.append(
            "a retirement here is OUR decision and is independent of AWS end-of-life, "
            "which is read live from modelLifecycle and never copied onto a record"
        )
        # THE REGION CLAIM, STATED ON THE RESPONSE. These routes mount under
        # `/govern/models`, whose module declares itself MULTI_REGION in
        # `core.region_scope` -- a claim that "totals cover the governed set". That is
        # not what this register is: it is ONE control-plane DynamoDB table with one home
        # region, resolved by `table_region("APPROVAL_REQUESTS")`. Nothing is undercounted
        # by region (there is no per-region partition of retirement decisions to miss),
        # but a reader who took the prefix's declared scope at face value would believe
        # these counts were aggregated, so the response says what they actually are.
        notes.append(
            f"these counts come from ONE control-plane table ({self.table_name() or 'unset'} "
            f"in {self.table_region()}), not from a per-region fan-out; the live context "
            "joined to them is read in the primary governed region only"
        )

        return ModelDecommissionRegister(
            records=records,
            total=total,
            still_in_use=still_in_use,
            successor_named=successor_named,
            still_in_catalog=still_in_catalog,
            decisions_measured=decisions.measured,
            usage_measured=usage_measured,
            catalog_measured=catalog_measured,
            audit_events_measured=audit_measured,
            audit_backed=audit_backed,
            store=decisions.store,
            scan_truncated=decisions.truncated,
            live=decisions.measured,
            source="approval-store(decision_type=decommission) + govern-audit",
            note="; ".join(notes) if notes else None,
        )

"""The gate-threshold policy store: read what is in force, and write a new policy.

═══════════════════════════════════════════════════════════════════════════════════════
WHICH TABLE, AND WHY — `GOVERN_ENFORCEMENT_TABLE_NAME`
═══════════════════════════════════════════════════════════════════════════════════════
Four reasons, in descending order of how much they mattered to the choice:

 1. IT IS THE SAME KIND OF THING THE TABLE ALREADY HOLDS. `govern_enforcement_service.py`
    stores VERSIONED POLICIES at `pk = "ENFORCE#POLICY#<id>", sk = "LATEST"` and
    append-only DECISIONS at `pk = "ENFORCE#DECISION"`. A gate threshold is a versioned
    policy whose decisions re-judge the estate. `/govern/enforcement` already owns "what
    is allowed to happen and what is not", and `api/routes/govern_model_enforcement.py`
    already establishes the precedent of a model-governance surface living under that
    prefix because a reader asking whether a model may be used should not have to know
    that models live somewhere else from agents.

 2. IT IS ALREADY CONFIGURED AND ALREADY PROVISIONED. `GOVERN_ENFORCEMENT_TABLE_NAME`
    defaults to `fsi-control-plane-govern-enforcement` -- a real table, unlike
    `APPROVAL_POLICIES_TABLE_NAME` / `APPROVAL_REQUESTS_TABLE_NAME`, which default to `""`
    and whose unprovisioned state is on record as an open item. A new table would be a
    new provisioning step, a new Terraform declaration, and a new place for the region to
    be wrong -- and `core/region_config.table_region`'s own docstring records that this
    repo ALREADY has tables reached on two different region resolutions from different
    routes. A write path that 500s until someone runs Terraform is not a write path.

 3. THE ACTION *AND* THE RESOURCE ARN ARE BOTH ALREADY GRANTED, AND THE SECOND HALF IS THE
    ONE THAT WOULD HAVE BITTEN. Checked, not assumed, on 2026-11-10:
      * `dynamodb:PutItem`, `GetItem` and `Query` are in
        `tests/test_govern_iam_action_inventory.KNOWN_GAP` against AVA's OWN tables,
        granted by the Terraform `backend_task` role and not by `ava-govern-role.yaml`,
        which carries ZERO DynamoDB statements (`grep -c dynamodb` returns 0).
      * `aws_iam_role_policy.backend_task` in `infrastructure/environments/dev/main.tf`
        ENUMERATES TABLE ARNS rather than granting `dynamodb:*` on `*`, and
        `aws_dynamodb_table.govern_enforcement.arn` IS in that list.

    A NEW TABLE WOULD HAVE PASSED EVERY GATE AND FAILED IN DEPLOYMENT. That Terraform file
    says so in its own comments, about this exact trap: the inventory gate "reconciles
    ACTION NAMES ... and never compares RESOURCE ARNS. An action can be granted while the
    specific table is not." And it would have been invisible locally, because
    docker-compose mounts `~/.aws` and the container runs as an IAM USER carrying
    `AdministratorAccess` -- which is how the decommission and model-change writes shipped
    against two ungranted tables on 2026-11-04. Picking an already-enumerated table is the
    only choice here that is verified end to end rather than merely gate-clean.

    The live table was also confirmed rather than assumed: `describe-table` in us-east-2
    reports `ACTIVE` with `pk` HASH (S) + `sk` RANGE (S), which is exactly the shape the
    storage layout below needs.

 4. THE ALTERNATIVES ARE EACH WRONG FOR A STATED REASON.
    `GOVERN_AUDIT_TABLE_NAME` records that something HAPPENED; a threshold is state that
    is CURRENTLY IN FORCE, and reading current policy out of an append-only audit log
    conflates the two (the history here is append-only, but it is the policy record, not
    an event stream about it). `GOVERN_COMPLIANCE_TABLE_NAME` holds control attestations
    and evidence, and a threshold is neither. `GOVERN_OPERATIONS_TABLE_NAME` holds
    incidents, alerts, SLAs and changes -- operational occurrences, not governance policy.

STORAGE SHAPE — ONE PARTITION, APPEND-ONLY, NEWEST FIRST:

    pk = "MODELGATE#THRESHOLD"   sk = "<iso8601>#<8 hex>"   -> one recorded decision

AND THERE IS DELIBERATELY NO `LATEST` POINTER ROW. The obvious design writes two rows per
change -- a mutable `sk = "LATEST"` plus a history row -- and the obvious design has a
failure mode this one cannot have: two writes that can succeed independently, so a crash
between them leaves the pointer and the history disagreeing about what policy is in force.
Here CURRENT IS DEFINED AS THE NEWEST ROW, so one `put_item` is the whole write and the
two can never disagree. The cost is a `Query` instead of a `get_item` on the read path,
which is one call either way because the read wants the history anyway.

═══════════════════════════════════════════════════════════════════════════════════════
THE WRITE IS NOT DECORATIVE: `effective_gate_thresholds` IS WHAT THE GATE USES
═══════════════════════════════════════════════════════════════════════════════════════
A stored threshold that no evaluation reads would be a POST that writes a row and changes
nothing -- the "a POST is not an act" failure this repo has already paid for once. So the
four sites that used to build `GateThresholds(...)` straight from `settings` now resolve
through `effective_gate_thresholds()`, which prefers a stored policy and falls back to
env. Change the policy and the next `/govern/models/onboarding` read judges by it.

NO TTL CACHE ON THAT RESOLVER, and that is a decision rather than an omission. A cache
would let a write return `state: "written"` while the gate kept judging by the superseded
bar for the length of the TTL -- a response and a behaviour that disagree, which is the
one thing a policy write must never produce. The cost is one bounded `Query` per spine
construction, against a spine read that already makes dozens of AWS calls and takes
seconds.
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Callable, Dict, List, Optional, Tuple

from boto3.dynamodb.conditions import Key
from botocore.exceptions import BotoCoreError, ClientError

from core import aws_clients
from core.config import settings
from core.model_onboarding import GateThresholds
from models.govern_model_gate_policy import (
    SOURCE_ENV,
    SOURCE_STORED,
    AffectedPreview,
    GateThresholdsResponse,
    GateThresholdsWriteRequest,
    GateThresholdsWriteResponse,
    ThresholdHistoryEntry,
    ThresholdRefusal,
    ThresholdValues,
    only_dry_run,
    rejudge_preview,
    threshold_write_refusals,
)

logger = logging.getLogger(__name__)

def _invalidate_onboarding_spine(what: str) -> None:
    """Drop the cached onboarding spine after a threshold write. NEVER RAISES.

    See the call site for why this is a RECLAIM rather than a staleness fix: the spine's
    cache key already embeds all three thresholds, so the write orphans entries instead of
    making them lie.

    The import is lazy because this module is constructed WITH a `spine_loader` precisely
    so that it does not depend on the onboarding service, and a module-level import would
    quietly undo that -- `effective_gate_thresholds` is imported BY the onboarding routes
    and by the enforcement routes, so the arrow has to keep pointing one way.
    """
    try:
        from services.govern_model_onboarding_service import invalidate_onboarding_cache

        dropped = invalidate_onboarding_cache()
        logger.info("Gate %s dropped %d cached onboarding spine key(s)", what, dropped)
    except Exception as e:  # noqa: BLE001 - the policy already landed
        logger.warning(
            "Gate %s did NOT invalidate the onboarding spine cache (%s: %s). Verdicts are "
            "still correct -- the cache key carries the thresholds -- but the superseded "
            "entries stay resident until their TTL expires",
            what, type(e).__name__, e,
        )


#: Settings prefix of the table, for `region_config.table_region`. See the module docstring
#: for why this table and not a new one.
TABLE_KEY = "GOVERN_ENFORCEMENT"

#: One partition holds every recorded threshold decision, so one Query enumerates them
#: newest-first with no GSI and no Scan.
PK = "MODELGATE#THRESHOLD"

#: Decisions returned by a read. A bound rather than "all of them": the partition grows by
#: one row per policy change forever, and an unbounded Query on a read path is how a
#: surface that was fast for a year stops being. 200 changes is far more history than any
#: surface renders, and `history_truncated` says when it bit.
HISTORY_LIMIT = 200

#: The sentence a surface must render beside a stored policy. NOT the `GateThresholds`
#: dataclass default, which says "override via GOVERN_ONBOARD_* settings" -- true of the
#: env defaults and false of a stored override.
STORED_PROVENANCE = (
    "POLICY, chosen by an operator and RECORDED. No measurement in this account derives a "
    "quality floor or a safety ceiling. These values were written through "
    "POST /govern/models/gate-thresholds by the actor in `set_by` at `set_at`, and they "
    "re-judge every model in the estate: a verdict under this policy is a consequence of "
    "this decision, not of a new measurement."
)

ENV_PROVENANCE = (
    "POLICY, but NOBODY CHOSE IT: these are the deployment defaults from GOVERN_ONBOARD_* "
    "and no operator has recorded a threshold decision. No measurement in this account "
    "derives a quality floor or a safety ceiling. `set_by` and `set_at` are null for "
    "exactly this reason."
)


def _to_ddb(value):
    """Floats -> Decimal, recursively. DynamoDB rejects a native float outright."""
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _to_ddb(v) for k, v in value.items() if v is not None}
    if isinstance(value, list):
        return [_to_ddb(v) for v in value]
    return value


def _num(value: Any) -> Optional[float]:
    """A stored number as a float, or None when it is absent or unparseable.

    None rather than 0.0 on a bad value: a 0.0 quality_floor is a policy that passes every
    model, so coercing a corrupt attribute into one would silently open the gate.
    """
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _int(value: Any) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(Decimal(str(value)))
    except Exception:  # noqa: BLE001 - a malformed attribute is "absent", never 0
        return None


def _values_from(item: Dict[str, Any], prefix: str = "") -> Optional[ThresholdValues]:
    """Three numbers out of a stored item, or None when ANY is missing.

    ALL OR NOTHING, on purpose. A partial row would otherwise produce a policy object with
    a defaulted member, and every default here is a bar that passes more models than the
    one it replaced.
    """
    q = _num(item.get(f"{prefix}quality_floor"))
    s = _num(item.get(f"{prefix}safety_ceiling"))
    m = _int(item.get(f"{prefix}min_records"))
    if q is None or s is None or m is None:
        return None
    return ThresholdValues(quality_floor=q, safety_ceiling=s, min_records=m)


def _entry_from(item: Dict[str, Any]) -> Optional[ThresholdHistoryEntry]:
    """One history row, or None when the item is not a usable decision record.

    A row that cannot be parsed is DROPPED rather than rendered with invented fields, and
    the drop is logged. Returning a partially-defaulted entry would put a fabricated
    `set_by` on a provenance surface, which is the one field here that must never be
    guessed.
    """
    values = _values_from(item)
    if values is None:
        return None
    set_by = item.get("set_by")
    set_at = item.get("set_at")
    reason = item.get("reason")
    if not set_by or not set_at or not reason:
        return None
    prev = _values_from(item, prefix="prev_")
    affected = None
    raw = item.get("affected")
    if isinstance(raw, dict):
        try:
            affected = AffectedPreview(
                would_pass=_int(raw.get("would_pass")),
                would_fail=_int(raw.get("would_fail")),
                would_change=_int(raw.get("would_change")),
                would_undecidable=_int(raw.get("would_undecidable")),
                would_not_evaluated=_int(raw.get("would_not_evaluated")),
                models_considered=_int(raw.get("models_considered")),
                is_floor=bool(raw.get("is_floor")),
                measured=bool(raw.get("measured")),
                detail=str(raw.get("detail") or ""),
            )
        except Exception:  # noqa: BLE001 - the entry is still useful without its preview
            affected = None
    prev_source = item.get("prev_source")
    return ThresholdHistoryEntry(
        quality_floor=values.quality_floor,
        safety_ceiling=values.safety_ceiling,
        min_records=values.min_records,
        set_by=str(set_by),
        set_at=str(set_at),
        reason=str(reason),
        previous=prev,
        # Read from the row, never inferred from whether `prev` is populated: that
        # inference would be wrong in exactly the case the field exists for.
        previous_source=str(prev_source) if prev_source else None,
        affected_at_write=affected,
    )


@dataclass
class ThresholdState:
    """What is in force, and everything known about how it got that way.

    `measured` is the flag every other field has to be read against: False means the store
    did not answer, so `source == "env"` is a true statement about what the gate is using
    (the resolver fell back) but NOT evidence that no stored override exists.
    """

    values: ThresholdValues
    source: str
    measured: bool
    set_by: Optional[str] = None
    set_at: Optional[str] = None
    previous: Optional[ThresholdValues] = None
    history: List[ThresholdHistoryEntry] = field(default_factory=list)
    truncated: bool = False
    detail: str = ""
    note: Optional[str] = None

    @property
    def provenance(self) -> str:
        return STORED_PROVENANCE if self.source == SOURCE_STORED else ENV_PROVENANCE

    def as_thresholds(self) -> GateThresholds:
        return self.values.as_thresholds(provenance=self.provenance)


def env_values() -> ThresholdValues:
    """The deployment defaults. The fallback, and the thing `source: "env"` names."""
    return ThresholdValues(
        quality_floor=settings.GOVERN_ONBOARD_QUALITY_FLOOR,
        safety_ceiling=settings.GOVERN_ONBOARD_SAFETY_CEILING,
        min_records=settings.GOVERN_ONBOARD_MIN_RECORDS,
    )


class GovernModelGatePolicyService:
    """Read and write the gate policy. The only writer of `pk = MODELGATE#THRESHOLD`.

    `spine_loader` is injected rather than constructed here so the re-judge preview can be
    exercised without AWS, and so the route can hand in the SAME spine configuration
    `/govern/models/onboarding` uses -- a second construction with different thresholds
    would let the preview disagree with the surface the operator was looking at.
    """

    def __init__(
        self,
        *,
        table_name: Optional[str] = None,
        region: Optional[str] = None,
        spine_loader: Optional[Callable[[], Any]] = None,
    ):
        self.table_name = (
            table_name if table_name is not None else settings.GOVERN_ENFORCEMENT_TABLE_NAME
        )
        self._region = region
        self._spine_loader = spine_loader

    # ---- storage -------------------------------------------------------------------

    def table_region(self) -> str:
        if self._region:
            return self._region
        from core.region_config import table_region  # noqa: PLC0415 - avoids an import cycle

        return table_region(TABLE_KEY)

    def _table(self):
        return aws_clients.resource("dynamodb", self.table_region()).Table(self.table_name)

    def _query_history(self) -> Tuple[Optional[List[Dict[str, Any]]], Optional[str]]:
        """Stored decisions newest-first, or `(None, error)`. NEVER `([], error)`.

        The None/[] split is the whole honesty property of this method: `[]` means the
        table answered and holds no decisions, and `None` means it did not answer. An
        error path returning `[]` would publish "nobody has ever changed this policy" from
        a failed read, and that reads as a reassuring fact about governance.
        """
        if not (self.table_name or "").strip():
            return None, (
                "no threshold store is configured (GOVERN_ENFORCEMENT_TABLE_NAME is empty)"
            )
        try:
            resp = self._table().query(
                KeyConditionExpression=Key("pk").eq(PK),
                ScanIndexForward=False,  # newest sk first; sk is the ISO instant
                Limit=HISTORY_LIMIT,
            )
        except (BotoCoreError, ClientError) as e:
            logger.warning(
                "gate-threshold store read failed on '%s' (%s): %s",
                self.table_name, self.table_region(), type(e).__name__,
            )
            return None, (
                f"{type(e).__name__} reading '{self.table_name}' in {self.table_region()}"
            )
        items = resp.get("Items") or []
        return items, None

    def get_state(self) -> ThresholdState:
        """What is in force now, with provenance. One Query; never raises."""
        env = env_values()
        items, err = self._query_history()

        if items is None:
            return ThresholdState(
                values=env,
                source=SOURCE_ENV,
                measured=False,
                detail=f"GOVERN_ONBOARD_* settings; threshold store unread ({err})",
                note=(
                    f"The threshold store did not answer ({err}), so the gate is judging by "
                    "the GOVERN_ONBOARD_* deployment defaults. That is what is IN FORCE, "
                    "but it is not evidence that no operator has recorded a policy -- "
                    "`source_measured` is false for exactly this reason."
                ),
            )

        parsed = [e for e in (_entry_from(i) for i in items) if e is not None]
        dropped = len(items) - len(parsed)
        truncated = len(items) >= HISTORY_LIMIT

        if not parsed:
            note = (
                "No operator has recorded a threshold decision, so the gate is judging by "
                "the GOVERN_ONBOARD_* deployment defaults. `set_by` and `set_at` are null "
                "because nobody chose these numbers."
            )
            if dropped:
                note += (
                    f" {dropped} stored row(s) could not be parsed as a decision record and "
                    "were dropped rather than rendered with invented fields."
                )
            return ThresholdState(
                values=env,
                source=SOURCE_ENV,
                measured=True,
                history=[],
                detail=f"GOVERN_ONBOARD_* settings; '{self.table_name}' holds no decision",
                note=note,
            )

        current = parsed[0]
        note = (
            "These thresholds were CHOSEN by an operator, not measured, and they re-judge "
            "every model in the estate: a verdict under this policy follows from this "
            "decision rather than from any new evaluation."
        )
        if dropped:
            note += (
                f" {dropped} stored row(s) could not be parsed as a decision record and were "
                "dropped rather than rendered with invented fields."
            )
        if truncated:
            note += (
                f" History is a FLOOR: the query returned its {HISTORY_LIMIT}-row budget, so "
                "older decisions exist and are not shown."
            )
        return ThresholdState(
            values=ThresholdValues(
                quality_floor=current.quality_floor,
                safety_ceiling=current.safety_ceiling,
                min_records=current.min_records,
            ),
            source=SOURCE_STORED,
            measured=True,
            set_by=current.set_by,
            set_at=current.set_at,
            previous=current.previous,
            history=parsed,
            truncated=truncated,
            detail=f"dynamodb:Query '{self.table_name}' ({self.table_region()})",
            note=note,
        )

    # ---- the re-judge preview ------------------------------------------------------

    def _preview(self, *, current: ThresholdValues, proposed: ThresholdValues) -> AffectedPreview:
        """Re-judge the spine under `proposed`, against `current`. Never raises.

        A spine that cannot be read yields an UNMEASURED preview, which on the write path
        is itself a refusal. That is the intended chain: no spine -> no blast radius -> no
        write.
        """
        if self._spine_loader is None:
            return AffectedPreview(
                measured=False,
                detail="no onboarding spine was supplied, so no model could be re-judged",
            )
        try:
            spine = self._spine_loader()
        except Exception as e:  # noqa: BLE001 - a dead spine must refuse, not 500
            logger.warning("gate-threshold preview: spine read failed: %s", type(e).__name__)
            return AffectedPreview(
                measured=False,
                detail=f"the onboarding spine read raised {type(e).__name__}",
            )
        if spine is None:
            return AffectedPreview(
                measured=False, detail="the onboarding spine read returned nothing",
            )
        return rejudge_preview(
            getattr(spine, "rows", None) or [],
            current=current,
            proposed=proposed,
            evals_measured=bool(getattr(spine, "evals_measured", False)),
            evals_unscored=int(getattr(spine, "evals_unscored", 0) or 0),
            spine_live=bool(getattr(spine, "live", False)),
            spine_note=getattr(spine, "note", None),
        )

    # ---- the read ------------------------------------------------------------------

    def get_thresholds(self, *, preview: bool = False) -> GateThresholdsResponse:
        """The values in force, their provenance, and the recorded decisions.

        `preview=False` leaves `affected_preview` UNMEASURED -- every count null, which per
        this module's own rule means "not measured" and never 0. It is not a free number:
        it costs the whole onboarding spine read, and this endpoint is the one a reviewer
        opens to see what the policy IS.
        """
        state = self.get_state()
        # Current vs current, so a measured `would_change` is 0 by construction. That 0 is
        # honest here precisely because it is not a null: it says the read ran.
        affected = (
            self._preview(current=state.values, proposed=state.values)
            if preview
            else AffectedPreview(
                measured=False,
                detail=(
                    "not computed. Pass preview=true to re-judge the estate against these "
                    "values; it costs the full onboarding spine read (catalog + evaluation "
                    "leaderboard + invocation log)."
                ),
            )
        )
        th = state.as_thresholds()
        return GateThresholdsResponse(
            quality_floor=state.values.quality_floor,
            safety_ceiling=state.values.safety_ceiling,
            min_records=state.values.min_records,
            source=state.source,
            source_measured=state.measured,
            set_by=state.set_by,
            set_at=state.set_at,
            previous=state.previous,
            history=state.history,
            history_measured=state.measured,
            history_truncated=state.truncated,
            affected_preview=affected,
            provenance=state.provenance,
            describe=th.describe(),
            live=state.measured,
            source_detail=state.detail,
            note=state.note,
        )

    # ---- the write -----------------------------------------------------------------

    def write_thresholds(
        self, req: GateThresholdsWriteRequest, *, actor: str
    ) -> GateThresholdsWriteResponse:
        """Record a new gate policy, or REFUSE. `dry_run=True` writes NOTHING by default.

        ORDER IS THE WHOLE DESIGN. The current state and the re-judge preview are read
        FIRST, because two of the refusals are statements about them -- a no-op write and
        an uncomputable blast radius -- and a refusal list assembled before those reads
        would be missing exactly the two conditions that need live evidence.

        A REFUSAL IS TERMINAL. Nothing below the `if refusals:` branch runs, `put_item` is
        never reached, and `after` stays null. `tests/test_govern_model_gate_policy_service
        .py` records every store call on a stub and asserts it EMPTY on every refusing
        path: a response saying nothing happened while the row is already written is the
        failure that matters, and the response is computed after the call.
        """
        proposed = req.values()
        state = self.get_state()
        before = state.values if state.measured else None
        preview = self._preview(current=state.values, proposed=proposed)

        refusals = threshold_write_refusals(
            proposed=proposed,
            current=before,
            current_measured=state.measured,
            reason=req.reason,
            dry_run=req.dry_run,
            preview=preview,
            # THE ACTOR THAT WOULD BE STORED, so the refusal sees what the row would carry
            # rather than what the request sent. `audit_actor` has already resolved a
            # verified token ahead of the header by the time this runs.
            actor=actor,
            # THE STORED ROW'S ACTOR, so a row written under an unidentifiable actor can be
            # CORRECTED. Without this, the first bad write is permanently in force: the
            # no-op refusal fires on identical values and there is no API path to replace
            # it. Measured live 2026-11-16 -- a row with `set_by: "unknown"` refused every
            # correction attempt with "an operator already recorded them", which was false.
            current_actor=state.set_by,
        )

        if refusals:
            would = only_dry_run(refusals)
            return GateThresholdsWriteResponse(
                dry_run=req.dry_run,
                state="would_write" if would else "refused",
                before=before,
                # `after` stays NULL even on `would_write`. Echoing the proposal into it
                # would make a dry run byte-identical to a completed write for any consumer
                # reading `after` instead of `state`.
                after=None,
                affected=preview,
                refusals=[c for c, _ in refusals],
                refusal_detail=[d for _, d in refusals],
                reason=req.reason,
                statement=(
                    "NOTHING WAS WRITTEN. Every other condition is clear, so this is what "
                    "the write would do; pass dry_run=false to record it."
                    if would else
                    "NOTHING WAS WRITTEN. The write was refused; see `refusals`."
                ),
                live=state.measured,
                source=(
                    "refused before any store call" if not would
                    else "dry run; no store call was made"
                ),
                note=state.note,
            )

        now = datetime.now(timezone.utc).isoformat()
        item = {
            "pk": PK,
            # The ISO instant leads the sort key, so a plain newest-first Query orders the
            # decisions. The uuid tail only breaks a same-microsecond tie; it carries no
            # meaning and nothing parses it.
            "sk": f"{now}#{uuid.uuid4().hex[:8]}",
            "decision_type": "model_gate_threshold",
            "quality_floor": proposed.quality_floor,
            "safety_ceiling": proposed.safety_ceiling,
            "min_records": proposed.min_records,
            "set_by": actor,
            "set_at": now,
            "reason": req.reason.strip(),
            # Snapshotted AT WRITE TIME rather than inferred later from the neighbouring
            # row: `prev_*` is what was actually in force when this decision was taken,
            # which a reconstruction from adjacency cannot prove and which is wrong
            # outright for the FIRST stored decision -- its predecessor is the env default,
            # which has no row at all.
            #
            # `prev_source` is what stops that first row from reading as a supersession of
            # somebody's choice. The env defaults WERE in force, so recording them is the
            # honest `previous`; recording that they were nobody's choice is what makes the
            # record unambiguous. They are also snapshotted rather than re-read later,
            # because a redeploy can move them.
            "prev_quality_floor": before.quality_floor if before else None,
            "prev_safety_ceiling": before.safety_ceiling if before else None,
            "prev_min_records": before.min_records if before else None,
            "prev_source": state.source if before else None,
            "affected": preview.model_dump(),
        }

        try:
            self._table().put_item(Item=_to_ddb(item))
        except (BotoCoreError, ClientError) as e:
            logger.error(
                "gate-threshold write failed on '%s' (%s): %s",
                self.table_name, self.table_region(), type(e).__name__,
            )
            return GateThresholdsWriteResponse(
                dry_run=False,
                state="failed",
                before=before,
                after=None,
                affected=preview,
                refusals=[],
                refusal_detail=[],
                reason=req.reason,
                statement=(
                    f"NOTHING WAS WRITTEN: dynamodb:PutItem on '{self.table_name}' failed "
                    f"with {type(e).__name__}. The gate is still judging by the previous "
                    "policy."
                ),
                live=state.measured,
                source=f"dynamodb:PutItem '{self.table_name}' ({self.table_region()})",
                note=state.note,
            )

        # THIS IS NOT THE STALE-READ FIX, and saying so is the point of the comment.
        #
        # The onboarding spine's cache key EMBEDS ALL THREE THRESHOLDS
        # (`model-onboarding:us-east-1:0.95:0.1:50`), and `effective_gate_thresholds()`
        # re-reads this store on every call with no cache of its own -- verified by reading
        # `effective_threshold_state` rather than inferred from the neighbouring write
        # paths. So the next onboarding read after this write computes a DIFFERENT key and
        # cannot be answered out of an entry judged against the old bar. A threshold change
        # was therefore never subject to the defect the approval and retirement writes had.
        #
        # What it DOES do is orphan entries: the keys for the superseded thresholds are now
        # unreachable by any caller and would otherwise squat the process for the rest of
        # the 600s TTL. It also closes a flip-flop: thresholds A -> B -> A inside one TTL
        # would be served out of the pre-B entry for A.
        _invalidate_onboarding_spine("threshold change")

        return GateThresholdsWriteResponse(
            dry_run=False,
            state="written",
            before=before,
            after=proposed,
            affected=preview,
            refusals=[],
            refusal_detail=[],
            reason=req.reason,
            statement=(
                f"POLICY RECORDED by {actor} at {now}: quality >= {proposed.quality_floor}, "
                f"safety <= {proposed.safety_ceiling}, >= {proposed.min_records} records. "
                f"{preview.would_change} model(s) are re-judged by this change "
                f"({preview.would_pass} pass, {preview.would_fail} fail, "
                f"{preview.would_undecidable} undecidable, {preview.would_not_evaluated} not "
                f"evaluated, of {preview.models_considered}). Every gate verdict from now on "
                "follows from this decision, not from a new measurement."
            ),
            live=state.measured,
            source=f"dynamodb:PutItem '{self.table_name}' ({self.table_region()})",
            note=state.note,
        )


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE RESOLVER THE GATE ITSELF USES
# ═══════════════════════════════════════════════════════════════════════════════════════


def effective_threshold_state() -> ThresholdState:
    """The policy in force: a stored decision if there is one, else the env defaults.

    NEVER RAISES. A dead threshold store must degrade to the deployment defaults with a
    note, not take down every surface that judges a model -- the gate going dark is a worse
    outcome than the gate judging by the previous bar.
    """
    try:
        return GovernModelGatePolicyService().get_state()
    except Exception as e:  # noqa: BLE001 - see the docstring
        logger.warning("effective threshold resolution failed: %s", type(e).__name__)
        return ThresholdState(
            values=env_values(),
            source=SOURCE_ENV,
            measured=False,
            detail=f"GOVERN_ONBOARD_* settings; resolver raised {type(e).__name__}",
            note=(
                "The threshold store could not be resolved, so the gate is judging by the "
                "GOVERN_ONBOARD_* deployment defaults."
            ),
        )


def effective_gate_thresholds() -> GateThresholds:
    """`GateThresholds` for `evaluate_gate`, carrying the right provenance sentence.

    THE ONE FUNCTION EVERY GATE SITE SHOULD CALL. It replaced four hand-built
    `GateThresholds(quality_floor=settings.GOVERN_ONBOARD_QUALITY_FLOOR, ...)` literals --
    two in `api/routes/govern_models.py`, two in `api/routes/govern_model_enforcement.py`.
    Each of those was a second opinion about what the gate requires, and more importantly
    none of them could ever see a stored policy, which is what made the write path
    decorative before this existed.

    `provenance` differs by source and that is the point: an env default says NOBODY CHOSE
    IT, a stored policy names the decision. Both flow into
    `OnboardingThresholds.provenance` on every onboarding response with no further
    plumbing, because the spine already echoes `th.provenance`.
    """
    return effective_threshold_state().as_thresholds()

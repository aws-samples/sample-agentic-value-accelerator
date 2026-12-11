"""The model change log: what moved, who decided, and the state it left behind.

ONE TABLE, THE SAME ONE, AND THE REASONING IS THE RETIREMENT RECORD'S REASONING EXTENDED.

`fsi-control-plane-approval-requests` -- us-east-2, `request_id` HASH, 0 GSIs,
`ItemCount=0`, measured by me 2026-11-04 via boto3 `describe_table`; see
`core/model_decision_store.py` for the full statement including why `ItemCount` is a
LAGGING figure -- already holds two kinds of decision about a model: approval-queue rows
and retirement tombstones. A change log entry is a third. Putting it anywhere else would
have cost:

  1. TWO MORE READS WHERE ONE WILL DO. This module's own Scan produces, from a SINGLE pass:
     the change rows, and the set of models with a recorded approval. The second is exactly
     what successor verification's `approved` leg needs, and reading it from the same page
     is how that leg gets to report a MEASURED negative ("the store answered and holds no
     approval for X") instead of an unknown. Across two tables it would have been a second
     scan on a write path.
  2. TWO ANSWERS TO "DID THE STORE ANSWER". The honesty property is that a failed read is
     never a negative finding. Splitting the read creates a state where approvals are
     measured and changes are not, which every consumer then has to branch on -- a branch
     that exists only because of the schema.
  3. ORDERABILITY. "Approved in March, migrated in July, retired in November" is one
     timeline for one model. Across tables it is a join on a timestamp.
  4. A second table is a second provisioning step and a second place for the region to be
     wrong. `core.region_config.table_region`'s own docstring records that this repo
     already has tables reached on two different region resolutions from different routes.

WHAT THAT COSTS, STATED RATHER THAN DISCOVERED LATER, and it costs MORE than the tombstone
did. There is one tombstone per model, bounded by the ~134-model estate. There is one change
row per EVENT, and the log grows without bound. Two consequences:

  * `is_queue_row` had to become a SET test, in `core/model_decision_store.py`, or every
     change row would have appeared in the Approval Queue as an item awaiting a vote and
     inflated `GET /approval-requests/summary/counts`. With one row per model that would
     have been a handful of stray rows; with one per event it would have been the queue.
  * The bounded Scan's page budget is far more likely to bind. `scan_truncated` is
     therefore not a formality here: once it is true every count in the log is a FLOOR and
     the response says so. Past a few thousand changes this needs a GSI on `decision_type`,
     which is a Terraform change outside this module. That is the trigger, written down so
     it is a decision rather than a surprise.

IDEMPOTENCY: ONE ROW PER CAUSE, NOT ONE PER MODEL. `decision_id_for(model_id)` was right for
a tombstone and would be WRONG here -- two migrations of one model years apart are two
changes, and a key derived from the model id alone would refuse the second. So
`change_id_for` keys on the CAUSE:

    auto-write   the id of the decision that caused it (an approval request id, or the
                 deterministic decommission decision id). A retry of the same decision
                 re-derives the same key, so a double submit cannot double-write.
    manual       a digest of the payload's load-bearing fields INCLUDING a caller-supplied
                 `occurred_at`. An identical retry collapses to one row; two genuinely
                 different changes get two rows.

The limit of that, said out loud: two changes with the same model, type, reason, successor,
rollback target and justification job, recorded with no `occurred_at` on either, collapse
into one row. For a log that is the right default -- the alternative is a key containing a
clock, which makes every retry a new row and turns a flaky client into a fabricated history.
A caller that means two really-distinct changes supplies `occurred_at`, and the field's
description says so.
"""

from __future__ import annotations

import hashlib
import logging
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple

from botocore.exceptions import BotoCoreError, ClientError

from core.model_decision_store import (
    DECISION_TYPE_MODEL_CHANGE,
    RESOURCE_KIND_MODEL,
    is_queue_row,
)
from core.model_id import canonical_model_id

# The ops change log's own models. A one-way dependency: `models/govern_operations.py`
# imports nothing from `services/`, so importing it here cannot cycle -- checked rather
# than assumed, because `project_to_ops_changes` below is the seam where a model change
# reaches the platform timeline and a lazy import there would hide the direction.
from models.govern_operations import ChangeRecord, ChangeStatus, OpsChangeType
from models.govern_model_change import (
    AUTO_WRITTEN_CHANGE_TYPES,
    AWS_LIFECYCLE_IS_READ_LIVE_NOTE,
    CHANGE_TYPE_DECIDED_BY,
    ChangeDecider,
    ModelChangeLog,
    ModelChangePlan,
    ModelChangeRecord,
    ModelChangeRequest,
    ModelChangeResult,
    ModelChangeType,
    ModelStateSnapshot,
    SnapshotBasis,
    SuccessorCheck,
    SuccessorVerdict,
    SuccessorVerification,
)

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# The vocabulary. Every literal that crosses a store or an API boundary lives here so a
# reader and a writer cannot disagree about it.
# ---------------------------------------------------------------------------

#: Terminal `status` on the stored row. NOT one of `approval_requests.STATUSES`, on purpose:
#: a change log entry records something that already happened. It is never pending, never
#: awaiting a vote, and must not be approvable. `_record_decision` 409s on any row whose
#: `status != "pending"`, which is what enforces that, and it needed no change to do so --
#: verified rather than assumed.
CHANGE_STATUS = "recorded"

#: `action` on the stored row.
CHANGE_ACTION = "model-change"

#: `action` on the AUDIT event, and the reporting filter published in the log response so a
#: surface does not have to guess it. Equal to CHANGE_ACTION by coincidence of naming, kept
#: as two constants because they cross two different boundaries.
AUDIT_ACTION = "model-change"

#: `action` on the audit event the DECOMMISSION path appends. The change log's
#: reconciliation needs it because a `decommissioned` change record links to THAT event
#: rather than appending a second one for the same decision.
DECOMMISSION_AUDIT_ACTION = "model-decommission"

#: Prefix of the deterministic key. Readable on purpose -- an examiner reading the raw
#: DynamoDB item should see the model and the change type without a lookup table, and
#: neither is a secret (`canonical_model_id` has already stripped any ARN, which is what
#: removes the account id).
CHANGE_ID_PREFIX = "mchg-"

#: Characters of the sha256 hex digest carried in a change id. 16 hex chars is 64 bits;
#: at the scale of this log (thousands of rows over the life of the estate) the collision
#: probability is negligible, and the digest is not a security boundary -- the conditional
#: put is. Shorter than the full digest purely so the key stays readable next to the model
#: id it already contains.
_DIGEST_CHARS = 16

#: `ChangeScan.store` when `APPROVAL_REQUESTS_TABLE_NAME` is unset.
#:
#: NAMED, because it is the discriminator between two findings a caller MUST keep apart.
#: An unconfigured store means no model change can be RECORDED at all, so there is nothing
#: to be missing -- while a store that was configured and did not answer may be hiding rows.
#: `GET /operations/changes` caveats the second and stays silent about the first: a caveat
#: that does not apply is its own kind of dishonesty, and an unfalsifiable one (the same
#: reasoning `_query_read`'s `truncated` flag in the operations service is built on).
STORE_NOT_CONFIGURED = "decision-store-not-configured"

#: Pages of Scan to walk before declaring the result a floor. 20 pages is ~20MB. See the
#: module docstring: this bound is likelier to bind here than on the retirement register.
_SCAN_MAX_PAGES = 20

#: Current stored schema version. Bumped only when a reader must branch.
SCHEMA_VERSION = 1

#: Newest audit events the reconciliation reads. `GovernAuditService.query_events` applies
#: this as a server-side `Limit` over a newest-first single-partition query, so it is a
#: WINDOW, not a filter: a change older than the newest `_AUDIT_SCAN_LIMIT` CONFIG events
#: falls outside it and its audit row cannot be found, making `audit_backed` a FLOOR. The
#: log's note says so whenever the window could be binding. Measured 2026-11-03: the live
#: `fsi-control-plane-govern-audit` table held 102 items in total, so the window is two
#: orders of magnitude clear of binding today -- which is not the same as "cannot bind".
_AUDIT_SCAN_LIMIT = 1000

#: Ceiling applied to a stored reason on the READ path. Mirrors the request model's
#: `REASON_MAX_CHARS`; kept as its own name so a reader does not mistake a read-path bound
#: for input validation (the validator lives on `ModelChangeRequest`).
REASON_MAX_CHARS_FALLBACK = 2000

#: Field separator inside the digest pre-image. A control character, so no legal field
#: value can contain it: joining on "-" or ":" would let ("a-b", "c") and ("a", "b-c")
#: produce the SAME digest, which is the classic length-extension-by-delimiter collision
#: and would silently merge two different changes into one row.
_DIGEST_SEP = "\x1f"


def change_id_for(
    model_id: str,
    change_type: ModelChangeType,
    *,
    cause_id: Optional[str] = None,
    occurred_at: Optional[str] = None,
    reason: Optional[str] = None,
    successor_model_id: Optional[str] = None,
    rollback_to: Optional[str] = None,
    justified_by_job: Optional[str] = None,
) -> str:
    """The deterministic change id. PURE -- no clock, no uuid, no I/O.

    This is the `clientRequestToken`-equivalent for this write path, and determinism is
    what makes a retry safe: the same cause (or the same payload) always maps to the same
    DynamoDB key, and a conditional put is the whole idempotency mechanism.

    TWO IDENTITY RULES, because this log has two kinds of writer:

      `cause_id` given    AUTO-WRITE. The identity is the DECISION, so the digest covers
                          only the change type and the cause id. Nothing else can vary: a
                          retry of the same approval or the same decommission apply lands
                          on the same key even if the composed reason differs, which it can
                          (the approval comment is caller text).
      `cause_id` None     MANUAL. The identity is the PAYLOAD: occurred_at, reason,
                          successor, rollback target and justification job. Every one of
                          those is in the digest because every one of them is a fact about
                          the change rather than about the request, so two records differing
                          in any of them are two changes. `occurred_at` is what lets a
                          caller record two genuinely distinct changes of the same shape.

    The model id is BOTH in the digest and in the readable tail. That is not redundant: the
    tail is for a human reading raw DynamoDB, the digest is what makes two models' keys
    differ even if a future caller passes a model id that collides with the prefix format.
    """
    cid = canonical_model_id(model_id)
    if cause_id:
        pre = _DIGEST_SEP.join(["cause", change_type.value, cid, str(cause_id)])
    else:
        pre = _DIGEST_SEP.join(
            [
                "payload",
                change_type.value,
                cid,
                (occurred_at or "").strip(),
                (reason or "").strip(),
                canonical_model_id(successor_model_id or ""),
                canonical_model_id(rollback_to or ""),
                (justified_by_job or "").strip(),
            ]
        )
    digest = hashlib.sha256(pre.encode("utf-8")).hexdigest()[:_DIGEST_CHARS]
    return f"{CHANGE_ID_PREFIX}{change_type.value}-{cid}-{digest}"


# ---------------------------------------------------------------------------
# Tri-state coercion. Defined here rather than imported from the decommission service:
# these are three short functions, and importing another module's privates to save nine
# lines would couple two stores' parsers together for no gain.
# ---------------------------------------------------------------------------


def _as_int(value: Any) -> Optional[int]:
    """DynamoDB numbers arrive as `Decimal`. `is None` rather than falsiness, so a stored
    0 invocation count survives the round trip as 0 and does not become null."""
    if value is None:
        return None
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, Decimal):
        return int(value)
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _as_float(value: Any) -> Optional[float]:
    """Same contract for the score fields. A stored 0.0 safety mean is the BEST possible
    value, so it must never be flattened to null."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, Decimal):
        return float(value)
    try:
        return float(value)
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


def _ddb_safe(value: Any) -> Any:
    """Recursively make a value storable through the DynamoDB RESOURCE API.

    THE TRAP THIS CLOSES, which is not theoretical. `boto3`'s resource-level `put_item`
    raises `TypeError: Float types are not supported. Use Decimal types instead.` -- and
    this item carries four floats (`quality_mean`, `safety_mean`, `quality_floor`,
    `safety_ceiling`). The retirement tombstone has none, so the precedent this module
    follows does not exercise the path, and a float would have surfaced only as a 500 on
    the first real apply against a configured table. `Decimal(str(x))` rather than
    `Decimal(x)` so 0.95 stores as 0.95 and not as its binary expansion.

    `None` is preserved: boto3 serialises it to the DynamoDB NULL type, and a null here
    means NOT MEASURED, which must survive the write.
    """
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _ddb_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_ddb_safe(v) for v in value]
    return value


# ---------------------------------------------------------------------------
# Snapshot construction
# ---------------------------------------------------------------------------


def snapshot_from_spine(spine: Any, model_id: str, *, at: str) -> ModelStateSnapshot:
    """The governance state of ONE model, read from the onboarding spine. OBSERVED basis.

    `spine` is a `models.govern_model_onboarding.ModelOnboardingResponse`, taken as `Any`
    so this module does not import the spine's model just to annotate one parameter -- the
    fields it reads are named below and nothing else is touched.

    EVERY FIELD IS GATED ON THE SPINE'S OWN `*_measured` FLAG, not on the row's existence.
    A model ABSENT from the population when the catalog read ANSWERED is a measured
    negative; the same absence when the read FAILED is unknown. Collapsing the two is how a
    change log comes to record "this model was not in use" about a model nobody managed to
    look up.

    NO AWS LIFECYCLE FACTS. `lifecycle`, `eol_date`, `legacy_at` and `in_catalog` are
    deliberately not copied; see AWS_LIFECYCLE_IS_READ_LIVE_NOTE.
    """
    cid = canonical_model_id(model_id)
    row = next((r for r in getattr(spine, "rows", []) or [] if r.model_id == cid), None)

    catalog_ok = bool(getattr(spine, "catalog_measured", False))
    evals_ok = bool(getattr(spine, "evals_measured", False))
    approvals_ok = bool(getattr(spine, "approvals_measured", False))
    invocations_ok = bool(getattr(spine, "invocations_measured", False))
    decommissions_ok = bool(getattr(spine, "decommissions_measured", False))
    thresholds = getattr(spine, "thresholds", None)

    # THE SPINE OBJECT EXISTING IS NOT A MEASUREMENT. `get_onboarding` returns a response
    # with every `*_measured` flag False when all four of its reads failed, and a snapshot
    # built from that is a wall of nulls. Publishing it with `measured=True` would present
    # those nulls as findings -- "not approved, not evaluated, not in use" -- which is the
    # reassuring reading of a model nobody managed to look up. So `measured` is the
    # DISJUNCTION of the spine's own flags: at least one read answered.
    #
    # `catalog_measured` participates in that disjunction and is deliberately not stored
    # anywhere: it gates `in_catalog`, an AWS fact this snapshot does not carry. Named here
    # so the omission reads as a decision rather than an oversight.
    any_read_answered = catalog_ok or evals_ok or approvals_ok or invocations_ok
    if not any_read_answered:
        return ModelStateSnapshot(
            basis=SnapshotBasis.OBSERVED, captured_at=at, measured=False
        )

    return ModelStateSnapshot(
        basis=SnapshotBasis.OBSERVED,
        captured_at=at,
        measured=True,
        stage=(row.stage if row else None),
        gate_verdict=(row.gate_verdict if row else None),
        approved=((row.approved if row else False) if approvals_ok else None),
        decommissioned=(
            (row.decommissioned if row else False) if decommissions_ok else None
        ),
        evaluated=((row.evaluated if row else False) if evals_ok else None),
        eval_job_count=((row.eval_job_count if row else 0) if evals_ok else None),
        best_job_name=(row.best_job_name if row else None),
        quality_mean=(row.quality_mean if row else None),
        safety_mean=(row.safety_mean if row else None),
        in_use=((row.in_use if row else False) if invocations_ok else None),
        invocations=((row.invocations if row else 0) if invocations_ok else None),
        invocation_window_hours=getattr(spine, "invocation_window_hours", None),
        quality_floor=getattr(thresholds, "quality_floor", None),
        safety_ceiling=getattr(thresholds, "safety_ceiling", None),
        min_records=getattr(thresholds, "min_records", None),
    )


def compose_after(
    before: Optional[ModelStateSnapshot], *, at: str, **moved: Any
) -> Optional[ModelStateSnapshot]:
    """The post-change snapshot, built from `before` plus ONLY the fields the decision moves.

    COMPOSED, NOT OBSERVED, and labelled so. This is legitimate exactly where the writer IS
    the decision: a decommission apply knows `decommissioned` becomes True and knows nothing
    else changed, so composing that one field is a statement of what the decision MEANS, not
    a claim about a read. Anywhere the outcome has to be observed, this returns None rather
    than guessing -- the manual write path never calls it.

    Returns None when `before` is None: an "after" with no "before" is a snapshot of nothing.
    """
    if before is None:
        return None
    return before.model_copy(
        update={"basis": SnapshotBasis.COMPOSED, "captured_at": at, **moved}
    )


# ---------------------------------------------------------------------------
# Successor verification
# ---------------------------------------------------------------------------


def verify_successor(
    successor_model_id: Optional[str],
    *,
    spine: Any,
    approvals: Optional[Dict[str, bool]],
    at: str,
) -> SuccessorVerification:
    """Is the named successor ACTIVE + evaluated + approved, AT THIS INSTANT?

    THE DEFECT THIS PREVENTS SHIPPED ONCE ALREADY: the deleted change-management surface
    recommended `sonnet-4-5` as the target for `sonnet-4-0` after AWS had marked sonnet-4-5
    LEGACY. Measured on this account 2026-11-04, `anthropic.claude-sonnet-4-5-20250929-v1:0`
    is LEGACY, in production, and stops serving 2027-04-08.

    PROVENANCE, SPLIT, because the two halves were established differently. The lifecycle
    half I measured myself at 09:4x on 2026-11-04 via `bedrock:ListFoundationModels` in
    us-east-1: 124 model summaries, 8 LEGACY, `claude-sonnet-4-5-20250929-v1:0` with
    `legacyTime=2026-10-08T08:00Z` and `endOfLifeTime=2027-04-08T08:00Z`, and the eight
    legacy->EOL gaps exactly {181,181,181,182,184,184,184,185} days. The "in production"
    half is NOT mine: it is the repo's existing measurement at
    `api/routes/govern_models.py:824` and `tests/test_govern_models_catalog_honesty.py:427`,
    whose predicate is a 720h read of the `/aws/bedrock/model-invocations` log group finding
    161 invocations for it -- the only LEGACY model with any. Carried with its predicate
    because a count without one is how the "17 of 11,526" figure in this repo acquired
    authority by restatement.

    THREE LEGS, EACH TRI-STATE, AND `FAIL` DOMINATES `UNKNOWN`. A successor AWS has marked
    LEGACY is unfit whether or not its approval read answered, so one FAIL settles the
    verdict; only an all-clear with no unknowns is `VERIFIED`.

    WHAT EACH LEG IS MEASURED AGAINST, with its denominator:

      active     `spine.catalog_measured` gates it. A successor reachable only through an
                 inference profile (`profile_only`, 7 such models on this account) has no
                 catalog `modelLifecycle` at all, so it is UNKNOWN -- not FAIL. Calling it
                 a failure would refuse a legitimate target; calling it a pass would assert
                 an ACTIVE lifecycle nobody read.
      evaluated  `spine.evals_measured` gates it, and `spine.evals_unscored` DOWNGRADES a
                 negative to UNKNOWN. While jobs are completed-but-unread the evaluated
                 count is a FLOOR (observed 3 then 8 of 34 on 2026-11-03, moving the
                 evaluated count 25 -> 22 with every measured flag still True), so a model
                 that looks unevaluated may simply be unread. A POSITIVE is unaffected and
                 is checked first.
      approved   `approvals is None` gates it. That dict comes from THIS module's own scan
                 of the decision store, not from the spine, which is why a measured negative
                 is available here at all: "the store answered and holds no approval for X"
                 is a finding, and "the store did not answer" is not.
    """
    cid = canonical_model_id(successor_model_id or "")
    if not cid:
        return SuccessorVerification(
            successor_model_id=None,
            verdict=SuccessorVerdict.NO_SUCCESSOR,
            verified_at=at,
            active=SuccessorCheck.UNKNOWN,
            evaluated=SuccessorCheck.UNKNOWN,
            approved=SuccessorCheck.UNKNOWN,
            evidence=[
                "no successor was named, so there is nothing to verify. The three legs read "
                "UNKNOWN because they were not evaluated -- read `verdict` first."
            ],
        )

    evidence: List[str] = []
    row = next((r for r in getattr(spine, "rows", []) or [] if r.model_id == cid), None)

    catalog_ok = bool(getattr(spine, "catalog_measured", False))
    evals_ok = bool(getattr(spine, "evals_measured", False))
    unscored = int(getattr(spine, "evals_unscored", 0) or 0)
    completed = int(getattr(spine, "evals_completed_total", 0) or 0)

    # ---- leg 1: ACTIVE ----
    if not catalog_ok:
        active = SuccessorCheck.UNKNOWN
        evidence.append(
            f"active=UNKNOWN: the catalog read (list_foundation_models) did not answer, so "
            f"'{cid}' is not known to be inactive -- it is not known to be active."
        )
    elif row is not None and getattr(row, "profile_only", False) and not row.in_catalog:
        active = SuccessorCheck.UNKNOWN
        evidence.append(
            f"active=UNKNOWN: '{cid}' is reachable only through an inference profile and "
            "has no catalog row, so it carries no modelLifecycle to read. A real candidate "
            "(7 such models on this account), but its ACTIVE status is unverifiable."
        )
    elif row is None or not row.in_catalog:
        active = SuccessorCheck.FAIL
        evidence.append(
            f"active=FAIL: the catalog read answered and '{cid}' has no catalog row in any "
            "governed region, so it cannot receive a workload."
        )
    elif not (row.lifecycle or "").strip():
        active = SuccessorCheck.UNKNOWN
        evidence.append(
            f"active=UNKNOWN: '{cid}' is in the catalog but returned no "
            "modelLifecycle.status, so ACTIVE cannot be asserted."
        )
    elif (row.lifecycle or "").strip().upper() == "ACTIVE":
        active = SuccessorCheck.PASS
        evidence.append(
            f"active=PASS: AWS reported modelLifecycle.status=ACTIVE for '{cid}' at {at}. "
            "This is a verdict about that instant and no other -- AWS can move a lifecycle, "
            "which is exactly how the sonnet-4-5 recommendation went stale."
        )
    else:
        active = SuccessorCheck.FAIL
        evidence.append(
            f"active=FAIL: AWS reported modelLifecycle.status="
            f"'{(row.lifecycle or '').strip()}' for '{cid}' at {at}. Migrating onto a model "
            "AWS has already retired is the defect this check exists for."
        )

    # ---- leg 2: EVALUATED ----
    if not evals_ok:
        evaluated = SuccessorCheck.UNKNOWN
        evidence.append(
            "evaluated=UNKNOWN: the evaluation leaderboard did not answer, so the "
            "successor's evaluation history is unread, not empty."
        )
    elif row is not None and row.evaluated and (row.eval_job_count or 0) >= 1:
        evaluated = SuccessorCheck.PASS
        evidence.append(
            f"evaluated=PASS: '{cid}' has {row.eval_job_count} completed evaluation job(s) "
            f"of {completed} the leaderboard enumerated; the gate verdict rests on "
            f"'{row.best_job_name or 'an unnamed job'}'."
        )
    elif unscored > 0:
        evaluated = SuccessorCheck.UNKNOWN
        evidence.append(
            f"evaluated=UNKNOWN: {unscored} of {completed} completed evaluation job(s) were "
            "not scored before the leaderboard's deadline, so the evaluated count is a "
            f"FLOOR and '{cid}' is indistinguishable from a model whose results are merely "
            "unread."
        )
    else:
        evaluated = SuccessorCheck.FAIL
        evidence.append(
            f"evaluated=FAIL: the leaderboard answered with all {completed} completed job(s) "
            f"scored, and '{cid}' has none. A successor with no evaluation has no evidence "
            "behind it."
        )

    # ---- leg 3: APPROVED ----
    if approvals is None:
        approved = SuccessorCheck.UNKNOWN
        evidence.append(
            "approved=UNKNOWN: the decision store did not answer, so the successor is not "
            "known to be unapproved."
        )
    elif approvals.get(cid) is True:
        approved = SuccessorCheck.PASS
        evidence.append(
            f"approved=PASS: the decision store answered and holds a recorded approval for "
            f"'{cid}' among {len(approvals)} model(s) with a decision row."
        )
    else:
        approved = SuccessorCheck.FAIL
        evidence.append(
            f"approved=FAIL: the decision store answered and holds NO approval for '{cid}' "
            f"({len(approvals)} model(s) have a decision row). Migrating onto an unapproved "
            "model is a governance gap, not a technical one."
        )

    legs = (active, evaluated, approved)
    if SuccessorCheck.FAIL in legs:
        verdict = SuccessorVerdict.FAILED
    elif SuccessorCheck.UNKNOWN in legs:
        verdict = SuccessorVerdict.UNKNOWN
    else:
        verdict = SuccessorVerdict.VERIFIED

    return SuccessorVerification(
        successor_model_id=cid,
        verdict=verdict,
        verified_at=at,
        active=active,
        evaluated=evaluated,
        approved=approved,
        evidence=evidence,
    )


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------


def _snapshot_from_item(raw: Any) -> Optional[ModelStateSnapshot]:
    if not isinstance(raw, dict) or not raw:
        return None
    basis_raw = (str(raw.get("basis") or "")).strip().lower()
    try:
        basis = SnapshotBasis(basis_raw)
    except ValueError:
        basis = SnapshotBasis.OBSERVED
    return ModelStateSnapshot(
        basis=basis,
        captured_at=_clean(raw.get("captured_at"), 64),
        measured=bool(_as_bool(raw.get("measured")) or False),
        stage=_clean(raw.get("stage"), 64),
        gate_verdict=_clean(raw.get("gate_verdict"), 64),
        approved=_as_bool(raw.get("approved")),
        decommissioned=_as_bool(raw.get("decommissioned")),
        evaluated=_as_bool(raw.get("evaluated")),
        eval_job_count=_as_int(raw.get("eval_job_count")),
        best_job_name=_clean(raw.get("best_job_name"), 240),
        quality_mean=_as_float(raw.get("quality_mean")),
        safety_mean=_as_float(raw.get("safety_mean")),
        in_use=_as_bool(raw.get("in_use")),
        invocations=_as_int(raw.get("invocations")),
        invocation_window_hours=_as_int(raw.get("invocation_window_hours")),
        quality_floor=_as_float(raw.get("quality_floor")),
        safety_ceiling=_as_float(raw.get("safety_ceiling")),
        min_records=_as_int(raw.get("min_records")),
    )


def _check(raw: Any) -> SuccessorCheck:
    try:
        return SuccessorCheck((str(raw or "")).strip().lower())
    except ValueError:
        # An unreadable leg is UNKNOWN, never PASS. The direction matters: defaulting a
        # corrupt value to PASS would manufacture a clean verification.
        return SuccessorCheck.UNKNOWN


def _verification_from_item(raw: Any) -> Optional[SuccessorVerification]:
    if not isinstance(raw, dict) or not raw:
        return None
    try:
        verdict = SuccessorVerdict((str(raw.get("verdict") or "")).strip().lower())
    except ValueError:
        verdict = SuccessorVerdict.UNKNOWN
    ev = raw.get("evidence")
    return SuccessorVerification(
        successor_model_id=_clean(raw.get("successor_model_id"), 400),
        verdict=verdict,
        verified_at=_clean(raw.get("verified_at"), 64),
        active=_check(raw.get("active")),
        evaluated=_check(raw.get("evaluated")),
        approved=_check(raw.get("approved")),
        evidence=[str(x) for x in ev] if isinstance(ev, list) else [],
    )


def record_from_item(item: Dict[str, Any]) -> Optional[ModelChangeRecord]:
    """Parse one stored change row. Returns None for a row that is not one.

    Tolerant of a missing timestamp or a missing snapshot -- a malformed row is still
    evidence that a change happened, and dropping it would UNDERCOUNT changes, which on a
    change log is the flattering direction (fewer changes reads as a stabler estate).

    An UNKNOWN `change_type` is the one thing it refuses, and that is deliberate: the enum
    is closed so that no renderer can meet a value it has no branch for, and admitting an
    unknown one here would reintroduce exactly that. Such a row is logged and skipped, and
    the skip is counted into the log's note so the row is visible as a defect rather than
    silently absent.
    """
    if is_queue_row(item):
        return None
    if (str(item.get("decision_type") or "")).strip().lower() != DECISION_TYPE_MODEL_CHANGE:
        return None
    cid = canonical_model_id(item.get("resource_id") or "")
    if not cid:
        return None
    try:
        change_type = ModelChangeType((str(item.get("change_type") or "")).strip().lower())
    except ValueError:
        logger.warning(
            "Model change row %s carries change_type=%r, which is not in the closed enum; "
            "skipping it rather than admitting a value no renderer branches on.",
            item.get("request_id"),
            item.get("change_type"),
        )
        return None

    return ModelChangeRecord(
        change_id=str(item.get("request_id") or ""),
        model_id=cid,
        display_name=_clean(item.get("resource_label"), 240),
        change_type=change_type,
        occurred_at=_clean(item.get("occurred_at"), 64),
        recorded_at=_clean(item.get("recorded_at") or item.get("created_at"), 64),
        actor=_clean(item.get("decided_by") or item.get("requested_by"), 240) or "unknown",
        # A stored row with an empty reason is not silently prettified: the placeholder
        # NAMES the defect so it is findable, rather than rendering blank.
        reason=_clean(item.get("reason"), REASON_MAX_CHARS_FALLBACK)
        or "(no reason recorded on this row)",
        before=_snapshot_from_item(item.get("before")),
        after=_snapshot_from_item(item.get("after")),
        state_capture_note=_clean(item.get("state_capture_note"), 1000),
        justified_by_job=_clean(item.get("justified_by_job"), 240),
        successor_model_id=_clean(item.get("successor_model_id"), 400),
        successor_verification=_verification_from_item(item.get("successor_verification")),
        rollback_to=_clean(item.get("rollback_to"), 400),
        approval_decision_id=_clean(item.get("approval_decision_id"), 400),
        audit_event_id=_clean(item.get("audit_event_id"), 120),
        schema_version=_as_int(item.get("schema_version")) or SCHEMA_VERSION,
    )


class ChangeScan:
    """The result of ONE scan of the decision store: change rows AND the approval set.

    Two answers from one read, and that is said out loud rather than implied: `measured`
    governs BOTH, so a consumer must not treat their agreement as corroboration. There is
    one read behind it.
    """

    __slots__ = ("records", "approvals", "measured", "truncated", "store", "skipped")

    def __init__(
        self,
        records: List[ModelChangeRecord],
        approvals: Optional[Dict[str, bool]],
        measured: bool,
        truncated: bool,
        store: Optional[str],
        skipped: int = 0,
    ) -> None:
        self.records = records
        self.approvals = approvals
        self.measured = measured
        self.truncated = truncated
        self.store = store
        #: Rows that looked like change rows but carried an out-of-enum `change_type`.
        self.skipped = skipped


class AutoWriteOutcome:
    """What an auto-write did. Returned rather than raised, because the DECISION already
    landed and a failed change-log row must not undo it or 500 the caller."""

    __slots__ = ("written", "change_id", "record", "note", "audit_event_id", "audit_durable")

    def __init__(
        self,
        *,
        written: bool,
        change_id: str,
        record: Optional[ModelChangeRecord] = None,
        note: Optional[str] = None,
        audit_event_id: Optional[str] = None,
        audit_durable: Optional[bool] = None,
    ) -> None:
        self.written = written
        self.change_id = change_id
        self.record = record
        self.note = note
        self.audit_event_id = audit_event_id
        self.audit_durable = audit_durable


class GovernModelChangeService:
    """Reads and (only on an explicit confirmed apply, or an auto-write hook) records changes.

    `region` names the GOVERNED region a change was decided in. The STORE's region is
    resolved independently through `region_config.table_region("APPROVAL_REQUESTS")`, which
    is the same resolution the onboarding spine's reader and the decommission writer use --
    and that identity is load-bearing. A writer resolving the region differently from the
    reader would put a change row in a table the log cannot see, and the log would then
    truthfully report "the store answered and holds no changes" over a change that had
    definitely been written.
    """

    def __init__(self, region: str = "us-east-1"):
        self.region = region

    # ------------------------------------------------------------------
    # Store plumbing. Identical to the decommission writer's, deliberately: these two
    # write to the same table and a divergence in how they reach it is the one defect that
    # would be invisible from both ends.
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
        `approval_requests._table()` and the decommission writer document the same choice.
        """
        from core import aws_clients

        return aws_clients.resource("dynamodb", self.table_region()).Table(self.table_name())

    # ------------------------------------------------------------------
    # READ
    # ------------------------------------------------------------------

    def scan_changes(self) -> ChangeScan:
        """Every model change row in the store, plus the approval set, from ONE pass.

        AN UNPROVISIONED STORE IS UNKNOWN, NOT EMPTY. `APPROVAL_REQUESTS_TABLE_NAME`
        defaults to `""` (core/config.py), in which case this returns `measured=False`,
        `approvals=None` and no records. Returning an empty list with `measured=True` would
        publish "no model has ever changed" as a measured finding about an estate where no
        change can be RECORDED at all.
        """
        name = self.table_name()
        if not name:
            return ChangeScan([], None, False, False, STORE_NOT_CONFIGURED)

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
                # scan finishing. Every count is a floor from here on.
                truncated = bool(key)
        except (ClientError, BotoCoreError) as e:
            logger.warning("ModelChange: store read failed: %s", type(e).__name__)
            return ChangeScan([], None, False, False, None)
        except Exception as e:  # noqa: BLE001 - a broken store read must degrade, not 500
            logger.warning("ModelChange: store read failed: %s", type(e).__name__)
            return ChangeScan([], None, False, False, None)

        records: List[ModelChangeRecord] = []
        approvals: Dict[str, bool] = {}
        skipped = 0
        for r in rows:
            if (r.get("resource_kind") or "") != RESOURCE_KIND_MODEL:
                continue
            cid = canonical_model_id(r.get("resource_id") or "")
            if not cid:
                continue
            if is_queue_row(r):
                # Any approval wins over a pending/denied row for the same model: the
                # question the `approved` leg asks is "is there a recorded approval", and a
                # later denial does not erase an earlier approval having existed. Same rule
                # the spine's own approval read uses, so the two cannot disagree.
                approvals[cid] = approvals.get(cid, False) or (
                    (r.get("status") or "").lower() == "approved"
                )
                continue
            dtype = (str(r.get("decision_type") or "")).strip().lower()
            if dtype != DECISION_TYPE_MODEL_CHANGE:
                continue
            rec = record_from_item(r)
            if rec is None:
                skipped += 1
                continue
            records.append(rec)

        # Newest first, with `change_id` as the tie-break so the order is TOTAL. A sort on
        # the timestamp alone is unstable across pages when two changes share an instant,
        # which makes a paged reader's view of the log non-deterministic.
        records.sort(key=lambda r: ((r.occurred_at or ""), r.change_id), reverse=True)
        return ChangeScan(records, approvals, True, truncated, "approval-store", skipped)

    # ------------------------------------------------------------------
    # PLAN
    # ------------------------------------------------------------------

    def build_plan(
        self,
        req: ModelChangeRequest,
        *,
        spine: Any = None,
        scan: Optional[ChangeScan] = None,
        at: Optional[str] = None,
    ) -> ModelChangePlan:
        """What an apply would write, plus the verification and the snapshot. NO WRITES.

        `spine=None` is NOT an empty spine, and that is the whole reason the parameter is
        typed as Optional rather than defaulted to a fresh read: None means the caller could
        not read the spine at all, which leaves `context_measured=False`, the snapshot
        unmeasured and every verification leg UNKNOWN -- so the plan says "I cannot tell you
        whether this successor is fit" instead of implying it is not.
        """
        now = at or datetime.now(timezone.utc).isoformat()
        cid = canonical_model_id(req.model_id)
        successor = canonical_model_id(req.successor_model_id or "") or None
        rollback = canonical_model_id(req.rollback_to or "") or None
        occurred = _clean(req.occurred_at, 64)
        name = self.table_name()

        change_id = change_id_for(
            cid or req.model_id,
            req.change_type,
            occurred_at=occurred,
            reason=req.reason,
            successor_model_id=successor,
            rollback_to=rollback,
            justified_by_job=req.justified_by_job,
        )

        blocking: List[str] = []
        warnings: List[str] = []

        if not cid:
            blocking.append(
                f"'{req.model_id}' does not reduce to a canonical model id, so there is no "
                "join key to record a change against."
            )
        if not name:
            blocking.append(
                "APPROVAL_REQUESTS_TABLE_NAME is unset, so no change can be RECORDED. This "
                "is the same reason the onboarding spine reports approval state as unknown "
                "rather than negative."
            )
        if req.change_type in AUTO_WRITTEN_CHANGE_TYPES:
            # Defence in depth. The route refuses this with a 400 before reaching here; this
            # arm exists for an in-process caller that builds the request directly, because
            # a hand-written `approved` row would be a record of a decision nobody took.
            blocking.append(
                f"change_type '{req.change_type.value}' is written only by the decision it "
                "records, never by hand. An `approved` change comes from approving a model "
                "row in the approval queue; a `decommissioned` change comes from "
                "POST /govern/models/decommission."
            )
        if successor and successor == cid:
            blocking.append(
                "The successor is the same model as the one being changed, which would "
                "record a model as its own replacement."
            )

        if scan is None:
            scan = self.scan_changes()
        existing = next((r for r in scan.records if r.change_id == change_id), None) if scan.measured else None
        already = existing is not None
        if not scan.measured and name:
            warnings.append(
                "the store did not answer, so this plan cannot tell you whether this exact "
                "change is ALREADY recorded. The conditional put makes an apply safe "
                "regardless -- it will report the existing record rather than overwrite it."
            )

        context_measured = spine is not None
        before = snapshot_from_spine(spine, cid, at=now) if (spine is not None and cid) else None
        verification = verify_successor(
            successor, spine=spine, approvals=(scan.approvals if scan.measured else None), at=now
        )

        if not context_measured:
            warnings.append(
                "the onboarding spine did not answer, so NO pre-change state was captured "
                "and every successor-verification leg is UNKNOWN. A change with no prior "
                "state is not reversible from this record alone."
            )

        if verification.verdict == SuccessorVerdict.FAILED:
            warnings.append(
                f"THE NAMED SUCCESSOR FAILED VERIFICATION ({successor}): "
                + " | ".join(verification.evidence)
                + " -- this change is still RECORDABLE and will be stored with the failed "
                "verdict attached. It is neither silently accepted nor silently refused."
            )
        elif verification.verdict == SuccessorVerdict.UNKNOWN and successor:
            warnings.append(
                f"the named successor '{successor}' could NOT be verified either way: "
                + " | ".join(verification.evidence)
                + " -- unknown is not a pass."
            )

        if occurred and occurred > now:
            warnings.append(
                f"occurred_at ({occurred}) is in the FUTURE relative to the server clock "
                f"({now}), so this records a change that has not happened yet. Not blocking "
                "-- a scheduled change is a legitimate thing to log -- but `before` is a "
                "reading of the present, not of the state the change will leave."
            )

        warnings.extend(self._justification_warnings(req, spine=spine, cid=cid))

        item = None
        if cid and name:
            item = self._build_item(
                cid=cid,
                display_name=self._display_name(spine, cid) or cid,
                change_type=req.change_type,
                reason=req.reason,
                occurred_at=occurred or "<stamped at apply time>",
                recorded_at="<stamped at apply time>",
                actor="<resolved at apply time>",
                before=before,
                after=None,
                state_capture_note=self._state_capture_note(
                    before=before, after=None, manual=True
                ),
                justified_by_job=_clean(req.justified_by_job, 240),
                successor=successor,
                verification=verification,
                rollback_to=rollback,
                approval_decision_id=None,
                change_id=change_id,
            )

        return ModelChangePlan(
            model_id=cid or req.model_id,
            change_type=req.change_type,
            change_id=change_id,
            table_name=name or None,
            table_region=self.table_region() if name else None,
            item=item,
            writes=0 if (blocking or already) else 1,
            already_recorded=already,
            existing=existing,
            before=before,
            successor_verification=verification,
            context_measured=context_measured,
            blocking=blocking,
            warnings=warnings,
        )

    @staticmethod
    def _display_name(spine: Any, cid: str) -> Optional[str]:
        row = next((r for r in getattr(spine, "rows", []) or [] if r.model_id == cid), None)
        return _clean(getattr(row, "display_name", None), 240) if row else None

    @staticmethod
    def _justification_warnings(
        req: ModelChangeRequest, *, spine: Any, cid: str
    ) -> List[str]:
        """Warn when a cited evaluation job cannot be corroborated.

        NOT A VERIFICATION, and the distinction is published rather than glossed: this does
        not look the job up. It checks the cheap contradiction -- a job cited for a model the
        leaderboard says has NO completed jobs -- which is what a typo looks like. The
        unscored backlog downgrades it to silence, because while jobs are completed-but-unread
        the evaluated flag is a FLOOR and a contradiction would be an artefact of the read.
        """
        job = _clean(req.justified_by_job, 240)
        if not job or spine is None or not cid:
            return []
        if not bool(getattr(spine, "evals_measured", False)):
            return [
                f"justified_by_job='{job}' was stored unverified: the evaluation leaderboard "
                "did not answer, so it could not be corroborated either way."
            ]
        unscored = int(getattr(spine, "evals_unscored", 0) or 0)
        completed = int(getattr(spine, "evals_completed_total", 0) or 0)
        if unscored > 0:
            return [
                f"justified_by_job='{job}' was not corroborated: {unscored} of {completed} "
                "completed evaluation job(s) are unscored, so the evaluated flag is a FLOOR "
                "and any contradiction would be an artefact of the read."
            ]
        row = next((r for r in getattr(spine, "rows", []) or [] if r.model_id == cid), None)
        if row is None:
            return [
                f"justified_by_job='{job}' cites an evaluation for '{cid}', which is not in "
                f"the current model population at all ({completed} completed job(s) "
                "enumerated). That is what a mistyped model id looks like."
            ]
        if not row.evaluated:
            return [
                f"justified_by_job='{job}' cites an evaluation for '{cid}', but the "
                f"leaderboard answered with all {completed} completed job(s) scored and "
                "reports NO evaluation history for it. That is what a mistyped job name "
                "looks like."
            ]
        return []

    @staticmethod
    def _state_capture_note(
        *, before: Optional[ModelStateSnapshot], after: Optional[ModelStateSnapshot], manual: bool
    ) -> Optional[str]:
        """Why `before` and/or `after` are absent. None when nothing is missing.

        A null snapshot with no explanation is a hole. A null snapshot with this string is a
        finding -- which is the difference between "we did not capture the prior state" and
        "we cannot tell you whether we captured the prior state".
        """
        parts: List[str] = []
        if before is None:
            parts.append(
                "no pre-change state was captured: the onboarding spine did not answer, so "
                "this change is not reversible from the record alone"
            )
        elif not before.measured:
            parts.append(
                "the pre-change snapshot was attempted and every read inside it failed, so "
                "its fields are null rather than negative"
            )
        if after is None and manual:
            parts.append(
                "no post-change state was captured: this change was recorded by hand, and a "
                "server that has not observed the outcome would be inventing it"
            )
        elif after is None:
            parts.append("no post-change state was composed")
        return "; ".join(parts) if parts else None

    def _build_item(
        self,
        *,
        cid: str,
        display_name: str,
        change_type: ModelChangeType,
        reason: str,
        occurred_at: str,
        recorded_at: str,
        actor: str,
        before: Optional[ModelStateSnapshot],
        after: Optional[ModelStateSnapshot],
        state_capture_note: Optional[str],
        justified_by_job: Optional[str],
        successor: Optional[str],
        verification: Optional[SuccessorVerification],
        rollback_to: Optional[str],
        approval_decision_id: Optional[str],
        change_id: str,
    ) -> Dict[str, Any]:
        """The literal stored item.

        Shared by the plan and the apply, so the dry run shows the item that gets written
        rather than a description of it -- if these were two code paths the only thing a
        reviewer could verify is that somebody wrote both carefully.

        WHAT THE PLAN CANNOT SHOW, said precisely rather than glossed: `decided_by` /
        `requested_by` (resolved from the authenticated caller) and the three timestamps
        (`recorded_at` / `created_at` / `updated_at`, one instant stamped once), plus
        `occurred_at` when the caller did not supply one. The plan passes explicit
        `<resolved at apply time>` / `<stamped at apply time>` placeholders so they read as
        placeholders rather than as plausible values a reviewer might take for real. Every
        other field -- the reason, the snapshot, the verification verdict, the key -- is
        byte-identical between the two arms.

        The queue-compatible fields (`created_at`, `updated_at`, `status`, `requested_by`,
        `action`, `decisions`) are populated even though `is_queue_row` excludes this row
        from the queue: an unfiltered future reader of this table gets a well-formed row
        rather than one with holes in it.

        NO AWS LIFECYCLE FACTS anywhere in here. See AWS_LIFECYCLE_IS_READ_LIVE_NOTE.
        """
        item: Dict[str, Any] = {
            "request_id": change_id,
            "decision_type": DECISION_TYPE_MODEL_CHANGE,
            "schema_version": SCHEMA_VERSION,
            "resource_kind": RESOURCE_KIND_MODEL,
            "resource_id": cid,
            "resource_label": display_name,
            "action": CHANGE_ACTION,
            "status": CHANGE_STATUS,
            "change_type": change_type.value,
            # Stored as well as computed. The computed field on the record is what a
            # consumer reads (it cannot disagree with the type); this copy exists so a raw
            # DynamoDB reader and a future GSI can filter on it without a lookup table.
            "decided_by_party": CHANGE_TYPE_DECIDED_BY[change_type].value,
            "occurred_at": occurred_at,
            "recorded_at": recorded_at,
            "reason": reason,
            "successor_model_id": successor or "",
            "rollback_to": rollback_to or "",
            "justified_by_job": justified_by_job or "",
            "approval_decision_id": approval_decision_id or "",
            "state_capture_note": state_capture_note or "",
            "decided_by": actor,
            # `requested_by` and `created_at` mirror the approval rows so a generic reader
            # attributes and sorts this row correctly.
            "requested_by": actor,
            "created_at": recorded_at,
            "updated_at": recorded_at,
            "decided_in_region": self.region,
            # The one-element decision list, the same shape `_record_decision` appends, so
            # an examiner reading either kind of row finds the decision in the same place.
            "decisions": [
                {
                    "by": actor,
                    "outcome": CHANGE_STATUS,
                    "comment": reason,
                    "at": recorded_at,
                }
            ],
            "audit_event_id": "",
        }
        if before is not None:
            item["before"] = before.model_dump(mode="json")
        if after is not None:
            item["after"] = after.model_dump(mode="json")
        if verification is not None:
            item["successor_verification"] = verification.model_dump(mode="json")
        # Floats cannot go through the resource API. `model_dump(mode="json")` leaves them
        # as Python floats (JSON has no Decimal), so the conversion happens HERE, after the
        # dumps and over the whole item -- one place, so a future nested float cannot miss it.
        return _ddb_safe(item)

    # ------------------------------------------------------------------
    # APPLY (manual)
    # ------------------------------------------------------------------

    def apply(
        self,
        req: ModelChangeRequest,
        *,
        actor: str,
        spine: Any = None,
    ) -> ModelChangeResult:
        """Record the change, then its audit event. Only ever called after confirm.

        ORDER, AND WHY IT IS THIS WAY. The DynamoDB put happens FIRST and the audit append
        second, best-effort. Reversing them would allow an examiner-facing audit row
        claiming a change that never landed -- a forged record is worse than a missing one.
        With this order the worst case is a recorded change whose audit row is only
        buffered, and the response SAYS SO via `audit_durable`.
        """
        now = datetime.now(timezone.utc).isoformat()
        scan = self.scan_changes()
        plan = self.build_plan(req, spine=spine, scan=scan, at=now)
        note_parts: List[str] = []

        if plan.blocking:
            return ModelChangeResult(
                applied=False, dry_run=False, plan=plan, record=plan.existing,
                live=False, source="model-change-store",
                note="apply refused: " + "; ".join(plan.blocking),
            )

        if plan.already_recorded:
            return ModelChangeResult(
                applied=False, dry_run=False, plan=plan, record=plan.existing,
                live=True, source="model-change-store",
                note=(
                    f"this exact change is already recorded as {plan.change_id}; nothing "
                    "was written. The log is append-only and the earlier record stands. "
                    "Supply a distinct `occurred_at` to record a genuinely different change "
                    "of the same shape."
                ),
            )

        cid = canonical_model_id(req.model_id)
        occurred = _clean(req.occurred_at, 64) or now
        item = self._build_item(
            cid=cid,
            display_name=self._display_name(spine, cid) or cid,
            change_type=req.change_type,
            reason=req.reason,
            occurred_at=occurred,
            recorded_at=now,
            actor=actor,
            before=plan.before,
            after=None,
            state_capture_note=self._state_capture_note(
                before=plan.before, after=None, manual=True
            ),
            justified_by_job=_clean(req.justified_by_job, 240),
            successor=canonical_model_id(req.successor_model_id or "") or None,
            verification=plan.successor_verification,
            rollback_to=canonical_model_id(req.rollback_to or "") or None,
            approval_decision_id=None,
            change_id=plan.change_id,
        )

        ok, failure_note, concurrent = self._put(item, plan.change_id)
        if not ok:
            fresh = (
                next(
                    (r for r in self.scan_changes().records if r.change_id == plan.change_id),
                    None,
                )
                if concurrent
                else None
            )
            return ModelChangeResult(
                applied=False, dry_run=False, plan=plan, record=fresh,
                live=bool(concurrent), source="model-change-store", note=failure_note,
            )

        record = record_from_item(item)
        audit_event_id, audit_durable = self._append_audit(
            record=record, verification=plan.successor_verification, actor=actor
        )
        audit_linked: Optional[bool] = None
        if audit_event_id:
            audit_linked = self._link_audit(plan.change_id, audit_event_id)
            if record is not None:
                record = record.model_copy(update={"audit_event_id": audit_event_id})
            if audit_durable is False:
                note_parts.append(
                    "the change IS recorded, but its audit event only reached the in-memory "
                    "buffer and will be lost on the next restart"
                )
            if audit_linked is False:
                note_parts.append(
                    "the back-link from the record to the audit event did not land; the "
                    f"audit event itself carries evidence=\"change_id={plan.change_id}\", so "
                    "the two remain joinable from the audit side"
                )
        else:
            note_parts.append(
                "NO AUDIT EVENT WAS APPENDED for this change, so it is recorded in the "
                "decision store and absent from the examiner-facing audit log"
            )

        note_parts.extend(plan.warnings)

        return ModelChangeResult(
            applied=True, dry_run=False, plan=plan, record=record,
            audit_event_id=audit_event_id, audit_durable=audit_durable,
            audit_linked=audit_linked,
            live=True, source="model-change-store + govern-audit",
            note="; ".join(note_parts) if note_parts else None,
        )

    def _put(self, item: Dict[str, Any], change_id: str) -> Tuple[bool, Optional[str], bool]:
        """The conditional put. Returns `(ok, failure_note, was_concurrent)`.

        Factored out because BOTH the manual apply and the two auto-write hooks need the
        same condition and the same three outcomes, and a second copy of a
        `ConditionalCheckFailedException` handler is how one of them comes to treat a
        concurrent write as an error.
        """
        try:
            self._table().put_item(
                Item=item,
                # THE IDEMPOTENCY MECHANISM. A retry re-derives the same `request_id` and
                # lands here, where the condition fails -- so a double submit cannot create
                # a second row and cannot inflate the change count.
                ConditionExpression="attribute_not_exists(request_id)",
            )
            return True, None, False
        except ClientError as e:
            if (e.response.get("Error", {}).get("Code") or "") == "ConditionalCheckFailedException":
                return (
                    False,
                    (
                        "a change with this id was written concurrently, so this call wrote "
                        "nothing. The record on file is the one returned."
                    ),
                    True,
                )
            logger.warning(
                "ModelChange: put_item failed for %s: %s", change_id, type(e).__name__
            )
            return (
                False,
                f"the store rejected the write ({type(e).__name__}); nothing was recorded",
                False,
            )
        except Exception as e:  # noqa: BLE001
            logger.warning(
                "ModelChange: put_item failed for %s: %s", change_id, type(e).__name__
            )
            return (
                False,
                f"the store could not be written ({type(e).__name__}); nothing was recorded",
                False,
            )

    # ------------------------------------------------------------------
    # AUTO-WRITE HOOKS
    # ------------------------------------------------------------------
    #
    # THE RULE, stated once: a change record appends its own audit event UNLESS its cause
    # already appended one. Pass `cause_audit_event_id` to back-link instead of appending.
    #
    # The decommission apply appends a `model-decommission` event, so its change record
    # back-links. The approval path appends NOTHING today -- measured by reading
    # `api/routes/approval_requests.py`, which writes the queue row and the registry status
    # and never touches GovernAuditService -- so the `approved` change record appends its
    # own, which closes an audit gap on the approval path as a side effect. That is a
    # finding about the approval path and it is published in the log's note rather than
    # left implicit.

    def auto_record_decommission(
        self,
        *,
        model_id: str,
        decision_id: str,
        reason: str,
        actor: str,
        successor_model_id: Optional[str] = None,
        decided_at: Optional[str] = None,
        before: Optional[ModelStateSnapshot] = None,
        cause_audit_event_id: Optional[str] = None,
        spine: Any = None,
    ) -> AutoWriteOutcome:
        """Record the `decommissioned` change for a retirement that has just landed.

        IDEMPOTENT ON THE DECISION, not on the payload: the key is
        `change_id_for(model_id, DECOMMISSIONED, cause_id=decision_id)`, and the
        decommission decision id is itself a pure function of the model id. So a retried
        decommission apply -- which the decommission writer already turns into a no-op --
        cannot produce a second change row either.

        `before` is passed in rather than read here. The decommission route has already
        loaded the spine for its own plan, and reading it again would double the latency of
        the slowest endpoint in the module (33s cold) for data the caller is holding.
        """
        return self._auto_record(
            change_type=ModelChangeType.DECOMMISSIONED,
            model_id=model_id,
            cause_id=decision_id,
            approval_decision_id=decision_id,
            reason=reason,
            actor=actor,
            occurred_at=decided_at,
            successor_model_id=successor_model_id,
            # A retirement's after-state is exactly one field moving. Composed, labelled
            # COMPOSED, and nothing else is touched.
            after_moved={"decommissioned": True, "stage": "decommissioned"},
            before=before,
            cause_audit_event_id=cause_audit_event_id,
            spine=spine,
        )

    def auto_record_approval(
        self,
        *,
        model_id: str,
        request_id: str,
        reason: str,
        actor: str,
        display_name: Optional[str] = None,
        decided_at: Optional[str] = None,
        before: Optional[ModelStateSnapshot] = None,
        spine: Any = None,
    ) -> AutoWriteOutcome:
        """Record the `approved` change for a model approval that has just landed.

        IDEMPOTENT ON THE APPROVAL REQUEST ID. `_record_decision` already 409s on any row
        whose status is not `pending`, so one request can only be approved once; the
        conditional put on `cause_id=request_id` is the second lock, for the case where two
        callers race the same pending row.

        `before=None` IS THE NORMAL CASE HERE and it is not an oversight. The approval route
        does not read the onboarding spine -- doing so would put a 33s cold load on an
        approval write -- so no pre-change state is captured and `state_capture_note` says
        exactly that. The record is still worth having: it is the only place the estate
        records WHEN a model became allowed.
        """
        return self._auto_record(
            change_type=ModelChangeType.APPROVED,
            model_id=model_id,
            cause_id=request_id,
            approval_decision_id=request_id,
            reason=reason,
            actor=actor,
            occurred_at=decided_at,
            successor_model_id=None,
            after_moved={"approved": True},
            before=before,
            display_name=display_name,
            cause_audit_event_id=None,
            spine=spine,
        )

    def _auto_record(
        self,
        *,
        change_type: ModelChangeType,
        model_id: str,
        cause_id: str,
        approval_decision_id: Optional[str],
        reason: str,
        actor: str,
        occurred_at: Optional[str],
        successor_model_id: Optional[str],
        after_moved: Dict[str, Any],
        before: Optional[ModelStateSnapshot],
        cause_audit_event_id: Optional[str],
        spine: Any = None,
        display_name: Optional[str] = None,
    ) -> AutoWriteOutcome:
        """The shared auto-write body. NEVER RAISES.

        Every failure arm returns `written=False` with a note. The decision this records has
        ALREADY landed in the store, and a change-log row that cannot be written must not
        undo it, must not 500 the caller, and must not be silent -- the caller surfaces the
        note on its own response.
        """
        now = datetime.now(timezone.utc).isoformat()
        cid = canonical_model_id(model_id)
        change_id = change_id_for(cid or model_id, change_type, cause_id=cause_id)

        try:
            if not cid:
                return AutoWriteOutcome(
                    written=False, change_id=change_id,
                    note=(
                        f"no change-log row was written: '{model_id}' does not reduce to a "
                        "canonical model id, so there is no join key"
                    ),
                )
            if not self.table_name():
                return AutoWriteOutcome(
                    written=False, change_id=change_id,
                    note=(
                        "no change-log row was written: APPROVAL_REQUESTS_TABLE_NAME is "
                        "unset, so no change can be recorded"
                    ),
                )

            successor = canonical_model_id(successor_model_id or "") or None
            # The verification runs on the auto-write path too. A retirement that names a
            # successor is exactly the migration recommendation the sonnet-4-5 defect was,
            # and leaving it unverified here would have put the gap back on the path most
            # likely to produce it.
            scan = self.scan_changes() if successor else None
            verification = verify_successor(
                successor,
                spine=spine,
                approvals=(scan.approvals if (scan and scan.measured) else None),
                at=now,
            )
            after = compose_after(before, at=now, **after_moved)
            item = self._build_item(
                cid=cid,
                display_name=_clean(display_name, 240) or self._display_name(spine, cid) or cid,
                change_type=change_type,
                reason=reason,
                occurred_at=_clean(occurred_at, 64) or now,
                recorded_at=now,
                actor=actor,
                before=before,
                after=after,
                state_capture_note=self._state_capture_note(
                    before=before, after=after, manual=False
                ),
                justified_by_job=None,
                successor=successor,
                verification=verification,
                rollback_to=None,
                approval_decision_id=approval_decision_id,
                change_id=change_id,
            )
            if cause_audit_event_id:
                # The cause already appended the examiner-facing event; the change record
                # points at it instead of appending a second one for one decision.
                item["audit_event_id"] = cause_audit_event_id

            ok, failure_note, concurrent = self._put(item, change_id)
            if not ok:
                return AutoWriteOutcome(
                    written=False, change_id=change_id,
                    note=(
                        f"no change-log row was written for {change_id}: {failure_note}"
                        if not concurrent
                        else f"change-log row {change_id} already existed; nothing written"
                    ),
                )

            record = record_from_item(item)
            audit_event_id = cause_audit_event_id
            audit_durable: Optional[bool] = None
            if not cause_audit_event_id:
                audit_event_id, audit_durable = self._append_audit(
                    record=record, verification=verification, actor=actor
                )
                if audit_event_id:
                    self._link_audit(change_id, audit_event_id)
                    if record is not None:
                        record = record.model_copy(
                            update={"audit_event_id": audit_event_id}
                        )

            notes: List[str] = []
            if verification.verdict == SuccessorVerdict.FAILED:
                notes.append(
                    f"the change record {change_id} names successor '{successor}', which "
                    "FAILED verification: " + " | ".join(verification.evidence)
                )
            if before is None:
                notes.append(
                    f"change record {change_id} carries no pre-change state; see its "
                    "state_capture_note"
                )
            return AutoWriteOutcome(
                written=True, change_id=change_id, record=record,
                audit_event_id=audit_event_id, audit_durable=audit_durable,
                note="; ".join(notes) if notes else None,
            )
        except Exception as e:  # noqa: BLE001 - the decision already landed; see the docstring
            logger.warning(
                "ModelChange: auto-write for %s failed: %s: %s", change_id, type(e).__name__, e
            )
            return AutoWriteOutcome(
                written=False, change_id=change_id,
                note=(
                    f"no change-log row was written for {change_id} "
                    f"({type(e).__name__}); the decision itself is unaffected"
                ),
            )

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
        record: Optional[ModelChangeRecord],
        verification: Optional[SuccessorVerification],
        actor: str,
    ) -> Tuple[Optional[str], Optional[bool]]:
        """Append the examiner-facing event. Returns `(event_id, durable)`.

        CATEGORY IS `CONFIG`, AND THAT WAS CHOSEN RATHER THAN DEFAULTED, for the reason the
        decommission writer records: a new `AuditCategory` value is mirrored by two
        hand-maintained maps in `frontend/src/components/govern/AuditIncidents.tsx` --
        `catBg`, a `Record<string, string>` whose unknown key resolves to `undefined` and
        renders an UNSTYLED badge rather than failing the build, and the `categories` filter
        list, which would simply not offer the new value. CONFIG is where this repo already
        files governance state changes with no agent subject.

        THE COST OF THAT, NAMED. `govern_sr26_service._eval_audit_query` counts audit events
        by category for a control binding, so a binding on `"config"` now counts model
        changes too. That was already true of attestation writes and model retirements, so
        this adds to an existing bucket rather than creating a new confusion, and `action`
        is the discriminator that separates them (`model-change`).

        NO `control_id` AND NO `framework_id`. Both are left null deliberately. There is no
        catalog control for model change management, and this repo has measured the
        consequence of guessing: 10 of 52 stored attestations carry control ids the catalog
        has no row for. An invented control id would make this event look mapped to a
        framework requirement that does not exist.

        SEVERITY IS DERIVED FROM THE CHANGE, not fixed: HIGH when a named successor FAILED
        verification (the shape of the shipped sonnet-4-5 defect), otherwise MEDIUM. An
        examiner filtering on severity should see the unfit-successor ones.
        """
        if record is None:
            return None, None
        try:
            from models.govern_audit import AuditCategory, AuditEventCreate, AuditSeverity

            failed = bool(
                verification is not None and verification.verdict == SuccessorVerdict.FAILED
            )
            severity = AuditSeverity.HIGH if failed else AuditSeverity.MEDIUM
            party = (
                "AWS"
                if record.decided_by == ChangeDecider.AWS
                else "AVA governance"
            )
            if record.has_successor and verification is not None:
                successor_clause = (
                    f" Successor '{record.successor_model_id}' verification: "
                    f"{verification.verdict.value} (active={verification.active.value}, "
                    f"evaluated={verification.evaluated.value}, "
                    f"approved={verification.approved.value})."
                )
            elif record.has_successor:
                successor_clause = (
                    f" Successor '{record.successor_model_id}' was named and NOT verified."
                )
            else:
                successor_clause = " No successor was named."
            justification_clause = (
                f" Justified by evaluation job '{record.justified_by_job}' (stored "
                "unverified)."
                if record.is_justified
                else " No evaluation job was cited as justification."
            )
            rollback_clause = (
                f" Rollback target: {record.rollback_to}."
                if record.has_rollback_target
                else " NO rollback target was recorded, so this change states no way back."
            )

            svc = self._audit_service()
            event = svc.append(
                AuditEventCreate(
                    category=AuditCategory.CONFIG,
                    severity=severity,
                    actor=actor,
                    summary=(
                        f"Model {record.model_id}: {record.change_type.value} change "
                        f"{record.change_id}"
                    )[:500],
                    action=AUDIT_ACTION,
                    # The join key in BOTH directions. The log reconciles records to events
                    # by parsing this, which is what makes the link survive a failed
                    # back-link write. Bounded at the field's 500-char ceiling.
                    evidence=(
                        f"change_id={record.change_id}; model_id={record.model_id}; "
                        f"change_type={record.change_type.value}; decided_by="
                        f"{record.decided_by.value}"
                    )[:500],
                    decision_context=(
                        f"Decided by: {party}. Reason: {record.reason}."
                        f"{successor_clause}{justification_clause}{rollback_clause} "
                        f"{AWS_LIFECYCLE_IS_READ_LIVE_NOTE}"
                    )[:4000],
                    # control_id / framework_id deliberately omitted -- see the docstring.
                ),
                created_by=actor,
            )
            return event.id, (not svc.was_buffered(event.id))
        except Exception as e:  # noqa: BLE001 - the change already landed; see `apply`
            logger.warning(
                "Model change %s has NO audit entry: %s: %s",
                record.change_id, type(e).__name__, e,
            )
            return None, None

    def _link_audit(self, change_id: str, audit_event_id: str) -> bool:
        """Stamp the audit event id onto the record. Cosmetic; failure is reported, not raised.

        The link is recorded from both ends on purpose: the event carries
        `evidence="change_id=..."` already, so this write failing costs one extra parse on
        the reconciliation path and nothing else.
        """
        try:
            self._table().update_item(
                Key={"request_id": change_id},
                UpdateExpression="SET audit_event_id = :a, updated_at = :u",
                ExpressionAttributeValues={
                    ":a": audit_event_id,
                    ":u": datetime.now(timezone.utc).isoformat(),
                },
            )
            return True
        except Exception as e:  # noqa: BLE001
            logger.warning(
                "ModelChange: audit back-link failed for %s: %s", change_id, type(e).__name__
            )
            return False

    def _audit_backed_keys(self) -> Tuple[Optional[set], Optional[set], bool, int]:
        """`(change_ids, decision_ids, measured, scanned)` found in the audit log.

        Reads the examiner log rather than trusting each record's own `audit_event_id`,
        because that back-link is a separate write that can fail.

        TWO PREDICATES, because a change record reaches the audit log two ways:

          action == "model-change"        evidence carries `change_id=<id>`. Manual records
                                          and approval-triggered ones.
          action == "model-decommission"  evidence carries `decision_id=<id>`. A
                                          decommission-triggered change record does NOT
                                          append its own event; it back-links to the
                                          retirement's, whose decision id equals the
                                          record's `approval_decision_id`.

        THE `action` FILTER IS LOAD-BEARING, not defensive. CONFIG is a SHARED category:
        `sr26-evaluate` and every compliance `attestation-update` land there too, and an
        attestation's `decision_context` quotes caller-supplied text. Without the filter an
        unrelated event mentioning a change id would attribute audit backing to a change
        that has none -- which on this log is a false clean bill of health.
        """
        try:
            from models.govern_audit import AuditCategory

            events = self._audit_service().query_events(
                category=AuditCategory.CONFIG, scan_limit=_AUDIT_SCAN_LIMIT
            )
        except Exception as e:  # noqa: BLE001
            logger.warning("ModelChange: audit reconciliation read failed: %s", type(e).__name__)
            return None, None, False, 0

        change_ids: set = set()
        decision_ids: set = set()
        for e in events:
            action = (getattr(e, "action", "") or "").strip().lower()
            if action == AUDIT_ACTION:
                target, key = change_ids, "change_id="
            elif action == DECOMMISSION_AUDIT_ACTION:
                target, key = decision_ids, "decision_id="
            else:
                continue
            for part in (getattr(e, "evidence", "") or "").split(";"):
                part = part.strip()
                if part.startswith(key):
                    val = part.split("=", 1)[1].strip()
                    if val:
                        target.add(val)
        return change_ids, decision_ids, True, len(events)

    # ------------------------------------------------------------------
    # LOG (the reporting surface)
    # ------------------------------------------------------------------

    def get_log(
        self,
        *,
        model_id: Optional[str] = None,
        change_type: Optional[ModelChangeType] = None,
        reconcile_audit: bool = True,
        scan: Optional[ChangeScan] = None,
    ) -> ModelChangeLog:
        """The change log. Every count carries its denominator and its predicate.

        `total` is the count AFTER the filter and `stored_total` is the count BEFORE it, so
        a filtered read can never be mistaken for the size of the log. Both are null when
        the store did not answer -- a filtered 0 and an unread store are different findings.
        """
        scan = scan if scan is not None else self.scan_changes()
        cid = canonical_model_id(model_id or "") or None

        matching = [
            r
            for r in scan.records
            if (cid is None or r.model_id == cid)
            and (change_type is None or r.change_type == change_type)
        ]

        change_ids: Optional[set] = None
        decision_ids: Optional[set] = None
        audit_measured = False
        audit_scanned = 0
        if reconcile_audit and scan.measured:
            change_ids, decision_ids, audit_measured, audit_scanned = self._audit_backed_keys()

        total: Optional[int] = None
        stored_total: Optional[int] = None
        by_type: Optional[Dict[str, int]] = None
        with_successor: Optional[int] = None
        verified: Optional[int] = None
        failed: Optional[int] = None
        unknown: Optional[int] = None
        justified: Optional[int] = None
        reversible: Optional[int] = None
        aws_decided: Optional[int] = None
        with_before: Optional[int] = None
        retrospective: Optional[int] = None
        audit_backed: Optional[int] = None

        if scan.measured:
            total = len(matching)
            stored_total = len(scan.records)
            # EVERY enum key is present, so a type with no rows reads as a measured 0 rather
            # than as an absent key a consumer has to guess the meaning of.
            by_type = {t.value: 0 for t in ModelChangeType}
            for r in matching:
                by_type[r.change_type.value] += 1
            successor_rows = [r for r in matching if r.has_successor]
            with_successor = len(successor_rows)
            verified = sum(1 for r in successor_rows if r.successor_verified is True)
            failed = sum(1 for r in successor_rows if r.successor_verified is False)
            unknown = sum(1 for r in successor_rows if r.successor_verified is None)
            justified = sum(1 for r in matching if r.is_justified)
            reversible = sum(1 for r in matching if r.has_rollback_target)
            aws_decided = sum(1 for r in matching if r.decided_by == ChangeDecider.AWS)
            before_rows = [r for r in matching if r.before is not None]
            with_before = len(before_rows)
            retrospective = sum(
                1 for r in before_rows if r.before_precedes_change is False
            )
            if audit_measured:
                audit_backed = sum(
                    1
                    for r in matching
                    if r.change_id in (change_ids or set())
                    or (
                        (r.approval_decision_id or "") in (decision_ids or set())
                        and (r.approval_decision_id or "")
                    )
                )

        notes: List[str] = []
        if not scan.measured:
            notes.append(
                "the store did not answer, so every count here is null rather than zero -- "
                "this is NOT a statement that no model has changed"
            )
            if scan.store == STORE_NOT_CONFIGURED:
                notes.append(
                    "APPROVAL_REQUESTS_TABLE_NAME is unset, so no model change can be "
                    "RECORDED at all"
                )
        elif stored_total == 0:
            notes.append(
                "the store answered and holds NO model change records, so zero is a "
                "MEASURED finding"
            )
        elif total == 0:
            notes.append(
                f"the store answered and holds {stored_total} change record(s), none of "
                "which matches this filter -- so this zero is about the filter, not about "
                "the estate"
            )
        if scan.truncated:
            notes.append(
                f"the bounded scan hit its {_SCAN_MAX_PAGES}-page budget, so every count "
                "here is a FLOOR. Unlike the retirement register this log grows one row per "
                "EVENT, so this bound will bind eventually and needs a GSI on decision_type"
            )
        if scan.skipped:
            notes.append(
                f"{scan.skipped} stored row(s) carry a change_type outside the closed enum "
                "and were SKIPPED rather than rendered; they are excluded from every count "
                "above and are a data defect, not an absence of changes"
            )
        if scan.measured and failed:
            notes.append(
                f"{failed} of {with_successor} change(s) with a named successor recorded a "
                "FAILED verification at the time: the successor was not ACTIVE, not "
                "evaluated, or not approved. This is the exact shape of the shipped defect "
                "where sonnet-4-5 was recommended as a migration target after AWS had "
                "marked it LEGACY"
            )
        if scan.measured and unknown:
            notes.append(
                f"{unknown} of {with_successor} change(s) with a named successor could NOT "
                "be verified either way -- unknown is not a pass, and it is a different "
                f"finding from the {failed} that failed"
            )
        if scan.measured and with_before is not None and total:
            notes.append(
                f"{with_before} of {total} change(s) captured a pre-change state; the "
                f"remaining {total - with_before} are not reversible from the record alone "
                "and each says why in its state_capture_note"
            )
        if scan.measured and retrospective:
            notes.append(
                f"{retrospective} of {with_before} captured snapshot(s) were taken AFTER "
                "the change they describe (occurred_at precedes the capture), so those "
                "'before' states are readings of the post-change world"
            )
        if scan.measured and not audit_measured:
            notes.append(
                "the audit log read did not answer, so audit coverage of these changes is "
                "unknown rather than zero"
            )
        elif total and audit_backed is not None and audit_backed < total:
            notes.append(
                f"{total - audit_backed} of {total} change(s) have NO event in the audit log "
                f"(matched on action='{AUDIT_ACTION}' with the change id in `evidence`, or "
                f"action='{DECOMMISSION_AUDIT_ACTION}' with the decision id), so those "
                "changes are recorded in the decision store and absent from the "
                "examiner-facing log"
            )
        if audit_measured and audit_scanned >= _AUDIT_SCAN_LIMIT:
            notes.append(
                f"the audit reconciliation read the newest {_AUDIT_SCAN_LIMIT} config "
                "event(s) and that window is FULL, so audit coverage is a FLOOR -- an older "
                "change's event can fall outside it"
            )
        notes.append(AWS_LIFECYCLE_IS_READ_LIVE_NOTE)
        # THE REGION CLAIM, STATED ON THE RESPONSE. These routes mount under
        # `/govern/models`, whose module declares itself MULTI_REGION in
        # `core.region_scope` -- a claim that "totals cover the governed set". That is not
        # what this log is: it is ONE control-plane DynamoDB table with one home region,
        # resolved by `table_region("APPROVAL_REQUESTS")`. Nothing is undercounted by region
        # (there is no per-region partition of change records to miss), but a reader who took
        # the prefix's declared scope at face value would believe these counts were
        # aggregated.
        notes.append(
            f"these counts come from ONE control-plane table ({self.table_name() or 'unset'} "
            f"in {self.table_region()}), not from a per-region fan-out"
        )

        return ModelChangeLog(
            records=matching,
            total=total,
            stored_total=stored_total,
            by_change_type=by_type,
            with_successor=with_successor,
            successor_verified=verified,
            successor_failed=failed,
            successor_unknown=unknown,
            justified=justified,
            reversible=reversible,
            aws_decided=aws_decided,
            with_before_state=with_before,
            retrospective=retrospective,
            audit_backed=audit_backed,
            audit_events_measured=audit_measured,
            changes_measured=scan.measured,
            store=scan.store,
            scan_truncated=scan.truncated,
            filtered_by_model_id=cid,
            filtered_by_change_type=change_type,
            live=scan.measured,
            source="approval-store(decision_type=model_change) + govern-audit",
            note="; ".join(notes) if notes else None,
        )


# ---------------------------------------------------------------------------
# Projection into the platform change log
# ---------------------------------------------------------------------------


def project_to_ops_changes(records: List[ModelChangeRecord]) -> List[ChangeRecord]:
    """Project model change records into `models.govern_operations.ChangeRecord`.

    WHY A PROJECTION RATHER THAN A SECOND WRITE. `GET /operations/changes` is the one
    platform timeline, and a model change belongs on it -- but writing a duplicate row into
    the operations table's CHANGE partition would create two sources for one event, and the
    two would diverge the moment either schema moved. So the model change log stays the
    system of record and the ops timeline reads it.

    STATUS IS `DEPLOYED`, AND THAT IS A DELIBERATE CHOICE WITH A COST. A ModelChangeRecord
    records something that ALREADY HAPPENED, so it is not PENDING -- and it must not be,
    because `GET /operations/changes/pending` renders pending rows as an approval queue and
    a model change appearing there would be a fabricated approval request. DEPLOYED is the
    only status in `ChangeStatus` that means "this happened". The cost: `cfr_pct` counts
    ROLLED_BACK over all changes, so projected rows would join its DENOMINATOR while being
    incapable of ever being its NUMERATOR -- diluting the published change-failure rate in
    the flattering direction. That is why `_compute_metrics_summary` reads changes with the
    projection OFF; see its own comment.

    `requested_by` carries the record's actor, and `requested_at` carries `occurred_at`
    (falling back to `recorded_at`) so the row sorts onto the timeline at the instant the
    change happened rather than the instant somebody logged it.
    """
    out: List[ChangeRecord] = []
    for r in records:
        when = (r.occurred_at or r.recorded_at or "").strip()
        try:
            requested_at = datetime.fromisoformat(when.replace("Z", "+00:00")).replace(
                tzinfo=None
            )
        except (ValueError, AttributeError):
            # A malformed stored timestamp must not drop the row from the timeline (that
            # would undercount changes, the flattering direction) and must not invent a
            # plausible instant. The epoch sorts it to the bottom, visibly.
            requested_at = datetime(1970, 1, 1)
        verdict = (
            r.successor_verification.verdict.value
            if r.successor_verification is not None
            else "not-verified"
        )
        out.append(
            ChangeRecord(
                id=r.change_id,
                title=f"Model {r.change_type.value}: {r.display_name or r.model_id}",
                description=(
                    f"{r.reason} [decided by {r.decided_by.value}; "
                    f"successor={r.successor_model_id or 'none'} ({verdict}); "
                    f"rollback_to={r.rollback_to or 'none'}; "
                    f"justified_by_job={r.justified_by_job or 'none'}]"
                ),
                change_type=OpsChangeType.MODEL.value,
                status=ChangeStatus.DEPLOYED,
                # HIGH when the successor was unfit, which is the one case on this timeline
                # a platform operator needs to see without opening the model module.
                risk_level="high" if r.successor_verified is False else "medium",
                affected_services=["bedrock"],
                requested_by=r.actor,
                requested_at=requested_at,
                deployed_at=requested_at,
                deployed_by=r.actor,
                notes=(
                    f"Projected from the model change log (change_id={r.change_id}). The "
                    "system of record is GET /govern/models/changes; this row is read-only "
                    "here and PATCH /operations/changes/{id} cannot reach it."
                ),
            )
        )
    return out

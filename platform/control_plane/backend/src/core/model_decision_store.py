"""The vocabulary of `fsi-control-plane-approval-requests`, shared by every writer.

WHY THIS MODULE EXISTS AT ALL, which is not "fewer literals is tidier".

One DynamoDB table now holds THREE kinds of row, told apart by a `decision_type`
discriminator:

    "approve" (or absent)   an approval-queue request. What the table was built for.
    "decommission"          OUR recorded retirement of a model. One per model.
    "model_change"          one entry in the model change log. MANY per model.

Measured by me 2026-11-04 via boto3 `describe_table` in us-east-2 (prefixed
`AWS_REGION=us-east-2`, because this host exports us-west-2 and that is not a region tier):
`fsi-control-plane-approval-requests`, keys `[('request_id','HASH')]`, `ItemCount=0`, 0
GSIs. Agrees with the 2026-11-03 reading the decommission work recorded.

CARRY THE METHOD: DynamoDB's `ItemCount` is refreshed roughly every six hours, so it is a
LAGGING figure and not a live count. It is quoted here for the SHAPE of the table -- one
hash key, no secondary index -- which is the load-bearing part: there is no index on
`decision_type`, so a Scan is the only enumeration available to any of the three readers.

THE PREDICATE THAT MATTERS IS `is_queue_row`, AND IT IS NOW SHARED BY FOUR CALL SITES.
`api/routes/approval_requests.py` serves `GET /approval-requests/list` and
`GET /approval-requests/summary/counts` by scanning this table and returning everything in
it. When the decommission work added its rows, both had to start filtering or a retirement
would have appeared in the Approval Queue as a mystery item awaiting a vote and inflated
`summary_counts.total`. The model change log reintroduces exactly that hazard -- and worse,
because there is one change row per EVENT rather than one per model, so the queue would
have filled up over time rather than gaining a handful of rows.

That is why the predicate moved here instead of being extended in place. It used to live in
`services/govern_model_decommission_service.py` (which re-exports it for compatibility) and
read `(decision_type or "approve") != "decommission"` -- a single-value exclusion that
would have silently classed every `model_change` row as a queue row. A second writer
extending a one-value test is how two readers of one table come to disagree, so the
exclusion is a SET and new non-queue kinds are added to it here, once.

A MISSING `decision_type` IS A QUEUE ROW, and that default is deliberate in this direction.
Every row written before the field existed was an approval request, and treating an
unknown FUTURE discriminator as a queue row makes it VISIBLE rather than invisible. The
reverse default would hide rows from the queue they belong in -- an approval nobody is
shown is worse than a stray row somebody has to ask about.
"""

from __future__ import annotations

from typing import Any, Dict, FrozenSet, Optional

from core.use_case_scope import normalize_uc_id

#: `decision_type` discriminator values. Every literal that crosses the store boundary
#: lives here so a reader and a writer cannot disagree about it.
DECISION_TYPE_APPROVE = "approve"
DECISION_TYPE_DECOMMISSION = "decommission"
DECISION_TYPE_MODEL_CHANGE = "model_change"

#: Rows that are NOT approval-queue items. Membership here is what keeps a row out of
#: `GET /approval-requests/list` and out of `summary/counts.total`.
#:
#: A SET rather than a chain of `!=` comparisons: the one-value form is what made adding
#: the second non-queue kind a silent defect rather than a compile-time one, and a third
#: kind is now one line here instead of an edit in four files.
NON_QUEUE_DECISION_TYPES: FrozenSet[str] = frozenset(
    {DECISION_TYPE_DECOMMISSION, DECISION_TYPE_MODEL_CHANGE}
)

#: `resource_kind` for every row this module's writers produce. Shared so the approval
#: rows the onboarding spine already reads, the retirement tombstones and the change log
#: all join on the same key space (a canonical model id in `resource_id`).
RESOURCE_KIND_MODEL = "model"


def is_queue_row(item: Dict[str, Any]) -> bool:
    """Is this stored row an APPROVAL QUEUE row, as opposed to a decision-log entry?

    The single predicate the approval queue, the retirement register, the onboarding
    spine's decision read and the model change log all share, so the queue's definition of
    its own contents cannot drift from any writer's.

    Normalised with `strip().lower()` before the set test. A hand-written row carrying
    `"Decommission"` would otherwise be admitted to the queue by a case difference, and
    the queue is the surface where a stray row costs the most -- it is a list of things
    somebody is expected to vote on.
    """
    raw = item.get("decision_type")
    kind = (str(raw).strip().lower() if raw is not None else "") or DECISION_TYPE_APPROVE
    return kind not in NON_QUEUE_DECISION_TYPES


# ───────────────────── use-case attribution on a stored row ─────────────────────
#
# ADDED 2026-11-25, and the reason it is HERE rather than in either the writer or the
# reader is this module's own opening sentence: it is the vocabulary of the table, shared by
# every writer. There are now two writers of the attribution (`POST /approval-requests` and
# `POST /approval-requests/{id}/attribute`, both in `api/routes/approval_requests.py`) and
# two readers (`services/govern_use_case_approval_service.py` for the gate and the Govern
# UI, and the route's own correction path, which needs the PRIOR value to record what it
# corrected). Four call sites is exactly the count at which `is_queue_row` was promoted out
# of a service for drifting, so these land here on the first write rather than the second.
#
# THE ATTRIBUTE IS SPARSE. `core.use_case_scope.scope_item_attrs` omits the key entirely for
# an unattributed row - not "", not NULL - so every reader below has to treat ABSENT as a
# first-class answer and must never fall back to a default that happens to match whichever
# use case asked first.

#: The stored attribute name. ONE spelling, matching what
#: `core.use_case_scope.scope_item_attrs` writes and what `Incident`, `SLATarget`,
#: `ChangeRecord` and `EvalRun` already store, so one future GSI can serve both tables.
SCOPE_ATTR = "scope_use_case_id"

#: The stored attribute naming the committee that reviews/decides a request. Sparse on the
#: same terms. See `_REVIEW_BODY_DESCRIPTION` in `api/routes/approval_requests.py` for why
#: this is a separate field from the anchor and not an enum.
REVIEW_BODY_ATTR = "review_body"

#: Decided statuses. A row in one of these has an ANSWER; `pending` is an open question and
#: the rest are non-answers of different kinds.
#:
#: `cancelled` and `expired` are deliberately NOT here. A cancelled request is a decision
#: withdrawn and an expired one is a decision nobody made in time; counting either as "an
#: approval decision was recorded" is the vacuous-pass shape the gate table exists to
#: remove. They stay visible and countable separately.
DECIDED_STATUSES: FrozenSet[str] = frozenset({"approved", "denied"})

#: `provenance` on a stored entry of the row's `decisions` list. THE DISCRIMINATOR THAT
#: SEPARATES A DECISION FROM AN AUDIT ENTRY, and it had to be stored rather than inferred.
#:
#: `agent_registry_client.enqueue_approval` writes an audit-only row with
#: `status="approved"` and a SYNTHETIC decision entry, "so the queue row's `decisions[]`
#: isn't empty and the 'who approved this' column in the UI has content". Its stored comment
#: can read, in full: "AUTO-APPROVED WITHOUT CONSULTING THE APPROVAL POLICY ENGINE - no
#: verdict was supplied on this path, so no rule was even looked for." That row is
#: indistinguishable BY SHAPE from one an approver flipped through
#: `approval_requests._record_decision`: same keys, same `outcome`, and the synthetic entry's
#: `by` is the requester, which is a real address. So any reader counting "approval decisions
#: recorded for this use case" would count a row whose own text says nothing decided it.
#:
#: Inferring it was considered and rejected. The available tells - `requested_by == by`, a
#: machine-composed comment, `policy_evaluated is False` - are each defeated by a legitimate
#: case (a requester who is also the approver; an operator who pastes the same sentence; a
#: governed auto-approval where a policy really did match). A stored discriminator cannot be
#: defeated by any of them.
DECISION_PROVENANCE_RECORDED = "recorded"  # an approver flipped a pending row
DECISION_PROVENANCE_AUTO = "auto"          # audit-only row, written at creation
DECISION_PROVENANCE_UNKNOWN = "unknown"    # row predates the field; NOT a guess

#: Provenance values a writer may store. `unknown` is NOT here on purpose: it is what a
#: READER reports for a row carrying nothing, and a writer that stored it would be
#: fabricating ignorance it does not have.
WRITABLE_DECISION_PROVENANCES: FrozenSet[str] = frozenset(
    {DECISION_PROVENANCE_RECORDED, DECISION_PROVENANCE_AUTO}
)


def row_decision_provenance(item: Dict[str, Any]) -> Optional[str]:
    """Where this row's decision came from: recorded | auto | unknown, or None.

    None means the row carries NO decision at all, which is different from `unknown` (it
    carries one and does not say where it came from). A caller that collapses those two
    cannot tell a pending request from a legacy approval.

    Reads the LAST entry of `decisions`, because `_record_decision` appends and the last
    entry is the one that produced the row's current `status`. An audit-only row has exactly
    one entry, so last and first agree there; a row that was auto-approved and then somehow
    re-decided would report the later, real decision, which is the correct answer.
    """
    entries = item.get("decisions")
    if not isinstance(entries, list) or not entries:
        return None
    last = entries[-1]
    if not isinstance(last, dict):
        return DECISION_PROVENANCE_UNKNOWN
    raw = last.get("provenance")
    value = str(raw).strip().lower() if raw is not None else ""
    return value if value in WRITABLE_DECISION_PROVENANCES else DECISION_PROVENANCE_UNKNOWN


def row_scope_use_case_id(item: Dict[str, Any]) -> Optional[str]:
    """The `uc-` id this row is attributed to, or None when it carries none.

    `normalize_uc_id` is applied to the STORED value, not just to a caller's filter, and
    that is load-bearing for the same reason `govern_operations_service._scope_row_matches`
    does it: these rows are written by several paths across several generations, so a stored
    `"UC-A1B2C3D4E5"` must still join. It returns None for anything that is not a `uc-` id -
    including None itself, a Decimal, a dict - which is what makes the ABSENT case fall out
    for free rather than needing its own branch in every caller.

    NEVER guesses. A row whose attribute is a slug, a template name or a record id is
    reported as unattributed, because a coerced guess would move a real approval decision
    onto a use case nobody decided about, and that is unfalsifiable from the response.
    """
    return normalize_uc_id(item.get(SCOPE_ATTR))


def row_review_body(item: Dict[str, Any]) -> Optional[str]:
    """The committee named on this row, or None. Blank and whitespace are None."""
    value = item.get(REVIEW_BODY_ATTR)
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    return trimmed or None


def row_is_decided(item: Dict[str, Any]) -> bool:
    """True when this row carries an approve/deny ANSWER, not merely a status.

    Reads `status`, which `_record_decision` is the only writer of, rather than `bool(
    decisions)`: `enqueue_approval` appends a synthetic decision entry to an audit-only row
    so the UI's "who approved this" column has content, so a non-empty `decisions` list
    does NOT by itself mean a human decided. The two are different facts and this module is
    where the difference has to be stated once.
    """
    return str(item.get("status") or "").strip().lower() in DECIDED_STATUSES

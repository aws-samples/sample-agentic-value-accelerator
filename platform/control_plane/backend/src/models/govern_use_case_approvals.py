"""Approval decisions READ BACK per registered use case: the shape of the new join.

WHAT THIS CLOSES
----------------
`models/govern_use_case_gates.py` carries one blocker string, `_NO_APPROVALS_JOIN`, on two
requirements - REQ-17 "MRM committee review completed" and REQ-20 "Approval decision
recorded" - and states it verbatim:

    "No approval record joins to a use case. `/api/v1/approval-requests` and
     `services/approval_policy_engine.py` carry no use-case field (grepped: zero hits for
     `use_case`), so a committee decision cannot be attributed to this use case.
     `computed.go_no_go` is deliberately NOT read as a substitute..."

The write half of the join now exists (`RequestCreate.scope_use_case_id` and
`POST /approval-requests/{id}/attribute`). This module is the READ half's shape.

AND THAT QUOTED BLOCKER NOW FAILS ON ITS OWN STATED METHOD, which is worth spelling out
because the quote carries a predicate anyone can re-run. Verified at commit `1f5a26f3`:
`api/routes/approval_requests.py` DECLARES `scope_use_case_id` at `:208`, REQUIRES it on
`POST /{id}/attribute` at `:246` (a validator raises rather than coercing a bad value to
None), and WRITES it at `:816`/`:840` while preserving any prior value in
`attribute_history`. So "zero hits for `use_case`" is false of that file today, and the
conclusion it supported - "a committee decision cannot be attributed to this use case" -
is false with it. The read half is `GovernUseCaseApprovalService.get_approvals` in
`services/govern_use_case_approval_service.py`.

ONE CLAUSE OF IT SURVIVES AND IS NOW BESIDE THE POINT. `services/approval_policy_engine
.py` genuinely still has 0 hits for `use_case` (`grep -c use_case` over that file returns
0 at `1f5a26f3`). That is not a gap: the attribution belongs to the REQUEST, not to the
rule that decided it. A policy engine that knew the use case would be deciding on an
input it has no business branching on, and the join would then exist in two places that
could disagree. Do not "finish" the join by threading a use case into the engine.

THREE THINGS THAT WOULD EACH HAVE PRODUCED A FALSE PASS
-------------------------------------------------------
Stated here because they are the whole reason this is a model and not a `bool`:

1. **An AUTO-APPROVED audit-only row.** `agent_registry_client.enqueue_approval` writes
   rows with `status="approved"` and a SYNTHETIC decision entry so the queue UI has
   something in its "who approved this" column. That row's own stored comment can read
   "AUTO-APPROVED WITHOUT CONSULTING THE APPROVAL POLICY ENGINE - no verdict was supplied
   on this path, so no rule was even looked for." Counting it as "Approval decision
   recorded" would read a governance decision off a row that says, in its own text, that
   nothing decided it. So every decision carries a `provenance` and the counts are SPLIT
   by it - `decided_recorded` is the only one that means a human in the loop.

2. **An UNATTRIBUTED row.** The attribute is SPARSE by contract (see
   `core.use_case_scope.scope_item_attrs`), so a decision nobody attributed carries no
   `scope_use_case_id` at all. A per-use-case zero over a store containing one of those is
   a FLOOR, not a measurement - the unattributed decision could be about any use case. So
   `unattributed_decided` travels beside every per-use-case count, exactly as
   `_eval_no_incidents` already requires of the incident read.

3. **A TRUNCATED read.** The approval table has ONE hash key and no index
   (`core/model_decision_store.py` records the measured shape), so enumeration is a Scan.
   A short read makes every count a floor, which for REQ-20 means a false UNMET and for the
   unattributed remainder means an understated floor. `truncated` is published so the
   caller reports `unmeasurable: partial-coverage` rather than a number.

WHY `review_body` AND NOT JUST "AN APPROVAL EXISTS"
---------------------------------------------------
Because REQ-17 and REQ-20 would otherwise be the SAME question. The gate table puts
REQ-17 on the Reviewed -> Approved gate (approver `"MRM Committee"`) and REQ-20 on the
Approved -> Onboarding gate (approver `"AI Governance Committee"`). A signal that can only
say "some approval decision exists for this use case" answers both identically - and the
gate table already names that exact shape as a defect one row earlier (REQ-09: "which is
REQ-07's question, already asked one row above"). So the row records which BODY decided and
this response publishes the bodies that have, letting the two requirements stay two
questions.
"""

from __future__ import annotations

from typing import Dict, List, Optional

from pydantic import BaseModel, Field, model_validator

# RE-EXPORTED, NOT REDECLARED. The `provenance` vocabulary belongs to
# `core/model_decision_store.py` - "the vocabulary of `fsi-control-plane-approval-requests`,
# shared by every writer" - and both writers of the field import it from there. A second
# copy here would be a third spelling of one discriminator, which is the drift `is_queue_row`
# was promoted into that module to stop. Re-exported so a reader of this model does not have
# to go and find them, and so `from models.govern_use_case_approvals import
# DECISION_PROVENANCE_*` works for a consumer that only wants the response vocabulary.
#
# THREE values because the third is a real state: rows written before the field existed
# carry no provenance, and guessing one from the surrounding fields would be an inference
# presented as a record. Mirrors the discipline `enqueue_approval` already applies to
# `governed` / `policy_evaluated` / `policy_read_ok`, whose own comment states the rule -
# "an audit trail must not upgrade 'unknown provenance' to 'a policy approved it'".
from core.model_decision_store import (  # noqa: E402  (re-export, kept beside its prose)
    DECISION_PROVENANCE_AUTO,
    DECISION_PROVENANCE_RECORDED,
    DECISION_PROVENANCE_UNKNOWN,
    WRITABLE_DECISION_PROVENANCES,
)

#: The values `ApprovalDecisionRecord.provenance` may carry. The two writable ones plus
#: `unknown`, which only a READER produces.
DECISION_PROVENANCES = frozenset(WRITABLE_DECISION_PROVENANCES | {DECISION_PROVENANCE_UNKNOWN})


class ApprovalDecisionRecord(BaseModel):
    """One approval-queue row, as it matters to a use case.

    Timestamps are STRINGS, deliberately, and this is the one place in the module where a
    weaker type is the honest one: they are stored as whatever ISO text the writing
    generation produced, and parsing them here would turn one malformed legacy stamp into a
    dropped approval record. A dropped record is the dangerous direction - it lowers a
    count that a gate reads as "no decision". Rendered as text, a bad stamp is visible.
    """

    request_id: str
    scope_use_case_id: str = Field(
        ..., description="The uc- anchor this row is attributed to. Never blank here."
    )
    review_body: Optional[str] = Field(
        default=None,
        description=(
            "The committee that reviews/decides this, when one was named. None when "
            "unnamed - which is a measured absence on an attributed row, not a default."
        ),
    )
    resource_kind: str = ""
    resource_id: str = ""
    resource_label: str = ""
    action: str = ""
    status: str = Field(
        default="pending", description="pending | approved | denied | expired | cancelled"
    )
    decided: bool = Field(
        default=False,
        description=(
            "True only for approved/denied. `cancelled` and `expired` are NOT decisions - "
            "one is a decision withdrawn and the other a decision nobody made in time."
        ),
    )
    provenance: Optional[str] = Field(
        default=None,
        description=(
            "recorded | auto | unknown, or None when the row carries no decision at all. "
            "`recorded` means an approver flipped a pending row through the queue; `auto` "
            "means an audit-only row written at creation by the registry/deploy path, "
            "whose decision nobody took; `unknown` means the row predates the field."
        ),
    )
    decided_by: Optional[str] = None
    decided_at: Optional[str] = None
    decision_comment: Optional[str] = None
    requested_by: str = ""
    created_at: str = ""
    required_role: str = ""
    policy_id: str = ""
    policy_name: str = ""
    governed: Optional[bool] = Field(
        default=None,
        description=(
            "True only when a real approval policy MATCHED. False means nothing decided "
            "this; None means the row does not carry the field. Carried through unchanged "
            "from the stored row - see `enqueue_approval` for the three states."
        ),
    )
    policy_evaluated: Optional[bool] = Field(
        default=None,
        description="Was the policy engine consulted on this path at all? None when unstated.",
    )
    policy_read_ok: Optional[bool] = Field(
        default=None, description="False when the policy store could not be read."
    )
    policy_reason: Optional[str] = None

    @model_validator(mode="after")
    def _decided_rows_name_a_provenance(self) -> "ApprovalDecisionRecord":
        """A decided row must say WHERE its decision came from.

        Not cosmetic: `decided=True, provenance=None` is exactly the state in which a
        consumer counts the row towards "an approval decision was recorded" without being
        able to tell a human approver from an audit-only auto-approval. `unknown` is always
        available and is an honest answer; None is not.
        """
        if self.decided and self.provenance is None:
            raise ValueError(
                "A decided approval row must carry a provenance (recorded | auto | "
                "unknown). None would let a consumer count an audit-only auto-approval as "
                "a recorded decision, which is the false pass this field exists to prevent."
            )
        if self.provenance is not None and self.provenance not in DECISION_PROVENANCES:
            # A value outside the vocabulary is refused rather than passed through. A
            # consumer comparing against `DECISION_PROVENANCE_RECORDED` would read any
            # unrecognised string as "not recorded", so an unknown spelling would silently
            # demote a real decision - and the demotion is invisible in the response.
            raise ValueError(
                f"provenance {self.provenance!r} is not one of "
                f"{sorted(DECISION_PROVENANCES)}. An unrecognised value compares unequal "
                "to every known one, so it would silently demote a recorded decision."
            )
        return self


class UseCaseApprovalsResponse(BaseModel):
    """Every approval decision attributable to one use case, with the floors beside it.

    `decision_recorded` answers REQ-20 and `decided_review_bodies` feeds REQ-17, and both
    are useless without the three companion figures published next to them -
    `unattributed_decided`, `truncated` and `decided_auto`. Each of those is a reason a
    clean zero or a clean one would be wrong, and the whole point of returning a model is
    that they travel together.
    """

    use_case_id: str
    approvals: List[ApprovalDecisionRecord] = Field(
        default_factory=list,
        description=(
            "Rows attributed to this use case, newest first. EMPTY on a failed read as "
            "well as on a genuinely empty one - read `live` first."
        ),
    )
    total: int = Field(default=0, ge=0, description="Rows attributed to this use case.")
    pending: int = Field(default=0, ge=0)
    approved: int = Field(default=0, ge=0)
    denied: int = Field(default=0, ge=0)
    withdrawn: int = Field(
        default=0,
        ge=0,
        description="cancelled + expired. Counted, never treated as decisions.",
    )
    decided_recorded: int = Field(
        default=0,
        ge=0,
        description=(
            "Approve/deny decisions an approver recorded through the queue. THE ONLY "
            "count that means a human was in the loop."
        ),
    )
    decided_auto: int = Field(
        default=0,
        ge=0,
        description=(
            "Audit-only auto-approvals written at creation by the registry or deploy path. "
            "Published rather than dropped: these are real rows and an operator needs to "
            "see them, but they are not decisions anybody took."
        ),
    )
    decided_unknown: int = Field(
        default=0,
        ge=0,
        description="Decided rows that predate the provenance field. Unknown, not recorded.",
    )
    decided_review_bodies: List[str] = Field(
        default_factory=list,
        description=(
            "The bodies that have RECORDED an approve/deny decision for this use case, "
            "sorted. Drawn from `decided_recorded` rows only - an auto-approval names no "
            "body that decided anything. Feeds REQ-17."
        ),
    )
    decision_recorded: Optional[bool] = Field(
        default=None,
        description=(
            "REQ-20. True when at least one approve/deny decision was RECORDED by an "
            "approver and attributed to this use case; False when a complete read found "
            "none; None when the read failed or truncated."
        ),
    )
    unattributed_decided: int = Field(
        default=0,
        ge=0,
        description=(
            "STORE-WIDE count of recorded decisions carrying NO use-case attribution. "
            "Any of them could be about this use case, which is what makes a zero above a "
            "FLOOR rather than a measurement."
        ),
    )
    unattributed_total: int = Field(
        default=0, ge=0, description="Store-wide queue rows of any status with no attribution."
    )
    store_total: int = Field(
        default=0, ge=0, description="Queue rows read store-wide. The denominator."
    )
    truncated: bool = Field(
        default=False,
        description=(
            "The Scan did not reach the end of the table, so every count here is a floor. "
            "A caller must report unmeasurable rather than a number."
        ),
    )
    live: bool = Field(
        default=False,
        description="True only when the approval store was actually READ.",
    )
    source: str = Field(default="unavailable")
    note: Optional[str] = Field(
        default=None,
        description="Required whenever `decision_recorded` is None, or a floor applies.",
    )

    @model_validator(mode="after")
    def _verdict_requires_a_complete_read(self) -> "UseCaseApprovalsResponse":
        """No verdict over a dead or short read, and the counts must reconcile.

        The second half catches the arithmetic slip that would otherwise be invisible: the
        three provenance buckets are published beside `approved` and `denied`, and a
        consumer will add or divide them. If they do not sum to the decided total, every
        derived percentage is arithmetic on a miscount.
        """
        if not self.live and self.decision_recorded is not None:
            raise ValueError(
                "decision_recorded must be None when `live` is False. A False would "
                "publish 'no approval decision was recorded for this use case' on the "
                "strength of a failed read, which is a finding rather than an unknown."
            )
        if self.truncated and self.decision_recorded is not None:
            raise ValueError(
                "decision_recorded must be None when the read truncated. Every count is a "
                "floor, so a False could be contradicted by the rows that were not read."
            )
        decided = self.decided_recorded + self.decided_auto + self.decided_unknown
        if decided != self.approved + self.denied:
            raise ValueError(
                f"the provenance buckets sum to {decided} but approved+denied is "
                f"{self.approved + self.denied}; these are published together and divided "
                "by each other."
            )
        if self.decision_recorded is True and self.decided_recorded == 0:
            raise ValueError(
                "decision_recorded is True with no RECORDED decisions. An auto-approved "
                "audit row is not a decision anybody took - that substitution is the "
                "false pass this response exists to prevent."
            )
        return self


class PolicyEvidenceCensus(BaseModel):
    """Store-wide: did a POLICY decide each approval, or did nothing decide it?

    THE QUESTION THIS ANSWERS, which was answerable from the data and answered by no
    surface: *what fraction of our approvals were governance GAPS rather than policy
    DECISIONS?* An approved row that no policy decided is not an approval, it is an absence
    wearing one - and the store carries the evidence to tell them apart.

    TWO SIGNALS, DELIBERATELY NOT MERGED, because they have different populations and a
    single merged number would be dominated by whichever one happens to be populated.

      * THE FIELDS (`policy_evaluated` / `governed` / `policy_read_ok`). Written by the
        current writer on every row, and they carry the distinction that matters: a WIRING
        gap (the engine was never consulted on that path) is a different problem with a
        different fix from a POLICY gap (the engine ran, the store read fine, and no rule
        mentions this resource kind). Measured 2026-12-02: present on **0 of 94** rows
        across both stores, because no stored row was written by the current writer. So this
        signal is forward-looking with an empty population - which is exactly why its gap
        rate must be None rather than 0.
      * THE LEGACY EVIDENCE (`policy_id` + `verdict_snapshot`). Present on all 89 deployed
        rows and co-varying perfectly - 54 absent/absent, 35 present/present, ZERO mixed -
        so today this is the signal that can answer the question at all.

    COLLAPSING THEM WOULD UNDO A DISTINCTION THE WRITER ALREADY MAKES, one level up. That
    writer goes to the trouble of emitting "AUTO-APPROVED WITHOUT CONSULTING THE APPROVAL
    POLICY ENGINE" for a wiring gap and "AUTO-APPROVED WITH NO MATCHING POLICY" for a policy
    gap; an aggregate that counted them together would be the same conflation `governed` was
    introduced to break.
    """

    #: Queue rows read store-wide. The shared denominator for both signals.
    store_total: int = Field(default=0, ge=0)

    # ── signal 1: the tri-state fields ───────────────────────────────────────────
    #: `policy_evaluated` True and `governed` True - a real rule matched.
    fields_governed: int = Field(default=0, ge=0)
    #: Consulted, store read fine, NO rule matched. The POLICY gap.
    fields_policy_gap: int = Field(default=0, ge=0)
    #: `policy_evaluated` False - the engine was never consulted here. The WIRING gap.
    fields_wiring_gap: int = Field(default=0, ge=0)
    #: The row does not carry `policy_evaluated` at all. Not a gap - an unmeasured row.
    fields_absent: int = Field(default=0, ge=0)
    #: OVERLAY, NOT A BUCKET: rows whose `policy_read_ok` is False. A row can be counted
    #: here AND in one of the four buckets above, so this is excluded from the identity
    #: below on purpose. It is published because a decision taken while the policy store was
    #: unreadable is a third state that neither "governed" nor "gap" describes.
    fields_store_unreadable: int = Field(default=0, ge=0)

    # ── signal 2: the legacy evidence ────────────────────────────────────────────
    #: Both `policy_id` and `verdict_snapshot` present - the matched policy is identified
    #: AND captured as it stood at decision time.
    evidence_complete: int = Field(default=0, ge=0)
    #: Neither present. No evidence any policy was consulted.
    evidence_absent: int = Field(default=0, ge=0)
    #: EXACTLY ONE present. Zero rows today, and counted rather than folded into either
    #: side: a `policy_id` with no snapshot cannot prove what the policy SAID, and a
    #: snapshot with no id cannot say which policy it was. Folding it into `complete` would
    #: overstate the evidence and folding it into `absent` would understate it.
    evidence_partial: int = Field(default=0, ge=0)

    #: Of the rows with NO policy evidence, how many are nonetheless `approved`. The
    #: sharpest number here: an approved row that cannot name the policy that approved it.
    approved_without_evidence: int = Field(default=0, ge=0)

    # ── rates, each None when its own denominator is absent ──────────────────────
    fields_coverage_rate: Optional[float] = Field(
        default=None,
        description=(
            "fields_present / store_total, 0-1. A real 0.0 when the store holds rows and "
            "none carries the fields - that is a measurement, not an undefined quotient. "
            "None only when there are no rows at all or the read failed."
        ),
    )
    field_gap_rate: Optional[float] = Field(
        default=None,
        description=(
            "(wiring + policy gaps) / fields_present, 0-1. None when NO row carries the "
            "fields, which is the state today - 0/0 is undefined, and publishing 0.0 would "
            "report 'no governance gaps' for a signal that has measured nothing at all."
        ),
    )
    evidence_absent_rate: Optional[float] = Field(
        default=None,
        description=(
            "evidence_absent / store_total, 0-1. None when the store is empty or the read "
            "failed."
        ),
    )

    @model_validator(mode="after")
    def _both_signals_reconcile(self) -> "PolicyEvidenceCensus":
        """Each signal partitions `store_total` INDEPENDENTLY.

        Two identities rather than one, because the signals are two readings of the same
        rows and a single combined identity would be satisfiable by an error in one offset
        by an error in the other. `fields_store_unreadable` is deliberately outside both: it
        is an overlay on the four field buckets, not a fifth bucket.
        """
        fields_sum = (
            self.fields_governed
            + self.fields_policy_gap
            + self.fields_wiring_gap
            + self.fields_absent
        )
        if fields_sum != self.store_total:
            raise ValueError(
                f"the field buckets sum to {fields_sum} over a store of {self.store_total}. "
                "Every queue row must land in exactly one of governed / policy_gap / "
                "wiring_gap / absent."
            )
        evidence_sum = self.evidence_complete + self.evidence_absent + self.evidence_partial
        if evidence_sum != self.store_total:
            raise ValueError(
                f"the evidence buckets sum to {evidence_sum} over a store of "
                f"{self.store_total}. Every queue row has policy_id and verdict_snapshot "
                "both present, both absent, or exactly one."
            )
        if self.approved_without_evidence > self.evidence_absent:
            raise ValueError(
                f"approved_without_evidence ({self.approved_without_evidence}) exceeds "
                f"evidence_absent ({self.evidence_absent}); it is a SUBSET of it."
            )
        if self.fields_store_unreadable > self.store_total:
            raise ValueError("fields_store_unreadable exceeds the store total.")
        # A rate with no denominator must be None, never 0.0 - the defect this whole module
        # keeps being corrected for. `fields_coverage_rate` is the one exception and it is
        # not an exception to the rule: its denominator is `store_total`, so 0.0 means "rows
        # exist and none carries the fields", which is a measurement.
        fields_present = self.store_total - self.fields_absent
        if self.field_gap_rate is not None and fields_present == 0:
            raise ValueError(
                "field_gap_rate must be None when no row carries the fields: 0/0 is "
                "undefined, and 0.0 would report 'no governance gaps' for a signal that "
                "measured nothing."
            )
        for name in ("fields_coverage_rate", "evidence_absent_rate"):
            if getattr(self, name) is not None and self.store_total == 0:
                raise ValueError(f"{name} must be None over an empty store.")
        return self


class ApprovalScopeCoverage(BaseModel):
    """The store-wide attribution census, for a board that needs the denominator once.

    Separate from the per-use-case response for the reason `UseCaseConditionsSummary` is
    separate: the coverage figures are ONE fact about ONE read, and restating them per row
    invites a reader to believe each row was measured independently.
    """

    by_use_case: Dict[str, int] = Field(
        default_factory=dict,
        description="uc-id -> attributed queue rows. Only use cases WITH rows appear.",
    )
    store_total: int = Field(default=0, ge=0)
    attributed_total: int = Field(default=0, ge=0)
    unattributed_total: int = Field(default=0, ge=0)
    unattributed_decided: int = Field(default=0, ge=0)
    attribution_rate: Optional[float] = Field(
        default=None,
        description=(
            "attributed / store_total, 0-1. None when the store is EMPTY (no denominator) "
            "or the read failed - never 0.0, which would read as 'nothing is attributed' "
            "for a store that holds nothing to attribute."
        ),
    )
    policy_evidence: Optional[PolicyEvidenceCensus] = Field(
        default=None,
        description=(
            "Did a POLICY decide each approval, or did nothing decide it? None when the "
            "read was not live - an unreadable store cannot answer it, and a zeroed census "
            "would read as 'no governance gaps'."
        ),
    )
    truncated: bool = Field(default=False)
    live: bool = Field(default=False)
    source: str = Field(default="unavailable")
    note: Optional[str] = Field(default=None)

    @model_validator(mode="after")
    def _census_reconciles(self) -> "ApprovalScopeCoverage":
        """attributed + unattributed == store_total, and no rate without a denominator."""
        if self.policy_evidence is not None:
            if not self.live:
                raise ValueError(
                    "policy_evidence must be None when `live` is False: a census over an "
                    "unreadable store would publish zeros that read as 'no gaps'."
                )
            if self.policy_evidence.store_total != self.store_total:
                raise ValueError(
                    f"policy_evidence.store_total ({self.policy_evidence.store_total}) "
                    f"disagrees with store_total ({self.store_total}). Both are counted off "
                    "the SAME scan, so a disagreement means one of them is stale."
                )
        if self.attributed_total + self.unattributed_total != self.store_total:
            raise ValueError(
                f"attributed ({self.attributed_total}) + unattributed "
                f"({self.unattributed_total}) must equal store_total ({self.store_total})."
            )
        if self.attribution_rate is not None and self.store_total == 0:
            raise ValueError(
                "attribution_rate must be None when the store holds no rows; a rate over "
                "an empty denominator is not 0, it is undefined."
            )
        if self.attribution_rate is not None and not self.live:
            raise ValueError(
                "attribution_rate must be None when `live` is False - nothing was measured."
            )
        return self

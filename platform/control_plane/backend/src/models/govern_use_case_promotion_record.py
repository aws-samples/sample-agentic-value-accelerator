"""Recorded promotion-policy decisions, and the counterfactual they make answerable.

WHY THIS EXISTS. The promotion policy ships ADVISORY: it decides and refuses nothing. An
advisory phase that records nothing is just a disabled feature - the whole value is that when
an operator later asks "what would enforcement have cost us?", the answer comes from REAL
TRAFFIC rather than from a guess.

THE ONE DESIGN DECISION EVERYTHING ELSE FOLLOWS FROM: a record stores the per-requirement
VERDICT CLASSES, not the disposition they produced. A candidate policy is a map from
`(stage, verdict_class)` to a disposition, so replaying history against a candidate needs the
classes as INPUTS. Storing "this was allowed" would make the counterfactual permanently
unanswerable while looking like a complete audit trail - the most expensive kind of wrong,
because you only discover it at the moment you need the answer.

Records live in the operations table under their own `pk`, not in a new table. The
caller-rules finding is the argument: `fsi-control-plane-govern-caller-rules` is DECLARED in
Terraform, was never applied, and is absent in both regions - so a feature keyed to a new
table is a feature that silently does not exist. The operations table is confirmed present.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Dict, List, Optional, Sequence

from pydantic import BaseModel, Field

from models.govern_enforcement import Disposition, EnforcementMode
from models.govern_use_case_lifecycle import LifecycleStage
from models.govern_use_case_promotion_policy import (
    DEFAULT_DISPOSITIONS,
    STAGE_OVERRIDES,
    PromotionPolicyDecision,
    aggregate_dispositions,
    disposition_for,
)

#: Partition key for a recorded decision. A namespace of its own on the operations table,
#: alongside USECASE_LIFECYCLE / USECASE_ARTEFACT / USECASE_TIER.
PK_PROMOTION_DECISION = "USECASE_PROMOTION_DECISION"


class PromotionDecisionRecord(BaseModel):
    """One recorded decision. APPEND-ONLY: a decision is a historical fact, never edited."""

    decision_id: str = Field(default_factory=lambda: f"pd-{uuid.uuid4().hex[:12]}")
    recorded_at: datetime = Field(default_factory=datetime.utcnow)
    use_case_id: str
    from_stage: Optional[LifecycleStage] = None
    to_stage: LifecycleStage
    in_scope: bool
    scope_reason: str
    disposition: Disposition
    matched_by: str
    enforcement_mode: EnforcementMode
    would_block: bool
    allowed_on_unreadable_signal: bool
    requirements_not_evaluated: List[str] = Field(default_factory=list)
    #: THE FIELD THAT MAKES REPLAY POSSIBLE: requirement id -> verdict class.
    #: Not the dispositions - those are a FUNCTION of this plus a policy, and storing the
    #: output instead of the input is what would make a candidate policy unscoreable.
    requirement_classes: Dict[str, str] = Field(default_factory=dict)
    actor: Optional[str] = None
    #: False when the readiness read did not describe the gate being entered, so the classes
    #: above are the "not evaluated" fallback rather than measured verdicts. A replay must be
    #: able to tell those apart or it will count unreadability as policy signal.
    readiness_described_this_gate: bool = True


class PromotionDecisionLog(BaseModel):
    """Recorded decisions, WITH whether the read that produced this list succeeded.

    `decisions_measured` IS THE FIRST FIELD TO READ, and it exists because this repo already
    shipped the opposite once: `GET /govern/enforcement/decisions` caught every exception and
    returned `[]`, so **a failed read and an empty decision log were byte-identical on the
    wire** - on an enforcement audit trail, which is the worst possible place for that
    ambiguity. "No promotions were refused" and "we could not find out whether any were" are
    opposite statements to a reviewer.

    `records: []` with `decisions_measured: true` is therefore a FINDING (nothing has been
    decided yet), while `records: []` with `decisions_measured: false` is an unanswered
    question. The surface must render them differently.
    """

    records: List[PromotionDecisionRecord] = Field(default_factory=list)
    decisions_measured: bool
    live: bool
    source: str = "promotion-decision-log"
    note: Optional[str] = None
    #: TRI-STATE, and for the reason the approval truncation flag is: absent is NOT
    #: "complete". True = capped, there is more history than this. False = this IS the whole
    #: history. None = nobody looked (the read failed, so truncation is unknown).
    #:
    #: An audit trail grows without bound, so every read of it is capped. A capped read that
    #: does not SAY so leaves a reader believing they hold the whole history - and a
    #: counterfactual computed over it silently answers a smaller question than the one asked.
    truncated: Optional[bool] = None


def record_from_decision(
    decision: PromotionPolicyDecision,
    use_case_id: str,
    *,
    actor: Optional[str] = None,
    readiness_described_this_gate: bool = True,
) -> PromotionDecisionRecord:
    """A live decision -> the durable record of it."""
    return PromotionDecisionRecord(
        use_case_id=use_case_id,
        from_stage=decision.from_stage,
        to_stage=decision.to_stage,
        in_scope=decision.in_scope,
        scope_reason=decision.scope_reason,
        disposition=decision.disposition,
        matched_by=decision.matched_by,
        enforcement_mode=decision.enforcement_mode,
        would_block=decision.would_block,
        allowed_on_unreadable_signal=decision.allowed_on_unreadable_signal,
        requirements_not_evaluated=list(decision.requirements_not_evaluated),
        requirement_classes={r.requirement_id: r.verdict_class for r in decision.requirements},
        actor=actor,
        readiness_described_this_gate=readiness_described_this_gate,
    )


class CounterfactualRow(BaseModel):
    """One recorded decision, re-scored under a candidate policy."""

    decision_id: str
    use_case_id: str
    to_stage: LifecycleStage
    recorded_at: datetime
    #: What actually happened at the time.
    actual_disposition: Disposition
    #: What the candidate policy WOULD have done.
    candidate_disposition: Disposition
    candidate_matched_by: str
    would_have_been_refused: bool
    #: True when this row's verdicts were the unreadable fallback rather than measured. A
    #: refusal driven by these is a refusal driven by a failed READ, not by a failed control.
    rests_on_unreadable_signal: bool


class CounterfactualReport(BaseModel):
    """What a candidate policy would have done to the recorded history.

    THE NUMBER TO READ IS `would_refuse`, AND THE NUMBER THAT QUALIFIES IT IS
    `refusals_resting_on_unreadable_signals`. A candidate that refuses 40 of 50 promotions
    looks strict; if 38 of those refusals come from signals AVA could not read, it is not
    strict, it is broken - and enabling it would teach operators that the override is the
    normal path, which is how a control becomes decoration.
    """

    considered: int
    in_scope: int
    would_allow: int
    would_pause: int
    would_refuse: int
    refusals_resting_on_unreadable_signals: int
    #: Per-stage refusal counts, so a candidate can be judged one gate at a time - which is
    #: the granularity the policy is written at.
    refusals_by_stage: Dict[str, int] = Field(default_factory=dict)
    rows: List[CounterfactualRow] = Field(default_factory=list)
    #: Carried from the log. A counterfactual computed over an UNMEASURED history is a
    #: statement about nothing, and must not be rendered as a measurement.
    decisions_measured: bool = True
    #: Carried from the log for the same reason. `would_refuse: 3` over a TRUNCATED history
    #: is a FLOOR, not a count, and an operator deciding whether to enable enforcement needs
    #: to know which one they are reading. None means truncation itself is unknown.
    truncated: Optional[bool] = None


def replay_decisions(
    records: Sequence[PromotionDecisionRecord],
    *,
    defaults: Optional[Dict[str, Disposition]] = None,
    overrides: Optional[Dict[LifecycleStage, Dict[str, Disposition]]] = None,
    decisions_measured: bool = True,
    truncated: Optional[bool] = None,
) -> CounterfactualReport:
    """Re-score recorded history under a candidate policy. PURE: no store, no clock, no AWS.

    Resolution and aggregation both come from `govern_use_case_promotion_policy` - the SAME
    `disposition_for` and `aggregate_dispositions` the live engine uses. That is the point:
    a counterfactual that resolved overrides or aggregated severity even slightly differently
    would answer a question nobody asked, and would look exactly like the right answer.

    OUT-OF-SCOPE RECORDS ARE COUNTED BUT NEVER RE-SCORED. A policy cannot refuse a transition
    it never sees, so scoring an entry-exempt row against a candidate would manufacture
    refusals that enabling the policy could not produce.
    """
    rows: List[CounterfactualRow] = []
    in_scope = 0
    allow = pause = refuse = resting = 0
    by_stage: Dict[str, int] = {}

    for rec in records:
        if not rec.in_scope:
            continue
        in_scope += 1
        triples = []
        for req_id, verdict_class in rec.requirement_classes.items():
            disposition, matched = disposition_for(
                rec.to_stage, verdict_class, defaults=defaults, overrides=overrides
            )
            triples.append((req_id, disposition, matched))
        candidate, candidate_matched = aggregate_dispositions(triples)

        if candidate is Disposition.DENY:
            refuse += 1
            by_stage[rec.to_stage.value] = by_stage.get(rec.to_stage.value, 0) + 1
            if rec.allowed_on_unreadable_signal or not rec.readiness_described_this_gate:
                resting += 1
        elif candidate is Disposition.PAUSE:
            pause += 1
        else:
            allow += 1

        rows.append(
            CounterfactualRow(
                decision_id=rec.decision_id,
                use_case_id=rec.use_case_id,
                to_stage=rec.to_stage,
                recorded_at=rec.recorded_at,
                actual_disposition=rec.disposition,
                candidate_disposition=candidate,
                candidate_matched_by=candidate_matched,
                would_have_been_refused=candidate is Disposition.DENY,
                rests_on_unreadable_signal=(
                    rec.allowed_on_unreadable_signal or not rec.readiness_described_this_gate
                ),
            )
        )

    return CounterfactualReport(
        considered=len(records),
        in_scope=in_scope,
        would_allow=allow,
        would_pause=pause,
        would_refuse=refuse,
        refusals_resting_on_unreadable_signals=resting,
        refusals_by_stage=by_stage,
        rows=rows,
        decisions_measured=decisions_measured,
        truncated=truncated,
    )


def replay_log(
    log: PromotionDecisionLog,
    *,
    defaults: Optional[Dict[str, Disposition]] = None,
    overrides: Optional[Dict[LifecycleStage, Dict[str, Disposition]]] = None,
) -> CounterfactualReport:
    """Replay a LOG, carrying its honesty fields across rather than re-stating them.

    EXISTS SO A CALLER CANNOT FORGET. `replay_decisions` takes `decisions_measured` and
    `truncated` as keyword arguments with permissive defaults, which means a route that
    passed only `log.records` would produce a report claiming a measured, complete history
    over a failed or capped read - and the numbers would look identical either way. Taking
    the whole log makes the honest path the short one.
    """
    return replay_decisions(
        log.records,
        defaults=defaults,
        overrides=overrides,
        decisions_measured=log.decisions_measured,
        truncated=log.truncated,
    )


def shipped_policy_tables():
    """The live tables, for a replay that asks "what is the CURRENT policy doing?".

    Returned as a pair rather than read from the module by the caller, so a test can prove the
    replay path and the live path are pointed at the same objects.
    """
    return DEFAULT_DISPOSITIONS, STAGE_OVERRIDES

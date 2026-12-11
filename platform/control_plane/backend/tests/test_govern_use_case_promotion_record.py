"""The recorded promotion decision, and the counterfactual it makes answerable.

WHAT THESE TESTS DEFEND, in one sentence each:

  * a record stores the verdict CLASSES, because a candidate policy consumes classes and
    storing the disposition instead would make the counterfactual unanswerable while looking
    like a complete audit trail;
  * the replay and the live engine resolve and aggregate through the SAME functions, because
    a second copy of "override beats default, worst wins" would drift and still look right;
  * an out-of-scope record is counted and never re-scored, because a policy cannot refuse a
    transition it never sees;
  * a refusal driven by an unreadable signal is counted SEPARATELY, because a candidate that
    refuses on failed reads is not strict, it is broken.
"""

from __future__ import annotations

from datetime import datetime
from typing import Dict

import pytest

from models.govern_enforcement import Disposition, EnforcementMode
from models.govern_use_case_gates import (
    GATE_REQUIREMENTS,
    RequirementResult,
    RequirementVerdict,
    UnmeasurableKind,
)
from models.govern_use_case_lifecycle import LIFECYCLE_TRANSITIONS, LifecycleStage
import models.govern_use_case_promotion_policy as policy_mod
from models.govern_use_case_promotion_policy import (
    decide_promotion,
    verdict_classes,
)
from models.govern_use_case_promotion_record import (
    PK_PROMOTION_DECISION,
    PromotionDecisionLog,
    PromotionDecisionRecord,
    record_from_decision,
    replay_decisions,
    shipped_policy_tables,
)

UC = "uc-0000000001"
STAGE = LifecycleStage.RISK_ASSESSED
PREDECESSOR = LifecycleStage.SUBMITTED


def _declared(stage: LifecycleStage):
    return [s.id for s in GATE_REQUIREMENTS[stage].requirements]


def _result(req_id: str, verdict: RequirementVerdict, kind=None) -> RequirementResult:
    return RequirementResult(
        id=req_id,
        name="synthetic",
        verdict=verdict,
        source_check="synthetic.check",
        signal="synthetic:signal",
        unmeasurable_kind=kind,
        reason=None if verdict is RequirementVerdict.MET else "synthetic reason",
    )


def _deny_classes(match: str) -> Dict[str, Disposition]:
    """A candidate policy that denies every class containing `match`."""
    return {
        vc: (Disposition.DENY if match in vc else Disposition.ALLOW) for vc in verdict_classes()
    }


# ───────────────────────── the record ─────────────────────────


def test_the_record_stores_verdict_CLASSES_not_dispositions():
    """THE DESIGN DECISION EVERYTHING ELSE RESTS ON.

    A candidate policy maps `(stage, verdict_class) -> disposition`, so the classes are its
    INPUTS. Storing the dispositions instead would leave an audit trail that looks complete
    and cannot answer the only question the advisory phase exists to answer.
    """
    declared = _declared(STAGE)
    results = [_result(r, RequirementVerdict.UNMET) for r in declared]
    rec = record_from_decision(decide_promotion(PREDECESSOR, STAGE, results), UC)

    assert set(rec.requirement_classes) == set(declared), (
        "the record does not carry one entry per requirement the gate declares"
    )
    assert set(rec.requirement_classes.values()) == {"unmet"}
    # And it must NOT be a disposition map - 'allow'/'deny' appearing here means the output
    # was stored in place of the input.
    assert not (set(rec.requirement_classes.values()) & {"allow", "deny", "pause"})


def test_the_record_carries_the_fields_a_reviewer_needs():
    declared = _declared(STAGE)
    decision = decide_promotion(PREDECESSOR, STAGE, [])  # empty read
    rec = record_from_decision(decision, UC, actor="someone@example.com")

    assert rec.use_case_id == UC
    assert rec.to_stage is STAGE and rec.from_stage is PREDECESSOR
    assert rec.in_scope is True
    assert rec.enforcement_mode is EnforcementMode.ADVISORY
    assert rec.allowed_on_unreadable_signal is True, "the empty read must be flagged"
    assert sorted(rec.requirements_not_evaluated) == sorted(declared)
    assert rec.actor == "someone@example.com"
    assert rec.decision_id.startswith("pd-")


def test_an_out_of_scope_decision_is_recorded_as_out_of_scope():
    """Recorded, not discarded: 'the policy declined to act' is a fact worth keeping."""
    rec = record_from_decision(
        decide_promotion(LifecycleStage.DEPLOYED, LifecycleStage.SUSPENDED, []), UC
    )
    assert rec.in_scope is False
    assert rec.scope_reason == "target-has-no-gate"
    assert rec.requirement_classes == {}


def test_the_partition_key_is_its_own_namespace():
    """Shares the operations table rather than needing Terraform to apply a new one.

    The argument is `fsi-control-plane-govern-caller-rules`: DECLARED in Terraform, never
    applied, absent in both regions. A feature keyed to a new table is a feature that
    silently does not exist.
    """
    assert PK_PROMOTION_DECISION == "USECASE_PROMOTION_DECISION"
    assert PK_PROMOTION_DECISION not in {
        "USECASE_LIFECYCLE", "USECASE_ARTEFACT", "USECASE_TIER", "USECASE_CONDITION",
        "USECASE_CHAIN_EVIDENCE", "INCIDENT", "SLA", "CHANGE",
    }, "the namespace collides with an existing one on the same table"


# ───────────────────────── the counterfactual ─────────────────────────


def test_the_shipped_policy_would_refuse_nothing_in_replay():
    """Consistency check between the two paths: advisory ships allowing everything."""
    declared = _declared(STAGE)
    recs = [
        record_from_decision(
            decide_promotion(
                PREDECESSOR, STAGE, [_result(r, RequirementVerdict.UNMET) for r in declared]
            ),
            UC,
        )
    ]
    defaults, overrides = shipped_policy_tables()
    report = replay_decisions(recs, defaults=defaults, overrides=overrides)
    assert report.would_refuse == 0
    assert report.would_allow == 1


def test_a_candidate_policy_IS_scored_against_recorded_history():
    """THE POINT OF THE WHOLE ADVISORY PHASE: enabling is costed, not guessed."""
    declared = _declared(STAGE)
    recs = [
        record_from_decision(
            decide_promotion(
                PREDECESSOR, STAGE, [_result(r, RequirementVerdict.UNMET) for r in declared]
            ),
            UC,
        )
    ]
    report = replay_decisions(recs, defaults=_deny_classes("unmet"))
    assert report.would_refuse == 1, "a candidate denying `unmet` did not refuse an unmet gate"
    assert report.rows[0].would_have_been_refused is True
    assert report.rows[0].actual_disposition is Disposition.ALLOW, (
        "the row must show BOTH what happened and what would have happened"
    )
    assert report.rows[0].candidate_disposition is Disposition.DENY
    assert declared[0] in report.rows[0].candidate_matched_by or any(
        d in report.rows[0].candidate_matched_by for d in declared
    ), "the refusal must name the binding requirement"
    assert report.refusals_by_stage == {STAGE.value: 1}


def test_a_refusal_resting_on_an_UNREADABLE_signal_is_counted_separately():
    """THE NUMBER THAT QUALIFIES `would_refuse`, and without it the report misleads.

    A candidate refusing 40 of 50 looks strict. If 38 of those refusals come from signals AVA
    could not read, it is not strict - it is broken, and enabling it would make the override
    the normal path, which is how a control becomes decoration.
    """
    # An EMPTY readiness read: every declared requirement is classed unreadable.
    rec = record_from_decision(decide_promotion(PREDECESSOR, STAGE, []), UC)
    report = replay_decisions([rec], defaults=_deny_classes("read-failed"))

    assert report.would_refuse == 1
    assert report.refusals_resting_on_unreadable_signals == 1, (
        "a refusal driven entirely by an unreadable signal was reported as an ordinary refusal"
    )
    assert report.rows[0].rests_on_unreadable_signal is True


def test_a_refusal_on_MEASURED_verdicts_does_not_count_as_unreadable():
    """The discriminating case. Without it the test above passes by always flagging."""
    declared = _declared(STAGE)
    rec = record_from_decision(
        decide_promotion(
            PREDECESSOR, STAGE, [_result(r, RequirementVerdict.UNMET) for r in declared]
        ),
        UC,
    )
    report = replay_decisions([rec], defaults=_deny_classes("unmet"))
    assert report.would_refuse == 1
    assert report.refusals_resting_on_unreadable_signals == 0, (
        "a refusal on fully MEASURED unmet verdicts was blamed on an unreadable signal"
    )
    assert report.rows[0].rests_on_unreadable_signal is False


def test_an_OUT_OF_SCOPE_record_is_counted_but_never_rescored():
    """A policy cannot refuse a transition it never sees.

    Re-scoring an entry-exempt or terminal-stage row would MANUFACTURE refusals that enabling
    the policy could not actually produce - a counterfactual that overstates its own cost is
    as useless as one that understates it.
    """
    entry = record_from_decision(decide_promotion(None, STAGE, []), UC)
    terminal = record_from_decision(
        decide_promotion(LifecycleStage.DEPLOYED, LifecycleStage.SUSPENDED, []), UC
    )
    assert entry.in_scope is False and terminal.in_scope is False

    report = replay_decisions([entry, terminal], defaults=_deny_classes("unmeasurable"))
    assert report.considered == 2, "out-of-scope records must still be COUNTED"
    assert report.in_scope == 0
    assert report.would_refuse == 0, "an out-of-scope record was re-scored into a refusal"
    assert report.rows == []


def test_PAUSE_is_counted_apart_from_allow_and_refuse():
    declared = _declared(STAGE)
    rec = record_from_decision(
        decide_promotion(
            PREDECESSOR, STAGE, [_result(r, RequirementVerdict.UNMET) for r in declared]
        ),
        UC,
    )
    pause_policy = {vc: Disposition.PAUSE for vc in verdict_classes()}
    report = replay_decisions([rec], defaults=pause_policy)
    assert (report.would_pause, report.would_refuse, report.would_allow) == (1, 0, 0)


def test_an_unmeasured_history_is_carried_into_the_report():
    """A counterfactual over an unmeasured history is a statement about nothing."""
    report = replay_decisions([], decisions_measured=False)
    assert report.decisions_measured is False
    assert report.considered == 0
    # ...and the honest default is the opposite.
    assert replay_decisions([]).decisions_measured is True


# ───────── the pin that stops the replay drifting from the live engine ─────────


def test_the_replay_and_the_LIVE_engine_agree_on_every_verdict_class():
    """THE SHARED-CODE PIN, and it is the most valuable test in this file.

    `replay_decisions` resolves through `disposition_for` and aggregates through
    `aggregate_dispositions` - the same two functions `decide_promotion` uses. If anyone
    reimplements either inside the replay, the two paths can diverge and BOTH will look
    plausible. This asserts they agree for every verdict class, under a candidate policy that
    denies that class, on a real gate.

    Earlier today a near-identical defect shipped in a different gate: a regex was duplicated,
    so the guard checked its own copy rather than the thing it was guarding.
    """
    declared = _declared(STAGE)
    for verdict_class in verdict_classes():
        candidate = {vc: (Disposition.DENY if vc == verdict_class else Disposition.ALLOW)
                     for vc in verdict_classes()}

        # Build a record whose every requirement is in this class.
        rec = PromotionDecisionRecord(
            use_case_id=UC,
            from_stage=PREDECESSOR,
            to_stage=STAGE,
            in_scope=True,
            scope_reason="in-scope",
            disposition=Disposition.ALLOW,
            matched_by="in-scope",
            enforcement_mode=EnforcementMode.ADVISORY,
            would_block=False,
            allowed_on_unreadable_signal=False,
            requirement_classes={r: verdict_class for r in declared},
        )
        replayed = replay_decisions([rec], defaults=candidate).rows[0].candidate_disposition

        # The LIVE path, same candidate policy, same classes.
        with pytest.MonkeyPatch.context() as mp:
            mp.setattr(policy_mod, "DEFAULT_DISPOSITIONS", candidate)
            live = policy_mod.decide_promotion(
                PREDECESSOR, STAGE, _results_in_class(declared, verdict_class)
            ).disposition

        assert replayed is live, (
            f"replay and live disagree for {verdict_class!r}: replay={replayed.value} "
            f"live={live.value} - the two paths have drifted"
        )


def _results_in_class(declared, verdict_class: str):
    """Requirement results that `verdict_class_of` will map back to `verdict_class`."""
    if verdict_class == "met":
        return [_result(r, RequirementVerdict.MET) for r in declared]
    if verdict_class == "unmet":
        return [_result(r, RequirementVerdict.UNMET) for r in declared]
    kind_value = verdict_class.split(":", 1)[1]
    kind = next(k for k in UnmeasurableKind if k.value == kind_value)
    return [_result(r, RequirementVerdict.UNMEASURABLE, kind) for r in declared]


def test_the_helper_above_covers_every_verdict_class():
    """Non-vacuity: if `_results_in_class` silently fell through, the pin would prove nothing."""
    from models.govern_use_case_promotion_policy import verdict_class_of

    for verdict_class in verdict_classes():
        results = _results_in_class(["REQ-X"], verdict_class)
        assert [verdict_class_of(r) for r in results] == [verdict_class], verdict_class


# ───────────────────────── persistence ─────────────────────────


class _RecordingTable:
    """Records put_item calls so "it was written" reads a list, not a return code."""

    def __init__(self, fail: Exception | None = None):
        self.items: list = []
        self._fail = fail

    def put_item(self, Item):  # noqa: N803 - boto3 API shape
        if self._fail is not None:
            raise self._fail
        self.items.append(Item)
        return {}


def _service(table):
    from services.govern_use_case_lifecycle_service import GovernUseCaseLifecycleService

    svc = GovernUseCaseLifecycleService(table_name="t", region="us-east-1")
    svc._table = table
    return svc


def _a_record() -> PromotionDecisionRecord:
    return record_from_decision(decide_promotion(PREDECESSOR, STAGE, []), UC)


def test_a_decision_is_written_with_a_queryable_sort_key():
    """`sk` must make one use case's history a `begins_with` query, not a scan."""
    table = _RecordingTable()
    rec = _a_record()
    assert _service(table)._persist_promotion_decision(rec) is True

    assert len(table.items) == 1
    item = table.items[0]
    assert item["pk"] == PK_PROMOTION_DECISION
    assert item["sk"].startswith(f"{UC}#"), (
        f"sk {item['sk']!r} does not begin with the use-case id, so per-use-case history "
        "would require a full scan of the partition"
    )
    assert rec.decision_id in item["sk"], (
        "two decisions for one use case can share a second-resolution timestamp; the "
        "decision id in the key is what keeps them from overwriting each other"
    )
    # The whole record round-trips through `data`; promoted attributes are write-only.
    import json as _json

    assert _json.loads(item["data"])["requirement_classes"] == rec.requirement_classes


def test_a_failed_write_returns_FALSE_rather_than_raising():
    """Advisory must not cost a transition. The caller's behaviour differs by mode."""
    from botocore.exceptions import ClientError

    table = _RecordingTable(
        fail=ClientError({"Error": {"Code": "AccessDeniedException", "Message": "x"}}, "PutItem")
    )
    assert _service(table)._persist_promotion_decision(_a_record()) is False
    assert table.items == []


def test_no_table_configured_returns_FALSE():
    svc = _service(None)
    svc.table_name = ""
    assert svc._persist_promotion_decision(_a_record()) is False


def test_a_failed_write_does_NOT_fall_back_to_memory():
    """DELIBERATELY NO IN-PROCESS FALLBACK, unlike the lifecycle record itself.

    A decision log held only in this process would report an EMPTY history to every other
    reader while believing itself complete - which is precisely the "a failed read and an
    empty audit trail are byte-identical" defect this record type was shaped to avoid.
    Better to report `recorded=False` honestly than to hold a private copy nobody can query.
    """
    from botocore.exceptions import ClientError

    table = _RecordingTable(
        fail=ClientError({"Error": {"Code": "ThrottlingException", "Message": "x"}}, "PutItem")
    )
    svc = _service(table)
    svc._persist_promotion_decision(_a_record())

    leaked = [
        name for name in vars(svc)
        if "promotion" in name.lower() or "decision" in name.lower()
    ]
    assert leaked == [], (
        f"the service kept promotion decisions in process state {leaked!r}; an in-memory "
        "decision log is invisible to every other reader"
    )


def test_the_log_distinguishes_an_empty_history_from_an_unread_one():
    """`records: []` means two opposite things and the flag is the only separator."""
    measured_empty = PromotionDecisionLog(records=[], decisions_measured=True, live=True)
    unread = PromotionDecisionLog(records=[], decisions_measured=False, live=False)
    assert measured_empty.records == unread.records == []
    assert measured_empty.decisions_measured != unread.decisions_measured, (
        "a failed read and an empty decision log must not be byte-identical on the wire - "
        "this repo already shipped that defect on the enforcement audit trail once"
    )

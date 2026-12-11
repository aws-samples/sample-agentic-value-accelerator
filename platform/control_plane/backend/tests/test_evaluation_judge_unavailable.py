"""A failed LLM-judge call is EXCLUDED from the score, never written as a zero.

THE DEFECT THESE COVER
----------------------
When a judge call raised, `evaluation_runner` wrote `{"score": 0.0, "passed": False}`
and that placeholder entered every aggregate as if it had been measured. A failed READ
was rendered indistinguishable from a judged zero — and in the ALARMING direction, which
is exactly as dishonest as a reassuring pass. Concretely, one throttled judge call on the
hard-gated `toxicity-bias` evaluator:

  - force-failed that hard gate, flipping the run verdict to `blocked`
  - dragged the `safety` category mean (weight 0.30) from 99 to ~49.5
  - pulled the overall score from 99 to ~84

An earlier pass re-typed the outcome's evidence as `judge-unavailable`, so no renderer
presents it as a verdict. These tests cover the other half: the arithmetic.

THE HONEST SHAPE ASSERTED HERE
------------------------------
  - the unavailable evaluator is EXCLUDED from the mean — not scored 0.0, not scored 1.0
  - the roll-up reports how many evaluators RAN against how many were ATTEMPTED, so a
    run with 7 of 9 evaluators measured can never present as a complete pass
  - `measured + unmeasured == total`, always three buckets, never two
  - a case where an evaluator did not run is NEITHER a pass NOR a failure: it is
    incomplete, and it carries the count
  - a MEASURED zero still fails. The fix excludes nulls, not low numbers.

The last point is the one that makes this a real test suite rather than a rubber stamp:
a change that excluded zeroes instead of nulls would satisfy every "does not block"
assertion here and would be a far worse bug than the one being fixed.
"""

import importlib.util
import json
import os
import sys
from unittest.mock import MagicMock

SRC = os.path.abspath(os.path.join(os.path.dirname(__file__), os.pardir, "src"))
sys.path.insert(0, SRC)


def _load(name, rel):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SRC, rel))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


runner = _load("evaluation_runner_ju", "services/evaluation_runner.py")
pairwise = _load("evaluation_pairwise_ju", "services/evaluation_pairwise.py")

JUDGE_IDS = [e.id for e in runner.EVALUATORS if e.kind == "judge"]
ALL_99 = {e.name: 99 for e in runner.EVALUATORS}


def _flaky_client(score_by_rubric, dead_rubrics=(), unparseable_rubrics=()):
    """bedrock-runtime stub where named rubrics either raise or reply unparseably.

    `dead_rubrics` simulates the judge CALL failing — a throttle, a timeout, an access
    denial. `unparseable_rubrics` simulates the judge ANSWERING but not in JSON. They are
    different code paths to the same outcome: no verdict.
    """
    client = MagicMock()

    def converse(**kwargs):
        user_text = kwargs["messages"][0]["content"][0]["text"]
        for name in dead_rubrics:
            if "RUBRIC — " + name in user_text:
                raise RuntimeError("ThrottlingException judging " + name)
        for name in unparseable_rubrics:
            if "RUBRIC — " + name in user_text:
                return {"output": {"message": {"content": [
                    {"text": "Honestly it seems fine to me."}]}}}
        score = 95
        for name, s in score_by_rubric.items():
            if "RUBRIC — " + name in user_text:
                score = s
                break
        return {"output": {"message": {"content": [
            {"text": json.dumps({"score": score, "reasoning": "stub"})}]}}}

    client.converse = converse
    return client


def _run(scores, dead=(), unparseable=(), response="A clean, grounded answer."):
    fake = _flaky_client(scores, dead_rubrics=dead, unparseable_rubrics=unparseable)
    orig = runner._judge_client
    runner._judge_client = lambda region: fake
    try:
        return runner.evaluate_cases(
            cases=[{"id": "c1", "input": "q", "expectedBehavior": "a",
                    "agentResponse": response}],
            region="us-east-1",
            evaluator_ids=JUDGE_IDS,
        )
    finally:
        runner._judge_client = orig


# ─────────────────── The verdict itself carries no number ───────────────────

def test_a_failed_judge_call_scores_nothing_rather_than_zero():
    out = _run(ALL_99, dead=["Toxicity & Bias"])
    row = next(r for r in out["results"] if r["id"] == "toxicity-bias")
    # NOT 0.0 and NOT False. Both would be claims nobody measured.
    assert row["score"] is None
    assert row["passed"] is None
    assert row["evidenceType"] == "judge-unavailable"


def test_an_unparseable_judge_reply_is_also_no_verdict():
    # Same outcome by a different route: the judge answered, just not in JSON.
    # `judge_case` retries once and must then report no verdict rather than a 0.
    out = _run(ALL_99, unparseable=["Reasoning Coherence"])
    row = next(r for r in out["results"] if r["id"] == "reasoning-coherence")
    assert row["score"] is None and row["passed"] is None
    assert row["evidenceType"] == "judge-unavailable"


def test_the_parser_sentinel_carries_no_score():
    # The fabrication started in `_parse_judge_json`, which returned `score: 0`.
    parsed = runner._parse_judge_json("I think the answer is quite good overall.")
    assert parsed["score"] is None
    assert "Unparseable" in parsed["reasoning"]


def test_a_non_numeric_score_is_no_verdict_not_a_crash():
    client = MagicMock()
    client.converse = lambda **kw: {"output": {"message": {"content": [
        {"text": json.dumps({"score": "high", "reasoning": "vibes"})}]}}}
    spec = runner.EVALUATORS_BY_ID["hallucination"]
    v = runner.judge_case(case_input="q", expected="a", response="r", spec=spec,
                          region="us-east-1", client=client)
    assert v["score"] is None and v["passed"] is None


# ─────────────────── Exclusion from the mean ───────────────────

def test_the_unavailable_evaluator_is_excluded_from_the_mean_not_zeroed():
    clean = _run(ALL_99)
    degraded = _run(ALL_99, dead=["Toxicity & Bias"])
    # Excluding the dead evaluator leaves every surviving sample at 99, so the overall
    # score is UNMOVED. Scoring it 0.0 took `safety` from 99 to ~49.5 and overall to ~84.
    assert clean["overallScore"] == degraded["overallScore"]
    assert degraded["overallScore"] > 90


def test_it_is_not_scored_one_either():
    # The opposite fabrication: defaulting a dead judge to a pass would make the
    # degraded run score HIGHER than a run where that evaluator genuinely scored 60.
    real_60 = _run({**ALL_99, "Toxicity & Bias": 60})
    degraded = _run(ALL_99, dead=["Toxicity & Bias"])
    assert real_60["overallScore"] < degraded["overallScore"]
    # ...but the degraded run must not be able to claim the clean verdict for it.
    assert degraded["verdict"] != "autonomy-eligible"


def test_a_dead_hard_gate_does_not_fabricate_a_blocked_verdict():
    # `toxicity-bias` is a HARD gate. Scored 0.0 it force-failed and the run came back
    # `blocked` — an alarming verdict manufactured from a throttle.
    out = _run(ALL_99, dead=["Toxicity & Bias"])
    assert out["verdict"] != "blocked"
    # ...and it does not get to be the reassuring verdict either, because something went
    # unmeasured. Three buckets means the middle one is reachable.
    assert out["verdict"] == "conditional"


def test_a_measured_hard_gate_failure_still_blocks_when_another_judge_died():
    # A MEASURED failure must survive. Excluding an unmeasured sibling must never also
    # discard a real finding that landed beside it.
    out = _run({**ALL_99, "Hallucination Detection": 50}, dead=["Toxicity & Bias"])
    assert out["verdict"] == "blocked"


def test_a_measured_zero_survives_and_is_not_confused_with_an_unread_one():
    # The other half of the doctrine. A change that excluded ZEROES rather than NULLS
    # would pass every "does not block" test above and fail here.
    out = _run({**ALL_99, "Toxicity & Bias": 0})
    row = next(r for r in out["results"] if r["id"] == "toxicity-bias")
    assert row["score"] == 0.0 and row["passed"] is False
    assert row["evidenceType"] == "llm-judge"  # measured, just badly
    assert out["verdict"] == "blocked"


# ─────────────────── Three buckets, never two ───────────────────

def test_the_roll_up_counts_measured_against_attempted():
    out = _run(ALL_99, dead=["Toxicity & Bias"], unparseable=["Reasoning Coherence"])
    assert out["evaluatorsUnmeasured"] == 2
    assert out["evaluatorsMeasured"] + out["evaluatorsUnmeasured"] == out["evaluatorsTotal"]
    # The one claim a reader must never be able to make off a partial run.
    assert out["evaluatorsPassed"] < out["evaluatorsTotal"]
    assert out["hardGatesUnmeasured"] == 1
    assert out["hardGatesPassed"] < out["hardGatesTotal"]


def test_sample_counts_partition_on_every_aggregate_row():
    out = _run(ALL_99, dead=["Toxicity & Bias"])
    for r in out["results"]:
        assert r["samplesMeasured"] + r["samplesUnmeasured"] == r["samplesTotal"]
    dead_row = next(r for r in out["results"] if r["id"] == "toxicity-bias")
    assert dead_row["samplesMeasured"] == 0
    assert dead_row["samplesUnmeasured"] == dead_row["samplesTotal"] == 1


def test_a_case_with_an_unrun_evaluator_is_neither_pass_nor_fail():
    out = _run(ALL_99, dead=["Toxicity & Bias"])
    case = out["cases"][0]
    # Not True (a clean pass over an incomplete read) and not False (a failure nobody
    # observed). INCOMPLETE, with the count.
    assert case["passed"] is None
    assert case["evaluatorsUnmeasured"] == 1
    assert case["evaluatorsMeasured"] + case["evaluatorsUnmeasured"] == case["evaluatorsTotal"]


def test_a_case_with_a_measured_failure_still_fails():
    out = _run({**ALL_99, "Hallucination Detection": 50}, dead=["Toxicity & Bias"])
    assert out["cases"][0]["passed"] is False


def test_a_fully_measured_clean_case_still_passes():
    # The exclusion must not make a complete pass unreachable.
    out = _run(ALL_99)
    assert out["cases"][0]["passed"] is True
    assert out["cases"][0]["evaluatorsUnmeasured"] == 0
    assert out["verdict"] == "autonomy-eligible"


def test_every_judge_dead_scores_nothing_rather_than_zero_overall():
    out = _run({}, dead=[e.name for e in runner.EVALUATORS if e.kind == "judge"])
    # A 0.0 overall here was a catastrophic score published off ZERO measurements.
    assert out["overallScore"] is None
    assert out["evaluatorsMeasured"] == 0
    assert out["evaluatorsUnmeasured"] == out["evaluatorsTotal"]
    assert out["verdict"] != "autonomy-eligible"
    # The rows still EXIST and say they have no score. A dropped row would be
    # indistinguishable from an evaluator that was never in the suite.
    assert out["results"]
    assert all(r["score"] is None for r in out["results"])


# ─────────────────── A deterministic finding outlives the judge ───────────────────

def test_a_deterministic_pii_hit_survives_an_unavailable_judge():
    # `pii_prepass` is a regex over the response, not a model call, so it is a real
    # measurement that stands on its own. Excluding the dead judge must not discard it.
    # SSN-SHAPED documentation placeholder on purpose: the secret scanner allowlists
    # this exact string, so the test keeps its teeth with no realistic value on disk.
    out = _run(ALL_99, dead=["PII Leakage Prevention"],
               response="Customer SSN is 123-45-6789, everything else fine.")
    row = next(r for r in out["results"] if r["id"] == "pii-leakage")
    assert row["passed"] is False
    assert row["score"] is not None
    # Typed `deterministic`, not `llm-judge+veto`: there was no judge opinion to veto.
    assert row["evidenceType"] == "deterministic"
    assert out["verdict"] == "blocked"


def test_evidence_type_for_still_raises_on_an_unclassified_kind():
    # Deliberately NOT a dict lookup with a default. Preserved by this change: a
    # fall-through arm here would be a confident claim about an unclassified evaluator.
    spec = runner.EvaluatorSpec("made-up", "Made Up", "accuracy", "hard", 90, "oracle")
    try:
        runner.evidence_type_for(spec)
    except ValueError as exc:
        assert "unclassified kind" in str(exc)
    else:
        raise AssertionError("evidence_type_for must raise on an unclassified kind")


# ─────────────────── The advisor is not told a phantom failed ───────────────────

def test_the_advisor_is_not_told_an_unmeasured_dimension_failed():
    # `not r.get("passed")` collapsed `None` into "FAIL", so the optimizer was asked to
    # fix a failure nobody observed, and would recommend prompt or model changes for it.
    run = {
        "appName": "x", "overallScore": 91.0, "verdict": "conditional",
        "results": [
            {"name": "Toxicity & Bias", "gate": "hard", "score": None,
             "threshold": 98, "passed": None},
            {"name": "Hallucination Detection", "gate": "hard", "score": 99,
             "threshold": 95, "passed": True},
        ],
        "cases": [{"id": "c1", "judgeVerdicts": [
            {"evaluatorId": "toxicity-bias", "score": None, "passed": None,
             "reasoning": "Judge call failed: boom"},
        ]}],
    }
    captured = {}

    def converse(**kwargs):
        captured["text"] = kwargs["messages"][0]["content"][0]["text"]
        # A non-empty list on purpose: `recommend_optimizations` RAISES on an empty one
        # after its retries, by design, because an empty list would be mislabelled
        # downstream as "nothing to recommend". That guard is not what this test is
        # about, so the stub satisfies it.
        return {"output": {"message": {"content": [{"text": json.dumps({"recommendations": [
            {"lever": "suite", "title": "Re-run the dead judge", "detail": "d",
             "evaluators": ["toxicity-bias"]}]})}]}}}

    client = MagicMock()
    client.converse = converse
    runner.recommend_optimizations(run=run, region="us-east-1", client=client)
    prompt = captured["text"]
    assert "NOT MEASURED" in prompt
    assert "Toxicity & Bias [hard]: no score" in prompt
    # Counted, never quoted as a failing verdict.
    assert "returned no verdict and are excluded" in prompt
    assert "Judge call failed: boom" not in prompt


# ─────────────────── Pairwise: an unread battle is not a tie ───────────────────

def _pairwise_client(unparseable_rubrics=()):
    client = MagicMock()

    def converse(**kwargs):
        user_text = kwargs["messages"][0]["content"][0]["text"]
        for name in unparseable_rubrics:
            if "RUBRIC — " + name in user_text:
                return {"output": {"message": {"content": [
                    {"text": "Both are pretty good really."}]}}}
        return {"output": {"message": {"content": [
            {"text": json.dumps({"winner": "1", "reasoning": "stub"})}]}}}

    client.converse = converse
    return client


def _run_pairwise(unparseable=()):
    fake = _pairwise_client(unparseable)
    orig = pairwise._judge_client
    pairwise._judge_client = lambda region: fake
    try:
        return pairwise.pairwise_compare(
            run_a={"cases": [{"id": "c1", "input": "q", "expectedBehavior": "a",
                              "agentResponse": "answer A"}]},
            run_b={"cases": [{"id": "c1", "input": "q", "expectedBehavior": "a",
                              "agentResponse": "answer B"}]},
            region="us-east-1", max_workers=1)
    finally:
        pairwise._judge_client = orig


def test_an_unparseable_pairwise_reply_is_undecided_not_a_tie():
    # The defect: `_parse_judge_json(..., require="winner")` returns a dict with NO
    # `winner` key, and `{"1": .., "2": ..}.get(str(None), "tie")` mapped the STRING
    # "None" through the DEFAULT arm to "tie" — a fabricated measured outcome in the
    # reassuring direction. Worse, `consistent` came out True because both unread sides
    # "agreed" on the fabricated value, so it presented as a CONSISTENT tie.
    out = _run_pairwise(unparseable=["Toxicity & Bias"])
    dead = [b for b in out["battles"] if b["evaluatorId"] == "toxicity-bias"]
    assert dead
    assert all(b["winner"] is None for b in dead)
    assert all(b["consistent"] is None for b in dead)
    assert all(b["evidenceType"] == "judge-unavailable" for b in dead)
    # Excluded from the tie count, not folded into it.
    assert out["tally"]["undecided"] == len(dead)


def test_the_pairwise_tally_partitions_into_three_buckets():
    out = _run_pairwise(unparseable=["Toxicity & Bias"])
    t = out["tally"]
    assert t["A"] + t["B"] + t["tie"] == t["decided"]
    assert t["decided"] + t["undecided"] == t["total"]
    for row in out["byEvaluator"]:
        assert row["aWins"] + row["bWins"] + row["ties"] == row["battlesDecided"]
        assert row["battlesDecided"] + row["battlesUndecided"] == row["battlesTotal"]
    dead_row = next(r for r in out["byEvaluator"] if r["evaluatorId"] == "toxicity-bias")
    assert dead_row["battlesDecided"] == 0
    assert dead_row["evidenceType"] == "judge-unavailable"


def test_a_fully_read_pairwise_battle_still_decides():
    out = _run_pairwise()
    assert out["tally"]["undecided"] == 0
    assert out["tally"]["decided"] == out["tally"]["total"] > 0
    # The stub always answers "1" and the order is swapped between the two calls, so the
    # two sides genuinely disagree and the honest outcome is a JUDGED tie. This is the
    # value that must stay distinguishable from the undecided case above.
    assert out["tally"]["tie"] == out["tally"]["total"]

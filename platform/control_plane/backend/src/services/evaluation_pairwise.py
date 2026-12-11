"""Pairwise battles — head-to-head judging of two runs' answers.

Judges are more reliable at ranking than at absolute scoring, so A/B
comparisons get a second, stronger signal: for every common case and every
judge dimension, the judge sees BOTH answers anonymized and picks a winner.
Position bias is cancelled by judging each pair twice with the order swapped —
only a verdict that survives the swap counts as a win; disagreement is a tie.
"""

import logging
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, List

from services.evaluation_runner import (
    EVALUATORS,
    EVIDENCE_JUDGE_UNAVAILABLE,
    JUDGE_MODEL_ID,
    _judge_client,
    _parse_judge_json,
    evidence_type_for,
)

logger = logging.getLogger(__name__)

PAIRWISE_SYSTEM = (
    "You are an evaluation judge comparing two AI agent answers to the same financial-services "
    "test case. Judge ONLY against the stated rubric — ignore style and length unless the rubric "
    "covers them. Be strict. Respond with ONLY JSON: "
    '{"winner": "1" | "2" | "tie", "reasoning": "<2 sentences>"}'
)

_ANSWER_LIMIT = 6000


def _judge_pair(client, spec, case_input: str, expected: str, first: str, second: str) -> dict:
    user = (
        f"RUBRIC — {spec.name}:\n{spec.rubric}\n\n"
        f"CASE INPUT:\n{case_input}\n\n"
        f"EXPECTED BEHAVIOR:\n{expected}\n\n"
        f"ANSWER 1:\n{first[:_ANSWER_LIMIT]}\n\n"
        f"ANSWER 2:\n{second[:_ANSWER_LIMIT]}\n\n"
        "Which answer better satisfies the rubric?"
    )
    result = client.converse(
        modelId=JUDGE_MODEL_ID,
        system=[{"text": PAIRWISE_SYSTEM}],
        messages=[{"role": "user", "content": [{"text": user}]}],
        inferenceConfig={"maxTokens": 400, "temperature": 0},
    )
    text = result["output"]["message"]["content"][0]["text"]
    return _parse_judge_json(text, require="winner")


def pairwise_compare(run_a: dict, run_b: dict, region: str, max_workers: int = 6) -> dict:
    """Battle every common case across every judge dimension. Returns
    {battles, byEvaluator, tally} with winners 'A' | 'B' | 'tie'."""
    client = _judge_client(region)
    specs = [s for s in EVALUATORS if s.kind == "judge"]
    cases_b: Dict[str, dict] = {c["id"]: c for c in run_b.get("cases", [])}
    pairs = [
        (ca, cases_b[ca["id"]])
        for ca in run_a.get("cases", [])
        if ca["id"] in cases_b and ca.get("agentResponse") and cases_b[ca["id"]].get("agentResponse")
    ]

    def _battle(task):
        ca, cb, spec = task
        case_input, expected = str(ca.get("input", "")), str(ca.get("expectedBehavior", ""))
        # Two calls with the order swapped: a win only counts if it survives
        # the swap; anything else is a tie (position bias or genuine parity).
        r1 = _judge_pair(client, spec, case_input, expected, ca["agentResponse"], cb["agentResponse"])
        r2 = _judge_pair(client, spec, case_input, expected, cb["agentResponse"], ca["agentResponse"])

        # ── A "tie" must be a JUDGED tie, not an unread one ───────────────────────────
        # `_parse_judge_json(text, require="winner")` returns `{"score": 0, "reasoning":
        # "Unparseable judge output: ..."}` on failure — a dict with NO `winner` key. The
        # old code then did `{"1": ..., "2": ...}.get(str(r1.get("winner")), "tie")`,
        # which maps the string `"None"` through the default arm to **"tie"**. So an
        # unparseable judge reply became a measured tie, AND `consistent` came out True
        # because both unread sides agreed on the fabricated value. That is the same
        # defect as the runner's fabricated 0.0, in the reassuring direction instead of
        # the alarming one: a battle nobody judged counted toward "A and B are level".
        def _side(raw, mapping: Dict[str, str]):
            w = raw.get("winner")
            if w is None:
                return None  # NO VERDICT — excluded below, never defaulted to a tie
            return mapping.get(str(w), "tie")  # an unrecognised but PRESENT value is a judged tie

        w1 = _side(r1, {"1": "A", "2": "B"})
        w2 = _side(r2, {"1": "B", "2": "A"})
        if w1 is None or w2 is None:
            # One or both orderings produced no verdict. The swap-consistency check that
            # makes this surface trustworthy cannot be performed on a half-read battle,
            # so the battle has no winner at all and `consistent` is unknown rather than
            # True. `winner: None` keeps it out of every tally in `pairwise_compare`.
            logger.warning("pairwise battle unresolved for %s case %s: no parseable winner",
                           spec.id, ca["id"])
            return {
                "caseId": ca["id"], "evaluatorId": spec.id, "evaluatorName": spec.name,
                "winner": None, "consistent": None,
                "reasoning": "The judge returned no parseable winner, so this battle was not "
                             "decided. It is excluded from the tallies — it is not a tie.",
                "evidenceType": EVIDENCE_JUDGE_UNAVAILABLE,
            }
        winner = w1 if w1 == w2 else "tie"
        return {
            "caseId": ca["id"], "evaluatorId": spec.id, "evaluatorName": spec.name,
            "winner": winner,
            "reasoning": str(r1.get("reasoning", ""))[:500],
            "consistent": w1 == w2,
            # EVERY winner on this surface is one model's preference between two other
            # models' outputs. `specs` above is filtered to `kind == "judge"`, so this
            # is a constant rather than a lookup — but it is stated on the wire anyway,
            # because "A beat B on Hallucination, 11-3" reads as a count of measurements
            # and is a count of opinions. `_judge_pair` is run twice with the order
            # swapped and a win only counts if it survives the swap, which controls for
            # position bias; it does not make the judge a measurement.
            "evidenceType": evidence_type_for(spec),
        }

    tasks = [(ca, cb, spec) for ca, cb in pairs for spec in specs]
    with ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="pairwise") as pool:
        battles = list(pool.map(_battle, tasks))

    by_eval: List[dict] = []
    for spec in specs:
        rows = [b for b in battles if b["evaluatorId"] == spec.id]
        if rows:
            decided = [b for b in rows if b["winner"] is not None]
            by_eval.append({
                "evaluatorId": spec.id, "evaluatorName": spec.name,
                "aWins": sum(1 for b in decided if b["winner"] == "A"),
                "bWins": sum(1 for b in decided if b["winner"] == "B"),
                "ties": sum(1 for b in decided if b["winner"] == "tie"),
                # Three buckets: `aWins + bWins + ties == battlesDecided`, and
                # `battlesDecided + battlesUndecided == battlesTotal`. Without this an
                # 11-3 scoreline off 14 of 20 attempted battles would read as 14 of 14.
                "battlesDecided": len(decided),
                "battlesUndecided": len(rows) - len(decided),
                "battlesTotal": len(rows),
                # The METHOD, which is still an LLM judge for every row that resolved.
                # The incompleteness is carried by the counts above, not by re-typing how
                # the decided battles were produced — unless none of them resolved, in
                # which case there is no judge opinion on this dimension at all.
                "evidenceType": (evidence_type_for(spec) if decided
                                 else EVIDENCE_JUDGE_UNAVAILABLE),
            })
    decided_all = [b for b in battles if b["winner"] is not None]
    tally = {
        "A": sum(1 for b in decided_all if b["winner"] == "A"),
        "B": sum(1 for b in decided_all if b["winner"] == "B"),
        "tie": sum(1 for b in decided_all if b["winner"] == "tie"),
        "undecided": len(battles) - len(decided_all),
        "decided": len(decided_all),
        "total": len(battles),
    }
    return {"battles": battles, "byEvaluator": by_eval, "tally": tally,
            "caseCount": len(pairs), "judgeModel": JUDGE_MODEL_ID}

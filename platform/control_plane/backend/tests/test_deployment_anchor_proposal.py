"""A SCORE MUST NEVER AUTHORISE A WRITE.

WHY THIS EXISTS. `scripts/propose_deployment_anchors.py` proposes a deployment -> use-case
mapping for human approval. Measured 2026-11-30: **0 of 63 deployments match any of the 14 use
cases** - not ambiguous, zero. They are different catalogs. So the tool's job is to rank
candidates for a human, and its DANGER is that a ranking looks like an answer.

A wrong anchor is worse than the gap it closes. The gap is visible; a false governance join
looks exactly like a correct one, and every downstream surface then reports a deployment as
evidence for a use case it has nothing to do with.

THE DESIGN THESE TESTS DEFEND IS THE SEPARATION OF TWO FUNCTIONS:

  `strict_anchor_decision`  governs WRITES. Exactly one EXACT name match, or SKIP.
  `rank_candidates`         governs SUGGESTIONS. Lenient, never actionable.

Most of this file exists to prove the second cannot leak into the first. A scorer good enough
to rank candidates is nowhere near good enough to authorise a write, and the cheap mistake is
to let a high score become an anchor.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "propose_deployment_anchors.py"
_spec = importlib.util.spec_from_file_location("propose_deployment_anchors", _SCRIPT)
assert _spec and _spec.loader, f"could not load {_SCRIPT}"
prop = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(prop)

UCS = [
    ("uc-bond", "Bond Trading"),
    ("uc-ins", "Insurance Underwriting"),
    ("uc-risk", "Risk Assessment"),
    ("uc-pay", "Micro Payments"),
]


# ═════════════════ the strict rule that governs writes ═════════════════


def test_exactly_one_exact_match_authorises_an_anchor():
    d, uc, why = prop.strict_anchor_decision("prod-bond-trading-v2", UCS)
    assert d == "ANCHOR"
    assert uc == "uc-bond"
    assert "exactly one" in why


def test_zero_matches_is_a_SKIP_and_says_nothing_was_found():
    d, uc, why = prop.strict_anchor_decision("agent-safety", UCS)
    assert d == "SKIP"
    assert uc is None
    assert "no use-case name" in why


def test_TWO_IDS_SHARING_ONE_NAME_is_ambiguous_not_a_confident_anchor():
    """A LIVE DATA DEFECT, MEASURED 2026-12-01, and it is a DIFFERENT hazard from the test below.

    `ava-cp-dev-110193-prioritization` holds 14 rows under 13 distinct names: 'AI use-case
    inventory, intake, and risk tiering' exists as BOTH `uc-40d7564253` and `uc-73db50680b`.
    (The code-default registry, 10 rows, is clean.)

    WHY THIS NEEDS ITS OWN TEST. Ordinary ambiguity is two DIFFERENT names matching one
    deployment, which the test below covers. Here the matched string is IDENTICAL, so any
    dedupe-by-name - an entirely reasonable-looking optimisation, and the obvious way to
    "clean up" a duplicate - would collapse two rows into one hit and return a confident
    ANCHOR against an ARBITRARY one of the two ids.

    That is a false governance join that looks exactly like a correct one, which is the one
    outcome the anchoring rule exists to prevent. The current implementation iterates ROWS
    rather than names, so it is already safe; this pins that it stays safe, because nothing
    else would notice the change and the data defect it guards against is live right now.
    """
    same_name = "AI use-case inventory, intake, and risk tiering"
    ucs = [("uc-40d7564253", same_name), ("uc-73db50680b", same_name)]
    deployment = "ai-use-case-inventory-intake-and-risk-tiering-service"

    d, uc, why = prop.strict_anchor_decision(deployment, ucs)
    assert d == "SKIP", (
        "two use-case ids sharing one name produced a decision other than SKIP; an ANCHOR "
        "here writes a join to an arbitrary one of two ids"
    )
    assert uc is None, f"an id was selected from a duplicated name: {uc!r}"
    assert "AMBIGUOUS" in why
    assert "2" in why, "the reason must say HOW MANY matched, or a duplicate reads as a near-miss"

    # ...and the single-row control: the SAME name with ONE id must still anchor, or this
    # test would pass against an implementation that refuses everything.
    d1, uc1, _w1 = prop.strict_anchor_decision(deployment, [("uc-40d7564253", same_name)])
    assert (d1, uc1) == ("ANCHOR", "uc-40d7564253")


def test_two_matches_is_a_SKIP_whose_reason_is_DISTINGUISHABLE_from_zero():
    """THE TWO SKIPS MUST NOT BE MERGED. "I found nothing" needs a human to invent a mapping;
    "I found several" needs a human to choose between known ones. Same decision, opposite
    next action, so a single reason string would send somebody the wrong way."""
    ucs = UCS + [("uc-dup", "Bond")]
    d, uc, why = prop.strict_anchor_decision("bond-trading-and-bond-desk", ucs)
    assert d == "SKIP"
    assert uc is None
    assert "AMBIGUOUS" in why
    assert "2" in why
    # And the zero-match reason must NOT claim ambiguity.
    _d0, _u0, why0 = prop.strict_anchor_decision("agent-safety", UCS)
    assert "AMBIGUOUS" not in why0


@pytest.mark.parametrize(
    "dep",
    [
        "life-insurance-agent",          # shares `insurance`, is NOT `Insurance Underwriting`
        "foundry-credit_risk",           # shares `risk`, is NOT `Risk Assessment`
        "app-factory-portfolio_intelligence",
        "agent-safety",
        "payments-gateway",              # shares `payments`, is NOT `Micro Payments`
    ],
)
def test_a_PARTIAL_name_overlap_never_authorises_an_anchor(dep: str):
    """THE LOAD-BEARING TEST. Every one of these is a real deployment name from the live
    account, and every one is a plausible-looking relationship that must NOT be written.

    `life-insurance-agent` and `Insurance Underwriting` are conceptually related and share no
    full name. If a partial overlap could anchor, this tool would have written five false
    governance joins on its first run.
    """
    d, uc, _why = prop.strict_anchor_decision(dep, UCS)
    assert d == "SKIP", f"{dep!r} was authorised for an anchor on a partial overlap"
    assert uc is None


def test_the_strict_decision_ignores_the_score_entirely():
    """A SCORE CANNOT LEAK INTO A WRITE, asserted by signature rather than by behaviour.

    `strict_anchor_decision` takes no weights and no score, so there is no path by which a
    ranking influences it. A later refactor that threaded weights in would fail here, which is
    the point - the separation is the safety property, not an implementation detail.
    """
    import inspect

    params = list(inspect.signature(prop.strict_anchor_decision).parameters)
    assert params == ["dep_name", "use_cases"], (
        f"strict_anchor_decision now takes {params} - if a score or weights reached it, a "
        f"ranking could authorise a write"
    )


def test_a_perfect_score_still_does_not_anchor_without_an_exact_match():
    """The two functions disagreeing is CORRECT and must stay possible.

    `trading bond` carries every token of `Bond Trading` - score 1.0 - and is not an exact
    name match, because the words are reversed. The scorer should love it; the strict rule
    must still refuse it.
    """
    w = prop.idf([n for _i, n in UCS])
    assert prop.score("trading bond", "Bond Trading", w) == pytest.approx(1.0)
    d, uc, _ = prop.strict_anchor_decision("trading bond", UCS)
    assert d == "SKIP"
    assert uc is None


# ═════════════════ the score weights RARE tokens ═════════════════


def test_a_rare_shared_token_outweighs_a_common_one():
    """THE FIXTURE MUST MAKE `risk` ACTUALLY COMMON, and the script's own self-test shipped
    with one that could not. Over three names each token appears once, so every IDF is
    identical and the assertion printed False against perfectly correct code. A fixture that
    cannot cross the branch it tests is the most common unfailable-gate shape in this repo.
    """
    corpus = [
        "Risk Assessment", "Model risk tiering", "Third-party risk review",
        "Operational risk register", "Insurance Underwriting",
    ]
    w = prop.idf(corpus)
    assert w["underwriting"] > w["risk"] * 3, (
        f"underwriting {w['underwriting']:.2f} is not meaningfully rarer than risk "
        f"{w['risk']:.2f}, so the ranking is a flat overlap count"
    )


def test_a_token_in_every_name_contributes_nothing():
    """`log(N/N) == 0`. A universal token is not evidence, and must not add score."""
    w = prop.idf(["risk alpha", "risk beta", "risk gamma"])
    assert w["risk"] == pytest.approx(0.0)
    assert prop.score("risk delta", "risk alpha", w) == pytest.approx(0.0), (
        "a deployment sharing only a universal token scored above zero"
    )


def test_the_score_is_normalised_by_the_USE_CASE_not_the_deployment():
    """Deployment names carry prefixes (`app-factory-`, `foundry-`) that inflate their token
    count. Normalising by the deployment would penalise every deployment for its own naming
    convention, so a verbose name could never score well however exact its overlap."""
    w = prop.idf([n for _i, n in UCS])
    bare = prop.score("bond trading", "Bond Trading", w)
    prefixed = prop.score("app-factory-foundry-prod-bond-trading-v2", "Bond Trading", w)
    assert bare == pytest.approx(prefixed), (
        "a prefixed deployment name scored differently from a bare one, so the score is "
        "measuring the deployment's verbosity rather than the overlap"
    )


def test_stopwords_cannot_create_a_spurious_overlap():
    """`agent` and `factory` appear in most deployment names and in no use case's meaning."""
    w = prop.idf([n for _i, n in UCS])
    assert prop.score("agent-factory-app-service", "Bond Trading", w) == pytest.approx(0.0)
    assert "agent" not in prop.tokens("agent-safety")


# ═════════════════ the candidate list stays readable ═════════════════


def test_candidates_below_the_floor_are_dropped_rather_than_listed_with_a_tiny_score():
    """A list that includes everything is a list nobody reads, and a near-zero score printed
    beside a real one implies the real one is also weak."""
    w = prop.idf([n for _i, n in UCS])
    ranked = prop.rank_candidates("agent-safety", UCS, w)
    assert ranked == []


def test_candidates_are_ranked_best_first_and_capped():
    """THE FIXTURE MUST MAKE ALPHABETICAL ORDER DISAGREE WITH SCORE ORDER, and the first
    version did not - which is why a mutation replacing the score sort with a NAME sort
    SURVIVED. With `bond-trading-insurance-risk-payments` the alphabetically-first candidate
    (`Bond Trading`, 1.0) also happened to be the highest-scoring, so sorting by name produced
    an order that still satisfied "best first" and the assertion could not tell the two apart.

    Here the best candidate (`Risk Assessment`, both tokens, 1.0) sorts alphabetically LAST of
    the two, so a name sort puts `Bond Trading` (0.5, one token) in front and the assertion
    goes red. A ranking that is not ranked is a list whose first row a human will trust.
    """
    w = prop.idf([n for _i, n in UCS])
    ranked = prop.rank_candidates("risk-assessment-bond", UCS, w, limit=2)
    assert len(ranked) == 2
    # Asserted as the IDENTITY of the top row, not just the ordering of two numbers: a score
    # comparison alone passes whenever the two happen to be equal.
    assert ranked[0][1] == "Risk Assessment", f"top candidate was {ranked[0][1]!r}"
    assert ranked[1][1] == "Bond Trading"
    assert ranked[0][2] > ranked[1][2], "candidates are not sorted best-first"


def test_a_candidate_carries_the_EVIDENCE_for_itself():
    """A score with no shared tokens beside it is unreviewable: the human cannot tell whether
    0.5 came from a meaningful word or a coincidence."""
    w = prop.idf([n for _i, n in UCS])
    ranked = prop.rank_candidates("life-insurance-agent", UCS, w)
    assert ranked, "the real life-insurance-agent case produced no candidate at all"
    uc_id, name, s, shared = ranked[0]
    assert name == "Insurance Underwriting"
    assert shared == ["insurance"], f"evidence tokens were {shared}"
    assert 0 < s < 1, "a partial overlap scored as a perfect match"

"""Propose a deployment -> use-case mapping FOR HUMAN APPROVAL. Never writes.

    python scripts/propose_deployment_anchors.py            # live read, emit the proposal
    python scripts/propose_deployment_anchors.py --self-test # matcher only, no AWS needed

WHY THIS PROPOSES INSTEAD OF ANCHORING. Measured 2026-11-30 against the live demo account:
**0 of 63 deployments match any of the 14 use cases** - not ambiguous, ZERO. They are a
different catalog. Deployments are app-factory and foundry templates
(`app-factory-portfolio_intelligence`, `foundry-credit_risk`, `agent-safety`,
`life-insurance-agent`); use cases are FSI business use cases (`Bond Trading`,
`Equity Forecasting`, `Insurance Underwriting`, `Risk Assessment`). `life-insurance-agent` and
`Insurance Underwriting` are conceptually related and share no string.

So there is nothing here an exact matcher can safely anchor, and **a wrong anchor is worse
than the gap it closes**: a false governance join looks exactly like a correct one, and every
downstream surface will then report a deployment as evidence for a use case it has nothing to
do with. The gap is visible; a bad join is not.

## TWO FUNCTIONS, DELIBERATELY NOT ONE

`strict_anchor_decision` governs WRITES. It is the standing safety rule in code: exactly one
EXACT name match, or skip. Zero matches and two matches both return SKIP, with different
reasons, because "nothing to join" and "ambiguous" need different human responses.

`rank_candidates` governs SUGGESTIONS. It is lenient on purpose and its output is never
actionable without a human. Collapsing the two would be the whole defect - a scorer good
enough to rank candidates is nowhere near good enough to authorise a write.

## THE SCORE WEIGHTS RARE TOKENS, which is what makes the proposal readable rather than noise

A shared token's worth depends on how many use-case names carry it. `risk` appears in several,
so sharing it is near-worthless evidence; `underwriting` appears in one, so sharing it is
strong. A flat overlap count ranks every `*-risk` deployment against `Risk Assessment` at the
top and buries the one real relationship. This is inverse document frequency over a 14-name
corpus - crude, and stated as crude, but it is the difference between a list somebody reads
and a list somebody skims.
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

_BACKEND = Path(__file__).resolve().parents[1]
_REPO = Path(__file__).resolve().parents[4]
if not (_REPO / ".git").exists():  # pragma: no cover - a guard, not a feature
    raise SystemExit(f"refusing to run: {_REPO} is not the repo root (no .git)")

PROPOSAL = _REPO / ".claude" / "deployment-anchor-proposal.md"
REGION = "us-east-1"

#: Tokens that carry no discriminating power at all in this estate. Stripped BEFORE scoring so
#: they cannot contribute a spurious overlap. Kept deliberately short: a long stop-list starts
#: encoding the answer, and the IDF weighting already handles merely-common words.
STOPWORDS = frozenset({
    "agent", "agents", "app", "factory", "foundry", "ava", "aws", "demo", "dev", "test",
    "service", "svc", "api", "v1", "v2", "the", "and", "for", "of", "a", "an",
})


def tokens(name: Optional[str]) -> frozenset:
    """Lowercase alphanumeric tokens, stopwords removed, 1-char tokens dropped."""
    raw = re.split(r"[^a-z0-9]+", (name or "").lower())
    return frozenset(t for t in raw if len(t) > 1 and t not in STOPWORDS)


def idf(corpus: Sequence[Optional[str]]) -> Dict[str, float]:
    """Inverse document frequency per token over the use-case names.

    `log(N / df)` with no smoothing beyond the guard below: a token in every name scores 0 and
    contributes nothing, which is exactly right. A token in one name of fourteen scores
    log(14) ~ 2.64.
    """
    n = len(corpus)
    if n == 0:
        return {}
    df: Dict[str, int] = {}
    for name in corpus:
        for t in tokens(name):
            df[t] = df.get(t, 0) + 1
    return {t: math.log(n / c) for t, c in df.items() if c > 0}


def score(dep_name: Optional[str], uc_name: Optional[str], weights: Dict[str, float]) -> float:
    """Summed IDF of the shared tokens, normalised by the use-case name's own total IDF.

    NORMALISED BY THE USE CASE, not by the deployment: deployment names carry prefixes
    (`app-factory-`, `foundry-`) that inflate their token count and would otherwise penalise
    every deployment for its own naming convention. The question being scored is "how much of
    this USE CASE's distinguishing vocabulary does the deployment carry".
    """
    ut = tokens(uc_name)
    if not ut:
        return 0.0
    total = sum(weights.get(t, 0.0) for t in ut)
    if total <= 0:
        return 0.0
    shared = tokens(dep_name) & ut
    return sum(weights.get(t, 0.0) for t in shared) / total


def strict_anchor_decision(dep_name: Optional[str], use_cases: Sequence[Tuple[str, str]]):
    """(decision, use_case_id_or_None, reason). THE RULE THAT GOVERNS WRITES.

    `use_cases` is a sequence of (use_case_id, name).

    EXACT means the use case's full normalised name appears inside the deployment's normalised
    name. Nothing softer, because this decision authorises a write:

      ANCHOR  exactly one exact match -> safe to write
      SKIP    zero matches            -> nothing to join; needs a human mapping, not a guess
      SKIP    two or more             -> AMBIGUOUS, and the reason says so separately, because
                                         "I found nothing" and "I found several" call for
                                         different human responses and must never be merged
    """
    dn = re.sub(r"[^a-z0-9]+", " ", (dep_name or "").lower()).strip()
    hits = []
    for uc_id, uc_name in use_cases:
        un = re.sub(r"[^a-z0-9]+", " ", (uc_name or "").lower()).strip()
        if un and un in dn:
            hits.append((uc_id, uc_name))
    if len(hits) == 1:
        return ("ANCHOR", hits[0][0], f"exactly one exact name match: {hits[0][1]!r}")
    if not hits:
        return ("SKIP", None, "no use-case name appears in this deployment's name")
    names = ", ".join(repr(n) for _i, n in hits)
    return ("SKIP", None, f"AMBIGUOUS: {len(hits)} use-case names match ({names})")


def rank_candidates(
    dep_name: Optional[str],
    use_cases: Sequence[Tuple[str, str]],
    weights: Dict[str, float],
    limit: int = 3,
    floor: float = 0.15,
) -> List[Tuple[str, str, float, List[str]]]:
    """(use_case_id, name, score, shared_tokens) ranked. SUGGESTIONS ONLY, never actionable.

    Anything at or below `floor` is dropped rather than listed with a tiny number: a candidate
    list that includes everything is a list nobody reads, and a near-zero score beside a real
    one implies the real one is also weak.
    """
    out = []
    for uc_id, uc_name in use_cases:
        s = score(dep_name, uc_name, weights)
        if s > floor:
            shared = sorted(tokens(dep_name) & tokens(uc_name))
            out.append((uc_id, uc_name, round(s, 3), shared))
    out.sort(key=lambda r: (-r[2], r[1]))
    return out[:limit]


# ───────────────────────────── the live read, which never writes ─────────────────────────────


def _fetch() -> Tuple[List[Dict[str, Any]], List[Tuple[str, str]]]:
    import boto3

    sess = boto3.Session(profile_name=os.environ.get("AWS_PROFILE", "ava-demo"), region_name=REGION)
    ddb = sess.client("dynamodb")

    def scan_all(table: str, **kw) -> List[dict]:
        items: List[dict] = []
        start = None
        while True:
            if start:
                kw["ExclusiveStartKey"] = start
            r = ddb.scan(TableName=table, **kw)
            items.extend(r.get("Items", []))
            start = r.get("LastEvaluatedKey")
            if not start:
                return items

    deps = scan_all(
        "ava-cp-dev-110193-deployments",
        ProjectionExpression="deployment_id,deployment_name,template_id,scope_use_case_id",
    )
    ucs_raw = scan_all(
        "ava-cp-dev-110193-prioritization",
        ProjectionExpression="use_case_id,#nm",
        ExpressionAttributeNames={"#nm": "name"},
    )
    ucs = [
        (i["use_case_id"]["S"], i.get("name", {}).get("S") or "")
        for i in ucs_raw
        if i.get("use_case_id", {}).get("S")
    ]
    return deps, ucs


def main() -> int:
    if "--self-test" in sys.argv:
        return _self_test()

    deps, ucs = _fetch()
    weights = idf([n for _i, n in ucs])
    print(f"=== {len(deps)} deployments x {len(ucs)} use cases (READ-ONLY) ===")

    anchorable, ambiguous, candidates, nothing, already = [], [], [], [], []
    for d in deps:
        name = d.get("deployment_name", {}).get("S") or d.get("template_id", {}).get("S")
        did = d.get("deployment_id", {}).get("S") or "?"
        if d.get("scope_use_case_id", {}).get("S"):
            already.append((did, name))
            continue
        decision, uc_id, reason = strict_anchor_decision(name, ucs)
        if decision == "ANCHOR":
            anchorable.append((did, name, uc_id, reason))
        elif "AMBIGUOUS" in reason:
            ambiguous.append((did, name, reason))
        else:
            ranked = rank_candidates(name, ucs, weights)
            (candidates if ranked else nothing).append((did, name, ranked))

    L = ["# Deployment -> use-case anchor proposal", ""]
    L.append("**NOTHING HERE HAS BEEN WRITTEN.** This file is a proposal for human approval.")
    L.append("")
    L.append(f"- already anchored: **{len(already)}**")
    L.append(f"- safe to anchor automatically (exactly one EXACT name match): **{len(anchorable)}**")
    L.append(f"- AMBIGUOUS (two or more exact matches - must not be guessed): **{len(ambiguous)}**")
    L.append(f"- have ranked candidates needing a human decision: **{len(candidates)}**")
    L.append(f"- no candidate at all: **{len(nothing)}**")
    L.append("")
    L.append("## Why this is a proposal and not a migration")
    L.append("")
    L.append("Deployments and use cases are **different catalogs**. The score below weights")
    L.append("RARE shared tokens (inverse document frequency over the use-case names), because")
    L.append("a shared `risk` is near-worthless evidence while a shared `underwriting` is")
    L.append("strong. It is a reading aid. **A score is not a match**, and a wrong anchor is a")
    L.append("false governance join that looks exactly like a correct one.")
    L.append("")
    if anchorable:
        L.append("## Safe to anchor automatically")
        L.append("")
        L.append("| deployment | name | use case | why |")
        L.append("|---|---|---|---|")
        for did, nm, uc, why in anchorable:
            L.append(f"| `{did}` | {nm} | `{uc}` | {why} |")
        L.append("")
    if ambiguous:
        L.append("## AMBIGUOUS - refused rather than guessed")
        L.append("")
        for did, nm, why in ambiguous:
            L.append(f"- `{did}` {nm}: {why}")
        L.append("")
    if candidates:
        L.append("## Needs a human decision")
        L.append("")
        L.append("| deployment | candidate use case | score | shared tokens |")
        L.append("|---|---|---|---|")
        for did, nm, ranked in candidates:
            for uc_id, uc_nm, s, shared in ranked:
                L.append(f"| {nm} | {uc_nm} (`{uc_id}`) | {s} | {', '.join(shared) or '-'} |")
        L.append("")
    if nothing:
        L.append("## No candidate at all")
        L.append("")
        L.append("These carry none of any use case's distinguishing vocabulary. They are")
        L.append("probably genuinely unrelated to the registered portfolio.")
        L.append("")
        for did, nm, _r in nothing:
            L.append(f"- {nm}")
        L.append("")
    PROPOSAL.parent.mkdir(parents=True, exist_ok=True)
    PROPOSAL.write_text("\n".join(L) + "\n", encoding="utf-8")
    print(f"  anchorable {len(anchorable)} | ambiguous {len(ambiguous)} | candidates {len(candidates)} | none {len(nothing)} | already {len(already)}")
    print(f"  proposal -> {PROPOSAL}")
    print("  NOTHING WAS WRITTEN to any table.")
    return 0


def _self_test() -> int:
    """Exercise the matcher with no AWS, so the rule is checkable without a credential."""
    ucs = [("uc-1", "Bond Trading"), ("uc-2", "Insurance Underwriting"), ("uc-3", "Risk Assessment")]
    checks = [
        ("exact one", strict_anchor_decision("prod-bond-trading-v2", ucs)[0], "ANCHOR"),
        ("exact none", strict_anchor_decision("agent-safety", ucs)[0], "SKIP"),
    ]
    ok = True
    for label, got, want in checks:
        print(f"  {label:12} got {got!r} want {want!r} {'OK' if got == want else 'FAIL'}")
        ok = ok and got == want

    # A SEPARATE CORPUS FOR THE IDF CHECK, because the three names above CANNOT demonstrate it.
    # The first version asserted idf('underwriting') > idf('risk') against that corpus and
    # printed False - correctly, because in three names each token appears exactly once, so
    # their IDF is identical. The fixture could not cross the branch it claimed to test, which
    # is the defect CLAUDE.md records as the most common way a gate ships unfailable here.
    # `risk` has to actually BE common for "rare beats common" to mean anything.
    common_risk = [
        "Risk Assessment", "Model risk tiering", "Third-party risk review",
        "Operational risk register", "Insurance Underwriting",
    ]
    w = idf(common_risk)
    rare, common = w.get("underwriting", 0.0), w.get("risk", 0.0)
    good = rare > common
    print(f"  idf('underwriting')={rare:.2f} > idf('risk')={common:.2f} over a corpus where "
          f"risk IS common: {good}")
    return 0 if (ok and good) else 1


if __name__ == "__main__":
    sys.exit(main())

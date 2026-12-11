"""THE ART. 73 DEADLINES IN THE SHIPPED CATALOG, PINNED FROM THIS SIDE OF THE STACK.

WHY THIS EXISTS, AND WHY IT DUPLICATES A FRONTEND GATE ON PURPOSE
-----------------------------------------------------------------
Until 2026-11-30 the catalog's ``Art.73`` control published:

    "provider reports within 15 days general / 2 days death or serious harm /
     immediate for critical infrastructure"

Three errors in one parenthesis, every digit of which appears in the Article, which is
what let it survive review:

1. **Death is Art. 73(4) at TEN days, not two.**
2. **Critical infrastructure is Art. 73(3) at TWO days, not "immediate".** "Immediately"
   is a parallel duty appearing in all three operative paragraphs -- it is never the
   outer limit of any of them, so pinning it to one limb misdescribes the structure as
   well as the number.
3. **"death or serious harm" bundles two limbs the Article separates.** Art. 73(4) covers
   the death of a person ONLY. Serious harm to a person's health is an Art. 3(49)(a)
   consequence reported on the general Art. 73(2) 15-day limb -- so the old text moved
   serious-harm cases onto a deadline 13 days shorter than the one that governs them.

The verified reading, with the operative quotes, lives in
``frontend/src/components/govern/euAiActArticle73.ts``, checked against the consolidated
text of Regulation (EU) 2024/1689 (CELLAR ``32024R1689``). This file does NOT restate the
Article -- it asserts that what the catalog SHIPS agrees with it.

**The duplication with ``frontend/src/tests/test_eu_ai_act_article_73.test.ts`` is the
point.** That gate reads this JSON across the stack boundary, which is the right place
for the misstatement REGISTER to be verified but leaves a backend data file whose only
Art.73-specific gate lives in another stack's test runner. CLAUDE.md's briefing contract
earns this: a false Art.73-adjacent claim previously reached six rendered strings and six
code comments because each correction landed in one artefact. A statutory deadline a
customer may act on is worth a gate on each side.

WHAT THIS DOES NOT COVER, stated so it is not oversold
-------------------------------------------------------
The catalog is a GENERATED artifact derived from the frontend catalog source. Equality of
the two is enforced byte-for-byte by ``test_compliance_catalog_drift.test.ts`` (verified
2026-11-30 to go red on a one-sided edit to EITHER file). So this gate pins the TEXT, not
the derivation; a change here that is not mirrored in the source fails over there, not
here.
"""

from __future__ import annotations

import json
from typing import Any, Iterator

from core import compliance_catalog

#: The swapped text, pinned verbatim so it cannot be reintroduced by a copy-paste from an
#: older branch or a doc. Checked against the WHOLE artifact rather than just the Art.73
#: control, because a reintroduction into some other framework's control would be the same
#: defect in a place this test was not looking.
SWAPPED = (
    "within 15 days general / 2 days death or serious harm / "
    "immediate for critical infrastructure"
)

#: Each limb as (duration, trigger, paragraph), asserted as ONE string per limb.
#:
#: THE PAIRING IS THE PROPERTY, NOT THE DIGITS. "10 days" on its own is satisfied by any
#: text containing it, including text that attaches it to the wrong limb -- which is
#: precisely the defect being fixed. Requiring the duration, the limb and the paragraph
#: number adjacent means the only way to pass is to get all three right together.
CORRECT_LIMBS = (
    "15 days general Art. 73(2)",
    "10 days death Art. 73(4)",
    "2 days critical infrastructure or widespread infringement Art. 73(3)",
)


def _load() -> dict[str, Any]:
    return json.loads(compliance_catalog.CATALOG_PATH.read_text(encoding="utf-8"))


def _walk(node: Any) -> Iterator[dict[str, Any]]:
    """Every dict anywhere in the artifact.

    A RECURSIVE WALK RATHER THAN A FIXED PATH. The control sits several levels down inside
    a framework's section list, and hard-coding that path makes this gate fail for a
    reason that has nothing to do with Article 73 the first time the schema nests
    differently. The walk finds the control wherever it lives.
    """
    if isinstance(node, dict):
        yield node
        for value in node.values():
            yield from _walk(value)
    elif isinstance(node, list):
        for item in node:
            yield from _walk(item)


def _art_73_controls() -> list[dict[str, Any]]:
    return [d for d in _walk(_load()) if d.get("id") == "Art.73"]


def test_the_artifact_contains_exactly_one_article_73_control() -> None:
    """Guards every assertion below from passing vacuously.

    If the id were renamed or the control dropped, a test that iterates the matches would
    iterate an EMPTY list and report green -- the shape of unfailable gate this repo has
    found repeatedly. Asserting the count first makes absence a failure.
    """
    controls = _art_73_controls()
    assert len(controls) == 1, (
        f"expected exactly one Art.73 control in the shipped catalog, found "
        f"{len(controls)}; every assertion in this file iterates that list"
    )
    assert controls[0].get("section") == "Article 73"


def test_the_article_73_label_states_all_three_limbs_correctly() -> None:
    label = _art_73_controls()[0]["label"]
    for limb in CORRECT_LIMBS:
        assert limb in label, (
            f"the shipped Art.73 control does not state {limb!r}. Its label is:\n"
            f"  {label}\n"
            f"The verified reading is in frontend/src/components/govern/euAiActArticle73.ts."
        )


def test_the_label_states_immediacy_as_a_duty_parallel_to_every_limb() -> None:
    """"Immediately" is in all three operative paragraphs, so it must distribute.

    The old text spent it on one limb ("immediate for critical infrastructure"), which
    both overstated that limb's urgency relative to its real two-day outer limit and
    implied the other two limbs carry no immediacy duty at all. Both halves are wrong.
    """
    label = _art_73_controls()[0]["label"]
    assert "immediately, and no later than" in label, (
        "the Art.73 label must present immediacy as a duty that runs alongside every "
        f"limb's outer limit, not as one limb's deadline. Label:\n  {label}"
    )


def test_the_swapped_limb_misstatement_is_absent_from_the_WHOLE_artifact() -> None:
    """Scoped to the entire file, not to the Art.73 control.

    The same sentence reintroduced under another framework's Article 73 equivalent is the
    identical defect, and a gate pointed only at this control id would not see it.
    """
    raw = compliance_catalog.CATALOG_PATH.read_text(encoding="utf-8")
    assert SWAPPED not in raw, (
        "the swapped-limb Art.73 misstatement is back in the shipped catalog. Death is "
        "Art. 73(4) at TEN days; critical infrastructure is Art. 73(3) at TWO days; "
        "serious harm to health is on the general 15-day limb, not with death."
    )


def test_two_days_is_never_attached_to_death_anywhere_in_the_artifact() -> None:
    """The narrowest statement of the actual error, independent of the exact old wording.

    The test above pins one verbatim sentence, so a REWORDED reintroduction ("2 days for
    death", "death: 2 days") would slip past it. This asserts the wrong PAIRING instead
    of the wrong sentence, which is the durable form -- the sentence was an accident of
    how it was first written; the pairing is the defect.
    """
    raw = compliance_catalog.CATALOG_PATH.read_text(encoding="utf-8").lower()
    for bad in ("2 days death", "2 days for death", "death or serious harm / immediate",
                "two days death", "death: 2 days", "death (2 days)"):
        assert bad not in raw, (
            f"{bad!r} appears in the shipped catalog. Death is Art. 73(4) at TEN days; "
            f"the two-day period is Art. 73(3), for critical infrastructure and "
            f"widespread infringement."
        )

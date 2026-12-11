"""The figures in the promotion policy's own prose must match the policy's own data.

WHY THIS FILE EXISTS, AND WHY IT IS NARROW. On 2026-12-02 four sites asserted "4 of 31
requirements have no signal", and all four were wrong: the count had fallen to 2 because
REQ-07 and REQ-09 were wired. The figure existed to argue AGAINST enforcing - "gating on a
verdict that can never be met would make those gates impassable" - so **the fix invalidated
its own justification** and nothing re-read it. The worst site was the `reason` field on the
shipped `StageOverride`, a field whose entire purpose is to be authoritative.

A GENERIC PROSE SCANNER WAS TRIED FIRST AND IS THE WRONG TOOL. A regex for "N of M" over 722
files produced 5 hits and **all 5 were false positives**: "6 of 6 requirements" (Submitted's
own gate), "3 of 3 stages" (a different population), "6 of 7 stages" (the MODEL module's
seven-stage loop), and two more. A figure can be perfectly correct about a population the
regex cannot see, so **"N of M" is not a checkable claim unless the population is named**.
That is why this gate is scoped to ONE file and to figures whose population is unambiguous
there, rather than being a module-wide sweep that cries wolf.

WHAT IT PINS. Every `N of M requirements` pair in the policy module must be either the
no-signal count over the whole requirement set, or a per-gate count over that gate's own
size. Anything else is a figure nobody can source. The REQ ids named in the prose must also
be exactly the derived no-signal set - a correct count naming the wrong requirements would
send a reader to the wrong place.
"""

from __future__ import annotations

import re
from pathlib import Path

from models.govern_use_case_gates import GATE_REQUIREMENTS, SIGNAL_NONE
from models.govern_use_case_promotion_policy import STAGE_OVERRIDES

POLICY = Path(__file__).resolve().parents[1] / "src" / "models" / "govern_use_case_promotion_policy.py"

_ALL = [spec for gate in GATE_REQUIREMENTS.values() for spec in gate.requirements]
_TOTAL = len(_ALL)
_NO_SIGNAL = sorted(spec.id for spec in _ALL if spec.signal is SIGNAL_NONE)
_PER_GATE = {stage.value: len(gate.requirements) for stage, gate in GATE_REQUIREMENTS.items()}


def _source() -> str:
    """Binary read, decoded explicitly - the harness rule applied to a source gate too."""
    return POLICY.read_bytes().decode("utf-8")


def test_every_N_of_M_requirements_figure_is_sourceable():
    """Each pair must be the no-signal count, or one gate's own size. Nothing else."""
    src = _source()
    pairs = [(int(a), int(b)) for a, b in re.findall(r"(\d+) of (?:the )?(\d+) requirements", src)]
    assert pairs, "no figure found at all - the regex stopped matching, so this gate is blind"

    legal = {(len(_NO_SIGNAL), _TOTAL)} | {(n, n) for n in _PER_GATE.values()}
    for num, den in pairs:
        assert (num, den) in legal, (
            f"'{num} of {den} requirements' is not sourceable. The requirement set holds "
            f"{_TOTAL}, of which {len(_NO_SIGNAL)} have no signal ({', '.join(_NO_SIGNAL)}); "
            f"per-gate sizes are {_PER_GATE}. If a requirement was just wired, this figure "
            "is the stale justification for not enforcing - see this file's docstring."
        )


def test_the_prose_names_the_RIGHT_no_signal_requirements():
    """A correct count naming the wrong ids sends a reader to the wrong place.

    FOUND BY MUTATION, AND THE FIRST VERSION OF THIS TEST WAS TOO WEAK TO CATCH IT. It asked
    only whether each derived id appears SOMEWHERE in the file, so rewriting the no-signal
    parenthetical from `(REQ-15 and REQ-31)` to `(REQ-15 and REQ-32)` SURVIVED: REQ-31 is
    mentioned in other comments, and nothing checked the converse - that the prose does not
    name an id which is NOT in the set. A membership check over a whole file is close to
    unfailable, which is this repo's most repeated gate defect.

    THE POPULATION IS NOW THE PARENTHETICALS THEMSELVES, and that is verifiable rather than
    assumed: measured 2026-12-02, the file holds exactly TWO parentheticals containing only
    REQ ids and separators, and both name the no-signal set. The other ids in the file
    (REQ-07, REQ-09, REQ-28) appear in ordinary prose and never in that form, so matching
    this shape cannot pick up an unrelated claim.
    """
    # Whitespace collapsed first: the parenthetical wraps across a line with a continuation
    # indent, so a newline-sensitive pattern would silently match neither occurrence - and a
    # pattern that matches nothing is free to delete.
    flat = re.sub(r"\s+", " ", _source())
    lists = re.findall(r"\((REQ-\d\d(?: *(?:,|and) *REQ-\d\d)*)\)", flat)
    assert lists, (
        "no REQ-id parenthetical was found, so this gate is blind. If the prose was reworded, "
        "re-anchor it rather than deleting the assertion."
    )
    for raw in lists:
        named = sorted(re.findall(r"REQ-\d\d", raw))
        assert named == _NO_SIGNAL, (
            f"the prose names {named} as the permanently-unmeasurable requirements; measured "
            f"{_NO_SIGNAL}. A correct COUNT naming the wrong ids is worse than a wrong count, "
            "because it sends a reader to requirements that are in fact measurable."
        )


def test_the_gate_source_stage_count_in_prose_matches_the_table():
    """"2 of the 8 gate-source stages" - both halves derived, not typed."""
    src = _source()
    hits = re.findall(r"(\d+) of the (\d+) gate-source stages", src)
    assert hits, "the gate-source-stage figure vanished from the prose"
    stages_with_no_signal = len({
        stage for stage, gate in GATE_REQUIREMENTS.items()
        for spec in gate.requirements if spec.signal is SIGNAL_NONE
    })
    for num, den in hits:
        assert int(den) == len(GATE_REQUIREMENTS), (
            f"prose says {den} gate-source stages; the table holds {len(GATE_REQUIREMENTS)}"
        )
        assert int(num) == stages_with_no_signal, (
            f"prose says {num} stages carry a no-signal requirement; measured "
            f"{stages_with_no_signal}"
        )


def test_the_shipped_override_REASON_carries_no_stale_figure():
    """THE WORST SITE OF THE FOUR, because the field is meant to be authoritative.

    `reason` is published to an operator by `GET /stages`. A stale figure there is not a
    comment nobody reads - it is the recorded justification for a gate that refuses.
    """
    for stage, override in STAGE_OVERRIDES.items():
        pairs = [
            (int(a), int(b))
            for a, b in re.findall(r"(\d+) of (?:the )?(\d+) requirements", override.reason)
        ]
        legal = {(len(_NO_SIGNAL), _TOTAL)} | {(n, n) for n in _PER_GATE.values()}
        for num, den in pairs:
            assert (num, den) in legal, (
                f"{stage.value}'s override reason cites '{num} of {den} requirements', which "
                f"is not sourceable ({_TOTAL} total, {len(_NO_SIGNAL)} no-signal, per-gate "
                f"{_PER_GATE}). This field is published to operators."
            )
        # And the gate's OWN size, if cited, must be that gate's real size.
        own = _PER_GATE.get(stage.value)
        for num, den in pairs:
            if (num, den) != (len(_NO_SIGNAL), _TOTAL):
                assert den == own, (
                    f"{stage.value}'s reason cites a per-gate size of {den}; that gate holds "
                    f"{own} requirements"
                )

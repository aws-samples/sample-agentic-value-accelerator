"""`unrecognized` must never be derivable from `total_callers`.

THE DEFECT THIS CLOSES RENDERED A COUNT AS A FINDING. `_fetch_ai_callers` set
`recognized=False` on every caller and published `unrecognized=len(callers)`, so the field
was **arithmetically identical to `total_callers` on every possible response** - and the
command centre rendered it as a 2xl AMBER figure labelled "unrecognized AI callers". A reader
saw an anomaly where there was only a count with a frightening label, and no input could ever
have produced a smaller number.

WHAT MADE IT SURVIVE IS THE INTERESTING PART, and it is a documentation failure rather than a
coding one. The service's docstring explained the hardcoded `False` as a deliberate division
of labour: "the caller (frontend) marks identities that match a governed agent, since the
registry lives on that side." That reads as a design, so a reviewer moves on. Measured
2026-12-01: **no frontend code assigns `recognized` anywhere.** Two sites read it; the only
assignments are in the data-lineage hook, on a different field that happens to share the
name. The hand-off was never built, and the comment describing it kept anybody from noticing.

THE FIX IS `None`, AND THE OPPOSITE FIX WOULD HAVE BEEN WORSE. Publishing `0` would assert
that every caller IS recognised - equally unmeasured, and reassuring rather than alarming.
The remedy for a fabricated number is not the opposite fabrication; it is declining to
publish one. `None` is this platform's established signal for "not measured" (`unprotected`,
`total_blocked` and `pct_compliant` are all null for the same reason) and the command centre
already renders null as an em dash, so the truth needed no UI change.
"""

from __future__ import annotations

from typing import Optional

import pytest

from models.govern_trail import AiCaller, AiCallersResponse


def _callers(n: int) -> list[AiCaller]:
    return [AiCaller(identity=f"role/caller-{i}", event_count=i + 1) for i in range(n)]


# ───────────────────── the fabrication cannot come back ─────────────────────


@pytest.mark.parametrize("n", [0, 1, 8, 400])
def test_unrecognized_is_never_equal_to_total_by_construction(n: int):
    """THE DISCRIMINATING PROPERTY, and it has to be checked across a RANGE.

    A single-size fixture cannot see this defect: with one caller, `unrecognized == 1` and
    `total_callers == 1` are equal whether the value was measured or fabricated. The old bug
    was that they were equal for EVERY n, so the test has to vary n - including 0, where the
    fabricated and honest answers coincide and the parametrisation would otherwise hide it.
    """
    resp = AiCallersResponse(
        callers=_callers(n), total_callers=n, live=True, source="cloudtrail"
    )
    assert resp.total_callers == n
    assert resp.unrecognized is None, (
        "the model defaulted `unrecognized` to a number. It must default to None: no "
        "classification is performed anywhere in this platform, and a number here reads as "
        "a finding on the command centre"
    )


def test_the_model_default_is_None_rather_than_zero():
    """`0` would be the mirror-image fabrication - 'everyone is recognised'.

    Worse than the original in one respect: the old bug alarmed a reader, this one would
    reassure them. Both are unmeasured.
    """
    resp = AiCallersResponse(live=True, source="cloudtrail")
    assert resp.unrecognized is None
    assert resp.unrecognized != 0, "None and 0 are different claims; 0 asserts a measurement"


def test_a_caller_is_UNCLASSIFIED_not_unrecognised():
    """`recognized` is tri-state. `False` is a measured 'not a governed agent'.

    No code produces that measurement, so no caller may carry `False` by default. The
    difference matters on the screen: False is a finding about the identity, None is a gap in
    AVA.
    """
    c = AiCaller(identity="role/some-caller")
    assert c.recognized is None, (
        "a caller defaulted to recognized=False, which asserts it was checked against the "
        "governed registry and did not match. Nothing performs that check."
    )
    assert c.recognized is not False


def test_recognized_can_still_carry_a_real_verdict_when_one_exists():
    """The positive arms, so the tri-state is not write-only.

    Without this the fix could be 'the field is always None', which would make implementing
    recognition later require changing the model again.
    """
    assert AiCaller(identity="a", recognized=True).recognized is True
    assert AiCaller(identity="b", recognized=False).recognized is False
    assert AiCallersResponse(live=True, source="x", unrecognized=3).unrecognized == 3


# ───────────────────── the service does not reintroduce it ─────────────────────


def test_the_service_does_not_publish_len_callers_as_unrecognized():
    """Pins the SOURCE, because the model default alone cannot stop a caller passing it.

    `AiCallersResponse(unrecognized=len(callers))` type-checks and validates perfectly - the
    model's `Optional[int]` accepts it. Only the construction site can be guarded, so this
    reads the service's source and asserts the fabrication is absent.

    Asserted over code with comments stripped: the docstring and the inline comments
    deliberately QUOTE `unrecognized=len(callers)` to record what was fixed, and a raw-source
    scan would be satisfied by the explanation of the bug - which is the documented
    "a source assertion is satisfied by the comment that describes the line" trap.
    """
    import inspect
    import re

    from services import govern_trail_service as mod

    src = inspect.getsource(mod)
    code_only = re.sub(r"#.*$", "", src, flags=re.M)
    code_only = re.sub(r'"""(?:.|\n)*?"""', "", code_only)

    assert "unrecognized=len(callers)" not in code_only, (
        "the service publishes len(callers) as `unrecognized` again, so the field is "
        "identical to total_callers on every response"
    )
    assert "recognized=False" not in code_only, (
        "a caller is constructed with recognized=False, asserting a registry check that no "
        "code performs"
    )
    assert "unrecognized=None" in code_only, (
        "the service no longer states `unrecognized=None` explicitly. Relying on the model "
        "default would make the honest value invisible at the construction site, which is "
        "where the fabrication was."
    )

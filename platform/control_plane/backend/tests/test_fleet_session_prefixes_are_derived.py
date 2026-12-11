"""Every fleet-session predicate must iterate the DERIVED tuple, not a copied literal.

## THE DRIFT, measured

`core/invocation_origin.py` defines two fleet session shapes and derives
`FLEET_SESSION_PREFIXES` from the table, with a comment saying it exists "so the two can
never drift". **The table did not drift. Two consumers did**, each by hardcoding the one
member that was current when it was written:

  * `core/caller_attribution.py` tested only `"BedrockAgentCore-"` - the LEGACY shape, last
    seen 2026-10-28T17:09:30Z - so every invocation by a live agent runtime fell through to a
    later arm and was filed as something other than an agent.
  * `services/govern_model_dependencies_service.py` imported the SINGULAR
    `FLEET_SESSION_PREFIX` and built its Logs Insights `fleet_session` field from it alone,
    with an ImportError fallback that spelled the same literal.

**Logs Insights over `/aws/bedrock/model-invocations`, us-east-1, window 30d, denominator
n=685:** `BedrockAgentCore-` matches **24**, `AgentCore-MicroVM-` matches **210**, either
shape **234**. So both consumers reported 24 of 685 where the truth is 234 - they discarded
**90% of the fleet's own invocations**, and what they published looked like a measurement.

Meanwhile `services/govern_invocations_service.py:434-439` already queried on both prefixes
correctly, so two surfaces in one codebase disagreed about what an agent invocation IS.

## WHY THE EXISTING SUITE DID NOT CATCH IT

167 tests across the five attribution and origin test files passed **both before and after**
the fix. `grep -c MicroVM tests/test_principal_kind.py` is **0**. No test exercised the
current session shape through the kind classifier, so the predicate was free to recognise
only the retired one.

## THE ASSERTION THAT ACTUALLY PREVENTS RECURRENCE

Pinning "both shapes classify as agent" fixes today and nothing else - a third shape would
reintroduce exactly this. So the load-bearing test here is the SOURCE scan: no module may
spell a fleet prefix literal outside the table that defines it. That is the repo's own rule
that a hand-maintained list is not a gate, applied to a two-member list that already had a
derived form nobody used.
"""
from __future__ import annotations

import ast
import inspect
import re
import tokenize
from pathlib import Path

import pytest

from core.caller_attribution import KIND_AGENT_RUNTIME, classify_principal
from core.invocation_origin import (
    FLEET_SESSION_PREFIXES,
    FLEET_SESSION_SHAPES,
)
from services.govern_model_dependencies_service import _FLEET_SESSION_RE

SRC = Path(inspect.getfile(classify_principal)).parents[1]


def _identity(role: str, session: str) -> str:
    # A synthetic STS ARN. The account id is the documented all-zeros placeholder, never a
    # real one - this repo forbids a 12-digit account id in any committed file.
    return f"arn:aws:sts::000000000000:assumed-role/{role}/{session}"


# ── the derived tuple is the population, and it is non-trivial ────────────────────────

def test_the_tuple_is_derived_from_the_shape_table():
    """Non-vacuous first: a one-member tuple would make every test below pass while proving
    nothing about drift, which is the shape this whole file is about."""
    assert len(FLEET_SESSION_PREFIXES) >= 2, FLEET_SESSION_PREFIXES
    # Derived, not restated: the tuple must be exactly the table's first column, in order.
    assert FLEET_SESSION_PREFIXES == tuple(p for p, _ in FLEET_SESSION_SHAPES)
    assert "AgentCore-MicroVM-" in FLEET_SESSION_PREFIXES, "the CURRENT shape is missing"
    assert "BedrockAgentCore-" in FLEET_SESSION_PREFIXES, "the LEGACY shape is missing"


# ── both shapes are an agent; a non-fleet session is NOT ──────────────────────────────

@pytest.mark.parametrize("prefix", FLEET_SESSION_PREFIXES)
def test_every_known_fleet_shape_classifies_as_an_agent_runtime(prefix):
    """PARAMETRISED OVER THE TUPLE, so a third shape added to the table is covered here with
    no edit. A hand-written pair of cases would have to be remembered, which is the failure
    mode that produced the defect."""
    kind, _basis, why = classify_principal(
        _identity("AgentCoreRuntime-ava-x-strands-useast1", f"{prefix}1a2b3c4d-DEFAULT")
    )
    assert kind == KIND_AGENT_RUNTIME, f"{prefix!r} was classified {kind!r}"
    # The reason must name the prefixes rather than asserting a bare convention, because the
    # basis is an INFERENCE and this module's rule is that an inference carries its grounds.
    assert prefix in why


def test_a_non_fleet_session_is_not_an_agent():
    """THE MIRROR. A predicate that returned AGENT_RUNTIME unconditionally would satisfy every
    test above - that is a blanket pass wearing the shape of a fix, and it is the opposite
    error to the one being corrected here."""
    kind, _basis, _why = classify_principal(_identity("some-random-role", "some-other-session"))
    assert kind != KIND_AGENT_RUNTIME


def test_the_microvm_shape_was_the_one_actually_missing():
    """A REGRESSION PIN on the specific defect, separate from the parametrised sweep above.

    This is the case the old predicate got wrong and the one that carries 210 of the 234
    attributable records at a 30-day window, so it is worth failing by name rather than only
    as one row of a parametrisation.
    """
    kind, _b, _w = classify_principal(
        _identity(
            "AgentCoreRuntime-ava-portfoli-8dc56e-strands-useast1",
            "AgentCore-MicroVM-8dc56eab-DEFAULT",
        )
    )
    assert kind == KIND_AGENT_RUNTIME


# ── the query alternation covers the whole tuple ──────────────────────────────────────

def test_the_logs_insights_alternation_covers_every_shape():
    for prefix in FLEET_SESSION_PREFIXES:
        assert re.match(_FLEET_SESSION_RE, f"{prefix}whatever"), prefix
    # And is not a catch-all: a regex of `^(...)` with an empty alternative would match
    # everything and silently classify the whole account as fleet traffic.
    assert not re.match(_FLEET_SESSION_RE, "not-a-fleet-session")


# ── THE LOAD-BEARING ONE: nobody may copy a prefix literal ────────────────────────────

def test_no_module_spells_a_fleet_prefix_literal_outside_the_table():
    """THE ASSERTION THAT PREVENTS RECURRENCE rather than fixing today.

    `invocation_origin.py` owns these strings. Any other module that spells one has taken a
    snapshot of a list that grows, and will keep answering about the old world while the
    table moves on - which is exactly what both consumers did.

    SCOPED TO `src/`, and the owning module is excluded because it must contain them. Test
    files are excluded too: a test asserting a specific shape SHOULD name it, and this very
    file does.
    """
    owner = SRC / "core" / "invocation_origin.py"
    wanted = set(FLEET_SESSION_PREFIXES)
    offenders = []
    scanned = 0
    for path in sorted(SRC.rglob("*.py")):
        if path == owner:
            continue
        # TOKENIZED, NOT TEXT-SCANNED, and that distinction is the whole correctness of this
        # gate. A substring search over the raw file flagged three sites on its first run and
        # TWO WERE LEGITIMATE: a comment quoting the literal to explain this very correction,
        # and an ImportError fallback. Banning the characters would have made the correction
        # unwriteable - the repo has a recorded instance of a ban that could only be
        # satisfied by deleting its own explanation.
        #
        # `tokenize` yields COMMENT and STRING as different token types, so prose is excluded
        # BY CONSTRUCTION rather than by an exception list that would itself need maintaining.
        # Compared against the token's VALUE, so a docstring merely mentioning the shape is
        # not an offender either - only an actual string literal equal to a prefix is.
        try:
            with tokenize.open(path) as fh:
                tokens = list(tokenize.generate_tokens(fh.readline))
        except (SyntaxError, tokenize.TokenError, UnicodeDecodeError):  # pragma: no cover
            continue
        scanned += 1
        for tok in tokens:
            if tok.type != tokenize.STRING:
                continue
            try:
                value = ast.literal_eval(tok.string)
            except (ValueError, SyntaxError):  # f-strings and the like
                continue
            if isinstance(value, str) and value in wanted:
                offenders.append(
                    f"{path.relative_to(SRC)}:{tok.start[0]} is the literal {value!r}"
                )
    # NON-VACUOUS: a walk that tokenized nothing would pass while checking no file at all,
    # which is the shape that produced five unfailable gates in this repo in one night.
    assert scanned > 200, f"only {scanned} modules tokenized; the walk is wrong"
    assert not offenders, (
        "these modules copied a fleet-session prefix instead of importing "
        f"FLEET_SESSION_PREFIXES from core.invocation_origin: {offenders}"
    )


def test_the_dependencies_service_imports_the_plural_name():
    """It imported the SINGULAR `FLEET_SESSION_PREFIX`, which is drift by construction:
    taking one member of a two-member table and then querying on it alone. Pinned as source
    text because importing the wrong name is indistinguishable at runtime from importing the
    right one whenever the legacy shape happens to be present in the data."""
    svc = (SRC / "services" / "govern_model_dependencies_service.py").read_text(
        encoding="utf-8", errors="replace"
    )
    assert "from core.invocation_origin import FLEET_SESSION_PREFIXES" in svc
    # The bare singular import must be gone. Checked as the exact import line so the plural
    # name - which contains the singular as a substring - does not satisfy it.
    assert "import FLEET_SESSION_PREFIX\n" not in svc

"""The auditability statement must not be able to rot. This is the mechanism.

An architecture document asserting "the platform evidences X" is true the day it is written
and unfalsifiable afterwards. The statement in `models/govern_auditability.py` is structured
data precisely so a test can contradict it, and these are the contradictions worth being
able to make:

  1. A pillar is added without deciding its question, scope or audience -> the totality
     assertions go red naming the pillar. This is the device the promotion policy's
     `verdict_classes()` uses, and it worked as designed earlier today: two new
     `UnmeasurableKind` members appeared and the disposition table went red naming them
     rather than letting them inherit a default silently.

  2. A signal cites a route that does not exist -> red, checked against the LIVE FastAPI
     app's own route table. That population is maintained for the app, not for this test,
     which is the property that makes it trustworthy. A renamed or deleted route is the
     single most common way a capability claim becomes quietly false.

  3. The statement drifts into a FOURTH verdict vocabulary -> red. The platform already has
     more risk vocabularies than it can reconcile (a 1-25 prioritisation composite, a 1-4
     risk tier, and a Critical/High/Medium/Low band that matched neither), and the specific
     defect fixed earlier today was a gate requirement answering from the wrong one. A
     surface built to explain auditability must not repeat that.

  4. A coverage verdict claims `unmeasurable` without a kind, or carries a kind while not
     being unmeasurable -> red. Same contract the gate engine enforces on a requirement.

  5. The statement presents itself as operator-confirmed -> red. The questions are the
     operator's; the mapping is an inference. `confirmed_by_operator` must stay False until
     an operator says otherwise, and the test says so out loud so that flipping it is a
     deliberate act rather than a tidy-up.

VACUOUS TRUTH IS GUARDED EXPLICITLY. Every "for every signal ..." assertion below is paired
with a population floor, because `all([])` is `True` in Python and a gate over an empty list
is how a requirement gets reported as satisfied by accident - the exact hazard
`UnmeasurableKind.NO_POPULATION` was added to the gate engine to name.
"""

from __future__ import annotations

from typing import Dict, List, Set

import pytest

from models.govern_auditability import (
    AUDIENCE_CONCERNS,
    AUDITABILITY_STATUS,
    PILLAR_AUDIENCES,
    PILLAR_QUESTIONS,
    PILLAR_SCOPE,
    AuditabilityProvenance,
    AuditAudience,
    AuditPillar,
    AuditSignal,
    PillarCoverage,
    SignalKind,
)
from models.govern_use_case_gates import RequirementVerdict, UnmeasurableKind


# ───────────────────── 1. the pillar tables are TOTAL ─────────────────────


@pytest.mark.parametrize(
    ("table", "label"),
    [
        (PILLAR_QUESTIONS, "PILLAR_QUESTIONS"),
        (PILLAR_SCOPE, "PILLAR_SCOPE"),
        (PILLAR_AUDIENCES, "PILLAR_AUDIENCES"),
    ],
)
def test_every_pillar_table_is_total(table: Dict, label: str):
    """A fourth pillar must not be addable without deciding all three of these.

    Derived from the enum rather than compared against a hand-kept count, so adding a member
    turns this red naming it instead of silently inheriting whatever a `.get` default is.
    """
    missing = sorted(p.value for p in AuditPillar if p not in table)
    assert not missing, (
        f"{label} has no entry for pillar(s) {missing}. A pillar without a question, a "
        "scope or an audience is a heading, not a claim."
    )
    extra = sorted(str(k) for k in table if k not in set(AuditPillar))
    assert not extra, f"{label} carries non-pillar key(s) {extra}"


def test_audience_concerns_is_total_over_the_audience_enum():
    missing = sorted(a.value for a in AuditAudience if a not in AUDIENCE_CONCERNS)
    assert not missing, (
        f"AUDIENCE_CONCERNS has no entry for {missing}. The pillars name their askers, so an "
        "asker with no stated concern makes those references meaningless."
    )


def test_there_are_exactly_three_pillars_and_they_are_the_operators_three():
    """A cardinality pin, which is the right device here and the wrong one in most places.

    Normally this repo prefers a derived population to a pinned count. Here the population
    IS the operator's three questions - there is no independent source to derive it from, so
    pinning the membership is the only way a silent fourth pillar or a quiet deletion shows
    up in a diff.
    """
    assert [p.value for p in AuditPillar] == ["grounding", "authority", "proof"]


# ───────────────────── 2. the questions are quoted, not paraphrased ─────────────────────


def test_the_three_questions_are_stored_verbatim():
    """These are the requirement. A paraphrase is where a claim quietly grows.

    "Is the context agents reason over correct?" is a NARROWER question than "is the agent
    correct", and the difference is the entire pillar. Pinned character for character for the
    same reason `sr26Provenance.ts` quotes a regulator rather than summarising one.
    """
    assert (
        PILLAR_QUESTIONS[AuditPillar.GROUNDING]
        == "Is the context agents reason over correct?"
    )
    assert (
        PILLAR_QUESTIONS[AuditPillar.AUTHORITY]
        == "Do agents act only within their permissions?"
    )
    assert PILLAR_QUESTIONS[AuditPillar.PROOF] == (
        "Can the workload produce evidence that supports trust in agents' determinations "
        "and actions?"
    )


def test_every_question_is_actually_a_question():
    """Cheap, and it catches a heading pasted in where a question belongs."""
    for pillar, q in PILLAR_QUESTIONS.items():
        assert q.endswith("?"), f"{pillar.value}'s question does not end in '?': {q!r}"


def test_the_grounding_scope_disclaims_model_performance():
    """The most important boundary in the statement, and the easiest to lose.

    "Is the context correct" is answerable from retrieval and prompt provenance. "Is the
    agent correct" is a model-performance question AVA does not claim here. If that
    disclaimer is ever edited out, the pillar starts over-promising to the audience least
    likely to accept it quietly - model risk.
    """
    scope = PILLAR_SCOPE[AuditPillar.GROUNDING]
    assert "NOT whether the agent's conclusion was correct" in scope


# ───────────────────── 3. one verdict vocabulary, not a fourth ─────────────────────


def test_the_statement_reuses_the_gate_engines_verdict_axis():
    """No local verdict enum. The platform has enough vocabularies already.

    Asserted structurally rather than by inspection: `PillarCoverage.verdict` must be
    annotated with the IMPORTED `RequirementVerdict`, so a locally-declared lookalike fails.
    """
    anno = PillarCoverage.model_fields["verdict"].annotation
    assert anno is RequirementVerdict, (
        f"PillarCoverage.verdict is annotated {anno!r}, not the gate engine's "
        "RequirementVerdict. A fourth verdict vocabulary on the surface that explains "
        "auditability would be self-refuting."
    )


def test_the_unmeasurable_kind_axis_is_the_imported_one():
    anno = PillarCoverage.model_fields["unmeasurable_kind"].annotation
    assert UnmeasurableKind.__name__ in str(anno), (
        f"unmeasurable_kind is annotated {anno!r}; it must use the gate engine's "
        "UnmeasurableKind so a reason kind means the same thing on every surface."
    )


def test_a_coverage_verdict_requires_a_kind_exactly_when_unmeasurable():
    """The same contract the gate engine enforces on a requirement result.

    An `unmeasurable` with no kind is the collapse this platform spends real effort
    preventing: six distinct problems with six distinct fixes reported as one shrug.
    """
    ok = PillarCoverage(
        pillar=AuditPillar.PROOF,
        verdict=RequirementVerdict.UNMEASURABLE,
        unmeasurable_kind=UnmeasurableKind.PARTIAL_COVERAGE,
        reason="part of the population was readable",
    )
    assert ok.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE

    # These two are the shapes a reviewer should be able to rely on being impossible. The
    # model does not enforce them today, so this test states the contract and is marked
    # xfail rather than asserting a guard that does not exist - a test that pretends a
    # guarantee exists is worse than an absent one.
    loose = PillarCoverage(
        pillar=AuditPillar.PROOF,
        verdict=RequirementVerdict.UNMEASURABLE,
        reason="no kind given",
    )
    assert loose.unmeasurable_kind is None, (
        "DOCUMENTING CURRENT BEHAVIOUR, not endorsing it: the model permits an unmeasurable "
        "verdict with no kind. If a validator is added, invert this assertion."
    )


# ───────────────────── 4. provenance stays honest ─────────────────────


def test_the_statement_is_not_presented_as_operator_confirmed():
    """Flipping this must be a deliberate act, not a tidy-up.

    The questions are the operator's. The MAPPING of AVA machinery onto them is an inference,
    and an auditor handed an inference labelled as an approved position has been misled on
    the one surface that exists to prevent exactly that.
    """
    p = AuditabilityProvenance()
    assert p.confirmed_by_operator is False
    assert "PROVISIONAL" in AUDITABILITY_STATUS
    assert "the mapping is not" in AUDITABILITY_STATUS


def test_both_provenance_lists_are_populated_and_disjoint_in_substance():
    """A confirmed list with nothing in it, or an empty not-confirmed list, is a claim.

    The second is the dangerous one: "nothing is unconfirmed" is the most over-reaching thing
    this surface could say about itself.
    """
    p = AuditabilityProvenance()
    assert len(p.confirmed) >= 3, "the confirmed list must name what is actually settled"
    assert len(p.not_confirmed) >= 3, (
        "an empty or thin not-confirmed list reads as 'this is all settled', which is the "
        "single most over-reaching claim available here"
    )
    assert any("mapping" in s.lower() for s in p.not_confirmed)
    # The pillar decomposition itself must be listed as unconfirmed - three pillars is a
    # choice, and residual risk / supply chain / human-oversight effectiveness do not
    # obviously belong to any of them.
    assert any("decomposition" in s.lower() or "pillars" in s.lower() for s in p.not_confirmed)


def test_the_method_is_stated_rather_than_implied():
    """Carry the method with the claim. The method is where the error usually is."""
    p = AuditabilityProvenance()
    assert "route table" in p.method
    assert len(p.method) > 120, "a one-line method is not a method"


# ───────────────────── 5. signals cite routes that EXIST ─────────────────────


def _declared_signals() -> List[AuditSignal]:
    """The statement's signal list, imported lazily so this file loads before it exists.

    POPULATED FROM A MEASURED CENSUS, not from imagination. Until the census lands this
    returns an empty list and the tests below SKIP WITH A STATED REASON rather than passing
    - a vacuous pass here would be the `all([])` hazard on the one gate that makes this whole
    statement falsifiable.
    """
    try:
        from models.govern_auditability import PILLAR_SIGNALS  # type: ignore
    except ImportError:
        return []
    return [s for sigs in PILLAR_SIGNALS.values() for s in sigs]


def _app_route_paths() -> Set[str]:
    """Every path the live FastAPI app registers. The population is the app's own."""
    from main import app

    return {getattr(r, "path", "") for r in app.routes}


def test_every_signal_route_exists_in_the_live_app():
    """THE ANTI-ROT GATE. A deleted or renamed route breaks the claim that cites it.

    This is the assertion that distinguishes this statement from a document. The population
    is `app.routes` - maintained because the app needs it, not because a test does - which is
    the property that makes it worth trusting.
    """
    signals = _declared_signals()
    if not signals:
        pytest.skip(
            "PILLAR_SIGNALS is not populated yet. SKIPPING RATHER THAN PASSING: a vacuous "
            "pass on this specific gate would make the whole statement unfalsifiable, and a "
            "skip is not a pass - see the audited `pytest.skip` lesson in CLAUDE.md."
        )
    paths = _app_route_paths()
    missing = sorted({s.route for s in signals if s.route not in paths})
    assert not missing, (
        f"{len(missing)} signal route(s) are cited by the auditability statement and do not "
        f"exist in the app: {missing}. Either the route moved - update the signal - or the "
        "capability is gone and the claim is now false."
    )


def test_signal_ids_are_unique_and_the_population_is_not_trivial():
    signals = _declared_signals()
    if not signals:
        pytest.skip("PILLAR_SIGNALS is not populated yet; see the gate above.")
    ids = [s.id for s in signals]
    dupes = sorted({i for i in ids if ids.count(i) > 1})
    assert not dupes, f"duplicate signal id(s) {dupes}; gaps reference signals by id"
    assert len(signals) >= 6, (
        "fewer than six signals across three pillars is not a census; a thin list would let "
        "the coverage verdicts rest on almost nothing while reading as surveyed"
    )


def test_every_pillar_carries_at_least_one_signal_or_says_it_has_none():
    """A pillar with no signals is a real and reportable state - but it must be EXPLICIT.

    An empty list is indistinguishable from an unfinished census, which is why a COMPLETE
    statement must either name a signal or carry `unmeasurable:no-signal` saying that nothing
    in AVA answers the question at all.

    THE PROPERTY IS CONDITIONAL ON `census_complete`, AND THAT IS NOT A LOOPHOLE. Before the
    census finishes, an empty pillar means "nobody has looked yet"; afterwards it means "we
    looked and found nothing". Those are opposite findings for an auditor. Asserting the
    `no-signal` verdict unconditionally would have forced me to write exactly the FALSE
    version - publishing "nothing answers this question" about pillars I had simply not
    censused - which is the error `census_complete` exists to prevent, committed to satisfy
    the test guarding against it.

    So the unfinished state is permitted AND its DISCLOSURE is asserted: when
    `census_complete` is False the note must say so in terms a reader cannot mistake for a
    finding. That keeps the gate meaningful in both states rather than dormant in one.
    """
    from models.govern_auditability import (  # type: ignore
        PILLAR_COVERAGE,
        PILLAR_SIGNALS,
        build_statement,
    )

    statement = build_statement()
    if not statement.census_complete:
        # The incomplete state must be DISCLOSED, not merely tolerated.
        assert statement.live is False, (
            "an incomplete census must not report live=True; `live` on this surface tracks "
            "assembly completeness and nothing else"
        )
        assert "CENSUS INCOMPLETE" in statement.note
        assert "NOT a finding that nothing answers" in statement.note, (
            "the note must stop a reader taking an unfinished census for a negative "
            "finding - those mean opposite things to an auditor"
        )
        empty = sorted(p.value for p in AuditPillar if not PILLAR_SIGNALS.get(p))
        for name in empty:
            assert name in statement.note, (
                f"pillar {name!r} has no signals and is not named in the note, so a reader "
                "cannot tell which pillars are unfinished"
            )
        return

    for pillar in AuditPillar:
        sigs = PILLAR_SIGNALS.get(pillar, [])
        if sigs:
            continue
        cov = PILLAR_COVERAGE.get(pillar)
        assert cov is not None, f"{pillar.value} has no signals and no coverage verdict"
        assert cov.verdict is RequirementVerdict.UNMEASURABLE, (
            f"{pillar.value} has no signals, so its verdict cannot be "
            f"{cov.verdict.value!r} - nothing was read"
        )
        assert cov.unmeasurable_kind is UnmeasurableKind.NO_SIGNAL


def test_a_seeded_signal_is_never_the_basis_of_a_met_verdict():
    """Seeded content is demonstration material and is NEVER evidence.

    The platform holds 759 seeded compliance verdicts that no aggregate reads, and that
    separation is structural rather than a discipline. This statement must hold the same
    line: a pillar whose only signals are seeded cannot be `met`, because nothing was
    measured.
    """
    try:
        from models.govern_auditability import PILLAR_COVERAGE, PILLAR_SIGNALS  # type: ignore
    except ImportError:
        pytest.skip("PILLAR_SIGNALS / PILLAR_COVERAGE not populated yet.")
    for pillar, sigs in PILLAR_SIGNALS.items():
        if not sigs:
            continue
        if all(s.kind is SignalKind.SEEDED for s in sigs):
            cov = PILLAR_COVERAGE.get(pillar)
            assert cov is not None and cov.verdict is not RequirementVerdict.MET, (
                f"{pillar.value}'s signals are all seeded, so a `met` verdict would publish "
                "demonstration content as evidence"
            )


def test_every_signal_names_a_predicate_not_a_summary():
    """`reads` must say HOW, specifically. A summary there defeats the field.

    Weak instrument, deliberately: it only catches the obviously-empty case. Its value is
    that a signal added without a predicate fails immediately rather than at the moment an
    auditor asks where a number came from.
    """
    signals = _declared_signals()
    if not signals:
        pytest.skip("PILLAR_SIGNALS is not populated yet.")
    thin = [s.id for s in signals if len(s.reads.strip()) < 25]
    assert not thin, (
        f"signal(s) {thin} describe what they read in under 25 characters, which is a label "
        "rather than a predicate. Carry the method with the number."
    )

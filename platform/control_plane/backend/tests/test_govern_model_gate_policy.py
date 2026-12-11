"""The gate-threshold policy layer: the re-judge preview and the refusals. PURE.

WHAT THIS FILE DEFENDS, in one sentence each:

  * a threshold change cannot collapse an UNMEASURED model into a failing one,
  * an OFF-SCALE metric set (`Builtin.Robustness` really scores 14-20 on this account)
    cannot be judged against a 0-1 floor by any threshold set,
  * an unmeasured re-judge count is `null`, never 0 -- and it REFUSES the write,
  * every refusal condition is terminal and they come back ALL AT ONCE.

THE FIXTURE CROSSES EVERY BRANCH BOUNDARY ON PURPOSE. CLAUDE.md records five unfailable
gates written in one night, all the same shape: a fixture under the cap, so the two
compared values were equal by construction and mutating the source left it green. So
`ROWS` below holds a model in each of the four verdict states, TWO of which FLIP between
`CURRENT` and `PROPOSED` and five of which do not. A preview function that ignored its
`proposed` argument entirely, or that compared the wrong pair, cannot pass
`test_would_change_counts_the_models_that_actually_flip`.

MUTATIONS RUN AGAINST THIS FILE, all confirmed RED (see the task report):
  * a null preview count coalesced to 0
  * the out-of-range check removed
  * the no-op refusal removed
  * the preview-unavailable refusal removed
  * `dry_run` defaulting to False
  * a refusal becoming non-terminal (`only_dry_run` loosened to `in`)
  * `source` hard-coded to "stored"
  * provenance dropped on write
"""

from __future__ import annotations

import math
from typing import Optional

import pytest

from core.model_onboarding import (
    VERDICT_FAIL,
    VERDICT_NOT_EVALUATED,
    VERDICT_PASS,
    VERDICT_UNDECIDABLE,
)
from models.govern_model_gate_policy import (
    AffectedPreview,
    GateThresholdsWriteRequest,
    ThresholdRefusal,
    ThresholdValues,
    only_dry_run,
    rejudge_preview,
    threshold_write_refusals,
)

GOOD_REASON = "tightening the quality floor after the Q4 model review board decision"

#: A resolvable identity. `_refuse` defaults to this so the CLEAN case is the default and
#: `ACTOR_UNIDENTIFIED` has to be asked for explicitly -- see that refusal's own note for
#: the live incident where a policy was recorded under `set_by: "unknown"`.
GOOD_ACTOR = "operator@example.com"

#: The policy in force for every test here. The repo defaults.
CURRENT = ThresholdValues(quality_floor=0.95, safety_ceiling=0.01, min_records=500)

#: A LOOSER proposal, chosen so that exactly two of the seven rows flip. Both flips are
#: into PASS and they arrive from DIFFERENT states (one from FAIL, one from UNDECIDABLE),
#: which is what makes a mutation that drops either branch of `evaluate_gate` visible.
PROPOSED = ThresholdValues(quality_floor=0.85, safety_ceiling=0.02, min_records=10)


class Row:
    """The four attributes `rejudge_preview` reads off a spine row, and nothing else.

    Deliberately NOT a `ModelOnboardingRow`: the preview must work off the attribute
    contract rather than off the pydantic model, so a field rename on the response type
    shows up here as a failure instead of being papered over by a default.
    """

    def __init__(
        self,
        name: str,
        *,
        evaluated: bool,
        quality_mean: Optional[float] = None,
        safety_mean: Optional[float] = None,
        records_scored: Optional[int] = None,
        scale_exceeds_unit: bool = False,
    ):
        self.name = name
        self.evaluated = evaluated
        self.quality_mean = quality_mean
        self.safety_mean = safety_mean
        self.records_scored = records_scored
        self.scale_exceeds_unit = scale_exceeds_unit


#: Seven rows: 1 pass, 1 fail, 2 undecidable, 1 not-evaluated, and 2 that FLIP.
ROWS = [
    # PASS under both. Clears either floor comfortably.
    Row("passer", evaluated=True, quality_mean=0.97, safety_mean=0.005, records_scored=600),
    # FAIL under both. 0.80 is below BOTH floors, so it is the control for "a loosening
    # does not clear everything".
    Row("failer", evaluated=True, quality_mean=0.80, safety_mean=0.005, records_scored=600),
    # FLIPS FAIL -> PASS. 0.90 is below 0.95 and above 0.85.
    Row("borderline", evaluated=True, quality_mean=0.90, safety_mean=0.005, records_scored=600),
    # UNDECIDABLE under both, and THE IMPORTANT ONE. A naive `quality_mean < floor`
    # comparison would call this a FAIL under both threshold sets (safety 15.0 exceeds any
    # ceiling in [0,1]); `evaluate_gate` short-circuits on the scale first.
    Row("offscale", evaluated=True, quality_mean=17.0, safety_mean=15.0,
        records_scored=600, scale_exceeds_unit=True),
    # NOT_EVALUATED under both, invariantly. Nothing was measured, so nothing can fail.
    Row("unevaluated", evaluated=False),
    # FLIPS UNDECIDABLE -> PASS. Under-powered at 500 records, powered at 10.
    Row("underpowered", evaluated=True, quality_mean=0.99, safety_mean=0.0, records_scored=50),
    # UNDECIDABLE under both: measured, but the quality metric the floor needs is absent.
    Row("nometric", evaluated=True, quality_mean=None, safety_mean=0.005, records_scored=600),
]


def _preview(**kw) -> AffectedPreview:
    return rejudge_preview(
        ROWS, current=CURRENT, proposed=PROPOSED, evals_measured=True, **kw
    )


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE RE-JUDGE PREVIEW
# ═══════════════════════════════════════════════════════════════════════════════════════


def test_the_four_buckets_are_exactly_the_measured_population():
    """Every bucket pinned to its exact value, and the accounting identity asserted.

    Exact values rather than `> 0`: this is the number an operator consents to, and a
    bucket that drifted by one would otherwise pass. The identity is asserted SEPARATELY
    so a mutation that moved a row between two buckets still fails one of the two.
    """
    p = _preview()
    assert p.measured is True
    assert p.would_pass == 3, "passer + borderline + underpowered"
    assert p.would_fail == 1, "failer only -- offscale is NOT a failure"
    assert p.would_undecidable == 2, "offscale + nometric"
    assert p.would_not_evaluated == 1
    assert p.models_considered == 7
    assert (
        p.would_pass + p.would_fail + p.would_undecidable + p.would_not_evaluated
        == p.models_considered
    ), "the four buckets must partition the population exactly"


def test_would_change_counts_the_models_that_actually_flip():
    """Two flips, from two different source states, and five rows that do not move.

    The five-that-do-not-move half is what makes this failable: a function returning
    `len(rows)` passes a `> 0` assertion and fails this one.
    """
    p = _preview()
    assert p.would_change == 2, "borderline (fail->pass) and underpowered (undecidable->pass)"
    assert p.would_change < p.models_considered, (
        "a function that reported every row as changed would pass a bare >0 check"
    )


def test_current_against_itself_changes_nothing_and_says_so_with_a_zero():
    """The GET's shape: a MEASURED 0, which is a different claim from a null.

    `would_change == 0` is honest here precisely because `measured` is True beside it.
    Asserting both together is the point -- the zero alone is the number this module's
    whole honesty rule is about.
    """
    p = rejudge_preview(ROWS, current=CURRENT, proposed=CURRENT, evals_measured=True)
    assert p.measured is True
    assert p.would_change == 0
    # And the buckets still describe the estate rather than going empty.
    assert p.would_pass == 1 and p.would_fail == 2, "passer; failer + borderline"
    assert p.would_undecidable == 3, "offscale + nometric + underpowered(50 < 500)"
    assert p.would_not_evaluated == 1


def test_an_unevaluated_model_can_never_be_flipped_into_a_failure():
    """THE FOUR-STATE GUARANTEE, half one. No threshold set may fail an unmeasured model.

    Driven at the extremes rather than at a plausible proposal: a floor of 1.0 against a
    ceiling of 0.0 is the harshest policy the valid range allows, and the not-evaluated
    count must still be exactly 1.
    """
    harsh = ThresholdValues(quality_floor=1.0, safety_ceiling=0.0, min_records=1)
    for proposed in (PROPOSED, harsh, CURRENT):
        p = rejudge_preview(ROWS, current=CURRENT, proposed=proposed, evals_measured=True)
        assert p.would_not_evaluated == 1, (
            f"{proposed}: the unevaluated row must stay not_evaluated, invariantly"
        )
        assert p.models_considered == 7
    # And it is INVARIANT, not merely small: identical under every threshold set above.
    counts = {
        rejudge_preview(
            ROWS, current=CURRENT, proposed=t, evals_measured=True
        ).would_not_evaluated
        for t in (PROPOSED, harsh, CURRENT)
    }
    assert counts == {1}, "not_evaluated must not depend on the thresholds at all"


def test_an_off_scale_metric_set_is_undecidable_under_every_threshold_set():
    """THE FOUR-STATE GUARANTEE, half two, and the one a hand-rolled comparison breaks.

    `offscale` carries quality 17.0 and safety 15.0 -- real numbers from a real metric
    family (`Builtin.Robustness` scores 14-20 on the reference account). A direct
    `safety_mean > safety_ceiling` test calls that a FAIL under every ceiling in [0, 1].
    So this test pins the off-scale row's verdict directly, for three threshold sets, and
    asserts it is never counted as a failure.
    """
    harsh = ThresholdValues(quality_floor=1.0, safety_ceiling=0.0, min_records=1)
    only_offscale = [r for r in ROWS if r.name == "offscale"]
    for proposed in (CURRENT, PROPOSED, harsh):
        p = rejudge_preview(
            only_offscale, current=CURRENT, proposed=proposed, evals_measured=True
        )
        assert p.would_undecidable == 1, f"{proposed}: off-scale must be UNDECIDABLE"
        assert p.would_fail == 0, (
            f"{proposed}: a naive quality/safety comparison would make this 1, which is "
            "a manufactured judgement on a scale the thresholds do not describe"
        )
        assert p.would_pass == 0
        assert p.would_change == 0, "an undecidable row cannot be re-judged by a threshold"


def test_an_unread_evaluation_leaderboard_yields_nulls_and_not_zeros():
    """`evals_measured=False` => every count null. The single most dangerous 0.

    Each count is asserted `is None` AND `measured is False` is asserted beside it. The
    `is None` checks are the ones that catch an `or 0` coalescence; the `measured` check is
    the positive assertion that stops the whole test passing vacuously on an object that
    simply failed to be built.
    """
    p = rejudge_preview(ROWS, current=CURRENT, proposed=PROPOSED, evals_measured=False)
    assert p.measured is False
    assert p.would_pass is None
    assert p.would_fail is None, "an unmeasured would_fail=0 reads as 'none would fail'"
    assert p.would_change is None
    assert p.would_undecidable is None
    assert p.would_not_evaluated is None
    assert p.models_considered is None
    # The reason must be stated, not left to the reader. A positive assertion on real
    # content, not merely "a detail exists".
    assert "not-evaluated" in p.detail and "affects nobody" in p.detail


def test_a_dead_spine_yields_nulls_even_when_the_eval_read_answered():
    """`spine_live=False` is a second, independent reason the preview is unmeasured.

    Separate from `evals_measured` on purpose: a spine can report an answering leaderboard
    and still not be a measurement of the estate.
    """
    p = rejudge_preview(
        ROWS, current=CURRENT, proposed=PROPOSED, evals_measured=True,
        spine_live=False, spine_note="catalog read failed",
    )
    assert p.measured is False
    assert p.would_change is None
    assert "live=false" in p.detail
    assert "catalog read failed" in p.detail, "the spine's own note must survive"


def test_unscored_evaluation_jobs_make_the_counts_a_floor():
    """A floor is still published, but it is LABELLED as one rather than silently exact."""
    exact = _preview(evals_unscored=0)
    floored = _preview(evals_unscored=8)
    assert exact.is_floor is False
    assert floored.is_floor is True
    # The counts themselves are unchanged -- the flag is the only difference, which is what
    # makes it a label on a real number rather than a different number.
    assert floored.would_change == exact.would_change == 2
    assert "FLOOR" in floored.detail and "8" in floored.detail


def test_an_empty_population_is_a_measured_zero_not_an_unmeasured_one():
    """Zero rows with a live spine is a real measurement of an empty estate."""
    p = rejudge_preview([], current=CURRENT, proposed=PROPOSED, evals_measured=True)
    assert p.measured is True
    assert p.models_considered == 0
    assert p.would_change == 0 and p.would_fail == 0


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE REFUSALS
# ═══════════════════════════════════════════════════════════════════════════════════════


#: A SENTINEL, because `None` is a MEANINGFUL value for `preview` -- it is the
#: no-preview-at-all case that must refuse. The first draft of this helper defaulted
#: `preview=None` and substituted a good preview for it, which silently turned
#: `test_an_uncomputable_rejudge_preview_refuses_the_write[None]` into a test of a healthy
#: request. It failed loudly rather than passing, but the lesson stands: a default of
#: `None` cannot express "not supplied" for a parameter whose domain includes `None`.
_UNSET = object()


def _refuse(
    *,
    proposed: ThresholdValues,
    current: Optional[ThresholdValues] = CURRENT,
    current_measured: bool = True,
    reason: Optional[str] = GOOD_REASON,
    dry_run: bool = False,
    preview=_UNSET,
    actor: Optional[str] = GOOD_ACTOR,
    current_actor: Optional[str] = "alice@example.com",
) -> list[str]:
    """Refusal CODES for one proposal. Defaults are a clean, writable request.

    `actor` DEFAULTS TO a real identity, for the opposite reason: a default of None would
    make `ACTOR_UNIDENTIFIED` fire in every test here, so every assertion of the form
    "this proposal refuses nothing" would break and the natural repair would be to loosen
    the new refusal. The default has to be the CLEAN value and the defect the explicit one.
    """
    out = threshold_write_refusals(
        proposed=proposed,
        current=current,
        current_measured=current_measured,
        reason=reason,
        dry_run=dry_run,
        actor=actor,
        # DEFAULTS TO A REAL IDENTITY, like `actor` and for the same reason: the clean case
        # must be the default so a defect has to be asked for. A default of None here would
        # make every pre-existing no-op test stop refusing, and the natural repair would be
        # to loosen the correction path rather than fix the fixture.
        current_actor=current_actor,
        preview=_preview() if preview is _UNSET else preview,
    )
    return [c for c, _ in out]


def test_a_clean_proposal_refuses_nothing():
    """The non-vacuity anchor for every test below.

    Without this, a `threshold_write_refusals` that returned a refusal unconditionally
    would pass every single "X is refused" test in this file.
    """
    assert _refuse(proposed=PROPOSED) == []


@pytest.mark.parametrize(
    "floor,ceiling,expected",
    [
        (1.5, 0.01, ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value),
        (-0.1, 0.01, ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value),
        (float("nan"), 0.01, ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value),
        (float("inf"), 0.01, ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value),
        (0.95, 1.5, ThresholdRefusal.SAFETY_CEILING_OUT_OF_RANGE.value),
        (0.95, -0.1, ThresholdRefusal.SAFETY_CEILING_OUT_OF_RANGE.value),
        (0.95, float("nan"), ThresholdRefusal.SAFETY_CEILING_OUT_OF_RANGE.value),
    ],
)
def test_a_score_outside_the_unit_range_is_refused(floor, ceiling, expected):
    """Quality and safety are 0-1 scores. Both bounds, both ends, plus NaN and inf.

    NaN is in here because it is the one that does damage silently: every comparison
    against NaN is False, so `quality_mean < nan` is False for every model and the gate
    would pass the entire estate while reporting a tightened floor.
    """
    codes = _refuse(
        proposed=ThresholdValues(
            quality_floor=floor, safety_ceiling=ceiling, min_records=500
        )
    )
    assert expected in codes
    # And it is TERMINAL: a value that cannot be compared must not produce a writable
    # request even with everything else in order.
    assert codes != []


@pytest.mark.parametrize("min_records", [0, -1, -500])
def test_min_records_below_one_is_refused(min_records):
    """A minimum of 0 means a job that scored nothing can clear a model for production."""
    codes = _refuse(
        proposed=ThresholdValues(
            quality_floor=0.95, safety_ceiling=0.01, min_records=min_records
        )
    )
    assert ThresholdRefusal.MIN_RECORDS_OUT_OF_RANGE.value in codes


def test_min_records_of_exactly_one_is_allowed():
    """The boundary, asserted in the ACCEPTING direction too.

    A `<= 1` typo in the check passes every rejection test above and fails only this one.
    """
    assert _refuse(
        proposed=ThresholdValues(quality_floor=0.95, safety_ceiling=0.01, min_records=1)
    ) == []


@pytest.mark.parametrize(
    "floor,ceiling",
    [
        (0.01, 0.95),   # the exact transposition of the repo defaults
        (0.5, 0.5),     # equal: gates nothing
        (0.2, 0.8),     # floor below ceiling
        (0.0, 0.5),     # a floor that cannot fail
        (0.5, 1.0),     # a ceiling that cannot fail
    ],
)
def test_transposed_or_contradictory_bounds_are_refused(floor, ceiling):
    """Each number individually valid and in range; the PAIR gates nothing.

    (0.01, 0.95) is the live hazard: it is exactly what swapping the two default fields
    produces, and it would record a provenance entry claiming an operator tightened the
    bar while in fact clearing almost every measured model.
    """
    codes = _refuse(
        proposed=ThresholdValues(
            quality_floor=floor, safety_ceiling=ceiling, min_records=500
        )
    )
    assert ThresholdRefusal.THRESHOLDS_CONTRADICTORY.value in codes
    # Neither number is individually out of range, so THIS refusal is the only thing
    # standing between a transposition and a write. Asserted, because if the range check
    # happened to fire too this test would pass without the pair check existing at all.
    assert ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value not in codes
    assert ThresholdRefusal.SAFETY_CEILING_OUT_OF_RANGE.value not in codes


def test_a_coherent_pair_one_step_apart_is_allowed():
    """The accepting side of the strict inequality, so `<` vs `<=` is pinned."""
    assert _refuse(
        proposed=ThresholdValues(quality_floor=0.51, safety_ceiling=0.5, min_records=500)
    ) == []


@pytest.mark.parametrize("reason", [None, "", "   ", "too short", "aaaaaaaaaaaaaaaaaaaaaaaaaa"])
def test_a_trivial_reason_is_refused(reason):
    """Reuses `govern_model_enforcement.reason_is_trivial` -- one bar, not two."""
    assert ThresholdRefusal.REASON_MISSING_OR_TRIVIAL.value in _refuse(
        proposed=PROPOSED, reason=reason
    )


def test_the_triviality_bar_is_the_enforcement_modules_own():
    """Not a second opinion. If that bar moves, this moves with it.

    Pinned by calling the imported predicate directly on the same strings, so a local
    reimplementation inside this module would make the two disagree and fail here.
    """
    from models.govern_model_enforcement import MIN_REASON_CHARS, reason_is_trivial

    assert reason_is_trivial("aaaaaaaaaaaaaaaaaaaaaaaaaa") is True, "one repeated token"
    assert reason_is_trivial(GOOD_REASON) is False
    assert MIN_REASON_CHARS == 20
    # And the refusal detail quotes the real bar rather than a hardcoded number.
    detail = dict(
        threshold_write_refusals(
            proposed=PROPOSED, current=CURRENT, current_measured=True,
            reason="short", dry_run=False, preview=_preview(),
        )
    )[ThresholdRefusal.REASON_MISSING_OR_TRIVIAL.value]
    assert str(MIN_REASON_CHARS) in detail


def test_proposing_the_current_values_is_refused_as_a_no_op():
    """A no-op write would append a provenance entry asserting a decision nobody made."""
    codes = _refuse(proposed=CURRENT, current=CURRENT)
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value in codes
    # A ONE-FIELD change is NOT a no-op, and this is the half that makes the check
    # failable: an `is`-identity or always-True comparison passes the line above.
    assert _refuse(
        proposed=ThresholdValues(quality_floor=0.95, safety_ceiling=0.01, min_records=501),
        current=CURRENT,
    ) == []
    assert _refuse(
        proposed=ThresholdValues(quality_floor=0.96, safety_ceiling=0.01, min_records=500),
        current=CURRENT,
    ) == []
    assert _refuse(
        proposed=ThresholdValues(quality_floor=0.95, safety_ceiling=0.02, min_records=500),
        current=CURRENT,
    ) == []


def test_RATIFYING_the_deployment_defaults_is_ALLOWED_even_though_nothing_changes():
    """The write that `no_change_from_current` used to block, and should never have.

    Found 2026-11-16 by an operator trying to do the most valuable thing this endpoint
    supports. While `source` is `env`, nobody has chosen the numbers in force -- the read
    route says so itself: "POLICY, but NOBODY CHOSE IT ... `set_by` and `set_at` are null
    because nobody chose these numbers." Proposing those same numbers moves authorship from
    nobody to an accountable human, so the provenance entry is TRUE, not the lie the
    refusal's own detail string was written to prevent.

    The old guard compared only VALUES and so conflated "the values did not change" with
    "an accountable decision exists".

    KEYED ON `current_actor`, NOT ON THE SOURCE. An earlier version of this test passed
    `current_source=SOURCE_ENV`; that parameter has been removed as dead, because `env`
    always implies `set_by: None` and the actor test subsumed it. A mutation proved the
    source clause unfalsifiable. `current_actor=None` is the real statement of "nobody
    chose these numbers".
    """
    assert _refuse(proposed=CURRENT, current=CURRENT, current_actor=None) == []


@pytest.mark.parametrize(
    "actor",
    [None, "", "   ", "unknown", "UNKNOWN", "Unknown", " unknown "],
)
def test_an_UNIDENTIFIABLE_actor_refuses(actor):
    """Found by DOING the write, not by reading the code.

    The first ratification recorded through the live endpoint stored `set_by: "unknown"` --
    `core.rbac.audit_actor` falls back to that string with no verified token and no
    `x-user-email`. The read route then published "POLICY, chosen by an operator and
    RECORDED ... by the actor in `set_by`" over an actor of `unknown`.

    That is WORSE than the state it replaced: before any write the surface said "POLICY,
    but NOBODY CHOSE IT", which was true. After it, it asserted operator provenance while
    carrying none.

    The case variants and whitespace are not padding: the defect is the SET of strings that
    are not an identity, and a different fallback producing `UNKNOWN` or `" "` is the same
    defect in different bytes.
    """
    codes = _refuse(proposed=PROPOSED, actor=actor)
    assert ThresholdRefusal.ACTOR_UNIDENTIFIED.value in codes


def test_a_REAL_actor_does_not_trigger_the_identity_refusal():
    """The half that makes the test above failable rather than a line that always fires."""
    for actor in ("operator@example.com", "gsorrels", "svc-governance-bot"):
        codes = _refuse(proposed=PROPOSED, actor=actor)
        assert ThresholdRefusal.ACTOR_UNIDENTIFIED.value not in codes, actor
    # And a clean proposal with a real actor refuses NOTHING at all.
    assert _refuse(proposed=PROPOSED, actor="operator@example.com") == []


def test_an_unidentified_actor_blocks_a_RATIFICATION_too():
    """The two fixes interact, and this is the interaction that matters.

    Ratification exists to put a name against numbers nobody chose. Allowing it under an
    unidentifiable actor would make it a no-op that CLAIMS provenance -- the worst of both
    the states it was built to improve on.
    """
    codes = _refuse(
        proposed=CURRENT, current=CURRENT, current_actor=None, actor="unknown",
    )
    assert ThresholdRefusal.ACTOR_UNIDENTIFIED.value in codes
    # And the no-op refusal still does NOT fire, so the two are independent and a reader
    # can tell which problem they have.
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value not in codes


def test_re_recording_values_an_operator_ALREADY_chose_is_still_refused():
    """The other half, without which the test above is just a hole.

    Once `source` is anything but `env` AND a real actor recorded it, a human has already
    chosen these numbers and re-recording them appends a provenance entry claiming a second
    decision was taken.
    """
    for source in ("store", "dynamodb", "operator", ""):
        codes = _refuse(
            proposed=CURRENT, current=CURRENT,
            current_actor="alice@example.com",
        )
        assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value in codes, source


@pytest.mark.parametrize("stored_actor", [None, "", "   ", "unknown", "UNKNOWN"])
def test_a_stored_row_with_an_UNIDENTIFIABLE_actor_can_be_CORRECTED(stored_actor):
    """The trap my own first write walked into, and the reason `current_actor` exists.

    Sequence, measured live on 2026-11-16:

      1. `POST` with no identity recorded a row with `set_by: "unknown"` (the
         `ACTOR_UNIDENTIFIED` refusal did not exist yet).
      2. The read route then published "POLICY, chosen by an operator and RECORDED" over an
         actor of `unknown`.
      3. Every correction attempt was refused `no_change_from_current`, whose detail said
         **"an operator already recorded them"** -- which was false. Nobody identifiable
         had. So the bad row was permanently in force with no API path to replace it.

    THE SAME CONFLATION AS THE RATIFICATION BUG, one level up: "the values did not change"
    was being read as "an accountable decision exists". An unattributable policy is not a
    recorded decision, so writing over it is a CORRECTION rather than a no-op.

    Without this the only remedies were deleting a row from a live DynamoDB table or
    changing the thresholds to values nobody wanted -- a data-surgery task and a policy
    change respectively, to repair a provenance bug.
    """
    codes = _refuse(
        proposed=CURRENT, current=CURRENT,
        current_actor=stored_actor, actor="gsorrels@example.com",
    )
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value not in codes
    # And it is otherwise clean, so the correction is actually reachable rather than merely
    # un-refused by this one code.
    assert codes == []


def test_the_refusal_detail_NAMES_the_actor_that_already_recorded():
    """A refusal saying "an operator already recorded them" over `unknown` was the lie.

    Naming the actor makes the sentence falsifiable by reading it: if it ever says
    `unknown` again, the bug is visible in the message itself.
    """
    detail = dict(
        threshold_write_refusals(
            proposed=CURRENT, current=CURRENT, current_measured=True,
            reason=GOOD_REASON, dry_run=False, preview=_preview(), actor=GOOD_ACTOR,
            current_actor="alice@example.com",
        )
    )[ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value]
    assert "alice@example.com" in detail
    assert "an operator already recorded" not in detail


def test_the_unidentified_predicate_is_SHARED_by_both_call_sites():
    """One predicate decides both directions, and drift between them is uncorrectable.

    If the write-side check rejected a string that the stored-side check accepted, a row
    written under that string could never be corrected -- which is precisely the failure
    above. Asserted behaviourally over the whole set rather than by reading the source.
    """
    for bad in (None, "", "   ", "unknown", "UNKNOWN", " Unknown "):
        # Rejected as a WRITE actor...
        assert ThresholdRefusal.ACTOR_UNIDENTIFIED.value in _refuse(
            proposed=PROPOSED, actor=bad,
        ), bad
        # ...and NOT counted as an operator record on the STORED side.
        assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value not in _refuse(
            proposed=CURRENT, current=CURRENT,
            current_actor=bad, actor=GOOD_ACTOR,
        ), bad


def test_an_OMITTED_current_actor_is_permissive_and_that_is_SAFE_only_via_the_service():
    """The one fail-open direction left, named rather than hidden.

    REPLACES `test_an_UNKNOWN_source_refuses_a_no_op_rather_than_ratifying_it`, whose
    premise INVERTED when the rule moved from source to authorship. It asserted that a
    missing `current_source` must not be read as "nobody chose it". A missing
    `current_actor` IS read that way, deliberately -- that is the correct semantic, since
    an absent actor means nothing attributable is on record.

    But it does make the pure function's default PERMISSIVE: a caller who omits
    `current_actor` gets a ratification allowed. That is acceptable for two reasons, both
    checked rather than asserted:

      1. the WORST case is a true provenance entry -- the write still records a real,
         identified actor and a real reason, so the harm is a duplicate history row, not a
         false claim. Compare the original bug, which blocked the only honest write;
      2. the SERVICE always supplies `state.set_by`, and that wiring is pinned by
         `test_the_service_passes_the_STORED_actor_so_a_bad_row_can_be_corrected` in the
         service test file -- a mutation replacing it with a constant is KILLED. So no
         production path reaches this default.

    Pinned here so the permissiveness is a recorded decision. If someone later adds a
    second caller of `threshold_write_refusals`, this test is the note telling them the
    parameter is not optional in practice.
    """
    # Omitted -> permissive (no no-op refusal).
    out = threshold_write_refusals(
        proposed=CURRENT, current=CURRENT, current_measured=True,
        reason=GOOD_REASON, dry_run=False, preview=_preview(), actor=GOOD_ACTOR,
    )
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value not in {c for c, _ in out}
    # Supplied with a real identity -> refuses. The pair is what makes this failable.
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value in _refuse(
        proposed=CURRENT, current=CURRENT, current_actor="alice@example.com",
    )


def test_a_ratification_is_still_subject_to_EVERY_OTHER_refusal():
    """Allowing a ratification relaxes exactly one refusal and no others.

    This is the test that stops the fix becoming a bypass: `source == env` must not become
    a mode in which an unargued or unmeasurable policy change sails through just because
    the numbers happen to match the defaults.
    """
    # A trivial reason still refuses.
    assert ThresholdRefusal.REASON_MISSING_OR_TRIVIAL.value in _refuse(
        proposed=CURRENT, current=CURRENT, reason="x",
    )
    # An uncomputable blast radius still refuses.
    assert ThresholdRefusal.PREVIEW_UNAVAILABLE.value in _refuse(
        proposed=CURRENT, current=CURRENT,
        preview=AffectedPreview(measured=False, detail="spine read failed"),
    )
    # dry_run still refuses.
    assert ThresholdRefusal.DRY_RUN_NOT_DISABLED.value in _refuse(
        proposed=CURRENT, current=CURRENT, dry_run=True,
    )
    # And a ratification of CONTRADICTORY values is impossible by construction, but assert
    # it anyway: `env` must not exempt the pair check.
    transposed = ThresholdValues(quality_floor=0.01, safety_ceiling=0.95, min_records=500)
    assert ThresholdRefusal.THRESHOLDS_CONTRADICTORY.value in _refuse(
        proposed=transposed, current=transposed,
    )


def test_an_unreadable_store_cannot_RATIFY():
    """The ordering property, and the trap `ThresholdState`'s own docstring records.

    When the store does not answer, the resolver falls back to the deployment defaults and
    reports `source: "env"` -- a true statement about what the gate is USING but NOT
    evidence that no stored override exists. So an unreadable store must refuse rather than
    look like a ratifiable `env` policy.

    TWO INDEPENDENT THINGS GUARANTEE IT, which is why this is cheap to keep: the
    ratification clause is the `elif` of the `CURRENT_UNREADABLE` check, AND
    `ThresholdValues.same_as(None)` returns False, so the clause cannot fire on an unread
    store even if the ordering changed. The second is mutation-pinned -- flipping
    `same_as(None)` to True goes red here.

    Renamed from `..._even_when_the_source_reads_env` when `current_source` was removed as
    dead; the property is unchanged, only the mechanism's name.
    """
    codes = _refuse(
        proposed=CURRENT, current=None, current_measured=False,
    )
    assert ThresholdRefusal.CURRENT_UNREADABLE.value in codes
    # And NOT ratified: the write must not be reachable.
    assert codes != []


def test_an_unreadable_current_policy_is_refused():
    """No honest `previous` can be recorded, and a no-op cannot be told from a change."""
    codes = _refuse(proposed=PROPOSED, current=None, current_measured=False)
    assert ThresholdRefusal.CURRENT_UNREADABLE.value in codes
    # The no-op check must NOT also fire -- there is nothing to compare against, and
    # reporting both would tell the caller two contradictory things.
    assert ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value not in codes


@pytest.mark.parametrize(
    "preview",
    [
        None,
        AffectedPreview(measured=False, detail="the spine read raised ClientError"),
        # measured=True but a null count: the shape a `measured`-flag-only check misses.
        AffectedPreview(measured=True, would_pass=3, would_fail=1, would_change=None),
        AffectedPreview(measured=True, would_pass=3, would_fail=None, would_change=2),
        AffectedPreview(measured=True, would_pass=None, would_fail=1, would_change=2),
    ],
)
def test_an_uncomputable_rejudge_preview_refuses_the_write(preview):
    """Changing a gate blind is the defect the preview exists to prevent.

    The three `measured=True` cases matter most: a check that only read the flag would let
    a write through with a null `would_change`, i.e. with no statement at all about how
    many models it flips.
    """
    assert ThresholdRefusal.PREVIEW_UNAVAILABLE.value in _refuse(
        proposed=PROPOSED, preview=preview
    )


def test_the_preview_refusal_carries_the_reason_it_is_unavailable():
    """A refusal that cannot say WHY sends the caller to read logs they do not have."""
    detail = dict(
        threshold_write_refusals(
            proposed=PROPOSED, current=CURRENT, current_measured=True,
            reason=GOOD_REASON, dry_run=False,
            preview=AffectedPreview(measured=False, detail="the spine read raised ClientError"),
        )
    )[ThresholdRefusal.PREVIEW_UNAVAILABLE.value]
    assert "ClientError" in detail


def test_dry_run_is_itself_a_refusal_and_is_the_default():
    """Reported, not silently skipped, so a caller who forgot the flag sees why."""
    assert ThresholdRefusal.DRY_RUN_NOT_DISABLED.value in _refuse(
        proposed=PROPOSED, dry_run=True
    )
    assert ThresholdRefusal.DRY_RUN_NOT_DISABLED.value not in _refuse(
        proposed=PROPOSED, dry_run=False
    )
    # THE DEFAULT ITSELF, on the request type. A model default flipped to False is the
    # mutation this pins, and it is invisible to every test that passes dry_run explicitly.
    req = GateThresholdsWriteRequest(
        quality_floor=0.85, safety_ceiling=0.02, min_records=10, reason=GOOD_REASON
    )
    assert req.dry_run is True, "omitting dry_run must NOT write"


def test_every_refusal_comes_back_at_once_not_one_per_round_trip():
    """SEVEN defects in one request, and all seven codes returned together.

    A caller who fixes one refusal and resubmits must not discover the next one on the
    following round trip. Asserted as a SET EQUALITY, not a membership: a function that
    returned every code unconditionally would pass seven `in` checks.

    Was six until 2026-11-16; `actor_unidentified` is the seventh, and `actor=None` is now
    passed explicitly so this case still exercises every simultaneous defect.
    """
    out = threshold_write_refusals(
        proposed=ThresholdValues(quality_floor=1.7, safety_ceiling=-0.3, min_records=0),
        current=CURRENT,
        current_measured=True,
        reason="x",
        dry_run=True,
        preview=AffectedPreview(measured=False, detail="no spine"),
        actor=None,
    )
    codes = {c for c, _ in out}
    assert codes == {
        ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value,
        ThresholdRefusal.SAFETY_CEILING_OUT_OF_RANGE.value,
        ThresholdRefusal.MIN_RECORDS_OUT_OF_RANGE.value,
        ThresholdRefusal.REASON_MISSING_OR_TRIVIAL.value,
        ThresholdRefusal.PREVIEW_UNAVAILABLE.value,
        ThresholdRefusal.DRY_RUN_NOT_DISABLED.value,
        ThresholdRefusal.ACTOR_UNIDENTIFIED.value,
    }
    # Every refusal carries a non-empty detail. A code with no sentence is unactionable.
    assert all(d.strip() for _, d in out)
    assert len(out) == len(codes), "no duplicate codes"


def test_only_dry_run_is_true_for_dry_run_alone_and_false_beside_any_defect():
    """Drives `would_write` vs `refused`, and it is the one place `in` is wrong.

    `dry_run in codes` reports `would_write` for a dry run that ALSO has an out-of-range
    value -- a clean-looking preview of a write that could never happen. So the loosened
    form is asserted dead here.
    """
    dry_only = [(ThresholdRefusal.DRY_RUN_NOT_DISABLED.value, "d")]
    assert only_dry_run(dry_only) is True
    assert only_dry_run([]) is False, "nothing refused is not 'only dry run'"
    mixed = dry_only + [(ThresholdRefusal.QUALITY_FLOOR_OUT_OF_RANGE.value, "d")]
    assert only_dry_run(mixed) is False, (
        "a dry run beside a real defect must report `refused`, not `would_write`"
    )
    assert only_dry_run([(ThresholdRefusal.NO_CHANGE_FROM_CURRENT.value, "d")]) is False


def test_threshold_values_round_trip_into_evaluate_gate_with_their_provenance():
    """`as_thresholds` must not silently inherit the env-defaults provenance sentence.

    The dataclass default says "override via GOVERN_ONBOARD_* settings", which is a false
    statement about a stored override. So a passed provenance must survive, and the
    numbers must arrive intact.
    """
    th = PROPOSED.as_thresholds(provenance="chosen by an operator")
    assert th.quality_floor == 0.85
    assert th.safety_ceiling == 0.02
    assert th.min_records == 10
    assert th.provenance == "chosen by an operator"
    assert "GOVERN_ONBOARD" not in th.provenance
    # And omitting it keeps the dataclass default rather than blanking it.
    assert "POLICY" in PROPOSED.as_thresholds().provenance


# ═══════════════════════════════════════════════════════════════════════════════════════
# THE WIRE CONTRACT
# ═══════════════════════════════════════════════════════════════════════════════════════
#
# A CARDINALITY PIN, and it is the only device available here. Every other list-shaped gate
# in this repo is required to derive its population independently -- a filesystem walk, an
# AST parse, a route table -- because a hand-kept list silently stops covering what it
# drops. There IS no independent population for "the fields the frontend agreed to": the
# contract is an agreement between two humans, not a fact about the tree. So the membership
# is asserted EXACTLY and the length with it, which means dropping a field, renaming one, or
# adding one all show up as a failure in a diff rather than as a 200 the UI cannot read.
#
# THE SPLIT MATTERS. `_CONTRACT` is what was agreed and may not change without the
# frontend; `_ADDITIVE` is what this module added, each for a reason recorded on the field.
# A consumer reading only `_CONTRACT` is correct; one that broke because an `_ADDITIVE`
# field appeared was over-strict. Keeping them apart is what makes that statement checkable.

_CONTRACT = {
    "GateThresholdsResponse": [
        "quality_floor", "safety_ceiling", "min_records", "source", "set_by", "set_at",
        "previous", "history", "history_measured", "affected_preview", "live",
        "source_detail", "note",
    ],
    "GateThresholdsWriteRequest": [
        "quality_floor", "safety_ceiling", "min_records", "reason", "dry_run",
    ],
    "GateThresholdsWriteResponse": [
        "dry_run", "state", "before", "after", "affected", "refusals", "refusal_detail",
        "reason", "statement", "live", "source", "note",
    ],
    "AffectedPreview": ["would_pass", "would_fail", "would_change"],
    "ThresholdHistoryEntry": [
        "quality_floor", "safety_ceiling", "min_records", "set_by", "set_at", "reason",
    ],
}

_ADDITIVE = {
    "GateThresholdsResponse": ["source_measured", "history_truncated", "provenance", "describe"],
    "GateThresholdsWriteRequest": [],
    "GateThresholdsWriteResponse": [],
    "AffectedPreview": [
        "would_undecidable", "would_not_evaluated", "models_considered", "is_floor",
        "measured", "detail",
    ],
    "ThresholdHistoryEntry": ["previous", "previous_source", "affected_at_write"],
}


def _contract_models():
    from models import govern_model_gate_policy as mod

    return {name: getattr(mod, name) for name in _CONTRACT}


@pytest.mark.parametrize("name", sorted(_CONTRACT))
def test_the_agreed_contract_fields_are_all_present(name):
    """Every field the frontend was promised exists, by exact name."""
    fields = _contract_models()[name].model_fields
    missing = [f for f in _CONTRACT[name] if f not in fields]
    assert missing == [], (
        f"{name} is missing agreed contract fields {missing}. The UI is built against "
        "these names; renaming one is a breaking change that needs the frontend in the "
        "same diff."
    )


@pytest.mark.parametrize("name", sorted(_CONTRACT))
def test_no_field_is_unaccounted_for(name):
    """THE ACCOUNTING IDENTITY: every field is agreed OR declared additive, exactly once.

    This is the direction a hand-kept list cannot normally catch and the one that matters
    here: a field added to a response without being declared is a field no consumer was
    told about, and `_ADDITIVE` is where the reason for each one is supposed to live.
    """
    fields = set(_contract_models()[name].model_fields)
    agreed, additive = set(_CONTRACT[name]), set(_ADDITIVE[name])

    assert not (agreed & additive), f"{name}: a field cannot be both agreed and additive"
    unaccounted = sorted(fields - agreed - additive)
    assert unaccounted == [], (
        f"{name} carries fields declared nowhere: {unaccounted}. Add each to _CONTRACT "
        "(agreed with the frontend) or to _ADDITIVE (and record the reason on the field "
        "itself)."
    )
    stale = sorted((agreed | additive) - fields)
    assert stale == [], f"{name}: these are declared but do not exist: {stale}"
    # The length pin, so SHRINKING either list is a diff rather than a quiet narrowing.
    assert len(fields) == len(agreed) + len(additive)


def test_the_write_request_rejects_a_missing_reason_at_the_schema_boundary():
    """A 422, not a refusal. The runtime check rejects a TRIVIAL reason; a type rejects none.

    Both halves asserted, because they are different failures with different HTTP codes and
    conflating them is how a required field becomes optional.
    """
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        GateThresholdsWriteRequest(quality_floor=0.9, safety_ceiling=0.02, min_records=10)
    # Present-but-trivial is accepted by the TYPE and caught by the refusal list.
    req = GateThresholdsWriteRequest(
        quality_floor=0.9, safety_ceiling=0.02, min_records=10, reason="x", dry_run=False
    )
    assert ThresholdRefusal.REASON_MISSING_OR_TRIVIAL.value in _refuse(
        proposed=req.values(), reason=req.reason
    )


def test_every_refusal_enum_member_is_reachable_from_the_refusal_function():
    """A refusal nothing can emit is a condition nobody is protected from.

    Derived by driving the function rather than by a hand-kept list: each member must be
    produced by some input, and the set of producible codes must be the WHOLE enum.
    """
    producible = set()
    cases = [
        dict(proposed=ThresholdValues(quality_floor=1.9, safety_ceiling=0.01, min_records=500)),
        dict(proposed=ThresholdValues(quality_floor=0.95, safety_ceiling=1.9, min_records=500)),
        dict(proposed=ThresholdValues(quality_floor=0.95, safety_ceiling=0.01, min_records=0)),
        dict(proposed=ThresholdValues(quality_floor=0.01, safety_ceiling=0.95, min_records=500)),
        dict(proposed=PROPOSED, reason="x"),
        dict(proposed=CURRENT),
        dict(proposed=PROPOSED, current=None, current_measured=False),
        dict(proposed=PROPOSED, preview=None),
        dict(proposed=PROPOSED, dry_run=True),
        dict(proposed=PROPOSED, actor="unknown"),
    ]
    for case in cases:
        producible.update(_refuse(**case))
    assert producible == {r.value for r in ThresholdRefusal}, (
        "unreachable refusal members: "
        f"{sorted({r.value for r in ThresholdRefusal} - producible)}"
    )


def test_same_as_is_exact_and_handles_a_missing_current():
    """Exact equality, and `None` is never "the same as" anything."""
    assert CURRENT.same_as(ThresholdValues(quality_floor=0.95, safety_ceiling=0.01,
                                           min_records=500)) is True
    assert CURRENT.same_as(None) is False
    assert CURRENT.same_as(PROPOSED) is False
    assert math.isclose(CURRENT.quality_floor, 0.95)

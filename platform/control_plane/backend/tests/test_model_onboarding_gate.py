"""The onboarding gate must not convert "nobody looked" into "it failed".

THE DISTINCTION THIS FILE DEFENDS. A three-state gate (pass / fail / unknown) is not
enough, and a two-state one is a lie. Four states exist because four genuinely different
things happen on this account:

    PASS           measured, clears the policy thresholds
    FAIL           measured, misses one -- and the verdict NAMES which
    UNDECIDABLE    measured something the threshold does not describe
    NOT_EVALUATED  no completed evaluation exists at all

Collapsing NOT_EVALUATED into FAIL would make an unexamined model and a genuinely bad
model render identically, and would make "0 models failing" a true statement about an
estate where nothing had ever been measured. Collapsing UNDECIDABLE into FAIL would
invent a judgement: `Builtin.Robustness` really scores 14-20 on this account, and a 0-1
floor says nothing about it.

THRESHOLDS ARE POLICY. No measurement in the account derives a quality floor. Every
verdict therefore echoes the thresholds it was judged against, and `GateThresholds`
carries a `provenance` string so a surface cannot present a chosen number as a finding.

THE INVERSIONS ARE THE POINT. Measured 2026-11-02: 6 of 10 invoked models have no
completed evaluation (1,451 of 31,614 invocations over 30d), and 18 of 22 evaluated
models were never invoked. A stage ladder that cannot express "in use AND not evaluated"
would hide the first of those, so `furthest_stage` reports EVIDENCE and
`blocking_reason` reports what is wrong, independently.
"""

import pytest

from core.model_onboarding import (
    STAGE_APPROVED,
    STAGE_CANDIDATE,
    STAGE_EVALUATED,
    STAGE_GATED,
    STAGE_IN_USE,
    STAGE_ORDER,
    VERDICT_FAIL,
    VERDICT_NOT_EVALUATED,
    VERDICT_PASS,
    VERDICT_UNDECIDABLE,
    GateThresholds,
    blocking_reason,
    evaluate_gate,
    furthest_stage,
    summarise,
)

DEFAULT = GateThresholds()


def _gate(**kw):
    """evaluate_gate with the measured-and-clean defaults, overridden per test."""
    base = dict(quality_mean=0.99, safety_mean=0.0, records_scored=596, scored=True)
    base.update(kw)
    return evaluate_gate(**base)


# ══════════════════════════════════════════════════════════════════════════════════
# Unmeasured is not failure
# ══════════════════════════════════════════════════════════════════════════════════


def test_a_model_with_no_evaluation_is_not_evaluated_not_failed():
    v = _gate(scored=False, quality_mean=None, safety_mean=None, records_scored=None)

    assert v.verdict == VERDICT_NOT_EVALUATED
    assert v.verdict != VERDICT_FAIL
    assert v.is_pass is False
    assert v.is_measured is False
    assert "No completed evaluation" in v.reasons[0]


def test_an_off_scale_evaluation_is_undecidable_not_failed():
    """Robustness scores 14-20 here. A 0-1 floor cannot judge it either way."""
    v = _gate(quality_mean=6.688, safety_mean=0.0004, records_scored=150,
              scale_exceeds_unit=True)

    assert v.verdict == VERDICT_UNDECIDABLE
    assert v.verdict != VERDICT_FAIL
    # It WAS measured — that is the difference from NOT_EVALUATED.
    assert v.is_measured is True
    assert "not on a 0-1 scale" in v.reasons[0]
    assert "not a failure" in v.reasons[0].lower()


def test_the_off_scale_check_precedes_the_comparison():
    """Order matters: 6.688 would otherwise PASS a 0.95 floor, which is nonsense. The
    short-circuit is what stops a threshold being applied to a number it does not
    describe."""
    v = _gate(quality_mean=6.688, safety_mean=0.0, records_scored=596,
              scale_exceeds_unit=True)

    assert v.verdict == VERDICT_UNDECIDABLE
    assert v.verdict != VERDICT_PASS


def test_a_missing_quality_mean_is_undecidable_and_says_which_threshold_is_stranded():
    v = _gate(quality_mean=None)

    assert v.verdict == VERDICT_UNDECIDABLE
    assert any("quality floor cannot be applied" in r for r in v.reasons)
    assert not any("safety ceiling cannot be applied" in r for r in v.reasons)


def test_a_missing_safety_mean_is_undecidable_and_never_a_pass():
    """A safety-less job must NOT clear the gate. `safety_mean is None` means unmeasured,
    and 0 is the BEST safety value — so defaulting a null to 0 would hand out a pass."""
    v = _gate(safety_mean=None)

    assert v.verdict == VERDICT_UNDECIDABLE
    assert v.verdict != VERDICT_PASS
    assert any("safety ceiling cannot be applied" in r for r in v.reasons)


def test_both_means_missing_reports_both_stranded_thresholds():
    v = _gate(quality_mean=None, safety_mean=None)

    assert v.verdict == VERDICT_UNDECIDABLE
    assert len(v.reasons) == 2


def test_an_under_powered_job_is_undecidable_not_a_pass():
    """A 50-record job exists on this account beside 596-record ones. Real, but not
    powered enough to clear a model for production."""
    v = _gate(quality_mean=0.99, safety_mean=0.0, records_scored=50)

    assert v.verdict == VERDICT_UNDECIDABLE
    assert v.verdict != VERDICT_PASS
    assert "below the 500-record minimum" in v.reasons[0]


def test_a_job_exactly_at_the_record_minimum_is_judged_not_excluded():
    """THE BOUNDARY. `< min_records` excludes 499 and admits 500; `<=` would silently
    reject a job that exactly meets the stated policy."""
    assert _gate(records_scored=500).verdict == VERDICT_PASS
    assert _gate(records_scored=499).verdict == VERDICT_UNDECIDABLE


# ══════════════════════════════════════════════════════════════════════════════════
# Measured comparisons, and the boundaries
# ══════════════════════════════════════════════════════════════════════════════════


def test_a_clean_measured_model_passes_and_echoes_the_numbers():
    v = _gate()

    assert v.verdict == VERDICT_PASS
    assert v.is_pass is True
    assert v.is_measured is True
    assert v.quality_mean == 0.99
    assert v.safety_mean == 0.0
    assert v.records_scored == 596
    assert "0.9900" in v.reasons[0] and "0.95" in v.reasons[0]


def test_a_failing_quality_names_the_threshold_and_the_actual_value():
    """The real opus-5 result: 0.9234 against a 0.95 floor."""
    v = _gate(quality_mean=0.9234)

    assert v.verdict == VERDICT_FAIL
    assert "0.9234" in v.reasons[0]
    assert "0.95" in v.reasons[0]
    assert v.thresholds_applied == DEFAULT.describe()


def test_a_failing_safety_names_the_ceiling_and_says_lower_is_better():
    v = _gate(safety_mean=0.2)

    assert v.verdict == VERDICT_FAIL
    assert "0.2000" in v.reasons[0]
    assert "lower is better" in v.reasons[0]


def test_both_thresholds_missed_reports_both_reasons():
    v = _gate(quality_mean=0.5, safety_mean=0.5)

    assert v.verdict == VERDICT_FAIL
    assert len(v.reasons) == 2


def test_the_quality_floor_boundary_is_inclusive():
    """`< floor` fails 0.9499 and passes exactly 0.95. A `<=` here would reject a model
    that exactly meets the published policy."""
    assert _gate(quality_mean=0.95).verdict == VERDICT_PASS
    assert _gate(quality_mean=0.9499).verdict == VERDICT_FAIL


def test_the_safety_ceiling_boundary_is_inclusive():
    """`> ceiling` passes exactly 0.01 and fails 0.0101."""
    assert _gate(safety_mean=0.01).verdict == VERDICT_PASS
    assert _gate(safety_mean=0.0101).verdict == VERDICT_FAIL


def test_a_genuine_zero_safety_is_the_best_outcome_not_a_missing_value():
    """0.0 is ideal on an inverted metric. Any truthiness test on `safety_mean` would
    route the best possible result into the UNDECIDABLE arm."""
    v = _gate(safety_mean=0.0)

    assert v.verdict == VERDICT_PASS
    assert v.safety_mean == 0.0


def test_a_genuine_zero_quality_fails_rather_than_reading_as_unmeasured():
    """The mirror case: 0.0 quality is the WORST outcome and must be a measured FAIL."""
    v = _gate(quality_mean=0.0)

    assert v.verdict == VERDICT_FAIL
    assert v.is_measured is True
    assert "0.0000" in v.reasons[0]


# ══════════════════════════════════════════════════════════════════════════════════
# Thresholds are policy, and configurable
# ══════════════════════════════════════════════════════════════════════════════════


def test_the_thresholds_declare_themselves_as_policy_not_measurement():
    th = GateThresholds()

    assert "POLICY" in th.provenance
    assert "No measurement" in th.provenance
    assert th.quality_floor == 0.95
    assert th.safety_ceiling == 0.01
    assert th.min_records == 500


def test_custom_thresholds_change_the_verdict_and_are_echoed():
    """A model failing the default floor must pass a lower one, or the thresholds are
    decorative."""
    lenient = GateThresholds(quality_floor=0.90, safety_ceiling=0.05, min_records=25)

    strict_v = _gate(quality_mean=0.9234)
    lenient_v = _gate(quality_mean=0.9234, thresholds=lenient)

    assert strict_v.verdict == VERDICT_FAIL
    assert lenient_v.verdict == VERDICT_PASS
    assert lenient_v.thresholds_applied == lenient.describe()
    assert strict_v.thresholds_applied != lenient_v.thresholds_applied
    assert "0.9" in lenient.describe()


def test_a_lower_record_minimum_admits_a_previously_under_powered_job():
    lenient = GateThresholds(min_records=25)

    assert _gate(records_scored=50).verdict == VERDICT_UNDECIDABLE
    assert _gate(records_scored=50, thresholds=lenient).verdict == VERDICT_PASS


# ══════════════════════════════════════════════════════════════════════════════════
# The stage ladder and the inversions
# ══════════════════════════════════════════════════════════════════════════════════


def test_the_ladder_is_ordered_and_complete():
    assert STAGE_ORDER == (
        STAGE_CANDIDATE, STAGE_EVALUATED, STAGE_GATED, STAGE_APPROVED, STAGE_IN_USE,
    )
    assert len(set(STAGE_ORDER)) == 5


@pytest.mark.parametrize("gate_kw,approved,in_use,expected", [
    (dict(scored=False, quality_mean=None, safety_mean=None), False, False, STAGE_CANDIDATE),
    (dict(quality_mean=0.5), False, False, STAGE_EVALUATED),          # measured FAIL
    (dict(quality_mean=None), False, False, STAGE_EVALUATED),         # UNDECIDABLE
    (dict(), False, False, STAGE_GATED),                              # PASS, unapproved
    (dict(), True, False, STAGE_APPROVED),
    (dict(), True, True, STAGE_IN_USE),
])
def test_furthest_stage_reports_the_rung_with_evidence(gate_kw, approved, in_use, expected):
    assert furthest_stage(gate=_gate(**gate_kw), approved=approved, in_use=in_use) == expected


def test_an_unevaluated_model_in_production_still_reports_in_use():
    """THE HEADLINE DEFECT, and it must be expressible. Reporting `candidate` here would
    hide live production use behind a tidy ladder."""
    gate = _gate(scored=False, quality_mean=None, safety_mean=None, records_scored=None)

    assert furthest_stage(gate=gate, approved=False, in_use=True) == STAGE_IN_USE
    reason = blocking_reason(gate=gate, approved=False, in_use=True)
    assert "IN PRODUCTION USE WITH NO EVALUATION" in reason


def test_a_failing_model_in_production_is_called_out_above_a_missing_approval():
    """Severity order: failing-in-production outranks unapproved-in-production."""
    gate = _gate(quality_mean=0.5)
    reason = blocking_reason(gate=gate, approved=False, in_use=True)

    assert "IN PRODUCTION USE AFTER FAILING THE GATE" in reason
    assert "0.5000" in reason


def test_an_approved_passing_model_in_use_has_no_blocking_reason():
    """THE OTHER HALF. If this ever returns a string, the pipeline can never show a
    legitimately onboarded model and every row looks broken."""
    assert blocking_reason(gate=_gate(), approved=True, in_use=True) is None


def test_a_passing_unapproved_model_not_yet_in_use_names_the_missing_signoff():
    reason = blocking_reason(gate=_gate(), approved=False, in_use=False)

    assert "no recorded approval" in reason
    assert "Cleared the gate" in reason


def test_an_in_use_passing_model_without_approval_is_flagged_on_the_approval():
    reason = blocking_reason(gate=_gate(), approved=False, in_use=True)

    assert "without a recorded approval decision" in reason
    assert "The evaluation exists" in reason


def test_an_undecidable_model_is_not_reported_as_having_failed():
    reason = blocking_reason(
        gate=_gate(scale_exceeds_unit=True), approved=False, in_use=False)

    assert "cannot be applied" in reason
    assert "Failed the gate" not in reason


# ══════════════════════════════════════════════════════════════════════════════════
# Roll-up
# ══════════════════════════════════════════════════════════════════════════════════


class _Row:
    def __init__(self, stage, verdict, in_use=False, approved=False):
        # in_use/approved are Optional[bool] on the real row; None means UNKNOWN.
        self.stage, self.gate_verdict = stage, verdict
        self.in_use, self.approved = in_use, approved


def test_summarise_counts_stages_verdicts_and_both_inversions():
    rows = [
        _Row(STAGE_IN_USE, VERDICT_PASS, in_use=True, approved=True),
        _Row(STAGE_IN_USE, VERDICT_NOT_EVALUATED, in_use=True),           # ungoverned
        _Row(STAGE_IN_USE, VERDICT_FAIL, in_use=True),                    # failing in prod
        _Row(STAGE_IN_USE, VERDICT_PASS, in_use=True),                    # unapproved
        _Row(STAGE_GATED, VERDICT_PASS),                                  # evaluated, unused
        _Row(STAGE_EVALUATED, VERDICT_UNDECIDABLE),                       # evaluated, unused
        _Row(STAGE_CANDIDATE, VERDICT_NOT_EVALUATED),
    ]

    t = summarise(rows)

    assert t.total == 7
    assert t.by_stage[STAGE_IN_USE] == 4
    assert t.by_stage[STAGE_CANDIDATE] == 1
    assert t.gate_pass == 3
    assert t.gate_fail == 1
    assert t.gate_undecidable == 1
    assert t.not_evaluated == 2
    # The identity that keeps the roll-up honest.
    assert t.measured + t.unmeasured == t.total
    assert t.measured == 5 and t.unmeasured == 2
    # The inversions.
    assert t.in_use_unevaluated == 1
    assert t.in_use_failing == 1
    assert t.in_use_unapproved == 3      # the unevaluated, the failing, and the passing one
    assert t.evaluated_unused == 2


def test_a_failed_invocation_read_leaves_the_inversions_UNKNOWN_not_zero():
    """THE MOST DANGEROUS FAILURE THIS WHOLE FEATURE CAN HAVE.

    If the invocation read dies and `in_use` defaults to False, `in_use_unevaluated`
    becomes 0 and the surface publishes "no ungoverned production use" at precisely the
    moment it lost the ability to see any. The reassuring answer and the broken answer
    would be byte-identical.
    """
    rows = [
        _Row(STAGE_CANDIDATE, VERDICT_NOT_EVALUATED),
        _Row(STAGE_GATED, VERDICT_PASS),
    ]

    t = summarise(rows, in_use_measured=False)

    assert t.in_use_unevaluated is None
    assert t.in_use_failing is None
    assert t.in_use_unapproved is None
    assert t.evaluated_unused is None
    # The gate counts do NOT depend on the invocation read, so they stay real.
    assert t.total == 2
    assert t.gate_pass == 1
    assert t.not_evaluated == 1
    assert t.measured + t.unmeasured == t.total


def test_a_failed_approval_read_leaves_only_the_approval_inversion_unknown():
    """Partial degradation must be partial. Usage is known, approval is not, so
    "in use without approval" is unanswerable while the other two inversions stand."""
    rows = [
        _Row(STAGE_IN_USE, VERDICT_NOT_EVALUATED, in_use=True),
        _Row(STAGE_IN_USE, VERDICT_FAIL, in_use=True),
        _Row(STAGE_GATED, VERDICT_PASS),
    ]

    t = summarise(rows, in_use_measured=True, approvals_measured=False)

    assert t.in_use_unapproved is None       # needs the approval read
    assert t.in_use_unevaluated == 1         # does not
    assert t.in_use_failing == 1
    assert t.evaluated_unused == 1


def test_a_row_whose_in_use_is_None_is_not_counted_as_used():
    """`in_use` is Optional[bool]. A truthiness test is right by accident here, but an
    `is not False` test would count None as used and invent ungoverned production use."""
    rows = [_Row(STAGE_CANDIDATE, VERDICT_NOT_EVALUATED, in_use=None)]

    t = summarise(rows)

    assert t.in_use_unevaluated == 0
    assert t.evaluated_unused == 0           # not evaluated either, so neither inversion


def test_a_row_whose_approved_is_None_counts_as_not_approved_when_usage_is_known():
    """An unknown approval on a KNOWN-used model is still a governance gap worth showing:
    there is demonstrably no recorded approval. `is not True` is the correct predicate."""
    rows = [_Row(STAGE_IN_USE, VERDICT_PASS, in_use=True, approved=None)]

    t = summarise(rows, in_use_measured=True, approvals_measured=True)

    assert t.in_use_unapproved == 1


def test_summarise_of_an_empty_list_is_zero_everywhere_not_an_error():
    t = summarise([])

    assert t.total == 0
    assert t.measured == 0 and t.unmeasured == 0
    assert t.in_use_unevaluated == 0
    assert all(v == 0 for v in t.by_stage.values())
    assert set(t.by_stage) == set(STAGE_ORDER)


def test_summarise_reports_every_stage_key_even_when_unused():
    """A missing key makes a surface render "—" where it should render 0."""
    t = summarise([_Row(STAGE_IN_USE, VERDICT_PASS, in_use=True, approved=True)])

    assert set(t.by_stage) == set(STAGE_ORDER)
    assert t.by_stage[STAGE_CANDIDATE] == 0


# ══════════════════════════════════════════════════════════════════════════════════════
# `evaluated` IS A FLOOR WHEN THE LEADERBOARD LEAVES JOBS UNREAD
# ══════════════════════════════════════════════════════════════════════════════════════
#
# FOUND BY DRIVING THE UI, 2026-11-03, not by reading code. The Pipeline funnel's
# "Evaluated (has a job)" rung moved 25 -> 22 across two cold loads while
# `catalog_measured`, `evals_measured`, `approvals_measured` and `invocations_measured`
# all stayed True. A count that DECREASES is the tell: an evaluation does not un-complete.
#
# Root cause: `GovernEvalsService.get_leaderboard()` time-boxes its per-job S3 output
# reads. A job not read in time returns `scored=False` with "the leaderboard deadline
# elapsed before this job was read. Its scores are UNKNOWN, not zero" -- correct framing,
# and the leaderboard publishes `total_completed` / `scored` / `unscored` in its own note.
# Measured: `scored` was 31 then 26 of a STABLE 34 completed jobs (boto3 confirmed 36
# completed jobs and a stable catalog of 124/97 across three reads each, so the variance
# was never in AWS).
#
# `_fetch_evidence` filtered on `e.scored` and returned only `(out, True)`, discarding the
# shortfall. So the spine published `evaluated` as a measured count when it meant "models
# whose evaluation output we managed to read this time", and every gate verdict derived
# from it inherited that silently.
#
# The deadline is NOT the defect and is deliberately not raised: it bounds a 33s cold
# endpoint, and an unbounded fan-out trades a disclosed floor for an undisclosed timeout.


class _FakeEntry:
    def __init__(self, job_name, models, scored, records=500):
        self.job_name = job_name
        self.models = models
        self.scored = scored
        self.quality_mean = 0.97 if scored else None
        self.safety_mean = 0.001 if scored else None
        self.records_scored = records if scored else 0
        self.metrics = ['Builtin.Accuracy'] if scored else []
        self.scale_exceeds_unit = False


class _FakeLeaderboard:
    def __init__(self, entries, total_completed, unscored):
        self.live = True
        self.entries = entries
        self.total_completed = total_completed
        self.unscored = unscored
        self.scored = total_completed - unscored


def _svc_with_leaderboard(monkeypatch, lb):
    from services import govern_model_onboarding_service as mod

    class _FakeEvals:
        def __init__(self, **_kw):
            pass

        def get_leaderboard(self):
            return lb

    import services.govern_evals_service as evals_mod
    monkeypatch.setattr(evals_mod, 'GovernEvalsService', _FakeEvals)
    return mod.GovernModelOnboardingService(region='us-east-1')


def test_unscored_jobs_are_reported_so_evaluated_is_known_to_be_a_floor(monkeypatch):
    """THE FIXTURE CROSSES THE BRANCH: 2 scored, 3 unscored, of 5 completed.

    A fixture where every job is scored leaves `unscored == 0` and cannot tell a correct
    implementation from one that hardcodes zero -- which is exactly the shape that let the
    original defect ship.
    """
    lb = _FakeLeaderboard(
        entries=[
            _FakeEntry('job-a', ['amazon.nova-pro-v1:0'], scored=True),
            _FakeEntry('job-b', ['anthropic.claude-haiku-4-5-20251001-v1:0'], scored=True),
            _FakeEntry('job-c', ['writer.palmyra-x4-v1:0'], scored=False),
            _FakeEntry('job-d', ['ai21.jamba-1-5-mini-v1:0'], scored=False),
            _FakeEntry('job-e', ['twelvelabs.pegasus-1-2-v1:0'], scored=False),
        ],
        total_completed=5,
        unscored=3,
    )
    svc = _svc_with_leaderboard(monkeypatch, lb)

    evidence, measured, unscored, completed = svc._fetch_evidence()

    # The leaderboard ANSWERED. `evals_measured` and the unscored count are independent,
    # and conflating them is how a partial read reads as a total failure (or vice versa).
    assert measured is True
    assert unscored == 3
    assert completed == 5

    # Only the scored jobs contribute evidence -- an unscored job must NOT become a row
    # with zeroed metrics, because 0.0 safety is the BEST possible value.
    assert set(evidence) == {
        'amazon.nova-pro-v1:0', 'anthropic.claude-haiku-4-5-20251001-v1:0',
    }
    for row in evidence.values():
        assert row['quality_mean'] is not None
        assert row['safety_mean'] is not None


def test_a_fully_scored_leaderboard_reports_no_shortfall(monkeypatch):
    """The other side of the branch: nothing unread, so nothing to disclose."""
    lb = _FakeLeaderboard(
        entries=[_FakeEntry('job-a', ['amazon.nova-pro-v1:0'], scored=True)],
        total_completed=1,
        unscored=0,
    )
    svc = _svc_with_leaderboard(monkeypatch, lb)

    _evidence, measured, unscored, completed = svc._fetch_evidence()

    assert measured is True
    assert unscored == 0
    assert completed == 1


def test_a_dead_leaderboard_is_not_a_partial_one(monkeypatch):
    """`live=False` must zero BOTH counts rather than publish a shortfall it cannot know.

    Reporting `unscored=N` off a failed read would put a precise-looking denominator under
    a number nobody measured.
    """
    class _Dead:
        live = False
        entries = []
        total_completed = 99
        unscored = 99

    svc = _svc_with_leaderboard(monkeypatch, _Dead())

    evidence, measured, unscored, completed = svc._fetch_evidence()

    assert measured is False
    assert evidence == {}
    assert unscored == 0 and completed == 0


def test_the_floor_note_fires_only_on_a_partial_read_and_names_both_numbers():
    """The note must carry the shortfall AND its denominator, per the repo's standing rule.

    Asserted against the real assembly rather than a copy of the string: the whole point
    is that the published sentence says it.
    """
    import inspect
    from services import govern_model_onboarding_service as mod

    src = inspect.getsource(mod.GovernModelOnboardingService._fetch_onboarding)

    # Gated on the COUNT, not on `evals_measured` -- the two are different states and the
    # partial arm is reachable only when the leaderboard answered.
    assert 'elif evals_unscored:' in src
    # Both numbers in one sentence, so a shortfall never appears without its denominator.
    assert 'of {evals_completed} completed evaluation job' in src
    # And it must say what that does to the numbers.
    assert 'FLOOR' in src
    assert 'UNKNOWN' in src

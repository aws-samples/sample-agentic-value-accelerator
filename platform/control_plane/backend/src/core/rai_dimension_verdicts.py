"""Per-dimension Responsible-AI coverage, derived once from a list of signals.

WHY THIS IS SHARED RATHER THAN A METHOD ON ONE SERVICE
------------------------------------------------------
Modelled on `core/guardrail_coverage.py` and `core/hkma_art_verdicts.py`, for the same
reason both of those exist: more than one caller has to answer one question identically,
and the way they stop disagreeing is that the ladder lives in exactly one place.

Today the caller is `services/govern_rai_posture_service`, which publishes
`GET /govern/guardrails/rai-posture`. The second caller is already named: the
`aws-rai-lens` compliance framework carries 35 controls over the same AWS Responsible-AI
pillars and measures 0 of them, and the measurements this module grades are what could
evidence them. When that join is made it must read the SAME ladder, not a second copy of
it - which is the drift `guardrail_coverage`'s docstring describes being bitten by.

GRADING SIGNALS vs CONTEXT SIGNALS - THE RULE THAT KEEPS THIS HONEST
--------------------------------------------------------------------
A dimension collects several independent measurements, and they are NOT interchangeable.
Only a signal whose denominator is a population AVA independently enumerated, AND whose
high numerator means the estate is actually protected rather than merely configured, is
allowed to move the grade. Everything else is published with its real numbers and
explicitly cannot.

The distinction is not cosmetic. Measured on the reference account (us-east-1,
2026-10-23): all 7 Bedrock guardrails configure six harmful-content filters and a managed
word list, and 0 of the 7 fleet agents whose configuration is readable have ANY guardrail
attached. A mean over "7/7 configured" and "0/7 attached" reports Safety at 50% on an
estate where nothing filters anything. The configured-ness is true, useful, and must be
visible - it just cannot be coverage. That is the same existence-as-coverage conflation
`core/guardrail_coverage` was written to stop.

Bedrock evaluation metric coverage is CONTEXT for every dimension, and the reason is
worth stating once here rather than being re-decided per dimension: its denominator is
"models the customer chose to evaluate", a population selected by their own evaluation
activity rather than by the governed estate. Measured on the reference account, 23 of 23
evaluated models carry a harm metric - a ratio that cannot go low, because a model only
enters the denominator by being evaluated. Useful, publishable, not coverage.

THE ARITHMETIC, STATED ONCE
---------------------------
Per signal:   `measured` requires BOTH a numerator and a denominator > 0.
              `unmeasured_count` counts resources excluded from numerator AND denominator.
Per dimension: `signals_measured + signals_unmeasured == signals_total`, and a dimension
              is measured if and only if at least one GRADING signal is measured.
Per score:    the mean runs over MEASURED dimensions only. There is no `|| 1`: zero
              measured dimensions yields `None`, never 0, and never a percentage over a
              denominator invented to keep one on screen.

A failed read returns `None`, never `0`. `0` is reserved for measured-and-zero, which on
most of these surfaces is the likeliest true answer and therefore the one that has to
stay legible.
"""

from __future__ import annotations

import logging
from typing import List, NamedTuple, Optional, Sequence

from core.guardrail_coverage import (
    COVERAGE_OUTCOME_FAIL,
    COVERAGE_OUTCOME_PARTIAL,
    COVERAGE_OUTCOME_PASS,
)

logger = logging.getLogger(__name__)

# ── Coverage bands ──────────────────────────────────────────────────────────────
# The same three bands `safety/AISafety.tsx` applied client-side before this module
# existed, moved here so the backend verdict and anything that later re-grades these
# measurements cannot drift. A share is a percentage in [0, 100].
GRADE_STRONG = "strong"
GRADE_PARTIAL = "partial"
GRADE_GAP = "gap"

STRONG_THRESHOLD_PCT = 80.0
PARTIAL_THRESHOLD_PCT = 50.0


def band_for(share_pct: float) -> str:
    """Coverage band from a measured share. One table for every dimension."""
    if share_pct >= STRONG_THRESHOLD_PCT:
        return GRADE_STRONG
    if share_pct >= PARTIAL_THRESHOLD_PCT:
        return GRADE_PARTIAL
    return GRADE_GAP


# ── Verdict kinds, in the order the ladder tests them ───────────────────────────
VERDICT_DIMENSION_NOT_MEASURED = "dimension-not-measured"
VERDICT_DIMENSION_NO_COVERAGE = "dimension-no-measured-coverage"
VERDICT_DIMENSION_PARTIAL_COVERAGE = "dimension-partial-coverage"
VERDICT_DIMENSION_INCOMPLETE = "dimension-measured-but-signals-missing"
VERDICT_DIMENSION_FULL_COVERAGE = "dimension-fully-covered"


class RaiSignal(NamedTuple):
    """One independent measurement, and an honest account of whether it is one.

    `numerator`/`denominator` are `None` when the read did not answer. They are NOT
    zeroed, because "0 of 7" and "nobody asked" support opposite conclusions - the first
    is a finding about the customer's estate, the second about AVA's permissions.
    """

    id: str
    label: str
    #: The AWS API(s) that produced this signal, verbatim, e.g. "bedrock:GetGuardrail".
    api: str
    numerator: Optional[int]
    denominator: Optional[int]
    #: Resources excluded from BOTH numerator and denominator (unreadable, capped, refused).
    #:
    #: `0` is a MEASURED claim — "nothing was excluded" — and is the right value when a
    #: read answered for every resource. `None` means the EXCLUSION COUNT ITSELF is
    #: unknown, which is what an outright failed walk produces: we cannot say how many
    #: resources were skipped because we never learned how many there were. Publishing 0
    #: there asserts "nothing was excluded" at the exact moment nothing was read, which
    #: is the most directly self-refuting thing this type can say.
    unmeasured_count: Optional[int]
    #: True only for a signal allowed to move the grade. See the module docstring.
    grading: bool
    #: One sentence naming which question the numbers answered.
    detail: str
    #: Why this signal is unmeasured. Required when it is; None when it is not.
    unmeasured_reason: Optional[str] = None

    @property
    def measured(self) -> bool:
        """A share exists only with a numerator AND a non-zero denominator.

        `0/0` is undefined - not 0, and not 100. An account with no SageMaker endpoint has
        no bias-monitoring percentage, and reporting one either way asserts a fact about a
        population that does not exist. Same rule as `governanceSourceLiveness.ratioTerm`.
        """
        return (
            self.numerator is not None
            and self.denominator is not None
            and self.denominator > 0
        )

    @property
    def share_pct(self) -> Optional[float]:
        if not self.measured:
            return None
        # mypy/readers: `measured` already proved both are non-None and denominator > 0.
        return round(self.numerator / self.denominator * 100, 1)  # type: ignore[operator]


def measured_signal(
    signal_id: str,
    label: str,
    api: str,
    numerator: int,
    denominator: int,
    detail: str,
    *,
    grading: bool,
    unmeasured_count: Optional[int] = 0,
) -> RaiSignal:
    """A signal whose read answered. `denominator == 0` still yields an UNMEASURED signal.

    Deliberately not an error: a legitimate measured read can return an empty population
    (no SageMaker endpoint exists, so nothing can be bias-monitored), and that is not the
    same as 0% coverage. `RaiSignal.measured` handles it; this constructor just refuses to
    paper over it.
    """
    return RaiSignal(
        id=signal_id,
        label=label,
        api=api,
        numerator=numerator,
        denominator=denominator,
        unmeasured_count=unmeasured_count,
        grading=grading,
        detail=detail,
        unmeasured_reason=(
            None
            if denominator > 0
            else "the population this share would be measured over is empty, so there is "
                 "no share to grade - this is not 0% coverage"
        ),
    )


def unmeasured_signal(
    signal_id: str,
    label: str,
    api: str,
    reason: str,
    *,
    grading: bool,
    unmeasured_count: Optional[int] = 0,
) -> RaiSignal:
    """A signal whose read did not answer. Both sides of the ratio stay `None`.

    `unmeasured_count` keeps its 0 default because most callers here DO know the
    population they failed to read (they pass the listing total). Pass None - never 0 -
    when even that is unknown: 0 would claim nothing was excluded.
    """
    return RaiSignal(
        id=signal_id,
        label=label,
        api=api,
        numerator=None,
        denominator=None,
        unmeasured_count=unmeasured_count,
        grading=grading,
        detail=reason,
        unmeasured_reason=reason,
    )


class RaiDimensionVerdict(NamedTuple):
    """What a dimension's signals support, and how much of it to believe."""

    coverage_pct: Optional[float]
    grade: Optional[str]
    kind: str
    outcome: str
    confidence: float
    #: Grading signals that answered. The coverage DENOMINATOR; never the signal count.
    grading_measured: int
    #: Grading signals attempted.
    grading_total: int
    #: Context signals that answered, and attempted. Published, never graded.
    context_measured: int
    context_total: int

    @property
    def measured(self) -> bool:
        return self.coverage_pct is not None


def dimension_verdict(signals: Sequence[RaiSignal]) -> RaiDimensionVerdict:
    """Grade one dimension from its signals, or decline to.

    Coverage is the mean of the MEASURED GRADING signals' shares. Context signals are
    counted and published but never contribute, for the reason in the module docstring.

    Confidence drops where the claim gets weaker, not where it gets unwelcome - the scale
    `coverage_verdict` established: 0.3 when the dimension went unmeasured, 0.6 when some
    grading signals did not answer, 0.85 for a directly measured shortfall, 0.9 for full
    measured coverage.
    """
    grading = [s for s in signals if s.grading]
    context = [s for s in signals if not s.grading]
    grading_measured = [s for s in grading if s.measured]
    stats = dict(
        grading_measured=len(grading_measured),
        grading_total=len(grading),
        context_measured=sum(1 for s in context if s.measured),
        context_total=len(context),
    )

    if not grading_measured:
        # No grading signal answered. EXCLUDED - not graded, not zeroed. This is the arm
        # that must never be reachable from a "default" elsewhere.
        return RaiDimensionVerdict(
            coverage_pct=None,
            grade=None,
            kind=VERDICT_DIMENSION_NOT_MEASURED,
            outcome=COVERAGE_OUTCOME_PARTIAL,
            confidence=0.3,
            **stats,
        )

    shares = [s.share_pct for s in grading_measured]
    coverage = round(sum(shares) / len(shares), 1)  # type: ignore[arg-type]
    grade = band_for(coverage)
    incomplete = len(grading_measured) < len(grading)

    if coverage <= 0.0:
        # A measured zero. A real finding, and never a pass.
        return RaiDimensionVerdict(
            coverage_pct=coverage, grade=grade,
            kind=VERDICT_DIMENSION_NO_COVERAGE,
            outcome=COVERAGE_OUTCOME_FAIL,
            confidence=0.6 if incomplete else 0.85,
            **stats,
        )
    if incomplete:
        # Some of this dimension's grading signals did not answer, so the share is over a
        # subset of what was meant to be measured. Reported before the completeness arms
        # so a partially-read dimension can never reach PASS.
        return RaiDimensionVerdict(
            coverage_pct=coverage, grade=grade,
            kind=VERDICT_DIMENSION_INCOMPLETE,
            outcome=COVERAGE_OUTCOME_PARTIAL,
            confidence=0.6,
            **stats,
        )
    if coverage >= 100.0:
        return RaiDimensionVerdict(
            coverage_pct=coverage, grade=grade,
            kind=VERDICT_DIMENSION_FULL_COVERAGE,
            outcome=COVERAGE_OUTCOME_PASS,
            confidence=0.9,
            **stats,
        )
    if coverage > 0.0:
        return RaiDimensionVerdict(
            coverage_pct=coverage, grade=grade,
            kind=VERDICT_DIMENSION_PARTIAL_COVERAGE,
            outcome=COVERAGE_OUTCOME_PARTIAL,
            confidence=0.85,
            **stats,
        )

    # Unreachable: the arms above partition (-inf, 0], (0, 100), [100, inf) over a value
    # that is a real number by construction. Kept so that the ONLY way to reach a passing
    # outcome is the explicit `>= 100.0` arm - if these bands are ever edited, the
    # fall-through declines to answer instead of inheriting a reassuring verdict. That is
    # the defect `metrics/ScorecardStrip.tsx` shipped, where a ternary chain fell through
    # to its opposite and had to be given an explicit NOT ASSESSED arm.
    logger.warning(
        "RAI dimension coverage %.4f matched no verdict arm; reporting it as not measured",
        coverage,
    )
    return RaiDimensionVerdict(
        coverage_pct=None, grade=None,
        kind=VERDICT_DIMENSION_NOT_MEASURED,
        outcome=COVERAGE_OUTCOME_PARTIAL,
        confidence=0.3,
        **stats,
    )


class RaiScoreBasis(NamedTuple):
    """The denominator, travelling with the number.

    Same contract as `governanceSourceLiveness.ScoreBasis`: a score averaged over two
    measured dimensions out of eight is not the same claim as one averaged over eight, and
    once the number is rounded there is no way to tell them apart. A consumer must render
    `dimensions_measured` / `dimensions_total` beside the score.
    """

    dimensions_measured: int
    dimensions_total: int
    measured_ids: List[str]
    excluded_ids: List[str]
    #: True when NOTHING was measured, so there is no score. Never render a number here.
    fabricated: bool


def score_over_dimensions(
    graded: Sequence[tuple],
) -> tuple:
    """`(score_pct, basis)` over `(dimension_id, RaiDimensionVerdict)` pairs.

    `score_pct` is the mean of the MEASURED dimensions' coverage shares, or `None` when no
    dimension was measured. There is deliberately no fallback denominator: the `|| 1` that
    let an empty registry produce a grade is the defect this whole surface was rebuilt to
    remove, and re-introducing it here would restore it one layer down.
    """
    measured = [(did, v) for did, v in graded if v.coverage_pct is not None]
    basis = RaiScoreBasis(
        dimensions_measured=len(measured),
        dimensions_total=len(graded),
        measured_ids=[did for did, _ in measured],
        excluded_ids=[did for did, v in graded if v.coverage_pct is None],
        fabricated=not measured,
    )
    if not measured:
        return None, basis
    mean = sum(v.coverage_pct for _, v in measured) / len(measured)
    return round(max(0.0, min(100.0, mean)), 1), basis

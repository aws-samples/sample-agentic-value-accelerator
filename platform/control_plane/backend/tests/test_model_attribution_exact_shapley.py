"""The attributions must be EXACT Shapley values, and the axioms are the assertions.

WHY THIS FILE IS STRUCTURED AROUND AXIOMS RATHER THAN EXPECTED NUMBERS. A feature
attribution is a number nobody can check by eye -- which is exactly how
`ModelExplainability.tsx` ended up rendering invented ones for months. Pinning
`f1 == 0.858680` would prove only that today's endpoint returns today's values; it would
pass just as happily over a subtly wrong algorithm applied to a different model.

Shapley values are uniquely characterised by four axioms, and three of them are testable
against a STUB predictor whose correct answers are known by arithmetic:

  EFFICIENCY   sum(phi) == f(x) - f(baseline)        -- exact, not approximate
  SYMMETRY     two features with identical influence get identical phi
  DUMMY        a feature the model ignores gets phi == 0
  ADDITIVITY   (not tested: needs two models, and there is one endpoint)

So the tests below mostly do not need AWS. The ones that do are marked and are the only
place a real endpoint is required.

CONTEXT: SageMaker Clarify refuses to run on this account (`ValidationException: ...
maintenance mode and is not available to new customers`), so this is AWS's own documented
replacement -- `clarify-availability-change`, "Replacing model explainability" -- computed
exactly rather than via the `shap` library's KernelSHAP sampling, because four features is
2^4 = 16 coalitions.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import List, Sequence

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from services import govern_model_attribution_service as mod  # noqa: E402
from services.govern_model_attribution_service import (  # noqa: E402
    DATASET_CAVEAT,
    FEATURE_NAMES,
    MAX_EXACT_FEATURES,
    MEASURED_FEATURE_MEANS,
    SHAP_BASELINE,
    GovernModelAttributionService,
)


def stub(fn):
    """A service whose `_predict` is `fn`, so the correct phi are known by arithmetic."""
    svc = GovernModelAttributionService(region="us-east-1")
    calls: List[Sequence[float]] = []

    def _p(values):
        calls.append(list(values))
        return float(fn(list(values)))

    svc._predict = _p  # type: ignore[method-assign]
    svc._stub_calls = calls  # type: ignore[attr-defined]
    return svc


# ───────────────────────── 1. the axioms ─────────────────────────


def test_EFFICIENCY_holds_exactly_for_a_nonlinear_model():
    """The axiom that makes the result self-verifying.

    Deliberately NONLINEAR (a product term), because a linear model satisfies efficiency
    under almost any plausible-but-wrong weighting scheme -- the factorial weights only
    become load-bearing when features interact.
    """
    svc = stub(lambda v: v[0] * v[1] + 3.0 * v[2] - v[3])
    r = svc.explain([10, 4, 2, 1])
    assert r.live is True
    assert r.efficiency_gap == pytest.approx(0.0, abs=1e-9), r.efficiency_gap
    total = sum(a.shap_value for a in r.attributions)
    assert total == pytest.approx(r.instance_prediction - r.baseline_prediction, abs=1e-9)


def test_a_DUMMY_feature_gets_exactly_zero():
    """A feature the model ignores must contribute nothing.

    This is the axiom that catches an off-by-one in the coalition enumeration: a shifted
    index gives the dummy a non-zero share of another feature's effect.
    """
    svc = stub(lambda v: v[0] * 2.0 + v[1] - v[2])  # v[3] unused
    r = svc.explain([9, 9, 9, 9])
    by_name = {a.feature: a.shap_value for a in r.attributions}
    assert by_name[FEATURE_NAMES[3]] == pytest.approx(0.0, abs=1e-9)
    # And the others are NOT zero, so the assertion above is not vacuous.
    assert abs(by_name[FEATURE_NAMES[0]]) > 1e-6


def test_SYMMETRY_gives_interchangeable_features_identical_phi():
    """Two features the model treats identically must get identical attributions.

    SYMMETRY IS RELATIVE TO THE (MODEL, BASELINE) PAIR, and my first version of this test
    got that wrong -- which the test then caught. I used `x = [20, 20, 0, 0]` on
    `f(v) = 5*(v0+v1)` and expected equal phi. They came out -20 and +30, correctly: the
    baselines differ (f1=24, f2=14), so equal INSTANCE values give unequal DELTAS, and phi
    is a function of the delta. The model was symmetric and the comparison was not.

    So the fixture gives both features the same delta from their own baseline (+6), which
    is what interchangeability actually requires here.
    """
    svc = stub(lambda v: 5.0 * (v[0] + v[1]))  # f1 and f2 interchangeable in the model
    x1 = SHAP_BASELINE[0] + 6.0
    x2 = SHAP_BASELINE[1] + 6.0
    r = svc.explain([x1, x2, SHAP_BASELINE[2], SHAP_BASELINE[3]])
    by_name = {a.feature: a.shap_value for a in r.attributions}
    assert by_name["f1"] == pytest.approx(by_name["f2"], abs=1e-9)
    assert abs(by_name["f1"]) > 1e-6, "both zero would satisfy symmetry vacuously"
    # And the pair that proves the test is not merely insensitive: unequal deltas must
    # give UNEQUAL phi, which is the case my first fixture accidentally constructed.
    r2 = svc.explain([SHAP_BASELINE[0] + 6.0, SHAP_BASELINE[1] + 12.0,
                      SHAP_BASELINE[2], SHAP_BASELINE[3]])
    n2 = {a.feature: a.shap_value for a in r2.attributions}
    assert n2["f1"] != pytest.approx(n2["f2"], abs=1e-6)


def test_a_LINEAR_model_gives_the_closed_form_answer():
    """The one case where the correct phi is known in closed form, so it pins the WEIGHTS.

    For `f(v) = sum(w_i * v_i)`, the Shapley value is exactly `w_i * (x_i - baseline_i)`.
    A wrong weighting scheme still satisfies efficiency here but fails this.
    """
    w = [2.0, -3.0, 0.5, 10.0]
    svc = stub(lambda v: sum(wi * vi for wi, vi in zip(w, v)))
    x = [30.0, 20.0, 15.0, 10.0]
    r = svc.explain(x)
    for i, a in enumerate(r.attributions):
        expected = w[i] * (x[i] - SHAP_BASELINE[i])
        assert a.shap_value == pytest.approx(expected, abs=1e-9), a.feature


# ───────────────────────── 2. cost and caching ─────────────────────────


def test_it_makes_exactly_2_to_the_n_distinct_predictions_not_n_times_2_to_the_n_minus_1():
    """The memoisation is load-bearing: it is the difference between 16 calls and 32.

    Each is a billed, CloudTrail-logged InvokeEndpoint, so this is a cost assertion as much
    as a correctness one.
    """
    svc = stub(lambda v: sum(v))
    svc.explain([1, 2, 3, 4])
    distinct = {tuple(c) for c in svc._stub_calls}  # type: ignore[attr-defined]
    assert len(distinct) == 2 ** len(FEATURE_NAMES) == 16
    # No point is predicted twice.
    assert len(svc._stub_calls) == 16  # type: ignore[attr-defined]


# ───────────────────────── 3. the refusals ─────────────────────────


def test_a_wrong_arity_instance_is_REFUSED_before_any_endpoint_call():
    """An instance that does not match the contract must not reach AWS at all."""
    svc = stub(lambda v: 1.0)
    r = svc.explain([1, 2])
    assert r.live is False
    assert r.attributions == []
    assert "expects 4" in (r.note or "")
    assert svc._stub_calls == []  # type: ignore[attr-defined]
    # And the numbers are ABSENT rather than zero: a zeroed attribution set reads as
    # "no feature mattered", which is a finding this input does not support.
    assert r.instance_prediction is None
    assert r.efficiency_gap is None


def test_too_many_features_REFUSES_rather_than_silently_sampling(monkeypatch):
    """"Exact" and "estimated" are different claims, so it declines rather than switching.

    Above the ceiling the right tool is the `shap` library's KernelSHAP. Quietly producing
    a sampled answer under a field documented as exact is the defect.
    """
    monkeypatch.setattr(mod, "FEATURE_NAMES", [f"x{i}" for i in range(MAX_EXACT_FEATURES + 1)])
    svc = stub(lambda v: sum(v))
    r = svc.explain([1] * (MAX_EXACT_FEATURES + 1))
    assert r.live is False
    assert "not affordable" in (r.note or "") or "not affordable" in r.method
    assert svc._stub_calls == []  # type: ignore[attr-defined]


def test_an_endpoint_failure_is_UNMEASURED_not_an_attribution_of_zero():
    """A read failure must never become a flat set of zeroes."""
    def boom(_v):
        raise RuntimeError("endpoint exploded")

    svc = stub(boom)
    r = svc.explain([1, 2, 3, 4])
    assert r.live is False
    assert r.attributions == []
    assert r.instance_prediction is None
    assert r.efficiency_gap is None
    assert "UNMEASURED" in (r.note or "")


# ───────────────────────── 4. the honesty fields ─────────────────────────


def test_the_baseline_is_NOT_claimed_to_be_the_measured_means():
    """Pins the correction, because the original claim was plausible and wrong.

    `SHAP_BASELINE` was documented as "the per-feature MEANS from the real Model Monitor
    baseline". Measured against that same `statistics.json`: the means are
    [24.5, 14.5, 9.5, 6.0] and the baseline is [24, 14, 9, 7] -- f1-f3 truncated and **f4
    wrong by +1.0**, not a rounding of anything. The value is defensible (it is what the
    Clarify config this replaces chose, so the output is comparable); the LABEL was not.

    A reader told "this is the mean" reads an attribution as "deviation from typical",
    which for f4 it is not.
    """
    assert SHAP_BASELINE != MEASURED_FEATURE_MEANS, (
        "if these are now equal, the baseline was snapped to the means -- update the "
        "docblock, which currently explains why they DIFFER"
    )
    # The specific discrepancy, pinned so it cannot be quietly re-rounded.
    assert SHAP_BASELINE[3] == 7.0 and MEASURED_FEATURE_MEANS[3] == 6.0
    # And the docblock must still carry the correction rather than the original claim.
    src = Path(mod.__file__).read_text(encoding="utf-8")
    marker = src.index("CORRECTED 2026-11-16")
    stale = src.index("the per-feature MEANS from the real Model Monitor")
    assert marker < stale, (
        "the superseded claim must appear AFTER its correction; a reader scanning the top "
        "of the block would otherwise take the false version"
    )

    # ─────────────────────────────────────────────────────────────────────────────────
    # ADDED 2026-11-16, AND THIS TEST WAS UNFAILABLE FOR THE DEFECT ITS NAME DESCRIBES.
    #
    # Everything above checks the CONSTANTS and the SOURCE COMMENT. It passed green while
    # the `method` string -- the one the frontend renders, as the Live badge's `title=` via
    # `ProvenanceBadge` -> `DataSourceIndicator` -- said verbatim:
    #
    #     "Baseline is the per-feature means from the Model Monitor statistics.json over
    #      300 records."
    #
    # i.e. the exact claim the test is named after, reaching the screen. The correction had
    # been written into the comment 160 lines above and never into the output. A test whose
    # name is about what the system CLAIMS must assert on what the system EMITS; checking
    # the comment that describes the fix is checking our own notes. Found by a peer agent
    # reading the wire response, not the source.
    # ─────────────────────────────────────────────────────────────────────────────────
    m = stub(lambda v: sum(v)).explain([1, 2, 3, 4]).method
    assert "means from the Model Monitor" not in m, (
        "the rendered provenance is claiming the baseline is the measured means again"
    )
    assert "NOT the per-feature means" in m, (
        "the method must say what the baseline is NOT; a reader who is not told assumes mean"
    )
    # The numbers must be INTERPOLATED from the constants, not retyped in prose -- that is
    # what stops the sentence drifting away from the values a third time.
    assert "'f4': 7" in m and "'f4': 6.0" in m, (
        f"both the baseline and the measured mean for f4 must appear; got: {m[:400]}"
    )
    assert "modelling choice" in m, "a baseline is a choice, not a measurement"


def test_the_baseline_is_RETURNED_because_phi_is_meaningless_without_it():
    """A Shapley value is defined relative to a reference point.

    Returning attributions without the baseline invites a reader to treat them as absolute
    feature importances, which they are not.
    """
    svc = stub(lambda v: sum(v))
    r = svc.explain([1, 2, 3, 4])
    assert r.baseline == list(SHAP_BASELINE)
    for a in r.attributions:
        assert a.baseline_value in SHAP_BASELINE


def test_the_dataset_caveat_is_always_present_and_says_the_features_are_synthetic():
    """The claim this module is most at risk of overstating.

    "SageMaker really computed this" and "this tells you about production" are different
    claims and the first is easy to present as the second. The caveat rides on EVERY
    response, including the refusals, so it cannot be dropped in transit.
    """
    svc = stub(lambda v: sum(v))
    for r in (svc.explain([1, 2, 3, 4]), stub(lambda v: 1.0).explain([1, 2])):
        assert r.dataset_caveat == DATASET_CAVEAT
        assert "synthetic" in r.dataset_caveat
        assert "NOT evidence about a production model" in r.dataset_caveat


def test_the_method_names_the_algorithm_the_cost_and_the_clarify_refusal():
    """`method` is the carried-with-the-number provenance, so it must be specific."""
    svc = stub(lambda v: sum(v))
    m = svc.explain([1, 2, 3, 4]).method
    assert "EXACT" in m
    assert "16" in m, "the coalition count must be stated"
    assert "efficiency" in m.lower()
    assert "Clarify" in m, "the reason this is not a Clarify job must travel with it"
    assert "no sampling" in m.lower() or "No sampling" in m


def test_a_malformed_endpoint_body_RAISES_rather_than_becoming_zero():
    """An unparseable prediction must not flatten an attribution to look unimportant."""
    svc = GovernModelAttributionService(region="us-east-1")

    class _Body:
        @staticmethod
        def read():
            return b"not-a-number"

    svc._runtime = lambda: type(  # type: ignore[method-assign]
        "RT", (), {"invoke_endpoint": staticmethod(lambda **_kw: {"Body": _Body})},
    )()
    # The exception is caught by `explain` and reported as unmeasured -- the point is that
    # it does NOT yield 0.0 and carry on.
    r = svc.explain([1, 2, 3, 4])
    assert r.live is False
    assert r.attributions == []


# ───────────────────── 5. against the REAL endpoint ─────────────────────
#
# The only tests here that need AWS. Marked so a network-less run skips them explicitly
# rather than silently passing -- and note that a skip is NOT a pass: the axiom tests above
# are the real coverage and they run everywhere.


@pytest.mark.skipif(
    not Path(Path.home() / ".aws").exists(), reason="no AWS credentials on this host"
)
def test_the_real_endpoint_satisfies_efficiency_exactly():
    """Measured 2026-11-16: gap 0.0, 16 calls, f1 dominating at +0.859 of +0.976.

    Asserted as the AXIOM rather than as those numbers, so a retrained model does not
    break the test while a broken computation still does.
    """
    try:
        r = GovernModelAttributionService(region="us-east-1").explain([49, 29, 19, 12])
    except Exception as exc:  # pragma: no cover - credentials/network vary
        pytest.skip(f"endpoint unreachable: {type(exc).__name__}")
    if not r.live:
        pytest.skip(f"endpoint did not answer: {r.note}")
    assert r.efficiency_gap == pytest.approx(0.0, abs=1e-9)
    assert r.endpoint_calls == 16
    assert len(r.attributions) == 4
    # The model must actually discriminate, or the explanation is of nothing.
    assert r.instance_prediction is not None and r.baseline_prediction is not None
    assert abs(r.instance_prediction - r.baseline_prediction) > 0.1

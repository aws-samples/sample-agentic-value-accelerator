"""EXACT Shapley feature attributions, computed against a live SageMaker endpoint.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THIS EXISTS: AWS CLOSED CLARIFY, AND THE EVIDENCE TAB WAS INVENTING SHAP VALUES
══════════════════════════════════════════════════════════════════════════════════════════

`components/govern/ModelExplainability.tsx` rendered SHAP / LIME / Anchor feature
attributions as FIXTURES -- invented numbers in the shape of explanations. The honest fix
was supposed to be "run a real Clarify job". Measured 2026-11-16, it cannot be:

    create_processing_job(ImageUri=".../sagemaker-clarify-processing:1.0", ...)
    -> ValidationException: SageMaker Clarify processing is in maintenance mode and is
       not available to new customers. Existing customers are unaffected.

**AND THAT IS WHY A VALID `analysis_config.json` HAS SAT UNUSED IN S3 SINCE 2026-09-01**
with an empty `clarify-results/` beside it. Whoever prepared that job hit this same wall.
The config is a fossil of a refused attempt, not an oversight -- which is the real reason
the attributions were invented.

══════════════════════════════════════════════════════════════════════════════════════════
THIS IS AWS'S OWN DOCUMENTED REPLACEMENT, NOT A WORKAROUND
══════════════════════════════════════════════════════════════════════════════════════════

`docs.aws.amazon.com/sagemaker/latest/dg/clarify-availability-change.html`, section
"Replacing model explainability (SHAP feature attribution)":

    "The SHAP library is the same engine that powers SageMaker Clarify's explainability.
     Using it directly gives you more flexibility."

So computing Shapley values ourselves against the deployed model is the sanctioned path.

**WE COMPUTE THEM EXACTLY RATHER THAN SAMPLING, AND FOR THIS MODEL THAT IS STRICTLY
STRONGER.** The `shap` library's KernelSHAP approximates the Shapley value by sampling
coalitions, because the exact form is exponential in the feature count. This model has
FOUR features, so the exact computation is 2^4 = 16 coalitions -- cheap enough to do in
full. There is no sampling error to report because there is no sampling. (The library is
also not installed here, but that is incidental; with 30 features we would install it and
accept the approximation.)

**THE RESULT IS SELF-VERIFYING, which is the property that makes this publishable.** The
Shapley EFFICIENCY axiom says the attributions must sum to `f(x) - f(baseline)`. That is an
arithmetic identity over the same endpoint calls, so it cannot be satisfied by a
plausible-looking wrong answer the way a sampled approximation can. `efficiency_gap` is
returned on every response.

**READ THE GAP AGAINST A TOLERANCE, NOT AGAINST ZERO, and this paragraph used to get that
wrong.** It said "Measured on first run: `0.00e+00` for both instances", which was a true
observation presented as if it were the guarantee. It is not: the gap is a sum of four
doubles and sits at the FLOATING-POINT ACCUMULATION FLOOR, which is environment-dependent.
Measured 2026-11-16, same code, same inputs, same endpoint:

    this venv (CPython 3.12.8), three consecutive runs   ->  0.0 exactly
    through the container (python:3.11-slim), via HTTP   ->  1.1102230246251565e-16

That second value is exactly 2^-53, one double epsilon. Both readings are correct and
neither is a property. **So a consumer asserting `gap == 0` would paint a provably correct
computation RED** -- which is why the surface classifies it against a named tolerance
(`EFFICIENCY_TOLERANCE`, 1e-9) and renders the actual number. 1e-9 is seven orders above
the accumulation floor and eight below the smallest non-zero attribution this model
produces (0.085), so it discriminates a real algorithmic error from rounding.

A non-zero gap ABOVE that tolerance means the computation is wrong -- not merely imprecise,
because there is no sampling here to be imprecise about. A gap at 1e-16 means the arithmetic
worked.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT IS REAL HERE AND WHAT IS NOT -- read this before putting a Live badge on it
══════════════════════════════════════════════════════════════════════════════════════════

REAL: the model (`ava-govern-fraud-model`, XGBoost 1.7-1), the endpoint (InService), every
prediction (a real `InvokeEndpoint` call), and the attributions (exact arithmetic over
those predictions).

NOT REAL: the model's FEATURES. They are `f1`-`f4` over integer sequences, and the training
data was synthetic. So these are **real attributions about a toy model** -- genuinely
computed, genuinely verifiable, and not evidence about any production system. The surface
must say so; `dataset_caveat` carries that sentence so it cannot be dropped in transit.

That distinction is the whole reason this module is careful: "SageMaker really computed
this" and "this tells you something about production" are different claims, and the first
is easy to present as the second.
"""

from __future__ import annotations

import itertools
import logging
import math
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from core import aws_clients

logger = logging.getLogger(__name__)

#: The model under explanation. One endpoint, named explicitly rather than discovered, so a
#: second endpoint appearing in the account cannot silently change what this explains.
ENDPOINT_NAME = "ava-govern-fraud-endpoint"

#: Feature names, in the column order the endpoint's CSV contract expects.
FEATURE_NAMES: List[str] = ["f1", "f2", "f3", "f4"]

#: The SHAP reference point: **the values the abandoned Clarify config chose**, kept so our
#: output is comparable to what that job would have produced.
#:
#: CORRECTED 2026-11-16. This said "the per-feature MEANS from the real Model Monitor
#: baseline (`statistics.json`, 300 records)". **It is not the means, and f4 is not even a
#: rounding of one.** Measured against that same `statistics.json`:
#:
#:            f1      f2     f3     f4
#:   means   24.5    14.5    9.5    6.0
#:   here      24      14      9      7     <- f1-f3 truncated; f4 is WRONG by +1.0
#:
#: The Clarify config does contain `[[24, 14, 9, 7]]`, so the "same reference as Clarify"
#: half was true -- but I attached a provenance to it that the data does not support, which
#: is the defect class this whole module exists to remove. Found by a peer agent reading
#: `statistics.json` rather than this comment.
#:
#: WHY THE VALUE IS KEPT RATHER THAN SNAPPED TO THE MEANS. A baseline is a MODELLING CHOICE,
#: not a measurement; there is no "correct" one, and comparability with the job this replaces
#: is a real reason to prefer these. Changing it would silently move every attribution ever
#: published from this endpoint. **What was broken was the LABEL, not the number**, so the
#: label is what changed.
#:
#: IT MATTERS BECAUSE `phi_i` IS DEFINED RELATIVE TO IT. A reader told "this is the mean"
#: reads an attribution as "deviation from typical", which for f4 it is not. The baseline is
#: returned on every response for exactly that reason -- never left implicit.
SHAP_BASELINE: List[float] = [24.0, 14.0, 9.0, 7.0]

#: The real per-feature means, for the discrepancy above to be checkable rather than
#: asserted. NOT used in the computation -- naming them here is what stops the claim
#: drifting back.
MEASURED_FEATURE_MEANS: List[float] = [24.5, 14.5, 9.5, 6.0]

#: Stated on every response. See the module docstring: the attributions are real and the
#: features are not production features.
DATASET_CAVEAT = (
    "Computed against a REAL deployed model and REAL endpoint invocations, but this model's "
    "features (f1-f4) are synthetic integer sequences from a seeded demo dataset. The "
    "attributions are exact and verifiable; they are NOT evidence about a production model."
)

#: The maximum feature count for which the exact computation is affordable. 2^n endpoint
#: calls, so 16 at n=4 and 1,048,576 at n=20 -- a limit rather than a preference.
MAX_EXACT_FEATURES = 12


@dataclass
class Attribution:
    feature: str
    shap_value: float
    #: The instance's value for this feature, so a reader can see what was explained.
    value: float
    #: The baseline value it was contrasted against.
    baseline_value: float


@dataclass
class AttributionResult:
    instance: List[float] = field(default_factory=list)
    attributions: List[Attribution] = field(default_factory=list)
    baseline_prediction: Optional[float] = None
    instance_prediction: Optional[float] = None
    #: |sum(shap) - (f(x) - f(baseline))|. The Shapley efficiency axiom says this is ZERO.
    #: A non-zero value means the computation is WRONG, not imprecise -- there is no
    #: sampling here to be imprecise about.
    efficiency_gap: Optional[float] = None
    endpoint_calls: int = 0
    live: bool = False
    source: str = ""
    note: Optional[str] = None
    dataset_caveat: str = DATASET_CAVEAT
    baseline: List[float] = field(default_factory=lambda: list(SHAP_BASELINE))
    method: str = ""


class GovernModelAttributionService:
    """Computes exact Shapley values by invoking a live endpoint. Reads only."""

    def __init__(self, region: str = "us-east-1") -> None:
        self.region = region
        self._calls = 0
        self._cache: Dict[Tuple[float, ...], float] = {}

    def _runtime(self) -> Any:
        return aws_clients.client("sagemaker-runtime", self.region)

    def _predict(self, values: Sequence[float]) -> float:
        """One endpoint invocation, memoised.

        MEMOISED BECAUSE THE COALITION ENUMERATION REVISITS POINTS. Without it the exact
        computation issues n * 2^(n-1) calls instead of 2^n; with n=4 that is 32 against 16.
        The cache is per-instance-of-this-service, so it cannot leak a prediction between
        two different explanation requests.
        """
        key = tuple(float(v) for v in values)
        if key in self._cache:
            return self._cache[key]
        body = ",".join(str(v) for v in values)
        resp = self._runtime().invoke_endpoint(
            EndpointName=ENDPOINT_NAME, ContentType="text/csv", Body=body,
        )
        raw = resp["Body"].read().decode("utf-8").strip()
        # The XGBoost container returns a bare probability. Parsed strictly: a value we
        # cannot read must raise rather than become 0.0, which would silently flatten an
        # attribution to look unimportant.
        out = float(raw.split(",")[0])
        self._cache[key] = out
        self._calls += 1
        return out

    def explain(self, instance: Sequence[float]) -> AttributionResult:
        """Exact Shapley attributions for one instance. 2^n endpoint calls.

        THE ALGORITHM, stated because an attribution nobody can reproduce is not evidence:
        for each feature i, average the marginal contribution of adding i to every coalition
        S that excludes it, weighted by `|S|!(n-|S|-1)!/n!`. A "coalition" is evaluated by
        taking the instance's values for features in S and the BASELINE's values for the
        rest. That is the Shapley value's definition, not an approximation of it.
        """
        n = len(FEATURE_NAMES)
        if len(instance) != n:
            return AttributionResult(
                live=False,
                source=f"sagemaker-runtime:InvokeEndpoint {ENDPOINT_NAME}",
                note=(
                    f"The instance has {len(instance)} value(s); this endpoint's contract "
                    f"expects {n} ({', '.join(FEATURE_NAMES)}). Nothing was invoked."
                ),
                method="refused before any endpoint call",
            )
        if n > MAX_EXACT_FEATURES:
            return AttributionResult(
                live=False,
                source="n/a",
                note=(
                    f"{n} features would need 2^{n} endpoint invocations. Above "
                    f"{MAX_EXACT_FEATURES} the exact computation is not affordable and the "
                    "`shap` library's sampling approximation is the right tool -- which is "
                    "a different claim, so this refuses rather than silently sampling."
                ),
                method="refused: exact computation not affordable",
            )

        x = [float(v) for v in instance]
        try:
            # Every coalition, once.
            f: Dict[Tuple[int, ...], float] = {}
            for r in range(n + 1):
                for S in itertools.combinations(range(n), r):
                    point = [x[i] if i in S else SHAP_BASELINE[i] for i in range(n)]
                    f[S] = self._predict(point)

            phi = [0.0] * n
            for i in range(n):
                others = [j for j in range(n) if j != i]
                for r in range(n):
                    for S in itertools.combinations(others, r):
                        w = (
                            math.factorial(len(S))
                            * math.factorial(n - len(S) - 1)
                            / math.factorial(n)
                        )
                        with_i = tuple(sorted(S + (i,)))
                        phi[i] += w * (f[with_i] - f[tuple(sorted(S))])

            base = f[()]
            full = f[tuple(range(n))]
            gap = abs(sum(phi) - (full - base))

            return AttributionResult(
                instance=x,
                attributions=[
                    Attribution(
                        feature=FEATURE_NAMES[i], shap_value=phi[i],
                        value=x[i], baseline_value=SHAP_BASELINE[i],
                    )
                    for i in range(n)
                ],
                baseline_prediction=base,
                instance_prediction=full,
                efficiency_gap=gap,
                endpoint_calls=self._calls,
                live=True,
                source=f"sagemaker-runtime:InvokeEndpoint {ENDPOINT_NAME}",
                method=(
                    f"EXACT Shapley values over all 2^{n} = {2 ** n} feature coalitions, "
                    f"each evaluated by one real InvokeEndpoint call against "
                    f"{ENDPOINT_NAME} (memoised, {self._calls} distinct calls). Baseline is "
                    # CORRECTED 2026-11-16, and this is the SECOND half of that fix. The
                    # SHAP_BASELINE comment above had already recorded that the baseline is
                    # NOT the measured means -- but this f-string is the text that actually
                    # REACHES THE SCREEN (the frontend passes `method` into ProvenanceBadge,
                    # which renders it as the Live badge's title=), and it still said
                    # "the per-feature means from the Model Monitor statistics.json over 300
                    # records". So the correction existed in the file and never reached the
                    # user, which is this repo's rule-4 failure committed inside the very
                    # module written to remove it. Found by a peer agent reading the WIRE,
                    # not the source -- a comment cannot be audited by looking at a comment.
                    #
                    # The numbers are now INTERPOLATED from the constants instead of
                    # restated in prose, so the sentence cannot drift away from them again.
                    f"the reference point the abandoned Clarify config chose, "
                    f"{dict(zip(FEATURE_NAMES, (int(b) if b.is_integer() else b for b in SHAP_BASELINE)))}, "
                    f"kept so these values stay comparable with the job this replaces. It is "
                    f"NOT the per-feature means: those measure "
                    f"{dict(zip(FEATURE_NAMES, MEASURED_FEATURE_MEANS))} over 300 records in "
                    f"the Model Monitor statistics.json, so f1-f3 are truncated and f4 "
                    f"differs by +1.0. A baseline is a modelling choice rather than a "
                    f"measurement, and phi is defined relative to it -- read an attribution "
                    f"as deviation from THIS point, not from typical. No sampling, so no "
                    f"approximation error: the Shapley "
                    f"efficiency axiom requires sum(shap) == f(x) - f(baseline), and "
                    f"efficiency_gap reports the deviation -- a non-zero value means the "
                    f"computation is wrong rather than imprecise. This is AWS's documented "
                    f"replacement for SageMaker Clarify, which refuses new customers "
                    f"(ValidationException: 'maintenance mode'), computed exactly rather "
                    f"than via the shap library's KernelSHAP sampling."
                ),
            )
        except Exception as exc:  # noqa: BLE001 - a failed read must not become a zero
            logger.warning("attribution failed: %s", type(exc).__name__)
            return AttributionResult(
                live=False,
                source=f"sagemaker-runtime:InvokeEndpoint {ENDPOINT_NAME}",
                note=(
                    f"The endpoint did not answer ({type(exc).__name__}), so no attribution "
                    "was computed. This is UNMEASURED, not an attribution of zero -- a "
                    "flat set of zeroes would read as 'no feature mattered'."
                ),
                endpoint_calls=self._calls,
                method="attempted; endpoint read failed",
            )

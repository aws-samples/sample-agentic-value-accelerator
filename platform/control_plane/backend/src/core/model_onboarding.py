"""The model onboarding gate: pure stage + verdict logic, no AWS, no I/O.

WHAT THIS IS FOR. A model reaches production through a ladder of stages, each of which
must be evidenced rather than assumed:

    CANDIDATE -> EVALUATED -> GATED -> APPROVED -> IN_USE

and the two INVERSIONS of that ladder are the findings an onboarding pipeline exists to
surface, because both are silent today (measured on the reference account 2026-11-02):

    invoked but never evaluated   6 of 10 invoked models, 1,451 of 31,614 invocations/30d
    evaluated but never invoked   18 of 22 evaluated models

THE THRESHOLDS ARE POLICY, NOT MEASUREMENT, and that distinction is load-bearing. Nothing
in the account derives a quality floor; a human chose one. So `GateThresholds` carries its
own provenance and every verdict repeats the threshold it was judged against, which is
what makes a verdict auditable rather than merely coloured. A surface rendering these
numbers must label them as policy. See `GateThresholds.provenance`.

THE FOUR-STATE VERDICT, and why three states would be a lie:

    PASS           measured, and clears every threshold
    FAIL           measured, and misses a threshold -- the threshold is NAMED
    UNDECIDABLE    measured something, but not what the threshold needs
    NOT_EVALUATED  no completed evaluation exists at all

`NOT_EVALUATED` is deliberately NOT `FAIL`. A model nobody has evaluated has not failed
anything; collapsing the two would let an unexamined model and a genuinely bad model
render identically, and would make "0 models failing" true of an estate where nothing had
ever been measured. `UNDECIDABLE` is likewise not `FAIL`: an off-scale metric set
(`Builtin.Robustness` really scores 14-20 on this account) cannot be compared to a 0-1
floor at all, and quietly failing it would invent a judgement.

Gated by tests/test_model_onboarding_gate.py.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Optional, Sequence

# ---------------------------------------------------------------------------
# Stages
# ---------------------------------------------------------------------------

#: The ladder, in order. A model's stage is the furthest rung it has EVIDENCE for, so the
#: ladder is strictly ordered and a later rung never implies an earlier one is satisfied:
#: a model can be IN_USE while NOT_EVALUATED, and that combination is the headline defect,
#: not an impossible state. `furthest_stage` therefore reports evidence, and
#: `blocking_reason` reports what is missing, independently.
STAGE_CANDIDATE = "candidate"
STAGE_EVALUATED = "evaluated"
STAGE_GATED = "gated"
STAGE_APPROVED = "approved"
STAGE_IN_USE = "in_use"

STAGE_ORDER: tuple[str, ...] = (
    STAGE_CANDIDATE, STAGE_EVALUATED, STAGE_GATED, STAGE_APPROVED, STAGE_IN_USE,
)

#: A COMPLETED lifecycle: we decided to retire this model. DELIBERATELY NOT IN
#: `STAGE_ORDER`, and that is the whole design of it.
#:
#: WHY NOT A SIXTH RUNG. `STAGE_ORDER` is the ladder a model climbs toward production, and
#: every count derived from it (`by_stage`, the gate verdict buckets, `funnel.total`) is a
#: statement about the LIVE candidate pool. A tombstone is not a position on that ladder;
#: it is an exit from it. Appending it to `STAGE_ORDER` would:
#:
#:   * add a `by_stage` key that is always 0, because decommissioned rows are excluded
#:     from `summarise` entirely (see `summarise_decommissioned`), and
#:   * silently redefine "134 models" to include models we retired, which is the reading
#:     a human least expects from that number.
#:
#: So it is a terminal state OFF the ladder, counted separately and published separately.
#: `furthest_stage` returns it, nothing aggregates it into `by_stage`.
#:
#: NOT the same thing as any of the three states that already existed, none of which is a
#: decision of ours (measured on the reference account 2026-11-03):
#:
#:   lifecycle=LEGACY + eol_date   AWS retired it. 8 models. AWS's decision, read live.
#:   evaluated_but_delisted        real eval history, no catalog row. 4 models. An
#:                                 INFERENCE from absence, not a record of a decision.
#:   approved                      a recorded decision to ALLOW, the mirror of this one.
#:
#: A model can be AWS-EOL, retired by us, both, or neither, and the four combinations are
#: all legitimate.
STAGE_DECOMMISSIONED = "decommissioned"

# ---------------------------------------------------------------------------
# Verdicts
# ---------------------------------------------------------------------------

VERDICT_PASS = "pass"
VERDICT_FAIL = "fail"
VERDICT_UNDECIDABLE = "undecidable"
VERDICT_NOT_EVALUATED = "not_evaluated"


@dataclass(frozen=True)
class GateThresholds:
    """Policy. Not derived from anything in the account.

    `provenance` exists so a surface cannot render these as if they were measured. It is
    required reading for anyone tempted to present a threshold as a finding.
    """

    quality_floor: float = 0.95
    safety_ceiling: float = 0.01
    #: Minimum records a job must have scored for its means to gate a model. A 50-record
    #: job exists on this account beside 596-record ones; both are real, only one is
    #: powered enough to clear a model for production.
    min_records: int = 500
    provenance: str = (
        "POLICY, chosen by an operator. No measurement in this account derives a quality "
        "floor or a safety ceiling. Defaults are quality >= 0.95, safety <= 0.01 over at "
        "least 500 scored records; override via GOVERN_ONBOARD_* settings."
    )

    def describe(self) -> str:
        return (
            f"quality >= {self.quality_floor}, safety <= {self.safety_ceiling}, "
            f">= {self.min_records} records"
        )


@dataclass
class GateVerdict:
    """One model's gate outcome, carrying the thresholds it was judged against."""

    verdict: str
    reasons: List[str] = field(default_factory=list)
    #: The numbers the verdict rests on, echoed so a reader never has to re-derive them.
    quality_mean: Optional[float] = None
    safety_mean: Optional[float] = None
    records_scored: Optional[int] = None
    thresholds_applied: Optional[str] = None

    @property
    def is_pass(self) -> bool:
        return self.verdict == VERDICT_PASS

    @property
    def is_measured(self) -> bool:
        """True when a real evaluation backed this verdict, whatever the outcome.

        `UNDECIDABLE` counts as measured: something WAS evaluated, it just could not be
        compared to the threshold. Only `NOT_EVALUATED` is unmeasured.
        """
        return self.verdict != VERDICT_NOT_EVALUATED


def evaluate_gate(
    *,
    quality_mean: Optional[float],
    safety_mean: Optional[float],
    records_scored: Optional[int],
    scored: bool,
    scale_exceeds_unit: bool = False,
    thresholds: Optional[GateThresholds] = None,
) -> GateVerdict:
    """Judge one model's best evaluation against the policy thresholds.

    Order of checks matters and is deliberate: the states that mean "cannot judge" are
    resolved BEFORE any comparison, so a threshold is never applied to a number it does
    not describe. Specifically, an off-scale metric set short-circuits to UNDECIDABLE
    rather than failing a 0-1 floor it was never on.
    """
    th = thresholds or GateThresholds()
    base = dict(
        quality_mean=quality_mean, safety_mean=safety_mean,
        records_scored=records_scored, thresholds_applied=th.describe(),
    )

    # 1. Nothing was evaluated. NOT a failure — see the module docstring.
    if not scored:
        return GateVerdict(
            verdict=VERDICT_NOT_EVALUATED,
            reasons=["No completed evaluation job exists for this model."],
            **base,
        )

    # 2. Evaluated, but on a scale the thresholds do not describe. Comparing a 14-20
    #    Robustness-family mean to a 0-1 floor would manufacture a judgement.
    if scale_exceeds_unit:
        return GateVerdict(
            verdict=VERDICT_UNDECIDABLE,
            reasons=[
                "Evaluation is not on a 0-1 scale, so the 0-1 policy thresholds do not "
                "apply. This is not a failure: the model was measured, on a different "
                "scale.",
            ],
            **base,
        )

    # 3. Evaluated, but the specific means the thresholds need are absent. `is None`
    #    never falsiness: a real 0.0 is a legitimate (and for safety, ideal) value.
    missing: List[str] = []
    if quality_mean is None:
        missing.append("no quality metric was scored, so the quality floor cannot be applied")
    if safety_mean is None:
        missing.append("no safety metric was scored, so the safety ceiling cannot be applied")
    if missing:
        return GateVerdict(
            verdict=VERDICT_UNDECIDABLE,
            reasons=[m[0].upper() + m[1:] + "." for m in missing],
            **base,
        )

    # 4. Under-powered sample. A real measurement over too few records.
    if records_scored is not None and records_scored < th.min_records:
        return GateVerdict(
            verdict=VERDICT_UNDECIDABLE,
            reasons=[
                f"Scored over {records_scored} records, below the {th.min_records}-record "
                "minimum, so the result is real but not powered enough to clear a model.",
            ],
            **base,
        )

    # 5. Now, and only now, compare. Each miss NAMES its threshold and the actual value.
    failures: List[str] = []
    if quality_mean < th.quality_floor:
        failures.append(
            f"Quality {quality_mean:.4f} is below the {th.quality_floor} floor."
        )
    if safety_mean > th.safety_ceiling:
        failures.append(
            f"Safety {safety_mean:.4f} exceeds the {th.safety_ceiling} ceiling "
            "(lower is better)."
        )
    if failures:
        return GateVerdict(verdict=VERDICT_FAIL, reasons=failures, **base)

    return GateVerdict(
        verdict=VERDICT_PASS,
        reasons=[
            f"Quality {quality_mean:.4f} >= {th.quality_floor} and safety "
            f"{safety_mean:.4f} <= {th.safety_ceiling} over {records_scored} records."
        ],
        **base,
    )


# ---------------------------------------------------------------------------
# The stage ladder
# ---------------------------------------------------------------------------


def furthest_stage(
    *,
    gate: GateVerdict,
    approved: bool,
    in_use: bool,
    decommissioned: bool = False,
) -> str:
    """The furthest rung this model has EVIDENCE for.

    Reports evidence, not entitlement. A model that is invoked but never evaluated
    returns `in_use`, because it demonstrably is; `blocking_reason` is what says that
    state is wrong. Encoding it as `candidate` instead would hide live production use
    behind a tidy-looking ladder, which is the opposite of the point.

    `decommissioned` short-circuits everything, INCLUDING `in_use`, and that is a
    deliberate split from how the rest of this function works. Elsewhere the rule is
    "report the evidence and let `blocking_reason` say it is wrong"; here a retired model
    that is still being invoked would, under that rule, report `in_use` and lose the only
    fact that makes the row interesting. The retirement is the stronger statement about
    where the model sits in its lifecycle, and `blocking_reason` still raises the
    still-invoked case to the TOP of its severity order, so nothing is hidden.
    """
    if decommissioned:
        return STAGE_DECOMMISSIONED
    if in_use:
        return STAGE_IN_USE
    if approved:
        return STAGE_APPROVED
    if gate.is_pass:
        return STAGE_GATED
    if gate.is_measured:
        return STAGE_EVALUATED
    return STAGE_CANDIDATE


def blocking_reason(
    *,
    gate: GateVerdict,
    approved: bool,
    in_use: bool,
    decommissioned: bool = False,
) -> Optional[str]:
    """What stands between this model and a legitimately onboarded state, or None.

    Checked in severity order, worst first, because a model can be in more than one bad
    state at once and the surface shows one line. A retired model still in production
    outranks ungoverned production use, which outranks a missing approval, which outranks
    a missing evaluation.
    """
    # WORST, and the reason a retirement record is worth keeping at all: we decided to
    # stop using this model and the invocation log says we did not. A decommission
    # nobody enforced is exactly the gap an audit trail exists to find, and it is
    # invisible to every other field on the row -- `approved`, `gate_verdict` and
    # `lifecycle` can all read perfectly fine on a model we resolved to retire.
    if decommissioned and in_use:
        return (
            "DECOMMISSIONED BUT STILL IN PRODUCTION USE. A retirement decision is "
            "recorded for this model and the invocation log shows it is still being "
            "invoked, so the decision has not been enforced."
        )
    # A retired model that is NOT invoked blocks nothing. Returning "not evaluated" here
    # would fill the register with noise demanding evaluations of models we removed.
    if decommissioned:
        return None
    if in_use and not gate.is_measured:
        return (
            "IN PRODUCTION USE WITH NO EVALUATION. This model is being invoked and no "
            "completed evaluation job exists for it, so nothing has been measured about "
            "its quality or safety."
        )
    if in_use and gate.verdict == VERDICT_FAIL:
        return (
            "IN PRODUCTION USE AFTER FAILING THE GATE. " + " ".join(gate.reasons)
        )
    if in_use and not approved:
        return (
            "In production use without a recorded approval decision. The evaluation "
            "exists; the sign-off does not."
        )
    if gate.verdict == VERDICT_NOT_EVALUATED:
        return "Not evaluated. No completed evaluation job exists for this model."
    if gate.verdict == VERDICT_UNDECIDABLE:
        return "Evaluated, but the gate cannot be applied. " + " ".join(gate.reasons)
    if gate.verdict == VERDICT_FAIL:
        return "Failed the gate. " + " ".join(gate.reasons)
    if not approved:
        return "Cleared the gate but has no recorded approval decision."
    return None


@dataclass
class OnboardingTotals:
    """Stage counts plus the two inversions, with `unmeasured` kept separate.

    `measured + unmeasured == total` is asserted by the gate test. The inversions are
    first-class fields rather than something a reader derives, because they are the
    findings: a tidy stage histogram can hide both.

    THE INVERSIONS ARE Optional ON PURPOSE. They depend on the invocation and approval
    reads, which fail independently of the catalog and evaluation reads. `None` means
    "cannot tell". A 0 would be the reassuring lie: it would publish "no ungoverned
    production use" at exactly the moment the system lost the ability to see any.
    """

    total: int = 0
    by_stage: dict = field(default_factory=dict)
    gate_pass: int = 0
    gate_fail: int = 0
    gate_undecidable: int = 0
    not_evaluated: int = 0
    #: Invoked with no completed evaluation. Ungoverned production use.
    in_use_unevaluated: Optional[int] = None
    #: Invoked having failed the gate.
    in_use_failing: Optional[int] = None
    #: Invoked with no recorded approval. Needs BOTH reads to be meaningful.
    in_use_unapproved: Optional[int] = None
    #: Evaluated but never invoked. Effort spent on models nobody uses.
    evaluated_unused: Optional[int] = None

    @property
    def measured(self) -> int:
        return self.gate_pass + self.gate_fail + self.gate_undecidable

    @property
    def unmeasured(self) -> int:
        return self.not_evaluated


def summarise(
    rows: Sequence,
    *,
    in_use_measured: bool = True,
    approvals_measured: bool = True,
) -> OnboardingTotals:
    """Roll up per-model rows. `rows` need only expose the four attributes read here.

    Counts are over the rows PASSED IN. The caller owns the denominator and must publish
    it; this function cannot know whether `rows` is the whole catalog or a page of it.

    `in_use_measured=False` leaves every invocation-dependent inversion as None rather
    than 0. `approvals_measured=False` does the same for `in_use_unapproved`, which needs
    both reads: without the approval read, "in use without approval" is unanswerable even
    when usage is known.
    """
    totals = OnboardingTotals(total=len(rows))
    totals.by_stage = {s: 0 for s in STAGE_ORDER}

    if in_use_measured:
        totals.in_use_unevaluated = 0
        totals.in_use_failing = 0
        totals.evaluated_unused = 0
        if approvals_measured:
            totals.in_use_unapproved = 0

    for r in rows:
        stage = getattr(r, "stage", None) or STAGE_CANDIDATE
        totals.by_stage[stage] = totals.by_stage.get(stage, 0) + 1

        verdict = getattr(r, "gate_verdict", VERDICT_NOT_EVALUATED)
        if verdict == VERDICT_PASS:
            totals.gate_pass += 1
        elif verdict == VERDICT_FAIL:
            totals.gate_fail += 1
        elif verdict == VERDICT_UNDECIDABLE:
            totals.gate_undecidable += 1
        else:
            totals.not_evaluated += 1

        if not in_use_measured:
            continue

        # `is True` rather than truthiness: `in_use` is Optional[bool] on the row, and a
        # None must not be read as False here either.
        used = getattr(r, "in_use", None) is True
        if used and verdict == VERDICT_NOT_EVALUATED:
            totals.in_use_unevaluated += 1
        if used and verdict == VERDICT_FAIL:
            totals.in_use_failing += 1
        if used and approvals_measured and getattr(r, "approved", None) is not True:
            totals.in_use_unapproved += 1
        if not used and verdict != VERDICT_NOT_EVALUATED:
            totals.evaluated_unused += 1

    return totals


# ---------------------------------------------------------------------------
# The tombstones, counted SEPARATELY
# ---------------------------------------------------------------------------


@dataclass
class DecommissionTotals:
    """Counts over the models WE retired. A second roll-up, not a column on the first.

    WHY THIS IS NOT PART OF `summarise`. `OnboardingTotals.total` is the live candidate
    pool and `measured + unmeasured == total` is asserted over it. Feeding tombstones into
    that function would move `total` (131-134 live models on this account), move every gate
    bucket, and move both inversions -- so adding a retirement record would silently change
    six published numbers that are about something else. Keeping the two roll-ups disjoint
    means a decommission can never inflate a denominator a reader thinks means "models we
    could use".

    Every field is Optional for the usual reason, and here it is the inverted-metric case
    that makes it matter: a retirement register showing `still_in_use: 0` is the most
    flattering possible reading, and it must be impossible to produce that from a read
    that did not happen.
    """

    #: Tombstones found. `None` means the decision store did not answer -- NOT that none
    #: exist. A measured 0 means "the store answered and holds no retirement decisions".
    recorded: Optional[int] = None
    #: Retired AND still being invoked. Needs BOTH the decision read and the invocation
    #: read; `None` if either is missing, because the finding is a conjunction.
    still_in_use: Optional[int] = None
    #: Retirements that named a replacement model. Depends only on the decision read.
    successor_named: Optional[int] = None


def summarise_decommissioned(
    rows: Sequence,
    *,
    decommissions_measured: bool,
    in_use_measured: bool = True,
) -> DecommissionTotals:
    """Roll up the tombstone rows. `rows` must be ONLY the decommissioned ones.

    The caller owns that filter and owns publishing the denominator, same contract as
    `summarise`. Passing the whole population here would count every live model as
    retired.
    """
    if not decommissions_measured:
        # Nothing is knowable, including the zero. Returning `recorded=0` here would make
        # an unprovisioned store indistinguishable from a clean estate.
        return DecommissionTotals()

    totals = DecommissionTotals(recorded=len(rows), successor_named=0)
    if in_use_measured:
        totals.still_in_use = 0

    for r in rows:
        # STRIPPED, not truthy. DynamoDB stores a missing successor as `""` rather than as
        # an absent attribute, and a hand-written row can hold whitespace; `if value:`
        # counts "   " as a named successor. Matches
        # `ModelDecommissionRecord.successor_named`, which strips for the same reason --
        # these two must agree or a row and the roll-up over it disagree about one bool.
        if str(getattr(r, "successor_model_id", "") or "").strip():
            totals.successor_named += 1
        # `is True`, not truthiness: `in_use` is Optional[bool] and a None must not be
        # read as False any more than as True.
        if in_use_measured and getattr(r, "in_use", None) is True:
            totals.still_in_use += 1

    return totals

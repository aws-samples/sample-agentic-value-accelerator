"""The use-case RISK TIERING methodology: ten factors, four tiers, five control dimensions.

THIS IS THE OPERATOR'S OWN MODEL, AND IT IS NOT AVA'S EXISTING SCORING
---------------------------------------------------------------------
`models/prioritization.py` already computes two numbers that look like this one and are
not: `computed.composite` is a WEIGHTED MEAN over six dimensions, and `computed.risk_score`
is `likelihood x impact` (`(6 - min(risk scores)) * (6 - min(two others))`). Neither is the
rule below, and the difference is the whole point of this module:

  RULE 1 - "Highest factor score sets Tiers 1 to 3."  A **MAX** over the factor scores.
  Not a mean, not a weighted composite, and deliberately not forgiving: a single factor at
  the top of its scale drives the whole tier, because the control set has to cover the
  WORST thing the system does, not its average. Averaging ten factors is how a use case
  that moves money lands in the same control band as one that drafts meeting notes.

  RULE 2 - Tier 4 is a **QUALIFYING PREDICATE**, not a score threshold. Verbatim from the
  source: *"Tier 4: acts on money, credit or accounts, hard to undo, no approval per
  action."* Three conditions, conjoined. A use case meeting all three is Tier 4 whatever
  its factor scores say, and a use case not meeting them CANNOT reach Tier 4 by scoring
  alone - which is why `tier_from_max_score` below tops out at Tier 3. Collapsing this into
  a cutoff ("max >= 4 is critical") would both over-tier a sensitive read-only assistant
  and under-tier a payment agent whose other nine factors are unremarkable.

The two rules are therefore DIFFERENT KINDS of rule, applied in a fixed order, and both are
published by `GET /govern/use-case-portfolio/tiering/methodology` so a UI cannot imply a
third one.

THE TEN FACTOR NAMES ARE PROVISIONAL AND SAY SO
-----------------------------------------------
The operator supplied the tier table and the two rules. The canonical ten factor NAMES were
not supplied. They are therefore declared here as DATA - `RISK_FACTORS`, a module-level
tuple of descriptors - rather than as code, because the source explicitly invites
recalibration: *"GRC team starting point: calibrate factors, tiers and controls to your risk
appetite and policy."*

Every seeded factor cites evidence from THIS repository (see each descriptor's `evidence`
field, and the enumeration below). `FACTOR_SET_PROVENANCE` marks the whole set
`PROVISIONAL / needs operator confirmation` and every response that carries a tier carries
that provenance with it, so nothing can mistake a derived tier for a signed methodology.

**A CITATION JUSTIFIES THE DIMENSION. IT IS NOT A DERIVATION RULE.** Nothing in this module
reads a `UseCase` field and turns it into a factor score. Three bands of `AutomationScope`
do not map onto four levels of `AutonomyScopeLevel` anywhere in this repo, and
`AutonomyScopeLevel`'s own docstring records why inventing such a mapping is wrong: it
"would manufacture a level the operator never chose". The same objection applies to deriving
a 1-3 factor score from a 3-value enum, so factors are SCORED BY A PERSON and an unscored
factor stays unscored.

WHERE EACH SEEDED FACTOR COMES FROM
-----------------------------------
  1. `acts_on_money_credit_or_accounts` - named verbatim in the source's own Tier 4 row.
  2. `hard_to_undo`                     - named verbatim in the source's own Tier 4 row.
  3. `no_approval_per_action`           - named verbatim in the source's own Tier 4 row, and
     the negation of the Tier 3 POLICIES cell "one approval per action".
  4. `automation_scope`      - `models/prioritization.py` `AutomationScope`.
  5. `autonomy_scope`        - `models/prioritization.py` `AutonomyScopeLevel` (AWS Agentic
     AI Security Scoping Matrix L1-L4).
  6. `deployment_blast_radius` - `models/prioritization.py` `DeploymentEnvironment`, whose
     docstring cites HKMA Principle R.4 materiality as the reason it exists.
  7. `data_sensitivity`      - `RiskGovernanceScores.data_privacy_security`, plus
     `services/govern_data_sensitivity_service.py`, which exists to measure it.
  8. `consumer_impact`       - `BusinessValueScores.customer_experience`, plus the source's
     own Tier 3 calibration example "customer messages".
  9. `integration_depth`     - `models/prioritization.py` `IntegrationDepth`.
 10. `output_reliability`    - `RiskGovernanceScores.model_reliability` and
     `ethical_bias_risk`, and the TESTING control dimension that exists to bound them.

Two further candidates were CONSIDERED AND NOT SEEDED, named in
`FACTORS_CONSIDERED_AND_NOT_SEEDED` with their reasons and published by the methodology
route. An unexplained omission from a ten-item set is indistinguishable from an oversight.

UNSCORED IS NOT ZERO, AND THIS IS A MEASURED HAZARD HERE
--------------------------------------------------------
All 10 use cases on the reference estate have every one of their 26 existing sub-scores
sitting at the prioritization model's default of 3 (measured 2026-11-24, recorded on
`UseCasePortfolioRow.scoring_is_default`). So a scoring model that reads a default as data
reports a confident tier for a form nobody has touched. Consequently:

  * a factor with no score is **unscored** - never 0, never the scale minimum,
  * a tier computed with any factor unscored is **provisional**, and the response lists the
    missing factors by id,
  * a provisional tier is a **FLOOR**: scoring the missing factors can only raise it,
    because the rule is a max. That is said in `ComputedTier.rule_note` rather than left
    for a reader to work out.

THE TIER RECORD IS AN EVIDENCE ARTIFACT, NOT A VIEW
---------------------------------------------------
The operator's evidence taxonomy requires, for the Risk domain: *"2.2 - Tier record with its
ten factor scores, approver and date"*. So `UseCaseTierRecord` carries all ten factor scores
(all ten KEYS, with `null` for an unscored one - absence would be indistinguishable from a
dropped field), the derived tier, the approver and the date, and it is PERSISTED rather than
recomputed on read. `approver` and `recorded_at` are required with no defaults on purpose: a
tier that cannot be shown with the scores that produced it and who signed it is not
evidence, and a server-defaulted date is a date nobody observed.
"""

from __future__ import annotations

import hashlib
from datetime import datetime, timedelta
from enum import Enum, IntEnum
from typing import Any, Dict, FrozenSet, List, Mapping, Optional, Tuple

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# ───────────────────────────── the four tiers ─────────────────────────────


class RiskTier(IntEnum):
    """The four tiers. An IntEnum so "higher tier" is an ordering, not a string compare.

    The numbers are the operator's own ("Tier 1 Low" ... "Tier 4 Critical"), which is also
    what makes RULE 1 expressible as an identity: a factor scored 3 sets Tier 3. See
    `tier_from_max_score`.
    """

    TIER_1_LOW = 1
    TIER_2_MODERATE = 2
    TIER_3_HIGH = 3
    TIER_4_CRITICAL = 4


#: Display labels, exactly as the source table heads its columns. Kept as data so a UI does
#: not invent its own ("Severe", "Red"), which is how two surfaces end up naming one tier
#: two different things.
TIER_LABELS: Dict[RiskTier, str] = {
    RiskTier.TIER_1_LOW: "Tier 1 Low",
    RiskTier.TIER_2_MODERATE: "Tier 2 Moderate",
    RiskTier.TIER_3_HIGH: "Tier 3 High",
    RiskTier.TIER_4_CRITICAL: "Tier 4 Critical",
}

#: Every tier, in order. Derived from the enum so a fifth tier cannot be added to one of
#: these structures and forgotten in the others.
ALL_TIERS: Tuple[RiskTier, ...] = tuple(sorted(RiskTier))

#: The tiers RULE 1 can reach. Tier 4 is deliberately absent: it is reachable only through
#: the qualifying predicate, and this frozenset is what makes that structural rather than a
#: comment. See `tier_from_max_score`.
TIERS_REACHABLE_BY_SCORE: FrozenSet[RiskTier] = frozenset(
    {RiskTier.TIER_1_LOW, RiskTier.TIER_2_MODERATE, RiskTier.TIER_3_HIGH}
)

#: The factor scale. THREE LEVELS, matching RULE 1 exactly: the highest factor score sets
#: Tiers 1 to 3, so the score and the tier it sets are the same number and no mapping table
#: can drift between them. The scale is published per factor (`RiskFactor.scale`) with
#: factor-specific anchors, because "3" means something different for data sensitivity than
#: it does for reversibility.
FACTOR_SCORE_MIN = 1
FACTOR_SCORE_MAX = 3


# ───────────────────────── the five control dimensions ─────────────────────────


class ControlDimension(str, Enum):
    """The five dimensions a tier SETS. The tier is the input; these are the output."""

    APPROVER = "approver"
    OVERSIGHT = "oversight"
    POLICIES = "policies"
    TESTING = "testing"
    REVALIDATION = "revalidation"


#: THE CUMULATIVE PAIR. The source table puts a leading `+` on tiers 2-4 for POLICIES and
#: TESTING, meaning each tier ADDS to the one below; the other three dimensions REPLACE.
#: Modelled explicitly - tier N's effective set is the union of tiers 1..N - rather than by
#: copying a `+` into a display string, because a `+` in a string is a note to a human and
#: this has to be a set a UI can render and a gate can count.
CUMULATIVE_DIMENSIONS: FrozenSet[ControlDimension] = frozenset(
    {ControlDimension.POLICIES, ControlDimension.TESTING}
)

#: APPROVER - who signs the tier off. Replaces, not cumulative: a Tier 3 use case is
#: approved by the AI governance committee INSTEAD of by the business owner.
_APPROVER: Dict[RiskTier, str] = {
    RiskTier.TIER_1_LOW: "Business owner",
    RiskTier.TIER_2_MODERATE: "AI risk (2nd line)",
    RiskTier.TIER_3_HIGH: "AI governance committee",
    RiskTier.TIER_4_CRITICAL: "Committee, CRO signs off",
}

#: OVERSIGHT - the human posture while it runs. Replaces: "overseer on duty halts it live"
#: supersedes "a person reviews output" rather than being done as well as it.
_OVERSIGHT: Dict[RiskTier, str] = {
    RiskTier.TIER_1_LOW: "A person reviews output",
    RiskTier.TIER_2_MODERATE: "Approval of consequential actions",
    RiskTier.TIER_3_HIGH: "Named overseers can override or stop it",
    RiskTier.TIER_4_CRITICAL: "Overseer on duty halts it live",
}

#: POLICIES - CUMULATIVE. Each tier's cell is split into discrete items on its commas, so a
#: control set is a list of controls rather than one sentence: a reader has to be able to
#: tick them off, and a renderer has to be able to show which tier introduced which. The
#: source's leading `+` is NOT carried into the text - it is expressed by
#: `effective_controls` resolving tiers 1..N.
_POLICY_ADDITIONS: Dict[RiskTier, Tuple[str, ...]] = {
    RiskTier.TIER_1_LOW: ("Read-only allow-list; all else denied",),
    RiskTier.TIER_2_MODERATE: (
        "Role-scoped permits",
        "Input limits",
        "Recorded approval",
    ),
    RiskTier.TIER_3_HIGH: (
        "Forbid rules",
        "One approval per action",
        "Screens",
        "Stop-all",
    ),
    RiskTier.TIER_4_CRITICAL: (
        "Session totals",
        "Lapsing write access",
        "Staffed hours",
    ),
}

#: TESTING - CUMULATIVE, for the same reason and in the same shape. Note what this means at
#: Tier 4: "Rehearsed containment" is the only ADDITION, but the effective set still
#: includes evaluations with thresholds, repeated runs, red team and independent validation.
#: A non-cumulative reading would publish a critical use case as needing one test.
_TESTING_ADDITIONS: Dict[RiskTier, Tuple[str, ...]] = {
    RiskTier.TIER_1_LOW: ("Evaluations with thresholds",),
    RiskTier.TIER_2_MODERATE: ("Repeated runs", "Red team"),
    RiskTier.TIER_3_HIGH: ("Independent validation",),
    RiskTier.TIER_4_CRITICAL: ("Rehearsed containment",),
}

#: REVALIDATION - who re-checks it and how often. Replaces: Tier 4 is six-monthly INSTEAD
#: of annually, and a cumulative reading would nonsensically require both cadences.
#:
#: STRUCTURED AS (REVIEWER, INTERVAL_MONTHS) AND THE PROSE IS DERIVED FROM IT, not stored
#: beside it. The operator's table states this dimension as a phrase ("Owner, annually"),
#: and a phrase cannot answer "when is this use case next due" - which is the whole point
#: of publishing a cadence. The obvious move is to add a parallel dict of intervals, and
#: that is exactly the duplicated-registry shape this repo keeps getting burned by: two
#: copies with nothing making them agree, so a calibration edit to one leaves the other
#: silently stating a different cadence. One source, prose derived, and
#: `test_the_derived_prose_is_byte_identical_to_the_operators_table` pins every string
#: against the operator's own wording so the derivation cannot quietly reword the table.
_REVALIDATION_PARTS: Dict[RiskTier, Tuple[str, int]] = {
    RiskTier.TIER_1_LOW: ("Owner", 12),
    RiskTier.TIER_2_MODERATE: ("AI risk", 12),
    RiskTier.TIER_3_HIGH: ("Independent", 12),
    RiskTier.TIER_4_CRITICAL: ("Independent", 6),
}

#: How an interval in months is said in the operator's table. A map rather than a format
#: string, because "annually" and "6-monthly" are not two renderings of one pattern - and an
#: interval with no agreed phrasing must RAISE here rather than invent one, since a cadence
#: nobody wrote down is a control nobody agreed to.
_INTERVAL_PROSE: Dict[int, str] = {
    6: "6-monthly",
    12: "annually",
}


def _revalidation_statement(reviewer: str, interval_months: int) -> str:
    """The operator's own phrasing for a cadence. Raises on an unphrased interval."""
    if interval_months not in _INTERVAL_PROSE:
        raise KeyError(
            f"no agreed phrasing for a {interval_months}-month cadence. Add it to "
            "_INTERVAL_PROSE with the operator's own wording rather than generating one."
        )
    return f"{reviewer}, {_INTERVAL_PROSE[interval_months]}"

#: CALIBRATION EXAMPLES, carried verbatim because they are how an operator sanity-checks a
#: tier. A tier table without them is a table of adjectives: "High" is unfalsifiable,
#: "credit decisions an officer signs" is not.
_CALIBRATION_EXAMPLES: Dict[RiskTier, Tuple[str, ...]] = {
    RiskTier.TIER_1_LOW: ("Policy Q&A for one team",),
    RiskTier.TIER_2_MODERATE: ("Research copilot", "Credit memo summaries"),
    RiskTier.TIER_3_HIGH: (
        "Credit decisions an officer signs",
        "Customer messages",
    ),
    RiskTier.TIER_4_CRITICAL: ("Payment and credit agents, no approval per action",),
}


# ───────────────────────────── the ten factors ─────────────────────────────


class FactorLevel(BaseModel):
    """One point on a factor's 1-3 scale, with the anchor that makes it scoreable.

    The anchor is factor-specific on purpose. A shared "Low / Moderate / High" ladder is
    what makes a scoring form unanswerable - two assessors reading "High" for data
    sensitivity disagree about whether internal-only customer data qualifies, and the tier
    then depends on who filled in the form.
    """

    score: int = Field(ge=FACTOR_SCORE_MIN, le=FACTOR_SCORE_MAX)
    label: str = Field(description="Low | Moderate | High - the band this score sits in.")
    anchor: str = Field(
        description="What this score MEANS for this factor. The thing an assessor matches."
    )


class RiskFactor(BaseModel):
    """One of the ten factors. DATA, so it is calibratable without a code change."""

    id: str = Field(description="Stable key. Used in every stored record - renaming one is a migration.")
    name: str
    description: str
    scale: Tuple[FactorLevel, FactorLevel, FactorLevel] = Field(
        description="The 1-3 scale with factor-specific anchors. Exactly three levels."
    )
    evidence: str = Field(
        description=(
            "Where in this repository or in the operator's own table this factor comes "
            "from. Published so nobody has to take the set on trust - and so an invented "
            "factor would be visibly unable to fill this field in."
        )
    )
    tier_4_component: bool = Field(
        False,
        description=(
            "True for the three factors named in the Tier 4 predicate. Those three are the "
            "only ones that can qualify a use case as Tier 4, and they do it by CONJUNCTION "
            "rather than by score - see TIER_4_PREDICATE."
        ),
    )


def _levels(low: str, moderate: str, high: str) -> Tuple[FactorLevel, FactorLevel, FactorLevel]:
    """Build the three-level scale. One helper so every factor's scale has the same shape."""
    return (
        FactorLevel(score=1, label="Low", anchor=low),
        FactorLevel(score=2, label="Moderate", anchor=moderate),
        FactorLevel(score=3, label="High", anchor=high),
    )


#: THE TEN FACTORS. PROVISIONAL - see `FACTOR_SET_PROVENANCE` and the module docstring.
#:
#: Ordered with the three Tier 4 predicate components first, because they are the only ones
#: named by the source itself and a reader should see the difference in standing between
#: them and the seven this module proposed.
RISK_FACTORS: Tuple[RiskFactor, ...] = (
    RiskFactor(
        id="acts_on_money_credit_or_accounts",
        name="Acts on money, credit or accounts",
        description=(
            "Whether the use case itself moves money, extends or withdraws credit, or "
            "changes account state - as opposed to drafting something a person then acts on."
        ),
        scale=_levels(
            "Produces text or analysis only. No write reaches a financial system.",
            "Writes to a financial system through a staged or queued step a person releases.",
            "Moves money, credit or account state directly.",
        ),
        evidence=(
            "Named verbatim in the operator's Tier 4 row: 'acts on money, credit or "
            "accounts'. Component 1 of the Tier 4 predicate."
        ),
        tier_4_component=True,
    ),
    RiskFactor(
        id="hard_to_undo",
        name="Hard to undo",
        description=(
            "How reversible its actions are once taken. Reversibility is what decides "
            "whether oversight can be after the fact or has to be in the loop."
        ),
        scale=_levels(
            "Fully reversible by the operator with no external party involved.",
            "Reversible, but needs a counterparty, a correction entry or a support process.",
            "Hard to undo: an irrevocable transfer, a filed report, a message already sent.",
        ),
        evidence=(
            "Named verbatim in the operator's Tier 4 row: 'hard to undo'. Component 2 of "
            "the Tier 4 predicate."
        ),
        tier_4_component=True,
    ),
    RiskFactor(
        id="no_approval_per_action",
        name="No approval per action",
        description=(
            "Whether a person approves EACH consequential action, or the use case acts on a "
            "standing authorisation. Scored so that HIGHER means LESS approval, keeping "
            "every factor's direction the same - a mixed-direction scale breaks the max rule."
        ),
        scale=_levels(
            "Every consequential action is approved by a person before it takes effect.",
            "Actions are approved in batches, by exception, or above a threshold only.",
            "Acts on a standing authorisation. No approval per action.",
        ),
        evidence=(
            "Named verbatim in the operator's Tier 4 row: 'no approval per action'. "
            "Component 3 of the Tier 4 predicate, and the negation of the Tier 3 POLICIES "
            "item 'One approval per action'."
        ),
        tier_4_component=True,
    ),
    RiskFactor(
        id="automation_scope",
        name="Automation scope",
        description=(
            "How much of the task the system does rather than assists with. The operator's "
            "OVERSIGHT dimension is a function of this: reviewing output is only possible "
            "where output is the deliverable."
        ),
        scale=_levels(
            "Augmentation. A person does the work; the system informs it.",
            "Co-pilot. The system drafts or proposes; a person decides.",
            "Full autonomy. The system completes the task end to end.",
        ),
        evidence=(
            "`models/prioritization.py` `AutomationScope` (Augmentation / Co-pilot / Full "
            "Autonomy) - already declared per use case and already a scoring input there. "
            "The three bands are cited as evidence that the DIMENSION is real; this factor "
            "is still scored by a person, because no mapping from that enum to a tier "
            "factor exists in the repo."
        ),
    ),
    RiskFactor(
        id="autonomy_scope",
        name="Autonomy scope (agentic)",
        description=(
            "Agency over tools and other agents, on the AWS Agentic AI Security Scoping "
            "Matrix. Distinct from automation scope: a co-pilot with tool access and a "
            "co-pilot without it carry different blast radii."
        ),
        scale=_levels(
            "No agency, or prescribed agency over a fixed, read-only tool set (matrix L1-L2).",
            "Supervised agency: chooses among tools, with a person in the loop (matrix L3).",
            "Full agency: selects and invokes tools, and may direct other agents (matrix L4).",
        ),
        evidence=(
            "`models/prioritization.py` `AutonomyScopeLevel` (L1 No Agency, L2 Prescribed, "
            "L3 Supervised, L4 Full Agency), the ladder the Govern module already renders. "
            "NOTE the four levels are summarised onto three bands HERE, in the scale "
            "anchors, as a scoring aid only - nothing converts a stored L-value into a "
            "score, for the reason that enum's own docstring gives."
        ),
    ),
    RiskFactor(
        id="deployment_blast_radius",
        name="Deployment blast radius",
        description=(
            "Where it runs and who is exposed when it misbehaves. A production use case "
            "serving customers and a dev experiment can score identically on every other "
            "factor and need entirely different control sets."
        ),
        scale=_levels(
            "Development or sandbox. No external party is exposed.",
            "Pilot. A bounded internal population, or a named set of consenting customers.",
            "Production, serving customers or feeding a regulated process.",
        ),
        evidence=(
            "`models/prioritization.py` `DeploymentEnvironment` (prod / pilot / dev), whose "
            "docstring cites HKMA Principle R.4 materiality as the reason it is declared "
            "rather than inferred - and records that no AWS tag on the estate carries it."
        ),
    ),
    RiskFactor(
        id="data_sensitivity",
        name="Data sensitivity",
        description=(
            "The sensitivity of what it reads and what it can emit. Drives the POLICIES "
            "dimension's input limits and screens more than any other factor."
        ),
        scale=_levels(
            "Public or already-published material only.",
            "Internal or confidential business data. No personal or regulated data.",
            "Personal, financial or regulated data, or anything whose disclosure is reportable.",
        ),
        evidence=(
            "`RiskGovernanceScores.data_privacy_security` in `models/prioritization.py` - a "
            "declared score dimension per use case - and "
            "`services/govern_data_sensitivity_service.py`, which exists to measure this on "
            "the estate."
        ),
    ),
    RiskFactor(
        id="consumer_impact",
        name="Consumer impact",
        description=(
            "Whether its output reaches a customer, and whether it bears on an outcome they "
            "care about. The source's own Tier 3 example is 'customer messages', which is "
            "Tier 3 on this factor alone."
        ),
        scale=_levels(
            "Internal only. No customer sees the output and no customer outcome depends on it.",
            "Reaches a customer after a person reviews it, or informs an internal decision "
            "about them.",
            "Reaches a customer unreviewed, or decides an outcome affecting them.",
        ),
        evidence=(
            "`BusinessValueScores.customer_experience` in `models/prioritization.py`, and "
            "the operator's own Tier 3 calibration example 'Customer messages'."
        ),
    ),
    RiskFactor(
        id="integration_depth",
        name="Integration depth",
        description=(
            "How many systems it touches and how directly. Depth decides whether a stop-all "
            "is one switch or a coordinated shutdown."
        ),
        scale=_levels(
            "Single system, batch or offline.",
            "API-connected to one or two systems in real time.",
            "Multi-system orchestration across systems of record.",
        ),
        evidence=(
            "`models/prioritization.py` `IntegrationDepth` (Single-system batch / "
            "API-connected real-time / Multi-system orchestration)."
        ),
    ),
    RiskFactor(
        id="output_reliability",
        name="Output reliability and bias exposure",
        description=(
            "How wrong it can be, how detectably, and whether a wrong answer lands "
            "unevenly across people. The TESTING dimension exists to bound exactly this."
        ),
        scale=_levels(
            "Outputs are verifiable against a source on sight, and are not about people.",
            "Outputs are plausible-but-checkable; errors are recoverable and detectable "
            "downstream.",
            "Errors are hard to detect in use, or the output bears on people in a way that "
            "can land unevenly.",
        ),
        evidence=(
            "`RiskGovernanceScores.model_reliability` and `RiskGovernanceScores."
            "ethical_bias_risk` in `models/prioritization.py`, plus the operator's TESTING "
            "dimension ('Evaluations with thresholds' upward), which is the control this "
            "factor sizes."
        ),
    ),
)

#: Fast lookup. Built from the tuple so the two cannot disagree.
FACTORS_BY_ID: Dict[str, RiskFactor] = {f.id: f for f in RISK_FACTORS}

#: The factor ids, in declaration order. The key set every stored record must carry.
FACTOR_IDS: Tuple[str, ...] = tuple(f.id for f in RISK_FACTORS)


class ConsideredFactor(BaseModel):
    """A candidate factor deliberately NOT seeded, with the reason.

    Published because a ten-item set with no stated exclusions cannot be distinguished from
    a ten-item set that stopped at ten.
    """

    candidate: str
    evidence: str
    why_not_seeded: str


FACTORS_CONSIDERED_AND_NOT_SEEDED: Tuple[ConsideredFactor, ...] = (
    ConsideredFactor(
        candidate="ai_type",
        evidence="`models/prioritization.py` `AIType` (Traditional ML / Generative AI / Agentic AI).",
        why_not_seeded=(
            "Its risk content is already carried, more precisely, by `automation_scope`, "
            "`autonomy_scope` and `output_reliability`. Seeding it as an eleventh-made-tenth "
            "factor would let one property raise the max three times, which under a MAX rule "
            "is not double counting in the arithmetic sense - it is worse, because it makes "
            "the factor set look broader than the evidence it rests on."
        ),
    ),
    ConsideredFactor(
        candidate="complexity",
        evidence="`models/prioritization.py` `Complexity` (Low / Medium / High).",
        why_not_seeded=(
            "It is a DELIVERY attribute - how hard the thing is to build - not a measure of "
            "what the thing can do to someone. A complex internal summariser needs a project "
            "plan, not a Tier 3 control set, and a trivially simple payment agent needs the "
            "Tier 4 one."
        ),
    ),
)


def _fingerprint() -> str:
    """A short stable digest of the factor set, so a record can be read in its own terms.

    A tier record signed last quarter under a different factor set is still evidence of what
    was signed, but it is NOT evidence about today's methodology. Storing this with the
    record is what lets `GET` say which of the two a reader is looking at, instead of
    silently re-interpreting old scores under new names.

    Over ids AND names AND the scale anchors: a recalibration that renames nothing but moves
    an anchor changes what a 2 means, which is exactly the drift this has to catch.
    """
    material = "|".join(
        f"{f.id}:{f.name}:" + ";".join(lv.anchor for lv in f.scale) for f in RISK_FACTORS
    )
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:12]


#: The factor-set digest. Stamped onto every record written.
FACTOR_SET_FINGERPRINT: str = _fingerprint()

#: The status every response repeats. NOT a constant nobody reads - `FactorSetProvenance`
#: carries it onto the wire, and the gates assert it reaches the response body.
FACTOR_SET_STATUS = "PROVISIONAL - needs operator confirmation"


class FactorSetProvenance(BaseModel):
    """What is confirmed about this methodology and what is not. Travels WITH every tier."""

    status: str = FACTOR_SET_STATUS
    confirmed_by_operator: bool = Field(
        False,
        description=(
            "False. The tier table and the two tiering rules are the operator's; the ten "
            "factor NAMES are this module's proposal from repository evidence. A tier "
            "derived from an unconfirmed factor set must not be presented as an approved "
            "tier, which is why `recorded_tier` and `computed_tier` are separate fields "
            "everywhere they appear."
        ),
    )
    factor_count: int = len(RISK_FACTORS)
    factor_set_fingerprint: str = FACTOR_SET_FINGERPRINT
    confirmed: List[str] = Field(
        default_factory=lambda: [
            "The four tiers and their labels.",
            "The five control dimensions and every cell of the tier table.",
            "That POLICIES and TESTING are cumulative (the source's leading '+').",
            "RULE 1: the highest factor score sets Tiers 1 to 3 (a max, not a mean).",
            "RULE 2: Tier 4 is a qualifying predicate of three conjoined conditions.",
            "The calibration examples for all four tiers.",
            "That a tier record must carry ten factor scores, an approver and a date.",
        ]
    )
    not_confirmed: List[str] = Field(
        default_factory=lambda: [
            "The ten factor NAMES and ids. Seeded from repository evidence, not supplied.",
            "The 1-3 scale and its per-factor anchors.",
            "The qualifying score chosen for each Tier 4 predicate condition.",
            "That ten is the right NUMBER of factors.",
        ]
    )
    factors_considered_and_not_seeded: List[ConsideredFactor] = Field(
        default_factory=lambda: list(FACTORS_CONSIDERED_AND_NOT_SEEDED)
    )
    calibration_invitation: str = Field(
        default=(
            "GRC team starting point: calibrate factors, tiers and controls to your risk "
            "appetite and policy."
        ),
        description="The source's own instruction, verbatim. It is why the factor set is data.",
    )


FACTOR_SET_PROVENANCE = FactorSetProvenance()


# ───────────────────────── the Tier 4 qualifying predicate ─────────────────────────

#: The operator's own sentence, verbatim. Carried as a string and published, because the
#: three conditions below are a MODEL of it and a reader is entitled to check the model
#: against the sentence.
TIER_4_PREDICATE_SOURCE = (
    "Tier 4: acts on money, credit or accounts, hard to undo, no approval per action."
)


class Tier4Condition(BaseModel):
    """One of the three conjoined conditions. All three must hold, or Tier 4 is not reached."""

    factor_id: str
    condition: str = Field(description="The clause from the source, as a condition.")
    qualifying_score: int = Field(
        description=(
            "The score on that factor's scale at which the clause is TRUE. PROVISIONAL - "
            "the clause is the operator's, the score chosen to represent it is not."
        )
    )


TIER_4_PREDICATE: Tuple[Tier4Condition, Tier4Condition, Tier4Condition] = (
    Tier4Condition(
        factor_id="acts_on_money_credit_or_accounts",
        condition="acts on money, credit or accounts",
        qualifying_score=3,
    ),
    Tier4Condition(
        factor_id="hard_to_undo",
        condition="hard to undo",
        qualifying_score=3,
    ),
    Tier4Condition(
        factor_id="no_approval_per_action",
        condition="no approval per action",
        qualifying_score=3,
    ),
)


class Tier4ConditionResult(BaseModel):
    """How one condition evaluated, with `met=None` for a condition nobody has scored."""

    factor_id: str
    factor_name: str
    condition: str
    qualifying_score: int
    score: Optional[int] = Field(
        None, description="The factor's score, or null when it is unscored."
    )
    met: Optional[bool] = Field(
        None,
        description=(
            "True / False / null. NULL is not False: an unscored condition means the "
            "predicate is UNDETERMINED, and rendering it as 'does not qualify' would "
            "publish an unasked question as a cleared one."
        ),
    )


class Tier4PredicateResult(BaseModel):
    """The predicate's verdict for one use case."""

    source_statement: str = TIER_4_PREDICATE_SOURCE
    conditions: List[Tier4ConditionResult] = Field(default_factory=list)
    qualifies: bool = Field(
        description=(
            "True only when ALL three conditions are met. This - and nothing else - makes a "
            "use case Tier 4. A maximal factor score does not."
        )
    )
    undetermined: bool = Field(
        description=(
            "True when the predicate does not currently qualify AND at least one condition "
            "is unscored, so scoring it could still reach Tier 4. A reader must not treat "
            "`qualifies=False` with this flag set as a measured negative."
        )
    )
    note: str


# ───────────────────────────── the derived tier ─────────────────────────────


def tier_from_max_score(max_score: int) -> RiskTier:
    """RULE 1. The highest factor score sets Tiers 1 to 3.

    A MAX over the factor scores, applied here as an identity because the scale was chosen
    to make it one: a factor scored 3 sets Tier 3. **Not a mean and not a weighted
    composite** - `models/prioritization.py` already has both of those and neither is this
    rule.

    This function CANNOT return Tier 4, and that is structural rather than a comment: Tier 4
    is reachable only through `evaluate_tier_4_predicate`. The assertion below is the gate on
    that claim surviving a future recalibration of the scale.
    """
    tier = RiskTier(min(max(max_score, FACTOR_SCORE_MIN), FACTOR_SCORE_MAX))
    assert tier in TIERS_REACHABLE_BY_SCORE, (
        f"tier_from_max_score returned {tier!r}, which is not score-reachable. Tier 4 is a "
        "qualifying predicate, not a score threshold - see RULE 2."
    )
    return tier


class ControlItem(BaseModel):
    """One control in an effective set, tagged with the tier that introduced it."""

    item: str
    introduced_at_tier: RiskTier = Field(
        description=(
            "Which tier added this control. Carried so a UI can show a Tier 4 use case that "
            "'Evaluations with thresholds' is inherited from Tier 1 rather than new - and so "
            "a non-cumulative renderer is visibly wrong rather than merely short."
        )
    )


class RevalidationCadence(BaseModel):
    """How often a tier must be re-checked, and by whom, as DATA rather than a phrase.

    `statement` is derived from the other two, never stored beside them - see
    `_REVALIDATION_PARTS`. Published alongside the structured parts so a renderer can show
    the operator's own wording without reassembling it, and so a consumer that needs to
    compute a due date never has to parse prose.
    """

    reviewer: str = Field(
        description="Who re-checks it: the owner, the AI risk function, or an independent party."
    )
    interval_months: int = Field(
        description="Months between revalidations. The only field a due date can be computed from."
    )
    statement: str = Field(
        description="The operator's own phrasing, e.g. 'Independent, 6-monthly'. DERIVED."
    )


class TierControlSet(BaseModel):
    """Everything a tier SETS, with POLICIES and TESTING already resolved cumulatively."""

    tier: RiskTier
    tier_label: str
    approver: str
    oversight: str
    revalidation: str
    revalidation_cadence: RevalidationCadence = Field(
        description=(
            "The same cadence as `revalidation`, structured. `revalidation` is "
            "`revalidation_cadence.statement` - the two cannot disagree because one is "
            "derived from the other. Use this one to compute a due date; a phrase cannot "
            "answer when a use case is next due."
        )
    )
    policies: List[ControlItem] = Field(
        description="EFFECTIVE set: tiers 1..N, not just this tier's additions."
    )
    testing: List[ControlItem] = Field(
        description="EFFECTIVE set: tiers 1..N, not just this tier's additions."
    )
    policies_added_at_this_tier: List[str] = Field(
        default_factory=list,
        description="The subset introduced by THIS tier. Published beside the effective set so a renderer can show both without recomputing the difference.",
    )
    testing_added_at_this_tier: List[str] = Field(default_factory=list)
    calibration_examples: List[str] = Field(
        default_factory=list,
        description="The operator's own examples for this tier. How a tier is sanity-checked.",
    )
    cumulative_dimensions: List[str] = Field(
        default_factory=lambda: sorted(d.value for d in CUMULATIVE_DIMENSIONS),
        description="Which dimensions accumulate. The other three replace.",
    )


def cadence_for(tier: RiskTier) -> RevalidationCadence:
    """The revalidation cadence a tier sets. The ONLY place the parts become a cadence."""
    reviewer, months = _REVALIDATION_PARTS[tier]
    return RevalidationCadence(
        reviewer=reviewer,
        interval_months=months,
        statement=_revalidation_statement(reviewer, months),
    )


def effective_controls(tier: RiskTier) -> TierControlSet:
    """The control set a tier SETS, with the two cumulative dimensions resolved.

    THE CUMULATIVE RESOLUTION IS THE WHOLE POINT OF THIS FUNCTION. POLICIES and TESTING
    accumulate from Tier 1 up to `tier`; APPROVER, OVERSIGHT and REVALIDATION are taken from
    `tier` alone. Reading the table as five independent rows is the defect: it would publish
    a Tier 4 use case as needing "Rehearsed containment" and nothing else, when it needs that
    plus every test below it.
    """
    policies: List[ControlItem] = []
    testing: List[ControlItem] = []
    for level in ALL_TIERS:
        if level > tier:
            break
        policies.extend(
            ControlItem(item=item, introduced_at_tier=level)
            for item in _POLICY_ADDITIONS[level]
        )
        testing.extend(
            ControlItem(item=item, introduced_at_tier=level)
            for item in _TESTING_ADDITIONS[level]
        )
    return TierControlSet(
        tier=tier,
        tier_label=TIER_LABELS[tier],
        approver=_APPROVER[tier],
        oversight=_OVERSIGHT[tier],
        revalidation=cadence_for(tier).statement,
        revalidation_cadence=cadence_for(tier),
        policies=policies,
        testing=testing,
        policies_added_at_this_tier=list(_POLICY_ADDITIONS[tier]),
        testing_added_at_this_tier=list(_TESTING_ADDITIONS[tier]),
        calibration_examples=list(_CALIBRATION_EXAMPLES[tier]),
    )


class ComputedTier(BaseModel):
    """The tier the methodology derives from a set of factor scores, and how it got there.

    DELIBERATELY NOT THE SAME FIELD AS A RECORDED TIER. This is arithmetic over scores under
    a PROVISIONAL factor set; a recorded tier is something a named person signed on a date.
    They can disagree, and when they do that disagreement is the finding - see `TierDelta`.
    """

    tier: Optional[RiskTier] = Field(
        None,
        description=(
            "NULL when no factor has been scored. Not Tier 1: an unscored assessment is not "
            "a low-risk assessment, and that is the single cheapest wrong answer available "
            "on this surface."
        ),
    )
    tier_label: Optional[str] = None
    determined_by: str = Field(
        description=(
            "tier-4-predicate | max-of-factors | unscored. WHICH RULE decided, published "
            "because the two rules are different kinds of rule and a reader cannot tell "
            "which applied from the tier alone."
        )
    )
    max_factor_score: Optional[int] = Field(
        None, description="The max over SCORED factors only. Null when nothing is scored."
    )
    driving_factors: List[str] = Field(
        default_factory=list,
        description=(
            "Every factor sitting at `max_factor_score` - a LIST because the max ties "
            "routinely, and naming one of three as 'the' driver is a fabrication. Empty "
            "when the Tier 4 predicate decided, since the predicate does not use the max."
        ),
    )
    scored_count: int
    unscored_factors: List[str] = Field(
        default_factory=list,
        description="Factor ids with no score. Named, not counted - a reader has to know WHICH.",
    )
    provisional: bool = Field(
        description=(
            "True whenever any factor is unscored. A provisional tier is a FLOOR: because "
            "the rule is a max, scoring a missing factor can only raise it."
        )
    )
    tier_4_predicate: Tier4PredicateResult
    rule_note: str = Field(description="Which rule applied, in words, for this use case.")
    controls: Optional[TierControlSet] = Field(
        None,
        description=(
            "The control set this tier sets, cumulatively resolved. Null when there is no "
            "tier, because publishing Tier 1's controls for an unscored use case would be a "
            "control set nobody is entitled to rely on."
        ),
    )


def _normalise_scores(
    factor_scores: Mapping[str, Optional[int]]
) -> Dict[str, Optional[int]]:
    """Every factor id as a key, with None for anything unscored. Rejects unknown ids.

    ALL TEN KEYS, ALWAYS. A missing key and an explicitly-null one are the same fact -
    unscored - and flattening them here means no downstream reader has to handle both. An
    UNKNOWN id raises instead of being dropped: silently ignoring a typo'd factor id would
    record a tier whose evidence is a score that went nowhere.
    """
    unknown = sorted(set(factor_scores) - set(FACTOR_IDS))
    if unknown:
        raise ValueError(
            f"unknown factor id(s) {unknown}. The factor set is published by "
            f"GET /govern/use-case-portfolio/tiering/methodology and the valid ids are "
            f"{list(FACTOR_IDS)}. An unrecognised id is refused rather than dropped, "
            "because a dropped score is an unscored factor presented as a scored one."
        )
    out: Dict[str, Optional[int]] = {}
    for fid in FACTOR_IDS:
        raw = factor_scores.get(fid)
        if raw is None:
            out[fid] = None
            continue
        score = int(raw)
        if not FACTOR_SCORE_MIN <= score <= FACTOR_SCORE_MAX:
            raise ValueError(
                f"factor {fid!r} scored {score}, outside the {FACTOR_SCORE_MIN}-"
                f"{FACTOR_SCORE_MAX} scale. The scale has three levels because the highest "
                "factor score sets Tiers 1 to 3 - a 4 would imply Tier 4 is score-reachable, "
                "which it is not."
            )
        out[fid] = score
    return out


def evaluate_tier_4_predicate(
    scores: Mapping[str, Optional[int]]
) -> Tier4PredicateResult:
    """RULE 2. Tier 4 is a conjunction of three conditions, not a score threshold.

    Returns `qualifies=True` only when all three conditions are met. A condition whose
    factor is unscored evaluates to None, which makes the predicate UNDETERMINED rather than
    failed - the distinction matters because "we have not asked whether this moves money"
    and "this does not move money" licence completely different control sets.
    """
    results: List[Tier4ConditionResult] = []
    for cond in TIER_4_PREDICATE:
        score = scores.get(cond.factor_id)
        results.append(
            Tier4ConditionResult(
                factor_id=cond.factor_id,
                factor_name=FACTORS_BY_ID[cond.factor_id].name,
                condition=cond.condition,
                qualifying_score=cond.qualifying_score,
                score=score,
                met=None if score is None else score >= cond.qualifying_score,
            )
        )
    qualifies = all(r.met is True for r in results)
    unknown = [r for r in results if r.met is None]
    undetermined = not qualifies and bool(unknown)
    if qualifies:
        note = (
            "All three conditions hold, so this use case is Tier 4 Critical REGARDLESS of "
            "its factor scores. Tier 4 is a qualifying predicate, not a score threshold."
        )
    elif undetermined:
        note = (
            "The predicate is UNDETERMINED: "
            + ", ".join(r.factor_id for r in unknown)
            + " is unscored, and no condition has been ruled out, so Tier 4 is still "
            "reachable. This is NOT a measured 'does not qualify'."
        )
    else:
        failed = [r.condition for r in results if r.met is False]
        note = (
            "Does not qualify for Tier 4: "
            + "; ".join(f"not {c!r}" for c in failed)
            + ". The conjunction fails, so no factor score can raise this use case above "
            "Tier 3 - that is RULE 2, and it is the half of the methodology a score cutoff "
            "would destroy."
        )
    return Tier4PredicateResult(
        conditions=results, qualifies=qualifies, undetermined=undetermined, note=note
    )


def compute_tier(factor_scores: Mapping[str, Optional[int]]) -> ComputedTier:
    """Derive the tier from the ten factor scores. The ONLY place a tier is decided.

    The order is fixed and both rules are applied:

      1. `evaluate_tier_4_predicate` - a conjunction over three named conditions. If it
         qualifies, the tier is 4 and the max is irrelevant.
      2. otherwise `tier_from_max_score` over the SCORED factors - a max, capped at Tier 3.
      3. if nothing is scored at all, the tier is **None**. Not Tier 1.

    No caller may pass a tier in. That is enforced at two levels - `TierAssignmentRequest`
    forbids the field and refuses a body carrying one - because a client-supplied tier is a
    client-supplied methodology.
    """
    scores = _normalise_scores(factor_scores)
    # THE SCORED SET. A factor with no score is excluded from the max, never defaulted into
    # it: `scores.get(fid, 0)` or a fall back to FACTOR_SCORE_MIN would hand an untouched
    # form a confident Tier 1, which is the measured hazard this module's docstring opens
    # with (all 26 existing sub-scores on all 10 estate use cases sit at their default).
    scored: Dict[str, int] = {
        fid: score for fid, score in scores.items() if score is not None
    }
    unscored = [fid for fid in FACTOR_IDS if scores[fid] is None]
    provisional = bool(unscored)

    predicate = evaluate_tier_4_predicate(scores)

    max_score = max(scored.values()) if scored else None
    driving = sorted(fid for fid, score in scored.items() if score == max_score) if scored else []

    if predicate.qualifies:
        tier: Optional[RiskTier] = RiskTier.TIER_4_CRITICAL
        determined_by = "tier-4-predicate"
        driving = []
        rule_note = (
            "RULE 2 decided this tier. The three Tier 4 conditions all hold, so the tier is "
            "4 Critical whatever the other factors score. The max-of-factors rule was not "
            "consulted and could not have produced this tier - it tops out at Tier 3."
        )
    elif max_score is not None:
        tier = tier_from_max_score(max_score)
        determined_by = "max-of-factors"
        rule_note = (
            f"RULE 1 decided this tier: the highest factor score is {max_score}, carried by "
            f"{', '.join(driving)}. This is a MAX, not a mean - a single factor at the top "
            "sets the tier, because the control set has to cover the worst thing this use "
            "case does. Tier 4 was not reached: "
            + predicate.note
        )
    else:
        tier = None
        determined_by = "unscored"
        rule_note = (
            "No tier. Not one of the ten factors has been scored, so there is nothing to "
            "take a max over. Reporting Tier 1 here would assert that an unscored use case "
            "is a low-risk one. "
            + predicate.note
        )

    if provisional and tier is not None:
        rule_note += (
            f" PROVISIONAL: {len(unscored)} of {len(FACTOR_IDS)} factors are unscored "
            f"({', '.join(unscored)}), so this tier is a FLOOR - scoring them can only raise "
            "it, never lower it."
        )

    return ComputedTier(
        tier=tier,
        tier_label=TIER_LABELS[tier] if tier is not None else None,
        determined_by=determined_by,
        max_factor_score=max_score,
        driving_factors=driving,
        scored_count=len(scored),
        unscored_factors=unscored,
        provisional=provisional,
        tier_4_predicate=predicate,
        rule_note=rule_note,
        controls=effective_controls(tier) if tier is not None else None,
    )


# ───────────────────────────── the evidence artifact ─────────────────────────────


class UseCaseTierRecord(BaseModel):
    """A SIGNED tier assignment. The evidence artifact, persisted, not recomputed on read.

    The operator's evidence taxonomy for the Risk domain requires "2.2 - Tier record with its
    ten factor scores, approver and date". Each of those three is required here:

      * `factor_scores` carries ALL TEN KEYS, with null for an unscored factor. Absence and
        null are not interchangeable in an evidence artifact - a dropped key is
        indistinguishable from a factor the methodology never had.
      * `approver` is required and may not be blank. "A tier that cannot be shown with the
        scores that produced it and who signed it is not evidence."
      * `recorded_at` is required with NO default. A server-defaulted date is a date nobody
        observed; the service stamps it explicitly at the moment of the write, which is a
        different thing from the model inventing one whenever it is constructed.

    `tier` is STORED rather than derived on read, because the point of an evidence artifact
    is that it says what was decided at the time. `GET` recomputes alongside it and publishes
    the delta.

    NO `extra="forbid"` HERE, deliberately, where the request model does forbid extras. This
    model is server-constructed and then rehydrated from storage, so forbidding extras buys
    no safety and costs forward compatibility: a field added and later rolled back would turn
    every stored row into an unparseable one. The request model forbids extras for a
    completely different reason - a caller must not be able to name the tier.
    """

    use_case_id: str
    tier: Optional[RiskTier] = Field(
        description=(
            "The tier DERIVED by `compute_tier` at the moment of recording. Null only when "
            "no factor was scored - a record with an approver and no scores is a signature "
            "on nothing, and it is stored as such rather than rounded to Tier 1."
        )
    )
    tier_label: Optional[str] = None
    factor_scores: Dict[str, Optional[int]] = Field(
        description="All ten factor ids. Null means unscored - never 0, never a default."
    )
    approver: str = Field(
        min_length=1,
        description="Who signed this tier. Required; a blank approver is refused.",
    )
    recorded_at: datetime = Field(
        description="When it was signed. Required, stamped by the server, no default."
    )
    recorded_by: str = Field(
        description=(
            "The authenticated actor who submitted it, from `audit_actor`. Separate from "
            "`approver`: the person who signs a Tier 4 off is routinely not the person "
            "typing, and collapsing them would fabricate an approval."
        )
    )
    rationale: Optional[str] = None
    determined_by: str = Field(
        description="Which rule decided, at the time of recording. See ComputedTier.determined_by."
    )
    provisional: bool = Field(
        description="True when any factor was unscored at the time of signing."
    )
    unscored_factors: List[str] = Field(default_factory=list)
    factor_set_fingerprint: str = Field(
        description=(
            "The factor set this record was signed under. A record whose fingerprint differs "
            "from FACTOR_SET_FINGERPRINT was signed under a different methodology, and its "
            "scores must not be silently re-read under the current factor names."
        )
    )
    factor_set_status: str = Field(
        description=(
            "The methodology's status at the time of signing. Stored on the record, not just "
            "published by the methodology route, so an exported record still carries the "
            "warning that the factor set was unconfirmed."
        )
    )

    @field_validator("approver")
    @classmethod
    def _approver_is_not_blank(cls, value: str) -> str:
        """A whitespace approver passes min_length and is not an approver."""
        if not value.strip():
            raise ValueError(
                "approver must name a person or a body (e.g. 'AI governance committee'). A "
                "tier record with no approver is not evidence of an approval."
            )
        return value.strip()

    @model_validator(mode="after")
    def _carries_every_factor(self) -> "UseCaseTierRecord":
        """The record must carry all ten factor ids, no more and no fewer.

        This is the structural half of "a tier record with its ten factor scores". Without
        it, a record could be written with the three predicate factors alone and would still
        look complete - the honest signal (null for unscored) would be missing entirely.
        """
        missing = sorted(set(FACTOR_IDS) - set(self.factor_scores))
        extra = sorted(set(self.factor_scores) - set(FACTOR_IDS))
        if missing or extra:
            raise ValueError(
                f"a tier record must carry every factor id as a key: missing={missing} "
                f"extra={extra}. An unscored factor is recorded as null, never omitted - an "
                "omitted key cannot be told apart from a factor the methodology never had."
            )
        return self


#: Body keys that would let a caller name the tier. Refused BY NAME, with an explanation,
#: rather than only by `extra="forbid"` - pydantic's own "Extra inputs are not permitted"
#: does not say why, and an uninterpretable 422 gets worked around rather than fixed.
#:
#: A MODULE-LEVEL CONSTANT, NOT A CLASS ATTRIBUTE. In pydantic v2 a leading-underscore
#: assignment in a model body becomes a private attribute, so `cls._TIER_KEYS` would be a
#: `ModelPrivateAttr` object and `k in cls._TIER_KEYS` would not do what it reads like.
CLIENT_SUPPLIED_TIER_KEYS: Tuple[str, ...] = (
    "tier",
    "risk_tier",
    "tier_label",
    "computed_tier",
    "recorded_tier",
)


class TierAssignmentRequest(BaseModel):
    """The POST body: ten factor scores, an approver, an optional rationale. NO TIER.

    `extra="forbid"` plus the explicit refusal below are two layers on the same rule, and
    both are deliberate. A caller that could name the tier could bypass the methodology
    entirely - record "Tier 1" against a payment agent and the control set, the approver and
    the revalidation cadence all follow the lie. The server derives the tier from the scores
    and nothing else.

    The before-validator exists because pydantic's own extra-field message ("Extra inputs are
    not permitted") does not say WHY, and a 422 a caller cannot interpret gets worked around
    rather than fixed.
    """

    model_config = ConfigDict(extra="forbid")

    factor_scores: Dict[str, Optional[int]] = Field(
        default_factory=dict,
        description=(
            "Factor id -> score on that factor's 1-3 scale. A factor may be omitted or sent "
            "as null; both mean UNSCORED, and the derived tier is then provisional with the "
            "missing factors named. An unknown id is a 422, not a silent drop."
        ),
    )
    approver: str = Field(
        min_length=1,
        description=(
            "Who approves this tier. Required. See the tier table for who that should be at "
            "each tier - Tier 4 reads 'Committee, CRO signs off' - which the methodology "
            "route publishes."
        ),
    )
    rationale: Optional[str] = Field(
        None, max_length=4000, description="Why these scores. Optional, recorded verbatim."
    )
    actor: Optional[str] = Field(
        None,
        description=(
            "NOT a caller-supplied identity in practice: the route overwrites this with "
            "`audit_actor(request, x_user_email)` whenever that resolves to a real "
            "principal. Present so the body still carries an attributable actor in the "
            "dev-auth path, matching the lifecycle transition route."
        ),
    )

    @model_validator(mode="before")
    @classmethod
    def _refuse_a_client_supplied_tier(cls, data: object) -> object:
        if isinstance(data, dict):
            offenders = sorted(k for k in data if k in CLIENT_SUPPLIED_TIER_KEYS)
            if offenders:
                raise ValueError(
                    f"the tier is DERIVED from the ten factor scores and may not be supplied "
                    f"by a caller; remove {offenders}. A client-supplied tier would bypass "
                    "the methodology: the approver, the control set and the revalidation "
                    "cadence all follow from the tier, so naming it names all four."
                )
        return data

    @field_validator("approver")
    @classmethod
    def _approver_is_not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError(
                "approver must name a person or a body. A tier recorded with no approver is "
                "not evidence of an approval."
            )
        return value.strip()

    @field_validator("factor_scores")
    @classmethod
    def _scores_are_known_and_in_range(
        cls, value: Dict[str, Optional[int]]
    ) -> Dict[str, Optional[int]]:
        """Validate at the boundary, with the same function the derive uses.

        `_normalise_scores` is called here purely for its refusals, so a bad id or an
        out-of-range score is a 422 at the model boundary rather than a 400 from the service
        - and so there is exactly one definition of what a valid score set is.
        """
        _normalise_scores(value)
        return value


class TierProposalRequest(BaseModel):
    """The POST body for an UNSIGNED proposal: ten factor scores, a rationale. NO APPROVER.

    WHY THIS IS A SEPARATE MODEL RATHER THAN `TierAssignmentRequest` WITH AN OPTIONAL
    APPROVER. `UseCaseTierRecord` is documented as "A SIGNED tier assignment. The evidence
    artifact", and the operator's evidence taxonomy requires "Tier record with its ten factor
    scores, approver and date". Making `approver` optional there would let a record satisfy
    that requirement's SHAPE while missing the third of its three parts, and nothing
    downstream would be able to tell the two apart. Two types, so the type IS the
    distinction.

    WHAT IT IS FOR. The Plan workflow's Score step can now score the ten factors, but the
    person building a business case is not the person who signs a Tier 4 off - the
    methodology publishes a per-tier approver ladder and Tier 4 reads "Committee, CRO signs
    off". So Plan proposes and Govern signs. The proposal's value is that the approver signs
    the SCORES SOMEBODY ELSE ASSESSED rather than assessing them from scratch, which is what
    makes the hand-off worth having.

    IT REFUSES A CALLER-SUPPLIED TIER FOR THE SAME REASON THE ASSIGNMENT DOES, and the reason
    survives the approver's removal intact: the tier determines the control set and the
    revalidation cadence, not just who signs. A proposal that could name its own tier would
    present an approver with a conclusion instead of an assessment.
    """

    model_config = ConfigDict(extra="forbid")

    factor_scores: Dict[str, Optional[int]] = Field(
        default_factory=dict,
        description=(
            "Factor id -> score on that factor's 1-3 scale. A factor may be omitted or sent "
            "as null; both mean UNSCORED, and the derived tier is then provisional with the "
            "missing factors named. An unknown id is a 422, not a silent drop."
        ),
    )
    rationale: Optional[str] = Field(
        None, max_length=4000, description="Why these scores. Optional, recorded verbatim."
    )
    actor: Optional[str] = Field(
        None,
        description=(
            "Overwritten by the route with `audit_actor(request, x_user_email)` whenever that "
            "resolves to a real principal, exactly as on the assignment route. Present so the "
            "dev-auth path still carries an attributable proposer."
        ),
    )

    @model_validator(mode="before")
    @classmethod
    def _refuse_a_client_supplied_tier(cls, data: object) -> object:
        if isinstance(data, dict):
            offenders = sorted(k for k in data if k in CLIENT_SUPPLIED_TIER_KEYS)
            if offenders:
                raise ValueError(
                    f"the tier is DERIVED from the ten factor scores and may not be supplied "
                    f"by a caller; remove {offenders}. This holds for a PROPOSAL as much as "
                    "for an assignment: the tier determines the control set and the "
                    "revalidation cadence, so a proposal naming its own tier hands the "
                    "approver a conclusion rather than an assessment."
                )
            if "approver" in data:
                raise ValueError(
                    "a proposal has no approver - that is what makes it a proposal. Sign it "
                    "with POST /{use_case_id}/tier, which records the approver on an evidence "
                    "artifact. Accepting an approver here would produce a signed record by a "
                    "route whose own name says it is unsigned."
                )
        return data

    @field_validator("factor_scores")
    @classmethod
    def _scores_are_known_and_in_range(
        cls, value: Dict[str, Optional[int]]
    ) -> Dict[str, Optional[int]]:
        """Same boundary validation as the assignment, via the same function.

        Deliberately not relaxed for a proposal. A proposal with an out-of-range score would
        become a signed record the moment somebody approved it, so validating it later would
        move the refusal to the worst possible moment.
        """
        _normalise_scores(value)
        return value


class UseCaseTierProposal(BaseModel):
    """An UNSIGNED tier proposal. NOT evidence - see `UseCaseTierRecord` for that.

    It carries two of the three things the evidence taxonomy requires (the ten factor scores
    and a date) and deliberately lacks the third (an approver). That is not a defect in the
    artefact; it is the artefact's whole purpose, and it is why
    `UnmeasurableKind.TIER_UNSIGNED` is a distinct gate verdict rather than a `met`.

    `tier` IS STILL DERIVED AND STORED. A proposal whose tier was computed on read would
    silently change under a recalibration, and the point of showing an approver a proposed
    tier is that it is the tier that was proposed. The fingerprint records which factor set
    it was proposed under, so a read can tell when the methodology has moved since.

    NO `extra="forbid"`, matching `UseCaseTierRecord` and for the same reason: this is
    server-constructed and then rehydrated from storage, so forbidding extras costs forward
    compatibility and buys nothing.
    """

    use_case_id: str
    tier: Optional[RiskTier] = Field(
        description=(
            "The tier DERIVED by `compute_tier` when the proposal was made. Null only when no "
            "factor was scored - an empty proposal is stored as such rather than rounded to "
            "Tier 1, exactly as for a record."
        )
    )
    tier_label: Optional[str] = None
    factor_scores: Dict[str, Optional[int]] = Field(
        description="All ten factor ids. Null means unscored - never 0, never a default."
    )
    proposed_at: datetime = Field(
        description="When it was proposed. Required, stamped by the server, no default."
    )
    proposed_by: str = Field(
        description=(
            "The authenticated actor who submitted it, from `audit_actor`. This is NOT an "
            "approver and must never be rendered as one - it is who did the scoring."
        )
    )
    rationale: Optional[str] = None
    determined_by: str = Field(
        description="Which rule decided, at the time of proposing. See ComputedTier."
    )
    provisional: bool = Field(
        description="True when any factor was unscored at the time of proposing."
    )
    unscored_factors: List[str] = Field(default_factory=list)
    factor_set_fingerprint: str = Field(
        description=(
            "The factor set this proposal was made under. A proposal whose fingerprint "
            "differs from FACTOR_SET_FINGERPRINT was scored against different factor names, "
            "and an approver must be shown that before signing it."
        )
    )
    factor_set_status: str = Field(
        description="The factor set's confirmation status when the proposal was made."
    )
    #: The surface the scores came from, so a reader can tell a Plan-workflow proposal from
    #: one made anywhere else. Not an enum: a new origin should not need a model change to be
    #: recordable, and the value is descriptive rather than load-bearing.
    proposed_from: str = Field(
        default="plan-score-step",
        description="Which surface the proposal was scored on. Descriptive, not load-bearing.",
    )

    # NO `_carries_every_factor` VALIDATOR HERE, DELIBERATELY, where `UseCaseTierRecord` has
    # one. Reviewed 2026-12-01 as an asymmetry worth closing; the validator was written, it
    # broke a test that was RIGHT, and the test is the reason this comment exists instead.
    #
    # THE TEST IT BROKE was `test_is_complete_is_false_when_a_factor_key_is_absent_entirely`,
    # which constructs a proposal with one key MISSING on purpose. Forbidding that at
    # construction looks like tightening an invariant and is actually a data-loss hazard: a
    # proposal is rehydrated from storage by `_from_proposal_item`, which returns None on a
    # parse failure, so the first time a factor is ADDED to the methodology every stored
    # proposal would stop parsing and simply VANISH from the surface - and it would vanish
    # quietly, logged as "unparseable", which is the worst possible shape.
    #
    # `factor_set_fingerprint` exists precisely so a reader can tell that a proposal was
    # scored under a different factor set. A validator that refuses to load the row cannot
    # let anyone check its fingerprint, which defeats the field.
    #
    # The invariant is enforced where it can be enforced without that cost: at the WRITE, in
    # `propose_tier`'s comprehension over `FACTOR_IDS`, which is the only path that creates a
    # proposal. The read path is deliberately tolerant.
    #
    # WORTH FLAGGING, NOT SILENTLY FIXING: `UseCaseTierRecord` carries the strict validator
    # and therefore carries this same recalibration hazard - adding a factor would make every
    # stored tier RECORD unparseable. That is a pre-existing decision on an evidence artifact
    # with a different strictness argument behind it, so it is left alone and raised rather
    # than changed here.

    @property
    def is_complete(self) -> bool:
        """Every one of the ten factors carries a score.

        A PROPERTY rather than a stored field, because it is a function of `factor_scores`
        and a stored copy could disagree with it. The gate uses this to tell
        `PARTIAL_COVERAGE` (finish scoring) from `TIER_UNSIGNED` (get it signed), which are
        two different asks of two different people.

        ITERATES `FACTOR_IDS` AND USES `.get`, never `self.factor_scores.values()`. The
        validator above now guarantees every key is present, so the two are equivalent today
        - but they diverge the moment a factor is ADDED to the methodology, because a
        previously-stored proposal then legitimately lacks that key. Iterating the live
        factor set is what makes a recalibration visible instead of silently complete.
        """
        return all(self.factor_scores.get(fid) is not None for fid in FACTOR_IDS)


class TierDelta(BaseModel):
    """Whether the recorded tier and the recomputed tier agree, and why they might not.

    They disagree in three real situations, which is why this is a model and not a bool:
    nobody has signed anything yet; the factor set has been recalibrated since the signature;
    or the record was signed under scores that today's rules read differently. Each is a
    different action for the reader, so each gets its own reason string.
    """

    agree: Optional[bool] = Field(
        None,
        description=(
            "Null when there is nothing to compare - no record, or no scores to recompute "
            "from. Null is NOT agreement."
        ),
    )
    recorded_tier: Optional[RiskTier] = None
    computed_tier: Optional[RiskTier] = None
    factor_set_changed_since_signing: bool = Field(
        False,
        description=(
            "True when the record's fingerprint differs from the current factor set's. The "
            "recorded tier remains evidence of what was signed; it is no longer evidence "
            "about the current methodology."
        ),
    )
    reason: str


class UseCaseTierResponse(BaseModel):
    """One use case's tier: what was signed, what the methodology computes, and the delta.

    `recorded_tier` and `computed_tier` ARE SEPARATE FIELDS AND MUST STAY SEPARATE. A tier
    derived from an unconfirmed factor set is not an approved tier, and the two disagree
    whenever nobody has signed - which on this estate is every use case. Collapsing them into
    one "tier" field is how a computed number acquires an approval it never had.
    """

    use_case_id: str
    recorded: Optional[UseCaseTierRecord] = Field(
        None, description="The signed record, or null when this use case has never been tiered."
    )
    recorded_tier: Optional[RiskTier] = Field(
        None, description="The tier somebody signed. Null when nobody has."
    )
    approved: bool = Field(
        description=(
            "Whether a tier record with an approver exists. False means every tier on this "
            "response is arithmetic, not a decision."
        )
    )
    computed: ComputedTier = Field(
        description=(
            "Recomputed from the record's stored scores under TODAY's rules and factor set. "
            "When there is no record there are no scores, so this reports no tier with all "
            "ten factors unscored - which is the honest answer, not Tier 1."
        )
    )
    computed_tier: Optional[RiskTier] = None
    delta: TierDelta
    revalidation: RevalidationDue = Field(
        description=(
            "When this use case is next due for revalidation, per its RECORDED tier's "
            "cadence and the lifecycle history's record of when it was last confirmed fit. "
            "Always present, and `status` is UNKNOWN - never `current` - whenever the tier, "
            "the history or the lifecycle service is missing. NOT a gate verdict: REQ-28 "
            "asks whether a revalidation EVALUATION was completed, which cannot be answered "
            "from the stage history without circularity."
        )
    )
    methodology: FactorSetProvenance = Field(
        default_factory=lambda: FACTOR_SET_PROVENANCE,
        description="Carried on every tier so a provisional factor set cannot be mistaken for a signed one.",
    )
    live: bool
    source: str = Field(description="dynamodb | memory | unavailable | invalid-id")
    note: Optional[str] = None


# ───────────────────────────── the methodology document ─────────────────────────────


class MethodologyRule(BaseModel):
    """One of the two tiering rules, with what it is explicitly NOT.

    The `is_not` field is not decoration. Both rules have a cheap, plausible wrong form - a
    mean instead of a max, a cutoff instead of a predicate - and both wrong forms already
    exist in this codebase for other purposes (`computed.composite`, `computed.risk_score`).
    Naming them is what stops the next implementation picking one.
    """

    id: str
    statement: str
    is_not: List[str] = Field(default_factory=list)
    why: str


TIERING_RULES: Tuple[MethodologyRule, MethodologyRule] = (
    MethodologyRule(
        id="rule-1-max-of-factors",
        statement="Highest factor score sets Tiers 1 to 3.",
        is_not=[
            "NOT a mean of the factor scores.",
            "NOT a weighted composite (that is `UseCase.computed.composite`, a different number).",
            "NOT likelihood x impact (that is `UseCase.computed.risk_score`, also different).",
            "NOT able to reach Tier 4 - it tops out at Tier 3 by construction.",
        ],
        why=(
            "The control set has to cover the worst thing the use case does, not its average. "
            "A mean lets nine ordinary factors dilute one that moves money."
        ),
    ),
    MethodologyRule(
        id="rule-2-tier-4-predicate",
        statement=TIER_4_PREDICATE_SOURCE,
        is_not=[
            "NOT a score threshold or a cutoff on the max.",
            "NOT reachable by scoring alone, however high.",
            "NOT avoidable by scoring low - meeting the three conditions is sufficient.",
        ],
        why=(
            "Tier 4 describes a specific capability - money, irreversibility, no per-action "
            "approval - and a use case either has it or does not. A cutoff would both "
            "over-tier a sensitive read-only assistant and under-tier a payment agent whose "
            "other factors are unremarkable."
        ),
    ),
)


class ControlDimensionSpec(BaseModel):
    """One of the five dimensions, and whether it accumulates up the tiers."""

    dimension: str
    cumulative: bool
    note: str


CONTROL_DIMENSION_SPECS: Tuple[ControlDimensionSpec, ...] = (
    ControlDimensionSpec(
        dimension=ControlDimension.APPROVER.value,
        cumulative=False,
        note="Replaces. A Tier 3 use case is approved by the committee instead of the owner.",
    ),
    ControlDimensionSpec(
        dimension=ControlDimension.OVERSIGHT.value,
        cumulative=False,
        note="Replaces. 'Overseer on duty halts it live' supersedes 'a person reviews output'.",
    ),
    ControlDimensionSpec(
        dimension=ControlDimension.POLICIES.value,
        cumulative=True,
        note=(
            "ADDS. The source table's leading '+' on tiers 2-4. Tier N's effective set is "
            "tiers 1..N, so a Tier 4 use case still denies everything outside its allow-list."
        ),
    ),
    ControlDimensionSpec(
        dimension=ControlDimension.TESTING.value,
        cumulative=True,
        note=(
            "ADDS. Tier 4's only addition is 'Rehearsed containment'; its effective set is "
            "that plus evaluations, repeated runs, red team and independent validation."
        ),
    ),
    ControlDimensionSpec(
        dimension=ControlDimension.REVALIDATION.value,
        cumulative=False,
        note="Replaces. Tier 4 is six-monthly INSTEAD of annually, not as well as.",
    ),
)


class Tier4PredicateSpec(BaseModel):
    """The predicate as published: the source sentence, the three conditions, and the rule."""

    source_statement: str = TIER_4_PREDICATE_SOURCE
    conditions: List[Tier4Condition] = Field(default_factory=lambda: list(TIER_4_PREDICATE))
    conjunction: str = Field(
        default="ALL",
        description="All three conditions must hold. ALL, never ANY, never a count.",
    )
    note: str = Field(
        default=(
            "A qualifying predicate, not a score threshold. A use case meeting all three "
            "conditions is Tier 4 regardless of its factor scores; one not meeting them "
            "cannot reach Tier 4 by scoring alone. The qualifying SCORES are provisional - "
            "the three CONDITIONS are the operator's own words."
        )
    )


class TieringMethodologyResponse(BaseModel):
    """The whole methodology, published so no UI has to restate any of it."""

    tiers: List[TierControlSet] = Field(
        description="All four tiers with the five dimensions resolved - POLICIES and TESTING cumulatively."
    )
    factors: List[RiskFactor] = Field(
        description="The ten factors, as data. PROVISIONAL - see `provenance`."
    )
    factor_score_scale: Dict[str, int] = Field(
        default_factory=lambda: {"min": FACTOR_SCORE_MIN, "max": FACTOR_SCORE_MAX},
        description="Three levels, so the highest factor score IS the tier it sets for tiers 1-3.",
    )
    rules: List[MethodologyRule] = Field(default_factory=lambda: list(TIERING_RULES))
    tier_4_predicate: Tier4PredicateSpec = Field(default_factory=Tier4PredicateSpec)
    control_dimensions: List[ControlDimensionSpec] = Field(
        default_factory=lambda: list(CONTROL_DIMENSION_SPECS)
    )
    provenance: FactorSetProvenance = Field(default_factory=lambda: FACTOR_SET_PROVENANCE)
    evidence_requirement: str = Field(
        default=(
            "Risk domain, 2.2: 'Tier record with its ten factor scores, approver and date'. "
            "A tier assignment is persisted as a record carrying all ten scores, the derived "
            "tier, the approver and the date - POST /govern/use-case-portfolio/{id}/tier - "
            "and is not recomputed on read."
        )
    )
    live: bool = True
    source: str = "static"
    note: str = Field(
        default=(
            "The methodology is code, not data, so it is always live - the same property "
            "GET /stages publishes. What is NOT settled is the factor SET: the four tiers, "
            "the five dimensions and the two rules are the operator's, the ten factor names "
            "are this module's proposal from repository evidence, and `provenance` says "
            "which is which. Calibrate the factors rather than reading them as signed."
        )
    )


# ───────────────────────────── the store snapshot ─────────────────────────────


class TierStoreSnapshot(BaseModel):
    """One read of the tier store. Carries `live` so the TTL cache can refuse to cache it.

    TRI-STATE `source`, for the reason `GovernUseCaseLifecycleService._load_all` spells out
    at length: `dynamodb` (the table answered), `memory` (no table is CONFIGURED, so this
    process's dict IS the store), `unavailable` (a table is configured and the call FAILED).
    A boolean cannot carry those three, and collapsing the last two reports an absent setting
    as an outage.

    `live` is True only for `dynamodb`. That is what `should_cache=lambda r: r.live` keys off:
    an `unavailable` read must never be cached, or one transient failure pins the whole
    surface to unreadable for a TTL window, and a `memory` read must not be cached either
    because the dict it came from is already in this process.
    """

    records: Dict[str, UseCaseTierRecord] = Field(default_factory=dict)
    unparseable: int = 0
    source: str
    live: bool


class TierProposalStoreSnapshot(BaseModel):
    """One read of the PROPOSAL store. Same tri-state `source` contract as above.

    A SEPARATE SNAPSHOT TYPE RATHER THAN A WIDER `TierStoreSnapshot`, because the two hold
    different types and a caller that could receive either would have to ask which it got.
    `UseCaseTierProposal` is not an evidence artifact and `UseCaseTierRecord` is; a container
    that blurs them is how a proposal ends up rendered as an approval.

    `live` is True only for `source="dynamodb"`, for the reason given above - and it matters
    more here, not less: an unreadable proposal store must report READ_FAILED rather than
    "nobody has proposed a tier", which is a believable and completely wrong answer.
    """

    proposals: Dict[str, UseCaseTierProposal] = Field(default_factory=dict)
    unparseable: int = 0
    source: str
    live: bool


# ───────────────────────── when is it next due ─────────────────────────


class RevalidationStatus(str, Enum):
    """Where a use case stands against its tier's cadence.

    `UNKNOWN` IS A FIRST-CLASS ANSWER AND THE OTHER THREE ARE NOT ITS FALLBACK. An untiered
    use case, a use case that has never been deployed, and an unreadable lifecycle history
    all produce UNKNOWN - because the alternative is publishing `CURRENT`, which asserts
    that a system has been re-checked recently when nothing of the kind was measured. That
    is the single most dangerous shape on this surface: a governance dashboard reporting a
    whole portfolio as up to date because it could not read anything.
    """

    CURRENT = "current"
    DUE_SOON = "due-soon"
    OVERDUE = "overdue"
    UNKNOWN = "unknown"


#: How far ahead counts as "due soon". Not a threshold on the control - the control is the
#: cadence - but on the WARNING, so an operator sees a Tier 4 six-monthly review coming
#: before the day it lapses.
DUE_SOON_DAYS: int = 30


class RevalidationDue(BaseModel):
    """When a use case is next due for revalidation, per ITS OWN tier's cadence.

    NOT A GATE VERDICT. A SCHEDULE is a different statement from a verdict: "this system was
    last confirmed fit on date X and its tier says re-check every N months" is computable
    without assuming the answer, where "has the revalidation evaluation been done" is what
    REQ-28 decides. Answering REQ-28 from the lifecycle history's entry into Revalidated
    would be circular - the history records the outcome the gate is deciding.

    THIS DOCSTRING SAID "deliberately not wired into REQ-28" UNTIL 2026-11-30, AND THAT HALF
    IS NOW FALSE. REQ-28 is wired, and `anchored_at` below is one of its two inputs - but as
    a CLOCK ORIGIN, not as a verdict, which is what keeps the circularity above avoided:

      * `anchored_at` says when the last confirmation of fitness was. REQ-28 to REQ-31 sit
        on the DEPLOYED gate (`STAGES_WITHOUT_A_GATE` records that Revalidated is a cycle
        with no gate of its own), so at evaluation time the use case has not yet entered
        Revalidated for the current cycle and this date is necessarily in the past.
      * the EVIDENCE is an evaluation run's own date, read from the evaluations store via
        `EvaluationStore.runs_for_use_case`. A different store, and an independent fact.

    So the gate asks "is there a completed evaluation attributed to this use case, dated
    after `anchored_at`" - never "did somebody record a Revalidated transition".

    NOTHING HERE CHANGED FOR THE GATE'S SAKE, and nothing should: this block is still a
    schedule, `status` is still about being OVERDUE rather than about readiness, and a
    consumer wanting the verdict must read REQ-28's result rather than infer it from
    `status`. The two answer different questions and can legitimately disagree - a use case
    can be CURRENT on its schedule with no evaluation since its last confirmation, and
    OVERDUE with a fresh one.
    """

    status: RevalidationStatus
    cadence: Optional[RevalidationCadence] = Field(
        None, description="Null when the use case has no RECORDED tier to take a cadence from."
    )
    anchored_at: Optional[datetime] = Field(
        None,
        description=(
            "The last time this use case was confirmed fit - its most recent entry into "
            "Revalidated, or its first entry into Deployed if it has never been "
            "revalidated. Null when it has never been deployed or the history is unread."
        ),
    )
    anchor_stage: Optional[str] = Field(
        None, description="Which stage entry anchored the clock. Published so the date is auditable."
    )
    due_at: Optional[datetime] = None
    days_remaining: Optional[int] = Field(
        None,
        description=(
            "SIGNED: negative when overdue. Null whenever either end is unknown - never 0, "
            "which would read as 'due today'."
        ),
    )
    reason: str = Field(
        description="Why this answer, in a sentence an operator can act on or dispute."
    )


def add_months(when: datetime, months: int) -> datetime:
    """`when` plus `months` calendar months, clamping the day to the target month's length.

    NOT `timedelta(days=months * 30)`. A 30-day month approximation puts a 12-month cadence
    5 days early every year, which silently turns an annual control into a 360-day one and
    makes a use case read OVERDUE before it is. And the clamp is not pedantry: 31 August
    plus 6 months has no 31 February, so the naive `replace(month=...)` raises `ValueError`
    on exactly the dates most likely to be a real deployment date.
    """
    month_index = when.month - 1 + months
    year = when.year + month_index // 12
    month = month_index % 12 + 1
    # Days in the target month, without importing calendar: step back from the 1st of the
    # month after.
    if month == 12:
        next_month_first = datetime(year + 1, 1, 1)
    else:
        next_month_first = datetime(year, month + 1, 1)
    last_day = (next_month_first - timedelta(days=1)).day
    return when.replace(year=year, month=month, day=min(when.day, last_day))


def revalidation_anchor(history: List[Any]) -> Tuple[Optional[datetime], Optional[str]]:
    """The last time a use case was confirmed fit, and which stage entry says so.

    THE MOST RECENT ENTRY INTO REVALIDATED, else the FIRST ENTRY INTO DEPLOYED. The order
    matters and neither half is arbitrary:

    * Revalidated is by definition the most recent confirmation, so once one exists the
      clock restarts from it - Deployed <-> Revalidated is a CYCLE, so a use case that has
      been round the loop three times must measure from the third pass, not the first.
    * With no revalidation yet, the clock starts when the system went LIVE. The FIRST entry
      into Deployed, not the most recent: a use case that cycled Deployed -> Revalidated ->
      Deployed has a later Deployed entry, and measuring from it would restart the clock on
      a step that is not a revalidation. (In that case a Revalidated entry exists anyway and
      wins, so this is belt and braces - but a history that records Deployed twice with no
      Revalidated between them is a data state nothing prevents, and the later entry would
      silently grant a fresh full interval.)

    Reads `stage` and `at` with `getattr` so a shape change in the lifecycle module costs
    this one field rather than raising. Returns `(None, None)` for an empty or unrecognised
    history, which the caller must report as UNKNOWN rather than as current.
    """
    revalidated: List[datetime] = []
    deployed: List[datetime] = []
    for entry in history or []:
        stage = getattr(entry, "stage", None)
        at = getattr(entry, "at", None)
        if not isinstance(at, datetime):
            continue
        value = getattr(stage, "value", stage)
        if value == "Revalidated":
            revalidated.append(at)
        elif value == "Deployed":
            deployed.append(at)
    if revalidated:
        return max(revalidated), "Revalidated"
    if deployed:
        return min(deployed), "Deployed"
    return None, None


def revalidation_due(
    cadence: Optional[RevalidationCadence],
    anchored_at: Optional[datetime],
    *,
    anchor_stage: Optional[str] = None,
    now: Optional[datetime] = None,
    history_unreadable_reason: Optional[str] = None,
) -> RevalidationDue:
    """Where a use case stands against its cadence. Every unknown is NAMED, never defaulted.

    `history_unreadable_reason` separates "the history says this use case has never been
    deployed" from "the history could not be read" - both give UNKNOWN, and collapsing them
    would report an outage as a fact about the use case.
    """
    now = now or datetime.utcnow()

    if history_unreadable_reason is not None:
        return RevalidationDue(
            status=RevalidationStatus.UNKNOWN,
            cadence=cadence,
            reason=history_unreadable_reason,
        )

    if cadence is None:
        return RevalidationDue(
            status=RevalidationStatus.UNKNOWN,
            anchored_at=anchored_at,
            anchor_stage=anchor_stage,
            reason=(
                "This use case has no recorded risk tier, so there is no cadence to measure "
                "against. A tier sets the revalidation interval - record one to get a due "
                "date. Deliberately not defaulted to an annual review: a cadence nobody "
                "agreed to is not a control."
            ),
        )

    if anchored_at is None:
        return RevalidationDue(
            status=RevalidationStatus.UNKNOWN,
            cadence=cadence,
            reason=(
                "This use case has never entered Deployed, so the revalidation clock has "
                f"not started. Its tier requires {cadence.statement.lower()} once it is "
                "live. Reported as unknown rather than current: nothing has been re-checked "
                "because nothing has been deployed."
            ),
        )

    due_at = add_months(anchored_at, cadence.interval_months)
    days = (due_at - now).days
    if days < 0:
        status = RevalidationStatus.OVERDUE
    elif days <= DUE_SOON_DAYS:
        status = RevalidationStatus.DUE_SOON
    else:
        status = RevalidationStatus.CURRENT

    anchor_note = f" (anchored on its entry into {anchor_stage})" if anchor_stage else ""
    if status is RevalidationStatus.OVERDUE:
        reason = (
            f"Revalidation was due on {due_at.date().isoformat()} and is {abs(days)} "
            f"day{'s' if abs(days) != 1 else ''} overdue. The tier requires "
            f"{cadence.statement.lower()}, measured from "
            f"{anchored_at.date().isoformat()}{anchor_note}."
        )
    else:
        reason = (
            f"Next revalidation due {due_at.date().isoformat()}, in {days} "
            f"day{'s' if days != 1 else ''}. The tier requires {cadence.statement.lower()}, "
            f"measured from {anchored_at.date().isoformat()}{anchor_note}."
        )

    return RevalidationDue(
        status=status,
        cadence=cadence,
        anchored_at=anchored_at,
        anchor_stage=anchor_stage,
        due_at=due_at,
        days_remaining=days,
        reason=reason,
    )

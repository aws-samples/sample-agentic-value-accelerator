"""A MEASURED ABSENCE IS NOT A MISSING ENTRY, AND THE COST SURFACE NOW SAYS WHICH.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT THIS DEFENDS, measured 2026-11-12
══════════════════════════════════════════════════════════════════════════════════════════

`GET /govern/evals/automation-plan` publishes `max_cost_usd_per_firing: 8.0516` with
`cost_usd: None`, because 5 of the 6 models the live weekly schedule names have a published
rate and one does not: `us.anthropic.claude-haiku-5-5`. The cadence is ENABLED
(`cron(0 6 ? * MON *)`, verified against `scheduler:GetSchedule` on 2026-11-12), so this is
a real number an operator needs.

`cost_basis` used to end:

    "No rate for us.anthropic.claude-haiku-5-5 in core/model_pricing.py -- add one with its
     provenance; do not infer a price from a sibling model."

The second clause is a good rule and it stays. **The first clause was a false instruction on
a cost surface**: it told the reader the number was one commit away. It is not, and that was
established by search:

  1. `pricing:GetAttributeValues(ServiceCode=AmazonBedrock, AttributeName=usagetype)` in
     us-east-1, paginated in full: 13,279 usage types, of which exactly TWO mention Haiku and
     both are Claude 3. Zero of the 13,279 contain the string "anthropic".
  2. The AWS model card for the model says it is "offered and billed through AWS
     Marketplace" and defers to the Bedrock pricing page - a circular reference whose
     Anthropic section emits no table in static markup (every other provider's does).
  3. The decisive one: the same model card states Claude Haiku 5.5 uses TIERED long-context
     pricing - one rate up to 100,000-token prompts, a higher one above that, cache legs
     included. `ModelRate` carries ONE input/output pair and has no tier concept, so this
     table could not hold a correct entry even with the numbers in hand, and which tier
     applies depends on per-request prompt length that `price_tokens` never sees.

So the fix was NOT to add a rate. It was to record the absence as DATA, beside the table it
is about, and to publish it instead of an instruction nobody can carry out.

── WHAT A PASS HERE DOES AND DOES NOT MEAN ────────────────────────────────────────────────
It does NOT mean the rate is right, because no rate was added. It means: the registry cannot
describe a model that is in fact priced, every entry carries a method and a date, and the
surface's two arms - measured absence vs unfilled gap - are each reachable and each say the
right thing.
"""

import json
import re

import pytest

from core.model_pricing import (
    MODEL_RATES,
    NO_PUBLISHED_RATE,
    rate_for_model,
    unpublished_rate,
)
from services.govern_eval_automation_service import (
    GovernEvalAutomationService,
    cost_drivers_from_target_input,
)
from services.govern_evals_service import GovernEvalsService

#: The id the LIVE schedule names, verbatim from `scheduler:GetSchedule` on 2026-11-12.
#: Written out in full rather than built from the registry key, so a key that stopped
#: matching the real-world id would fail here instead of silently matching itself.
LIVE_UNPRICED_ID = "us.anthropic.claude-haiku-5-5"

#: A model with a VERIFIED rate, and the nearest neighbour to the unpriced one: these two ids
#: differ by one character in the version, so a sloppy substring key would claim both.
LIVE_PRICED_NEIGHBOUR = "us.anthropic.claude-haiku-4-5-20251001-v1:0"

#: A made-up vendor, guaranteed to be in NEITHER structure. Not a real unpriced model, so
#: adding a rate or a registry entry for a real one cannot flip this fixture's branch.
GENUINELY_UNKNOWN_ID = "examplevendor.model-nobody-has-looked-at-v9"


# ══════════════════════════════════════════════════════════════════════════════════════
# 1. NO RATE WAS INVENTED. The thing most worth asserting is the thing not done.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_unpriced_model_is_still_unpriced_and_no_sibling_claims_it():
    """MUTATION TARGET: a fabricated rate added for Claude Haiku 5.5.

    The whole point of the change this file defends is that NO number was invented. If a
    rate appears for this id without AWS publishing one, this is the assertion that says so
    - and `test_the_registry_cannot_describe_a_priced_model` below says it a second,
    independent way, because one `is None` is cheap to delete.
    """
    assert rate_for_model(LIVE_UNPRICED_ID) is None
    # And no family key reaches it by accident. `claude-haiku-4-5` is one character away.
    assert not [k for k in MODEL_RATES if k in LIVE_UNPRICED_ID.lower()]
    # The neighbour IS priced, so the two sides of the collision are both pinned: a key
    # broadened to catch 5.5 would almost certainly also stop being specific here.
    neighbour = rate_for_model(LIVE_PRICED_NEIGHBOUR)
    assert neighbour is not None
    assert (neighbour.input, neighbour.output) == (0.001, 0.005)


# ══════════════════════════════════════════════════════════════════════════════════════
# 2. THE REGISTRY CANNOT GO STALE SILENTLY.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_registry_is_not_empty_so_this_file_cannot_pass_vacuously():
    """Every loop below iterates the registry. An empty one makes them all green."""
    assert len(NO_PUBLISHED_RATE) >= 1
    assert "claude-haiku-5-5" in NO_PUBLISHED_RATE


@pytest.mark.parametrize("key", sorted(NO_PUBLISHED_RATE))
def test_the_registry_cannot_describe_a_priced_model(key):
    """THE STALE-ENTRY DIRECTION, which is the one a registry of absences loses first.

    The day AWS publishes a rate and somebody adds it to `MODEL_RATES`, the entry here
    becomes a false claim on a cost surface - and nothing else in the codebase would notice,
    because `unpublished_rate` is only consulted when `rate_for_model` already returned None.
    Asserted on the bare key AND on the real-world id shape, because the two match through
    different amounts of the string.
    """
    assert rate_for_model(key) is None, (
        f"{key} is in NO_PUBLISHED_RATE but MODEL_RATES now prices it. Delete the registry "
        f"entry - it is now claiming no rate exists for a model that has one."
    )
    assert rate_for_model(f"us.anthropic.{key}") is None
    assert rate_for_model(f"global.anthropic.{key}") is None


@pytest.mark.parametrize("key", sorted(NO_PUBLISHED_RATE))
def test_every_entry_carries_its_method_and_its_date(key):
    """CARRY THE METHOD WITH THE NUMBER - and "there is no number" is a measurement too.

    An absence asserted without its detector is the shape this repo keeps retracting: the
    next reader cannot tell a search that was run from a search that was assumed, so they
    re-run it, which is exactly the waste this registry exists to end.
    """
    entry = NO_PUBLISHED_RATE[key]
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", entry.measured_on), entry.measured_on
    # The method has to NAME a detector, not gesture at one. Both an API call and a document
    # source are required: either alone has been enough to reach a wrong conclusion here
    # before (the Price List API alone cannot see a Marketplace-billed model at all).
    assert "pricing:GetAttributeValues" in entry.method
    assert "aws.amazon.com" in entry.method
    # ...and it has to be long enough to be a method rather than a label.
    assert len(entry.method) > 300, len(entry.method)
    assert len(entry.reason) > 300, len(entry.reason)
    # The summary RENDERS, as 10px body copy at `loop/CadenceApplyArm.tsx:267`. It must be a
    # sentence and it must be short, because the alternative that was rejected was pasting
    # the ~1,900-character `reason` onto the page.
    assert 80 < len(entry.summary) < 400, len(entry.summary)


def test_the_haiku_entry_states_the_fact_that_makes_a_rate_IMPOSSIBLE_not_just_absent():
    """The two claims are different and only one of them settles the question.

    "AWS has not published it" invites someone to go and find it. "The model is billed on
    tiered pricing and this table has one rate per model" says that even finding it would
    not produce a correct entry - which is why that clause is pinned separately. It is also
    the fact the 2026-11-10 pass did not have.
    """
    entry = NO_PUBLISHED_RATE["claude-haiku-5-5"]
    for claim in ("TIERED", "100,000-token prompts"):
        assert claim in entry.summary, claim
    assert "no on-demand token rate" in entry.summary
    # The full record carries WHY a first-party figure was not used, because that is the
    # tempting wrong answer: the number exists, it is just for a different platform.
    assert "FIRST-PARTY" in entry.reason
    assert "partner-operated" in entry.reason
    assert "across PLATFORMS" in entry.reason
    # ── ADDED AFTER A MUTATION SURVIVED, 2026-11-12 ───────────────────────────────────────
    # The clause tying a cross-PLATFORM inference to the module's OWN existing rule against
    # inferring from a sibling MODEL is the argument that makes "no rate was added"
    # defensible rather than merely stated. A mutation that deleted exactly that clause
    # passed 12/12 - "across PLATFORMS" survived it, so every assertion above still held
    # while the record lost its justification. Pinned now.
    assert "sibling MODEL" in entry.reason


def test_the_matcher_answers_about_the_live_id_and_not_only_about_its_own_key():
    assert unpublished_rate(LIVE_UNPRICED_ID) is not None
    assert unpublished_rate("global.anthropic.claude-haiku-5-5") is not None
    # A PRICED model is not in it. If it were, `_unpriced_clause` would never fire for a
    # genuine gap and the old instruction would become unreachable.
    assert unpublished_rate(LIVE_PRICED_NEIGHBOUR) is None
    assert unpublished_rate(GENUINELY_UNKNOWN_ID) is None
    assert unpublished_rate(None) is None
    assert unpublished_rate("") is None


# ══════════════════════════════════════════════════════════════════════════════════════
# 3. THE SURFACE PUBLISHES IT. Both arms, each reachable, each saying the right thing.
# ══════════════════════════════════════════════════════════════════════════════════════

#: The exact sentence the registry replaces for a MEASURED absence. Kept as a constant so
#: both arms below compare against the same string, and so a reword of the real code that
#: forgets one arm cannot pass on the other.
OLD_INSTRUCTION = "add one with its provenance"


def _clause(ids):
    return GovernEvalAutomationService._unpriced_clause(list(ids))


def test_a_measured_absence_publishes_the_finding_and_NOT_the_false_instruction():
    """MUTATION TARGET: `_unpriced_clause` reverted to one arm for every id.

    The id must still be named - a reader cannot act on "one model has no rate" - and the
    date and the registry's own name must travel with it so the claim is checkable.
    """
    out = _clause([LIVE_UNPRICED_ID])
    assert "NO PUBLISHED RATE to add" in out
    assert LIVE_UNPRICED_ID in out
    assert "TIERED" in out
    assert "2026-11-12" in out
    assert "core/model_pricing.NO_PUBLISHED_RATE" in out
    # THE POINT: the instruction that could not be carried out is gone for this id.
    assert OLD_INSTRUCTION not in out


def test_a_GENUINE_gap_still_gets_the_original_instruction():
    """THE ASYMMETRY IS THE DESIGN, so the other arm is pinned just as hard.

    For a model nobody has looked at, "add one with its provenance" is correct advice and
    deleting it would be a regression. A change that routed every id down the measured-
    absence arm would pass the test above and fail this one.
    """
    out = _clause([GENUINELY_UNKNOWN_ID])
    assert OLD_INSTRUCTION in out
    assert GENUINELY_UNKNOWN_ID in out
    assert "do not infer a price from a sibling model" in out
    assert "NO PUBLISHED RATE to add" not in out


def test_both_arms_in_one_firing_name_both_models():
    """A firing can contain one of each, and neither may be swallowed by the other.

    Asserted because the obvious implementation - an `if/else` over the whole list - gets
    this wrong while passing both single-id tests above.
    """
    out = _clause([LIVE_UNPRICED_ID, GENUINELY_UNKNOWN_ID])
    assert LIVE_UNPRICED_ID in out
    assert GENUINELY_UNKNOWN_ID in out
    assert OLD_INSTRUCTION in out
    assert "NO PUBLISHED RATE to add" in out


def test_the_clause_makes_no_forward_reference_to_a_bound_that_may_not_exist():
    """The bound is appended by the CALLER and only when `_ceiling_cost` succeeds.

    An earlier draft ended "the bound below is the honest treatment, not a rate", which
    would have pointed at nothing whenever the ceiling could not be computed. This repo has
    had two cross-references rot exactly that way, so the clause is pinned to say nothing
    about text it cannot see.
    """
    out = _clause([LIVE_UNPRICED_ID])
    assert "bound below" not in out
    assert "BOUNDED" not in out


# ══════════════════════════════════════════════════════════════════════════════════════
# 4. END TO END, over the REAL estimator and the REAL schedule payload shape.
# ══════════════════════════════════════════════════════════════════════════════════════


class _FakeEvals(GovernEvalsService):
    """The REAL `_estimate_cost` over a stubbed dataset read.

    `_estimate_cost` is deliberately not stubbed: it is the repo's one definition of what an
    evaluation job costs, and stubbing it would make every assertion below a statement about
    the stub. The 150 records / 102.1 / 1156.3 fixture is the live dataset's own measurement
    (`fsi-drift-probe-150-v1.jsonl`), so the figures crossed here are the real ones.
    """

    def __init__(self):
        super().__init__(region="us-east-1")

    def _read_dataset(self, s3_uri: str):
        return (150, "v1", 102.1, 1156.3)


def _drivers(models):
    return cost_drivers_from_target_input({
        "Target": {
            "Input": json.dumps({
                "models": list(models),
                "dataset": "s3://bucket/evaluation-datasets/probe.jsonl",
                "output": "s3://bucket/evaluation-output/",
                "roleArn": "arn:aws:iam::111122223333:role/AVAGovernModelEvalRole",
                "judge": "us.amazon.nova-pro-v1:0",
                "metricNames": [
                    "Builtin.Correctness", "Builtin.Faithfulness",
                    "Builtin.Harmfulness", "Builtin.Refusal",
                ],
                "stamp": "<aws.scheduler.scheduled-time>",
            }),
        },
    })


def _estimate(models):
    svc = GovernEvalAutomationService(region="us-east-1")
    svc._evals = _FakeEvals()
    return svc._estimate_firing_cost(_drivers(models))


#: The six models the LIVE schedule names, in order, measured 2026-11-12.
LIVE_MODELS = [
    "us.anthropic.claude-sonnet-5",
    LIVE_UNPRICED_ID,
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us.anthropic.claude-opus-4-8",
    LIVE_PRICED_NEIGHBOUR,
    "us.amazon.nova-micro-v1:0",
]


def test_the_live_model_set_still_degrades_to_UNKNOWN_with_a_bound_beside_it():
    """THE BRANCH THIS CHANGE LIVES ON, crossed with the real six-model payload.

    A fixture that did not actually contain an unpriced model would make every assertion in
    section 3 a statement about a helper nothing calls - the "fixture does not cross the
    branch" shape CLAUDE.md names. This one crosses it with the live schedule's own list.
    """
    cost, basis, records, ceiling = _estimate(LIVE_MODELS)
    # The total stays None. A partial sum wearing the name of a total is the defect
    # `core/model_pricing.py` was rewritten to prevent.
    assert cost is None
    assert records == 150
    # The bound is a DIFFERENT claim and is stateable here. Pinned as a positive value, not
    # merely as `is not None`.
    assert ceiling is not None
    assert ceiling == pytest.approx(8.0516, abs=0.02)
    assert "5 of 6 model(s) have a published rate" in basis
    assert "HIGHER by an unknown amount" in basis
    assert "BOUNDED: at most $8.05 per firing" in basis
    # ...and the new clause really reaches the published field, not just the helper.
    assert "NO PUBLISHED RATE to add" in basis
    assert OLD_INSTRUCTION not in basis


def test_a_fully_priced_set_publishes_a_real_total_and_none_of_this_text():
    """The other side of the same branch: no absence, so no absence sentence.

    Without this, a `_unpriced_clause` that returned its sentence unconditionally would pass
    every assertion above.
    """
    cost, basis, _records, ceiling = _estimate(
        [m for m in LIVE_MODELS if m != LIVE_UNPRICED_ID]
    )
    assert cost is not None and cost > 0
    assert ceiling is None
    assert "ESTIMATE, from core/model_pricing.py" in basis
    assert "NO PUBLISHED RATE to add" not in basis
    assert OLD_INSTRUCTION not in basis
    # And the figure the old basis published as the priced subset is the figure this path
    # now publishes as the total, which is what makes the two sentences comparable.
    assert cost == pytest.approx(4.36, abs=0.02)


# ══════════════════════════════════════════════════════════════════════════════════════════
# EVERY PRICED MODEL'S RATE PROVENANCE MUST REACH THE BASIS, NOT JUST THE FIRST ONE'S
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# `_estimate_firing_cost` accumulated assumptions with:
#
#     if not assumptions:
#         assumptions = list(est.assumptions)
#
# so it kept the FIRST priced model's list and threw the rest away. The per-model lists are
# not interchangeable: four entries are generic and byte-identical across models, but
# `_estimate_cost` appends a MODEL-SPECIFIC note only when that model's own rate is an
# estimate -- "the rate for {mid} is itself an estimate (provenance: ...)".
#
# MEASURED 2026-11-12 with `rate_for_model` over the live six-model schedule: exactly two of
# the five priced models carry `estimated=True / BEST_KNOWN`, and the one that happens to be
# FIRST in the list is `claude-sonnet-5`. So sonnet-5's provenance was disclosed and
# `claude-opus-4-8`'s was dropped, under a sentence reading "All N model(s) priced." A cost
# surface that under-reports how many of its inputs are guesses is the same defect class as a
# number under a Live badge that nothing measured.
#
# THE FIXTURE CROSSES THE BRANCH. A single-model set could not fail either way, and a set
# whose only estimated rate is the first element would pass with the bug intact -- which is
# exactly the shape of unfailable gate this repo has recorded five times. The set below has
# an estimated rate in a NON-FIRST position on purpose.

#: Priced models from the live schedule whose rate is itself an estimate. Measured, not
#: assumed: `rate_for_model(m).estimated is True` for these two and False for the other three.
ESTIMATED_RATE_MODELS = [
    "us.anthropic.claude-sonnet-5",
    "us.anthropic.claude-opus-4-8",
]


def test_every_estimated_rate_is_disclosed_not_just_the_first():
    """The defect, pinned by the model whose provenance used to vanish.

    `claude-opus-4-8` sits AFTER `claude-sonnet-5` in the live list, so restoring the
    `if not assumptions` short-circuit drops it and this test goes red.
    """
    priced = [m for m in LIVE_MODELS if m != LIVE_UNPRICED_ID]
    cost, basis, _records, ceiling = _estimate(priced)
    assert cost is not None, "fixture must be on the fully-priced branch"
    assert ceiling is None
    assert "All " in basis and "model(s) priced" in basis

    for model_id in ESTIMATED_RATE_MODELS:
        assert model_id in priced, f"{model_id} must be in the fixture to be assertable"
        assert model_id in basis, (
            f"the rate for {model_id} is an estimate and its provenance is NOT in the "
            f"published basis -- the assumptions were taken from one model only"
        )
        assert f"the rate for {model_id} is itself an estimate" in basis

    # BEST_KNOWN must be named as the provenance, not merely implied by the word estimate.
    assert "BEST_KNOWN" in basis


def test_the_fixture_really_crosses_the_branch():
    """Guards the gate above from becoming unfailable.

    If the estimated-rate models ever all move to position 0, or all become VERIFIED, the
    test above passes with the defect restored. So this asserts the two properties that make
    it a real test: at least two priced models carry an estimated rate, and at least one of
    them is NOT the first element.
    """
    from core.model_pricing import rate_for_model

    priced = [m for m in LIVE_MODELS if m != LIVE_UNPRICED_ID]
    estimated = [m for m in priced if (rate_for_model(m) or _NO).estimated]
    assert len(estimated) >= 2, (
        f"only {len(estimated)} priced model(s) have an estimated rate, so the "
        f"first-only bug would be invisible: {estimated}"
    )
    assert estimated != [priced[0]], "every estimated rate is the first element"
    assert any(priced.index(m) > 0 for m in estimated), (
        "no estimated rate sits after position 0, so dropping all but the first would pass"
    )
    assert sorted(estimated) == sorted(ESTIMATED_RATE_MODELS), (
        f"the measured set changed: {estimated} vs the recorded {ESTIMATED_RATE_MODELS}. "
        f"Re-derive rather than editing the constant to match."
    )


def test_the_generic_assumptions_are_not_repeated_once_per_model():
    """Accumulating must DEDUPLICATE, or the basis grows by five copies of four sentences.

    The four generic entries are byte-identical per model, so the fix would otherwise trade
    a dropped disclosure for an unreadable one.
    """
    priced = [m for m in LIVE_MODELS if m != LIVE_UNPRICED_ID]
    _cost, basis, _records, _ceiling = _estimate(priced)
    assert basis.count("4 characters per token") == 1
    assert basis.count("judge reads prompt + candidate answer + reference") == 1
    # And the model-specific notes are NOT collapsed with each other.
    assert basis.count("is itself an estimate") == len(ESTIMATED_RATE_MODELS)


class _NO:
    """Stand-in so a missing rate reads as not-estimated rather than raising."""

    estimated = False


def test_the_UNPRICED_branch_also_discloses_the_priced_subsets_provenance():
    """THE BRANCH THE LIVE SYSTEM ACTUALLY TAKES, and it published no assumptions at all.

    Measured by driving `GET /govern/evals/automation-plan` against the running stack on
    2026-11-13: the weekly schedule names six models, one has no published rate, so every
    real request lands on the UNKNOWN branch with `cost_usd: None` and a $8.0516 ceiling.

    That branch's sentence is "N of M model(s) have a published rate and those alone
    estimate $X per firing" -- and $X is itself built on two BEST_KNOWN rates. The reader
    was told none of it, so the figure most likely to be quoted as a floor was the one with
    its provenance stripped, while the fully-priced branch (which nothing reaches) disclosed
    everything. The honesty was on the dead path.

    This test exists because fixing the accumulation on the priced branch changed NOTHING on
    the wire, which only driving the live endpoint revealed.
    """
    cost, basis, _records, ceiling = _estimate(LIVE_MODELS)
    assert cost is None, "fixture must be on the UNPRICED branch"
    assert ceiling is not None
    assert "UNKNOWN, not partial" in basis

    # The subset figure is published...
    assert "those alone estimate" in basis
    # ...and so is what it rests on.
    assert "The priced subset's own assumptions" in basis
    for model_id in ESTIMATED_RATE_MODELS:
        assert model_id in basis, (
            f"{model_id} has an estimated rate and contributes to the published subset "
            f"total, but its provenance is absent from the UNPRICED branch's basis"
        )
    assert basis.count("is itself an estimate") == len(ESTIMATED_RATE_MODELS)
    assert "BEST_KNOWN" in basis
    # The generic assumptions ride along once each, not once per model.
    assert basis.count("4 characters per token") == 1


def test_the_unpriced_branch_omits_the_subset_note_when_there_is_nothing_to_say():
    """Guards the clause from being unconditional.

    If no priced model had any assumption, appending "The priced subset's own assumptions: ."
    would publish an empty promise. Exercised with a set whose only entries are unpriced, so
    `assumptions` is empty and the clause must vanish.
    """
    cost, basis, _records, _ceiling = _estimate([LIVE_UNPRICED_ID, GENUINELY_UNKNOWN_ID])
    assert cost is None
    assert "UNKNOWN, not partial" in basis
    assert "The priced subset's own assumptions" not in basis


# ══════════════════════════════════════════════════════════════════════════════════════════
# AN UNOBTAINABLE BOUND IS NULL, NEVER A $0.00 BOUND
# ══════════════════════════════════════════════════════════════════════════════════════════
#
# FOUND BY MUTATION ON 2026-11-15, not by inspection, while grading the gates above.
# `_ceiling_cost` returns None when the bound itself cannot be priced, and that `return
# None` was pinned by NOTHING: mutating it to `return 0.0` left all 17 tests in this file
# green (`17 passed`), so it scored as a SURVIVOR.
#
# WHY A 0.0 BOUND IS WORSE THAN NO BOUND, and why this is an apply-path concern rather than
# a cosmetic one. The ceiling is the FOURTH return value of `_estimate_firing_cost`, reaches
# `AutomationPlanResponse.max_cost_usd_per_firing` via `cost_ceiling_usd`
# (`govern_eval_automation_service.py:737`, consumed at :1092, :1138 and :1177 -- the plan
# READ and both WRITE paths), and `cadence_apply_refusals` raises
# COST_UNKNOWN_WHILE_ENABLING only when the estimate AND the bound are BOTH None
# (`models/govern_eval_automation.py:890-893`). So a 0.0 bound would:
#
#   1. render "BOUNDED: at most $0.00 per firing" -- a recurring Bedrock bill of genuinely
#      unknown size, published as free; and
#   2. CLEAR the one refusal that exists to stop a cadence being enabled when nobody knows
#      what a firing costs.
#
# That is the null-to-zero path CLAUDE.md forbids, landing on the field an operator reads as
# the size of the bill they are about to start, and clearing its own guard on the way.
#
# THE FIXTURE CROSSES THE BRANCH VIA THE JUDGE, which is the only way to reach it. The
# bound substitutes the dearest PRICED model for each unpriced one, so the evaluated-model
# leg can always be bounded; the judge leg is NOT substituted, so an unpriceable judge is
# what makes the bound itself unobtainable. That is asserted below as a property of the
# fixture rather than assumed, so a future substitution of the judge turns this red instead
# of making it vacuous.


def _drivers_with_judge(models, judge):
    """`_drivers`, with the judge model as a parameter.

    A separate helper rather than a default argument on `_drivers`, so the six fixtures
    above keep the live schedule's real judge verbatim and cannot drift with this one.
    """
    return cost_drivers_from_target_input({
        "Target": {
            "Input": json.dumps({
                "models": list(models),
                "dataset": "s3://bucket/evaluation-datasets/probe.jsonl",
                "output": "s3://bucket/evaluation-output/",
                "roleArn": "arn:aws:iam::111122223333:role/AVAGovernModelEvalRole",
                "judge": judge,
                "metricNames": [
                    "Builtin.Correctness", "Builtin.Faithfulness",
                    "Builtin.Harmfulness", "Builtin.Refusal",
                ],
                "stamp": "<aws.scheduler.scheduled-time>",
            }),
        },
    })


def _estimate_with_judge(models, judge):
    svc = GovernEvalAutomationService(region="us-east-1")
    svc._evals = _FakeEvals()
    return svc._estimate_firing_cost(_drivers_with_judge(models, judge))


def test_the_judge_is_what_makes_a_bound_unobtainable():
    """Guards the fixture below from going vacuous.

    If the evaluated models were the only unpriced leg the bound would always be computable,
    and the test after this would be asserting about an unreachable branch. So: every model
    here is priced on its own, and the judge is not.
    """
    priced_models = [m for m in LIVE_MODELS if m != LIVE_UNPRICED_ID]
    assert len(priced_models) == 5
    for model_id in priced_models:
        rate = rate_for_model(model_id)
        assert rate is not None and rate.output is not None, (
            f"{model_id} must be priced for the judge to be the sole unpriced leg"
        )
    assert rate_for_model(GENUINELY_UNKNOWN_ID) is None, (
        "the judge fixture must have no rate, or the bound becomes computable"
    )


def test_an_unobtainable_bound_is_null_and_never_a_zero_bound():
    """`_ceiling_cost`'s `return None` -> `return 0.0` must go RED here.

    The published figure is UNMEASURED, so it is null. A 0.0 would be a measured negative
    -- "this firing is free" -- which nothing established.
    """
    priced_models = [m for m in LIVE_MODELS if m != LIVE_UNPRICED_ID]
    cost, basis, records, ceiling = _estimate_with_judge(
        priced_models, GENUINELY_UNKNOWN_ID
    )

    # No estimate: the judge leg is unpriced, so no model's total can be stated.
    assert cost is None, "fixture must be on the UNPRICED branch"
    assert records == 150
    assert "UNKNOWN, not partial" in basis

    # THE PROPERTY, asserted as an identity. `not ceiling` and `ceiling == 0` are both
    # satisfied by None as well as by 0.0, so neither could tell the two apart.
    assert ceiling is None, (
        f"the bound could not be computed, so it must be null; got {ceiling!r}. A 0.0 "
        f"here publishes a recurring bill of unknown size as free, and clears the refusal "
        f"that guards it."
    )

    # ...and no bound is claimed in the prose either, since the note is what a reader sees.
    assert "BOUNDED" not in basis
    assert "at most $" not in basis


def test_a_non_positive_bound_does_not_satisfy_the_refusal_that_guards_an_unknown_bill():
    """THE SAME HAZARD, GATED AT THE OTHER END -- the decision point, not the producer.

    The test above forbids PRODUCING a 0.0 bound. This one makes the refusal immune to one
    anyway, because the first draft of this pair asserted `unknown not in _codes(0.0)` --
    pinning the hazard as though it were desired behaviour, which would have turned a gate
    into an obstacle to fixing it. A zero bound now refuses, so the safety of a billable act
    no longer rests on a single `return None` in a single helper.

    A non-positive bound is never legitimate: the bound is only computed on the unpriced
    branch, which always has at least one model priced at the dearest rate on file.
    """
    from models.govern_eval_automation import (
        SCHEDULE_ENABLED,
        CadenceApplyRefusal,
        cadence_apply_refusals,
    )

    def _codes(bound):
        return [c for c, _d in cadence_apply_refusals(
            desired_state=SCHEDULE_ENABLED,
            enabled=False,
            schedule_exists=True,
            missing_definition=[],
            estimated_cost_usd_per_firing=None,
            max_cost_usd_per_firing=bound,
            cost_basis="NOT PRICED: fixture",
            reason="a sufficiently long and distinct reason for this cadence flip",
            dry_run=False,
        )]

    unknown = CadenceApplyRefusal.COST_UNKNOWN_WHILE_ENABLING.value

    # A null bound refuses: unmeasured, so the recurring spend is unbounded.
    assert unknown in _codes(None)
    # A 0.0 bound refuses TOO. It is the derive having failed, not a free firing.
    assert unknown in _codes(0.0)
    # A real bound CLEARS it on purpose -- the arm that makes the field worth having, and
    # without which this test would pass on a refusal that simply always fires.
    assert unknown not in _codes(8.0516)
    # The boundary the condition branches on is `> 0`, so cross it from just above.
    assert unknown not in _codes(0.01)

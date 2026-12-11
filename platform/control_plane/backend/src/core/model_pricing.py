"""model_pricing — the one place model token rates are defined for the backend.

WHY THIS EXISTS
---------------
There were three per-1K rate tables plus four more price surfaces, and they
disagreed. The same model could cost 3x more depending on which service answered:

  govern_cost_service._BEDROCK_PRICING   claude-opus-5  0.015 / 0.075
  govern_developer_ai_service.MODEL_COSTS claude-opus-5  0.005 / 0.025

`_BEDROCK_PRICING` has been deleted outright. It existed only to run BACKWARDS -
dividing Cost Explorer dollars by a rate to guess a token count - and its key
matcher could never match anything (it stripped hyphens from the key but not from
the model string), so all ten of its rows were dead and every estimate silently
used its `default` row. Real token counts come from CloudWatch, so the estimator
was both broken and unnecessary.

This module therefore covers FORWARD pricing only: measured tokens -> dollars.

PROVENANCE IS PART OF THE DATA
------------------------------
Current-generation Claude models on Bedrock are billed through AWS Marketplace and
their rates are NOT published in machine-readable form. Verified directly: across
all 11,621 `usagetype` values under service code `AmazonBedrock` in the AWS Price
List API, the only Anthropic entries are Claude 2.0, 2.1, 3 Haiku, 3 Sonnet and
Instant. The model cards say "For pricing, see the Amazon Bedrock Pricing page",
and that page renders its per-model tables client-side. That is a circular
reference with no reachable number.

So some rates here cannot be verified, and pretending otherwise is how a guess
becomes a quoted figure. Every rate carries its `provenance` and its `source`:

  VERIFIED    - traced to a specific AWS source, named in `source`.
  BEST_KNOWN  - the best figure available, NOT confirmed by an AWS source.
                Any user-visible number resting on one of these must be
                presented as an estimate.

CACHE MULTIPLIERS ARE PROVIDER-SPECIFIC
---------------------------------------
Do not apply one ratio across providers. Measured from published rates:
  Anthropic: cache write 1.25x input, cache read 0.10x input (90% discount).
  Amazon Nova: cache write $0.00 (not charged), cache read 0.25x input.
Cache rates are therefore stated explicitly per model, never derived.

UNITS
-----
USD per 1,000 tokens, matching every existing call site. `output` is None for
embedding-only models, which have no output rate at all - distinct from 0.0.

ADDING A MODEL
--------------
Order matters: `rate_for_model` takes the FIRST key that appears as a substring of
the model id, so specific keys must precede family keys. `claude-opus-4-5` has to
come before `claude-opus`, or Opus 4.5 silently inherits Claude-3-Opus pricing -
which is exactly the live 3x error this module was written to fix.

WHEN THERE IS NO RATE TO ADD
----------------------------
Do not invent one, and do not leave the absence unexplained either. `NO_PUBLISHED_RATE`
below records a MEASURED absence - the search that was run, the day it was run, and why
no entry in this table could be correct - so a consumer can tell "nobody has added this
yet" (actionable) from "AWS does not publish this" (not actionable). `rate_for_model`
still returns None in both cases; `unpublished_rate` is what distinguishes them.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Dict, Optional


class RateProvenance(str, Enum):
    """Whether a rate is traceable to an AWS source."""

    VERIFIED = "verified"
    BEST_KNOWN = "best_known"


@dataclass(frozen=True)
class ModelRate:
    """Per-1K-token rates for one model, with the provenance of those rates."""

    input: float
    # None for embedding-only models: they have no output rate, which is a
    # different statement from an output rate of zero.
    output: Optional[float]
    provenance: RateProvenance
    source: str
    # Explicit, never derived from `input` - the multiplier differs by provider.
    # None means the cache rate is unknown, not that caching is free.
    cache_read: Optional[float] = None
    cache_write: Optional[float] = None

    @property
    def estimated(self) -> bool:
        """True when a figure derived from this rate must be labelled an estimate."""
        return self.provenance is RateProvenance.BEST_KNOWN


_V = RateProvenance.VERIFIED
_B = RateProvenance.BEST_KNOWN

# Sources, spelled out once so each entry stays readable.
_S_PRICELIST = "AWS Price List API, service AmazonBedrock, us-east-1"
_S_OPUS45 = "AWS blog 'Claude Opus 4.5 now in Amazon Bedrock': $5/$25 per 1M"
_S_SONNET_HAIKU = (
    "AWS Cloud Financial Management blog 'Optimize LLM Costs on Amazon Bedrock': "
    "Sonnet 4.5 $3/$15 per 1M, Haiku 4.5 $1/$5 per 1M"
)
_S_MARKETPLACE = (
    "NOT PUBLISHED. Marketplace-billed; absent from the AWS Price List API and the "
    "model card defers to the pricing page, which renders rates client-side. Figure "
    "carried forward from the prior in-repo table."
)

# Ordered MOST SPECIFIC FIRST. See the module docstring on ordering.
MODEL_RATES: Dict[str, ModelRate] = {
    # ── Anthropic, specific versions ──────────────────────────────────────────
    # Opus 4.5 is the one current-generation Opus rate AWS states outright, and it
    # is what establishes that the whole current Opus line is $5/$25 rather than
    # the $15/$75 of Claude 3 Opus.
    "claude-opus-4-5": ModelRate(0.005, 0.025, _V, _S_OPUS45,
                                 cache_read=0.0005, cache_write=0.00625),
    # Same generation as 4.5; AWS publishes no separate figure.
    "claude-opus-4-8": ModelRate(0.005, 0.025, _B, _S_MARKETPLACE,
                                 cache_read=0.0005, cache_write=0.00625),
    # Opus 5.5 is CHEAPER than Opus 5 ($4/$20 vs $5/$25) and its cache read is
    # 0.05x base input, not the 0.1x the rest of the Opus line uses. MUST precede
    # "claude-opus-5", which is a substring of this id and would otherwise claim
    # it - see ADDING A MODEL in the module docstring. The governed fleet already
    # invokes this id, so the collision was live: 25% high on tokens, 2.5x high
    # on cache reads.
    "claude-opus-5-5": ModelRate(0.004, 0.020, _B, _S_MARKETPLACE,
                                 cache_read=0.0002, cache_write=0.005),
    "claude-opus-5": ModelRate(0.005, 0.025, _B, _S_MARKETPLACE,
                               cache_read=0.0005, cache_write=0.00625),
    "claude-sonnet-4-5": ModelRate(0.003, 0.015, _V, _S_SONNET_HAIKU,
                                   cache_read=0.0003, cache_write=0.00375),
    "claude-sonnet-4-6": ModelRate(0.003, 0.015, _B, _S_MARKETPLACE,
                                   cache_read=0.0003, cache_write=0.00375),
    "claude-sonnet-5": ModelRate(0.002, 0.010, _B, _S_MARKETPLACE,
                                 cache_read=0.0002, cache_write=0.0025),
    "claude-haiku-4-5": ModelRate(0.001, 0.005, _V, _S_SONNET_HAIKU,
                                  cache_read=0.0001, cache_write=0.00125),
    # Fable 5.1 / Mythos 5.1 read cache at 0.025x base input ($0.25/MTok) - a
    # QUARTER of the Fable 5 rate. MUST precede the "claude-fable" family key,
    # which would otherwise claim this id and overstate cache reads 4x.
    "claude-fable-5-1": ModelRate(0.010, 0.050, _B, _S_MARKETPLACE,
                                  cache_read=0.00025, cache_write=0.0125),
    "claude-fable": ModelRate(0.010, 0.050, _B, _S_MARKETPLACE,
                              cache_read=0.001, cache_write=0.0125),

    # ── Anthropic, Claude 3 era: keyed EXPLICITLY, never as a bare family ─────
    # There are deliberately NO bare `claude-opus` / `claude-sonnet` / `claude-haiku`
    # family keys. Such a key cannot match a Claude 3 id anyway - those read
    # `claude-3-opus`, so "claude-opus" is not a substring - which means a bare
    # family key catches only CURRENT-generation models that lack a specific entry
    # and prices them at Claude-3-era rates. That is precisely the live 3x error
    # this module fixes: `claude-opus` was catching Opus 4.5 and 4.8 at $15/$75.
    #
    # An unlisted model therefore returns None and renders "cost unavailable",
    # which is the correct failure mode. Add an explicit entry for a new model.
    "claude-3-opus": ModelRate(0.015, 0.075, _V,
                               "AWS blog: Claude 3 Opus $0.015/$0.075 per 1K",
                               cache_read=0.0015, cache_write=0.01875),
    "claude-3-5-sonnet": ModelRate(0.003, 0.015, _V,
                                   "AWS Bedrock pricing page: Claude 3.5 Sonnet",
                                   cache_read=0.0003, cache_write=0.00375),
    "claude-3-sonnet": ModelRate(0.003, 0.015, _V, _S_PRICELIST + " (Claude3Sonnet)",
                                 cache_read=0.0003, cache_write=0.00375),
    "claude-3-5-haiku": ModelRate(0.0008, 0.004, _B, _S_MARKETPLACE,
                                  cache_read=0.00008, cache_write=0.001),
    "claude-3-haiku": ModelRate(0.00025, 0.00125, _V, _S_PRICELIST + " (Claude3Haiku)",
                                cache_read=0.000025, cache_write=0.0003125),

    # ── Amazon Nova. Cache write is NOT charged; cache read is 0.25x input. ───
    "nova-pro": ModelRate(0.0008, 0.0032, _V, _S_PRICELIST,
                          cache_read=0.0002, cache_write=0.0),
    "nova-lite": ModelRate(0.00006, 0.00024, _V, _S_PRICELIST,
                           cache_read=0.000015, cache_write=0.0),
    "nova-micro": ModelRate(0.000035, 0.00014, _V, _S_PRICELIST,
                            cache_read=0.00000875, cache_write=0.0),

    # ── Amazon Titan embeddings: input only, no output rate exists ────────────
    # The previous generic "titan" row was 0.0003/0.0004, which matches NO
    # published Titan price and overstated Embeddings V2 input by 15x while
    # inventing an output rate for a model that produces no output tokens.
    "titan-embed": ModelRate(0.00002, None, _V, _S_PRICELIST + " (TitanEmbeddingsV2-Text)"),
}


# ════════════════════════════════════════════════════════════════════════════════════════
# AN ABSENCE THAT HAS BEEN MEASURED IS NOT THE SAME AS A MISSING ENTRY
# ════════════════════════════════════════════════════════════════════════════════════════


@dataclass(frozen=True)
class UnpublishedRate:
    """Why a model is absent from MODEL_RATES: because no rate exists to enter.

    WHAT THIS IS FOR, and it is not bookkeeping
    -------------------------------------------
    `rate_for_model` returning None has TWO completely different causes and no way to
    tell them apart:

      1. Nobody has got round to adding the model. Actionable: add it.
      2. There is no published rate to add, and that has been established by search.
         NOT actionable, and telling a reader to "add one with its provenance" is then a
         false instruction on a cost surface - it implies the number is one commit away.

    The second case was already known for Claude Haiku 5.5 and the knowledge lived in a
    comment inside ONE CONSUMER (`govern_eval_automation_service`), not here, where the
    module docstring claims to be "the one place model token rates are defined". So every
    next reader re-ran the same search. This moves the finding to the artefact that gets
    read next, with its method and its date attached, which is the only form in which a
    measurement survives.

    `method` is mandatory and separate from `reason` on purpose: carrying the number
    without the detector is how this repo has published figures it could not defend, and
    the same rule applies to carrying a ZERO - "there is no rate" is a measurement and
    needs its predicate as much as any other.
    """

    #: ONE SENTENCE, FOR A SURFACE. `cost_basis` is rendered as 10px body copy at
    #: `loop/CadenceApplyArm.tsx:267`, and the full `reason` + `method` below run to ~1,900
    #: characters - pasting those onto the page would bury the finding in the disclosure,
    #: which is the prose defect this repo's own gates ratchet against. So the short form
    #: is a separate field rather than a slice of a long one: a slice would cut mid-clause
    #: the first time the text changed.
    summary: str
    #: THE FULL RECORD, for whoever next asks "why is there no rate for this?". Not
    #: rendered.
    reason: str
    #: ISO day the search below was last run. An absence can stop being true.
    measured_on: str
    #: The exact calls and sources the claim rests on, so it can be re-run. Not rendered.
    method: str


#: Models AWS does not publish an on-demand token rate for, keyed the same way
#: `MODEL_RATES` is: a substring of the model id, matched first-hit-wins.
#:
#: STALENESS IS GATED, NOT TRUSTED. A key here must NOT be priceable by
#: `rate_for_model` - if a rate later arrives and is added above, this entry becomes a
#: false claim, so a test asserts the two are disjoint. The dict is only ever consulted
#: to EXPLAIN a None; it never produces a price, so nothing here can leak into a total.
NO_PUBLISHED_RATE: Dict[str, UnpublishedRate] = {
    "claude-haiku-5-5": UnpublishedRate(
        summary=(
            "AWS publishes no on-demand token rate for it, and the model is billed on "
            "TIERED long-context pricing (one rate up to 100,000-token prompts, a higher "
            "one above that) which a single-rate-per-model table cannot express - so this "
            "is a measured absence, not a missing entry"
        ),
        reason=(
            "AWS publishes no on-demand token rate for Claude Haiku 5.5 in any "
            "machine-readable or statically-readable form, and the model's own AWS model "
            "card states it uses TIERED long-context pricing - prompts of 100,000 tokens "
            "or fewer at the standard rates, prompts above that at higher rates for "
            "input, output, cache read AND cache write, published as a separate "
            "'Claude Haiku 5.5 - Long Context' row. So this table could not hold a "
            "correct entry for it even if the numbers were in hand: ModelRate carries ONE "
            "input/output pair and has no tier concept, whichever tier were entered the "
            "other would be wrong, and which one applies depends on per-request prompt "
            "length - which price_tokens never sees, because it is handed aggregate token "
            "counts. The one figure that IS citable is Anthropic's FIRST-PARTY API rate "
            "($0.10/$0.50 per 1M tokens up to 100K-token prompts, $0.50/$2.50 above), and "
            "Anthropic's own documentation says Bedrock is partner-operated with separate "
            "pricing - so entering it here would be an inference across PLATFORMS, the "
            "same class of error as inferring from a sibling MODEL, which this module "
            "exists to prevent. The honest treatment is the bound in "
            "govern_eval_automation_service, not a number."
        ),
        measured_on="2026-11-12",
        method=(
            "(1) pricing:GetAttributeValues(ServiceCode=AmazonBedrock, "
            "AttributeName=usagetype) in us-east-1, paginated in full: 13,279 usage types, "
            "of which exactly 2 mention Haiku and both are Claude 3 "
            "(USE1-Claude3Haiku-input-tokens, USW2-Claude3Haiku-input-tokens); 0 of the "
            "13,279 contain the string 'anthropic'; the only 5 Claude stems are "
            "Claude2.0, Claude2.1, Claude3Haiku, Claude3Sonnet, ClaudeInstant. "
            "(2) The AWS model card "
            "docs.aws.amazon.com/bedrock/latest/userguide/"
            "model-card-anthropic-claude-haiku-5-5.html: 'offered and billed through AWS "
            "Marketplace ... For pricing, see the Amazon Bedrock Pricing page', which is a "
            "circular reference, plus the tiering note quoted in `reason`. "
            "(3) aws.amazon.com/bedrock/pricing/ read as static markup: the Anthropic "
            "section emits the heading 'On-Demand and Batch pricing' with NO table under "
            "it, while Cohere, DeepSeek, Google, MiniMax and Mistral all emit theirs - so "
            "the absence is specific to Anthropic and not a parser failure."
        ),
    ),
}


def unpublished_rate(model: Optional[str]) -> Optional[UnpublishedRate]:
    """Why this model has no rate, when the absence has been measured. Else None.

    SAME MATCHER AS `rate_for_model` - substring, first hit wins - so the two answer about
    the same id in the same way. A None from BOTH functions means genuinely unknown: the
    model is unpriced and nobody has looked.
    """
    if not model:
        return None
    model_lower = model.lower()
    for key, entry in NO_PUBLISHED_RATE.items():
        if key in model_lower:
            return entry
    return None


def rate_for_model(model: Optional[str]) -> Optional[ModelRate]:
    """Rates for a model id, or None when nothing prices it.

    Substring match, first hit wins, so MODEL_RATES order is load-bearing.

    Returning None rather than a fallback rate is deliberate and is what lets
    callers report an honest "cost unavailable". A default rate would put a
    confident number on a model nobody has priced - and that is precisely how the
    deleted `_BEDROCK_PRICING` came to report every model at the Sonnet rate.
    """
    if not model:
        return None
    model_lower = model.lower()
    for key, rate in MODEL_RATES.items():
        if key in model_lower:
            return rate
    return None


def price_tokens(
    model: Optional[str],
    input_tokens: Optional[int],
    output_tokens: Optional[int],
) -> Optional[float]:
    """USD for measured token counts, or None when not priceable.

    None when the model has no rate, or when NOTHING was measured. A measured 0 is
    a real zero - a guardrail-blocked call consumes no tokens - and prices to
    $0.00, which is materially different from None.

    KNOWN LIMITATION, stated accurately because the justification that used to sit
    here was wrong. It read: "an unmeasured output count contributes nothing rather
    than blocking the price: embedding models legitimately emit no output tokens, so
    their input cost is still exactly right." The embedding case is real but it is
    handled by the `rate.output is not None` guard below, NOT by the `or 0` - an
    embedding model has no output rate, so its output leg is never priced at all.

    What the `or 0` actually covers is the case the old sentence did not describe: a
    model that HAS a priced output leg whose output count was never published (Logs
    Insights omits the field entirely when no record carried it). That leg is then
    priced at $0.00 and the returned total is a silent UNDERSTATEMENT, indistinguishable
    from a measured zero. The same applies to an unmeasured `input_tokens` beside a
    measured output.

    Returning None whenever a PRICED leg is unmeasured is NOT the fix: the callers
    would read that as "unpriced", which they cannot tell apart from "no rate", and
    the row would be dropped from the cost total with no disclosure at all - a silent
    omission in place of a silent understatement.

    SO THE RETURN VALUE STAYS A FLOOR AND THE FLOOR IS DECLARED. `unmeasured_priced_legs`
    below names exactly which priced legs contributed nothing, and every caller is
    required to carry that into its own disclosure so the number is published as a
    floor rather than as a total. `govern_developer_ai_service.price_bucket` and its
    `by_model` sibling now collect it into a third bucket beside `unpriced` /
    `unmeasured` and name the affected models in the response `note`.
    """
    rate = rate_for_model(model)
    if rate is None:
        return None
    if input_tokens is None and output_tokens is None:
        return None
    cost = ((input_tokens or 0) / 1000.0) * rate.input
    if rate.output is not None:
        cost += ((output_tokens or 0) / 1000.0) * rate.output
    return round(cost, 6)


def price_cache_tokens(
    model: Optional[str],
    cache_read_tokens: Optional[int],
    cache_write_tokens: Optional[int],
) -> Optional[float]:
    """USD for measured CACHE token counts, or None when not priceable.

    Added 2026-10-30. The `cache_read` / `cache_write` rates have been on `ModelRate`
    since this module was written, with the provider-specific multipliers documented in
    the module docstring, but NOTHING composed them - so a cached workload's cache legs
    were unpriced everywhere. Composition belongs here beside `price_tokens` rather than
    in a caller, for the same reason the rates do: one place, so two callers cannot
    disagree about what a cache read costs.

    SEPARATE FROM `price_tokens` rather than extra parameters on it, deliberately. Every
    existing caller passes exactly two token counts; widening that signature would have
    silently priced the cache legs at $0.00 for all of them, which is the understatement
    this function exists to end. A caller that wants the full picture adds the two
    results and discloses both.

    Returns None - never 0.0 - when the model has no rate, when NEITHER count was
    measured, or when the rate table has no cache rate for this model. That last case
    matters: `cache_read=None` means the cache rate is UNKNOWN, not that caching is free,
    and pricing an unknown rate at zero would understate silently.

    A measured 0 prices to $0.00, which is a real result: the governed fleet reports cache
    attributes on 13 of 332 spans and every one of them is zero, i.e. caching is available
    and unused.
    """
    rate = rate_for_model(model)
    if rate is None:
        return None

    # No early return for "both counts None". It would be UNREACHABLE in effect:
    # `priced_any` below already stays False in that case, so the function returns None
    # by the same path. Mutation testing proved the guard unfailable - deleting it left
    # every test green - and two mechanisms for one rule is one more than can be tested.
    # `priced_any` is the single guard, and it covers three cases at once: nothing
    # measured, no cache rate known, and a mix.
    cost = 0.0
    priced_any = False
    if cache_read_tokens is not None and rate.cache_read is not None:
        cost += (cache_read_tokens / 1000.0) * rate.cache_read
        priced_any = True
    if cache_write_tokens is not None and rate.cache_write is not None:
        cost += (cache_write_tokens / 1000.0) * rate.cache_write
        priced_any = True
    # Both counts measured but no cache rate known for this model: None, not 0.0, so the
    # caller cannot publish an unknown as free.
    return round(cost, 6) if priced_any else None


def unpriced_cache_legs(
    model: Optional[str],
    cache_read_tokens: Optional[int],
    cache_write_tokens: Optional[int],
) -> list:
    """Which measured cache legs this model has NO rate for.

    The disclosure twin of `price_cache_tokens`, matching `unmeasured_priced_legs`: a
    non-empty result means real measured cache usage contributed nothing to the cost, so
    the figure is a floor. Empty when nothing was measured (nothing to miss) or when every
    measured leg had a rate.
    """
    rate = rate_for_model(model)
    if rate is None:
        return []
    legs = []
    if cache_read_tokens is not None and rate.cache_read is None:
        legs.append("cache_read")
    if cache_write_tokens is not None and rate.cache_write is None:
        legs.append("cache_write")
    return legs


def unmeasured_priced_legs(
    model: Optional[str],
    input_tokens: Optional[int],
    output_tokens: Optional[int],
) -> list:
    """Which of this model's PRICED legs had no measured token count.

    The disclosure that makes `price_tokens` honest. A non-empty result means the
    returned cost is a FLOOR, not a total: that leg was priced at $0.00 because its
    count was never published, which is indistinguishable from a measured zero in the
    number alone.

    Empty for an unpriced leg - an embedding model has no output rate, so an absent
    output count costs nothing and understates nothing. Empty when there is no rate at
    all, because `price_tokens` already returns None there and the caller discloses it
    separately. Empty for a MEASURED zero, which is a real $0.00 and not a floor.
    """
    rate = rate_for_model(model)
    if rate is None:
        return []
    legs = []
    if input_tokens is None:
        legs.append("input")
    if rate.output is not None and output_tokens is None:
        legs.append("output")
    return legs


# ════════════════════════════════════════════════════════════════════════════════════════
# A CEILING IS NOT A PRICE
# ════════════════════════════════════════════════════════════════════════════════════════


def most_expensive_rate() -> tuple[str, ModelRate]:
    """The dearest rate in this table, for use as an UPPER BOUND on an unpriced model.

    WHY THIS EXISTS, and what it deliberately is not
    ------------------------------------------------
    An unpriced model makes a total UNKNOWN, and `_estimate_cost_per_firing` correctly
    refuses to publish a partial sum as a total. But "unknown" blocks a decision that is
    sometimes obviously safe to take: enabling a weekly evaluation whose cost cannot
    possibly exceed a few dollars.

    A BOUND answers that where a rate cannot. "At most $X" is a different claim from
    "$X", it is TRUE whatever the unpriced model really costs so long as the bound holds,
    and it is derived from this table rather than guessed.

    THIS IS NOT THE "infer a price from a sibling model" SHORTCUT the automation service
    forbids, and the difference is the direction of the error. Giving Claude Haiku 5.5 the
    Haiku 4.5 rate asserts a number that is as likely low as high, and publishes it as the
    price. Pricing it at the table maximum asserts only that it is not dearer than the
    dearest thing here - so the published figure OVERSTATES the bill, which is the safe
    direction for a spend decision.

    WHAT MAKES THE BOUND SOUND, stated so it can be challenged
    ----------------------------------------------------------
    It assumes no model in scope costs more per token than the most expensive model
    already on file. That is an assumption, not a theorem, and it is published with the
    figure (see `cost_basis`) precisely so a reader can reject it. It is a weak
    assumption here: the key returned is a top-tier model, and the unpriced ids this
    exists for are Haiku-class - the budget tier in every Claude generation this table
    covers.

    Ranked on input + output per 1K, which is the shape every call site bills on. An
    embedding model (`output is None`) cannot be the maximum: it has no output rate at
    all, so including it would compare a one-legged rate against two-legged ones and
    could return a CHEAPER row as the ceiling.
    """
    priced = [(k, r) for k, r in MODEL_RATES.items() if r.output is not None]
    if not priced:  # pragma: no cover - MODEL_RATES is a non-empty literal
        raise RuntimeError("MODEL_RATES has no two-legged rate to bound with")
    return max(priced, key=lambda kv: kv[1].input + (kv[1].output or 0.0))

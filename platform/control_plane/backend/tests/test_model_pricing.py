"""Invariants for core/model_pricing.py.

These exist because the rate tables this module replaced were wrong in ways that
review did not catch and types could not catch. Each test below corresponds to a
defect that actually shipped:

  - a substring matcher that could never match any real model name, so every
    estimate silently used one fallback rate;
  - a bare family key that swallowed newer model versions into legacy pricing,
    overcharging Opus 4.x by 3x;
  - a generic vendor key that matched an embeddings model and invented an output
    rate for a model that emits no output tokens, overstating it 15x;
  - a fallback rate that put a confident dollar figure on unpriced models.

Rates for current-generation Anthropic models cannot be verified programmatically
(Marketplace-billed, absent from both the Bedrock price list offer file and the
page's own metered-unit map), so these tests deliberately assert STRUCTURE and
RELATIONSHIPS rather than pinning the unverifiable numbers. Pinning a BEST_KNOWN
figure would just freeze a guess and make the correct update look like a
regression.
"""

from __future__ import annotations

import pytest

from core.model_pricing import (
    MODEL_RATES,
    ModelRate,
    RateProvenance,
    price_cache_tokens,
    price_tokens,
    rate_for_model,
    unpriced_cache_legs,
)

# Raw model ids as they actually appear in CloudWatch dimensions, inference-profile
# ARNs and Bedrock invocation logs for the reference account.
REAL_MODEL_IDS = [
    # Opus 5.5 is a substring superset of "claude-opus-5" and Fable 5.1 of
    # "claude-fable"; both must stay listed here or the ordering guard below
    # cannot catch a regression that makes them inherit the cheaper key's rates.
    "us.anthropic.claude-opus-5-5",
    "anthropic.claude-opus-5-5",
    "us.anthropic.claude-opus-5",
    "global.anthropic.claude-opus-5",
    "us.anthropic.claude-opus-4-8",
    "us.anthropic.claude-opus-4-5-20251101-v1:0",
    "us.anthropic.claude-sonnet-4-6",
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    "us.anthropic.claude-fable-5-1",
    "us.amazon.nova-pro-v1:0",
    "amazon.nova-pro-v1:0",
    "us.amazon.nova-lite-v1:0",
    "us.amazon.nova-micro-v1:0",
    "amazon.titan-embed-text-v2:0",
    "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0",
]


class TestMatcherActuallyMatches:
    """The predecessor table's matcher matched NOTHING. 11 of 11 real model names
    fell through to its `default` row, so every token estimate in the product used
    one Sonnet rate regardless of model. That is the single most important thing to
    keep tested, because it is invisible from reading the code."""

    @pytest.mark.parametrize("model_id", REAL_MODEL_IDS)
    def test_every_real_model_id_resolves(self, model_id: str) -> None:
        assert rate_for_model(model_id) is not None, (
            f"{model_id} resolved to no rate. If the matcher stops matching real ids, "
            "costs silently disappear or fall back - this is exactly how the previous "
            "table came to have ten dead rows."
        )

    def test_key_is_matched_against_the_raw_id_without_normalisation(self) -> None:
        """The old matcher stripped separators from the KEY but not the model string,
        so "nova-pro" became "novapro" and matched neither direction. Keys must be
        written so they appear verbatim in a real model id."""
        for key in MODEL_RATES:
            assert key == key.lower(), f"{key} must be lowercase to match a lowered id"
            assert " " not in key, f"{key} must not contain spaces"


class TestNoLegacyRateShadowing:
    """A bare `claude-opus` family key caught Opus 4.5 and 4.8 - which are current
    generation - and priced them at Claude 3 Opus rates, 3x too high."""

    def test_current_opus_is_not_priced_at_claude_3_opus_rates(self) -> None:
        claude3 = rate_for_model("anthropic.claude-3-opus-20240229-v1:0")
        assert claude3 is not None
        for model_id in (
            "us.anthropic.claude-opus-4-5-20251101-v1:0",
            "us.anthropic.claude-opus-4-8",
            "us.anthropic.claude-opus-5",
        ):
            rate = rate_for_model(model_id)
            assert rate is not None
            assert rate.input < claude3.input, (
                f"{model_id} is priced at or above the Claude 3 Opus input rate "
                f"({rate.input} vs {claude3.input}). Current Opus is materially cheaper; "
                "this is the 3x shadowing bug returning."
            )

    def test_no_bare_family_keys(self) -> None:
        """Bare family keys cannot even match a Claude 3 id (`claude-opus` is not a
        substring of `claude-3-opus`), so their only effect is to catch CURRENT
        models and price them as legacy. They must not come back."""
        for banned in ("claude-opus", "claude-sonnet", "claude-haiku"):
            assert banned not in MODEL_RATES, (
                f"'{banned}' is a bare family key. It matches current-generation ids "
                "and prices them at legacy rates."
            )

    def test_specific_keys_precede_the_keys_they_extend(self) -> None:
        """Order is load-bearing: first substring hit wins."""
        keys = list(MODEL_RATES)
        for i, key in enumerate(keys):
            for later in keys[i + 1:]:
                assert key not in later, (
                    f"'{key}' precedes '{later}' but is a substring of it, so "
                    f"'{later}' can never be reached. Move the specific key first."
                )

    def test_claude_3_ids_still_resolve_to_claude_3_rates(self) -> None:
        """Removing the family keys must not orphan the legacy models. A first draft
        of the replacement table returned None for every real Claude 3 id."""
        for model_id in (
            "anthropic.claude-3-opus-20240229-v1:0",
            "anthropic.claude-3-sonnet-20240229-v1:0",
            "anthropic.claude-3-haiku-20240307-v1:0",
            "anthropic.claude-3-5-sonnet-20241022-v2:0",
        ):
            assert rate_for_model(model_id) is not None, f"{model_id} lost its rate"


class TestEmbeddingModels:
    """A generic `titan` key matched `amazon.titan-embed-text-v2:0`, overstated its
    input rate 15x, and gave an output rate to a model with no output tokens."""

    def test_embedding_model_has_no_output_rate(self) -> None:
        rate = rate_for_model("amazon.titan-embed-text-v2:0")
        assert rate is not None
        assert rate.output is None, (
            "An embeddings model must have output=None, not 0.0 and not a rate. "
            "No output rate is published because it emits no output tokens."
        )

    def test_embedding_model_prices_input_only(self) -> None:
        # Output count is ignored rather than blocking the price.
        assert price_tokens("amazon.titan-embed-text-v2:0", 1_000_000, None) == pytest.approx(0.02)
        assert price_tokens("amazon.titan-embed-text-v2:0", 1_000_000, 500) == pytest.approx(0.02)


class TestNoSilentFallback:
    """There is deliberately no default rate. A fallback is what let the previous
    table report every model at one rate while looking specific."""

    def test_unknown_model_returns_none(self) -> None:
        assert rate_for_model("openai.gpt-5.5") is None
        assert rate_for_model("us.anthropic.claude-sonnet-99") is None
        assert rate_for_model("") is None
        assert rate_for_model(None) is None

    def test_no_default_key_exists(self) -> None:
        for banned in ("default", "fallback", "*"):
            assert banned not in MODEL_RATES

    def test_unpriced_model_yields_none_cost_not_zero(self) -> None:
        assert price_tokens("openai.gpt-5.5", 1000, 1000) is None


class TestMeasuredZeroVersusUnmeasured:
    """A measured zero is a real value; nothing measured is not."""

    def test_measured_zero_prices_to_zero(self) -> None:
        assert price_tokens("us.amazon.nova-pro-v1:0", 0, 0) == 0.0

    def test_nothing_measured_returns_none(self) -> None:
        assert price_tokens("us.amazon.nova-pro-v1:0", None, None) is None

    def test_unmeasured_output_does_not_block_input_pricing(self) -> None:
        cost = price_tokens("us.amazon.nova-pro-v1:0", 1_000_000, None)
        assert cost is not None and cost > 0


class TestProvenance:
    """Current-gen Anthropic rates are not published in machine-readable form, so
    the table must say which figures are trustworthy rather than implying all are."""

    def test_every_rate_declares_provenance_and_a_source(self) -> None:
        for key, rate in MODEL_RATES.items():
            assert isinstance(rate, ModelRate)
            assert isinstance(rate.provenance, RateProvenance)
            assert rate.source.strip(), f"{key} has no source recorded"

    def test_estimated_flag_tracks_provenance(self) -> None:
        for key, rate in MODEL_RATES.items():
            expected = rate.provenance is RateProvenance.BEST_KNOWN
            assert rate.estimated is expected, f"{key} estimated flag disagrees"

    def test_marketplace_billed_models_are_not_claimed_as_verified(self) -> None:
        """These specific models are absent from BOTH the AWS Price List offer file
        for AmazonBedrock and the pricing page's metered-unit map, because they are
        billed through AWS Marketplace. Marking one VERIFIED requires citing a real
        source in `source` - update this list when that happens."""
        unverifiable = ("claude-opus-5", "claude-opus-4-8", "claude-sonnet-5", "claude-fable")
        for key in unverifiable:
            rate = MODEL_RATES.get(key)
            if rate is None:
                continue
            if rate.provenance is RateProvenance.VERIFIED:
                assert "pricing page" in rate.source.lower() or "http" in rate.source.lower(), (
                    f"{key} is marked VERIFIED but its source does not cite where the "
                    "rate was read from. Do not mark a Marketplace-billed rate verified "
                    "without a citation."
                )


class TestCacheRates:
    """Cache multipliers are provider-specific. Applying one ratio across providers
    misstates both: Anthropic writes at 1.25x, but Nova does not charge for cache
    writes at all and reads are 0.25x.

    Anthropic cache READS are no longer one ratio across the line. Most models read
    at 0.10x base input, but newer models discount further, so the expected ratio is
    per-model and a model absent from the override map must be the 0.10x default. A
    single blanket 0.10x assertion is what let Opus 5.5 and Fable 5.1 inherit an
    older key's cache rate unnoticed."""

    ANTHROPIC_KEYS = [k for k in MODEL_RATES if k.startswith("claude")]
    NOVA_KEYS = [k for k in MODEL_RATES if k.startswith("nova")]

    # Models whose cache read is NOT the 0.10x default, with the published ratio.
    CACHE_READ_OVERRIDES = {
        "claude-opus-5-5": 0.05,    # $0.20 read against $4.00 input
        "claude-fable-5-1": 0.025,  # $0.25 read against $10.00 input
    }

    @pytest.mark.parametrize("key", ANTHROPIC_KEYS)
    def test_anthropic_cache_multipliers(self, key: str) -> None:
        rate = MODEL_RATES[key]
        assert rate.cache_read is not None and rate.cache_write is not None
        expected_read = self.CACHE_READ_OVERRIDES.get(key, 0.10)
        assert rate.cache_read / rate.input == pytest.approx(expected_read, rel=1e-6), (
            f"{key} cache read should be {expected_read}x input. If this model's "
            "published read rate changed, update CACHE_READ_OVERRIDES; if it is a new "
            "model inheriting the wrong rate, it needs its own MODEL_RATES key ordered "
            "before the one whose name is a prefix of it."
        )
        assert rate.cache_write / rate.input == pytest.approx(1.25, rel=1e-6), (
            f"{key} cache write should be 1.25x input - it costs MORE than fresh input"
        )

    @pytest.mark.parametrize("key", NOVA_KEYS)
    def test_nova_cache_rates(self, key: str) -> None:
        rate = MODEL_RATES[key]
        assert rate.cache_write == 0.0, f"{key}: Nova does not charge for cache writes"
        assert rate.cache_read is not None
        assert rate.cache_read / rate.input == pytest.approx(0.25, rel=1e-6), (
            f"{key} cache read should be 0.25x input for Nova, not the Anthropic 0.10x"
        )


class TestCacheTokenPricing:
    """`price_cache_tokens`, added 2026-10-30 because the cache RATES had been here from
    the start with nothing composing them — so every cached workload's cache legs were
    unpriced product-wide.

    The rates themselves are covered by TestCacheRates above; this is about the
    composition and, as everywhere in this module, about keeping "unknown" apart from
    "zero". Nova is the sharp case: its cache WRITE rate is a genuine 0.0 (AWS does not
    charge for Nova cache writes), which must price to $0.00 — while titan-embed's
    cache rates are None, meaning UNKNOWN, which must not.
    """

    NOVA = "nova-pro"
    # The only model in the table with no cache rates at all.
    NO_CACHE_RATE = "titan-embed"

    def test_cache_reads_are_priced_at_the_models_own_cache_rate(self) -> None:
        # nova-pro reads at $0.0002/1K, which is 0.25x its $0.0008 input rate.
        assert price_cache_tokens(self.NOVA, 10_000, None) == pytest.approx(0.002)

    def test_nova_cache_writes_are_free_and_that_is_a_measurement(self) -> None:
        """A 0.0 RATE is published knowledge, not a missing one, so it prices to $0.00."""
        assert price_cache_tokens(self.NOVA, None, 50_000) == pytest.approx(0.0)
        assert price_cache_tokens(self.NOVA, None, 50_000) is not None

    def test_anthropic_cache_writes_cost_more_than_fresh_input(self) -> None:
        """Guards the direction of the multiplier: a write is 1.25x input, not a discount."""
        key = next(k for k in MODEL_RATES if k.startswith("claude") and MODEL_RATES[k].cache_write)
        rate = MODEL_RATES[key]
        priced = price_cache_tokens(key, None, 1000)
        assert priced == pytest.approx(rate.cache_write)
        assert priced > price_tokens(key, 1000, None)

    def test_both_legs_add(self) -> None:
        both = price_cache_tokens(self.NOVA, 10_000, 10_000)
        read_only = price_cache_tokens(self.NOVA, 10_000, None)
        write_only = price_cache_tokens(self.NOVA, None, 10_000)
        assert both == pytest.approx(read_only + write_only)

    def test_nothing_measured_is_none_not_zero(self) -> None:
        assert price_cache_tokens(self.NOVA, None, None) is None

    def test_a_measured_zero_prices_to_zero_not_none(self) -> None:
        """The fleet's actual state: 13 of 332 spans report cache attributes and every one
        is 0, i.e. caching is instrumented and unused. That is a measurement."""
        priced = price_cache_tokens(self.NOVA, 0, 0)
        assert priced == 0.0
        assert priced is not None

    def test_an_unknown_model_is_none(self) -> None:
        assert price_cache_tokens("no.such-model-v1:0", 1000, 1000) is None

    def test_an_unknown_cache_RATE_is_none_rather_than_free(self) -> None:
        """`cache_read=None` means the rate is unknown. Pricing an unknown at zero would
        understate silently, which is the whole failure mode this module exists to avoid."""
        assert MODEL_RATES[self.NO_CACHE_RATE].cache_read is None
        assert price_cache_tokens(self.NO_CACHE_RATE, 10_000, 10_000) is None

    def test_price_tokens_still_ignores_cache_legs(self) -> None:
        """Kept SEPARATE deliberately: widening `price_tokens` would have silently priced
        the cache legs at $0.00 for every existing caller."""
        assert price_tokens(self.NOVA, 1000, 100) == pytest.approx(0.0008 + 0.00032)


class TestUnpricedCacheLegsDisclosure:
    """The disclosure twin: measured cache usage that contributed nothing to the cost."""

    def test_a_model_with_cache_rates_discloses_nothing(self) -> None:
        assert unpriced_cache_legs("nova-pro", 1000, 1000) == []

    def test_a_model_without_cache_rates_names_both_measured_legs(self) -> None:
        assert unpriced_cache_legs("titan-embed", 1000, 1000) == ["cache_read", "cache_write"]

    def test_only_MEASURED_legs_are_named(self) -> None:
        """An unmeasured leg costs nothing and understates nothing, so it is not a finding."""
        assert unpriced_cache_legs("titan-embed", 1000, None) == ["cache_read"]
        assert unpriced_cache_legs("titan-embed", None, 1000) == ["cache_write"]
        assert unpriced_cache_legs("titan-embed", None, None) == []

    def test_unmeasured_priced_legs_also_discloses_nothing_for_an_unknown_model(self) -> None:
        """The sibling disclosure's unknown-model branch, which coverage showed unexecuted.

        Its docstring promises "Empty when there is no rate at all, because `price_tokens`
        already returns None there and the caller discloses it separately" — so this is a
        stated behaviour that nothing was holding.
        """
        from core.model_pricing import unmeasured_priced_legs

        assert unmeasured_priced_legs("no.such-model-v1:0", None, None) == []
        assert unmeasured_priced_legs("no.such-model-v1:0", 1000, None) == []

    def test_an_unknown_model_discloses_nothing_here(self) -> None:
        """`price_cache_tokens` already returns None for it and the caller discloses the
        missing rate separately; naming legs too would double-report one gap."""
        assert unpriced_cache_legs("no.such-model-v1:0", 1000, 1000) == []

    def test_a_measured_zero_against_a_known_rate_is_not_a_floor(self) -> None:
        assert unpriced_cache_legs("nova-pro", 0, 0) == []


class TestRateSanity:
    def test_all_rates_are_positive_and_output_exceeds_input(self) -> None:
        for key, rate in MODEL_RATES.items():
            assert rate.input > 0, f"{key} has a non-positive input rate"
            if rate.output is not None:
                assert rate.output > 0, f"{key} has a non-positive output rate"
                assert rate.output >= rate.input, (
                    f"{key} output rate is below its input rate, which no Bedrock "
                    "text model has. Likely a transposed pair."
                )

    def test_rates_are_per_1k_not_per_1m(self) -> None:
        """A per-1M figure pasted into a per-1K table understates cost 1000x. Every
        published Bedrock text rate is well under $1 per 1K tokens."""
        for key, rate in MODEL_RATES.items():
            assert rate.input < 1.0, f"{key} input {rate.input} looks like a per-1M rate"
            if rate.output is not None:
                assert rate.output < 1.0, f"{key} output {rate.output} looks per-1M"


# ══════════════════════════════════════════════════════════════════════════════════════
# most_expensive_rate — THE CEILING. Added 2026-11-10, and it had FOUR holes on first
# mutation because the only assertions about it lived in the cadence suite and were
# `isinstance(float)` plus `> 0`. A `min()` ceiling satisfies both.
#
# A CEILING THAT IS NOT THE MAXIMUM IS WORSE THAN NO CEILING: it understates a bill while
# claiming to bound it, and the surface prints "at most $X" over it.
# ══════════════════════════════════════════════════════════════════════════════════════


def test_the_ceiling_is_the_dearest_rate_in_the_table():
    """MUTATION TARGETS: `max` -> `min`, and dropping the output leg from the key.

    Asserted against an INDEPENDENT scan of MODEL_RATES rather than against a remembered
    model name, so the day a dearer model is added this still passes and still means the
    same thing. A hardcoded 'claude-3-opus' would have to be edited on every price change
    and would pass for the wrong reason in between.
    """
    from core.model_pricing import MODEL_RATES, most_expensive_rate

    key, rate = most_expensive_rate()
    assert key in MODEL_RATES
    assert MODEL_RATES[key] is rate

    two_legged = {k: r for k, r in MODEL_RATES.items() if r.output is not None}
    assert len(two_legged) > 5, "the table must have enough two-legged rates to rank"
    dearest = max(r.input + r.output for r in two_legged.values())
    assert rate.input + (rate.output or 0.0) == dearest

    # AND IT REALLY IS AN UPPER BOUND over every priced model, which is the property the
    # cost basis claims. `min` would fail this; so would ranking on `input` alone, because
    # the table holds a model with a cheaper input and a dearer output.
    for k, r in two_legged.items():
        assert r.input + r.output <= rate.input + (rate.output or 0.0), k


def test_the_ceiling_ranks_on_BOTH_legs_not_input_alone(monkeypatch):
    """MUTATION TARGET: `key=lambda kv: kv[1].input`.

    OVER A CRAFTED TABLE, AND THAT IS NOT A SHORTCUT — it is the only way this is
    testable. The first version of this test tried to find a pair in the REAL table that
    ranks differently on input alone than on input+output, and asserted its own
    non-vacuity. That assertion FAILED, which was the finding: every Claude rate in the
    table is input:output = 1:5, so the two rankings agree on all real data and the
    mutation is genuinely indistinguishable there.

    A test over the real table would therefore have passed under the mutation and claimed
    to have checked the ranking. So the RULE is tested against two rates built to
    disagree: `cheap-in-dear-out` has the lower input and the higher total, which is the
    row a one-leg ranking would wrongly reject.

    The real table is still asserted — by the test above, on the property that actually
    matters there (the result bounds every priced model).
    """
    from core.model_pricing import ModelRate, RateProvenance
    import core.model_pricing as mp

    crafted = {
        "dear-in-cheap-out": ModelRate(0.100, 0.100, RateProvenance.BEST_KNOWN, "fixture"),
        "cheap-in-dear-out": ModelRate(0.090, 0.900, RateProvenance.BEST_KNOWN, "fixture"),
    }
    # Non-vacuity, asserted rather than assumed: the fixture really does separate the two
    # rankings, or this test proves nothing about the key.
    assert max(crafted.items(), key=lambda kv: kv[1].input)[0] == "dear-in-cheap-out"
    assert max(crafted.items(), key=lambda kv: kv[1].input + kv[1].output)[0] == (
        "cheap-in-dear-out"
    )

    monkeypatch.setattr(mp, "MODEL_RATES", crafted)
    key, _rate = mp.most_expensive_rate()
    assert key == "cheap-in-dear-out", (
        "the ceiling ranked on the input leg alone, so a model with a cheap prompt and an "
        "expensive completion would be treated as cheaper than it is"
    )


def test_an_embedding_model_can_never_be_the_ceiling():
    """MUTATION TARGET: dropping the `r.output is not None` filter.

    An embedding model has NO output rate at all — a different statement from an output
    rate of zero. Including one would compare a one-legged rate against two-legged ones,
    and `(input or 0) + 0` could rank a CHEAPER row as the ceiling.
    """
    from core.model_pricing import MODEL_RATES, most_expensive_rate

    key, rate = most_expensive_rate()
    assert rate.output is not None, f"{key} has no output rate and cannot bound a bill"
    # Non-vacuity: the table really does hold at least one embedding-only rate, so the
    # filter is doing work rather than being a no-op over this data.
    assert any(r.output is None for r in MODEL_RATES.values()), (
        "no embedding-only rate in the table, so the filter above is untested"
    )


def test_a_dear_embedding_model_still_cannot_be_the_ceiling(monkeypatch):
    """THE SAME MUTATION, OVER A TABLE WHERE IT WOULD ACTUALLY CHANGE THE ANSWER.

    The test above passes with the `output is not None` filter DELETED, and that is not a
    weak assertion — it is a fact about the data. Every embedding rate in the real table is
    cheap (fractions of a cent), so an embedding model could never win a `max` on
    `input + (output or 0)` and the filter never fires. Mutation confirmed it: removing the
    filter left the whole suite green.

    So the rule is tested where it bites. `dear-embedding` has the highest input rate in
    this fixture and NO output rate; the filter is the only thing stopping it being
    returned as the bound. If it were, the "at most" figure would be computed from a
    one-legged rate against two-legged usage and would UNDERSTATE every completion token.
    """
    from core.model_pricing import ModelRate, RateProvenance
    import core.model_pricing as mp

    crafted = {
        "dear-embedding": ModelRate(0.500, None, RateProvenance.BEST_KNOWN, "fixture"),
        "real-ceiling": ModelRate(0.100, 0.300, RateProvenance.BEST_KNOWN, "fixture"),
    }
    # Non-vacuity: the embedding row really would win an unfiltered ranking.
    assert max(crafted.items(), key=lambda kv: kv[1].input + (kv[1].output or 0.0))[0] == (
        "dear-embedding"
    )

    monkeypatch.setattr(mp, "MODEL_RATES", crafted)
    key, rate = mp.most_expensive_rate()
    assert key == "real-ceiling"
    assert rate.output is not None

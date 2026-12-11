"""Routing a Bedrock call through an application inference profile.

WHY THIS EXISTS. `attribution_is_live` has said since it was written that "the agents must
pass the profile ARN where they currently pass a model id". Nothing did. Measured
2026-11-18: 16 ACTIVE AVA profiles, ZERO CloudWatch metric series dimensioned by one — the
profiles existed and no caller used them, which is why per-agent Bedrock cost is still
pro-rata.

THE SAFETY PROPERTY THAT OUTRANKS ATTRIBUTION, and the reason this file is strict:
a profile wraps ONE SPECIFIC MODEL, so passing a profile ARN as `modelId` CHANGES WHICH
MODEL SERVES THE REQUEST. A cost mislabel is a reporting error; a wrong match here would
silently answer a user with a different model. So matching is EXACT on the bare model id
after stripping only a cross-region routing prefix, and no version may fuzzy-match.

MEASURED STATE OF THIS ESTATE: the evaluation judge invokes
`us.anthropic.claude-sonnet-4-6` and the only AVA eval profile wraps
`anthropic.claude-sonnet-5`. So the honest result today is `None` plus a reason, and the
bare model id is used. The wiring turns that gap from a comment into a measurement.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core.inference_profiles import (  # noqa: E402
    bare_model_id,
    resolve_profile_arn,
)

ARN = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile"


def prof(name: str, model: str, status: str = "ACTIVE", slug: str = "p"):
    return {
        "inferenceProfileName": name,
        "inferenceProfileArn": f"{ARN}/{slug}",
        "status": status,
        "models": [{"modelArn": f"arn:aws:bedrock:us-east-1::foundation-model/{model}"}],
    }


EVAL5 = prof("ava-ava_strands_eval-us-anthropic-claude-sonnet-5",
             "anthropic.claude-sonnet-5", slug="eval5")
CARE = prof("ava-customer_care_teammate-us-amazon-nova-pro-v1-0",
            "amazon.nova-pro-v1:0", slug="care")
MONITOR = prof("ava-continuous_monitoring-us-amazon-nova-pro-v1-0",
               "amazon.nova-pro-v1:0", slug="monitor")


# ───────────────────────── the prefix strip, and only that ─────────────────────────


@pytest.mark.parametrize("given,want", [
    ("us.anthropic.claude-sonnet-4-6", "anthropic.claude-sonnet-4-6"),
    ("global.anthropic.claude-opus-5", "anthropic.claude-opus-5"),
    ("eu.amazon.nova-pro-v1:0", "amazon.nova-pro-v1:0"),
    ("apac.amazon.nova-pro-v1:0", "amazon.nova-pro-v1:0"),
    # Already bare: unchanged.
    ("anthropic.claude-sonnet-5", "anthropic.claude-sonnet-5"),
    ("amazon.nova-pro-v1:0", "amazon.nova-pro-v1:0"),
    # A vendor that merely LOOKS like a prefix must not be stripped.
    ("anthropic.claude", "anthropic.claude"),
    ("", ""),
])
def test_only_a_cross_region_routing_prefix_is_stripped(given, want):
    """`global` is in the set on purpose: its absence from the equivalent set in the cost
    join is what left 97% of a bill unattributed on 2026-11-17."""
    assert bare_model_id(given) == want


def test_bare_model_id_is_NOT_a_normaliser():
    """Nothing here may make two different models compare equal. No version trimming, no
    family folding, no case folding -- each of those would route an invocation to a model
    the caller did not ask for."""
    assert bare_model_id("anthropic.claude-sonnet-4-6") != bare_model_id("anthropic.claude-sonnet-5")
    assert bare_model_id("anthropic.claude-sonnet-4-6-20250101-v1:0") == "anthropic.claude-sonnet-4-6-20250101-v1:0"
    assert bare_model_id("ANTHROPIC.Claude") == "ANTHROPIC.Claude"


# ───────────────────────── the refusals ─────────────────────────


def test_A_VERSION_MUST_NEVER_FUZZY_MATCH():
    """THE MOST DANGEROUS POSSIBLE BUG IN THIS FILE.

    The judge invokes `claude-sonnet-4-6`; the available profile wraps `claude-sonnet-5`.
    They are the same family and adjacent versions, which is exactly the shape a
    well-meaning normaliser would collapse. Matching them would send the judge's traffic
    to a DIFFERENT MODEL and quietly change every evaluation score in the product.
    """
    arn, why = resolve_profile_arn("us.anthropic.claude-sonnet-4-6", [EVAL5], "ava_strands_eval")
    assert arn is None
    assert "anthropic.claude-sonnet-4-6" in why
    assert "no ACTIVE AVA inference profile wraps" in why


def test_a_CUSTOMERS_OWN_PROFILE_IS_NEVER_COMMANDEERED():
    """A profile that wraps exactly the right model but is not AVA's must not be used.

    Sending our traffic through a customer's profile would attribute OUR spend to THEIR
    cost centre, and would mean AVA quietly depending on a resource it does not own and
    they may delete.
    """
    theirs = prof("their-own-judge-profile", "anthropic.claude-sonnet-4-6", slug="theirs")
    arn, why = resolve_profile_arn("us.anthropic.claude-sonnet-4-6", [theirs])
    assert arn is None, "the model matched but the profile is not ours"
    assert "no ACTIVE AVA inference profile" in why


def test_a_NON_ACTIVE_profile_is_refused():
    """Passing a non-ACTIVE profile ARN fails the invocation, so a CREATING or FAILED
    profile is worse than no profile."""
    pending = prof("ava-x-us-anthropic-claude-sonnet-5", "anthropic.claude-sonnet-5",
                   status="CREATING", slug="pending")
    arn, _ = resolve_profile_arn("anthropic.claude-sonnet-5", [pending], "x")
    assert arn is None


def test_an_empty_model_id_is_refused_rather_than_matching_anything():
    arn, why = resolve_profile_arn("", [EVAL5, CARE])
    assert arn is None
    assert "no model id" in why


def test_a_profile_with_no_arn_is_skipped():
    broken = {"inferenceProfileName": "ava-x", "inferenceProfileArn": "",
              "status": "ACTIVE",
              "models": [{"modelArn": "x/anthropic.claude-sonnet-5"}]}
    arn, _ = resolve_profile_arn("anthropic.claude-sonnet-5", [broken])
    assert arn is None


def test_an_empty_profile_list_is_refused_with_the_model_named():
    arn, why = resolve_profile_arn("anthropic.claude-sonnet-5", [])
    assert arn is None
    assert "anthropic.claude-sonnet-5" in why, "name what could not be matched"


# ───────────────────────── the matches ─────────────────────────


def test_an_exact_model_match_on_an_AVA_profile_resolves():
    arn, why = resolve_profile_arn("us.anthropic.claude-sonnet-5", [EVAL5, CARE],
                                   "ava_strands_eval")
    assert arn.endswith("/eval5")
    assert "wraps" in why and "names agent" in why


def test_the_AGENTS_OWN_profile_is_preferred_when_several_wrap_the_model():
    """Two profiles wrap nova-pro. The one naming this agent must win, or spend lands on
    another agent's profile and both agents' figures become wrong."""
    arn, why = resolve_profile_arn("amazon.nova-pro-v1:0", [MONITOR, CARE],
                                   "customer_care_teammate")
    assert arn.endswith("/care")
    assert "names agent" in why


def test_a_SUBSTITUTION_is_NAMED_and_not_reported_as_a_match():
    """When no profile names this agent, using another agent's profile is still better than
    no attribution -- but the reason must say so. Reporting it as a match would tell a
    reader the agent's own profile was used when it was not."""
    arn, why = resolve_profile_arn("amazon.nova-pro-v1:0", [MONITOR, CARE], "unlisted_agent")
    assert arn is not None
    assert "names a different agent" in why
    assert "names agent" not in why, "must not claim an agent match"


def test_with_no_agent_supplied_it_resolves_without_claiming_an_agent():
    arn, why = resolve_profile_arn("amazon.nova-pro-v1:0", [MONITOR, CARE])
    assert arn is not None
    assert "names a different agent" not in why
    assert "names agent" not in why


def test_the_choice_is_DETERMINISTIC_across_listing_orders():
    """AWS does not promise a listing order. If the chosen profile depended on it, the same
    call would be attributed to different profiles on different days and the cost series
    would jump with no cause."""
    a, _ = resolve_profile_arn("amazon.nova-pro-v1:0", [MONITOR, CARE])
    b, _ = resolve_profile_arn("amazon.nova-pro-v1:0", [CARE, MONITOR])
    assert a == b
    # Name-sorted, so `ava-continuous_monitoring` precedes `ava-customer_care_teammate`.
    assert a.endswith("/monitor")


def test_a_profile_wrapping_SEVERAL_models_matches_on_any_of_them():
    """AWS returns one entry per region for a cross-region profile, so `models` is normally
    the same id repeated -- but the shape permits several and the match must consider all."""
    multi = {
        "inferenceProfileName": "ava-multi-us-mixed",
        "inferenceProfileArn": f"{ARN}/multi",
        "status": "ACTIVE",
        "models": [
            {"modelArn": "x/anthropic.claude-sonnet-5"},
            {"modelArn": "x/amazon.nova-pro-v1:0"},
        ],
    }
    assert resolve_profile_arn("amazon.nova-pro-v1:0", [multi])[0].endswith("/multi")
    assert resolve_profile_arn("anthropic.claude-sonnet-5", [multi])[0].endswith("/multi")
    assert resolve_profile_arn("anthropic.claude-opus-5", [multi])[0] is None


def test_the_reason_is_always_non_empty_in_every_branch():
    """A fallback with no stated reason is a silent fallback, which is the thing this whole
    mechanism exists to avoid."""
    for args in [
        ("", [EVAL5], None),
        ("anthropic.claude-opus-5", [EVAL5], "x"),
        ("anthropic.claude-sonnet-5", [EVAL5], "ava_strands_eval"),
        ("amazon.nova-pro-v1:0", [MONITOR, CARE], "unlisted"),
        ("amazon.nova-pro-v1:0", [MONITOR, CARE], None),
    ]:
        _arn, why = resolve_profile_arn(*args)
        assert why and why.strip(), args

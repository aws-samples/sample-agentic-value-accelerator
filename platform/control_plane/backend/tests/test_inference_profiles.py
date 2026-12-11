"""Application inference profiles: the one path that makes Bedrock spend attributable.

THE MEASURED FACT THIS EXISTS FOR, from `govern_cost_service`: Bedrock invocation spend
carries NO resource tags. $683.11 over 30 days grouped by tag returned 100% in the
empty-tag group under `agent`, `project` AND `agentcore:project-name`. So per-agent cost
is a PRO-RATA share today. An APPLICATION-type profile is taggable and Bedrock bills
through it; 99 profiles exist on this account and 0 are APPLICATION-type.

THE PROPERTY MOST OF THESE TESTS DEFEND: creating a profile buys NOTHING on its own. The
agent must invoke through its ARN. `attribution_is_live` is the function that keeps a
surface from rendering "set up" as "working", and it is tested in all three states.
"""

from __future__ import annotations

import pytest

from core.inference_profiles import (
    AGENT_TAG_KEY,
    MANAGED_TAG_KEY,
    MANAGED_TAG_VALUE,
    PROFILE_NAME_PREFIX,
    attribution_is_live,
    build_specs,
    diff_against_existing,
    is_ava_profile,
    profile_name,
)

NOVA = "us.amazon.nova-pro-v1:0"
SONNET = "us.anthropic.claude-sonnet-5"
ARNS = {
    NOVA: "arn:aws:bedrock:us-east-1::inference-profile/us.amazon.nova-pro-v1:0",
    SONNET: "arn:aws:bedrock:us-east-1::inference-profile/us.anthropic.claude-sonnet-5",
}


class TestNamingIsStableAndOwned:
    def test_a_name_is_a_pure_function_of_the_pair(self):
        """Idempotence: a re-plan must produce the SAME name or it proposes a duplicate
        profile for a pair that already has one."""
        assert profile_name("agent_a", NOVA) == profile_name("agent_a", NOVA)

    def test_both_halves_are_in_the_name(self):
        """An agent calling two models needs two distinguishable profiles."""
        assert profile_name("agent_a", NOVA) != profile_name("agent_a", SONNET)
        assert profile_name("agent_a", NOVA) != profile_name("agent_b", NOVA)

    def test_characters_aws_rejects_are_collapsed(self):
        """Model ids carry dots and colons (`us.amazon.nova-pro-v1:0`)."""
        name = profile_name("agent_a", NOVA)
        for ch in ".:/ ":
            assert ch not in name
        assert "--" not in name
        assert name.startswith(PROFILE_NAME_PREFIX)

    def test_a_real_foundation_model_arn_sanitises_cleanly(self):
        """`::` is a RUN of unsafe characters, and the pattern is greedy, so it already
        becomes one dash - no collapsing loop needed. Worth pinning because it is the
        shape most likely to be passed in."""
        arn = "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0"
        name = profile_name("agent_a", arn)
        assert "--" not in name
        assert name.startswith(PROFILE_NAME_PREFIX)

    def test_a_literal_dash_beside_punctuation_is_collapsed(self):
        """The one shape that actually reaches the collapsing loop.

        Coverage showed the `while "--"` body unexecuted by every other input, because the
        unsafe pattern is greedy and already collapses runs of punctuation. It fires only
        when a LITERAL dash abuts punctuation, which no current model id does - so this
        test exists to cover a deliberately defensive branch and says so.
        """
        assert "--" not in profile_name("agent_a", "model-:name")
        assert "--" not in profile_name("a-", ":b")

    def test_a_segment_that_is_entirely_punctuation_leaves_no_dangling_dash(self):
        """It sanitises to "", which would otherwise emit `ava-agent_a-`."""
        name = profile_name("agent_a", ":::")
        assert not name.endswith("-")
        assert name == "ava-agent_a"

    def test_truncation_cannot_leave_a_trailing_dash(self):
        """Slicing to the length limit can land on a dash."""
        long_model = "a" * 39 + "-" + "b" * 20
        assert not profile_name("agent_a", long_model).endswith("-")

    def test_ownership_is_recognised_by_name_or_by_tag(self):
        """Either alone can be lost - renamed in the console, or tags stripped - so either
        is sufficient, which keeps a re-plan from duplicating something it owns."""
        assert is_ava_profile("ava-agent-a-nova") is True
        assert is_ava_profile("renamed-by-hand", {MANAGED_TAG_KEY: MANAGED_TAG_VALUE}) is True
        assert is_ava_profile("renamed-by-hand", {"other": "tag"}) is False
        assert is_ava_profile(None, None) is False

    def test_a_foreign_profile_is_not_claimed(self):
        for foreign in ("prod-tenant-42", "my-profile", "", "AVA-uppercase"):
            assert is_ava_profile(foreign) is False


class TestSpecsCarryTheAttributionTag:
    def test_the_agent_tag_is_the_key_the_cost_service_looks_for(self):
        """`govern_cost_service` groups Bedrock spend by the `agent` key and measured it
        ABSENT from ListCostAllocationTags entirely. Tagging profiles with it is what makes
        that grouping return something."""
        specs, _ = build_specs([("agent_a", NOVA)], ARNS)
        assert specs[0].tags[AGENT_TAG_KEY] == "agent_a"
        assert specs[0].tags[MANAGED_TAG_KEY] == MANAGED_TAG_VALUE

    def test_extra_tags_merge_without_displacing_the_required_ones(self):
        specs, _ = build_specs([("agent_a", NOVA)], ARNS, extra_tags={"project": "ava"})
        assert specs[0].tags["project"] == "ava"
        assert specs[0].tags[AGENT_TAG_KEY] == "agent_a"

    def test_create_kwargs_are_what_boto3_takes(self):
        specs, _ = build_specs([("agent_a", NOVA)], ARNS)
        kwargs = specs[0].to_create_kwargs()
        assert set(kwargs) >= {"inferenceProfileName", "modelSource", "tags"}
        assert kwargs["modelSource"] == {"copyFrom": ARNS[NOVA]}
        assert {t["key"] for t in kwargs["tags"]} >= {AGENT_TAG_KEY, MANAGED_TAG_KEY}

    def test_no_client_request_token_is_invented(self):
        """It would be derived from the caller's attempt rather than the spec, so it
        belongs to the caller. Plan-level idempotence comes from the stable name."""
        specs, _ = build_specs([("agent_a", NOVA)], ARNS)
        assert "clientRequestToken" not in specs[0].to_create_kwargs()

    def test_the_description_satisfies_the_api_constraints(self):
        """Both limits were found only by APPLYING - a dry run cannot catch either, and
        every one of 16 creates came back ValidationException with no field named.

        `description` is max 200 chars with pattern ([0-9a-zA-Z:.][ _-]?)+, so a separator
        may be followed only by content: `" - "` is REJECTED. The first version of this
        string was 211 chars AND contained `" - "`, failing both rules at once.
        """
        import re

        pattern = re.compile(r"([0-9a-zA-Z:.][ _-]?)+")
        for agent, model in [
            ("agent_a", NOVA),
            ("financial_research_specialist", "us.anthropic.claude-sonnet-5"),
            ("a" * 80, "b" * 80),
        ]:
            specs, _ = build_specs([(agent, model)], {model: ARNS.get(model, "arn:x")})
            if not specs:
                continue
            desc = specs[0].description
            assert len(desc) <= 200, f"{len(desc)} chars: {desc[:60]}"
            assert pattern.fullmatch(desc), f"rejected by the API pattern: {desc[:60]}"

    def test_the_description_cannot_contain_a_separator_run(self):
        """`" - "` is the exact sequence that failed, and it is the natural way to write an
        aside in prose - so the sanitiser must collapse it rather than hope nobody does."""
        from core.inference_profiles import _safe_description

        for raw in ("a - b", "a  b", "a__b", "a -- b", "a - - b"):
            out = _safe_description(raw)
            assert "  " not in out and " - " not in out and "__" not in out, out

    def test_the_description_never_ends_on_a_separator(self):
        """Trimming to 200 can land on one, which the pattern also rejects."""
        from core.inference_profiles import _safe_description

        assert not _safe_description("x" * 199 + " y").endswith((" ", "-", "_"))
        assert not _safe_description("abc -").endswith((" ", "-", "_"))

    def test_disallowed_characters_are_removed(self):
        """Commas, parentheses and slashes are not in the content class."""
        from core.inference_profiles import _safe_description

        out = _safe_description("agent, (model)/v1")
        for ch in ",()/":
            assert ch not in out


class TestPairsAreDeduplicatedAndUnbuildableOnesNamed:
    def test_one_profile_per_agent_model_pair(self):
        specs, _ = build_specs(
            [("agent_a", NOVA), ("agent_a", SONNET), ("agent_b", NOVA)], ARNS
        )
        assert len(specs) == 3
        assert {(s.agent_id, s.model_id) for s in specs} == {
            ("agent_a", NOVA), ("agent_a", SONNET), ("agent_b", NOVA)
        }

    def test_repeated_pairs_collapse(self):
        specs, _ = build_specs([("agent_a", NOVA)] * 5, ARNS)
        assert len(specs) == 1

    def test_the_order_is_deterministic(self):
        """A reviewable diff requires the same traffic to yield the same plan order."""
        a, _ = build_specs([("b", NOVA), ("a", SONNET), ("a", NOVA)], ARNS)
        b, _ = build_specs([("a", NOVA), ("b", NOVA), ("a", SONNET)], ARNS)
        assert [s.name for s in a] == [s.name for s in b]

    def test_a_model_with_no_source_arn_is_named_not_guessed(self):
        """`modelSource.copyFrom` must name a real profile or model. A fabricated ARN fails
        at create time with an error that reads like a permissions problem."""
        specs, unbuildable = build_specs(
            [("agent_a", NOVA), ("agent_a", "some.unknown-model-v9:0")], ARNS
        )
        assert len(specs) == 1
        assert len(unbuildable) == 1
        assert "some.unknown-model-v9:0" in unbuildable[0]
        assert "no source ARN" in unbuildable[0]

    @pytest.mark.parametrize("pair", [("", NOVA), ("agent_a", ""), ("", "")])
    def test_empty_halves_are_dropped(self, pair):
        specs, _ = build_specs([pair], ARNS)
        assert specs == []


class TestDiffNeverProposesADeletion:
    def test_a_missing_profile_is_a_create(self):
        specs, _ = build_specs([("agent_a", NOVA)], ARNS)
        plan = diff_against_existing(specs, [])
        assert len(plan.to_create) == 1
        assert plan.existing == []

    def test_an_existing_profile_is_left_alone(self):
        specs, _ = build_specs([("agent_a", NOVA)], ARNS)
        plan = diff_against_existing(specs, [specs[0].name])
        assert plan.to_create == []
        assert plan.existing == [specs[0].name]
        assert plan.changes == 0

    def test_an_ava_profile_no_longer_wanted_is_orphaned_never_deleted(self):
        """A profile spend has been billed through is the only record of that attribution;
        deleting it destroys history that cannot be rebuilt. There is no `to_delete`."""
        specs, _ = build_specs([("agent_a", NOVA)], ARNS)
        plan = diff_against_existing(specs, ["ava-retired-agent-nova"])
        assert plan.orphaned == ["ava-retired-agent-nova"]
        assert not hasattr(plan, "to_delete")

    def test_a_foreign_profile_is_never_orphaned(self):
        specs, _ = build_specs([("agent_a", NOVA)], ARNS)
        plan = diff_against_existing(specs, ["prod-tenant-42", "US Anthropic Claude 3 Sonnet"])
        assert plan.orphaned == []

    def test_the_99_system_profiles_are_not_mistaken_for_ava_profiles(self):
        """The account holds 99 SYSTEM_DEFINED profiles. None may be claimed or orphaned."""
        system = ["US Anthropic Claude 3 Sonnet", "US Meta Llama 3.2 11B Instruct",
                  "us.anthropic.claude-3-haiku-20240307-v1:0"]
        specs, _ = build_specs([("agent_a", NOVA)], ARNS)
        plan = diff_against_existing(specs, system)
        assert plan.orphaned == []
        assert len(plan.to_create) == 1


class TestAttributionIsLiveIsThreeStatesNotTwo:
    """The function that stops a surface rendering "set up" as "working"."""

    def test_no_profiles_means_not_live_and_says_pro_rata(self):
        live, reason = attribution_is_live(0, 0)
        assert live is False
        assert "pro-rata" in reason

    def test_profiles_but_no_traffic_is_the_half_built_case(self):
        """The state this whole module warns about: profiles exist and buy NOTHING because
        nothing invokes through them."""
        live, reason = attribution_is_live(12, 0)
        assert live is False
        assert "12 profile(s) exist" in reason
        assert "nothing is invoking through them" in reason
        assert "still pro-rata" in reason

    def test_traffic_through_profiles_is_live(self):
        live, reason = attribution_is_live(12, 34)
        assert live is True
        assert "34 metric series" in reason

    def test_counting_profiles_is_never_the_evidence(self):
        """Creating more profiles must not move the verdict while traffic is zero."""
        for created in (1, 5, 50, 1000):
            live, _ = attribution_is_live(created, 0)
            assert live is False, f"{created} profiles with no traffic read as live"

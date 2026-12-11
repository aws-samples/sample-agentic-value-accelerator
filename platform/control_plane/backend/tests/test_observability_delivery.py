"""Which runtimes actually deliver logs and traces — the subject set for the enable act.

WHY THIS GATE IS THE ONE THAT MATTERS FOR THE ACT. `enable-tracing` writes to AWS: it
creates a log group, a delivery source, a destination and a delivery. Offering it against
the wrong subject set is not a cosmetic bug, it duplicates infrastructure. Two measured
facts make the naive read wrong in opposite directions:

  TWO NAMING CONVENTIONS, both live in this account 2026-11-01:
      <agent>-logs-source / -traces-source    26 agents   (what enable_tracing creates)
      <agent>-logs-src    / -traces-src       19 agents   (pre-existing, other tooling)
  A read keyed only on `-source` sees 26, misses 19, and offers the act to agents that
  already have it.

  A SOURCE IS NOT A DELIVERY. CloudWatch vended logs need source + destination +
  DELIVERY. Measured: 93 sources, 90 deliveries - 3 sources emit nowhere while looking
  configured.

AND A REAL PREFIX COLLISION: `agenticdetectiveprobe_telemetryprobe` is a strict prefix of
`agenticdetectiveprobe_telemetryprobe311`. Shortest-match would let the 311 runtime claim
the shorter one's sources. Both are in this account and both are in the act subject set.

MEASURED LIVE: 31 runtimes, 28 with at least one source, 3 with none. That 3 is the act's
subject set - non-empty, so the planner has a branch to cross, unlike the EOL-alarm
planner whose production subject set is empty.
"""

from __future__ import annotations

import pytest

from core.observability_delivery import (
    DeliverySource,
    derive_coverage,
    match_runtime_to_delivery,
    parse_source_name,
    roll_up_delivery,
    transaction_search_enabled,
)


def src(name: str, delivered: bool = True) -> DeliverySource:
    return DeliverySource(name=name, has_delivery=delivered)


class TestBothNamingConventionsAreRecognised:
    def test_the_suffix_enable_tracing_creates(self):
        assert parse_source_name("my_agent-logs-source") == ("my_agent", "logs", "source")
        assert parse_source_name("my_agent-traces-source") == ("my_agent", "traces", "source")

    def test_the_PRE_EXISTING_suffix(self):
        """19 agents in this account use `-src`. Missing these is what would make the act
        offer itself to an already-instrumented runtime."""
        assert parse_source_name("my_agent-logs-src") == ("my_agent", "logs", "src")
        assert parse_source_name("my_agent-traces-src") == ("my_agent", "traces", "src")

    def test_a_runtime_id_suffix_stays_in_the_agent_key(self):
        """Real names carry the runtime id: `dora_specialist-p0kLpu4jcI-logs-src`."""
        assert parse_source_name("dora_specialist-p0kLpu4jcI-logs-src") == (
            "dora_specialist-p0kLpu4jcI", "logs", "src",
        )

    def test_cloudwatch_owned_sources_name_no_agent(self):
        """`WdDeliverySource-268210741` is CloudWatch's own. Parsing it as an agent would
        create a phantom with neither family set, which then reads as un-instrumented and
        gets offered the act."""
        assert parse_source_name("WdDeliverySource-268210741") is None

    @pytest.mark.parametrize("name", ["", "   ", "no-suffix-here", "agent-logs", "-logs-src"])
    def test_an_unrecognised_name_is_not_guessed_at(self, name):
        assert parse_source_name(name) is None

    def test_both_conventions_roll_up_to_the_same_agent(self):
        """An agent that somehow has one of each must not become two agents."""
        by_agent, _ = roll_up_delivery([src("a-logs-src"), src("a-traces-source")])
        assert list(by_agent) == ["a"]
        assert by_agent["a"].logs and by_agent["a"].traces
        assert by_agent["a"].conventions == {"src", "source"}


class TestASourceIsNotADelivery:
    def test_an_undelivered_source_is_named_and_blocks_complete(self):
        by_agent, _ = roll_up_delivery([
            src("a-logs-source", delivered=True),
            src("a-traces-source", delivered=False),
        ])
        row = by_agent["a"]
        assert row.logs and row.traces
        assert row.undelivered == ["a-traces-source"]
        assert row.complete is False, "both families present but one emits nowhere"

    def test_complete_requires_both_families_AND_delivery(self):
        by_agent, _ = roll_up_delivery([
            src("a-logs-source"), src("a-traces-source"),
        ])
        assert by_agent["a"].complete is True

    def test_logs_only_is_not_complete(self):
        by_agent, _ = roll_up_delivery([src("a-logs-source")])
        assert by_agent["a"].complete is False

    def test_cloudwatch_owned_are_counted_separately_not_dropped(self):
        _, owned = roll_up_delivery([
            src("WdDeliverySource-1"), src("WdDeliverySource-22"), src("a-logs-src"),
        ])
        assert owned == 2

    @pytest.mark.parametrize("junk", ["", "   "])
    def test_a_blank_source_name_is_skipped_without_creating_an_agent(self, junk):
        by_agent, owned = roll_up_delivery([src(junk), src("a-logs-src")])
        assert list(by_agent) == ["a"]
        assert owned == 0

    def test_an_unparseable_source_name_creates_no_phantom_agent(self):
        """A name with no recognised suffix must be skipped, not turned into an agent with
        neither family set - that phantom would read as un-instrumented and be offered
        the enable act."""
        by_agent, _ = roll_up_delivery([
            src("some-unrelated-delivery"), src("a-logs-src"),
        ])
        assert list(by_agent) == ["a"]

    def test_the_note_names_the_undelivered_sources(self):
        """The `emit nowhere despite looking configured` sentence is the whole point of
        tracking them, so it is asserted rather than left to the field alone."""
        cov = derive_coverage(
            runtime_names=["a"],
            sources=[src("a-logs-source"), src("a-traces-source", delivered=False)],
        )
        assert "emit nowhere" in cov.note
        assert "1 delivery source(s)" in cov.note

    def test_the_note_is_quiet_when_every_source_is_delivered(self):
        cov = derive_coverage(
            runtime_names=["a"], sources=[src("a-logs-src"), src("a-traces-src")],
        )
        assert "emit nowhere" not in cov.note


class TestTheRuntimePrefixCollision:
    KEYS = [
        "agenticdetectiveprobe_telemetryprobe311-AAA",
        "agenticdetectiveprobe_telemetryprobe-BBB",
    ]

    def test_the_longer_runtime_matches_its_own_key(self):
        assert match_runtime_to_delivery(
            "agenticdetectiveprobe_telemetryprobe311", self.KEYS
        ) == "agenticdetectiveprobe_telemetryprobe311-AAA"

    def test_the_shorter_runtime_does_NOT_steal_the_311_key(self):
        """THE bug this gate caught before it shipped. A bare `startswith` plus
        longest-match handed `...telemetryprobe` the key `...telemetryprobe311-AAA`,
        because that key really does start with the shorter name. The remainder
        `311-AAA` has to disqualify it: a genuine key continues with `-` or `_`, never a
        digit."""
        assert match_runtime_to_delivery(
            "agenticdetectiveprobe_telemetryprobe", self.KEYS
        ) == "agenticdetectiveprobe_telemetryprobe-BBB"

    def test_neither_direction_steals_from_the_other(self):
        """Both halves asserted together, because fixing one direction by flipping
        longest/shortest only moves the theft to the other runtime."""
        a = match_runtime_to_delivery("agenticdetectiveprobe_telemetryprobe", self.KEYS)
        b = match_runtime_to_delivery("agenticdetectiveprobe_telemetryprobe311", self.KEYS)
        assert a != b
        assert a.endswith("-BBB") and b.endswith("-AAA")

    def test_a_runtime_whose_only_near_match_is_a_digit_continuation_is_uncovered(self):
        """So it lands in the act subject set, rather than reading as covered by a
        different runtime's infrastructure."""
        assert match_runtime_to_delivery("probe", ["probe311-AAA"]) is None

    def test_an_exact_key_beats_a_longer_prefix(self):
        keys = ["agent", "agent_mem-XYZ"]
        assert match_runtime_to_delivery("agent", keys) == "agent"

    def test_a_mem_variant_qualifies_because_underscore_is_a_separator(self):
        assert match_runtime_to_delivery(
            "dora_specialist", ["dora_specialist_mem-sDGrKkGvme"]
        ) == "dora_specialist_mem-sDGrKkGvme"

    def test_longest_qualifying_key_still_wins_a_tie(self):
        keys = ["agent-AAA", "agent_mem-BBB_longer"]
        assert match_runtime_to_delivery("agent", keys) == "agent_mem-BBB_longer"

    def test_an_uncovered_runtime_returns_None(self):
        assert match_runtime_to_delivery("nobody", self.KEYS) is None

    @pytest.mark.parametrize("name", ["", "   "])
    def test_a_blank_runtime_name_matches_nothing(self, name):
        assert match_runtime_to_delivery(name, self.KEYS) is None


class TestTheActSubjectSet:
    def test_a_runtime_with_no_source_is_the_subject(self):
        """THE non-empty branch. A planner returning [] unconditionally fails here."""
        cov = derive_coverage(
            runtime_names=["covered", "bare"],
            sources=[src("covered-logs-source"), src("covered-traces-source")],
        )
        assert cov.runtimes_without_any == ["bare"]
        assert cov.act_subject_count == 1
        assert cov.runtimes_complete == ["covered"]

    def test_a_partial_runtime_is_NOT_in_the_act_subject_set(self):
        """It already has a source; re-running enable would duplicate. Partial is a
        separate bucket, reported but not acted on by this act."""
        cov = derive_coverage(
            runtime_names=["half"], sources=[src("half-logs-source")],
        )
        assert cov.runtimes_without_any == []
        assert cov.runtimes_partial == ["half"]
        assert cov.act_subject_count == 0

    def test_an_agent_on_the_OTHER_convention_is_not_offered_the_act(self):
        """The duplicate-creating bug, asserted directly."""
        cov = derive_coverage(
            runtime_names=["legacy"],
            sources=[src("legacy-logs-src"), src("legacy-traces-src")],
        )
        assert cov.runtimes_without_any == []
        assert cov.runtimes_complete == ["legacy"]

    def test_the_three_buckets_partition_the_runtimes(self):
        cov = derive_coverage(
            runtime_names=["a", "b", "c"],
            sources=[src("a-logs-src"), src("a-traces-src"), src("b-logs-source")],
        )
        assert len(cov.runtimes_complete) + len(cov.runtimes_partial) + cov.act_subject_count \
            == cov.runtimes_total == 3

    def test_undelivered_sources_are_surfaced(self):
        cov = derive_coverage(
            runtime_names=["a"],
            sources=[src("a-logs-source"), src("a-traces-source", delivered=False)],
        )
        assert cov.undelivered_sources == ["a-traces-source"]
        assert cov.runtimes_partial == ["a"]

    def test_the_note_names_the_mixed_conventions(self):
        cov = derive_coverage(
            runtime_names=["a", "b"],
            sources=[src("a-logs-src"), src("a-traces-src"),
                     src("b-logs-source"), src("b-traces-source")],
        )
        assert "Two source naming conventions" in cov.note

    def test_the_note_is_quiet_when_only_one_convention_is_used(self):
        cov = derive_coverage(
            runtime_names=["a"], sources=[src("a-logs-src"), src("a-traces-src")],
        )
        assert "Two source naming conventions" not in cov.note

    def test_the_note_publishes_the_denominator(self):
        cov = derive_coverage(runtime_names=["a", "b", "c"], sources=[])
        assert "of 3 runtime(s)" in cov.note

    def test_no_runtimes_yields_empty_buckets_for_the_caller_to_degrade_on(self):
        cov = derive_coverage(runtime_names=[], sources=[src("a-logs-src")])
        assert cov.runtimes_total == 0
        assert cov.act_subject_count == 0

    def test_the_live_shape_measured_2026_11_01(self):
        """31 runtimes, 28 with a source, 3 with none - pinned so the buckets are
        exercised against the real distribution, not only hand-made pairs."""
        covered = [f"rt{i}" for i in range(28)]
        bare = ["agenticdetectiveprobe_telemetryprobe",
                "agenticdetectiveprobe_telemetryprobe311",
                "ava_strands_eval"]
        sources = []
        for i, r in enumerate(covered):
            suffix = "src" if i % 2 else "source"
            sources += [src(f"{r}-logs-{suffix}"), src(f"{r}-traces-{suffix}")]
        sources += [src(f"WdDeliverySource-{i}") for i in range(9)]
        cov = derive_coverage(runtime_names=covered + bare, sources=sources)
        assert cov.runtimes_total == 31
        assert len(cov.runtimes_with_any) == 28
        assert cov.act_subject_count == 3
        assert sorted(cov.runtimes_without_any) == sorted(bare)
        assert cov.cloudwatch_owned_sources == 9
        assert cov.conventions_seen == ["source", "src"]


class TestTransactionSearchIsThreeStates:
    def test_measured_on(self):
        on, note = transaction_search_enabled("CloudWatchLogs", "ACTIVE")
        assert on is True
        assert "Measured, not assumed" in note

    def test_measured_off_when_the_destination_is_xray(self):
        """AWS's default is XRay, which is NOT Transaction Search. A successful read of
        XRay is a measured FALSE and must be distinguishable from an unread one."""
        on, note = transaction_search_enabled("XRay", "ACTIVE")
        assert on is False
        assert "is OFF" in note

    def test_configured_but_not_active_is_off_with_its_own_reason(self):
        on, note = transaction_search_enabled("CloudWatchLogs", "PENDING")
        assert on is False
        assert "not yet serving" in note

    def test_unread_is_None_NOT_off(self):
        """The state the hardcoded string could never express. Reporting "off" here would
        offer an account-wide AWS write against an unknown state."""
        on, note = transaction_search_enabled(None, None)
        assert on is None
        assert "NOT READ" in note
        assert "not off" in note

    def test_unread_is_also_not_ON(self):
        """And the other direction: the string it replaces asserted ENABLED forever."""
        on, _ = transaction_search_enabled(None, None)
        assert on is not True

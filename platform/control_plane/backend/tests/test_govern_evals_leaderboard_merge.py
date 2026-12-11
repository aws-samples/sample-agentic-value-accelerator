"""The ROUTE merge must not drop what the service measured, nor re-sort across scales.

WHY THIS FILE EXISTS. `test_govern_evals_leaderboard.py` mutation-proved the SERVICE and
passed 18/18. The route then shipped two defects that suite could not see, because
coverage of a helper says nothing about its caller:

1. `_merge_leaderboard` never read `groups` or `unclassified_metrics` from the per-region
   payload and never passed them to the response, so both fell back to their empty
   defaults. Driven live, the service produced FOUR groups and `['Robustness']` while the
   endpoint published `[]` and `[]` — on a response that still said `live: true`. The UI
   rendered no groups at all, so the whole grouping and off-scale disclosure vanished.

2. Entries were re-sorted GLOBALLY by `quality_mean` — the exact cross-scale comparison
   the service refuses to make, reintroduced one layer up. The 19.73-scale job went back
   to the top of the list.

Neither was visible to `tsc`, to the service tests, or to a 200 status code. Only hitting
the real endpoint and reading the payload found them, which is why these assertions are
on the merge function directly.

The fixtures deliberately use TWO regions with OVERLAPPING metric-set keys, because a
single-region fixture cannot cross the merge's interesting branches: group keys are a hash
of the metric set and so are region-independent, which means the same comparison can
arrive twice and per-region ranks (1..n each) collide.
"""

import pytest

from api.routes.govern_evals import _merge_leaderboard
from models.govern_evals import (
    ComparisonGroup,
    EvalLeaderboardResponse,
    LeaderboardEntry,
    MetricScore,
)

JUDGE_KEY = "aaaa11112222"
ALGO_KEY = "bbbb33334444"


def _entry(name, key, quality, *, safety=0.0, records=596, scored=True, rank=1,
           offscale=False, unclassified=None, note=None):
    return LeaderboardEntry(
        job_name=name, models=[f"vendor.{name}"], task_types=["General"],
        created_at="2026-01-01T00:00:00",
        metrics=[MetricScore(metric="Builtin.Coherence", mean_score=quality or 0.0, count=records)],
        quality_mean=quality, safety_mean=safety,
        quality_metric_count=1 if quality is not None else 0,
        safety_metric_count=1 if safety is not None else 0,
        unclassified_metrics=unclassified or [],
        metric_set_key=key if scored else "",
        rank_in_group=rank if scored else None,
        scale_exceeds_unit=offscale,
        records_scored=records, capped=False, scored=scored, note=note,
    )


def _region(entries, groups, *, total=None, live=True):
    n_scored = sum(1 for e in entries if e.scored)
    return EvalLeaderboardResponse(
        entries=entries, total_completed=total if total is not None else len(entries),
        scored=n_scored, unscored=len(entries) - n_scored,
        groups=groups, unclassified_metrics=sorted(
            {u for g in groups for u in g.unclassified_metrics}),
        comparable_records=596, comparable_entries=n_scored,
        live=live, source="bedrock-eval-s3",
    )


def _group(key, names, count, *, modal=596, uniform=True, offscale=False, unclassified=None):
    return ComparisonGroup(
        key=key, metric_names=names, entry_count=count, records_scored_modal=modal,
        records_uniform=uniform, scale_exceeds_unit=offscale,
        unclassified_metrics=unclassified or [],
    )


@pytest.fixture
def two_regions():
    """us-east-1 holds both metric sets; us-east-2 holds more of the judge set.

    The judge key appears in BOTH regions, so the merge must combine them and re-rank.
    """
    east1 = _region(
        [
            _entry("judge-a", JUDGE_KEY, 0.99, rank=1),
            _entry("judge-c", JUDGE_KEY, 0.90, rank=2),
            # Quality 6.688 — THE REAL NUMBER from the account, and the reason this
            # value and not 0.33: under a global descending sort a 6.688 sorts ABOVE
            # every 0-1 job, so the grouping assertion below can actually fail. With
            # 0.33 the global sort produced the identical key sequence and the
            # "sort globally" mutation SURVIVED this very suite.
            _entry("algo-a", ALGO_KEY, 6.688, records=150, rank=1,
                   offscale=True, unclassified=["Robustness"]),
            _entry("unreadable", JUDGE_KEY, None, safety=None, scored=False,
                   note="AccessDeniedException"),
        ],
        [
            _group(JUDGE_KEY, ["Coherence", "Harmfulness"], 2),
            _group(ALGO_KEY, ["Accuracy", "Robustness", "Toxicity"], 1,
                   modal=150, offscale=True, unclassified=["Robustness"]),
        ],
        total=4,
    )
    east2 = _region(
        [
            # Scores ABOVE east1's best, so a correct merge must re-rank it to #1.
            _entry("judge-b", JUDGE_KEY, 0.995, rank=1, records=50),
        ],
        [_group(JUDGE_KEY, ["Coherence", "Harmfulness"], 1, modal=50)],
        total=1,
    )
    return [("us-east-1", east1), ("us-east-2", east2)]


# ══════════════════════════════════════════════════════════════════════════════════
# Defect 1 — the merge dropped what the service measured
# ══════════════════════════════════════════════════════════════════════════════════


def test_the_merge_publishes_the_comparison_groups(two_regions):
    """THE REGRESSION. `groups` was `[]` on a live response, so the UI showed none."""
    out = _merge_leaderboard(two_regions)

    assert out.groups, "groups must not be empty — this is the shipped defect"
    assert len(out.groups) == 2
    assert {g.key for g in out.groups} == {JUDGE_KEY, ALGO_KEY}
    # Largest group first, so the dominant comparison leads the surface.
    assert [g.entry_count for g in out.groups] == [3, 1]


def test_the_merge_publishes_the_unclassified_metrics(two_regions):
    """Also `[]` before the fix, so "Robustness was not aggregated" was never said."""
    out = _merge_leaderboard(two_regions)

    assert out.unclassified_metrics == ["Robustness"]
    assert "Robustness" in out.note
    assert "no documented direction" in out.note


def test_group_entry_counts_are_summed_across_regions_not_inherited(two_regions):
    """The judge key appears in both regions with counts 2 and 1. Taking either region's
    number would publish 2 or 1; the pooled truth is 3."""
    out = _merge_leaderboard(two_regions)
    judge = next(g for g in out.groups if g.key == JUDGE_KEY)

    assert judge.entry_count == 3
    assert sum(g.entry_count for g in out.groups) == out.scored


def test_metric_names_and_unclassified_are_unioned_per_group(two_regions):
    out = _merge_leaderboard(two_regions)
    algo = next(g for g in out.groups if g.key == ALGO_KEY)
    judge = next(g for g in out.groups if g.key == JUDGE_KEY)

    assert algo.metric_names == ["Accuracy", "Robustness", "Toxicity"]
    assert algo.unclassified_metrics == ["Robustness"]
    assert judge.metric_names == ["Coherence", "Harmfulness"]
    assert judge.unclassified_metrics == []


def test_the_off_scale_flag_survives_the_merge(two_regions):
    """If this is lost, a 19.73 renders as 1973% with nothing to stop it."""
    out = _merge_leaderboard(two_regions)

    assert next(g for g in out.groups if g.key == ALGO_KEY).scale_exceeds_unit is True
    assert next(g for g in out.groups if g.key == JUDGE_KEY).scale_exceeds_unit is False
    assert "not on a 0-1 scale" in out.note


# ══════════════════════════════════════════════════════════════════════════════════
# Defect 2 — the merge re-sorted across scales
# ══════════════════════════════════════════════════════════════════════════════════


def test_entries_are_ordered_by_group_then_rank_never_globally_by_quality(two_regions):
    """`algo-a` carries quality 6.688 on a non-unit scale — the real value from the
    account. A global descending sort puts it FIRST, ahead of every 0-1 job. It must sit
    in its own group block, after the larger judge group, instead."""
    out = _merge_leaderboard(two_regions)
    order = [e.job_name for e in out.entries]

    # Judge group (3, the larger) first, then algo (1), then unscored.
    assert order == ["judge-b", "judge-a", "judge-c", "algo-a", "unreadable"]
    # Under the shipped defect this was ["algo-a", "judge-b", "judge-a", "judge-c", ...],
    # i.e. a 6.688 presented as the best model in the account.
    assert order[0] != "algo-a", "an off-scale job must not lead a cross-scale ranking"
    keys = [e.metric_set_key for e in out.entries if e.scored]
    assert keys == [JUDGE_KEY, JUDGE_KEY, JUDGE_KEY, ALGO_KEY], "group blocks must be contiguous"


def test_ranks_are_recomputed_over_pooled_members_so_they_do_not_collide(two_regions):
    """Per-region ranks are 1..n each, so `judge-a` and `judge-b` both arrive as #1.
    After merging there must be exactly one #1 per group."""
    out = _merge_leaderboard(two_regions)
    judge = [e for e in out.entries if e.scored and e.metric_set_key == JUDGE_KEY]

    assert [e.job_name for e in judge] == ["judge-b", "judge-a", "judge-c"]
    assert [e.rank_in_group for e in judge] == [1, 2, 3]
    # One #1 per group, not one per region.
    assert sum(1 for e in out.entries if e.rank_in_group == 1 and e.metric_set_key == JUDGE_KEY) == 1


def test_each_group_ranks_independently_so_two_jobs_can_both_be_first(two_regions):
    out = _merge_leaderboard(two_regions)
    firsts = [e.job_name for e in out.entries if e.rank_in_group == 1]

    assert sorted(firsts) == ["algo-a", "judge-b"]


def test_a_lower_quality_job_from_another_region_can_take_first_place(two_regions):
    """Proves the re-rank actually ran: east2's job scored 0.995 against east1's best
    0.99, so inheriting east1's ranking would leave `judge-a` at #1."""
    out = _merge_leaderboard(two_regions)
    by_name = {e.job_name: e for e in out.entries}

    assert by_name["judge-b"].rank_in_group == 1
    assert by_name["judge-a"].rank_in_group == 2


# ══════════════════════════════════════════════════════════════════════════════════
# Denominators, nulls, and recomputed comparability
# ══════════════════════════════════════════════════════════════════════════════════


def test_denominators_are_summed_and_the_identity_holds(two_regions):
    out = _merge_leaderboard(two_regions)

    assert out.total_completed == 5          # 4 + 1
    assert out.scored == 4
    assert out.unscored == 1
    assert out.scored + out.unscored == out.total_completed


def test_an_unscored_entry_survives_the_merge_with_its_reason_and_no_rank(two_regions):
    out = _merge_leaderboard(two_regions)
    bad = next(e for e in out.entries if e.job_name == "unreadable")

    assert bad.scored is False
    assert bad.quality_mean is None          # not 0.0
    assert bad.safety_mean is None           # not 0.0 — 0 is the BEST safety value
    assert bad.rank_in_group is None
    assert "AccessDenied" in bad.note
    assert out.entries[-1].job_name == "unreadable"   # sorts last


def test_the_modal_record_count_is_recomputed_not_inherited(two_regions):
    """east1 and east2 both claim `comparable_records = 596`, but pooled the judge group
    holds 596, 596 and 50. The mode of a union is not the mode of any part."""
    out = _merge_leaderboard(two_regions)
    judge = next(g for g in out.groups if g.key == JUDGE_KEY)

    assert judge.records_scored_modal == 596
    assert judge.records_uniform is False     # 50 breaks it
    assert "dataset sizes differ" in out.note


def test_a_single_region_result_is_passed_through_intact(two_regions):
    """THE OTHER HALF: the merge must not mangle the common one-region case, and must not
    emit a multi-set warning when there is only one set."""
    one = [two_regions[1]]       # us-east-2 alone: one judge job, one group
    out = _merge_leaderboard(one)

    assert len(out.groups) == 1
    assert out.groups[0].entry_count == 1
    assert out.entries[0].rank_in_group == 1
    assert out.unclassified_metrics == []
    assert "metric sets" not in (out.note or "")
    assert "not on a 0-1 scale" not in (out.note or "")


def test_an_all_regions_failed_merge_is_not_a_measured_empty_leaderboard():
    dead = _region([], [], total=0, live=False)
    out = _merge_leaderboard([("us-east-1", dead)])

    assert out.live is False
    assert out.groups == []
    assert out.entries == []
    assert out.scored == 0
    assert out.total_completed == 0


def test_a_region_that_returned_nothing_is_skipped_without_corrupting_totals(two_regions):
    """`as_dict` yields a falsy value for a region whose call raised. It must contribute
    nothing rather than inject a zero-count group."""
    out = _merge_leaderboard(two_regions + [("eu-west-1", None)])

    assert out.total_completed == 5
    assert len(out.groups) == 2
    assert all(g.entry_count > 0 for g in out.groups)

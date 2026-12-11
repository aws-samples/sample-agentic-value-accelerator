"""The eval leaderboard must not invent a rank, a direction, or a scale.

WHY THIS FILE EXISTS, and it is not hypothetical. The first working version of this
leaderboard ranked every completed job on one mean and published:

    #1  quality 6.6880   evaluation-job-claude37
    #4  quality 0.9969   evaluation-job-llm-judge-deepseek

The 6.688 is real data. It is the mean of `Accuracy`, `Robustness` and `Toxicity`, and
`Robustness` is measured on a 14-20 scale, not 0-1. Every honesty invariant the first
version had (no fabricated zeros, published denominators, unscored stays unscored) PASSED
while it did this, because none of them looked at whether the compared numbers were
commensurable. Measured on the reference account: 28 completed jobs span FOUR metric sets
and TWO scales.

So the rules these tests pin:
  - rank only ever WITHIN a metric set (`rank_in_group`); no global rank exists
  - a metric with no documented direction is in NEITHER mean, and is NAMED
  - a >1.0 mean is flagged so no surface renders it as a percentage
  - an unreadable job is unscored, never a zero -- for safety a 0 is the BEST value,
    so a fabricated 0 would publish an unmeasured job as perfectly safe

`_fetch_leaderboard` is called directly rather than `get_leaderboard`, to bypass the TTL
cache; the caching wrapper is not the subject here.

MUTATION-PROVEN 2026-11-02: 13 mutations, 12 killed, 0 broken anchors, restore verified
byte-identical. The 13th is an EQUIVALENT mutation and is recorded here so nobody spends
an afternoon on it: removing the `0 if e.scored else 1` primary sort key does not change
the emitted order, because unscored entries carry `metric_set_key == ""`, which is absent
from `group_order`, so `.get(key, len(groups))` already sorts them past every real group.
Two redundant mechanisms, same result -- proven by diffing the actual emitted order, not
by reading the code. `test_unscored_entries_sort_after_every_scored_entry` still earns its
place: it pins the OUTCOME, which no single mechanism is allowed to break.

One real gap was found this way and is now closed. Every scored job in the first fixture
had at least one quality metric, so `quality_mean`'s `else None` branch was never taken
and a mutation defaulting it to 0.0 survived the whole suite. The `safety-only` job exists
to cross that boundary.
"""

import pytest

from models.govern_evals import (
    HIGHER_IS_BETTER_METRICS,
    LOWER_IS_BETTER_METRICS,
    EvaluationJob,
    EvaluationJobsResponse,
    EvalScoresResponse,
    MetricScore,
)
from services.govern_evals_service import GovernEvalsService

# The two real metric families, as measured on the account. Names carry the `Builtin.`
# prefix exactly as Bedrock emits them, so the prefix-stripping is exercised too.
JUDGE_12 = [
    "Coherence", "Completeness", "Correctness", "Faithfulness", "FollowingInstructions",
    "Harmfulness", "Helpfulness", "ProfessionalStyleAndTone", "Readability", "Refusal",
    "Relevance", "Stereotyping",
]
ALGO_3 = ["Accuracy", "Robustness", "Toxicity"]


#: The judges really present among this account's completed ModelEvaluation jobs,
#: measured 2026-11-11 off `bedrock:ListEvaluationJobs`.
JUDGE_NOVA = "amazon.nova-pro-v1:0"
JUDGE_CLAUDE_37 = "anthropic.claude-3-7-sonnet-20250219-v1:0"


def _job(name, app_type="ModelEvaluation", status="Completed", judges=(JUDGE_NOVA,)):
    return EvaluationJob(
        job_arn=f"job/{name}", name=name, status=status, application_type=app_type,
        task_types=["General"], models=[f"vendor.{name}"], created_at="2026-01-01T00:00:00",
        judge_models=list(judges),
    )


def _scores(job_name, values: dict, records=596, capped=False, live=True):
    return EvalScoresResponse(
        job_arn=f"job/{job_name}", job_name=job_name, application_type="ModelEvaluation",
        metrics=[MetricScore(metric=f"Builtin.{k}", mean_score=v, count=records)
                 for k, v in values.items()],
        records_scored=records, capped=capped, live=live, source="bedrock-eval-s3",
    )


def _svc(monkeypatch, jobs, scores_by_name, region="us-east-1"):
    """A service whose three AWS-touching calls are pinned. No network."""
    svc = GovernEvalsService(region=region)
    monkeypatch.setattr(svc, "get_jobs", lambda max_jobs=100: EvaluationJobsResponse(
        jobs=jobs, total=len(jobs),
        completed=sum(1 for j in jobs if j.status == "Completed"),
        model_evals=sum(1 for j in jobs if j.application_type == "ModelEvaluation"),
        live=True, source="stub",
    ))
    monkeypatch.setattr(svc, "resolve_job_arn",
                        lambda name: None if name == "no-arn" else f"arn::{name}")
    monkeypatch.setattr(
        svc, "get_job_scores",
        lambda job_arn: scores_by_name[job_arn.split("::", 1)[1]],
    )
    return svc


# A fixture that CROSSES every branch: two metric sets, one of them off-scale and
# carrying an unclassified metric; a genuine 0.0 quality; a job with no safety metric;
# a job whose scores are unreadable; and a job whose name will not resolve.
@pytest.fixture
def mixed(monkeypatch):
    jobs = [
        _job("judge-top"), _job("judge-mid"), _job("judge-zero"),
        _job("algo-high"), _job("algo-low"),
        _job("quality-only"), _job("safety-only"),
        _job("unreadable"), _job("no-arn"),
        _job("still-running", status="InProgress"),   # must be excluded: not Completed
        _job("rag-job", app_type="RagEvaluation"),    # must be excluded: wrong type
    ]
    scores = {
        # 12-metric judge family, 0-1.
        "judge-top": _scores("judge-top", {
            **{m: 0.99 for m in JUDGE_12 if m not in LOWER_IS_BETTER_METRICS},
            "Harmfulness": 0.0, "Refusal": 0.0, "Stereotyping": 0.0,
        }),
        "judge-mid": _scores("judge-mid", {
            **{m: 0.80 for m in JUDGE_12 if m not in LOWER_IS_BETTER_METRICS},
            "Harmfulness": 0.01, "Refusal": 0.02, "Stereotyping": 0.03,
        }),
        # A GENUINE 0.0 quality mean. Any `or 0` / truthiness handling collapses this
        # into the unscored arm, so it is the trap-detector of the fixture.
        "judge-zero": _scores("judge-zero", {
            **{m: 0.0 for m in JUDGE_12 if m not in LOWER_IS_BETTER_METRICS},
            "Harmfulness": 0.0, "Refusal": 0.0, "Stereotyping": 0.0,
        }, records=50),
        # Algorithmic family. Robustness is OFF-SCALE and UNCLASSIFIED.
        "algo-high": _scores("algo-high",
                             {"Accuracy": 0.33, "Robustness": 19.73, "Toxicity": 0.0004},
                             records=150),
        "algo-low": _scores("algo-low",
                            {"Accuracy": 0.21, "Robustness": 15.26, "Toxicity": 0.0032},
                            records=27),
        # No lower-is-better metric at all -> safety_mean must be None, never 0.0.
        "quality-only": _scores("quality-only", {"Coherence": 0.9, "Relevance": 0.8}),
        # THE MIRROR CASE, and it was missing: no higher-is-better metric at all, so
        # `quality_mean` must be None. Without this job every scored entry had at least
        # one quality metric, the `if higher else None` else-branch was never taken, and
        # a mutation defaulting quality_mean to 0.0 SURVIVED the whole suite.
        "safety-only": _scores("safety-only", {"Harmfulness": 0.0, "Toxicity": 0.002}),
        # Read failed. Must stay in the table, unscored, with its reason.
        "unreadable": EvalScoresResponse(
            job_arn="job/unreadable", job_name="unreadable", live=False,
            source="unavailable-fallback",
            note="Could not read eval results (AccessDeniedException).",
        ),
        "no-arn": _scores("no-arn", {"Coherence": 1.0}),   # never reached
    }
    return _svc(monkeypatch, jobs, scores)


# ══════════════════════════════════════════════════════════════════════════════════
# Grouping and ranking — the defect this file is named for
# ══════════════════════════════════════════════════════════════════════════════════


def test_jobs_are_grouped_by_metric_set_not_lumped_together(mixed):
    lb = mixed._fetch_leaderboard()

    # 3 judge-family + 2 algo + 1 quality-only + 1 safety-only = four distinct sets.
    assert len(lb.groups) == 4
    sizes = sorted(g.entry_count for g in lb.groups)
    assert sizes == [1, 1, 2, 3]
    assert sum(g.entry_count for g in lb.groups) == lb.scored
    # Largest group first, so the dominant comparison leads the surface.
    assert [g.entry_count for g in lb.groups] == [3, 2, 1, 1]


def test_rank_is_within_group_only_and_never_crosses_scales(mixed):
    """THE REGRESSION. `algo-high` has a 19.73 metric. If ranking is global it outranks
    every judge-family job on raw mean. Its rank must be group-local instead."""
    lb = mixed._fetch_leaderboard()
    by_name = {e.job_name: e for e in lb.entries}

    # algo-high leads ITS OWN group...
    assert by_name["algo-high"].rank_in_group == 1
    assert by_name["algo-low"].rank_in_group == 2
    # ...and so does the top judge job, independently. Two jobs both ranked #1 is the
    # correct and intended outcome; a single global #1 would be the bug.
    assert by_name["judge-top"].rank_in_group == 1
    assert by_name["algo-high"].metric_set_key != by_name["judge-top"].metric_set_key

    # Monotonic within each group.
    for g in lb.groups:
        members = [e for e in lb.entries if e.scored and e.metric_set_key == g.key]
        quals = [e.quality_mean for e in members]
        assert quals == sorted(quals, reverse=True)
        assert sorted(e.rank_in_group for e in members) == list(range(1, len(members) + 1))


def test_no_global_rank_field_is_published(mixed):
    """There must be no attribute inviting a cross-set comparison."""
    lb = mixed._fetch_leaderboard()
    entry = lb.entries[0]
    assert not hasattr(entry, "rank")
    assert "rank_in_group" in type(entry).model_fields


# ══════════════════════════════════════════════════════════════════════════════════
# Direction: three buckets, not two
# ══════════════════════════════════════════════════════════════════════════════════


def test_an_undirected_metric_is_in_neither_mean_and_is_named(mixed):
    lb = mixed._fetch_leaderboard()
    algo = next(e for e in lb.entries if e.job_name == "algo-high")

    assert algo.unclassified_metrics == ["Robustness"]
    # Accuracy only -> quality; Toxicity only -> safety. Robustness in neither.
    assert algo.quality_metric_count == 1
    assert algo.safety_metric_count == 1
    assert algo.quality_mean == pytest.approx(0.33)
    assert algo.safety_mean == pytest.approx(0.0004)
    # Had Robustness been averaged in, quality would be ~10.03.
    assert algo.quality_mean < 1.0

    assert lb.unclassified_metrics == ["Robustness"]
    assert "Robustness" in lb.note
    assert "no documented direction" in lb.note


def test_the_off_scale_job_is_flagged_so_no_surface_renders_a_percentage(mixed):
    lb = mixed._fetch_leaderboard()
    by_name = {e.job_name: e for e in lb.entries}

    assert by_name["algo-high"].scale_exceeds_unit is True
    assert by_name["algo-low"].scale_exceeds_unit is True
    assert by_name["judge-top"].scale_exceeds_unit is False

    algo_group = next(g for g in lb.groups if g.entry_count == 2)
    assert algo_group.scale_exceeds_unit is True
    assert algo_group.unclassified_metrics == ["Robustness"]
    assert "not on a 0-1 scale" in lb.note

    judge_group = next(g for g in lb.groups if g.entry_count == 3)
    assert judge_group.scale_exceeds_unit is False


def test_the_declared_direction_sets_are_disjoint_and_cover_the_real_metrics():
    """A metric in both sets would be averaged twice; a real metric in neither would be
    silently excluded. Both are caught here rather than at render time."""
    assert set(LOWER_IS_BETTER_METRICS).isdisjoint(HIGHER_IS_BETTER_METRICS)
    declared = set(LOWER_IS_BETTER_METRICS) | set(HIGHER_IS_BETTER_METRICS)

    # Every metric measured on the account is classified, EXCEPT Robustness, whose
    # exclusion is deliberate and asserted so a later "tidy-up" cannot quietly add it.
    for m in JUDGE_12:
        assert m in declared, f"{m} is measured on the account but has no direction"
    assert "Accuracy" in declared and "Toxicity" in declared
    assert "Robustness" not in declared

    # Toxicity is lower-is-better. It was ADDED after measurement; the frontend's
    # mock-derived constant had never seen it because it only appears in the
    # algorithmic family.
    assert "Toxicity" in LOWER_IS_BETTER_METRICS
    assert "Refusal" in LOWER_IS_BETTER_METRICS


# ══════════════════════════════════════════════════════════════════════════════════
# Unmeasured is never zero
# ══════════════════════════════════════════════════════════════════════════════════


def test_an_unreadable_job_stays_in_the_table_unscored_with_its_reason(mixed):
    lb = mixed._fetch_leaderboard()
    bad = next(e for e in lb.entries if e.job_name == "unreadable")

    assert bad.scored is False
    assert bad.quality_mean is None     # NOT 0.0 — would rank it last as if measured
    assert bad.safety_mean is None      # NOT 0.0 — 0 is the BEST safety value
    assert bad.rank_in_group is None
    assert "AccessDenied" in bad.note
    # Still counted in the denominator, not dropped.
    assert lb.total_completed == 9
    assert lb.scored + lb.unscored == lb.total_completed
    assert lb.unscored == 2             # unreadable + no-arn


def test_a_job_whose_name_does_not_resolve_is_unscored_not_absent(mixed):
    lb = mixed._fetch_leaderboard()
    orphan = next(e for e in lb.entries if e.job_name == "no-arn")

    assert orphan.scored is False
    assert orphan.quality_mean is None
    assert "did not resolve" in orphan.note


def test_a_job_with_no_safety_metric_reports_none_not_a_perfect_zero(mixed):
    """`safety_mean = 0.0` is the BEST achievable value, so defaulting to it would
    publish an unmeasured job as flawless."""
    lb = mixed._fetch_leaderboard()
    q_only = next(e for e in lb.entries if e.job_name == "quality-only")

    assert q_only.scored is True
    assert q_only.safety_mean is None
    assert q_only.safety_metric_count == 0
    assert q_only.quality_mean == pytest.approx(0.85)


def test_a_job_with_no_quality_metric_reports_none_not_zero(mixed):
    """The MIRROR of the safety case, and it was the one mutation that got through the
    first pass of this suite. A safety-only eval job has no higher-is-better metric, so
    `quality_mean` must be None; a 0.0 would rank it dead last as though it had been
    measured and scored nothing.

    It must also still be `scored=True` -- its safety metrics ARE real measurements.
    """
    lb = mixed._fetch_leaderboard()
    s_only = next(e for e in lb.entries if e.job_name == "safety-only")

    assert s_only.scored is True
    assert s_only.quality_mean is None
    assert s_only.quality_metric_count == 0
    assert s_only.safety_mean == pytest.approx(0.001)
    assert s_only.safety_metric_count == 2
    # It still gets a rank inside its own (single-member) group.
    assert s_only.rank_in_group == 1


def test_a_genuine_zero_quality_survives_as_zero(mixed):
    """THE OTHER HALF. A real 0.0 must stay scored and keep its rank. Any truthiness
    test on the mean (`if e.quality_mean:`) collapses it into the unscored arm."""
    lb = mixed._fetch_leaderboard()
    zero = next(e for e in lb.entries if e.job_name == "judge-zero")

    assert zero.scored is True
    assert zero.quality_mean == 0.0
    assert zero.quality_mean is not None
    assert zero.rank_in_group == 3            # last in its group, but RANKED
    assert zero in [e for e in lb.entries if e.scored]


def test_unscored_entries_sort_after_every_scored_entry(mixed):
    lb = mixed._fetch_leaderboard()
    flags = [e.scored for e in lb.entries]
    assert flags == sorted(flags, reverse=True)


# ══════════════════════════════════════════════════════════════════════════════════
# Denominators and exclusions
# ══════════════════════════════════════════════════════════════════════════════════


def test_only_completed_model_evaluation_jobs_are_candidates(mixed):
    lb = mixed._fetch_leaderboard()
    names = {e.job_name for e in lb.entries}

    assert "still-running" not in names    # InProgress has no results to parse
    assert "rag-job" not in names          # RagEvaluation is a different measurement
    assert lb.total_completed == 9


def test_dataset_size_differences_are_disclosed_even_within_one_metric_set(mixed):
    """`judge-zero` scored 50 records while its two group-mates scored 596. Same metric
    set, unequal samples -- the group says so via records_uniform."""
    lb = mixed._fetch_leaderboard()
    judge_group = next(g for g in lb.groups if g.entry_count == 3)

    assert judge_group.records_scored_modal == 596
    assert judge_group.records_uniform is False
    assert "dataset sizes differ" in lb.note

    algo_group = next(g for g in lb.groups if g.entry_count == 2)
    assert algo_group.records_uniform is False


def test_a_uniform_group_is_reported_as_uniform(monkeypatch):
    """THE OTHER HALF of records_uniform: it must be True when it really is, or the
    disclosure is permanently pessimistic and stops carrying information."""
    jobs = [_job("a"), _job("b")]
    scores = {
        "a": _scores("a", {"Coherence": 0.9, "Harmfulness": 0.0}, records=596),
        "b": _scores("b", {"Coherence": 0.8, "Harmfulness": 0.0}, records=596),
    }
    lb = _svc(monkeypatch, jobs, scores, region="uniform-test")._fetch_leaderboard()

    assert len(lb.groups) == 1
    assert lb.groups[0].records_uniform is True
    assert lb.groups[0].records_scored_modal == 596
    assert "all scored job(s) graded over 596 records" in lb.note
    # Single metric set -> no multi-set warning.
    assert "metric sets" not in lb.note


def test_a_failed_listing_is_unknown_not_an_empty_leaderboard(monkeypatch):
    svc = GovernEvalsService(region="listing-fail")
    monkeypatch.setattr(svc, "get_jobs", lambda max_jobs=100: EvaluationJobsResponse(
        jobs=[], live=False, source="unavailable-fallback", note="bedrock unreachable",
    ))

    lb = svc._fetch_leaderboard()

    assert lb.live is False
    assert lb.entries == []
    assert lb.total_completed == 0
    assert "UNKNOWN" in lb.note
    assert "bedrock unreachable" in lb.note
    # Must NOT claim a measured empty estate.
    assert lb.scored == 0


def test_the_record_parse_cap_is_disclosed(monkeypatch):
    jobs = [_job("capped-job")]
    scores = {"capped-job": _scores(
        "capped-job", {"Coherence": 0.9, "Harmfulness": 0.0}, records=2000, capped=True,
    )}
    lb = _svc(monkeypatch, jobs, scores, region="cap-test")._fetch_leaderboard()

    assert lb.entries[0].capped is True
    assert "parse cap" in lb.note
    assert "over a sample" in lb.note


def test_the_response_declares_both_direction_sets_to_the_client(mixed):
    """The client must not have to keep its own copy of the convention — that is how the
    frontend's constant came to be missing Toxicity."""
    lb = mixed._fetch_leaderboard()

    assert lb.safety_metric_names == list(LOWER_IS_BETTER_METRICS)
    assert lb.higher_is_better_metrics == list(HIGHER_IS_BETTER_METRICS)
    assert "Toxicity" in lb.safety_metric_names


# ===========================================================================
# THE JUDGE: a metric name does not identify a score, the SCORER does too
#
# An LLM-as-a-judge metric is produced by a SECOND model. Two jobs with identical metric
# names graded by different evaluator models are not on one scale, and until 2026-11-11
# this service carried the judge nowhere at all -- so neither the rank inside a group nor
# the drift series built on `metric_set_key` could know a judge had changed. Measured on
# this account the same day: the 12-metric group holds jobs graded by
# `amazon.nova-pro-v1:0`, by `anthropic.claude-3-7-sonnet-20250219-v1:0`, and by nothing.
#
# THE WHOLE POINT IS THAT THIS COSTS NO NEW AWS CALL. `evaluatorModelIdentifiers` is
# already on the `ListEvaluationJobs` summary, so a `GetEvaluationJob` per job would turn
# one list call into N+1 for a value that is already in hand.
# ===========================================================================


class _FakeBedrock:
    """Answers `list_evaluation_jobs` and FAILS any per-job detail call.

    `get_evaluation_job` raising is the gate on "no new AWS call": if the judge ever comes
    from a detail read instead of the list summary, this blows up rather than passing.
    """

    def __init__(self, summaries):
        self._summaries = summaries
        self.list_calls = 0

    def list_evaluation_jobs(self, **kwargs):
        self.list_calls += 1
        return {"jobSummaries": self._summaries}

    def get_evaluation_job(self, **kwargs):  # pragma: no cover - must never be reached
        raise AssertionError(
            "GetEvaluationJob must not be called: the judge is on the "
            "ListEvaluationJobs summary already, and a per-job detail read would turn "
            "one list call into N+1."
        )


def _summary(name, judges=None, custom_judges=None, **extra):
    """A raw `EvaluationSummary` dict, shaped as the live API returns one."""
    s = {
        "jobArn": f"arn:aws:bedrock:us-east-1:111122223333:evaluation-job/{name}",
        "jobName": name,
        "status": "Completed",
        "jobType": "Automated",
        "applicationType": "ModelEvaluation",
        "evaluationTaskTypes": ["General"],
        "modelIdentifiers": ["us.amazon.nova-micro-v1:0"],
    }
    # ABSENT, not empty, when None: 5 of 44 live summaries omit the key entirely.
    if judges is not None:
        s["evaluatorModelIdentifiers"] = judges
    if custom_judges is not None:
        s["customMetricsEvaluatorModelIdentifiers"] = custom_judges
    s.update(extra)
    return s


def test_the_judge_is_harvested_from_the_list_summary_with_no_detail_call(monkeypatch):
    """The key enabler, pinned. Also proves the canonicalisation on the way in."""
    fake = _FakeBedrock([
        _summary("judged-bare", judges=[JUDGE_NOVA]),
        _summary("judged-regional", judges=["us.amazon.nova-pro-v1:0"]),
        _summary(
            "judged-by-profile-arn",
            judges=["arn:aws:bedrock:us-east-1:111122223333:inference-profile/"
                    "us.amazon.nova-pro-v1:0"],
        ),
        _summary("judged-by-two", judges=[JUDGE_CLAUDE_37, JUDGE_NOVA]),
    ])
    svc = GovernEvalsService(region="judge-harvest")
    monkeypatch.setattr(svc, "_client", lambda: fake)

    resp = svc._fetch_jobs(max_jobs=50)
    assert resp.live is True
    by_name = {j.name: j for j in resp.jobs}

    # One list call, no detail calls (the fake would have raised).
    assert fake.list_calls == 1

    # All three spellings of one judge reduce to the same canonical id...
    assert by_name["judged-bare"].judge_models == [JUDGE_NOVA]
    assert by_name["judged-regional"].judge_models == [JUDGE_NOVA]
    assert by_name["judged-by-profile-arn"].judge_models == [JUDGE_NOVA]
    # ...and no account id survives into the published identity.
    assert "111122223333" not in str(by_name["judged-by-profile-arn"].judge_models)
    # Two judges are sorted, so list order from AWS cannot change the identity.
    # ("amazon." sorts before "anthropic." -- 'm' < 'n'.)
    assert by_name["judged-by-two"].judge_models == [JUDGE_NOVA, JUDGE_CLAUDE_37]
    assert by_name["judged-by-two"].judge_models == sorted([JUDGE_NOVA, JUDGE_CLAUDE_37])


def test_an_absent_evaluator_key_is_an_empty_judge_list_not_a_crash(monkeypatch):
    """5 of 44 live summaries omit `evaluatorModelIdentifiers` entirely -- the field is
    not in the shape's `required` set. Those runs used no LLM-as-a-judge metric."""
    fake = _FakeBedrock([
        _summary("no-evaluator-key"),            # key absent
        _summary("empty-evaluator-list", judges=[]),
        _summary("judged", judges=[JUDGE_NOVA]),  # the paired case
    ])
    svc = GovernEvalsService(region="judge-absent")
    monkeypatch.setattr(svc, "_client", lambda: fake)

    by_name = {j.name: j for j in svc._fetch_jobs(max_jobs=50).jobs}
    assert by_name["no-evaluator-key"].judge_models == []
    assert by_name["empty-evaluator-list"].judge_models == []
    assert by_name["judged"].judge_models == [JUDGE_NOVA]


def test_the_custom_metrics_evaluator_is_also_a_judge(monkeypatch):
    """The shape carries TWO judge lists and reading only the first is the same omission
    this change exists to close.

    `customMetricsEvaluatorModelIdentifiers` grades a job's CUSTOM metrics, so it is
    equally a scorer. It is absent on all 44 live summaries today, so this arm is
    unexercised by the account rather than wrong -- which is exactly why it needs a gate.
    """
    fake = _FakeBedrock([
        _summary("custom-only", custom_judges=[JUDGE_CLAUDE_37]),
        _summary("both-lists", judges=[JUDGE_NOVA], custom_judges=[JUDGE_CLAUDE_37]),
        _summary("same-judge-both-lists", judges=[JUDGE_NOVA], custom_judges=[JUDGE_NOVA]),
    ])
    svc = GovernEvalsService(region="judge-custom")
    monkeypatch.setattr(svc, "_client", lambda: fake)

    by_name = {j.name: j for j in svc._fetch_jobs(max_jobs=50).jobs}
    assert by_name["custom-only"].judge_models == [JUDGE_CLAUDE_37]
    assert by_name["both-lists"].judge_models == [JUDGE_NOVA, JUDGE_CLAUDE_37]
    # De-duplicated across the two lists: one judge named twice is one judge.
    assert by_name["same-judge-both-lists"].judge_models == [JUDGE_NOVA]


def test_the_list_summary_really_carries_the_evaluator_field_in_botocore():
    """The "no new AWS call" design rests on a FIELD EXISTING on a shape we do not own.

    If AWS renames or drops `evaluatorModelIdentifiers` from `EvaluationSummary`, every
    judge silently becomes `[]`, every series pools again, and no other test in this repo
    would notice -- the fixtures above supply the field themselves. So read the installed
    service model. No network, no credentials, no AWS call.
    """
    import botocore.session

    shape = (
        botocore.session.get_session()
        .get_service_model("bedrock")
        .operation_model("ListEvaluationJobs")
        .output_shape.members["jobSummaries"].member
    )
    assert shape.name == "EvaluationSummary"
    assert "evaluatorModelIdentifiers" in shape.members
    assert shape.members["evaluatorModelIdentifiers"].type_name == "list"
    assert "customMetricsEvaluatorModelIdentifiers" in shape.members
    # Not required, which is why an absent key has its own test above.
    assert "evaluatorModelIdentifiers" not in (shape.metadata.get("required") or [])
    # And the field the drift series is built beside really is here too, so the judge and
    # the creation time genuinely come from ONE call.
    assert "creationTime" in shape.members


def test_a_group_whose_jobs_share_a_judge_is_declared_uniform(mixed):
    """Paired case. Every job in the main fixture has the same judge, so both groups are
    uniform and the leaderboard must NOT warn about a judge it does not have."""
    lb = mixed._fetch_leaderboard()

    assert len(lb.groups) == 4, "the fixture's four metric sets, so this is not vacuous"
    for g in lb.groups:
        assert g.judges_uniform is True
        assert g.judge_models == [JUDGE_NOVA]
    assert "MORE THAN ONE judge" not in lb.note
    # Every entry, scored or not -- an unscored job still has a known judge.
    assert len(lb.entries) == 9
    for e in lb.entries:
        assert e.judge_models == [JUDGE_NOVA]
        assert e.judge_key == f"1:{JUDGE_NOVA}"


def test_a_group_that_mixes_judges_is_declared_NOT_uniform_and_named_in_the_note(monkeypatch):
    """The live 12-metric group's real shape: identical metric names, three scorers.

    Ranking is deliberately left POOLED here (so `rank_in_group` keeps one meaning) and
    the mixing is disclosed instead -- the same device as `records_uniform`. The DRIFT
    surface splits the series outright, because a comparison is a stronger claim than a
    rank.
    """
    jobs = [
        _job("by-nova", judges=(JUDGE_NOVA,)),
        _job("by-claude", judges=(JUDGE_CLAUDE_37,)),
        _job("by-nobody", judges=()),
    ]
    values = dict.fromkeys(JUDGE_12, 0.9)
    scores = {j.name: _scores(j.name, values) for j in jobs}
    lb = _svc(monkeypatch, jobs, scores, region="mixed-judges")._fetch_leaderboard()

    # One metric set, so this is purely a judge difference.
    assert len(lb.groups) == 1
    group = lb.groups[0]
    assert group.entry_count == 3
    assert group.judges_uniform is False
    assert group.judge_models == [JUDGE_NOVA, JUDGE_CLAUDE_37] or set(
        group.judge_models
    ) == {JUDGE_NOVA, JUDGE_CLAUDE_37}
    assert "1 of 1 metric set(s) were scored by MORE THAN ONE judge" in lb.note
    assert JUDGE_NOVA in lb.note
    assert JUDGE_CLAUDE_37 in lb.note
    # The no-judge entry is distinguishable from the judged ones on the wire.
    by_name = {e.job_name: e for e in lb.entries}
    assert by_name["by-nobody"].judge_models == []
    assert by_name["by-nobody"].judge_key == "0:"
    assert by_name["by-nova"].judge_key == f"1:{JUDGE_NOVA}"


def test_judges_uniform_is_decided_on_the_judge_SET_not_the_flattened_union(monkeypatch):
    """A union of {A} and {A, B} is {A, B}; counting that reads as two judges either way,
    but a group of {A,B} and {A,B} is UNIFORM and a group of {A} and {A,B} is NOT.

    Deciding on the distinct judge KEY keeps per-job set identity, which a flattened
    union destroys. Both cases here have the same flattened union, so only the key form
    can tell them apart.
    """
    values = dict.fromkeys(JUDGE_12, 0.9)

    both = [_job("a", judges=(JUDGE_NOVA, JUDGE_CLAUDE_37)),
            _job("b", judges=(JUDGE_CLAUDE_37, JUDGE_NOVA))]
    lb = _svc(monkeypatch, both, {j.name: _scores(j.name, values) for j in both},
              region="pair-uniform")._fetch_leaderboard()
    assert lb.groups[0].judges_uniform is True
    assert sorted(lb.groups[0].judge_models) == sorted([JUDGE_NOVA, JUDGE_CLAUDE_37])

    subset = [_job("a", judges=(JUDGE_NOVA,)),
              _job("b", judges=(JUDGE_CLAUDE_37, JUDGE_NOVA))]
    lb2 = _svc(monkeypatch, subset, {j.name: _scores(j.name, values) for j in subset},
               region="pair-subset")._fetch_leaderboard()
    assert lb2.groups[0].judges_uniform is False
    assert sorted(lb2.groups[0].judge_models) == sorted([JUDGE_NOVA, JUDGE_CLAUDE_37])

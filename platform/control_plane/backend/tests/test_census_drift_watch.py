"""THE DRIFT WATCH MUST NOT TURN A FAILED READ INTO A FINDING.

WHY THIS EXISTS. `scripts/census_drift.py` was promoted from gitignored scratch into tracked
`backend/scripts/` with **no tests at all**, and its two most important properties were
enforced by nothing:

  * a store that could not be READ must not be reported as having dropped to zero, and
  * a drift watch that cannot FAIRE is worse than no watch, because its silence reads as health.

The second is not hypothetical here. The promoted script shipped with `parents[3]` where
`parents[4]` was meant, so it wrote a SECOND baseline, reported "no baseline existed", and
would have compared against itself forever - reporting no drift permanently. That bug produced
no error, no exception and no red test. Only running it and reading the output caught it.

WHAT IS AND IS NOT COVERED, stated so this is not oversold. `diff_census` is pure and is
covered thoroughly. `measure()` talks to five AWS services and is NOT covered - it is exercised
by running the script against the live account, which is how its pagination and its
unreadable-store handling were observed. A unit test here would only prove I can write a fake
DynamoDB, which is the thing CLAUDE.md records as having patched a GUESSED accessor name and
written 251 rows to a live table.
"""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path

import pytest

# IMPORTED BY PATH, because `scripts/` is not a package and adding an `__init__.py` to it would
# change how nine existing operational scripts resolve their own imports. The spec machinery is
# the documented way to load a module from a file.
_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "census_drift.py"
_spec = importlib.util.spec_from_file_location("census_drift", _SCRIPT)
assert _spec and _spec.loader, f"could not load {_SCRIPT}"
census_drift = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(census_drift)

diff_census = census_drift.diff_census
MEANING = census_drift.MEANING


def _census(**over):
    """A readable census with every metric present, so a test changes exactly one thing."""
    base = {
        "use_cases": 14,
        "probe_rows": 0,
        "lifecycle_records": 24,
        "use_cases_with_stage": 14,
        "deployments": 63,
        "deployments_anchored": 0,
        "business_cases": 4,
        "business_cases_anchored": 4,
        "runtimes": 55,
        "runtimes_tagged": 7,
        "runtime_tag_read_errors": 0,
        "uc_table_overlap": 0,
        "stage_distribution": {"Ideation": 14},
    }
    base.update(over)
    return base


# ═════════════════ the watch is silent when nothing moved ═════════════════


def test_an_identical_census_reports_no_drift_at_all():
    """THE BASELINE PROPERTY. A watch that reports drift when nothing changed is noise, and
    noise is how the real signal stops being read."""
    d, u, s = diff_census(_census(), _census())
    assert d == []
    assert u == []
    assert s == []


# ═════════════════ RULE 1: a failed read is not a zero ═════════════════


@pytest.mark.parametrize("metric", sorted(MEANING))
def test_an_unreadable_metric_is_never_reported_as_a_delta(metric: str):
    """THE LOAD-BEARING TEST IN THIS FILE, and it is parametrised over EVERY metric rather
    than a sample - so a metric added later cannot quietly opt out of the rule.

    `None` means the store did not answer. Diffing it against a baseline of 63 would publish
    "deployments_anchored 63 -> 0", which is a catastrophic-looking finding manufactured out of
    one transient AWS error, and it is indistinguishable from a real one.
    """
    cur = _census(**{metric: None})
    deltas, unreadable, _ = diff_census(_census(), cur)
    assert metric in unreadable, f"{metric} read as None was not reported as unreadable"
    assert all(k != metric for k, _b, _c in deltas), (
        f"{metric} was unreadable and still appeared as a DELTA - one AWS error now reads as "
        f"a governance finding"
    )


def test_an_unreadable_metric_does_not_suppress_the_others():
    """One store failing must not blind the watch to the rest.

    A simpler implementation that bailed on the first `None` would go quiet for every metric
    whenever any single store was down - which is the silence-reads-as-health failure.
    """
    cur = _census(deployments=None, runtimes_tagged=9)
    deltas, unreadable, _ = diff_census(_census(), cur)
    assert unreadable == ["deployments"]
    assert ("runtimes_tagged", 7, 9) in deltas


# ═════════════════ RULE 2: unreadable -> readable is information ═════════════════


def test_a_baseline_that_was_unreadable_is_a_delta_once_it_can_be_read():
    """The transition from "we could not see this" to "we can" is worth reporting.

    Silently accepting it would mean the first successful read after an outage establishes a
    new normal with no record that the old one was never measured.
    """
    base = _census(deployments_anchored=None)
    deltas, unreadable, _ = diff_census(base, _census(deployments_anchored=0))
    assert ("deployments_anchored", "unreadable", 0) in deltas
    assert unreadable == []


def test_unreadable_on_BOTH_sides_is_unreadable_and_not_a_delta():
    """Still broken is not news. It belongs in `unreadable`, not in the drift list."""
    base = _census(runtimes=None)
    deltas, unreadable, _ = diff_census(base, _census(runtimes=None))
    assert unreadable == ["runtimes"]
    assert deltas == []


# ═════════════════ RULE 3: the stage distribution is diffed PER STAGE ═════════════════


def test_two_use_cases_moving_in_opposite_directions_is_reported_as_two_moves():
    """A WHOLE-DICT COMPARISON CANNOT SEE THIS, which is the reason for the per-stage diff.

    The dict changes shape while keeping the same total, so `base != cur` would report
    "stage_distribution changed" and say nothing about what moved - and the total staying at 14
    is exactly what makes a reader assume nothing did.
    """
    base = _census(stage_distribution={"Ideation": 14, "Submitted": 0})
    cur = _census(stage_distribution={"Ideation": 13, "Submitted": 1})
    _d, _u, moves = diff_census(base, cur)
    assert ("Ideation", 14, 13) in moves
    assert ("Submitted", 0, 1) in moves


def test_a_stage_appearing_for_the_first_time_counts_as_a_move_from_zero():
    """An absent key is 0 on both sides, so a brand-new stage is a move and not a KeyError."""
    base = _census(stage_distribution={"Ideation": 14})
    cur = _census(stage_distribution={"Ideation": 14, "Deployed": 1})
    _d, _u, moves = diff_census(base, cur)
    assert ("Deployed", 0, 1) in moves


def test_a_stage_emptying_completely_is_a_move_and_not_a_disappearance():
    base = _census(stage_distribution={"Ideation": 14, "Deployed": 1})
    cur = _census(stage_distribution={"Ideation": 15})
    _d, _u, moves = diff_census(base, cur)
    assert ("Deployed", 1, 0) in moves


def test_an_unreadable_stage_distribution_produces_no_moves_rather_than_a_crash():
    """`measure()` sets it to None when the operations table cannot be read."""
    _d, _u, moves = diff_census(_census(stage_distribution=None), _census())
    assert moves == []
    _d2, _u2, moves2 = diff_census(_census(), _census(stage_distribution=None))
    assert moves2 == []


# ═════════════════ the probe-row alarm ═════════════════


def test_a_probe_row_appearing_is_a_delta_because_it_means_a_probe_failed_to_revert():
    """`probe_rows` is in MEANING precisely so it is watched.

    Between probe runs it must be 0. A non-zero value means the E2E probe did not clean up and
    a synthetic row is sitting in the estate, where it would be counted into somebody's figure.
    """
    deltas, _u, _s = diff_census(_census(), _census(probe_rows=1))
    assert ("probe_rows", 0, 1) in deltas


def test_probe_rows_is_actually_one_of_the_watched_metrics():
    """Guards the test above from passing vacuously if the key were ever dropped from MEANING -
    `diff_census` only ever iterates MEANING, so a removed key is silently unwatched."""
    assert "probe_rows" in MEANING
    assert "deployments_anchored" in MEANING
    assert "business_cases_anchored" in MEANING
    assert "runtime_tag_read_errors" in MEANING


# ═════════════════ a BLIND tick must not read like a healthy one ═════════════════


def test_a_tick_that_read_NOTHING_is_blind_and_exits_non_zero():
    """FOUND BY RUNNING THE WATCH UNDER AN EXPIRED CREDENTIAL, not by reading it.

    Every metric came back unreadable and the first version printed "NO DRIFT. Every readable
    metric matches the baseline." - literally true, because the set of readable metrics was
    EMPTY, and completely misleading. A scheduler would have logged a clean tick forever while
    measuring nothing, which is the silence-reads-as-health failure the whole watch exists to
    avoid, committed inside the watch.

    The non-zero exit is the load-bearing part: a cron or pipeline step must FAIL, because a
    human reading logs will not notice the absence of numbers.
    """
    verdict, code, msg = census_drift.classify_quiet_tick(12, 12)
    assert verdict == "blind"
    assert code == 2, "a blind tick exited 0, so a scheduler sees a healthy run"
    assert "NOT 'no drift'" in msg
    assert "nothing was measured" in msg


def test_a_partially_blind_tick_states_what_the_no_drift_claim_does_NOT_cover():
    """Exit 0 is right - some metrics genuinely were checked - but the message must not imply
    the whole census was."""
    verdict, code, msg = census_drift.classify_quiet_tick(3, 12)
    assert verdict == "partial"
    assert code == 0
    assert "9 metric" in msg, msg
    assert "UNREADABLE" in msg
    assert "not covered" in msg


def test_only_a_fully_read_tick_earns_an_unqualified_no_drift():
    verdict, code, msg = census_drift.classify_quiet_tick(0, 12)
    assert verdict == "clean"
    assert code == 0
    assert "All 12 metrics read" in msg
    # And it must NOT carry the hedging language of the partial case, or the three outcomes
    # become indistinguishable again in the only place a human actually looks.
    assert "UNREADABLE" not in msg
    assert "not covered" not in msg


def test_the_three_verdicts_are_mutually_exclusive_across_the_whole_range():
    """An accounting identity over every possible unreadable count, so no input falls through
    to an unintended verdict."""
    seen = {}
    for n in range(0, 13):
        v, c, _m = census_drift.classify_quiet_tick(n, 12)
        seen.setdefault(v, []).append(n)
        assert (c == 2) == (v == "blind"), f"n={n}: exit code and verdict disagree"
    assert seen["clean"] == [0]
    assert seen["partial"] == list(range(1, 12))
    assert seen["blind"] == [12]


# ═════════════════ importing a loop script must have NO side effects ═════════════════


def test_importing_this_module_does_not_mutate_the_process_environment():
    """FOUND BY AN UNRELATED TEST FAILING IN THE FULL SUITE, 2026-11-30.

    `scripts/census_drift.py` did `os.environ.setdefault("AWS_PROFILE", "ava-demo")` at MODULE
    SCOPE. This file imports it by executing it (`scripts/` is not a package), so that write
    landed in the pytest process and OUTLIVED this file -
    `test_govern_model_enforcement_plan.py::test_enforced_and_attached_are_literal_false_not_
    computed` then failed in the full suite while passing in isolation. Bisected by running
    each newly added test file immediately before it.

    It is the same defect I had fixed in `e2e_lifecycle_probe.py` one iteration earlier (AWS
    called at import time) and left standing here. A module that mutates global state on
    import is not importable - and "importable" is a property a test needs even when a human
    only ever runs the thing as a script.

    ASSERTED BY RE-IMPORTING IN A CLEAN ENV rather than by grepping for `os.environ`, because
    the grep form passes for any write that uses a different spelling.
    """
    import importlib.util

    saved = os.environ.pop("AWS_PROFILE", None)
    try:
        assert "AWS_PROFILE" not in os.environ
        spec = importlib.util.spec_from_file_location("census_drift_reimport", _SCRIPT)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        assert "AWS_PROFILE" not in os.environ, (
            "importing the census watch set AWS_PROFILE in the process - every test that runs "
            "after it now resolves credentials differently"
        )
        # The default must still be REACHABLE, or the fix just deleted the behaviour.
        assert mod.DEFAULT_PROFILE == "ava-demo"
    finally:
        if saved is not None:
            os.environ["AWS_PROFILE"] = saved


def test_the_script_writes_no_env_at_module_scope_at_all():
    """A second, cheaper check over the source, scoped to module level.

    Complements the behavioural test above: that one catches a write to `AWS_PROFILE`
    specifically, this one catches a write to ANY variable, which is the general property.
    Indentation is the test - an `os.environ[...] =` at column 0 runs on import; the same line
    inside a function does not.
    """
    src = _SCRIPT.read_text(encoding="utf-8")
    offenders = [
        line
        for line in src.splitlines()
        if line.startswith(("os.environ[", "os.environ.setdefault(", "os.environ.update("))
    ]
    assert offenders == [], f"module-scope env writes in a loop script: {offenders}"


def test_every_watched_metric_carries_a_stated_MEANING():
    """A number with no stated meaning gets skimmed. The dict IS the population `diff_census`
    iterates, so an empty or partial MEANING silently narrows the whole watch."""
    assert len(MEANING) >= 12
    for k, v in MEANING.items():
        assert isinstance(v, str) and len(v) > 15, f"{k} has no useful meaning string"

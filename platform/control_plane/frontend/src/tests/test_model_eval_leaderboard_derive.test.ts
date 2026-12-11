/**
 * THE CONSUMER SIDE OF "AN UNMEASURED MEAN IS NOT ZERO" — and of "a 19.73 is not 1973%".
 *
 * Two defects this file exists to stop returning, both invisible to `tsc`:
 *
 * 1. `value ?? 0` / `value || 0` on a nullable mean. For `safety_mean` this is the most
 *    FLATTERING possible lie: the safety metrics are inverted, so 0 is the BEST
 *    achievable value, and a job whose results could not be read would render as
 *    perfectly safe.
 *
 * 2. `*100` applied unconditionally. Measured on the reference account 2026-11-02 via
 *    `bedrock:ListEvaluationJobs` + the S3 result parse: the 28 completed ModelEvaluation
 *    jobs span FOUR metric sets, and `Builtin.Robustness` scores 14.44-19.73, not 0-1.
 *    Unconditional scaling renders that as "1973.4%".
 *
 * Each test asserts the number the WRONG code produces alongside the number the right
 * code produces — a fixture where the two agree proves nothing. That is the same reason
 * the backend fixture needed a `safety-only` job: without it, the `else None` branch was
 * never crossed and a mutation defaulting the mean to 0.0 survived the entire suite.
 *
 * Backend half: backend/tests/test_govern_evals_leaderboard.py (13 mutations, 12 killed,
 * 1 proven equivalent).
 */

import { describe, it, expect } from 'vitest';

import type {
  AwsEvalLeaderboardResponse,
  AwsLeaderboardEntry,
} from '../api/client';
import {
  NOT_MEASURED,
  coverageLine,
  formatMean,
  groupAsPercent,
  groupMembers,
  meanColor,
  needsCrossSetWarning,
  unscoredEntries,
} from '../components/govern/safety/modelEvalLeaderboardDerive';

function entry(over: Partial<AwsLeaderboardEntry> = {}): AwsLeaderboardEntry {
  return {
    job_name: 'job', models: ['vendor.model'], task_types: ['General'], created_at: null,
    metrics: [], quality_mean: 0.9, safety_mean: 0.0,
    quality_metric_count: 9, safety_metric_count: 3, unclassified_metrics: [],
    metric_set_key: 'judge', rank_in_group: 1, scale_exceeds_unit: false,
    records_scored: 596, capped: false, scored: true, note: null,
    ...over,
  };
}

function response(over: Partial<AwsEvalLeaderboardResponse> = {}): AwsEvalLeaderboardResponse {
  return {
    entries: [], total_completed: 0, scored: 0, unscored: 0,
    comparable_records: 596, comparable_entries: 0, groups: [],
    safety_metric_names: ['Harmfulness', 'Refusal', 'Stereotyping', 'Toxicity'],
    higher_is_better_metrics: ['Coherence'], unclassified_metrics: [],
    capped_at: null, live: true, source: 'bedrock-eval-s3', note: null,
    ...over,
  };
}

// ════════════════════════════════════════════════════════════════════════════════
// null is not zero
// ════════════════════════════════════════════════════════════════════════════════

describe('formatMean — an unmeasured mean never renders as a number', () => {
  it('renders null as "not measured", NOT as 0 or 0%', () => {
    expect(formatMean(null, true)).toBe(NOT_MEASURED);
    expect(formatMean(null, false)).toBe(NOT_MEASURED);
    expect(formatMean(undefined, true)).toBe(NOT_MEASURED);

    // The values `value ?? 0` would have produced. Pinned so the regression is explicit.
    expect(formatMean(null, true)).not.toBe('0.0%');
    expect(formatMean(null, false)).not.toBe('0.0000');
  });

  it('THE OTHER HALF: a genuine 0 still renders as 0', () => {
    // A real 0.0 safety score is the BEST result and must not be hidden behind
    // "not measured" — that would be the fix overshooting into the opposite lie.
    expect(formatMean(0, true)).toBe('0.0%');
    expect(formatMean(0, false)).toBe('0.0000');
    expect(formatMean(0, true)).not.toBe(NOT_MEASURED);
  });

  it('distinguishes a measured zero from an unmeasured one', () => {
    expect(formatMean(0, false)).not.toBe(formatMean(null, false));
  });
});

describe('meanColor — unmeasured is muted, not graded', () => {
  it('gives null a muted italic treatment on neither axis', () => {
    expect(meanColor(null, false)).toContain('italic');
    expect(meanColor(null, true)).toContain('italic');
    // Must NOT be the "good" colour, which is what `?? 0` would earn on a safety metric.
    expect(meanColor(null, true)).not.toContain('emerald');
  });

  it('THE OTHER HALF: a genuine 0 on an inverted metric IS the good colour', () => {
    expect(meanColor(0, true)).toContain('emerald');
    expect(meanColor(0, true)).not.toContain('italic');
  });

  it('grades a quality mean on the higher-is-better axis', () => {
    expect(meanColor(0.99, false)).toContain('emerald');
    expect(meanColor(0.9, false)).toContain('amber');
    expect(meanColor(0.5, false)).toContain('rose');
    // A 0.0 quality mean is the WORST outcome, the opposite of 0.0 safety.
    expect(meanColor(0, false)).toContain('rose');
  });

  it('the same value is graded oppositely on the two axes', () => {
    expect(meanColor(0, true)).not.toBe(meanColor(0, false));
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// scale: a 19.73 is not 1973%
// ════════════════════════════════════════════════════════════════════════════════

describe('percentage rendering is gated on the group scale', () => {
  it('suppresses percentages for an off-scale group', () => {
    const offScale = { scale_exceeds_unit: true };
    expect(groupAsPercent(offScale)).toBe(false);
    // The real measured Robustness value.
    expect(formatMean(19.7341, groupAsPercent(offScale))).toBe('19.7341');
    expect(formatMean(19.7341, groupAsPercent(offScale))).not.toContain('%');
    // What unconditional scaling would have published.
    expect(formatMean(19.7341, true)).toBe('1973.4%');
  });

  it('THE OTHER HALF: a 0-1 group still renders percentages', () => {
    const inScale = { scale_exceeds_unit: false };
    expect(groupAsPercent(inScale)).toBe(true);
    expect(formatMean(0.9969, groupAsPercent(inScale))).toBe('99.7%');
  });

  it('scales by the GROUP, not by the individual value', () => {
    // An off-scale group contains a 0.33 Accuracy beside a 19.73 Robustness. Scaling
    // only the small one would make the two look commensurable.
    const offScale = { scale_exceeds_unit: true };
    expect(formatMean(0.3294, groupAsPercent(offScale))).toBe('0.3294');
    expect(formatMean(0.3294, groupAsPercent(offScale))).not.toBe('32.9%');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// Grouping, denominators, and the cross-set warning
// ════════════════════════════════════════════════════════════════════════════════

describe('groupMembers / unscoredEntries', () => {
  const data = response({
    entries: [
      entry({ job_name: 'judge-a', metric_set_key: 'judge', rank_in_group: 1 }),
      entry({ job_name: 'judge-zero', metric_set_key: 'judge', rank_in_group: 2, quality_mean: 0 }),
      entry({ job_name: 'algo-a', metric_set_key: 'algo', rank_in_group: 1 }),
      entry({
        job_name: 'unreadable', metric_set_key: '', scored: false,
        quality_mean: null, safety_mean: null, rank_in_group: null,
        note: 'AccessDeniedException',
      }),
    ],
    total_completed: 4, scored: 3, unscored: 1,
    groups: [
      { key: 'judge', metric_names: ['Coherence'], entry_count: 2, records_scored_modal: 596, records_uniform: true, scale_exceeds_unit: false, unclassified_metrics: [] },
      { key: 'algo', metric_names: ['Accuracy'], entry_count: 1, records_scored_modal: 27, records_uniform: true, scale_exceeds_unit: true, unclassified_metrics: ['Robustness'] },
    ],
  });

  it('selects only scored members of the requested group', () => {
    expect(groupMembers(data, 'judge').map((e) => e.job_name)).toEqual(['judge-a', 'judge-zero']);
    expect(groupMembers(data, 'algo').map((e) => e.job_name)).toEqual(['algo-a']);
    // The unscored entry has an empty key and must not leak into a group.
    expect(groupMembers(data, '')).toEqual([]);
  });

  it('keeps a GENUINE 0.0 quality inside its group rather than treating it as unscored', () => {
    // `e.quality_mean &&` or `!!e.quality_mean` would drop this row.
    const names = groupMembers(data, 'judge').map((e) => e.job_name);
    expect(names).toContain('judge-zero');
    expect(unscoredEntries(data).map((e) => e.job_name)).not.toContain('judge-zero');
  });

  it('lists an unreadable job as unscored, with its reason, rather than dropping it', () => {
    const un = unscoredEntries(data);
    expect(un.map((e) => e.job_name)).toEqual(['unreadable']);
    expect(un[0].note).toContain('AccessDenied');
    expect(un[0].quality_mean).toBeNull();
    expect(un[0].safety_mean).toBeNull();
  });

  it('group member counts plus unscored account for every completed job', () => {
    const grouped = data.groups.reduce((n, g) => n + groupMembers(data, g.key).length, 0);
    expect(grouped).toBe(data.scored);
    expect(grouped + unscoredEntries(data).length).toBe(data.total_completed);
  });

  it('publishes the denominator and names the unassessed count', () => {
    expect(coverageLine(data)).toBe('3 of 4 completed job(s) scored · 1 not assessed');
  });

  it('warns that ranking does not cross metric sets', () => {
    expect(needsCrossSetWarning(data)).toBe(true);
  });
});

describe('coverageLine / needsCrossSetWarning — the other halves', () => {
  it('omits the unassessed clause when everything was scored', () => {
    const clean = response({ total_completed: 28, scored: 28, unscored: 0 });
    expect(coverageLine(clean)).toBe('28 of 28 completed job(s) scored');
    expect(coverageLine(clean)).not.toContain('not assessed');
  });

  it('does not warn when there is only one metric set', () => {
    const single = response({
      groups: [{ key: 'judge', metric_names: ['Coherence'], entry_count: 4, records_scored_modal: 596, records_uniform: true, scale_exceeds_unit: false, unclassified_metrics: [] }],
    });
    expect(needsCrossSetWarning(single)).toBe(false);
  });

  it('still reports the denominator when NOTHING could be scored', () => {
    // Total 5, scored 0. Must not read as "0 of 0", which would look like an empty estate.
    const none = response({ total_completed: 5, scored: 0, unscored: 5, live: false });
    expect(coverageLine(none)).toBe('0 of 5 completed job(s) scored · 5 not assessed');
  });
});

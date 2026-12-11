/**
 * A MODEL MONITOR ARTIFACT MUST PUBLISH ITS AGE, AND MUST NOT PUBLISH A BORROWED VERDICT.
 *
 * Measured by me against the running backend on 2026-11-17:
 * `GET /govern/sagemaker/model-monitor` -> `live: true`, `last_run:
 * "2026-09-01T18:53:20.381000+00:00"`, `last_run_status: "Completed"`,
 * `violations_count: 1`, `baseline_record_count: 300`, `current_statistics_present: false`,
 * and every `feature_stats[].drift_pct` is `null`. That `last_run` is **76 days ago**.
 *
 * THE DEFECT: the surface rendered `new Date(last_run).toLocaleString()` in a tile labelled
 * "Last run" and nothing else. No age arithmetic, no `Date.now()`, no threshold anywhere in
 * the file. Beside it the "Drift violations" tile paints ROSE on a count of 1 and the
 * baseline table renders four real feature means -- all under an unqualified
 * `LiveDataBadge`. Every individual statement was true and the composition read as current
 * evidence.
 *
 * **A DATE IS NOT AN AGE.** "2026-09-01, 18:53:20" answers a question nobody reading a
 * drift panel is asking; they are not subtracting today's date in their head. The missing
 * number was the whole defect.
 *
 * ── THE PART THAT IS A JUDGEMENT CALL, GATED SO IT STAYS ONE ──────────────────────────
 *
 * `GET /govern/model-drift` publishes a REAL policy horizon: `horizon_days: 90`, with
 * per-row notes like "Last evaluated 218d ago, beyond the 90d policy horizon" (measured by
 * me today: 16 stale / 12 fresh / 111 never evaluated over 139 series). Reusing that 90
 * here would have been one line and would have declared this artifact "fresh", since
 * 76 < 90.
 *
 * It would also have been WRONG. That horizon is a cadence policy for EVALUATION JOBS -- a
 * different population answering a different question -- so applying it to a data-quality
 * monitor artifact would publish a freshness verdict this platform has never set, in the
 * reassuring direction. Same error shape as reading "the seam exists in the template" as
 * "the grant exists in the account": a fact imported from the population next door.
 *
 * So the age is rendered and no verdict is. The tests below pin BOTH halves: that the age
 * is published, and that no freshness judgement is derived from the drift horizon.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';
import {
  monitorArtifactAgeDays,
  formatArtifactAge,
} from '../components/govern/ModelMonitoring';

const SRC = join(__dirname, '..', 'components', 'govern', 'ModelMonitoring.tsx');
const raw = readFileSync(SRC, 'utf8');
const code = codeOnly(raw);

const NOW = new Date('2026-11-17T12:00:00Z');

describe('the artifact age is computed, and an unknown age is never a fresh one', () => {
  it('computes whole days from the real measured timestamp', () => {
    // The exact value on the wire today, so this test is anchored to a real payload
    // rather than to a round number I chose.
    expect(monitorArtifactAgeDays('2026-09-01T18:53:20.381000+00:00', NOW)).toBe(76);
  });

  it('counts days, not calendar dates', () => {
    expect(monitorArtifactAgeDays('2026-11-17T11:00:00Z', NOW)).toBe(0);
    expect(monitorArtifactAgeDays('2026-11-16T11:00:00Z', NOW)).toBe(1);
    expect(monitorArtifactAgeDays('2026-11-10T12:00:00Z', NOW)).toBe(7);
  });

  it('returns null -- never 0 -- for every kind of unknown', () => {
    // 0 would render as "today", the most flattering possible reading of an artifact of
    // unknown vintage. This is the null-is-not-zero rule applied to a timestamp.
    for (const bad of [null, undefined, '', 'not a date', 'yesterday']) {
      expect(monitorArtifactAgeDays(bad as string | null | undefined, NOW), String(bad)).toBeNull();
    }
  });

  it('a FUTURE timestamp is unknown, not fresh', () => {
    // Clock skew between this browser and the artifact is not knowledge. Clamping a
    // negative age to 0 would turn skew into a freshness claim.
    expect(monitorArtifactAgeDays('2027-01-01T00:00:00Z', NOW)).toBeNull();
    expect(monitorArtifactAgeDays('2026-11-18T12:00:01Z', NOW)).toBeNull();
  });

  it('formats an unknown age as an explicit unknown, not as a blank', () => {
    expect(formatArtifactAge(null)).toBe('age not known');
    expect(formatArtifactAge(0)).toBe('today');
    expect(formatArtifactAge(1)).toBe('1 day ago');
    expect(formatArtifactAge(76)).toBe('76 days ago');
    // Singular/plural, because "1 days ago" is the tell that a string was assembled
    // without anyone reading it.
    expect(formatArtifactAge(2)).toBe('2 days ago');
  });
});

describe('the call sites actually use it', () => {
  /**
   * THE TRAP THIS BLOCK EXISTS FOR, hit twice by me earlier today: A PURE FUNCTION CAN BE
   * FULLY COVERED WHILE ITS CALL SITE IS UNVERIFIED. Every assertion above would still pass
   * if the tile went back to rendering a bare `toLocaleString()` and nothing called these
   * functions at all.
   */
  it('the tile renders the AGE, with the timestamp demoted to supporting detail', () => {
    expect(code).toContain('formatArtifactAge(monitorArtifactAgeDays(data.last_run))');
    // The timestamp must survive -- an age alone is not auditable, you cannot cite it.
    expect(code).toContain('new Date(data.last_run).toLocaleString()');
    // ORDER: the age must come BEFORE the raw timestamp in the tile, because the first
    // number a reader sees is the one they act on.
    const ageAt = code.indexOf('formatArtifactAge(monitorArtifactAgeDays(data.last_run))');
    const tsAt = code.indexOf('new Date(data.last_run).toLocaleString()');
    expect(ageAt).toBeGreaterThan(-1);
    expect(tsAt).toBeGreaterThan(ageAt);
  });

  it('the LIVE BADGE carries the age, so the pill cannot imply currency', () => {
    // A `LiveDataBadge` asserts the data was measured and says nothing about WHEN. On this
    // account the honest answer is 76 days ago, so the provenance string has to say it.
    expect(code).toContain('not from current traffic');
    expect(code).toMatch(/Measured by the analyzer run of \$\{data\?\.last_run/);
    expect(code).toContain('formatArtifactAge(monitorArtifactAgeDays(data.last_run))');
    // Counted: the age appears at THREE call sites -- the tile, the job's age in the badge
    // detail, and the BASELINE ARTIFACT's own age. One `toContain` is satisfied by any.
    // Raised 2 -> 3 on 2026-11-17 when the backend stopped discarding S3 `LastModified`.
    expect((code.match(/formatArtifactAge\(monitorArtifactAgeDays\(/g) ?? [])).toHaveLength(3);
  });

  it('the ARTIFACT age is distinguished from the JOB age', () => {
    /**
     * `last_run` is the analyzer JOB's `ProcessingEndTime`; `baseline_written_at` is when
     * the artifact every `feature_stats` mean comes from was actually written. A job can
     * re-run today against a baseline written months ago, and the job's date would then
     * flatter the evidence.
     *
     * On this account they currently AGREE (job end 18:53:20, baseline 18:43:35, both 76
     * days old, measured 2026-11-17), so this is gated so a future divergence becomes
     * visible -- not because one is visible now. Asserting "they differ" would be a
     * stronger claim than the measurement supports.
     */
    expect(code).toContain('data.baseline_written_at');
    expect(code).toContain('baseline statistics behind each mean were written');
    // An unreadable artifact must say so, not inherit the job's date.
    expect(code).toContain('the object was not readable');
    // And the two must be read from DIFFERENT fields -- a single field feeding both would
    // be the collapse this separation exists to prevent.
    expect(code).toContain('data.last_run');
    expect(code.indexOf('data.baseline_written_at')).not.toBe(code.indexOf('data.last_run'));
  });
});

describe('no freshness verdict is borrowed from the evaluation horizon', () => {
  it('this surface does not apply the 90-day eval-cadence horizon to the artifact', () => {
    // `/govern/model-drift` publishes `horizon_days: 90` for EVALUATION JOBS. Importing it
    // here would declare a 76-day-old artifact "fresh" against a policy nobody set for it.
    //
    // Asserted over `codeOnly` because the docblocks discuss the 90 at length to explain
    // why it is not used -- over raw source this could never pass.
    //
    // MY FIRST VERSION BANNED `/\b90\b/` AND WENT RED ON THE CODE'S OWN TREND SELECTOR:
    // `useState<7 | 30 | 90>(30)` plus `Array.from({ length: 90 })` in the illustrative
    // series -- six hits, none of them a horizon. Banning the CHARACTERS instead of the
    // CONSTRUCT catches the honest use and teaches the next author to delete the gate.
    // THEN I MADE THE SAME MISTAKE AGAIN IN THE SAME TEST, AND THE FIX FOR IT OPENED A
    // THIRD HOLE. The sequence is the lesson, because each step looked like a tightening:
    //
    //   1. `not.toContain('fresh')` -> RED on **"refresh"**, which this component has.
    //   2. So I switched all three bans to `\bword\b`. That fixed `refresh` --
    //      and `\bhorizon\b` DOES NOT MATCH inside `MONITOR_HORIZON_DAYS`, because `_` is
    //      a word character so there is no boundary between `_` and `h`. A mutation that
    //      declared exactly that constant SURVIVED, i.e. the hole was in the one ban the
    //      test is actually named after.
    //
    // THE GRANULARITY IS PER-WORD AND I APPLIED ONE BLANKET FIX. `horizon` and `stale`
    // have ZERO legitimate uses in this file, so a substring ban is correct for them and
    // catches the SCREAMING_CASE identifier. `fresh` has one (`refresh`), so it alone
    // needs the boundary. Verified both directions by mutation rather than by reasoning.
    expect(code.toLowerCase()).not.toContain('horizon');
    expect(code.toLowerCase()).not.toContain('stale');
    expect(code).not.toMatch(/\bfresh\b/i);
    // The precise form: no freshness verdict may be DERIVED, and no horizon may be read
    // off a payload or compared against. A `90` that is a chart window is not a policy.
    expect(code).not.toContain('horizon_days');
    expect(code).not.toMatch(/age\w*\s*[<>]=?\s*\d/i);
    expect(code).not.toMatch(/monitorArtifactAgeDays\([^)]*\)\s*[<>]/);
  });

  it('the REASONING survives in the source, ahead of the number it rejects', () => {
    // Over RAW source: this is a comment by design, and ORDER is the only assertion that
    // can fail for a claim living in a comment. A reader must meet the FRAMING before the
    // number, or they encounter `horizon_days: 90` with no argument attached to it.
    //
    // MY FIRST VERSION ANCHORED ON "BORROWED THRESHOLD" AND WENT RED -- and the code was
    // right, not the test. The docblock presents the temptation and then rejects it
    // ("model-drift publishes a real horizon ... THAT WOULD BE A BORROWED THRESHOLD"),
    // which is the correct way round to argue. My assertion had encoded a prose order
    // nobody writes. The honest anchor is the section HEADING, which does precede the
    // number, and the rejection is asserted separately as mere presence.
    const framing = raw.indexOf('DOES NOT DO: INVENT A VERDICT');
    const ninety = raw.indexOf('horizon_days: 90');
    expect(framing, 'the framing heading must exist').toBeGreaterThan(-1);
    expect(ninety, 'the rejected horizon must still be quoted').toBeGreaterThan(-1);
    expect(framing, 'the number must arrive inside its framing').toBeLessThan(ninety);
    // And the rejection itself must survive anywhere, so the quote cannot be left bare.
    expect(raw).toContain('BORROWED THRESHOLD');
  });
});

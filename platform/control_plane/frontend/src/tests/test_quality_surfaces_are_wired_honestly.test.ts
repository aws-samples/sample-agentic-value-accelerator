/**
 * The two quality surfaces must not render an unmeasured value as a number, and must not
 * claim a comparison that did not happen.
 *
 * Covers `AIQualityMonitor.tsx` (CloudWatch `AVA/LLMQuality`) and `ModelMonitoring.tsx`
 * (SageMaker Model Monitor S3 output), wired 2026-11-16 against measured AWS data.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT WAS MEASURED, SO THE NUMBERS BELOW ARE NOT FOLKLORE
 * ══════════════════════════════════════════════════════════════════════════════════════
 * `aws cloudwatch list-metrics --namespace AVA/LLMQuality --region us-east-1` returns
 * FOUR metrics -- groundedness_score, relevance_score, coherence_score, harmful_rate --
 * every one with `Dimensions: []`. The dimension grid asks for EIGHT. So four dimensions
 * have no producer at all, and the four that do have no ModelId breakdown.
 *
 * `GET /api/v1/govern/llm-quality/metrics` returned `live: true` with EIGHT dimensions,
 * including `relevance: 92.3` and `coherence: 89.1` -- the backend's `_MOCK_VALUES`
 * literals -- under the Live badge this file renders. Real values at the time were 98.74
 * and 98.62. The backend now emits only measured dimensions; these gates stop the
 * frontend from re-inventing the same hole on its own side.
 *
 * `s3://sagemaker-us-east-1-<account>/ava-govern-seed/monitor-results/` holds ONLY
 * `constraint_violations.json`. There is no monitor-run `statistics.json`, so per-feature
 * drift CANNOT be computed here and `drift_pct` is null on every row. Null must read as
 * NOT COMPUTED, never as 0% -- 0% drift is the flattering reading.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * HOW THESE ASSERTIONS ARE BUILT, AND WHY
 * ══════════════════════════════════════════════════════════════════════════════════════
 * · Everything is asserted over `codeOnly(...)`. The docblocks on the fixed lines QUOTE
 *   the defects they replaced (`relevance: 92.3`, `_MOCK_VALUES`, "no direct AWS safety
 *   metric"), so a raw-source negative assertion would be RED for documenting its own
 *   fix -- and a raw-source POSITIVE one is satisfied by the comment describing the line.
 * · Positive assertions name the WHOLE construct, not a fragment, so a fragment appearing
 *   in a sibling expression cannot satisfy them.
 * · Where a guard must exist in more than one place the matches are COUNTED, because a
 *   single `toContain` is satisfied by either copy.
 * · No bare `not.toBe` / `not.toBeNull` / `not.toEqual` on a possibly-absent value: those
 *   three PASS on `undefined` in vitest 4.1.2, so a deleted field would go green.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly, openingTags } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const AQM_PATH = join(GOVERN, 'AIQualityMonitor.tsx');
const MM_PATH = join(GOVERN, 'ModelMonitoring.tsx');
const CLIENT_PATH = join(__dirname, '..', 'api', 'client.ts');

const aqmRaw = readFileSync(AQM_PATH, 'utf8');
const mmRaw = readFileSync(MM_PATH, 'utf8');
const aqm = codeOnly(aqmRaw);
const mm = codeOnly(mmRaw);
const client = codeOnly(readFileSync(CLIENT_PATH, 'utf8'));

/** Guards the stripper itself: if `codeOnly` ever returned '' every negative gate here
 *  would pass vacuously, and if it returned everything the negatives would go red for
 *  the comments that document the fixes. */
describe('the comment stripper still works, so these gates are not vacuous', () => {
  it('keeps code and drops the docblocks that quote the old defects', () => {
    expect(aqm.length).toBeGreaterThan(1000);
    expect(mm.length).toBeGreaterThan(1000);
    expect(aqm).toContain('export default function AIQualityMonitor');
    /*
     * The load-bearing check: a string that EXISTS in the raw file (inside the comment
     * correcting it) and must be ABSENT from the stripped text. If `codeOnly` ever
     * started returning everything, this fails -- and so would the negative gate below
     * that asserts the same phrase is no longer rendered, which is the pair this guard
     * protects. Picked from this file rather than invented: the A5 comment quotes the
     * superseded reason verbatim.
     */
    expect(aqmRaw).toContain('no direct AWS safety metric');
    expect(aqm).not.toContain('no direct AWS safety metric');
    // And the inverse direction: if it returned NOTHING, this would fail.
    expect(mm).toContain('function DataQualityDriftPanel');
  });
});

// ── AIQualityMonitor: the dimension grid ───────────────────────────────────────────────

/**
 * ── THE SURVIVOR CLASS THAT FORCED THIS BLOCK ────────────────────────────────────────
 * Four mutations survived the first version of this file, all with one shape: the
 * mutation left the STRING in place and removed the RENDER. Wrapping a JSX block in
 * `{false && ...}` keeps every word in the file, so a `toContain` on the words cannot
 * tell a rendered caveat from a dead one. `not measured` was worse still -- it occurs
 * THREE times in `AIQualityMonitor`, so replacing the dimension grid's copy with an em
 * dash left the other two satisfying the assertion.
 *
 * Two devices fix it, and both are needed:
 *   · NO DEAD JSX GUARDS. A `{false &&` in either file is a defect in its own right.
 *     This is what kills the "wrap it in false" mutation.
 *   · CARDINALITY PINS on a string that legitimately appears more than once, so losing
 *     one of N copies shows up. Deleting a whole block is caught by this, since the
 *     count drops.
 */
describe('a caveat that is in the file is actually REACHABLE', () => {
  it('neither component contains a dead `{false &&` JSX guard', () => {
    expect(aqm).not.toContain('false &&');
    expect(mm).not.toContain('false &&');
    expect(aqm).not.toContain('&& false');
    expect(mm).not.toContain('&& false');
  });

  it('pins the exact render guard of each honesty disclosure', () => {
    // The three that survived by being dead-coded. Asserting the WHOLE guard, not a
    // fragment, so a sibling expression cannot satisfy it.
    expect(aqm).toContain('{liveTrend?.note && (');
    expect(mm).toContain('{data?.dataset_caveat && (');
    expect(mm).toContain('{!data?.current_statistics_present && (');
  });

  it('pins how many times each repeated honesty string is rendered', () => {
    // Cardinality, because each of these words appears in more than one legitimate
    // place and one `toContain` is satisfied by any single copy.
    expect((aqm.match(/not measured/g) ?? [])).toHaveLength(3);
    expect((mm.match(/not computed/g) ?? [])).toHaveLength(2);
  });
});

describe('AIQualityMonitor renders an unmeasured dimension as unmeasured', () => {
  it('has a "not measured" arm in the DIMENSION GRID, not merely somewhere in the file', () => {
    /*
     * Sliced to the dimension grid specifically. `indexOf` on both ends and asserted in
     * ORDER before slicing: a non-unique or absent anchor returns -1 and would silently
     * slice '', making every assertion on the slice vacuously true.
     */
    const start = aqm.indexOf('LLM_QUALITY_DIMS.map');
    const end = aqm.indexOf('llmSnap?.note', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const grid = aqm.slice(start, end);
    expect(grid).toContain('not measured');
    // And the measured branch still renders the real value beside it.
    expect(grid).toContain('{m.value}{unit}');
  });

  it('does not fall back to a number when the dimension is missing', () => {
    // The two shapes that would reintroduce the hole on the client side.
    expect(aqm).not.toContain('?? ILLUSTRATIVE_LLM');
    expect(aqm).not.toMatch(/m\?\.value\s*\?\?\s*\d/);
    expect(aqm).not.toMatch(/\bm\.value\s*\|\|\s*\d/);
  });

  it('reads the server\'s own measured/unmeasured accounting rather than guessing', () => {
    expect(aqm).toContain('measured_dimensions');
    expect(aqm).toContain('unmeasured_dimensions');
    // And the grid distinguishes stale from unmeasured, which are different claims.
    expect(aqm).toContain('stale_dimensions');
  });

  it('counts measured dimensions against a DENOMINATOR in the live badge', () => {
    const live = openingTags(aqm, 'LiveDataBadge');
    const withDenominator = live.filter(t => t.includes('dimensions below measured'));
    expect(withDenominator).toHaveLength(1);
    // `measuredDims.length` alone was the old bug's shape -- it always said 8 because the
    // server padded the list. The badge must divide by a real total.
    expect(withDenominator[0]).toContain('gridCoverage.total');
  });

  it('scopes the badge count to the GRID, not to the whole namespace', () => {
    /*
     * Caught by driving the page, not by a test. The badge said "3 of 8 ... measured in
     * AVA/LLMQuality" above a SEVEN-tile grid, and one of the three (`latency_p99`) is
     * read from AWS/Bedrock rather than the custom namespace. So the denominator did not
     * match what a reader could count, and the attribution was wrong for one term.
     */
    expect(aqm).toContain('gridCoverage');
    expect(aqm).toMatch(/LLM_QUALITY_DIMS\.filter\(d => measuredDims\.includes\(d\)\)/);
    expect(aqm).toContain('total: LLM_QUALITY_DIMS.length');
    // The badge must NOT claim the namespace measured every dimension it counts.
    const live = openingTags(aqm, 'LiveDataBadge');
    const grid = live.filter(t => t.includes('dimensions below measured'));
    expect(grid).toHaveLength(1);
    expect(grid[0]).not.toContain('quality dimensions measured in');
  });

  it('never claims a fixed dimension count', () => {
    // `${llmSnap?.metrics.length ?? 0} dimensions` was the old detail string and was
    // constant at 8 regardless of what was measured.
    expect(aqm).not.toContain('metrics.length ?? 0} dimensions');
  });
});

describe('AIQualityMonitor states the real source of the safety score', () => {
  it('no longer calls it a heuristic with no AWS metric behind it', () => {
    // FALSE, and flattering-direction false: `harmful_rate` is a real CloudWatch metric
    // that `safetyLive` already inverts. Asserted over code because the docblock
    // explaining the correction necessarily quotes the old claim.
    expect(aqm).not.toContain('Derived heuristic');
    expect(aqm).not.toContain('no direct AWS safety metric');
  });

  it('names the metric and the arithmetic', () => {
    expect(aqm).toContain('harmful_rate');
    expect(aqm).toContain('100 − rate');
    // And discloses that it is fleet-wide, since the metric has no ModelId dimension.
    expect(aqm).toContain('not per-model');
  });
});

describe('AIQualityMonitor wires the one KPI trend that has a CloudWatch series', () => {
  it('maps safetyScore to harmful_rate and inverts it', () => {
    expect(aqm).toContain('KPI_TREND_SOURCE');
    expect(aqm).toMatch(/safetyScore:\s*\{\s*dimension:\s*'harmful_rate',\s*invert:\s*true\s*\}/);
  });

  it('does not fetch a trend for latency_p99, which has no series', () => {
    // The old code fetched `trend('latency_p99', 24)` on EVERY mount -- a metric
    // measurably absent from the namespace -- then drew a seeded line anyway.
    expect(aqm).not.toContain("trend('latency_p99'");
    expect(aqm).not.toContain('trend("latency_p99"');
  });

  it('gives every un-wired KPI a NAMED reason', () => {
    // Total over the five KPIs that have no series. A missing entry would silently fall
    // back to a generic sentence, which is how a precise reason rots into a vague one.
    for (const key of ['errorRate', 'guardrailIntervention', 'latencyP99', 'costPerInvocation', 'complianceScore']) {
      expect(aqm).toContain(`${key}:`);
    }
    expect(aqm).toContain('NO_TREND_REASON');
    expect(aqm).not.toContain('historical KPI series not wired');
  });

  it('treats a live-but-empty series as not live, so no empty chart gets a Live badge', () => {
    expect(aqm).toMatch(/t\.live\s*&&\s*t\.datapoints\.length\s*>\s*0/);
  });

  it('renders the gap caveat the server returns for a sparse series', () => {
    // CloudWatch omits empty periods, so a Recharts line joins straight across an
    // outage. Measured: groundedness_score returned 6 points for a 24h/1h window.
    expect(aqm).toContain('liveTrend?.note');
  });
});

describe('AIQualityMonitor names which KPIs are illustrative', () => {
  it('rolls the per-tile detail up to the aggregate badge, with a denominator', () => {
    expect(aqm).toContain('illustrativeKpis');
    expect(aqm).toContain('Object.keys(kpiLive).length');
    // Both render sites (compact + full) must carry it; one `toContain` is satisfied by
    // either copy, so COUNT them.
    const matches = aqm.match(/illustrativeKpis\.join/g);
    expect(matches).toHaveLength(2);
  });

  it('dropped the reason that named neither which nor how many', () => {
    expect(aqm).not.toContain('Some KPIs illustrative until their AWS source is live"');
  });
});

// ── ModelMonitoring: the Model Monitor panel ───────────────────────────────────────────

describe('ModelMonitoring publishes the real baseline and refuses to imply a diff', () => {
  it('renders the baseline profile columns the baseline statistics actually carry', () => {
    for (const field of ['baseline_std_dev', 'baseline_min', 'baseline_max', 'inferred_type']) {
      expect(mm).toContain(field);
    }
    // And the denominator of every mean.
    expect(mm).toContain('baseline_record_count');
  });

  it('renders "not computed" rather than an em dash for an uncomputed drift', () => {
    // A dash in a numeric column reads as zero or as loading; both are wrong, and the
    // zero reading is the flattering one. Two columns need it (current + drift), so the
    // matches are COUNTED rather than merely found.
    const matches = mm.match(/not computed/g);
    expect(matches).not.toBeUndefined();
    expect((matches ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('does not colour or zero a null drift', () => {
    expect(mm).not.toMatch(/drift_pct\s*\?\?\s*0/);
    expect(mm).not.toMatch(/drift_pct\s*\|\|\s*0/);
    // The null branch is checked BEFORE any formatting, with `== null` so undefined is
    // caught too.
    expect(mm).toContain('s.drift_pct == null');
  });

  it('switches the heading away from "drift" when nothing was compared', () => {
    expect(mm).toContain('current_statistics_present');
    expect(mm).toContain('Baseline feature profile');
  });

  it('explains on screen why the comparison columns are empty', () => {
    expect(mm).toContain('No monitor-run statistics.json exists');
    expect(mm).toContain('NOT COMPUTED rather than zero');
  });

  it('no longer claims a baseline-vs-capture comparison in the live badge detail', () => {
    const live = openingTags(mm, 'LiveDataBadge');
    const sm = live.filter(t => t.includes('SageMaker'));
    expect(sm).toHaveLength(1);
    // The old detail asserted "baseline vs analyzed capture (... + statistics.json)".
    expect(sm[0]).not.toContain('baseline vs analyzed capture');
    expect(sm[0]).toContain('baseline feature profile');
  });
});

describe('the synthetic-dataset caveat reaches the screen, not just the response', () => {
  it('is rendered by ModelMonitoring beside the feature numbers', () => {
    expect(mm).toContain('dataset_caveat');
    // Visible text, not only a hover: the chip keeps "synthetic" on screen while the
    // server's full sentence is the title.
    expect(mm).toContain('synthetic features');
  });

  it('is carried on the response type with an instruction to render it', () => {
    expect(client).toContain('dataset_caveat');
  });

  it('is attached to the element that shows the numbers, not to a far-away panel', () => {
    // The caveat chip and the baseline-mean cell must live in the same block. Slicing
    // between two anchors found in order guards against a non-unique `indexOf` returning
    // -1 and silently slicing ''.
    const chip = mm.indexOf('synthetic features');
    const meanCell = mm.indexOf('fmtMean(s.baseline)');
    expect(chip).toBeGreaterThan(0);
    expect(meanCell).toBeGreaterThan(chip);
    expect(meanCell - chip).toBeLessThan(4000);
  });
});

describe('ModelMonitoring names the real blocker for per-model quality', () => {
  it('cites the missing ModelId dimension rather than an unwired source', () => {
    expect(mm).toContain('NO_PER_MODEL_QUALITY_REASON');
    expect(mm).toContain('Dimensions: []');
    // Both per-model badges must use the shared reason; count them.
    const matches = mm.match(/NO_PER_MODEL_QUALITY_REASON\}/g);
    expect(matches).toHaveLength(2);
  });

  it('dropped the wrong cause, which pointed at sources that ARE connected', () => {
    expect(mm).not.toContain('SageMaker Model Monitor / eval feeds"');
  });

  it('keeps the per-day-series finding and adds the third source that still fails', () => {
    // The user-verified measurement: AVA/LLMQuality DOES have the right shape (48 daily
    // points) and still cannot fill a per-MODEL chart, because it is one aggregate.
    expect(mm).toContain('48 daily datapoints');
    expect(mm).toContain('no ModelId breakdown');
  });
});

// ── the correction is written where the next reader will look ──────────────────────────

describe('the stale facts are corrected in the files that assert them', () => {
  it('the ModelMonitoring docblock no longer blames an unwired source', () => {
    const marker = mmRaw.indexOf('CORRECTED 2026-11-16');
    const stale = mmRaw.indexOf('`feature_stats: []`');
    expect(marker).toBeGreaterThan(0);
    expect(stale).toBeGreaterThan(0);
    // ORDER, not absence: a good correction must quote what it supersedes, so the
    // superseding marker has to come FIRST. An `indexOf` pair is the only shape that can
    // fail here -- `not.toContain` over raw source would be red for the quote itself,
    // and over `codeOnly` it could never fail at all, since both live in a comment.
    expect(marker).toBeLessThan(stale);
  });

  it('the module docstring states the measured cause', () => {
    expect(mmRaw).toContain('Dimensions: []');
    expect(mmRaw).toContain('fix is in the producer');
  });
});

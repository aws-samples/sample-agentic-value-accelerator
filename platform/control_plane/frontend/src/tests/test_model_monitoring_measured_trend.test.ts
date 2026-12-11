/**
 * THE MONITORING SURFACE MAY NOT DRAW A TREND IT CANNOT MEASURE.
 *
 * ── WHAT WAS WRONG, AND HOW IT WAS MEASURED ─────────────────────────────────────────
 * `ModelMonitoring.tsx` carried a live SageMaker Model Monitor panel and, 700 lines
 * below it, a per-model 7/30/90-day trend chart drawn from `noise(seed)`. The
 * inconsistency was INSIDE one component: one panel measured, the chart beside it
 * seeded, with nothing on screen relating the two.
 *
 * Both candidate endpoints were then driven against the running backend on 2026-11-12
 * and their keys read off the wire:
 *
 *   GET /govern/models/runtime-metrics?days=7 -> 200, live:true, window_days:7,
 *     by_model[10]; each row carries ONE scalar per field (invocations,
 *     avg_latency_ms, input_tokens, output_tokens, error_rate_pct, active_regions,
 *     client_errors, server_errors, cache_read_tokens, cache_write_tokens).
 *     No by_day / trend / datapoints key at any level.
 *   GET /govern/sagemaker/model-monitor -> 200, live:true, ONE analyzer run
 *     (last_run 2026-09-01T18:53:20Z, feature_stats []).
 *
 * So the answer to "make the chart live" is that it CANNOT be, and the useful work is
 * publishing what was measured without letting it look like a series. This file pins
 * that outcome from both ends: the measured strip must stay honest, and the chart must
 * keep saying it is illustrative.
 *
 * ── WHY EACH ASSERTION IS SHAPED THE WAY IT IS ──────────────────────────────────────
 * Every gate here is written against this repo's two standing failures:
 *   - A POSITIVE ASSERTION OVER RAW SOURCE IS SATISFIED BY THE COMMENT DESCRIBING THE
 *     LINE. Everything below reads `codeOnly(...)`, and the component's own docblock
 *     quotes most of these strings, so a raw-source version of this file would pass over
 *     a gutted component.
 *   - A GUARD THAT MUST EXIST IN ONE PLACE IS NOT PINNED BY `toContain`, which any
 *     second copy satisfies. Where placement is the property (a Live badge belonging to
 *     exactly one of three arms) the count is asserted, and where a window label is the
 *     property the number of renders is asserted, so adding one is RED.
 *
 * Mutation log is in the commit message; 12 mutations, 0 survivors.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const FILE = resolve(__dirname, '..', 'components', 'govern', 'ModelMonitoring.tsx');
const CODE = codeOnly(readFileSync(FILE, 'utf8'));

/**
 * The balanced-brace block that opens at the first `{` at or after `marker`.
 *
 * A regex cannot do this: the blocks below contain JSX, template literals and nested
 * ternaries, so `[^}]*` would end at the first inner brace and every assertion made
 * against the truncated result would be a FALSE PASS — the exact failure mode this file
 * exists to prevent. Each caller asserts a floor on the returned length for the same
 * reason: if the walk ever returns a stub, the gate must go red rather than quietly
 * assert nothing.
 */
function blockFrom(src: string, marker: string): string {
  const at = src.indexOf(marker);
  expect(at, `marker absent, so this gate would assert nothing: ${marker}`).toBeGreaterThan(-1);
  const open = src.indexOf('{', at);
  expect(open, `no block opens after: ${marker}`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced block after: ${marker}`);
}

/**
 * The strip component, start of declaration to start of the next one.
 *
 * NOT `blockFrom`, and the first draft's bug is worth keeping written down: walking from
 * `function MeasuredModelStrip(` to the first balanced `{` lands on the DESTRUCTURING
 * PATTERN and returns the eleven-byte prop list, so every assertion below became vacuous
 * at once. It failed loudly only because `blockFrom` asserts its marker exists and
 * `if (!row)` was not in the stub — i.e. by luck. A slice between two top-level
 * declarations cannot have that failure mode, and the length floor below catches it if a
 * marker is ever renamed.
 */
const STRIP = CODE.slice(
  CODE.indexOf('function MeasuredModelStrip('),
  CODE.indexOf('export default function ModelMonitoring()'),
);
const ABSENT_ARM = blockFrom(STRIP, 'if (!row)');
/** The selected-model panel, from its guard to the toast that follows it. */
const TREND_PANEL = CODE.slice(
  CODE.indexOf('{selectedModelData && ('),
  CODE.indexOf('{toast && ('),
);

describe('the measured strip and the illustrative chart are told apart', () => {
  it('the walked sections are real, so nothing below asserts over a stub', () => {
    // The floors are deliberately far below the real sizes and far above a truncation:
    // a one-brace parse returns tens of bytes, not thousands.
    expect(STRIP.length).toBeGreaterThan(4000);
    expect(ABSENT_ARM.length).toBeGreaterThan(600);
    expect(TREND_PANEL.length).toBeGreaterThan(2000);
    // And the sections are nested the way the names claim.
    expect(STRIP).toContain(ABSENT_ARM);
    expect(TREND_PANEL).toContain('<MeasuredModelStrip');
  });

  it('the chart heading no longer presents the seeded series as a measured trend', () => {
    expect(CODE).toContain('{trendWindow}-day quality trend');
    // The old heading. `-Day Trend` beside a fixed-seed series was the claim.
    expect(CODE).not.toContain('-Day Trend');
    // Paired positive: the visible word is on screen, not only in a tooltip.
    expect(TREND_PANEL).toContain('>\n                Illustrative\n              <');
    // Both chart captions carry it too, because the heading sits above two charts and a
    // reader scrolled to one of them sees only its caption. One `toContain` would be
    // satisfied by either, so count.
    expect(TREND_PANEL.match(/· illustrative/g) ?? []).toHaveLength(2);
  });

  it('the Demo badge is kept, and names the shape it lacks rather than a wire-up it has', () => {
    const tags = openingTags(TREND_PANEL, 'MockDataBadge');
    expect(tags).toHaveLength(1);
    // The badge renders "Integration needed: {integration}". It used to name CloudWatch
    // and SageMaker Model Monitor, both of which are connected and live on this same
    // surface — so it sent the next reader after a wire-up that already exists. The
    // missing thing is the response SHAPE, and that is now what it says.
    expect(tags[0]).toContain('a per-day series per model');
    expect(tags[0]).toContain('one value per trailing window');
    // The superseded value. Asserted on the TAG, not the file: the comment above the badge
    // quotes the old string to explain why it changed, and a file-level negative would be
    // red for documenting its own fix — this repo's other standing trap.
    expect(tags[0]).not.toContain('Model monitoring: CloudWatch/SageMaker Model Monitor');
  });

  it('the method says WHY no trend can be drawn, and the reason is the response shape', () => {
    // The load-bearing sentence is the `<details>` SUMMARY, so it reads while the block is
    // shut — the device the drift panel above already uses. Asserting the summary rather
    // than the body is the whole point: a correct sentence that only renders on a click
    // would satisfy a naive `toContain` on the file.
    // Sliced between the element's own tags, NOT by brace walk: the first `{` after
    // `<summary` is the `{windowDays}` interpolation inside the sentence, so a brace walk
    // returns that one token and the assertions pass over nothing. Second instance of the
    // same trap in this file; both are why every section here carries a length floor.
    const summary = STRIP.slice(STRIP.indexOf('<summary'), STRIP.indexOf('</summary>'));
    expect(summary.length).toBeGreaterThan(200);
    expect(summary).toContain('no per-day series in');
    expect(summary).toContain('no trend can be drawn from it');
  });
});

describe('the three arms of the measured strip are three different statements', () => {
  it('the Live badge belongs to the row arm alone', () => {
    // Exactly one, and NOT in the arm that shows no number. A `LiveDataBadge` over an
    // unread result is the rule-one violation this surface is most exposed to.
    expect(openingTags(STRIP, 'LiveDataBadge')).toHaveLength(1);
    expect(openingTags(ABSENT_ARM, 'LiveDataBadge')).toHaveLength(0);
    // And no Demo badge either: there is no seeded number in that arm, so "Demo" would be
    // a different false claim about the same blank.
    expect(openingTags(ABSENT_ARM, 'MockDataBadge')).toHaveLength(0);
  });

  it('an in-flight read is its own arm, and it is reached before both absences', () => {
    // The panel opens on a table click and the table is populated from the mock set at
    // once, so a fast click lands before the fetch settles. Without this arm the user is
    // told the read "did not come back live" while it is still coming back.
    expect(STRIP).toContain('if (loading) {');
    expect(STRIP).toContain('Reading CloudWatch runtime metrics');
    // ORDER is the property, not presence: an early return placed after `if (!row)` is
    // dead code and the failure arm would answer for the in-flight one.
    expect(STRIP.indexOf('if (loading) {')).toBeLessThan(STRIP.indexOf('if (!row)'));
    // And the arm is actually fed, rather than defaulting to false at the call site.
    expect(CODE).toContain('loading={liveLoading}');
    expect(CODE).toContain('loading: liveLoading } = useGovernModels(7, 3)');
  });

  it('unread and measured-empty render as two statements, not one', () => {
    // Two `<span>`s under one `if (!row)`: the arms are branched, not merged. Collapsing
    // them into a single sentence — the easy "simplification" — is RED here.
    expect(ABSENT_ARM.match(/<span>/g) ?? []).toHaveLength(2);
    expect(ABSENT_ARM).toContain('live && metrics');
    // The measured-empty arm carries its denominator rather than asserting an absence
    // with no population size behind it.
    expect(ABSENT_ARM).toContain('{metrics.by_model.length}');
    expect(ABSENT_ARM).toContain('measured\n              absence');
    // The unread arm says unknown, and says it is not zero.
    expect(ABSENT_ARM).toContain('unknown — not zero');
  });
});

describe('a null is never flattered into a number', () => {
  it('an unread error rate is neither emerald nor a percentage', () => {
    expect(STRIP).toContain('row.error_rate_pct == null ?');
    // The null branch, isolated. `text-emerald-600` inside it would publish a green
    // all-clear for a rate nobody read — the defect the fleet tile in this same file
    // records having shipped once.
    const nullBranch = STRIP.slice(
      STRIP.indexOf('row.error_rate_pct == null ? ('),
      STRIP.indexOf(') : ('),
    );
    expect(nullBranch.length).toBeGreaterThan(200);
    expect(nullBranch).toContain('text-slate-400');
    expect(nullBranch).not.toContain('text-emerald-600');
    expect(nullBranch).toContain('not measured');
    expect(nullBranch).not.toContain('%`');
  });

  it('no coalescing operator turns an absent datapoint into 0 anywhere in the strip', () => {
    // Paired with the positive null tests above, because a negative that matches nothing
    // is free to delete. `?? 0` on error_rate_pct is the single most flattering edit
    // available on this surface.
    expect(STRIP).not.toContain('?? 0');
    expect(STRIP).not.toContain('|| 0');
    expect(STRIP.match(/== null/g) ?? []).toHaveLength(1);
  });

  it('a latency of 0 on a model WITH traffic reads as unmeasured, not as 0.00s', () => {
    // The backend emits avg_latency_ms = 0.0 for a model that has invocations but
    // published no latency datapoint, so the zero is an absence wearing a number's
    // clothes.
    expect(STRIP).toContain('row.invocations > 0 && row.avg_latency_ms === 0');
    // Order, not presence: the unmeasured arm must be REACHED BEFORE the formatter, or
    // both branches exist and the wrong one wins.
    const guard = STRIP.indexOf('latencyUnmeasured ?');
    const fmt = STRIP.indexOf('row.avg_latency_ms / 1000');
    expect(guard).toBeGreaterThan(-1);
    expect(fmt).toBeGreaterThan(guard);
    // No traffic at all is a third case: a dash, not "not measured" and not 0.00s.
    expect(STRIP).toContain('row.invocations === 0 ?');
  });

  it('a measured zero still renders as zero', () => {
    // 5 of the 10 rows measured on 2026-11-12 carry invocations: 0. That is a finding
    // about the account, so the tile prints it — the opposite error to the ones above,
    // and the reason `invocations` is NOT guarded by a null check.
    expect(STRIP).toContain('{row.invocations.toLocaleString()}');
    expect(STRIP).not.toContain('row.invocations > 0 ? row.invocations');
  });
});

describe('nothing on this surface manufactures a series', () => {
  it('the strip draws no chart from a single-window row', () => {
    for (const chart of ['LineChart', 'BarChart', 'Line', 'Bar', 'ResponsiveContainer', 'XAxis']) {
      expect(openingTags(STRIP, chart), `${chart} may not be fed a single window`).toHaveLength(0);
    }
    expect(STRIP).not.toContain('Array.from');
  });

  it('the only 90-point series in the file is still the declared fixed-seed one', () => {
    // Paired positive for the negative above: the generator exists, is seeded, and is the
    // thing the charts read — so "illustrative" is an accurate label rather than a hedge.
    expect(CODE).toContain('Array.from({ length: 90 }');
    expect(CODE).toContain('trend: mock.trend');
    expect(CODE.match(/Array\.from/g) ?? []).toHaveLength(1);
  });

  it('the measured window is the response\'s, never the chart selector\'s', () => {
    // `window_days` came back as 7 while the selector offers 7/30/90. Labelling a
    // measured number with the selected window would be a false claim about its span, so
    // `trendWindow` may render exactly once in the strip: in the sentence that discloses
    // the two differ.
    expect(STRIP).toContain('trailing {windowDays}d');
    expect(STRIP).toContain('windowDays !== trendWindow');
    expect(STRIP.match(/\{trendWindow\}/g) ?? []).toHaveLength(1);
    expect(STRIP).toContain('not the {trendWindow}d selected for the charts');
  });
});

describe('the strip costs nothing to show', () => {
  it('it consumes the response the surface already fetched', () => {
    expect(STRIP).toContain('metrics: AwsModelMetricsResponse | null');
    expect(CODE).toContain('metrics={liveMetrics}');
    // No second reader of either endpoint, and no effect of its own.
    expect(STRIP).not.toContain('useEffect');
    expect(STRIP).not.toContain('governModelsApi');
    expect(STRIP).not.toContain('governSageMakerApi');
  });

  it('clicking a trend-window button cannot bill a Cost Explorer call', () => {
    // `useGovernModels` also fetches governCostApi.byModel, which bills per request.
    // Wiring 7/30/90 into its `days` argument would charge the user for a toggle, so the
    // window stays fixed and the strip discloses the mismatch instead.
    expect(CODE).toContain('useGovernModels(7, 3)');
    expect(CODE).not.toContain('useGovernModels(trendWindow');
  });
});

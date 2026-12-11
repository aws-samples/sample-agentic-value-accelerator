/**
 * THE HONEST NULL MUST SURVIVE THE RENDERER — AND SO MUST THE MEASURED ZERO.
 *
 * Three backend fields stopped fabricating `0` on a failed AWS read and started sending
 * `null`:
 *
 *   1. `DataDomain.table_count`         — refused `glue:GetTables` for one database.
 *   2. `VulnerabilitiesResponse.covered_resources` — refused `inspector2:ListCoverage`.
 *   3. `DataCatalogResponse.total_quality_rules`   — refused
 *      `glue:ListDataQualityRulesets`.
 *
 * (1) was ALREADY arriving as `null` while `client.ts` declared `table_count: number`, so
 * every consumer was reading a type lie, and JavaScript's defaults all fail in the
 * reassuring direction:
 *
 *   `null > 0`                 -> false  (a refused read takes the "nothing here" arm)
 *   `{null}` in JSX            -> empty  (a blank that reads as zero)
 *   `0 || 'unknown'`           -> 'unknown'  (a REAL zero destroyed)
 *   a `null` in a Recharts row -> no bar (identical to a measured zero)
 *
 * Every test below therefore comes in a pair. The refusal half proves the null is not
 * laundered into a number; the MEASURED-ZERO half proves the fix did not delete a real
 * finding — "this database has no tables", "nothing is under Inspector2 scan", "this
 * catalog has no quality rulesets" are all answers a reader acts on.
 *
 * vitest here runs with no jsdom, so component bodies cannot be rendered; the branch
 * rules live in pure functions in `dataGovernanceDerive` for exactly this reason.
 */

import { describe, it, expect } from 'vitest';
import {
  domainTableCountBasis,
  qualityRuleBasis,
  sumMeasured,
  countLabel,
  chartProvenance,
} from '../components/govern/data/dataGovernanceDerive';

// ─────────────── (1) table_count — the per-row null the frontend mistyped ───────────────

describe('domainTableCountBasis', () => {
  it('excludes a domain whose table count was refused, and names it', () => {
    const basis = domainTableCountBasis([
      { name: 'readable', table_count: 2 },
      { name: 'denied', table_count: null },
    ]);

    expect(basis.rows).toEqual([{ name: 'readable', datasets: 2 }]);
    expect(basis.unknownNames).toEqual(['denied']);
    // measured + unmeasured === attempted, always.
    expect(basis.rows.length + basis.unknownNames.length).toBe(basis.attempted);
  });

  it('KEEPS a measured zero as a plotted row', () => {
    // THE OTHER HALF. An empty Glue database is a measurement. A truthiness filter
    // (`.filter(d => d.table_count)`) would have dropped this row and called the chart a
    // floor, which is the same defect pointing the other way.
    const basis = domainTableCountBasis([
      { name: 'empty', table_count: 0 },
      { name: 'full', table_count: 9 },
    ]);

    expect(basis.rows).toEqual([
      { name: 'empty', datasets: 0 },
      { name: 'full', datasets: 9 },
    ]);
    expect(basis.unknownNames).toEqual([]);
  });

  it('never puts a null into a plotted row', () => {
    const basis = domainTableCountBasis([
      { name: 'a', table_count: null },
      { name: 'b', table_count: null },
    ]);

    expect(basis.rows).toEqual([]);
    expect(basis.rows.every(r => r.datasets !== null)).toBe(true);
    expect(basis.unknownNames).toEqual(['a', 'b']);
    // Every domain refused: the renderer must take the "unavailable" arm rather than
    // draw an empty plot, which would read as "no tables anywhere".
    expect(basis.attempted).toBe(2);
  });

  it('applies the display-name shortener only to the plotted rows', () => {
    const basis = domainTableCountBasis(
      [{ name: 'aws_cloudtrail_logs', table_count: 1 }, { name: 'long_denied', table_count: null }],
      n => n.split('_')[0],
    );

    expect(basis.rows[0].name).toBe('aws');
    // The excluded name is reported in FULL, because it is what the operator has to grant on.
    expect(basis.unknownNames).toEqual(['long_denied']);
  });
});

describe('sumMeasured — the taxonomy parent badge', () => {
  it('sums only the measured children and reports the gap', () => {
    const out = sumMeasured([2, null, 5]);

    expect(out.total).toBe(7);          // the refusal contributes nothing, not a 0
    expect(out.measured).toBe(2);
    expect(out.attempted).toBe(3);
  });

  it('is null — not 0 — when every child is unmeasured', () => {
    const out = sumMeasured([null, null]);

    expect(out.total).toBeNull();
    expect(out.measured).toBe(0);
    expect(out.attempted).toBe(2);
  });

  it('KEEPS a measured zero: 0 + 0 is a real 0', () => {
    // THE OTHER HALF, and the one a truthiness filter breaks.
    const out = sumMeasured([0, 0]);

    expect(out.total).toBe(0);
    expect(out.total).not.toBeNull();
    expect(out.measured).toBe(2);
  });

  it('is null for a parent with no children at all', () => {
    expect(sumMeasured([]).total).toBeNull();
  });
});

describe('countLabel', () => {
  it('says unknown for a null rather than printing nothing', () => {
    // `{null}` in JSX renders as EMPTY — a blank that reads as zero. This is the arm
    // that stops that.
    expect(countLabel(null, { showZero: true })).toBe('unknown');
  });

  it('prints a measured zero as "0" when zeros are measurements', () => {
    expect(countLabel(0, { showZero: true })).toBe('0');
  });

  it('omits a derived zero when zeros are not measurements', () => {
    // The use-case-derived counts on the fallback taxonomy: a 0 there means "no use case
    // mentions this category", not a measurement, so the chip is omitted.
    expect(countLabel(0, { showZero: false })).toBeNull();
  });

  it('does not use || — a real zero is never replaced by the unknown text', () => {
    expect(countLabel(0, { showZero: true, unknownText: 'unknown' })).not.toBe('unknown');
  });
});

// ─────────────── (3) total_quality_rules — the divide behind a `> 0` guard ───────────────

const SAMPLE = { total: 4, passing: 3 };

describe('qualityRuleBasis', () => {
  it('UNMEASURED: a refused ruleset walk shows no count, no rate, and is not the sample', () => {
    // The pre-fix path: `null > 0` is false, so this fell into the seeded-sample arm and
    // the card rendered a 75%-passing pie next to a note saying the count was unreadable.
    const basis = qualityRuleBasis({
      live: true, total: null, passing: null, measuredFlag: false, sample: SAMPLE,
    });

    expect(basis.measured).toBe(false);
    expect(basis.total).toBeNull();
    expect(basis.passRate).toBeNull();
    expect(basis.data).toEqual([]);
    // Explicitly NOT the sample arm — this is the whole point of the third branch.
    expect(basis.total).not.toBe(SAMPLE.total);
  });

  it('MEASURED ZERO: 0 survives as 0 and stays distinguishable from the refusal', () => {
    // THE OTHER HALF. Glue answered: this catalog has no rulesets. That IS the finding,
    // and it is what earns the "Set up Glue Data Quality" link.
    const basis = qualityRuleBasis({
      live: true, total: 0, passing: 0, measuredFlag: true, sample: SAMPLE,
    });

    expect(basis.measured).toBe(true);
    expect(basis.total).toBe(0);
    expect(basis.total).not.toBeNull();
    // A ratio over no rules is undefined. Not 0%, not 100%.
    expect(basis.passRate).toBeNull();
    expect(basis.data).toEqual([]);
  });

  it('MEASURED >0: the division runs', () => {
    const basis = qualityRuleBasis({
      live: true, total: 4, passing: 2, measuredFlag: true, sample: SAMPLE,
    });

    expect(basis.measured).toBe(true);
    expect(basis.total).toBe(4);
    expect(basis.passRate).toBe(50);
    expect(basis.data).toEqual([
      { name: 'Passing', value: 2, color: '#10b981' },
      { name: 'Failing', value: 2, color: '#ef4444' },
    ]);
  });

  it('keeps a measured 0% pass rate as 0, not as unmeasured', () => {
    // `0` is a legitimate pass rate and the worst one; a truthiness test on the numerator
    // would have hidden it.
    const basis = qualityRuleBasis({
      live: true, total: 2, passing: 0, measuredFlag: true, sample: SAMPLE,
    });

    expect(basis.passRate).toBe(0);
    expect(basis.passRate).not.toBeNull();
  });

  it('falls back to the two null tests when the backend omits the gate', () => {
    const refused = qualityRuleBasis({
      live: true, total: null, passing: null, sample: SAMPLE,
    });
    const real = qualityRuleBasis({ live: true, total: 0, passing: 0, sample: SAMPLE });

    expect(refused.measured).toBe(false);
    expect(real.measured).toBe(true);
    expect(real.total).toBe(0);
  });

  it('uses the seeded sample only when the response is not live', () => {
    const basis = qualityRuleBasis({
      live: false, total: null, passing: null, sample: SAMPLE,
    });

    expect(basis.live).toBe(false);
    expect(basis.total).toBe(SAMPLE.total);
    expect(basis.passRate).toBe(75);
  });

  it('badges Mock for the unmeasured arm, because there is no measurement on screen', () => {
    // `hasRows` must be the PLOTTED-row test. Passing `total > 0` here (the old
    // expression) would be `null > 0` -> false, which happens to be right; but passing a
    // non-null `total` for the unmeasured arm would have put a Live badge over nothing.
    const basis = qualityRuleBasis({
      live: true, total: null, passing: null, measuredFlag: false, sample: SAMPLE,
    });

    expect(chartProvenance({
      loading: false, live: basis.live, hasRows: basis.data.length > 0,
    })).toBe('sample');
  });

  it('badges Live for a measured, non-empty read', () => {
    const basis = qualityRuleBasis({
      live: true, total: 4, passing: 3, measuredFlag: true, sample: SAMPLE,
    });

    expect(chartProvenance({
      loading: false, live: basis.live, hasRows: basis.data.length > 0,
    })).toBe('live');
  });

  it('is pending while in flight, regardless of the arm', () => {
    // The loading gate is `loading && !data`; `chartProvenance` takes `loading` first so
    // an in-flight read never badges Mock.
    const basis = qualityRuleBasis({
      live: false, total: null, passing: null, sample: SAMPLE,
    });

    expect(chartProvenance({
      loading: true, live: basis.live, hasRows: basis.data.length > 0,
    })).toBe('pending');
  });
});

// ─────────────── (2) covered_resources — the sum, as the card reads it ───────────────
//
// The renderer branch lives inline in `SecurityPostureCard.tsx` (no jsdom here, so the
// JSX itself is not rendered). What IS testable, and what actually broke, is the shape of
// the decision: `=== null` first, and a floor disclosure when the sum is partial.

type Vulns = {
  covered_resources: number | null;
  coverage_reads_measured: number;
  coverage_reads_attempted: number;
};

/** Mirrors the three arms in `SecurityPostureCard`'s coverage span. */
function coveredResourcesLabel(v: Vulns): string {
  if (v.covered_resources === null) return 'covered resources unknown';
  const floor = v.coverage_reads_attempted > v.coverage_reads_measured
    ? ` (floor — ${v.coverage_reads_measured}/${v.coverage_reads_attempted} regions)`
    : '';
  return `${v.covered_resources} covered resources${floor}`;
}

describe('covered_resources rendering', () => {
  it('says unknown for a fleet-wide coverage refusal', () => {
    expect(coveredResourcesLabel({
      covered_resources: null, coverage_reads_measured: 0, coverage_reads_attempted: 2,
    })).toBe('covered resources unknown');
  });

  it('KEEPS a measured zero as "0 covered resources"', () => {
    // THE OTHER HALF, and the one `||` breaks: `0 || 'unknown'` is 'unknown'.
    expect(coveredResourcesLabel({
      covered_resources: 0, coverage_reads_measured: 1, coverage_reads_attempted: 1,
    })).toBe('0 covered resources');
  });

  it('marks a partial sum as a floor', () => {
    expect(coveredResourcesLabel({
      covered_resources: 10, coverage_reads_measured: 1, coverage_reads_attempted: 2,
    })).toBe('10 covered resources (floor — 1/2 regions)');
  });

  it('does not mark a complete sum as a floor', () => {
    expect(coveredResourcesLabel({
      covered_resources: 148, coverage_reads_measured: 1, coverage_reads_attempted: 1,
    })).toBe('148 covered resources');
  });
});

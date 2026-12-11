/**
 * The board GO/NO-GO verdict must be computed over MEASURED terms only, and must
 * publish the denominator. And the column headed "Target" must not print `expected`.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────────────────
 * `computeGoNoGo` already excluded `rag: 'na'` rows. It had nothing to exclude, because
 * the FinOps rows reaching it still carried fabricated literal actuals that band like
 * real ones: all seven `actual`s in finopsMetrics.ts are typed into a TS array
 * (`actualMeasured: false` on every row), and three of the four BOARD-tier FinOps rows
 * band RED off them. `redCount > 2` is a NO GO, so the Command Center's executive verdict
 * was an assertion derived from no data — and an earlier fix deliberately suppressed those
 * actuals at the render layer ONLY, because nulling the contract would have dropped the
 * three reds and flipped the board to a false GO instead.
 *
 * Pinned here:
 *   - unmeasured FinOps terms are EXCLUDED from the verdict, not scored and not zeroed
 *   - the verdict cannot reach GO or NO GO from zero measured terms
 *   - the basis counts add up: measured + excluded == attempted
 *   - a row this hook actually wires to a source IS counted
 *   - GO remains unreachable while anything is unmeasured, so the feared false all-clear
 *     cannot return
 *   - MetricsTable's expected column discloses a divergent committed target, and the
 *     header names what the cell holds
 *
 * Vitest here runs with no jsdom, so these are pure functions plus one
 * `react-dom/server` static render (no DOM required) — the precedents are
 * policyDriftDerive and risk/concentrationDerive.
 */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

import { computeGoNoGo } from '../components/govern/metrics/useLiveMetrics';
import MetricsTable, { expectedTitle } from '../components/govern/metrics/MetricsTable';
import { finopsRows } from '../components/govern/metrics/finopsMetrics';
import { suppressUnmeasuredActuals } from '../components/govern/finopsHonestyDerive';
import { auditMetricRows } from '../components/govern/metrics/auditMetrics';
import type { ComputedMetric, RagStatus } from '../components/govern/metrics/metricContract';

/** A minimal board-tier metric. `rag` is the only field the verdict reads. */
function boardMetric(id: string, rag: RagStatus, actual: number | null = 1): ComputedMetric {
  return {
    id,
    label: `label-${id}`,
    tier: 'board',
    owningModule: 'finops',
    cadence: 'monthly',
    polarity: 'higher-is-better',
    expected: 1,
    actual,
    variance: null,
    variancePct: null,
    rag,
  };
}

// ───────────────────────── exclusion, not scoring ─────────────────────────

describe('computeGoNoGo excludes unmeasured terms', () => {
  it('reaches neither GO nor NO GO when nothing is measured', () => {
    const allNa = [
      boardMetric('a', 'na', null),
      boardMetric('b', 'na', null),
      boardMetric('c', 'na', null),
      boardMetric('d', 'na', null),
    ];
    const { verdict, basis, reason } = computeGoNoGo(allNa);
    expect(verdict).toBe('unknown');
    expect(verdict).not.toBe('go');
    expect(verdict).not.toBe('no-go');
    expect(basis.fabricated).toBe(true);
    expect(basis.termsMeasured).toBe(0);
    expect(basis.termsTotal).toBe(4);
    expect(reason).toContain('No board metric is measured');
  });

  it('reaches neither GO nor NO GO with no board metrics at all', () => {
    const { verdict, basis } = computeGoNoGo([]);
    expect(verdict).toBe('unknown');
    expect(basis.fabricated).toBe(true);
    expect(basis.termsTotal).toBe(0);
  });

  it('does not count an unmeasured row as a red, however many there are', () => {
    // Five `na` rows would be `redCount > 2` -> NO GO if `na` were scored as red.
    const verdict = computeGoNoGo([
      boardMetric('m', 'green'),
      ...['a', 'b', 'c', 'd', 'e'].map(id => boardMetric(id, 'na', null)),
    ]);
    expect(verdict.verdict).toBe('review');
    expect(verdict.basis.termsMeasured).toBe(1);
    expect(verdict.basis.excluded).toHaveLength(5);
  });

  it('does not count an unmeasured row as a green either', () => {
    // If `na` were folded into "within tolerance", this would be GO.
    const verdict = computeGoNoGo([
      boardMetric('m', 'green'),
      boardMetric('n', 'na', null),
    ]);
    expect(verdict.verdict).toBe('review');
    expect(verdict.reason).toContain('not measured');
  });

  it('still issues NO GO when the reds are MEASURED', () => {
    const verdict = computeGoNoGo([
      boardMetric('a', 'red'),
      boardMetric('b', 'red'),
      boardMetric('c', 'red'),
    ]);
    expect(verdict.verdict).toBe('no-go');
    expect(verdict.basis.termsMeasured).toBe(3);
    expect(verdict.basis.excluded).toHaveLength(0);
  });

  it('never treats an unmeasured aggregate risk as a passing score', () => {
    // `riskScore ?? 0` would make this sail past the `> 15` gate as a 0.
    const riskNa: ComputedMetric = {
      ...boardMetric('risk.aggregate-score', 'na', null),
      id: 'risk.aggregate-score',
      owningModule: 'risk',
    };
    const verdict = computeGoNoGo([boardMetric('m', 'green'), riskNa]);
    expect(verdict.verdict).toBe('review');
    expect(verdict.verdict).not.toBe('go');
  });

  it('cannot reach GO while any term is unmeasured', () => {
    // Exhaustive over the shape that matters: one measured green plus N unmeasured.
    for (let n = 1; n <= 6; n += 1) {
      const rows = [
        boardMetric('m', 'green'),
        ...Array.from({ length: n }, (_, i) => boardMetric(`na${i}`, 'na', null)),
      ];
      expect(computeGoNoGo(rows).verdict).not.toBe('go');
    }
  });
});

// ───────────────────────────── the basis counts ─────────────────────────────

describe('the published basis', () => {
  it('partitions the board: measured + excluded == attempted', () => {
    const rows = [
      boardMetric('a', 'green'),
      boardMetric('b', 'amber'),
      boardMetric('c', 'red'),
      boardMetric('d', 'na', null),
      boardMetric('e', 'na', null),
    ];
    const { basis } = computeGoNoGo(rows);
    expect(basis.termsMeasured).toBe(3);
    expect(basis.excluded).toHaveLength(2);
    expect(basis.termsMeasured + basis.excluded.length).toBe(basis.termsTotal);
    expect(basis.termsTotal).toBe(rows.length);
    expect(basis.terms).toHaveLength(basis.termsMeasured);
  });

  it('names the excluded terms so the reader can see what was dropped', () => {
    const { basis } = computeGoNoGo([
      boardMetric('a', 'green'),
      boardMetric('dropped', 'na', null),
    ]);
    expect(basis.excluded).toEqual(['label-dropped']);
    expect(basis.terms).toEqual(['label-a']);
  });

  it('flags fabricated only when nothing was measured', () => {
    expect(computeGoNoGo([boardMetric('a', 'na', null)]).basis.fabricated).toBe(true);
    expect(computeGoNoGo([boardMetric('a', 'green')]).basis.fabricated).toBe(false);
  });
});

// ───────── the real FinOps rows are the ones that used to drive it ─────────

describe('the FinOps contract rows', () => {
  it('still bands three BOARD rows red off unmeasured literals', () => {
    // The precondition. If this ever stops being true the suppression below is moot and
    // this file should be re-read rather than deleted.
    const board = finopsRows().filter(r => r.tier === 'board');
    expect(board).toHaveLength(4);
    expect(board.every(r => r.actualMeasured === false)).toBe(true);
    expect(board.filter(r => r.rag === 'red')).toHaveLength(3);
  });

  it('issues NO GO from those literals when they are NOT suppressed', () => {
    // Exactly the defect: a board verdict derived from seven typed-in numbers.
    const board = finopsRows().filter(r => r.tier === 'board');
    expect(computeGoNoGo(board).verdict).toBe('no-go');
  });

  it('issues no verdict at all once they are suppressed', () => {
    const board = suppressUnmeasuredActuals(finopsRows()).filter(r => r.tier === 'board');
    expect(board.every(r => r.rag === 'na')).toBe(true);
    expect(board.every(r => r.actual === null)).toBe(true);
    expect(board.every(r => r.variancePct === null)).toBe(true);
    const { verdict, basis } = computeGoNoGo(board);
    expect(verdict).toBe('unknown');
    expect(basis.termsMeasured).toBe(0);
    expect(basis.termsTotal).toBe(4);
  });

  it('counts a row that IS wired to a source', () => {
    // What useLiveMetrics does when a live patch lands: flip actualMeasured, keep the
    // computed rag. The suppression must leave that row alone.
    const patched = finopsRows().map(r =>
      r.id === 'finops.ai-roi' ? { ...r, actualMeasured: true } : r,
    );
    const board = suppressUnmeasuredActuals(patched).filter(r => r.tier === 'board');
    const measured = board.filter(r => r.rag !== 'na');
    expect(measured.map(r => r.id)).toEqual(['finops.ai-roi']);
    const { verdict, basis } = computeGoNoGo(board);
    expect(basis.termsMeasured).toBe(1);
    expect(basis.termsTotal).toBe(4);
    // One measured red is not three, so it is 'review' rather than NO GO — and it is
    // certainly not GO, because three terms are unmeasured.
    expect(verdict).toBe('review');
    expect(verdict).not.toBe('go');
  });

  it('leaves the TARGETS published — a target is a real committed artefact', () => {
    const board = suppressUnmeasuredActuals(finopsRows()).filter(r => r.tier === 'board');
    expect(board.every(r => typeof r.target === 'number')).toBe(true);
    expect(board.every(r => typeof r.expected === 'number')).toBe(true);
  });
});

// ──────────────────── the column that said "Target" ────────────────────

describe('MetricsTable expected/target', () => {
  it('headers the column with what the cell actually holds', () => {
    const html = renderToStaticMarkup(createElement(MetricsTable, { metrics: [] }));
    expect(html).toContain('>Expected<');
    expect(html).not.toContain('>Target<');
  });

  it('prints `expected`, and discloses a divergent `target` on hover', () => {
    // audit.mttr is the live divergence among this table's own callers:
    // expected = the MTTR threshold, target = 60% of it.
    const mttr = auditMetricRows(undefined).find(r => r.id === 'audit.mttr');
    expect(mttr).toBeDefined();
    expect(mttr!.target).not.toBe(mttr!.expected);

    const title = expectedTitle(mttr!);
    expect(title).toBeDefined();
    expect(title).toContain('plan baseline');
    expect(title).toContain('committed target');

    const html = renderToStaticMarkup(
      createElement(MetricsTable, { metrics: [mttr!] }),
    );
    expect(html).toContain(String(mttr!.expected));
    expect(html).toContain('committed target');
  });

  it('adds no tooltip when the two coincide — restating a visible number teaches nothing', () => {
    expect(expectedTitle(boardMetric('same', 'green'))).toBeUndefined();
    expect(
      expectedTitle({ ...boardMetric('same', 'green'), expected: 5, target: 5 }),
    ).toBeUndefined();
    expect(
      expectedTitle({ ...boardMetric('same', 'green'), expected: 5, target: null }),
    ).toBeUndefined();
    expect(
      expectedTitle({ ...boardMetric('same', 'green'), expected: null, target: 5 }),
    ).toBeUndefined();
  });

  it('discloses the divergent FinOps targets too', () => {
    const rows = finopsRows();
    const investment = rows.find(r => r.id === 'finops.investment-pct')!;
    const perTask = rows.find(r => r.id === 'finops.cost-per-task')!;
    expect(investment.expected).toBe(0.05);
    expect(investment.target).toBe(0.035);
    expect(perTask.expected).toBe(0.12);
    expect(perTask.target).toBe(0.1);
    expect(expectedTitle(investment)).toContain('committed target');
    expect(expectedTitle(perTask)).toContain('committed target');
  });
});

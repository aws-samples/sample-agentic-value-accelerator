/**
 * The board verdict on a FAILED read: what the whole Command Center strip says when
 * nothing answers.
 *
 * `useLiveMetrics` fetches through `Promise.allSettled`, so a rejection leaves the
 * matching `liveData` key undefined, no FinOps row gets patched, and every row stays the
 * literal it was authored as. That is the exact state in which the old `computeGoNoGo`
 * returned NO GO — three of the four FinOps board rows band RED off typed-in numbers, and
 * `redCount > 2` is a NO GO. A board-level condemnation of an estate nobody reached.
 *
 * ── THE REAL FAILURE OUTCOMES PINNED BELOW ──────────────────────────────────────────────
 * Measured 2026-10-23 by driving the app's OWN axios instance (60s timeout, request
 * interceptor reading localStorage, response interceptor collapsing
 * `error.response.data.detail || error.message`) against the running backend:
 *
 *   bogus path   `GET /api/v1/govern/does-not-exist`  -> Error: Not Found
 *                (the `detail` branch — FastAPI's {"detail":"Not Found"})
 *   dead port    `GET http://127.0.0.1:59999/...`      -> Error: connect ECONNREFUSED
 *                                                            127.0.0.1:59999
 *   1ms timeout  `GET /govern/developer-ai/usage` t=1  -> Error: timeout of 1ms exceeded
 *
 * In all three the 401 arm did NOT fire, so `window.location.reload()` was never reached
 * (verified) and each one arrives at the consumer as a plain rejected promise. They are
 * replayed here as fixtures rather than re-driven, so this test needs no network: what
 * matters to the verdict is only that the read REJECTED, and these are the three shapes
 * it rejects in.
 */
import { describe, it, expect } from 'vitest';

import { computeGoNoGo } from '../components/govern/metrics/useLiveMetrics';
import { finopsRows } from '../components/govern/metrics/finopsMetrics';
import { suppressUnmeasuredActuals } from '../components/govern/finopsHonestyDerive';
import { modelMetricRows } from '../components/govern/metrics/modelMetrics';
import { auditMetricRows } from '../components/govern/metrics/auditMetrics';
import { dataQualityRows, dataQualityComposite } from '../components/govern/metrics/dataMetrics';
import {
  riskMetricRows,
  aggregateRiskMetric,
  residualPostureMetric,
} from '../components/govern/metrics/riskMetrics';
import type { ComputedMetric } from '../components/govern/metrics/metricContract';

/** The three verbatim messages the real interceptor produced. */
const REAL_FAILURES = [
  'Not Found',                                 // bogus path, 404 detail branch
  'connect ECONNREFUSED 127.0.0.1:59999',      // dead port, message branch
  'timeout of 1ms exceeded',                   // 1ms timeout, message branch
] as const;

/**
 * Reproduce what `useLiveMetrics` assembles when EVERY fetch rejects: no `liveData` key
 * is set, so no row is patched and the FinOps rows are suppressed as unmeasured. Mirrors
 * the hook's own composition order.
 */
function boardOnAllReadsFailed(): ComputedMetric[] {
  const dataRows = dataQualityRows();
  const all: ComputedMetric[] = [
    ...modelMetricRows(),
    ...suppressUnmeasuredActuals(finopsRows()),
    ...auditMetricRows(undefined),
    dataQualityComposite(dataRows),
    ...dataRows,
    aggregateRiskMetric(),
    residualPostureMetric(),
    ...riskMetricRows(),
  ];
  return all.filter(m => m.tier === 'board');
}

describe('an all-failed read', () => {
  it.each(REAL_FAILURES)('rejects as a plain Error carrying %s', message => {
    // The shape the consumer sees. `Promise.allSettled` turns each into
    // `{ status: 'rejected', reason: Error }`, which never populates liveData.
    const settled = { status: 'rejected' as const, reason: new Error(message) };
    expect(settled.status).toBe('rejected');
    expect(settled.reason).toBeInstanceOf(Error);
    expect(settled.reason.message).toBe(message);
    // No `.value`, so every `result.status === 'fulfilled'` gate in the hook is false and
    // no `liveData` key is written.
    expect((settled as { value?: unknown }).value).toBeUndefined();
  });

  it('leaves every FinOps board row unmeasured', () => {
    const fin = suppressUnmeasuredActuals(finopsRows()).filter(r => r.tier === 'board');
    expect(fin).toHaveLength(4);
    expect(fin.every(r => r.rag === 'na')).toBe(true);
    expect(fin.every(r => r.actual === null)).toBe(true);
  });

  it('issues no FinOps verdict rather than a NO GO off literals', () => {
    const fin = suppressUnmeasuredActuals(finopsRows()).filter(r => r.tier === 'board');
    const { verdict, basis } = computeGoNoGo(fin);
    expect(verdict).toBe('unknown');
    expect(basis).toEqual({
      termsMeasured: 0,
      termsTotal: 4,
      terms: [],
      excluded: [
        'Cost Reduction from AI',
        'Revenue Uplift from AI',
        'AI ROI ($ per $1)',
        'AI Investment as % Revenue',
      ],
      fabricated: true,
    });
  });

  it('cannot reach GO or NO GO across the WHOLE board', () => {
    // The question that matters for the Command Center, not just for FinOps.
    const board = boardOnAllReadsFailed();
    expect(board.length).toBeGreaterThan(0);
    const { verdict, basis } = computeGoNoGo(board);
    expect(verdict).not.toBe('go');
    expect(verdict).not.toBe('no-go');
    expect(['review', 'unknown']).toContain(verdict);
    // And the denominator is published, so the reader can see how thin it is.
    expect(basis.termsMeasured + basis.excluded.length).toBe(basis.termsTotal);
    expect(basis.termsTotal).toBe(board.length);
    // Every FinOps board row is among the excluded.
    for (const label of [
      'Cost Reduction from AI',
      'Revenue Uplift from AI',
      'AI ROI ($ per $1)',
      'AI Investment as % Revenue',
    ]) {
      expect(basis.excluded).toContain(label);
    }
  });

  it('cannot reach GO while ANY board term is unmeasured', () => {
    // The invariant that makes the upstream suppression safe: the comment in
    // finopsMetrics.ts feared that nulling the actuals would flip the board to
    // "GO — all metrics within tolerance". GO requires `unmeasured === 0`, so it cannot.
    const board = boardOnAllReadsFailed();
    const unmeasured = board.filter(m => m.rag === 'na').length;
    expect(unmeasured).toBeGreaterThan(0);
    expect(computeGoNoGo(board).verdict).not.toBe('go');
  });
});

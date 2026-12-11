/**
 * THE CONSUMER SIDE OF "AN UNMEASURED LATENCY IS NOT 0ms".
 *
 * `GatewayMetric.target_execution_time_avg_ms` was `float = 0.0` on the backend, and
 * `avgMeasured` filters its population with `typeof v === 'number'` — which 0.0 passes.
 * So every gateway was in the population, `measured === total` by construction, and the
 * coverage line under the tile could only ever read "81 of 81 gateways measured".
 *
 * Measured by me 2026-11-02 in us-east-1, two reads with their methods: paginated
 * `list_metrics` says 81 gateway-dimensioned keys EXIST, 81 with a Latency series, 37
 * Duration, 6 TargetExecutionTime; a live `_fetch_gateway_metrics(days=7)` says how many
 * held a DATAPOINT in the rendered window — latency 73 of 81, duration 29 of 81,
 * target-exec 0 of 81. So "Avg Target Exec" rendered a literal 0.0 ms, and "Avg Duration"
 * 3364.86 ms where the 29 gateways that answered averaged 9398.39 ms.
 *
 * WHY THESE TESTS AND NOT `tsc`. Both halves of this defect are invisible to the
 * typechecker: `x || 0` and a `typeof` filter that accepts 0 are both perfectly typed.
 * Only a VALUE assertion stops them returning, so each test below asserts the number the
 * old code produced ALONGSIDE the number the new code produces — a fixture where the two
 * agree proves nothing.
 *
 * The backend half is gated in
 * backend/tests/test_govern_agentcore_unmeasured_latency.py.
 */

import { describe, it, expect } from 'vitest';

import {
  avgCoverageSub,
  avgMeasured,
  nullableNum,
  toResourceChartRow,
} from '../components/govern/AgentCoreObservability';

/**
 * Exactly what the old float-defaulted wire handed this component. The explicit
 * `reduce<number>` is needed because the accumulator would otherwise widen to
 * `number | null | undefined` — which is itself a small demonstration of why `|| 0` on a
 * nullable series is so easy to write: the shape of the expression looks total.
 */
const naiveMean = (values: (number | null | undefined)[]) =>
  values.reduce<number>((sum, v) => sum + (v || 0), 0) / values.length;

describe('avgMeasured excludes unmeasured contributors from BOTH sides of the fraction', () => {
  // The live shape in miniature: one gateway published a TargetExecutionTime series, three
  // did not. 80 / 1 is the measurement; 80 / 4 is the fabrication.
  const targetExec = [80, null, null, null];

  it('averages over the measured population only', () => {
    expect(avgMeasured(targetExec).value).toBe(80);
  });

  it('and the old denominator produced a DIFFERENT, flatteringly fast number', () => {
    // The guard against a degenerate fixture: if these two were equal the test above would
    // pass against the defect.
    expect(naiveMean(targetExec)).toBe(20);
    expect(avgMeasured(targetExec).value).not.toBe(naiveMean(targetExec));
  });

  it('reports the three-bucket split so the tile can publish its denominator', () => {
    expect(avgMeasured(targetExec)).toEqual({ value: 80, measured: 1, total: 4, missing: 3 });
    // measured + missing === total, the invariant this repo states everywhere.
    const a = avgMeasured(targetExec);
    expect(a.measured + a.missing).toBe(a.total);
  });

  it('returns null — not 0 — when nothing was measured at all', () => {
    const a = avgMeasured([null, undefined, null]);
    expect(a.value).toBeNull();
    expect(a.measured).toBe(0);
    // `0` here would claim the fastest latency physically possible over a read that
    // measured nothing.
    expect(a.value).not.toBe(0);
  });

  it('keeps a MEASURED zero in the population, which is the half one keystroke away', () => {
    // A truthiness filter (`values.filter(Boolean)`) passes every assertion above and
    // fails this one. That is the whole reason the filter is `typeof === 'number'`.
    expect(avgMeasured([0, 100]).value).toBe(50);
    expect(avgMeasured([0, 100]).measured).toBe(2);
    expect(avgMeasured([0]).value).toBe(0);
    expect(avgMeasured([0]).missing).toBe(0);
  });
});

describe('the coverage sub-line can actually report a shortfall', () => {
  it('names both numbers and the gap when coverage is partial', () => {
    expect(avgCoverageSub(avgMeasured([80, null, null, null]), 'gateways'))
      .toBe('1 of 4 gateways measured · 3 unmeasured');
  });

  it('says N of N when coverage is genuinely complete — a caveat that does not apply is its own dishonesty', () => {
    expect(avgCoverageSub(avgMeasured([10, 20]), 'stores')).toBe('2 of 2 stores measured');
  });

  it('with the OLD wire (0.0 for unmeasured) this line was structurally unfailable', () => {
    // Pins the defect itself: the pre-fix payload for the same four gateways.
    const asTheWireUsedToBe = [80, 0, 0, 0];
    expect(avgCoverageSub(avgMeasured(asTheWireUsedToBe), 'gateways'))
      .toBe('4 of 4 gateways measured');
    expect(avgMeasured(asTheWireUsedToBe).missing).toBe(0);
  });
});

describe('nullableNum keeps the runtime null visible where the type says it cannot be', () => {
  it('passes a measured zero through and converts undefined to null', () => {
    expect(nullableNum(0)).toBe(0);
    expect(nullableNum(12.5)).toBe(12.5);
    expect(nullableNum(null)).toBeNull();
    expect(nullableNum(undefined)).toBeNull();
  });

  it('is not truthiness — the trap that would silently drop every measured zero', () => {
    expect(nullableNum(0)).not.toBeNull();
  });
});

describe('toResourceChartRow draws no bar for an unmeasured family', () => {
  it('carries null through instead of a zero-height bar', () => {
    const row = toResourceChartRow({ name: 'runtime-a', cpu_vcpu_hours: 2, memory_gb_hours: null });
    expect(row).toEqual({ name: 'runtime-a', cpu: 2, memory: null });
    // `|| 0` produced this instead, inside a card badged `LiveDataBadge source="CloudWatch"`.
    expect(row.memory).not.toBe(0);
  });

  it('keeps a MEASURED zero as a real zero', () => {
    expect(toResourceChartRow({ name: 'idle', cpu_vcpu_hours: 0, memory_gb_hours: 0 }))
      .toEqual({ name: 'idle', cpu: 0, memory: 0 });
  });

  it('still rounds measured values to 2dp and still truncates long names', () => {
    const row = toResourceChartRow({
      name: 'a-very-long-resource-name-indeed',
      cpu_vcpu_hours: 1.23456,
      memory_gb_hours: 9.87654,
    });
    expect(row.cpu).toBe(1.23);
    expect(row.memory).toBe(9.88);
    expect(row.name).toBe('a-very-long-resource...');
  });

  it('falls back to the resource dimension, then to Unknown', () => {
    expect(toResourceChartRow({ resource: 'r-1' }).name).toBe('r-1');
    expect(toResourceChartRow({}).name).toBe('Unknown');
    // An absent family is null on both, never 0.
    expect(toResourceChartRow({}).cpu).toBeNull();
    expect(toResourceChartRow({}).memory).toBeNull();
  });
});

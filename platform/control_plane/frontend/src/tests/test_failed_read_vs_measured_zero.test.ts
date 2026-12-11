/**
 * THE FAILED READ vs THE MEASURED ZERO.
 *
 * Every assertion here guards one defect class: a read that FAILED rendering
 * identically to a read that SUCCEEDED and found nothing. The two are opposite
 * findings — "the estate is clean" versus "nobody looked" — and in this module they
 * were pixel-identical on four surfaces:
 *
 *   1. `DeveloperAiUsageView` caught the anomalies rejection into `[]`, printed
 *      "0 detected" and "No anomalies detected", and badged the panel from the USAGE
 *      payload's `live` flag. A dead detector produced a reassuring all-clear under a
 *      green Live badge.
 *   2. `KnowledgeSources` wrapped all five fetches in per-promise swallow-to-empty, so
 *      a total outage rendered four bold zeros, the Live badges were gated on
 *      `length > 0` (rows, not success), and the enclosing try/catch — hence
 *      `setError` and the whole error branch — was unreachable.
 *   3. `DataReadiness` abbreviated both chart axes with `name.split(' ').pop()`, which
 *      is a collision rather than a shortening.
 *   4. `DataGovernanceLanding` tested `chartData[0]?.isLive`, so an EMPTY array read
 *      "SAMPLE" regardless of what the response said.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies
 * cannot be rendered. The derivations are extracted into pure functions precisely so
 * these rules are verifiable — the established pattern in this module.
 */

import { describe, it, expect } from 'vitest';
import {
  settle,
  sourceRows,
  filterRows,
  measuredCount,
  anyMeasured,
  allReadsFailed,
  failedSourceNames,
  chartProvenance,
  READINESS_SHORT_LABELS,
  readinessShortLabel,
  readinessChartData,
  fullNameTooltipLabel,
  type ReadOutcome,
} from '../components/govern/data/dataGovernanceDerive';
import {
  deriveAnomalyFeed,
  anomalyCount,
  anomalyRows,
  type AnomaliesRead,
} from '../components/govern/developerAiAnomalyDerive';
import type { DeveloperAiAnomaly } from '../api/client';

// ─────────────────────── settle: the outcome must survive ───────────────────────

describe('settle', () => {
  it('keeps a successful payload', async () => {
    const out = await settle(Promise.resolve({ databases: [{ name: 'algo_data' }] }));
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.value.databases).toHaveLength(1);
  });

  it('keeps the failure instead of substituting an empty shape', async () => {
    const out = await settle(Promise.reject(new Error('Network Error')));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toBe('Network Error');
  });

  it('never rejects, so a partial outage cannot blank the sources that answered', async () => {
    const results = await Promise.all([
      settle(Promise.resolve({ workgroups: [] })),
      settle(Promise.reject(new Error('503'))),
    ]);
    expect(results.map(r => r.ok)).toEqual([true, false]);
  });
});

// ─────────────────── sourceRows: failure vs measured zero ───────────────────

describe('sourceRows / measuredCount — the core distinction', () => {
  type RegPayload = { registrations: { id: string }[] };
  const ok: ReadOutcome<RegPayload> = { ok: true, value: { registrations: [] } };
  const failed: ReadOutcome<RegPayload> = { ok: false, error: 'connect ECONNREFUSED' };
  // Annotating the extractor's parameter pins the payload generic. Without it, TS
  // narrows `failed` to its `{ ok: false }` arm, which has no `value` to infer from.
  const readRegs = (o: ReadOutcome<RegPayload> | null) =>
    sourceRows(o, (p: RegPayload) => p.registrations);

  it('an EMPTY BUT SUCCESSFUL read is a measured zero: count 0, measured true', () => {
    const s = readRegs(ok);
    expect(s.measured).toBe(true);
    expect(measuredCount(s)).toBe(0);
    expect(s.error).toBeNull();
  });

  it('a FAILED read is not a zero: count null, measured false, error retained', () => {
    const s = readRegs(failed);
    expect(s.measured).toBe(false);
    expect(measuredCount(s)).toBeNull();
    expect(s.error).toBe('connect ECONNREFUSED');
  });

  it('the two states are DISTINGUISHABLE — this is the whole defect', () => {
    const empty = readRegs(ok);
    const broken = readRegs(failed);
    // Both have zero rows. The old code rendered `rows.length` and could not tell them apart.
    expect(empty.rows.length).toBe(broken.rows.length);
    // The counts the UI actually prints must differ.
    expect(measuredCount(empty)).not.toBe(measuredCount(broken));
    expect(empty.measured).not.toBe(broken.measured);
  });

  it('an in-flight read (null) is neither measured nor an error', () => {
    const s = sourceRows(null, (p: { registrations: { id: string }[] }) => p.registrations);
    expect(s.measured).toBe(false);
    expect(s.error).toBeNull();
    expect(measuredCount(s)).toBeNull();
  });

  it('a successful payload that omits the array is still MEASURED — the service spoke', () => {
    const s = sourceRows({ ok: true, value: {} as { registrations?: { id: string }[] } }, p => p.registrations);
    expect(s.measured).toBe(true);
    expect(measuredCount(s)).toBe(0);
  });

  it('a measured NON-zero count is reported as-is', () => {
    const s = sourceRows({ ok: true, value: { workgroups: [{ state: 'ENABLED' }, { state: 'ENABLED' }] } }, p => p.workgroups);
    expect(measuredCount(s)).toBe(2);
  });
});

describe('filterRows', () => {
  it('filtering to zero rows does NOT un-measure the read', () => {
    // Three workgroups, none ENABLED: a real measurement of zero enabled workgroups.
    const s = filterRows(
      sourceRows({ ok: true, value: { workgroups: [{ state: 'DISABLED' }, { state: 'DISABLED' }] } }, p => p.workgroups),
      w => w.state === 'ENABLED',
    );
    expect(s.measured).toBe(true);
    expect(measuredCount(s)).toBe(0);
  });

  it('filtering a failed read keeps it unmeasured', () => {
    const s = filterRows(
      sourceRows({ ok: false, error: 'timeout' } as ReadOutcome<{ workgroups: { state: string }[] }>, p => p.workgroups),
      w => w.state === 'ENABLED',
    );
    expect(s.measured).toBe(false);
    expect(measuredCount(s)).toBeNull();
  });
});

// ─────────────── outage detection: makes the error branch reachable ───────────────

describe('allReadsFailed / anyMeasured / failedSourceNames', () => {
  const okEmpty = sourceRows({ ok: true, value: [] as number[] }, p => p);
  const broken = sourceRows({ ok: false, error: 'boom' } as ReadOutcome<number[]>, p => p);

  it('fires when EVERY read failed — the reachable total-outage branch', () => {
    expect(allReadsFailed([broken, broken, broken])).toBe(true);
  });

  it('does NOT fire when a read succeeded but was empty — an empty account is not an outage', () => {
    expect(allReadsFailed([okEmpty, okEmpty, okEmpty])).toBe(false);
    expect(allReadsFailed([okEmpty, broken])).toBe(false);
  });

  it('does NOT fire mid-load, so an in-flight page cannot flash an outage banner', () => {
    const inflight = sourceRows(null, (p: number[]) => p);
    expect(allReadsFailed([inflight, inflight])).toBe(false);
  });

  it('anyMeasured separates "something answered" from "nothing answered"', () => {
    expect(anyMeasured([okEmpty, broken])).toBe(true);
    expect(anyMeasured([broken, broken])).toBe(false);
  });

  it('names only the sources that failed, so a partial outage is specific', () => {
    expect(
      failedSourceNames([
        { label: 'Glue Databases', source: okEmpty },
        { label: 'Athena Workgroups', source: broken },
        { label: 'Bedrock Knowledge Bases', source: broken },
      ]),
    ).toEqual(['Athena Workgroups', 'Bedrock Knowledge Bases']);
  });
});

// ─────────────── anomaly feed: never borrow a sibling's liveness ───────────────

const anomaly = (overrides: Partial<DeveloperAiAnomaly> = {}): DeveloperAiAnomaly =>
  ({ anomaly_type: 'spend-spike', severity: 'high', description: 'x', ...overrides }) as DeveloperAiAnomaly;

describe('deriveAnomalyFeed — a dead detector must not read as an all-clear', () => {
  it('a FAILED read is `unavailable`, with a null count — never "0 detected"', () => {
    const state = deriveAnomalyFeed({ ok: false });
    expect(state.kind).toBe('unavailable');
    expect(anomalyCount(state)).toBeNull();
    expect(anomalyRows(state)).toEqual([]);
  });

  it('a SUCCESSFUL empty scan is `answered` with a measured 0', () => {
    const state = deriveAnomalyFeed({ ok: true, payload: { anomalies: [], live: true, source: 'cloudwatch' } });
    expect(state.kind).toBe('answered');
    expect(anomalyCount(state)).toBe(0);
    if (state.kind === 'answered') expect(state.live).toBe(true);
  });

  it('the failed and the empty-but-measured states are DISTINGUISHABLE', () => {
    const broken = deriveAnomalyFeed({ ok: false });
    const cleanScan = deriveAnomalyFeed({ ok: true, payload: { anomalies: [], live: true, source: 'cloudwatch' } });
    expect(anomalyRows(broken)).toEqual(anomalyRows(cleanScan)); // both empty
    expect(anomalyCount(broken)).not.toBe(anomalyCount(cleanScan)); // but the printed count differs
    expect(broken.kind).not.toBe(cleanScan.kind);
  });

  it('liveness comes from the ANOMALIES payload, not from a sibling usage response', () => {
    // The page badge is gated on the usage payload's flag. A usage read that is live
    // cannot make this panel live: the only input here is the anomalies payload.
    const state = deriveAnomalyFeed({ ok: true, payload: { anomalies: [], live: false, source: 'seed' } });
    if (state.kind !== 'answered') throw new Error('expected answered');
    expect(state.live).toBe(false);
    expect(state.source).toBe('seed');
  });

  it('an ABSENT `live` field is not a claim of liveness', () => {
    const state = deriveAnomalyFeed({
      ok: true,
      payload: { anomalies: [], source: 'cloudwatch' } as unknown as { anomalies: DeveloperAiAnomaly[]; live: boolean; source: string },
    });
    if (state.kind !== 'answered') throw new Error('expected answered');
    expect(state.live).toBe(false);
  });

  it('in flight (null) is `loading`, with no count — not zero', () => {
    const state = deriveAnomalyFeed(null);
    expect(state.kind).toBe('loading');
    expect(anomalyCount(state)).toBeNull();
  });

  it('carries rows and the payload note through', () => {
    const state = deriveAnomalyFeed({
      ok: true,
      payload: { anomalies: [anomaly(), anomaly()], live: true, source: 'cloudwatch', note: 'paging bounded to 720h' },
    });
    expect(anomalyCount(state)).toBe(2);
    if (state.kind === 'answered') expect(state.note).toBe('paging bounded to 720h');
  });

  it('a missing anomalies array on a successful read is a measured 0, not a crash', () => {
    const state = deriveAnomalyFeed({
      ok: true,
      payload: { live: true, source: 'cloudwatch' } as unknown as { anomalies: DeveloperAiAnomaly[]; live: boolean; source: string },
    });
    expect(anomalyCount(state)).toBe(0);
  });

  it('every non-answered state yields a null count — no path prints a fabricated zero', () => {
    const reads: (AnomaliesRead | null)[] = [null, { ok: false }];
    for (const read of reads) expect(anomalyCount(deriveAnomalyFeed(read))).toBeNull();
  });
});

// ─────────────── chart provenance: not element zero's flag ───────────────

describe('chartProvenance — an empty array is not evidence of "sample"', () => {
  it('reports live when the RESPONSE said live and there are rows', () => {
    expect(chartProvenance({ loading: false, live: true, hasRows: true })).toBe('live');
  });

  it('reports sample when the response said not-live', () => {
    expect(chartProvenance({ loading: false, live: false, hasRows: true })).toBe('sample');
  });

  it('an absent `live` flag is not a claim of liveness', () => {
    expect(chartProvenance({ loading: false, live: undefined, hasRows: true })).toBe('sample');
  });

  it('reports pending while in flight, so the first paint cannot claim sample data', () => {
    expect(chartProvenance({ loading: true, live: true, hasRows: true })).toBe('pending');
    expect(chartProvenance({ loading: true, live: false, hasRows: false })).toBe('pending');
  });

  it('a live response with nothing to plot falls back to sample rows, and says so', () => {
    // This is the branch the memos take: live but empty => seeded sample rows are
    // rendered, so the chip must describe the rows actually on screen.
    expect(chartProvenance({ loading: false, live: true, hasRows: false })).toBe('sample');
  });
});

// ─────────────── readiness axis labels: distinct, and never wrong ───────────────

describe('readinessShortLabel — the `split(" ").pop()` collision', () => {
  const CONTROL_DIMENSIONS = [
    { id: 'protection', name: 'Data Protection' },
    { id: 'pii', name: 'PII Coverage' },
    { id: 'audit', name: 'Audit Trail' },
    { id: 'compliance', name: 'Compliance Posture' },
    { id: 'security', name: 'Security Posture' },
    { id: 'access', name: 'Access Governance' },
    { id: 'quality', name: 'Data Quality' },
  ];
  const MATURITY_DIMENSIONS = [
    { id: 'data-maturity', name: 'Data Maturity' },
    { id: 'use-case-readiness', name: 'Use Case Data Readiness' },
    { id: 'agent-data-integration', name: 'Agent Data Integration' },
  ];
  const ALL = [...CONTROL_DIMENSIONS, ...MATURITY_DIMENSIONS];

  it('the two fixtures ARE the real label table, in both directions', () => {
    /**
     * THE HOLE THIS CLOSES, found by audit 2026-11-05 and mutation-confirmed.
     *
     * Every distinctness assertion below compares a Set's size against the length of the
     * SAME list it was built from — `new Set(labels).size === CONTROL_DIMENSIONS.length`.
     * So deleting a dimension shrinks both sides together and the test stays green with
     * that dimension no longer checked for collisions. Two of these ten ids are the
     * `Compliance Posture` / `Security Posture` pair whose collision this whole describe
     * block exists to prevent, so the deletion that hides the defect is one line.
     *
     * `READINESS_SHORT_LABELS` is the independent population — it is the table the
     * component actually renders from — so the fixtures are now pinned to it rather than
     * to memory. The REVERSE direction is the one that matters: a new dimension added to
     * the source without being added here would otherwise never be collision-checked.
     */
    expect(ALL.map(d => d.id).sort()).toEqual(Object.keys(READINESS_SHORT_LABELS).sort());
    // ...and the split between the two ladders is not arbitrary: control readiness is
    // 0-100, adoption maturity is 0-5, and they are charted separately.
    expect(CONTROL_DIMENSIONS).toHaveLength(7);
    expect(MATURITY_DIMENSIONS).toHaveLength(3);
  });

  it('reproduces the collision the old abbreviation produced', () => {
    // Documenting the defect: the two Posture dimensions were indistinguishable.
    const oldLabel = (name: string) => name.split(' ').pop();
    expect(oldLabel('Compliance Posture')).toBe(oldLabel('Security Posture'));
    expect(oldLabel('Use Case Data Readiness')).toBe('Readiness');
  });

  it('every control-readiness label is distinct', () => {
    const labels = CONTROL_DIMENSIONS.map(readinessShortLabel);
    expect(new Set(labels).size).toBe(CONTROL_DIMENSIONS.length);
  });

  it('every label across BOTH ladders is distinct', () => {
    const labels = ALL.map(readinessShortLabel);
    expect(new Set(labels).size).toBe(ALL.length);
  });

  it('the whole label table is collision-free, so adding a dupe fails the build', () => {
    const values = Object.values(READINESS_SHORT_LABELS);
    expect(new Set(values).size).toBe(values.length);
  });

  it('never emits the ambiguous labels "Posture" or "Readiness"', () => {
    const labels = ALL.map(readinessShortLabel);
    expect(labels).not.toContain('Posture');
    expect(labels).not.toContain('Readiness');
  });

  it('distinguishes Compliance Posture from Security Posture', () => {
    expect(readinessShortLabel({ id: 'compliance', name: 'Compliance Posture' })).toBe('Compliance');
    expect(readinessShortLabel({ id: 'security', name: 'Security Posture' })).toBe('Security');
  });

  it('falls back to the FULL name for an unknown id — long is survivable, wrong is not', () => {
    expect(readinessShortLabel({ id: 'brand-new-dimension', name: 'Model Lineage Posture' }))
      .toBe('Model Lineage Posture');
  });

  it('every dimension name in the module has an explicit entry (no silent fallback today)', () => {
    for (const d of ALL) expect(READINESS_SHORT_LABELS[d.id]).toBeDefined();
  });
});

describe('readinessChartData / fullNameTooltipLabel', () => {
  it('abbreviates the axis while keeping the full name for the tooltip', () => {
    const rows = readinessChartData([
      { id: 'compliance', name: 'Compliance Posture', score: 60, target: 80 },
      { id: 'security', name: 'Security Posture', score: 40, target: 75 },
    ]);
    expect(rows.map(r => r.label)).toEqual(['Compliance', 'Security']);
    expect(rows.map(r => r.fullName)).toEqual(['Compliance Posture', 'Security Posture']);
    expect(rows.map(r => r.score)).toEqual([60, 40]);
    expect(rows.map(r => r.target)).toEqual([80, 75]);
  });

  it('the tooltip recovers the unabbreviated dimension name', () => {
    const rows = readinessChartData([{ id: 'security', name: 'Security Posture', score: 1, target: 2 }]);
    expect(fullNameTooltipLabel('Security', [{ payload: rows[0] }])).toBe('Security Posture');
  });

  it('the tooltip degrades to the axis label rather than throwing', () => {
    expect(fullNameTooltipLabel('Quality', undefined)).toBe('Quality');
    expect(fullNameTooltipLabel('Quality', [])).toBe('Quality');
    expect(fullNameTooltipLabel('Quality', [{}])).toBe('Quality');
  });

  it('a measured score of 0 survives into the chart — 0 is not falsy here', () => {
    const rows = readinessChartData([{ id: 'quality', name: 'Data Quality', score: 0, target: 70 }]);
    expect(rows[0].score).toBe(0);
  });
});

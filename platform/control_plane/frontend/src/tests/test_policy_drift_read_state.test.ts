/**
 * POLICY-REALITY DRIFT: the failed read that rendered as a green measured zero.
 *
 * `PolicyDriftContent` opened its KPI memo with a hand-written all-zero default:
 *
 *     if (!summary) {
 *       return { totalFindings: 0, complianceGap: 0, worstOffender: 'N/A',
 *                severityBreakdown: { critical: 0, high: 0, medium: 0, low: 0 } };
 *     }
 *
 * `summary` is null exactly when the read failed, and those zeros fed tiles whose colour
 * is computed from the value (`total > 0 ? 'warning' : 'success'`). So a dead CloudTrail
 * rendered "0" and "0.0%" in emerald — pixel-identical to the live account, which
 * genuinely scans 2,000 events per 24h window and finds no violations.
 *
 * Verified against the running backend on 2026-10-22:
 *   GET /api/v1/govern/policy-drift/analyze?hours=24
 *   -> live: true, source: "cloudtrail+policy-engine", note: null,
 *      total_events_analyzed: 2000, findings: [], compliance_gap_percentage: 0.0
 *
 * That emerald zero is CORRECT. The identical emerald zero on a failed read was not.
 * Every assertion below pins the two apart.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies
 * cannot be rendered. The derivations live in `policyDriftDerive` precisely so these
 * rules are verifiable — the established pattern in this module.
 */

import { describe, it, expect } from 'vitest';
import {
  settleDriftRead,
  deriveDriftAnalysis,
  deriveDriftOffenders,
  driftFindingRows,
  driftTotalFindings,
  driftComplianceGap,
  driftSeverityBreakdown,
  driftTypeSlices,
  driftOffenderRows,
  driftWorstOffender,
  driftFindingsTileVariant,
  driftGapTileVariant,
  failedDriftReads,
  measuredScanBasis,
  type DriftRead,
} from '../components/govern/policyDriftDerive';
import type {
  DriftAnalysisResponse,
  DriftSummary,
  PolicyDriftFinding,
  WorstOffender,
  WorstOffendersResponse,
} from '../api/client';

// ─────────────────────────── Fixtures ───────────────────────────

const summary = (over: Partial<DriftSummary> = {}): DriftSummary => ({
  total_findings: 0,
  unresolved_findings: 0,
  by_severity: { critical: 0, high: 0, medium: 0, low: 0 },
  by_type: { tier_violation: 0, path_violation: 0, unknown_harness: 0 },
  compliance_gap_percentage: 0,
  worst_offenders: [],
  policies_with_drift: [],
  ...over,
});

/** The live payload, verbatim from the running backend (0 findings over 2,000 events). */
const analysisPayload = (over: Partial<DriftAnalysisResponse> = {}): DriftAnalysisResponse => ({
  findings: [],
  summary: summary(),
  analysis_window_hours: 24,
  total_events_analyzed: 2000,
  last_analysis: '2026-10-23T01:52:57.568859+00:00',
  live: true,
  source: 'cloudtrail+policy-engine',
  note: null,
  ...over,
});

const offendersPayload = (over: Partial<WorstOffendersResponse> = {}): WorstOffendersResponse => ({
  offenders: [],
  analysis_window_hours: 24,
  live: true,
  source: 'cloudtrail+policy-engine',
  note: null,
  ...over,
});

const finding = (over: Partial<PolicyDriftFinding> = {}): PolicyDriftFinding =>
  ({
    finding_id: 'f-1',
    drift_type: 'tier_violation',
    severity: 'critical',
    harness_type: 'github_copilot',
    expected: 'read_only',
    actual: 'InvokeModel executed',
    policy_id: 'p-1',
    evidence: { event_id: 'e-1', event_name: 'InvokeModel', event_source: 'bedrock-runtime.amazonaws.com' },
    detected_at: '2026-10-23T01:00:00Z',
    resolved: false,
    ...over,
  }) as PolicyDriftFinding;

const offender = (over: Partial<WorstOffender> = {}): WorstOffender => ({
  identity: 'jsmith-****',
  identity_type: 'user',
  finding_count: 4,
  critical_count: 1,
  high_count: 2,
  ...over,
});

/** The live measured-zero scan. */
const MEASURED_ZERO = deriveDriftAnalysis({ ok: true, payload: analysisPayload() });
/** The read that never happened. */
const FAILED = deriveDriftAnalysis({ ok: false, error: 'Network Error' });
/** Still in flight. */
const READING = deriveDriftAnalysis(null);

// ─────────────────── settleDriftRead: the outcome must survive ───────────────────

describe('settleDriftRead', () => {
  it('keeps a successful payload', async () => {
    const out = await settleDriftRead(Promise.resolve(analysisPayload()));
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.payload.total_events_analyzed).toBe(2000);
  });

  it('keeps the failure message instead of substituting an empty shape', async () => {
    const out = await settleDriftRead(Promise.reject(new Error('timeout of 60000ms exceeded')));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toBe('timeout of 60000ms exceeded');
  });

  it('never rejects, so one dead endpoint cannot blank the one that answered', async () => {
    // `Promise.all` + a single try/catch discarded a healthy analyze response whenever
    // the offenders call failed. Settling each read keeps the survivor.
    const [a, o] = await Promise.all([
      settleDriftRead(Promise.resolve(analysisPayload())),
      settleDriftRead(Promise.reject(new Error('Not Found'))),
    ]);
    expect(a.ok).toBe(true);
    expect(o.ok).toBe(false);
  });

  it('survives a non-Error rejection', async () => {
    const out = await settleDriftRead(Promise.reject('boom'));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toBe('boom');
  });
});

// ─────────────────── The core distinction ───────────────────

describe('failed read vs measured zero — the whole defect', () => {
  it('reproduces the collision the old default object produced', () => {
    // The old memo, verbatim. Both branches produced the SAME tile inputs.
    const oldKpis = (s: DriftSummary | null) =>
      s === null
        ? { totalFindings: 0, complianceGap: 0, critical: 0 }
        : {
            totalFindings: s.total_findings,
            complianceGap: s.compliance_gap_percentage,
            critical: s.by_severity.critical,
          };
    const oldVariant = (k: { totalFindings: number; critical: number }) =>
      k.critical > 0 ? 'danger' : k.totalFindings > 0 ? 'warning' : 'success';

    expect(oldKpis(null)).toEqual(oldKpis(summary()));
    // And both took the EMERALD branch.
    expect(oldVariant(oldKpis(null))).toBe('success');
    expect(oldVariant(oldKpis(summary()))).toBe('success');
  });

  it('a FAILED read has NO count — never 0', () => {
    expect(driftTotalFindings(FAILED)).toBeNull();
    expect(driftComplianceGap(FAILED)).toBeNull();
    expect(driftSeverityBreakdown(FAILED)).toBeNull();
    expect(driftTypeSlices(FAILED)).toBeNull();
  });

  it('a SUCCESSFUL empty scan is a measured zero: 0 and 0%, and it STAYS 0', () => {
    // A measured 0 is falsy. Any truthiness test here would erase a real measurement —
    // the mirror image of the defect, and just as wrong.
    expect(driftTotalFindings(MEASURED_ZERO)).toBe(0);
    expect(driftComplianceGap(MEASURED_ZERO)).toBe(0);
    expect(driftSeverityBreakdown(MEASURED_ZERO)).toEqual({ critical: 0, high: 0, medium: 0, low: 0 });
    expect(driftTypeSlices(MEASURED_ZERO)).toEqual([]);
  });

  it('the two states are DISTINGUISHABLE in both the number AND the colour', () => {
    expect(driftFindingRows(FAILED)).toEqual(driftFindingRows(MEASURED_ZERO)); // both empty
    expect(driftTotalFindings(FAILED)).not.toBe(driftTotalFindings(MEASURED_ZERO));
    expect(driftFindingsTileVariant(FAILED)).not.toBe(driftFindingsTileVariant(MEASURED_ZERO));
    expect(driftGapTileVariant(FAILED)).not.toBe(driftGapTileVariant(MEASURED_ZERO));
  });

  it('an in-flight read is neither measured nor a failure', () => {
    expect(READING.kind).toBe('reading');
    expect(driftTotalFindings(READING)).toBeNull();
    expect(failedDriftReads(READING, deriveDriftOffenders(null))).toEqual([]);
  });

  it('no non-answered state yields a number — no path prints a fabricated zero', () => {
    for (const state of [READING, FAILED]) {
      expect(driftTotalFindings(state)).toBeNull();
      expect(driftComplianceGap(state)).toBeNull();
      expect(driftTypeSlices(state)).toBeNull();
      expect(driftFindingRows(state)).toEqual([]);
    }
  });

  it('a 200 that omits the summary is ANSWERED but still unmeasured', () => {
    // The service spoke, so this is not an outage — but there is no summary to count,
    // and inventing one is the defect regardless of which side the gap came from.
    const state = deriveDriftAnalysis({
      ok: true,
      payload: { ...analysisPayload(), summary: undefined as unknown as DriftSummary },
    });
    expect(state.kind).toBe('answered');
    expect(driftTotalFindings(state)).toBeNull();
    expect(driftFindingsTileVariant(state)).toBe('muted');
  });
});

// ─────────────────── Tile colour: zero must not be green unless measured ───────────────────

describe('driftFindingsTileVariant', () => {
  const answered = (over: Partial<DriftAnalysisResponse>) =>
    deriveDriftAnalysis({ ok: true, payload: analysisPayload(over) });

  it('unmeasured is slate, never emerald', () => {
    expect(driftFindingsTileVariant(FAILED)).toBe('muted');
    expect(driftFindingsTileVariant(READING)).toBe('muted');
  });

  it('a LIVE measured zero earns emerald — this is the real local account today', () => {
    expect(driftFindingsTileVariant(MEASURED_ZERO)).toBe('success');
  });

  it('a zero the backend flagged as NOT live does not earn emerald', () => {
    // live:false means the backend measured nothing either. Green would be the same
    // false all-clear with a Demo badge pinned to it.
    expect(driftFindingsTileVariant(answered({ live: false }))).toBe('default');
  });

  it('an absent `live` field is not a claim of liveness', () => {
    expect(
      driftFindingsTileVariant(answered({ live: undefined as unknown as boolean })),
    ).toBe('default');
  });

  it('findings escalate: >0 is amber, any critical is rose', () => {
    expect(
      driftFindingsTileVariant(
        answered({ findings: [finding()], summary: summary({ total_findings: 3 }) }),
      ),
    ).toBe('warning');
    expect(
      driftFindingsTileVariant(
        answered({
          summary: summary({
            total_findings: 3,
            by_severity: { critical: 1, high: 0, medium: 0, low: 0 },
          }),
        }),
      ),
    ).toBe('danger');
  });
});

describe('driftGapTileVariant', () => {
  const gap = (compliance_gap_percentage: number, live = true) =>
    driftGapTileVariant(
      deriveDriftAnalysis({
        ok: true,
        payload: analysisPayload({ live, summary: summary({ compliance_gap_percentage }) }),
      }),
    );

  it('unmeasured is slate', () => {
    expect(driftGapTileVariant(FAILED)).toBe('muted');
    expect(driftGapTileVariant(READING)).toBe('muted');
  });

  it('holds the existing thresholds', () => {
    expect(gap(0)).toBe('success');
    expect(gap(5)).toBe('success');
    expect(gap(5.1)).toBe('warning');
    expect(gap(10)).toBe('warning');
    expect(gap(10.1)).toBe('danger');
  });

  it('a clean gap on a non-live payload is not emerald', () => {
    expect(gap(0, false)).toBe('default');
  });

  it('NaN is not a measurement', () => {
    expect(gap(Number.NaN)).toBe('muted');
  });
});

// ─────────────────── Offenders: its own payload's liveness ───────────────────

describe('deriveDriftOffenders / driftWorstOffender', () => {
  it('a FAILED offenders read has no worst offender — not "None"', () => {
    // `offenders[0]?.identity ?? 'None'` asserted the scan found nobody. A failed read
    // is in no position to make that claim.
    const state = deriveDriftOffenders({ ok: false, error: 'Not Found' });
    expect(state.kind).toBe('unavailable');
    expect(driftWorstOffender(state)).toBeNull();
    expect(driftOffenderRows(state)).toEqual([]);
  });

  it('"None" is reachable only from an ANSWERED empty ranking', () => {
    const state = deriveDriftOffenders({ ok: true, payload: offendersPayload() });
    expect(driftWorstOffender(state)?.identity).toBe('None');
  });

  it('reports the top offender from the answered payload', () => {
    const state = deriveDriftOffenders({
      ok: true,
      payload: offendersPayload({ offenders: [offender(), offender({ identity: 'second' })] }),
    });
    expect(driftWorstOffender(state)).toEqual({ identity: 'jsmith-****', identityType: 'user' });
    expect(driftOffenderRows(state)).toHaveLength(2);
  });

  it('liveness comes from the OFFENDERS payload, never the analyze payload', () => {
    // The page badge is gated on analyze. A live analyze cannot certify this panel.
    const state = deriveDriftOffenders({ ok: true, payload: offendersPayload({ live: false, source: 'mock' }) });
    if (state.kind !== 'answered') throw new Error('expected answered');
    expect(state.live).toBe(false);
    expect(state.source).toBe('mock');
    // ...while the sibling analyze read says live.
    if (MEASURED_ZERO.kind !== 'answered') throw new Error('expected answered');
    expect(MEASURED_ZERO.live).toBe(true);
  });

  it('in flight is `reading`, with no worst offender', () => {
    const state = deriveDriftOffenders(null);
    expect(state.kind).toBe('reading');
    expect(driftWorstOffender(state)).toBeNull();
  });
});

// ─────────────────── Provenance carried through ───────────────────

describe('deriveDriftAnalysis provenance', () => {
  it('carries the live triple from the real payload', () => {
    if (MEASURED_ZERO.kind !== 'answered') throw new Error('expected answered');
    expect(MEASURED_ZERO.live).toBe(true);
    expect(MEASURED_ZERO.source).toBe('cloudtrail+policy-engine');
    expect(MEASURED_ZERO.note).toBeNull();
    expect(MEASURED_ZERO.eventsAnalyzed).toBe(2000);
    expect(MEASURED_ZERO.windowHours).toBe(24);
  });

  it('carries the backend degrade note, which the page used to drop entirely', () => {
    const state = deriveDriftAnalysis({
      ok: true,
      payload: analysisPayload({
        live: false,
        source: 'mock',
        note: 'CloudTrail unavailable or cloudtrail:LookupEvents not granted',
      }),
    });
    if (state.kind !== 'answered') throw new Error('expected answered');
    expect(state.note).toBe('CloudTrail unavailable or cloudtrail:LookupEvents not granted');
  });

  it('never substitutes fetch time for the backend analysis timestamp', () => {
    const state = deriveDriftAnalysis({
      ok: true,
      payload: analysisPayload({ last_analysis: null }),
    });
    if (state.kind !== 'answered') throw new Error('expected answered');
    // The old code did `?? new Date().toISOString()`, so a cached result with no
    // timestamp read "0m ago" — a fetch time wearing an analysis time's label.
    expect(state.lastAnalysis).toBeNull();
  });

  it('keeps the error message so the banner can name what broke', () => {
    if (FAILED.kind !== 'unavailable') throw new Error('expected unavailable');
    expect(FAILED.error).toBe('Network Error');
  });
});

// ─────────────────── Outage reporting ───────────────────

describe('failedDriftReads', () => {
  const okOffenders = deriveDriftOffenders({ ok: true, payload: offendersPayload() });
  const badOffenders = deriveDriftOffenders({ ok: false, error: 'Not Found' });

  it('is empty when everything answered, even when everything answered ZERO', () => {
    expect(failedDriftReads(MEASURED_ZERO, okOffenders)).toEqual([]);
  });

  it('does not fire mid-load, so a fresh page cannot flash an outage banner', () => {
    expect(failedDriftReads(READING, deriveDriftOffenders(null))).toEqual([]);
  });

  it('names only the read that failed, so a partial outage is specific', () => {
    expect(failedDriftReads(MEASURED_ZERO, badOffenders).map(f => f.label)).toEqual([
      'Worst offenders (GET /govern/policy-drift/offenders)',
    ]);
    expect(failedDriftReads(FAILED, okOffenders).map(f => f.label)).toEqual([
      'Drift analysis (GET /govern/policy-drift/analyze)',
    ]);
  });

  it('reports both, with each message', () => {
    const out = failedDriftReads(FAILED, badOffenders);
    expect(out).toHaveLength(2);
    expect(out.map(f => f.error)).toEqual(['Network Error', 'Not Found']);
  });
});

// ─────────────────── The measured-zero caption ───────────────────

describe('measuredScanBasis — a zero with a denominator', () => {
  it('states the real events and window for the live account', () => {
    expect(measuredScanBasis(MEASURED_ZERO)).toBe(
      'cloudtrail+policy-engine scanned 2,000 events over the last 24h and reported no violations.',
    );
  });

  it('says so plainly when the payload is not live, rather than claiming a scan', () => {
    const state = deriveDriftAnalysis({
      ok: true,
      payload: analysisPayload({ live: false, source: 'mock' }),
    });
    expect(measuredScanBasis(state)).toBe(
      'mock did not report live detection for the last 24h — see the badge above.',
    );
  });

  it('has NO caption for an unmeasured read — there is no basis to state', () => {
    expect(measuredScanBasis(FAILED)).toBeNull();
    expect(measuredScanBasis(READING)).toBeNull();
  });

  it('degrades the denominator rather than inventing one', () => {
    const state = deriveDriftAnalysis({
      ok: true,
      payload: analysisPayload({
        total_events_analyzed: undefined as unknown as number,
        analysis_window_hours: undefined as unknown as number,
      }),
    });
    expect(measuredScanBasis(state)).toBe(
      'cloudtrail+policy-engine scanned the available events over the analysis window and reported no violations.',
    );
  });
});

// ─────────────────── Rows ───────────────────

describe('driftFindingRows', () => {
  it('returns the answered payload rows', () => {
    const state = deriveDriftAnalysis({
      ok: true,
      payload: analysisPayload({ findings: [finding(), finding({ finding_id: 'f-2' })] }),
    });
    expect(driftFindingRows(state)).toHaveLength(2);
  });

  it('a successful payload missing the array is a measured 0, not a crash', () => {
    const state = deriveDriftAnalysis({
      ok: true,
      payload: { ...analysisPayload(), findings: undefined as unknown as PolicyDriftFinding[] },
    });
    expect(driftFindingRows(state)).toEqual([]);
    expect(driftTotalFindings(state)).toBe(0); // the summary still answered
  });
});

// ─────────────────── Type narrowing sanity ───────────────────

describe('DriftRead discriminant', () => {
  it('a failure carries an error and no payload', () => {
    const read: DriftRead<DriftAnalysisResponse> = { ok: false, error: 'ECONNREFUSED' };
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.error).toBe('ECONNREFUSED');
  });
});

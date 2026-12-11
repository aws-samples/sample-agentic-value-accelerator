/**
 * policyDriftDerive — the Policy-Reality Drift dashboard's read states and KPI gates.
 *
 * THE DEFECT
 * ----------
 * `PolicyDriftContent` fetched `analyze` and `offenders` inside one try/catch and kept
 * only the happy-path values. `summary` therefore stayed `null` whenever the read failed,
 * and the KPI memo answered that with a hand-written all-zero object:
 *
 *     if (!summary) {
 *       return { totalFindings: 0, complianceGap: 0, worstOffender: 'N/A', ...
 *                severityBreakdown: { critical: 0, high: 0, medium: 0, low: 0 } };
 *     }
 *
 * Those zeros then reached tiles whose colour is computed from the value:
 *
 *     variant={critical > 0 ? 'danger' : totalFindings > 0 ? 'warning' : 'success'}
 *     variant={gap > 10 ? 'danger' : gap > 5 ? 'warning' : 'success'}
 *
 * so a dead CloudTrail read rendered **"0" and "0.0%" in emerald** — the same pixels the
 * page shows after genuinely scanning 2,000 events and finding nothing. Three more
 * surfaces joined in: the findings table printed an emerald shield-check over "No drift
 * findings · detection found no violations", the donut printed "No drift findings
 * detected", and the offenders panel printed "No offenders detected". A failed read
 * produced an affirmative clean bill of health on four surfaces at once.
 *
 * "Nobody looked" and "we looked and the estate is clean" are opposite findings. This
 * module makes them different values, so they cannot render the same way.
 *
 * WHAT CHANGED
 * ------------
 *  - Each endpoint is settled on its own (`settleDriftRead`), so one failure cannot
 *    blank the other payload — and each keeps its OWN `live`/`source`/`note` triple
 *    instead of the page borrowing `analyze`'s flag for the offenders panel.
 *  - Every KPI is `number | null`. `null` means unmeasured and is EXCLUDED from the
 *    tile — rendered as an em dash under a slate variant, never as 0 under emerald.
 *  - `success` requires `live === true` as well as a clean value: emerald over a value
 *    the backend itself flagged as seeded is the same lie in a different costume.
 *
 * Extracted as pure functions because vitest here has no jsdom, so component bodies
 * cannot be rendered — the established pattern in this module.
 */

import type {
  DriftAnalysisResponse,
  DriftCountBySeverity,
  DriftSummary,
  DriftType,
  PolicyDriftFinding,
  WorstOffender,
  WorstOffendersResponse,
} from '../../api/client';

// ─────────────────────────── Settling a read ───────────────────────────

/**
 * A settled read. `ok: false` means the CALL failed — it is not a payload of zeroes.
 *
 * The axios client rejects with a real `Error` (`Not Found`, `Network Error`,
 * `timeout of 60000ms exceeded`), so the message is worth keeping and showing.
 */
export type DriftRead<T> = { ok: true; payload: T } | { ok: false; error: string };

/**
 * Settle a promise into a `DriftRead` without ever rejecting.
 *
 * Used instead of `Promise.all` + one try/catch: `Promise.all` rejects on the first
 * failure, so a healthy `analyze` response was discarded whenever `offenders` failed
 * (and vice versa). A partial outage must degrade the panel that failed and only that
 * panel.
 */
export async function settleDriftRead<T>(promise: Promise<T>): Promise<DriftRead<T>> {
  try {
    return { ok: true, payload: await promise };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ─────────────────────────── Read states ───────────────────────────

/**
 * What the drift analysis surfaces should render.
 *
 * `reading` is derived from the read being `null`, which is the `loading && !data` gate
 * expressed as a single value: nothing ever sets the read back to `null`, so a
 * StrictMode double-invoke whose first `.finally` is skipped cannot pin the page on a
 * skeleton forever the way a separate `loading` boolean could.
 *
 * `unavailable` is the state that did not previously exist. It is NOT `answered` with an
 * empty findings list: a measured empty list means CloudTrail was scanned and nothing
 * violated policy, while `unavailable` means nothing was scanned, so no claim about the
 * estate can be made in either direction.
 */
export type DriftAnalysisState =
  | { kind: 'reading' }
  | { kind: 'unavailable'; error: string }
  | {
      kind: 'answered';
      findings: PolicyDriftFinding[];
      /**
       * `null` when a 200 arrived without a summary block. The service answered, so the
       * state is `answered`, but there is still no summary to count — every KPI below
       * returns `null` rather than inventing one.
       */
      summary: DriftSummary | null;
      /** The ANALYZE payload's own flag. */
      live: boolean;
      source: string;
      note: string | null;
      /** Backend's own analysis timestamp; the result is cached, so this is not fetch time. */
      lastAnalysis: string | null;
      /** Denominator for the measured all-clear. `null` when the field is absent. */
      eventsAnalyzed: number | null;
      windowHours: number | null;
    };

/** What the Worst Offenders panel should render, on ITS OWN payload's provenance. */
export type DriftOffendersState =
  | { kind: 'reading' }
  | { kind: 'unavailable'; error: string }
  | {
      kind: 'answered';
      offenders: WorstOffender[];
      /** The OFFENDERS payload's own flag. Never the analyze payload's. */
      live: boolean;
      source: string;
      note: string | null;
    };

/** `=== true`, not truthiness: a response that omits `live` is not claiming liveness. */
const isLive = (v: unknown): boolean => v === true;

const finiteOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

export function deriveDriftAnalysis(
  read: DriftRead<DriftAnalysisResponse> | null,
): DriftAnalysisState {
  if (read == null) return { kind: 'reading' };
  if (!read.ok) return { kind: 'unavailable', error: read.error };
  const p = read.payload;
  return {
    kind: 'answered',
    findings: p.findings ?? [],
    summary: p.summary ?? null,
    live: isLive(p.live),
    source: p.source || 'CloudTrail',
    note: p.note ?? null,
    lastAnalysis: p.last_analysis ?? null,
    eventsAnalyzed: finiteOrNull(p.total_events_analyzed),
    windowHours: finiteOrNull(p.analysis_window_hours),
  };
}

export function deriveDriftOffenders(
  read: DriftRead<WorstOffendersResponse> | null,
): DriftOffendersState {
  if (read == null) return { kind: 'reading' };
  if (!read.ok) return { kind: 'unavailable', error: read.error };
  const p = read.payload;
  return {
    kind: 'answered',
    offenders: p.offenders ?? [],
    live: isLive(p.live),
    source: p.source || 'CloudTrail',
    note: p.note ?? null,
  };
}

// ─────────────────────────── KPI values ───────────────────────────

/**
 * Findings to render. Empty for every non-answered state — pair it with
 * `driftTotalFindings`, which returns `null` there, so the count printed beside the
 * table can never be a zero the table's emptiness invented.
 */
export function driftFindingRows(state: DriftAnalysisState): PolicyDriftFinding[] {
  return state.kind === 'answered' ? state.findings : [];
}

/** Total findings, or `null` for "not measured". Never 0 for an unanswered read. */
export function driftTotalFindings(state: DriftAnalysisState): number | null {
  if (state.kind !== 'answered' || !state.summary) return null;
  return finiteOrNull(state.summary.total_findings);
}

/** Compliance gap percentage, or `null` for "not measured". */
export function driftComplianceGap(state: DriftAnalysisState): number | null {
  if (state.kind !== 'answered' || !state.summary) return null;
  return finiteOrNull(state.summary.compliance_gap_percentage);
}

/** Severity counts, or `null` for "not measured" — so the sub-line prints nothing. */
export function driftSeverityBreakdown(
  state: DriftAnalysisState,
): DriftCountBySeverity | null {
  if (state.kind !== 'answered' || !state.summary) return null;
  return state.summary.by_severity ?? null;
}

/**
 * Donut slices, or `null` for "not measured".
 *
 * `null` and `[]` are both empty charts and must not render the same caption: `[]` is a
 * scan that found no violations of any type, `null` is no scan.
 */
export function driftTypeSlices(
  state: DriftAnalysisState,
): { type: DriftType; count: number }[] | null {
  if (state.kind !== 'answered' || !state.summary) return null;
  const byType = state.summary.by_type;
  if (!byType) return null;
  const types: DriftType[] = ['tier_violation', 'path_violation', 'unknown_harness'];
  return types
    .map(type => ({ type, count: finiteOrNull(byType[type]) ?? 0 }))
    .filter(d => d.count > 0);
}

/** Offender rows. Empty for every non-answered state. */
export function driftOffenderRows(state: DriftOffendersState): WorstOffender[] {
  return state.kind === 'answered' ? state.offenders : [];
}

/**
 * The worst offender's identity, or `null` for "not measured".
 *
 * The old code read `offenders[0]?.identity ?? 'None'`. `'None'` is an assertion that
 * the scan found nobody — which a failed offenders read is in no position to make.
 * `'None'` is now reachable only from an `answered` state with an empty list.
 */
export function driftWorstOffender(
  state: DriftOffendersState,
): { identity: string; identityType: string } | null {
  if (state.kind !== 'answered') return null;
  const worst = state.offenders[0];
  if (!worst) return { identity: 'None', identityType: 'no violating identity in window' };
  return { identity: worst.identity, identityType: worst.identity_type };
}

// ─────────────────────────── Tile colour gates ───────────────────────────

/** StatCard variants this page uses. `muted` is the slate treatment for unmeasured. */
export type DriftTileVariant = 'default' | 'success' | 'warning' | 'danger' | 'muted';

/**
 * Colour for the Total Drift Findings tile.
 *
 * `muted` for unmeasured — an absent measurement is neither good news nor bad news, and
 * emerald is a verdict. `success` additionally requires `live`, because a clean zero the
 * backend labelled seeded has measured nothing either.
 */
export function driftFindingsTileVariant(state: DriftAnalysisState): DriftTileVariant {
  const total = driftTotalFindings(state);
  if (total === null) return 'muted';
  const severity = driftSeverityBreakdown(state);
  if ((severity?.critical ?? 0) > 0) return 'danger';
  if (total > 0) return 'warning';
  const live = state.kind === 'answered' && state.live;
  return live ? 'success' : 'default';
}

/** Colour for the Compliance Gap tile. Same three-state rule. */
export function driftGapTileVariant(state: DriftAnalysisState): DriftTileVariant {
  const gap = driftComplianceGap(state);
  if (gap === null) return 'muted';
  if (gap > 10) return 'danger';
  if (gap > 5) return 'warning';
  const live = state.kind === 'answered' && state.live;
  return live ? 'success' : 'default';
}

// ─────────────────────────── Outage reporting ───────────────────────────

/**
 * Names the reads that FAILED, so a partial outage is specific rather than a generic
 * banner. Empty when everything answered or is still in flight — an in-flight page must
 * not flash an outage.
 */
export function failedDriftReads(
  analysis: DriftAnalysisState,
  offenders: DriftOffendersState,
): { label: string; error: string }[] {
  const out: { label: string; error: string }[] = [];
  if (analysis.kind === 'unavailable') {
    out.push({ label: 'Drift analysis (GET /govern/policy-drift/analyze)', error: analysis.error });
  }
  if (offenders.kind === 'unavailable') {
    out.push({ label: 'Worst offenders (GET /govern/policy-drift/offenders)', error: offenders.error });
  }
  return out;
}

/**
 * Sub-line for the measured all-clear, stating the basis of the zero.
 *
 * A zero with a denominator ("scanned 2,000 events in the last 24h") is a measurement.
 * A zero on its own is just a zero, which is how the old emptiness and the old failure
 * came to read alike.
 */
export function measuredScanBasis(state: DriftAnalysisState): string | null {
  if (state.kind !== 'answered') return null;
  const window = state.windowHours !== null ? `the last ${state.windowHours}h` : 'the analysis window';
  const events =
    state.eventsAnalyzed !== null ? `${state.eventsAnalyzed.toLocaleString()} events` : 'the available events';
  if (!state.live) {
    return `${state.source} did not report live detection for ${window} — see the badge above.`;
  }
  return `${state.source} scanned ${events} over ${window} and reported no violations.`;
}

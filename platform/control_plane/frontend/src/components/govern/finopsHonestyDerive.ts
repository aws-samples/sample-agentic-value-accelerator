/**
 * finopsHonestyDerive — what the FinOps surfaces may claim about a cost read, and when.
 *
 * Two defects live here, both of the same family: a surface stating a verdict that no
 * read had established.
 *
 * ── 1. A PENDING READ IS NOT A DISCONNECTED ACCOUNT ───────────────────────────────────
 * Every FinOps cost hook returns `{ loading, data, live }` and sets `live: false` before
 * a response exists. A two-arm `live ? 'Live' : 'not connected'` therefore announces
 * "AWS ACCOUNT NOT CONNECTED" for the whole in-flight window — and that window is wide:
 * measured 2026-10-23 against the live backend, `/govern/cost/budgets` answered in 3.3s
 * warm but has been measured at 53.8s cold, and `/govern/developer-ai/usage` took 69.2s,
 * which is PAST the axios client's 60s timeout.
 *
 * So the state machine has FOUR outcomes, not two, and it reuses the module's existing
 * `SourceRenderState` vocabulary rather than inventing a parallel one:
 *
 *   pending     the read is in flight and nothing has been established
 *   measured    the payload answered and reported itself live
 *   seeded      the payload answered and reported itself NOT live
 *   unmeasured  the read rejected, so we cannot say whether the account is connected
 *
 * `seeded` and `unmeasured` are different claims and must not share copy. "AWS account
 * not connected" is a statement about the customer's AWS account; a read that timed out
 * licenses no such statement.
 *
 * The pending test is `loading && !data`, NEVER bare `loading`. These hooks set `loading`
 * true on every effect run and clear it only in their own promise's `.finally`; React
 * StrictMode double-invokes the effect, so two requests go out and the hook stays
 * `loading` if either never settles. Measured on this page: both left at 2.1s, one
 * answered at 17.5s, the other never did. Gating on bare `loading` pins the hero on
 * "READING…" forever with the measured total sitting on screen.
 *
 * ── 2. AN UNMEASURED SCORECARD ACTUAL IS EXCLUDED, NOT ZERO ───────────────────────────
 * `finopsMetrics.FINOPS_DEFS` carries seven `actual`s, all literals in a TS array, all
 * flagged `actualMeasured: false`. They are the most quotable numbers on the page a CFO
 * reads. They are suppressed to an em dash at render, and so are the variance and the RAG
 * banding derived from them — a variance against an invented actual is an invented
 * variance, and an "On Track" chip on top of it is worse than either.
 *
 * `onTrackCount` returns `number | null` for the same reason `measuredCount` in
 * governanceSourceLiveness does: a measured zero and an unmeasured source have to be
 * different VALUES, or "0 off track" renders as an all-clear nobody computed.
 *
 * Extracted as pure functions because vitest here has no jsdom, so component bodies
 * cannot be rendered — the established pattern in this module (see policyDriftDerive,
 * risk/concentrationDerive, developerAiAnomalyDerive).
 */

import type { SourceRenderState } from './governanceSourceLiveness';
import type { RagStatus } from './metrics/metricContract';

// ─────────────────────────── 1. Cost read liveness ───────────────────────────

/** The shape every FinOps cost hook in `useAwsCost.ts` returns. */
export interface CostRead<T> {
  loading: boolean;
  data: T | null;
  live: boolean;
}

/**
 * Which of the four outcomes a cost read is in.
 *
 * Returns the module's shared `SourceRenderState` so FinOps badges in the same
 * vocabulary as every aggregator-fed surface: `pending` → skeleton / PendingDataBadge,
 * `measured` → LiveDataBadge, `seeded` → MockDataBadge, `unmeasured` → em dash plus the
 * reason. Note `measured` does NOT promise a non-zero value; a measured zero is
 * `measured` and must render as `0`.
 */
export function costReadState<T>(read: CostRead<T>): SourceRenderState {
  // `loading && !data`: see the header comment. Once a payload has landed the verdict is
  // established and a later refresh must not retract it.
  if (read.loading && read.data == null) return 'pending';
  // Settled with nothing to show. The hooks `.catch(() => setData(null))`, so a null
  // payload after loading means the read REJECTED — not that the account is empty.
  if (read.data == null) return 'unmeasured';
  return read.live === true ? 'measured' : 'seeded';
}

/** Props for `LiveHeader`, plus the copy for each arm. */
export interface CostHeroCopy {
  /** Only ever true for `measured`. Drives the emerald dot. */
  live: boolean;
  /** Only ever true for `pending`. `LiveHeader` gives this precedence over `live`. */
  pending: boolean;
  label: string;
  caption: string;
}

/**
 * Hero copy for the Cost Explorer header.
 *
 * No arm here is reachable from another's verdict: a loading state borrows neither
 * "live" nor "not connected", and a rejected read does not borrow "not connected"
 * either. The not-live caption deliberately does not promise a demo fallback — the child
 * cards render honest empty states and em dashes, so the old "sections below fall back to
 * demo data" was advertising seeded numbers that are not there.
 */
export function costHeroCopy(state: SourceRenderState): CostHeroCopy {
  switch (state) {
    case 'pending':
      return {
        live: false,
        pending: true,
        label: 'Reading AWS Cost Explorer…',
        caption: 'GET /govern/cost/dashboard-summary — in flight, no verdict yet',
      };
    case 'measured':
      return {
        live: true,
        pending: false,
        label: 'Live · from your AWS account',
        caption: 'Cost Explorer — spend, trend, forecast & anomalies',
      };
    case 'unmeasured':
      return {
        live: false,
        pending: false,
        label: 'Cost Explorer read did not answer',
        caption:
          'The dashboard-summary request failed or timed out, so nothing was measured. '
          + 'This is not a finding that the account is disconnected — the sections below '
          + 'show what was and was not read, not substitute figures',
      };
    case 'seeded':
    default:
      return {
        live: false,
        pending: false,
        label: 'AWS account not connected',
        caption:
          'Connect an AWS account with Cost Explorer to see live spend, trend, forecast '
          + '& anomalies — until then the sections below show what was and was not '
          + 'measured, not substitute figures',
      };
  }
}

// ─────────────────────────── 2. Measured AI spend ───────────────────────────

/** The two fields of `/govern/cost/dashboard-summary` this panel reads. */
export interface AiSpendSummary {
  ai_mtd?: number | null;
  ai_last_month?: number | null;
}

/**
 * The measured AI-spend tile.
 *
 * Both numbers are DIRECT field reads off one payload — no ratio, no delta, no
 * cross-window join. That is deliberate: a derived figure may not be rendered under a
 * Live badge, and the month-over-month percentage this tile could compute would be
 * exactly that. `ai_mtd` and `ai_last_month` are shown side by side instead and the
 * reader does the arithmetic, or does not.
 */
export interface AiSpendTile {
  state: SourceRenderState;
  /** Month-to-date AI spend in USD, or `null` when nothing was measured. NEVER 0. */
  mtd: number | null;
  /** Last month's AI spend in USD, or `null` when nothing was measured. NEVER 0. */
  lastMonth: number | null;
}

/** `null` for anything that is not a finite number. `NaN` is not a measurement either. */
function finite(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function aiSpendTile(read: CostRead<AiSpendSummary>): AiSpendTile {
  const state = costReadState(read);
  // Only a measured payload yields numbers. A pending, rejected or non-live read yields
  // `null` — so a failed read renders an em dash, never `$0`, and is therefore never
  // indistinguishable from an account that genuinely spent nothing.
  if (state !== 'measured') return { state, mtd: null, lastMonth: null };
  return {
    state,
    mtd: finite(read.data?.ai_mtd),
    lastMonth: finite(read.data?.ai_last_month),
  };
}

// ─────────────────────────── 3. Scorecard actuals ───────────────────────────

/** The subset of a `FinopsComputedMetric` this module reasons about. */
export interface ScorecardRow {
  actual?: number | null;
  variance: number | null;
  variancePct: number | null;
  rag: RagStatus;
  /** False when `actual` is a planning literal rather than a measurement. */
  actualMeasured: boolean;
}

/**
 * Strip every unmeasured actual, and everything derived from it, BEFORE the renderer
 * sees it — so there is no code path on which a table can print an invented figure.
 *
 * `rag: 'na'` renders as the existing "No Data" chip. The TARGET is left alone: a target
 * is a real artefact somebody committed to, and publishing it is honest. A fabricated
 * actual is a claim about the customer's business.
 */
export function suppressUnmeasuredActuals<T extends ScorecardRow>(rows: T[]): T[] {
  return rows.map(r =>
    r.actualMeasured
      ? r
      : { ...r, actual: null, variance: null, variancePct: null, rag: 'na' as const },
  );
}

/** How many rows carry a real measurement. A plain count; `0` is a true `0`. */
export function measuredActualCount(rows: readonly { actualMeasured: boolean }[]): number {
  return rows.filter(r => r.actualMeasured).length;
}

/**
 * Rows banding green among the MEASURED ones, or `null` when none is measured.
 *
 * `null`, not `0`. With no measured actual there is no on-track answer at all, and a
 * rendered "0 on track" reads as a verdict somebody computed. This mirrors
 * `measuredCount` in governanceSourceLiveness, where a measured zero and an unmeasured
 * source are deliberately different values rather than both being `0`.
 */
export function onTrackCount(rows: readonly ScorecardRow[]): number | null {
  const measured = rows.filter(r => r.actualMeasured);
  if (measured.length === 0) return null;
  return measured.filter(r => r.rag === 'green').length;
}

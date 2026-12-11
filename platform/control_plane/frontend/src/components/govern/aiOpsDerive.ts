/**
 * aiOpsDerive — every predicate and derived value behind the Command Center's AI Ops
 * zone, as pure functions over the wire payloads.
 *
 * The component holds NO arithmetic. That is deliberate: vitest here runs `src/**\/*.test.ts`
 * with no jsdom and no React Testing Library, so component tests are not possible in this
 * repo. Logic that cannot be tested where it lives has to move somewhere it can be.
 *
 * ## The single rule every function here obeys
 *
 * A nullable metric is measured only when `typeof x === 'number'` — never when it is
 * truthy. A genuinely measured `0` is falsy: a real 0% healthy fleet, a real zero shift
 * count, a real zero-minute MTTR. Truthiness would report all three as "no data", hiding
 * a measurement that was actually taken. And in the other direction `null <= 30` is
 * `true` in JavaScript, so a null that reaches a threshold comparison lands in the most
 * alarming band by accident.
 *
 * Every alarm predicate here is therefore structurally incapable of firing off an
 * unmeasured value: each clause requires its own payload's `live` flag AND a strictly
 * non-nullable positive integer. `test_ai_ops_derive.test.ts` asserts that as a property
 * over generated payloads rather than trusting the reading.
 */
import type {
  FleetStatusResponse,
  AlertListResponse,
  IncidentListResponse,
  OnCallResponse,
  SLAListResponse,
  OpsMetricsSummaryResponse,
  AwsAgentRuntimeMetric,
  Incident,
} from '../../api/client';

/** The six sources the zone reads. Order is fixed — the ledger renders it verbatim. */
export const AI_OPS_SOURCE_KEYS = ['fleet', 'alerts', 'incidents', 'oncall', 'sla', 'metrics'] as const;
export type AiOpsSourceKey = (typeof AI_OPS_SOURCE_KEYS)[number];

/** Null-safe payload slots, matching what the six hooks hand back before first resolve. */
export interface AiOpsPayloads {
  fleet: FleetStatusResponse | null;
  alerts: AlertListResponse | null;
  incidents: IncidentListResponse | null;
  oncall: OnCallResponse | null;
  sla: SLAListResponse | null;
  metrics: OpsMetricsSummaryResponse | null;
}

/** True when a value was actually measured. NEVER use truthiness for this. */
export const isMeasured = (v: number | null | undefined): v is number => typeof v === 'number';

/**
 * Per-source: did it answer (`live`), and does its answer carry a value for this zone?
 *
 * `alerts` and `incidents` have no unmeasured-but-live state by design — they are counts,
 * and a count of zero from a source that answered IS a measurement. A ratio with no
 * denominator is not.
 */
export function measuredPredicates(p: AiOpsPayloads): Record<AiOpsSourceKey, boolean> {
  return {
    fleet: p.fleet?.live === true && isMeasured(p.fleet.summary.pct_healthy),
    alerts: p.alerts?.live === true,
    incidents: p.incidents?.live === true,
    oncall: p.oncall?.live === true && isMeasured(p.oncall.shifts_defined),
    sla: p.sla?.live === true && isMeasured(p.sla.overall_compliance_pct),
    metrics:
      p.metrics?.live === true &&
      [p.metrics.summary.mttr_minutes, p.metrics.summary.mttd_minutes, p.metrics.summary.cfr_pct].some(isMeasured),
  };
}

export function reachablePredicates(p: AiOpsPayloads): Record<AiOpsSourceKey, boolean> {
  return {
    fleet: p.fleet?.live === true,
    alerts: p.alerts?.live === true,
    incidents: p.incidents?.live === true,
    oncall: p.oncall?.live === true,
    sla: p.sla?.live === true,
    metrics: p.metrics?.live === true,
  };
}

const countTrue = (r: Record<AiOpsSourceKey, boolean>): number =>
  AI_OPS_SOURCE_KEYS.filter((k) => r[k]).length;

export interface AiOpsCensus {
  reachableCount: number;
  measuredCount: number;
  total: number;
  measured: Record<AiOpsSourceKey, boolean>;
  reachable: Record<AiOpsSourceKey, boolean>;
  /** Which arm the header chip renders. */
  arm: 'pending' | 'live' | 'mixed' | 'connected-unmeasured' | 'mock';
}

/**
 * The header census. ALWAYS a count, never an OR.
 *
 * `live = any(source.live)` is the bug this replaces: one working source of six badged a
 * whole surface Live while five dark ones stayed invisible. The `pending` arm matters as
 * much as the rest — during first paint every payload is null and every flag false, and
 * the mock arm there would flash "nothing is connected" at a perfectly connected stack.
 */
export function census(p: AiOpsPayloads, allLoading: boolean): AiOpsCensus {
  const measured = measuredPredicates(p);
  const reachable = reachablePredicates(p);
  const measuredCount = countTrue(measured);
  const reachableCount = countTrue(reachable);
  const total = AI_OPS_SOURCE_KEYS.length;

  let arm: AiOpsCensus['arm'];
  if (allLoading && reachableCount === 0) arm = 'pending';
  else if (measuredCount === total) arm = 'live';
  else if (measuredCount > 0) arm = 'mixed';
  else if (reachableCount > 0) arm = 'connected-unmeasured';
  else arm = 'mock';

  return { reachableCount, measuredCount, total, measured, reachable, arm };
}

/** Open incident rows — anything not Resolved. A floor over the page actually read. */
export function openIncidentRows(p: IncidentListResponse | null): Incident[] {
  if (p?.live !== true) return [];
  return p.incidents.filter((i) => i.status !== 'Resolved');
}

export interface AiOpsAlarm {
  firing: boolean;
  /** True when any clause is critical — decides rose vs amber. */
  critical: boolean;
  criticalAlerts: number;
  criticalOpenIncidents: number;
  agentsDown: number;
  coverageGap: boolean;
  /** Tab to deep-link to, from the first firing clause. */
  tab: 'alerts' | 'incidents' | 'fleet' | 'oncall' | null;
}

/**
 * The attention strip's gate.
 *
 * Every clause requires its own payload's `live` AND a strictly positive integer that
 * cannot be null. `pct_healthy`, `mttr_minutes`, `cfr_pct` and `overall_compliance_pct`
 * are excluded BY DESIGN, not by omission: they are nullable, and a null in a `>` or
 * `<=` comparison silently lands in a band.
 *
 * On-call is the subtle one. `shifts_defined === 0` means nobody ever configured a
 * rotation — not an incident, and it must never page. `=== null` means the source cannot
 * report a count. Only `> 0` with nobody covering is a confirmed coverage gap, which is
 * the single clause allowed to raise this strip without a critical count.
 */
export function opsAlarm(p: AiOpsPayloads): AiOpsAlarm {
  const criticalAlerts = p.alerts?.live === true ? p.alerts.critical_count : 0;
  const criticalOpenIncidents = openIncidentRows(p.incidents).filter((i) => i.severity === 'Critical').length;
  const agentsDown = p.fleet?.live === true ? p.fleet.summary.down : 0;
  const coverageGap =
    p.oncall?.live === true &&
    isMeasured(p.oncall.shifts_defined) &&
    p.oncall.shifts_defined > 0 &&
    !p.oncall.primary &&
    !p.oncall.secondary;

  const critical = criticalAlerts > 0 || criticalOpenIncidents > 0 || agentsDown > 0;
  const firing = critical || coverageGap;

  let tab: AiOpsAlarm['tab'] = null;
  if (criticalAlerts > 0) tab = 'alerts';
  else if (criticalOpenIncidents > 0) tab = 'incidents';
  else if (agentsDown > 0) tab = 'fleet';
  else if (coverageGap) tab = 'oncall';

  return { firing, critical, criticalAlerts, criticalOpenIncidents, agentsDown, coverageGap, tab };
}

/** Which of the four on-call arms to render. Read off `shifts_defined`, never `primary`. */
export type OnCallArm = 'covered' | 'gap' | 'never-configured' | 'uncountable' | 'not-live';

export function onCallArm(p: OnCallResponse | null): OnCallArm {
  if (p?.live !== true) return 'not-live';
  if (p.primary) return 'covered';
  if (!isMeasured(p.shifts_defined)) return 'uncountable';
  // `<= 0`, not `=== 0`. With `=== 0` a negative count fell through to 'gap' while
  // `opsAlarm().coverageGap` (which requires `> 0`) stayed quiet, so the tile could show a
  // rose "Nobody" that the attention strip refused to corroborate. The backend cannot
  // produce a negative shift count, but the two predicates describing the same condition
  // must be provably identical rather than identical-in-practice.
  if (p.shifts_defined <= 0) return 'never-configured';
  return p.secondary ? 'covered' : 'gap';
}

/**
 * Invocation-weighted mean latency over the runtimes that actually ran.
 *
 * The unweighted form (`sum(avg_latency_ms) / by_agent.length`) is wrong for a specific
 * backend reason: `list_metrics` surfaces any runtime that emitted a metric in roughly
 * the last 14 days, while `get_metric_data` queries only the requested window and
 * defaults an empty result to `0.0`. Stale runtimes therefore arrive as
 * `invocations: 0, avg_latency_ms: 0.0` and drag the mean toward zero — with 8 invocable
 * of 29, the reported figure approaches a third of the truth.
 *
 * Returns null when nothing ran: there is no denominator, and `0ms` would read as
 * instant.
 */
export function weightedAvgLatencyMs(byAgent: AwsAgentRuntimeMetric[] | undefined): number | null {
  // Both fields are nullable on the wire, so a weight or a value can be absent. A row is usable
  // only when BOTH are numbers — weighting a measured latency by a null invocation count, or
  // weighting a null latency by a real count, are different bugs with the same symptom.
  const usable = (byAgent ?? []).filter(
    (a) => isMeasured(a.invocations) && a.invocations > 0 && isMeasured(a.avg_latency_ms),
  );
  const totalInv = usable.reduce((s, a) => s + (a.invocations as number), 0);
  if (totalInv <= 0) return null;
  return Math.round(
    usable.reduce((s, a) => s + (a.avg_latency_ms as number) * (a.invocations as number), 0) / totalInv,
  );
}

/**
 * Fleet totals, where every sum can be absent.
 *
 * `null` for a total means NOT ONE row carried a measured value for it. A number means "the sum of
 * the rows that were measured", and `measuredRows` says how many that was — the denominator a
 * reader needs before trusting the total.
 *
 * This is why the sums are not plain reduces: `0 + null === 0` in JS, so `rows.reduce((s, a) => s +
 * a.errors, 0)` silently reports a fleet of entirely unmeasured runtimes as a confident 0 errors.
 * That is the single most reassuring wrong number this surface could produce.
 */
export interface RuntimeTotals {
  activeCount: number;
  totalCount: number;
  invocations: number | null;
  errors: number | null;
  sessions: number | null;
  avgLatencyMs: number | null;
  /** Per field, how many rows contributed a measured value. */
  measuredRows: { invocations: number; errors: number; sessions: number };
}

/** Sum only the measured values; null when none were. Returns the contributing row count too. */
function sumMeasured(
  rows: AwsAgentRuntimeMetric[],
  pick: (r: AwsAgentRuntimeMetric) => number | null,
): { total: number | null; count: number } {
  let total = 0;
  let count = 0;
  for (const r of rows) {
    const v = pick(r);
    if (isMeasured(v)) {
      total += v;
      count += 1;
    }
  }
  return { total: count > 0 ? total : null, count };
}

export function runtimeTotals(byAgent: AwsAgentRuntimeMetric[] | undefined): RuntimeTotals {
  const rows = byAgent ?? [];
  // "Active" requires a MEASURED positive count. A null invocation count is not evidence that a
  // runtime was idle — it is evidence that nothing was measured about it.
  const active = rows.filter((a) => isMeasured(a.invocations) && a.invocations > 0);
  const inv = sumMeasured(rows, (r) => r.invocations);
  const err = sumMeasured(rows, (r) => r.errors);
  const ses = sumMeasured(rows, (r) => r.sessions);
  return {
    activeCount: active.length,
    totalCount: rows.length,
    invocations: inv.total,
    errors: err.total,
    sessions: ses.total,
    avgLatencyMs: weightedAvgLatencyMs(rows),
    measuredRows: { invocations: inv.count, errors: err.count, sessions: ses.count },
  };
}

/** Ledger row verdicts. `answered-empty` is distinct from `answered-unmeasured`. */
export type LedgerVerdict = 'loading' | 'measured' | 'answered-empty' | 'answered-unmeasured' | 'read-failed';

export function ledgerVerdict(args: {
  loading: boolean;
  error: unknown;
  live: boolean;
  measured: boolean;
  /** True for sources whose value is a count, where zero is a real measurement. */
  isCount: boolean;
  /** The count itself, when isCount. */
  count?: number | null;
}): LedgerVerdict {
  // `loading` is checked BEFORE `error`, deliberately: a row being refetched after a
  // failure is genuinely reading, and saying so is not a lie. This only matters on a
  // manual refresh — nothing in this zone polls, so on first paint `loading` is true with
  // no error to shadow. If a polling caller is ever added, revisit: a verdict that flips
  // to "reading…" on every tick would hide a persistent failure, and then error should win.
  if (args.loading) return 'loading';
  if (args.error != null) return 'read-failed';
  if (!args.live) return 'answered-unmeasured';
  if (args.isCount && args.count === 0) return 'answered-empty';
  return args.measured ? 'measured' : 'answered-unmeasured';
}

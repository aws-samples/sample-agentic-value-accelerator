/**
 * dataGovernanceDerive — pure derivations for the Data Governance surfaces.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies
 * cannot be rendered. The rules below are extracted as pure functions precisely so
 * they are verifiable, which is the established pattern in this module
 * (`agentKillSwitchDerive`, `aiOpsDerive`, `dataReadinessEngine`).
 *
 * THE DEFECT CLASS THESE GUARD
 * ----------------------------
 * 1. A FAILED READ RENDERING AS A MEASURED ZERO. `KnowledgeSources` wrapped all five
 *    of its fetches in `.catch(() => ({ registrations: [], total: 0 }))`-style
 *    swallows. Because each promise caught individually, the enclosing try/catch could
 *    never fire, `setError` was unreachable, and a total backend outage rendered four
 *    bold zeros under Live badges — pixel-identical to a genuinely empty account.
 *    `ReadOutcome` / `sourceRows` keep the outcome of each call, so "the call failed"
 *    and "the call succeeded and returned nothing" are different render states.
 *    An empty-but-successful read is a MEASURED zero and must still render as `0`.
 *
 * 2. BORROWING A SIBLING PAYLOAD'S LIVENESS, OR ELEMENT ZERO'S. The landing page's
 *    provenance chips tested `chartData[0]?.isLive` — the first array element's flag
 *    standing in for the whole chart, so an EMPTY array read "SAMPLE" no matter what
 *    the response said. Worth stating plainly: those per-row `isLive` flags were never
 *    per-row facts. Both chart memos stamped the same value onto every element, because
 *    liveness is a property of the RESPONSE, not of a domain or a sensitivity bucket.
 *    They can therefore never genuinely disagree, and the honest aggregate is simply
 *    the response's own flag — see `chartProvenance`.
 *
 * 3. AXIS LABELS COLLAPSED BY A STRING TRICK. Both readiness charts abbreviated via
 *    `d.name.split(' ').pop()`, which mapped `Compliance Posture` AND `Security
 *    Posture` to the identical label `Posture`, and `Use Case Data Readiness` to
 *    `Readiness` — a label that reads as the overall readiness score. `READINESS_SHORT_LABELS`
 *    is an explicit per-dimension table instead, and its fallback is the FULL name:
 *    long is survivable, wrong is not.
 */

/** A settled read of one API call. `ok: false` means the call itself failed. */
export type ReadOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/**
 * Settle a promise into a `ReadOutcome` without losing the outcome.
 *
 * This is the whole point: `.catch(() => emptyShape)` discards the one fact the UI
 * needs most — whether anybody successfully looked.
 */
export async function settle<T>(promise: Promise<T>): Promise<ReadOutcome<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Rows from one source, plus whether they were actually measured. */
export interface SourceRows<T> {
  /**
   * The rows read. Empty when the read failed, so NEVER read `.length` as a count
   * without checking `measured` first — use `measuredCount`.
   */
  rows: T[];
  /**
   * True only when the call SUCCEEDED. A successful call returning zero rows is
   * measured: the integration works and the estate is empty. A failed call is not.
   */
  measured: boolean;
  /** Failure detail, for the outage banner. `null` while in flight or on success. */
  error: string | null;
}

/** In-flight / not-yet-started state. Not measured, and not an error either. */
export function pendingRows<T>(): SourceRows<T> {
  return { rows: [], measured: false, error: null };
}

/**
 * Project a settled read into rows + an honest `measured` flag.
 *
 * `extract` pulls the array out of the payload envelope (e.g. `p => p.databases`). A
 * payload that answered successfully but omitted the array is still MEASURED — the
 * service spoke, and it reported nothing.
 */
export function sourceRows<P, T>(
  outcome: ReadOutcome<P> | null,
  extract: (payload: P) => T[] | null | undefined,
): SourceRows<T> {
  if (outcome == null) return pendingRows<T>();
  if (!outcome.ok) return { rows: [], measured: false, error: outcome.error };
  return { rows: extract(outcome.value) ?? [], measured: true, error: null };
}

/** Apply a row filter while preserving `measured` — filtering cannot un-measure a read. */
export function filterRows<T>(source: SourceRows<T>, keep: (row: T) => boolean): SourceRows<T> {
  return { ...source, rows: source.rows.filter(keep) };
}

/**
 * The number to print in a KPI tile, or `null` for "not measured".
 *
 * `null` renders as an em dash with a pending badge. A measured zero renders as `0`.
 * This is the distinction the old `length > 0` badge gate destroyed.
 */
export function measuredCount(source: SourceRows<unknown>): number | null {
  return source.measured ? source.rows.length : null;
}

/** True when at least one of these sources was successfully read. */
export function anyMeasured(sources: SourceRows<unknown>[]): boolean {
  return sources.some(s => s.measured);
}

/**
 * True when every source FAILED — a total outage, as distinct from an empty account.
 * Sources still in flight do not count as failures, so this cannot fire mid-load.
 */
export function allReadsFailed(sources: SourceRows<unknown>[]): boolean {
  return sources.length > 0 && sources.every(s => s.error != null);
}

/** Names of the sources whose read failed, for a partial-outage notice. */
export function failedSourceNames(entries: { label: string; source: SourceRows<unknown> }[]): string[] {
  return entries.filter(e => e.source.error != null).map(e => e.label);
}

// ─────────────────────── Chart provenance (defect 4) ───────────────────────

/** What a chart is showing, and on whose authority. */
export type ChartProvenance = 'pending' | 'live' | 'sample';

/**
 * Provenance for a chart fed by a `live`/`source`/`note` payload.
 *
 * `live` is the RESPONSE's own flag — never element zero's copy of it, and never a
 * sibling payload's. `live !== true` is deliberate: an absent flag is not a claim of
 * liveness. `hasRows` is required because these memos fall back to seeded sample rows
 * when a live response carries nothing to plot, and the chip must describe the rows
 * that are actually on screen.
 */
export function chartProvenance(args: {
  loading: boolean;
  live: boolean | undefined;
  hasRows: boolean;
}): ChartProvenance {
  if (args.loading) return 'pending';
  return args.live === true && args.hasRows ? 'live' : 'sample';
}

// ─────────────────────── Readiness axis labels (defect 3) ───────────────────────

/**
 * Explicit short axis labels, keyed on the dimension's stable `id`.
 *
 * Written out rather than computed because every string trick that shortens these
 * names collides: last-word loses `Compliance Posture` vs `Security Posture` (both
 * `Posture`), first-word loses `Data Protection` vs `Data Quality` vs `Data Maturity`
 * (all `Data`), and initials lose `PII Coverage` vs `Policy ...`. Checked distinct by
 * test, so adding a colliding entry fails the build rather than shipping two identical
 * axis ticks.
 *
 * Covers the seven control-readiness ids from `useDataReadiness` plus the three
 * adoption-maturity ids from `dataReadinessEngine`, so a dimension moving between the
 * ladders cannot silently fall back.
 */
export const READINESS_SHORT_LABELS: Record<string, string> = {
  // useDataReadiness — control readiness (0-100)
  protection: 'Protection',
  pii: 'PII',
  audit: 'Audit',
  compliance: 'Compliance',
  security: 'Security',
  access: 'Access',
  quality: 'Quality',
  // dataReadinessEngine — adoption maturity (0-5)
  'data-maturity': 'Maturity',
  'use-case-readiness': 'Use Cases',
  'agent-data-integration': 'Agent Data',
};

/**
 * Short label for a chart axis. Falls back to the FULL name, never to an abbreviation
 * guessed from it: an unexpected dimension should render a long tick, not a wrong one.
 */
export function readinessShortLabel(dimension: { id: string; name: string }): string {
  return READINESS_SHORT_LABELS[dimension.id] ?? dimension.name;
}

/**
 * Datum for the readiness radar / bar charts. `fullName` rides along so the tooltip can
 * show the unabbreviated dimension even though the axis tick is short.
 */
export interface ReadinessChartDatum {
  label: string;
  fullName: string;
  score: number;
  target: number;
}

export function readinessChartData(
  dimensions: { id: string; name: string; score: number; target: number }[],
): ReadinessChartDatum[] {
  return dimensions.map(d => ({
    label: readinessShortLabel(d),
    fullName: d.name,
    score: d.score,
    target: d.target,
  }));
}

/**
 * Recharts `labelFormatter` that recovers the full dimension name from the hovered
 * datum, so abbreviating the axis never hides which dimension is which.
 */
export function fullNameTooltipLabel(
  label: unknown,
  payload: readonly { payload?: { fullName?: string } }[] | undefined,
): string {
  return payload?.[0]?.payload?.fullName ?? String(label ?? '');
}

// ──────────────── Unmeasured numerics: the null that must not become a 0 ────────────────
//
// Three backend fields went from a fabricated `0`-on-failure to an honest `null`:
// `DataDomain.table_count`, `DataCatalogResponse.total_quality_rules` and its
// `quality_rules_passing`. The derivations below are where those nulls are handled, and
// they are pure so the rules are testable without rendering a component.
//
// The hazard is NOT "forgetting a null check". It is that JavaScript's defaults are all
// reassuring: `null > 0` is false (so a refused read silently takes the "nothing here"
// arm), `null` renders as EMPTY in JSX (so a blank reads as zero), `0 || x` discards a
// real zero, and a `null` in a Recharts series draws no bar — again indistinguishable
// from a measured zero. Every function here tests `=== null` explicitly.

/** One Glue domain as the catalog routes send it. `table_count` IS nullable. */
export interface DomainTableCount {
  name: string;
  table_count: number | null;
}

/** Plottable domain rows, plus the ones excluded because their count was refused. */
export interface DomainTableCountBasis {
  /** Only MEASURED domains. A measured `0` keeps its row and plots as a zero bar. */
  rows: { name: string; datasets: number }[];
  /** Domains whose `glue:GetTables` call was refused. Excluded, never counted as 0. */
  unknownNames: string[];
  /** `rows.length + unknownNames.length === attempted`, always. */
  attempted: number;
}

/**
 * Split domains into measured rows and refused ones.
 *
 * A null `table_count` was previously fed straight into a Recharts `<Bar>` as
 * `datasets`, which draws NOTHING — the most reassuring possible rendering of a
 * permission error, and visually identical to a database with no tables.
 */
export function domainTableCountBasis(
  domains: DomainTableCount[],
  nameOf: (name: string) => string = n => n,
): DomainTableCountBasis {
  // `!== null`, never truthiness: `0` is falsy and is a measurement.
  const rows = domains
    .filter(d => d.table_count !== null)
    .map(d => ({ name: nameOf(d.name), datasets: d.table_count as number }));
  return {
    rows,
    unknownNames: domains.filter(d => d.table_count === null).map(d => d.name),
    attempted: domains.length,
  };
}

/** What the Quality Rules card is entitled to show. */
export interface QualityRuleBasis {
  /** The response's own flag, never a sibling's. */
  live: boolean;
  /**
   * FALSE means the `glue:ListDataQualityRulesets` walk was refused: no count, no rate,
   * no setup advice. Gate on THIS, never on `total > 0` — `null > 0` is `false`, which
   * is exactly how a refused read used to land in the same arm as an empty catalog.
   */
  measured: boolean;
  /** Null when unmeasured. `0` is a measured zero and must render as `0`. */
  total: number | null;
  /** Null when unmeasured OR when there are no rules — a ratio over nothing is
   *  undefined, not 0% and not 100%. A real `0` rate survives as `0`. */
  passRate: number | null;
  /** Empty for both the unmeasured and the measured-zero arms; the two are told apart
   *  by `measured`, so a renderer must not branch on `data.length` alone. */
  data: { name: string; value: number; color: string }[];
}

/**
 * Three arms for the Glue Data Quality card.
 *
 *   measured === false -> unmeasured. Say so; show no number.
 *   measured, total 0  -> a MEASURED zero. "No quality rules" is the finding.
 *   measured, total >0 -> divide.
 *
 * `measuredFlag` is the backend's `quality_rules_measured`; when a payload predates it,
 * pass `undefined` and the null test below stands in.
 */
export function qualityRuleBasis(args: {
  live: boolean;
  total: number | null;
  passing: number | null;
  measuredFlag?: boolean;
  sample: { total: number; passing: number };
}): QualityRuleBasis {
  const { live, total, passing, measuredFlag, sample } = args;
  const measured = measuredFlag ?? (total !== null && passing !== null);

  if (live && measured && total !== null && passing !== null) {
    if (total === 0) return { live: true, measured: true, total: 0, passRate: null, data: [] };
    return {
      live: true,
      measured: true,
      total,
      passRate: Math.round((passing / total) * 100),
      data: [
        { name: 'Passing', value: passing, color: '#10b981' },
        { name: 'Failing', value: total - passing, color: '#ef4444' },
      ],
    };
  }

  if (live && !measured) {
    // NOT the sample arm. A seeded 75% beside a note saying the count is unreadable is
    // the contradiction this split exists to remove.
    return { live: true, measured: false, total: null, passRate: null, data: [] };
  }

  return {
    live: false,
    measured: true,
    total: sample.total,
    passRate: sample.total ? Math.round((sample.passing / sample.total) * 100) : null,
    data: [
      { name: 'Passing', value: sample.passing, color: '#10b981' },
      { name: 'Failing', value: sample.total - sample.passing, color: '#ef4444' },
    ],
  };
}

/**
 * Sum a node's child counts, excluding the unmeasured ones and reporting how many.
 *
 * `null` in, `null` out when NOTHING was measured — a parent over entirely unknown
 * children is unknown, not 0. `measured`/`attempted` make a partial sum legible as a
 * floor rather than letting it masquerade as a total.
 */
export function sumMeasured(counts: (number | null)[]): {
  total: number | null;
  measured: number;
  attempted: number;
} {
  const measured = counts.filter((c): c is number => c !== null);
  return {
    total: measured.length ? measured.reduce((a, b) => a + b, 0) : null,
    measured: measured.length,
    attempted: counts.length,
  };
}

/**
 * Label for a count that may be unmeasured.
 *
 * `=== null` and not `??`/`||`: `0 ?? 'unknown'` keeps the zero but `0 || 'unknown'`
 * destroys it, and the measured zero is half the invariant. Returns null when there is
 * nothing to render at all, so callers can omit the chip rather than print an empty one.
 */
export function countLabel(
  count: number | null,
  opts: { showZero: boolean; unknownText?: string },
): string | null {
  if (count === null) return opts.unknownText ?? 'unknown';
  if (count === 0 && !opts.showZero) return null;
  return String(count);
}

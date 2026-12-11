/**
 * AI throttle-quota rollups — the honesty logic for the AI Limits tab.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `/api/v1/govern/service-quotas/ai` returns real, measured AWS Service Quotas data and
 * had ZERO consumers. Giving it a surface is easy; giving it an honest one is the work,
 * because the payload describes CEILINGS and carries no usage value at all:
 *
 *   Measured 2026-10-26 against the live backend (us-east-1), 400 surfaced of 811 matched.
 *   `has_usage_metric` by category:
 *       rps          217 rows,  89 with a metric
 *       rpm           96 rows,   0 with a metric
 *       throughput    47 rows,   0 with a metric
 *       concurrency   37 rows,   9 with a metric
 *       tpm            3 rows,   0 with a metric
 *   and by service:
 *       bedrock-agentcore  89 of 147   (AWS/Usage CallCount)
 *       sagemaker           9 of  86   (AWS/Usage ResourceCount)
 *       bedrock             0 of 167
 *
 * So the 98 observable rows are API CALL RATES and RESOURCE COUNTS. Zero of the 50 rows
 * that limit model token throughput (tpm/tpd/provisioned throughput) publish a usage
 * metric, and zero of Bedrock's 167 throttle quotas do. `has_usage_metric` is therefore a
 * statement about OBSERVABILITY and never a usage value: there is no utilisation figure to
 * compute from this payload and this module deliberately computes none.
 *
 * (The by-category figures above are not the ones an earlier revision recorded. They
 * changed when the backend's truncation was made per-service fair: a flat `[:400]`
 * head-slice was surfacing only 6 of AgentCore's 147 quotas, which hid 89 of the 98
 * observable rows in the account. Numbers in this header are from the fair-truncation
 * payload — re-measure before quoting them, do not trust the comment.)
 *
 * Pure functions, no React: vitest in this package runs with no jsdom, so component bodies
 * cannot be rendered and the honesty logic has to be somewhere assertable. Established
 * pattern here — see `readFailure.ts`, `guardrailEfficacyDerive.ts`, `attributionDerive.ts`.
 */

import type {
  GovernAiCapacityQuota,
  GovernAiCapacityQuotasResponse,
} from '../../../api/client';

/** Shown when an input was not measured. Mirrors `KpiProvenance.NOT_MEASURED`. */
export const QUOTA_NOT_MEASURED = '—';

/** Category label + the dimension it throttles, for a reader who does not know the codes. */
export const CATEGORY_LABELS: Record<GovernAiCapacityQuota['category'], string> = {
  tpm: 'Tokens / min',
  tpd: 'Tokens / day',
  rpm: 'Requests / min',
  rps: 'Requests / sec',
  tps: 'Transactions / sec',
  concurrency: 'Concurrency',
  throughput: 'Provisioned throughput',
  throttle: 'Other throttle',
};

/**
 * The headline numbers.
 *
 * Every count here is either measured or `null`. There is no zero-as-unknown: a read that
 * did not happen leaves `null`, and a measured zero is a number. `null` is also why the
 * renderer must use `=== null` and never `||`/`??` with a numeric default — `0 || x`
 * silently replaces a real zero and `null < n` is TRUE, which would paint an unmeasured
 * figure as a threshold breach.
 */
export interface AiQuotaRollup {
  /** Rows actually in the payload. `null` when the read did not succeed. */
  surfaced: number | null;
  /** Rows that matched the throttle filter in AWS, before AVA's display cap. */
  matched: number | null;
  /** matched − surfaced. Rows that exist and are NOT described by this payload. */
  hiddenByCap: number | null;

  /** Surfaced rows for which AWS publishes a CloudWatch usage metric. */
  observable: number | null;
  /** Surfaced rows for which it does not. observable + unobservable === surfaced. */
  unobservable: number | null;
  /**
   * Rows whose observability is UNKNOWN because they were cut by the cap. The third
   * bucket: observable + unobservable + observabilityUnknown === matched.
   */
  observabilityUnknown: number | null;

  /** Surfaced rows that can be raised by a quota-increase request. */
  adjustable: number | null;
  /** Surfaced rows that cannot. adjustable + fixed === surfaced. */
  fixed: number | null;

  /** Service codes whose ListServiceQuotas walk completed. */
  servicesMeasured: number | null;
  /** Service codes that errored or were not permitted. */
  servicesUnmeasured: number | null;
  /** measured + unmeasured === attempted. */
  servicesAttempted: number | null;

  /**
   * Throughput ceilings (tpm/tpd/rpm/rps/tps/throughput) among the surfaced rows, and how
   * many publish a usage metric.
   */
  throughputCeilings: number | null;
  throughputObservable: number | null;

  /**
   * The narrower, sharper cut: rows that limit MODEL token throughput — tokens per
   * minute/day and provisioned throughput. Separate from `throughput*` because the
   * observable rows in that wider set are all API call-rate quotas, which would make
   * "89 of 363 observable" read as partial coverage of model capacity when coverage of
   * model capacity is in fact 0 of 50 on this account.
   */
  modelThroughputCeilings: number | null;
  modelThroughputObservable: number | null;

  /** True only when the payload is a real measurement with rows in it. */
  isLive: boolean;
  /** True when AWS answered for some services but not all — a partial read, not "Demo". */
  isPartial: boolean;
  region: string | null;
  note: string | null;
}

const EMPTY_ROLLUP: AiQuotaRollup = {
  surfaced: null,
  matched: null,
  hiddenByCap: null,
  observable: null,
  unobservable: null,
  observabilityUnknown: null,
  adjustable: null,
  fixed: null,
  servicesMeasured: null,
  servicesUnmeasured: null,
  servicesAttempted: null,
  throughputCeilings: null,
  throughputObservable: null,
  modelThroughputCeilings: null,
  modelThroughputObservable: null,
  isLive: false,
  isPartial: false,
  region: null,
  note: null,
};

/** Categories that throttle throughput rather than counting concurrent things. */
const THROUGHPUT_CATEGORIES: ReadonlySet<GovernAiCapacityQuota['category']> = new Set([
  'tpm',
  'tpd',
  'rpm',
  'rps',
  'tps',
  'throughput',
]);

export function isThroughputCategory(c: GovernAiCapacityQuota['category']): boolean {
  return THROUGHPUT_CATEGORIES.has(c);
}

/**
 * Categories that limit MODEL token throughput specifically — what an agent fleet actually
 * consumes. `rps`/`rpm` are excluded: on this account those are overwhelmingly control-plane
 * API call rates (`Rate of GetMemory requests`), which is a different thing from how many
 * tokens a model will serve.
 */
const MODEL_THROUGHPUT_CATEGORIES: ReadonlySet<GovernAiCapacityQuota['category']> = new Set([
  'tpm',
  'tpd',
  'throughput',
]);

export function isModelThroughputCategory(c: GovernAiCapacityQuota['category']): boolean {
  return MODEL_THROUGHPUT_CATEGORIES.has(c);
}

/**
 * Roll the payload up into the headline figures.
 *
 * `null` in gives the all-`null` rollup: a failed or absent read must be distinguishable
 * from an account with no AI quotas, and both must be distinguishable from zero.
 */
export function rollupAiQuotas(
  resp: GovernAiCapacityQuotasResponse | null,
): AiQuotaRollup {
  if (resp === null) return { ...EMPTY_ROLLUP };

  const rows = Array.isArray(resp.quotas) ? resp.quotas : [];
  const surfaced = rows.length;

  // `total_matched` is a newer response field. An older backend omits it, and in that case
  // the matched population is genuinely UNKNOWN — it must not fall back to `surfaced`,
  // which would silently assert "nothing was hidden". Note `typeof === 'number'` rather
  // than a truthiness test: a legitimately-measured 0 is falsy.
  const matched =
    typeof resp.total_matched === 'number' ? resp.total_matched : null;

  const observable = rows.filter((q) => q.has_usage_metric === true).length;
  const unobservable = surfaced - observable;
  const throughputRows = rows.filter((q) => isThroughputCategory(q.category));
  const modelThroughputRows = rows.filter((q) => isModelThroughputCategory(q.category));
  const adjustable = rows.filter((q) => q.adjustable === true).length;

  const measured = Array.isArray(resp.services_available)
    ? resp.services_available.length
    : null;
  const unmeasured = Array.isArray(resp.services_unavailable)
    ? resp.services_unavailable.length
    : null;

  return {
    surfaced,
    matched,
    hiddenByCap: matched === null ? null : Math.max(0, matched - surfaced),
    observable,
    unobservable,
    observabilityUnknown: matched === null ? null : Math.max(0, matched - surfaced),
    adjustable,
    fixed: surfaced - adjustable,
    servicesMeasured: measured,
    servicesUnmeasured: unmeasured,
    servicesAttempted:
      measured === null || unmeasured === null ? null : measured + unmeasured,
    throughputCeilings: throughputRows.length,
    throughputObservable: throughputRows.filter((q) => q.has_usage_metric === true)
      .length,
    modelThroughputCeilings: modelThroughputRows.length,
    modelThroughputObservable: modelThroughputRows.filter(
      (q) => q.has_usage_metric === true,
    ).length,
    // A payload can be `live: true` with zero rows (service reachable, nothing matched).
    // That is a measured empty, not a live surface — the badge floor is a row count.
    isLive: resp.live === true && surfaced > 0,
    isPartial:
      resp.live === true &&
      surfaced > 0 &&
      Array.isArray(resp.services_unavailable) &&
      resp.services_unavailable.length > 0,
    region: typeof resp.region === 'string' && resp.region !== '' ? resp.region : null,
    note: typeof resp.note === 'string' && resp.note !== '' ? resp.note : null,
  };
}

/** One stacked bar per throttle dimension: observable vs not. */
export interface CategoryObservabilityRow {
  category: GovernAiCapacityQuota['category'];
  label: string;
  total: number;
  observable: number;
  unobservable: number;
}

/**
 * Observability per throttle dimension, largest group first.
 *
 * This is the chart that carries the finding: the tall bars (tpm, rpm) are entirely
 * "unobservable". Only categories actually present are returned — an empty bar for a
 * dimension this account has no quotas in would read as a coverage gap rather than an
 * absence.
 */
export function byCategoryObservability(
  quotas: GovernAiCapacityQuota[],
): CategoryObservabilityRow[] {
  const acc = new Map<GovernAiCapacityQuota['category'], { total: number; observable: number }>();
  for (const q of quotas) {
    const cur = acc.get(q.category) ?? { total: 0, observable: 0 };
    cur.total += 1;
    if (q.has_usage_metric === true) cur.observable += 1;
    acc.set(q.category, cur);
  }
  return [...acc.entries()]
    .map(([category, v]) => ({
      category,
      label: CATEGORY_LABELS[category] ?? category,
      total: v.total,
      observable: v.observable,
      unobservable: v.total - v.observable,
    }))
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
}

/** Per-service "shown of matched" — the two numbers must never be conflated. */
export interface ServiceCoverageRow {
  serviceCode: string;
  serviceName: string;
  shown: number;
  /** `null` when the backend did not report a matched count for this service. */
  matched: number | null;
  /** matched − shown, or `null` when matched is unknown. */
  hidden: number | null;
}

/**
 * Per-service coverage.
 *
 * `by_service` used to carry the PRE-truncation counts while `quotas` carried the
 * post-truncation list, so the live payload reported bedrock=578 beside a 400-row list —
 * a breakdown that cannot be drawn. The backend now scopes `by_service` to the surfaced
 * rows and keeps the denominator in `by_service_matched`; this function recounts `shown`
 * from the rows themselves anyway, so a backend that regresses cannot make the bar chart
 * lie. `matched` is the only value taken on trust, and it is rendered as a denominator.
 */
export function byServiceCoverage(
  resp: GovernAiCapacityQuotasResponse | null,
): ServiceCoverageRow[] {
  if (resp === null) return [];
  const rows = Array.isArray(resp.quotas) ? resp.quotas : [];
  const names = new Map<string, string>();
  const shown = new Map<string, number>();
  for (const q of rows) {
    shown.set(q.service_code, (shown.get(q.service_code) ?? 0) + 1);
    if (!names.has(q.service_code)) names.set(q.service_code, q.service_name || q.service_code);
  }
  const matchedMap = resp.by_service_matched ?? {};
  // Union: a service can have matched rows and zero surfaced rows.
  const codes = new Set<string>([...shown.keys(), ...Object.keys(matchedMap)]);
  return [...codes]
    .map((code) => {
      const s = shown.get(code) ?? 0;
      const m = typeof matchedMap[code] === 'number' ? matchedMap[code] : null;
      return {
        serviceCode: code,
        serviceName: names.get(code) ?? code,
        shown: s,
        matched: m,
        hidden: m === null ? null : Math.max(0, m - s),
      };
    })
    .sort((a, b) => (b.matched ?? b.shown) - (a.matched ?? a.shown) || a.serviceCode.localeCompare(b.serviceCode));
}

// ─────────────────────────── Filtering ───────────────────────────

export type QuotaServiceFilter = 'all' | string;
export type QuotaAdjustableFilter = 'all' | 'adjustable' | 'fixed';
export type QuotaObservableFilter = 'all' | 'observable' | 'unobservable';

export interface AiQuotaFilters {
  service: QuotaServiceFilter;
  adjustable: QuotaAdjustableFilter;
  observable: QuotaObservableFilter;
  category: 'all' | GovernAiCapacityQuota['category'];
  /** Case-insensitive substring over the quota name and code. */
  search: string;
}

export const DEFAULT_AI_QUOTA_FILTERS: AiQuotaFilters = {
  service: 'all',
  adjustable: 'all',
  observable: 'all',
  category: 'all',
  search: '',
};

/** Apply the filter set. Pure, so the row-count copy and the table cannot disagree. */
export function filterQuotas(
  quotas: GovernAiCapacityQuota[],
  f: AiQuotaFilters,
): GovernAiCapacityQuota[] {
  const needle = f.search.trim().toLowerCase();
  return quotas.filter((q) => {
    if (f.service !== 'all' && q.service_code !== f.service) return false;
    if (f.adjustable === 'adjustable' && q.adjustable !== true) return false;
    if (f.adjustable === 'fixed' && q.adjustable === true) return false;
    if (f.observable === 'observable' && q.has_usage_metric !== true) return false;
    if (f.observable === 'unobservable' && q.has_usage_metric === true) return false;
    if (f.category !== 'all' && q.category !== f.category) return false;
    if (needle !== '') {
      const hay = `${q.quota_name} ${q.quota_code}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

// ─────────────────────────── Formatting ───────────────────────────

/**
 * Render a ceiling.
 *
 * `null` → the not-measured dash, because AWS returning no Value is not a limit of zero.
 * A measured `0` renders as "0" and must survive: 47 Bedrock provisioned-throughput rows
 * on this account report a real 0.0 (verified directly against
 * `service-quotas get-service-quota --quota-code L-FE44174A`, which returns Value: 0.0),
 * and showing those as "—" would hide a true finding — no provisioned throughput is
 * committed. Hence `value === null`, never `!value` or `value || …`.
 */
export function formatCeiling(value: number | null): string {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return QUOTA_NOT_MEASURED;
  }
  if (value === 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${trimZeros(value / 1_000_000_000)}B`;
  if (abs >= 1_000_000) return `${trimZeros(value / 1_000_000)}M`;
  if (abs >= 10_000) return `${trimZeros(value / 1_000)}K`;
  return trimZeros(value);
}

function trimZeros(n: number): string {
  const s = n.toFixed(n % 1 === 0 ? 0 : 1);
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

/**
 * The on-screen sentence about what this data is not.
 *
 * Built here rather than inlined in JSX so the numbers in the copy come from the same
 * rollup the tiles use and cannot drift from them. Returns `null` when there is nothing
 * measured to qualify — a caveat about absent data would itself be a claim.
 */
export function ceilingCaveat(r: AiQuotaRollup): string | null {
  if (r.surfaced === null || r.observable === null) return null;
  if (r.surfaced === 0) return null;
  const head =
    `These are ceilings, not utilisation. AWS publishes a CloudWatch usage metric for ` +
    `${r.observable} of the ${r.surfaced} quotas shown`;
  const model =
    r.modelThroughputCeilings === null || r.modelThroughputObservable === null
      ? ''
      : `, and for ${r.modelThroughputObservable} of the ${r.modelThroughputCeilings} that ` +
        `limit model token throughput`;
  return (
    `${head}${model}. Where there is no metric, proximity to the limit is not observable ` +
    `here — so no headroom, utilisation, runway or risk figure is computed from these rows. ` +
    `A quota with no usage beside it tells you the ceiling and nothing about how close you are to it.`
  );
}

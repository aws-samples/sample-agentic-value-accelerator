/**
 * GATES for `aiQuotaDerive.ts` — the honesty logic behind the AI Throttle Ceilings tab.
 *
 * The tab renders `/api/v1/govern/service-quotas/ai`, which carries CEILINGS and an
 * observability flag and no usage value whatsoever. Everything here exists to stop that
 * payload being presented as a capacity assessment:
 *
 *   - a failed read must produce `null`, never `0`, for every figure;
 *   - a MEASURED zero ceiling must survive (47 Bedrock provisioned-throughput rows on the
 *     live account report a real `Value: 0.0`);
 *   - the buckets must close: observable + unobservable + unknown === matched;
 *   - the per-service bar must be recounted from the rows, not trusted from a counter
 *     field, because that field previously described a different population;
 *   - `live` is a FLOOR — a `live: true` payload with no rows is not a live surface.
 *
 * vitest in this package runs with no jsdom, so no component is rendered here. That is
 * exactly why the logic lives in a pure module rather than inside the TSX.
 */

import { describe, expect, it } from 'vitest';
import {
  rollupAiQuotas,
  byCategoryObservability,
  byServiceCoverage,
  filterQuotas,
  formatCeiling,
  ceilingCaveat,
  isModelThroughputCategory,
  DEFAULT_AI_QUOTA_FILTERS,
  QUOTA_NOT_MEASURED,
} from '../components/govern/operations/aiQuotaDerive';
import type {
  GovernAiCapacityQuota,
  GovernAiCapacityQuotasResponse,
} from '../api/client';

function q(over: Partial<GovernAiCapacityQuota> = {}): GovernAiCapacityQuota {
  return {
    service_code: 'bedrock',
    service_name: 'Amazon Bedrock',
    quota_code: 'L-AAA',
    quota_name: 'On-demand model inference tokens per minute for Example',
    value: 300000,
    unit: 'None',
    adjustable: true,
    global_quota: false,
    category: 'tpm',
    usage_metric_namespace: null,
    usage_metric_name: null,
    has_usage_metric: false,
    ...over,
  };
}

function resp(
  over: Partial<GovernAiCapacityQuotasResponse> = {},
): GovernAiCapacityQuotasResponse {
  const quotas = over.quotas ?? [q()];
  const base: GovernAiCapacityQuotasResponse = {
    quotas,
    total: quotas.length,
    by_service: {},
    by_service_matched: {},
    total_matched: quotas.length,
    adjustable_count: 0,
    with_usage_metric_count: 0,
    services_available: ['bedrock', 'sagemaker', 'bedrock-agentcore'],
    services_unavailable: [],
    truncated: false,
    region: 'us-east-1',
    live: true,
    source: 'service-quotas',
    note: null,
  };
  // `quotas` reassigned after the spread rather than listed twice in the literal: a
  // duplicate key is a TS1117 error, and `...over` would otherwise be able to drop the
  // rows the helper was asked to build around.
  return { ...base, ...over, quotas };
}

describe('rollupAiQuotas — a failed read is null, never zero', () => {
  it('returns every figure as null for a null payload', () => {
    const r = rollupAiQuotas(null);
    const numeric = [
      r.surfaced, r.matched, r.hiddenByCap,
      r.observable, r.unobservable, r.observabilityUnknown,
      r.adjustable, r.fixed,
      r.servicesMeasured, r.servicesUnmeasured, r.servicesAttempted,
      r.throughputCeilings, r.throughputObservable,
      r.modelThroughputCeilings, r.modelThroughputObservable,
    ];
    for (const v of numeric) {
      expect(v).toBeNull();
    }
    // The specific trap: 0 would render as a measured count and `null < n` is TRUE, so a
    // zero here would also pass any threshold test as if it were a measurement.
    expect(numeric).not.toContain(0);
    expect(r.isLive).toBe(false);
  });

  it('distinguishes a measured-empty account from a failed read', () => {
    const measuredEmpty = rollupAiQuotas(
      resp({ quotas: [], total: 0, total_matched: 0 }),
    );
    expect(measuredEmpty.surfaced).toBe(0);
    expect(measuredEmpty.matched).toBe(0);
    expect(rollupAiQuotas(null).surfaced).toBeNull();
    // Same screen, two different truths, and they must not collapse.
    expect(measuredEmpty.surfaced).not.toBe(rollupAiQuotas(null).surfaced);
  });

  it('leaves matched null when the backend omits total_matched rather than assuming nothing was hidden', () => {
    const older = resp({ quotas: [q(), q({ quota_code: 'L-BBB' })] });
    // Simulate an older backend: the field is absent from the wire.
    delete (older as Partial<GovernAiCapacityQuotasResponse>).total_matched;
    const r = rollupAiQuotas(older);
    expect(r.surfaced).toBe(2);
    expect(r.matched).toBeNull();
    expect(r.hiddenByCap).toBeNull();
    expect(r.observabilityUnknown).toBeNull();
  });
});

describe('rollupAiQuotas — the buckets must close', () => {
  const rows = [
    q({ quota_code: 'L-1', has_usage_metric: true, category: 'rps' }),
    q({ quota_code: 'L-2', has_usage_metric: false, category: 'tpm' }),
    q({ quota_code: 'L-3', has_usage_metric: false, category: 'throughput', adjustable: false }),
  ];

  it('observable + unobservable === surfaced', () => {
    const r = rollupAiQuotas(resp({ quotas: rows }));
    expect(r.observable! + r.unobservable!).toBe(r.surfaced);
    expect(r.observable).toBe(1);
    expect(r.unobservable).toBe(2);
  });

  it('observable + unobservable + observabilityUnknown === matched — three buckets, not two', () => {
    const r = rollupAiQuotas(resp({ quotas: rows, total_matched: 10 }));
    expect(r.matched).toBe(10);
    expect(r.observabilityUnknown).toBe(7);
    expect(r.observable! + r.unobservable! + r.observabilityUnknown!).toBe(r.matched);
  });

  it('adjustable + fixed === surfaced', () => {
    const r = rollupAiQuotas(resp({ quotas: rows }));
    expect(r.adjustable! + r.fixed!).toBe(r.surfaced);
    expect(r.fixed).toBe(1);
  });

  it('servicesMeasured + servicesUnmeasured === servicesAttempted', () => {
    const r = rollupAiQuotas(
      resp({
        quotas: rows,
        services_available: ['bedrock'],
        services_unavailable: ['sagemaker', 'bedrock-agentcore'],
      }),
    );
    expect(r.servicesMeasured).toBe(1);
    expect(r.servicesUnmeasured).toBe(2);
    expect(r.servicesAttempted).toBe(3);
    expect(r.servicesMeasured! + r.servicesUnmeasured!).toBe(r.servicesAttempted);
  });

  it('a partial read is flagged as partial, not as Demo', () => {
    const r = rollupAiQuotas(
      resp({ quotas: rows, services_unavailable: ['sagemaker'] }),
    );
    expect(r.isLive).toBe(true);
    expect(r.isPartial).toBe(true);
  });
});

describe('rollupAiQuotas — live is a floor carrying a row count', () => {
  it('a live:true payload with no rows is not a live surface', () => {
    const r = rollupAiQuotas(resp({ quotas: [], total: 0, live: true }));
    expect(r.isLive).toBe(false);
  });

  it('a live:false payload with rows is not a live surface either', () => {
    const r = rollupAiQuotas(resp({ quotas: [q()], live: false }));
    expect(r.isLive).toBe(false);
  });

  it('live only when both hold', () => {
    expect(rollupAiQuotas(resp({ quotas: [q()], live: true })).isLive).toBe(true);
  });
});

describe('rollupAiQuotas — model throughput is cut separately from request rates', () => {
  it('counts only tpm/tpd/provisioned-throughput as model throughput', () => {
    expect(isModelThroughputCategory('tpm')).toBe(true);
    expect(isModelThroughputCategory('tpd')).toBe(true);
    expect(isModelThroughputCategory('throughput')).toBe(true);
    // rps/rpm on this account are overwhelmingly control-plane API call rates, which is a
    // different thing from how many tokens a model will serve. Folding them in is what
    // would turn "0 of 50 observable" into a reassuring "89 of 363".
    expect(isModelThroughputCategory('rps')).toBe(false);
    expect(isModelThroughputCategory('rpm')).toBe(false);
    expect(isModelThroughputCategory('concurrency')).toBe(false);
  });

  it('an observable API call rate does not make model throughput observable', () => {
    const r = rollupAiQuotas(
      resp({
        quotas: [
          q({ quota_code: 'L-RPS', category: 'rps', has_usage_metric: true }),
          q({ quota_code: 'L-TPM', category: 'tpm', has_usage_metric: false }),
          q({ quota_code: 'L-PT', category: 'throughput', has_usage_metric: false }),
        ],
      }),
    );
    expect(r.observable).toBe(1);
    expect(r.modelThroughputCeilings).toBe(2);
    expect(r.modelThroughputObservable).toBe(0);
  });
});

describe('formatCeiling — a measured zero survives, an absent value does not become one', () => {
  it('renders a measured zero as "0" and not as the not-measured dash', () => {
    expect(formatCeiling(0)).toBe('0');
    expect(formatCeiling(0)).not.toBe(QUOTA_NOT_MEASURED);
  });

  it('renders an absent ceiling as the not-measured dash and not as "0"', () => {
    expect(formatCeiling(null)).toBe(QUOTA_NOT_MEASURED);
    expect(formatCeiling(null)).not.toBe('0');
  });

  it('abbreviates large ceilings without losing the small ones', () => {
    expect(formatCeiling(300000)).toBe('300K');
    expect(formatCeiling(100000000)).toBe('100M');
    expect(formatCeiling(5000)).toBe('5000');
    expect(formatCeiling(10)).toBe('10');
  });
});

describe('byServiceCoverage — shown and matched are never conflated', () => {
  it('recounts shown from the rows rather than trusting by_service', () => {
    // A backend that regressed to the old behaviour: by_service says 578 beside 2 rows.
    const r = byServiceCoverage(
      resp({
        quotas: [q({ quota_code: 'L-1' }), q({ quota_code: 'L-2' })],
        by_service: { bedrock: 578 },
        by_service_matched: { bedrock: 578 },
        total_matched: 578,
      }),
    );
    expect(r).toHaveLength(1);
    expect(r[0].shown).toBe(2);
    expect(r[0].matched).toBe(578);
    expect(r[0].hidden).toBe(576);
    // The impossible value must not reach the chart.
    expect(r[0].shown).not.toBe(578);
  });

  it('leaves matched null when the backend reports none for that service', () => {
    const r = byServiceCoverage(
      resp({ quotas: [q()], by_service_matched: {}, total_matched: 1 }),
    );
    expect(r[0].matched).toBeNull();
    expect(r[0].hidden).toBeNull();
  });

  it('includes a service that matched rows but surfaced none', () => {
    const r = byServiceCoverage(
      resp({
        quotas: [q({ service_code: 'bedrock' })],
        by_service_matched: { bedrock: 1, sagemaker: 40 },
        total_matched: 41,
      }),
    );
    const sm = r.find((x) => x.serviceCode === 'sagemaker');
    expect(sm).toBeDefined();
    expect(sm!.shown).toBe(0);
    expect(sm!.matched).toBe(40);
    expect(sm!.hidden).toBe(40);
  });

  it('returns nothing for a null payload', () => {
    expect(byServiceCoverage(null)).toEqual([]);
  });
});

describe('byCategoryObservability', () => {
  it('splits each dimension into observable and unobservable that sum to its total', () => {
    const rows = byCategoryObservability([
      q({ quota_code: 'L-1', category: 'tpm', has_usage_metric: false }),
      q({ quota_code: 'L-2', category: 'tpm', has_usage_metric: false }),
      q({ quota_code: 'L-3', category: 'rps', has_usage_metric: true }),
    ]);
    for (const r of rows) {
      expect(r.observable + r.unobservable).toBe(r.total);
    }
    const tpm = rows.find((r) => r.category === 'tpm')!;
    expect(tpm.total).toBe(2);
    expect(tpm.observable).toBe(0);
  });

  it('omits dimensions the account has no quotas in, rather than drawing an empty bar', () => {
    const rows = byCategoryObservability([q({ category: 'tpm' })]);
    expect(rows.map((r) => r.category)).toEqual(['tpm']);
    expect(rows.find((r) => r.category === 'concurrency')).toBeUndefined();
  });
});

describe('filterQuotas', () => {
  const rows = [
    q({ quota_code: 'L-ADJ', adjustable: true, has_usage_metric: false, category: 'tpm' }),
    q({ quota_code: 'L-FIX', adjustable: false, has_usage_metric: true, category: 'rps',
        service_code: 'bedrock-agentcore', quota_name: 'Rate of GetMemory requests' }),
  ];

  it('passes everything by default', () => {
    expect(filterQuotas(rows, DEFAULT_AI_QUOTA_FILTERS)).toHaveLength(2);
  });

  it('splits adjustable from fixed with no row in both and none lost', () => {
    const adj = filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, adjustable: 'adjustable' });
    const fix = filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, adjustable: 'fixed' });
    expect(adj.map((r) => r.quota_code)).toEqual(['L-ADJ']);
    expect(fix.map((r) => r.quota_code)).toEqual(['L-FIX']);
    expect(adj.length + fix.length).toBe(rows.length);
  });

  it('splits observable from unobservable the same way', () => {
    const obs = filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, observable: 'observable' });
    const un = filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, observable: 'unobservable' });
    expect(obs.map((r) => r.quota_code)).toEqual(['L-FIX']);
    expect(un.map((r) => r.quota_code)).toEqual(['L-ADJ']);
    expect(obs.length + un.length).toBe(rows.length);
  });

  it('filters by service and by dimension', () => {
    expect(
      filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, service: 'bedrock-agentcore' }),
    ).toHaveLength(1);
    expect(filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, category: 'tpm' })).toHaveLength(1);
  });

  it('searches the name and the L-code, case-insensitively', () => {
    expect(filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, search: 'getmemory' })).toHaveLength(1);
    expect(filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, search: 'l-adj' })).toHaveLength(1);
    expect(filterQuotas(rows, { ...DEFAULT_AI_QUOTA_FILTERS, search: 'zzz' })).toHaveLength(0);
  });
});

describe('ceilingCaveat — the screen must say what this data is not', () => {
  it('names the observable fraction and refuses the derived vocabulary', () => {
    const r = rollupAiQuotas(
      resp({
        quotas: [
          q({ quota_code: 'L-1', category: 'tpm', has_usage_metric: false }),
          q({ quota_code: 'L-2', category: 'rps', has_usage_metric: true }),
        ],
      }),
    );
    const text = ceilingCaveat(r);
    expect(text).not.toBeNull();
    expect(text).toContain('ceilings, not utilisation');
    expect(text).toContain('1 of the 2 quotas shown');
    expect(text).toContain('0 of the 1 that limit model token throughput');
    // It must disclaim the four figures AVA deliberately does not compute.
    for (const word of ['headroom', 'utilisation', 'runway', 'risk']) {
      expect(text!.toLowerCase()).toContain(word);
    }
  });

  it('says nothing when there is nothing measured to qualify', () => {
    expect(ceilingCaveat(rollupAiQuotas(null))).toBeNull();
    expect(ceilingCaveat(rollupAiQuotas(resp({ quotas: [], total: 0 })))).toBeNull();
  });
});

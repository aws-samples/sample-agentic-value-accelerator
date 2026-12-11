/**
 * Guardrail refusals are unmeasured, and the frontend must not invent them in EITHER
 * direction.
 *
 * THE TWO CONTRADICTORY CLAIMS THIS GATES, both from the same payload on 2026-11-01:
 *
 *   ConfigGuardrailsSideBySide   labelled 9,500 INTERVENTIONS as "blocked" and derived
 *                                "160 allowed" by subtraction -> 98.3% refusal rate
 *   guardrailTelemetryMetrics    `g.blocked ?? 0` -> "0 blocked, 0% block rate"
 *
 * One surface said 98.3% refused, the other said 0%, on an estate where AWS publishes no
 * InvocationsBlocked series at all and nothing was measured as refused. Measured truth:
 * 9,660 invocations, 9,500 interventions, of which 8,050 are SensitiveInformationPolicy -
 * predominantly PII masking that RETURNS a response.
 *
 * `tsc` catches only part of this. Making `blocked` nullable turned up 8 sites across 4
 * files, but `blocked ?? 0` and `interventions - invocations` are both perfectly valid
 * TypeScript, so only assertions about the VALUE stop them coming back.
 */

import { describe, expect, it } from 'vitest';

import type { AwsGuardrailTelemetryResponse } from '../api/client';
import { addMeasured, metricsByTemplateId } from '../components/govern/guardrailTelemetryMetrics';
import type { GuardrailTemplate } from '../types';

const template = (id: string, guardrailId: string | null) =>
  ({ template_id: id, guardrail_id: guardrailId, name: id } as unknown as GuardrailTemplate);

function telemetry(
  rows: Array<{ id: string; invocations: number; interventions: number; blocked: number | null }>,
  totalBlocked: number | null = null,
): AwsGuardrailTelemetryResponse {
  return {
    guardrails: rows.map(r => ({
      guardrail_id: r.id,
      name: r.id,
      status: 'READY',
      version: 'DRAFT',
      invocations: r.invocations,
      interventions: r.interventions,
      blocked: r.blocked,
      intervention_rate_pct: r.invocations ? (r.interventions / r.invocations) * 100 : 0,
      has_metrics: true,
    })) as AwsGuardrailTelemetryResponse['guardrails'],
    by_policy: [],
    total_guardrails: rows.length,
    total_invocations: rows.reduce((a, r) => a + r.invocations, 0),
    total_interventions: rows.reduce((a, r) => a + r.interventions, 0),
    total_blocked: totalBlocked,
    intervention_rate_pct: 0,
    guardrails_with_metrics: rows.length,
    window_days: 30,
    live: true,
    source: 'test',
  };
}

describe('metricsByTemplateId keeps an unmeasured refusal count null', () => {
  const LIVE = telemetry([{ id: 'gr1', invocations: 9660, interventions: 9500, blocked: null }]);

  it('does not coerce blocked to 0', () => {
    // THE regression: `g.blocked ?? 0`.
    const m = metricsByTemplateId([template('t1', 'gr1')], LIVE).get('t1')!;
    expect(m.blocked_count).toBeNull();
  });

  it('does not derive an allowed count from an unmeasured blocked count', () => {
    // A masked invocation was both acted on AND answered, so "allowed" is not
    // invocations-minus-blocked. With blocked null this used to report ALL 9,660 as
    // allowed.
    const m = metricsByTemplateId([template('t1', 'gr1')], LIVE).get('t1')!;
    expect(m.allowed_count).toBeNull();
  });

  it('does not publish a 0% block rate', () => {
    // 0% reads as a measured all-clear, which is the opposite of unknown.
    const m = metricsByTemplateId([template('t1', 'gr1')], LIVE).get('t1')!;
    expect(m.block_rate).toBeNull();
  });

  it('still reports the measured invocation count', () => {
    const m = metricsByTemplateId([template('t1', 'gr1')], LIVE).get('t1')!;
    expect(m.total_invocations).toBe(9660);
  });
});

describe('metricsByTemplateId passes a measured refusal count through', () => {
  const MEASURED = telemetry([{ id: 'gr1', invocations: 100, interventions: 40, blocked: 7 }]);

  it('reports the number AWS gave', () => {
    const m = metricsByTemplateId([template('t1', 'gr1')], MEASURED).get('t1')!;
    expect(m.blocked_count).toBe(7);
    expect(m.allowed_count).toBe(93);
    expect(m.block_rate).toBe(7);
  });

  it('keeps a measured zero as zero', () => {
    // If AWS says 0 refusals, that IS a finding and must not flatten to null.
    const zero = telemetry([{ id: 'gr1', invocations: 100, interventions: 40, blocked: 0 }]);
    const m = metricsByTemplateId([template('t1', 'gr1')], zero).get('t1')!;
    expect(m.blocked_count).toBe(0);
    expect(m.block_rate).toBe(0);
    expect(m.allowed_count).toBe(100);
  });

  it('reports a null block rate for a measured count over zero traffic', () => {
    const idle = telemetry([{ id: 'gr1', invocations: 0, interventions: 0, blocked: 0 }]);
    const m = metricsByTemplateId([template('t1', 'gr1')], idle).get('t1')!;
    expect(m.block_rate).toBeNull();
  });
});

describe('addMeasured', () => {
  it('leaves the accumulator null when nothing has been measured', () => {
    // Four accumulators did `total += m.blocked_count` and summed a fleet of nulls into
    // a confident 0.
    let acc: number | null = null;
    for (const v of [null, null, null]) acc = addMeasured(acc, v);
    expect(acc).toBeNull();
  });

  it('starts the total at the first measured value, not at zero plus it', () => {
    expect(addMeasured(null, 7)).toBe(7);
  });

  it('sums only the measured values in a mixed fleet', () => {
    let acc: number | null = null;
    for (const v of [null, 5, null, 2]) acc = addMeasured(acc, v);
    expect(acc).toBe(7);
  });

  it('keeps a measured zero, which makes the total non-null', () => {
    // The distinction that matters: a fleet that measured 0 refusals is NOT the same as
    // a fleet that could not measure them.
    expect(addMeasured(null, 0)).toBe(0);
  });

  it('is unaffected by a null arriving after real values', () => {
    expect(addMeasured(7, null)).toBe(7);
  });

  it('treats undefined like null, for a payload missing the field entirely', () => {
    expect(addMeasured(null, undefined as unknown as number | null)).toBeNull();
    expect(addMeasured(3, undefined as unknown as number | null)).toBe(3);
  });
});

describe('the live shape, so the fixtures are not only hand-made edge cases', () => {
  it('reproduces the 2026-11-01 estate: interventions measured, refusals not', () => {
    // 7 guardrails, 9,660 invocations, 9,500 interventions, refusals unmeasured.
    const rows = Array.from({ length: 7 }, (_, i) => ({
      id: `gr${i}`,
      invocations: i === 0 ? 9660 : 0,
      interventions: i === 0 ? 9500 : 0,
      blocked: null as number | null,
    }));
    const t = telemetry(rows);
    const templates = rows.map((r, i) => template(`t${i}`, r.id));
    const map = metricsByTemplateId(templates, t);

    let blocked: number | null = null;
    let invocations = 0;
    map.forEach(m => {
      blocked = addMeasured(blocked, m.blocked_count);
      invocations += m.total_invocations;
    });

    expect(invocations).toBe(9660);
    expect(blocked).toBeNull();
    // And the figure a surface must NOT publish: interventions as a refusal rate.
    expect(t.total_interventions / t.total_invocations).toBeGreaterThan(0.98);
  });
});

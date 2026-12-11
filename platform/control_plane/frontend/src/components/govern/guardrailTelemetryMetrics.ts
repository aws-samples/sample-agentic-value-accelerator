/**
 * guardrailTelemetryMetrics — per-template guardrail metrics from ONE telemetry call.
 *
 * Three Govern hooks used to build their per-template metrics map by looping
 * `guardrailsApi.getMetrics(template_id)` — one HTTP request per guardrail, N requests
 * to render one page, and every one of them a 404 whenever the template store was
 * unreadable. `GET /govern/guardrails/telemetry` already returns the same CloudWatch
 * rollup for every guardrail in the account in a single request, so the fan-out was
 * never buying anything.
 *
 * What the swap costs, stated plainly:
 *   - `time_series` is not in the telemetry payload, so it comes back empty. No Govern
 *     surface charts it (the per-template sparkline was never built).
 *   - The window is whatever `days` the telemetry call asked for, not a fixed 24h.
 *     Callers pass the window they intend to label.
 *
 * What it does NOT change: `total_invocations`, `blocked_count`, `allowed_count` and
 * `block_rate` are the same numbers computed the same way — the per-template endpoint
 * also read Invocations and InvocationsBlocked from AWS/Bedrock/Guardrails and derived
 * allowed as the difference.
 */

import type { AwsGuardrailTelemetryResponse } from '../../api/client';
import type { GuardrailMetrics, GuardrailTemplate } from '../../types';

/**
 * Add a possibly-unmeasured value to a possibly-unmeasured running total.
 *
 * Exists because FOUR separate accumulators wrote `total += m.blocked_count` over a
 * field that is null whenever AWS did not report it, and `+= null` in TypeScript is a
 * type error only once the field admits null — before that it silently summed zeros into
 * a confident total. Three of those four were in near-identical `forEach` blocks, and
 * the normal "three similar lines beat an abstraction" rule does not cover three
 * identical lines that are all WRONG the same way.
 *
 * Semantics: `null` means nothing was measured. A value is only folded in when it was
 * measured, and the accumulator stays null until at least one real value arrives — so a
 * fleet where no guardrail reported refusals totals `null`, never `0`.
 */
export function addMeasured(acc: number | null, value: number | null): number | null {
  if (value === null || value === undefined) return acc;
  return (acc ?? 0) + value;
}

/**
 * Map AVA template_id -> live CloudWatch metrics, joined on the Bedrock guardrail id.
 *
 * A template whose Bedrock guardrail no longer exists is simply absent from the map,
 * which is what the old per-template call produced too (it 404'd and was discarded).
 * Absent means "no measurement", and callers must not read it as zero traffic.
 */
export function metricsByTemplateId(
  templates: GuardrailTemplate[],
  telemetry: AwsGuardrailTelemetryResponse | null,
): Map<string, GuardrailMetrics> {
  const out = new Map<string, GuardrailMetrics>();
  if (!telemetry?.guardrails?.length) return out;

  const live = new Map(telemetry.guardrails.map(g => [g.guardrail_id, g]));
  for (const t of templates) {
    if (!t.guardrail_id) continue;                 // still a draft: nothing in AWS to measure
    const g = live.get(t.guardrail_id);
    if (!g) continue;                              // guardrail deleted in AWS, template left behind
    const invocations = g.invocations ?? 0;
    // `g.blocked`, NOT `g.blocked ?? 0`. The coercion here is what made every template
    // report "0 blocked / 0% block rate" — a measured-looking all-clear — while
    // ConfigGuardrailsSideBySide reported 98.3% blocked from the SAME payload. Two
    // surfaces contradicting each other, both wrong, from one `?? 0`.
    const blocked = g.blocked;
    out.set(t.template_id, {
      guardrail_id: t.guardrail_id,
      total_invocations: invocations,
      blocked_count: blocked,
      // Null when blocked is: an invocation the guardrail MASKED was both acted on and
      // answered, so "allowed" is not invocations-minus-blocked and is not derivable.
      allowed_count: blocked === null ? null : Math.max(invocations - blocked, 0),
      // CloudWatch has no per-guardrail masking metric. The account-wide count exists
      // as SensitiveInformationPolicy in telemetry.by_policy; attributing it to one
      // guardrail would be a guess, so this stays 0 here rather than being invented.
      anonymized_count: 0,
      block_rate: blocked === null || invocations <= 0
        ? null
        : Math.round((blocked / invocations) * 1000) / 10,
      filter_breakdown: {},
      time_series: [],
      recent_events: [],
    });
  }
  return out;
}

/** Account-wide masking/redaction interventions (SensitiveInformationPolicy). */
export function anonymizedFromPolicies(telemetry: AwsGuardrailTelemetryResponse | null): number {
  const row = telemetry?.by_policy?.find(p => p.policy_type === 'SensitiveInformationPolicy');
  return row?.interventions ?? 0;
}

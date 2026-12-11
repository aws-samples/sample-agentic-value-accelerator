/**
 * LivePromptTelemetry — Live AWS data for Prompt Governance.
 *
 * Pulls from:
 * - governGuardrailsApi.telemetry() — Guardrail intervention metrics
 * - governInvocationSafetyApi.telemetry() — Invocation logs (stop reasons, tokens)
 * - governAgentCoreApi.agentMetrics() — Agent runtime metrics
 *
 * These APIs hit real AWS services (CloudWatch, Bedrock, CloudTrail).
 *
 * ── THREE SUB-COMPONENTS, AND UNTIL 2026-11-20 THEY GAVE THREE DIFFERENT ANSWERS ──────
 * `InvocationRecordsSection` gates its CONTENT on `live` (`live && records.length > 0`),
 * which is correct and is the model the other two now follow. `LiveGuardrailTelemetry`
 * opened its stats block on `data ?` and put `live` only on a table heading's badge, and
 * `LiveInvocationSafety` rendered `total_calls` bare beside five siblings that were
 * already `!= null`-gated. Measured by reading the services rather than the components:
 *
 *   govern_guardrails_service.py:179     live=False source="no-guardrails"
 *   govern_guardrails_service.py:232     live=False source="unavailable-fallback"
 *   govern_invocation_safety_service:167 live=False source="logging-disabled"
 *   govern_invocation_safety_service:371 live=False source="unavailable-fallback"
 *
 * (Those `source` tokens are SERVICE-internal — the region-merging routes overwrite the
 * field before it reaches the browser. See `telemetryGate`'s docblock: a branch keyed on
 * them is dead code, which the first version of this fix shipped and this one removes.)
 *
 * Every one of those four arms constructs the response with the COUNT FIELDS LEFT AT
 * THEIR DEFAULTS, i.e. well-typed zeros. So a degrade published "Interventions 0" and
 * "Intervention Rate 0.0%" as measurements, and on an inverted metric a fabricated zero
 * is the most flattering possible value: 0.0% reads as "nothing needed blocking". The
 * badge was gated and the numbers were not, and a badge qualifies provenance — it does
 * not stop a zero asserting a fact.
 *
 * `live` IS A STATEMENT ABOUT THE READ, NEVER ABOUT THE ROW COUNT. A measured zero is
 * `live: true` with zero interventions and must still render as 0.
 */

import { useEffect, useState } from 'react';
import {
  governGuardrailsApi,
  governInvocationSafetyApi,
  governAgentCoreApi,
  type AwsGuardrailTelemetryResponse,
  type AwsInvocationSafetyResponse,
  type AwsInvocationRecordsResponse,
  type AwsAgentRuntimeMetricsResponse,
} from '../../api/client';
import { LiveDataBadge, MockDataBadge } from './DataSourceIndicator';
import { RegionCoverageBadge } from './RegionCoverageBadge';
import { Icon } from './icons';
import { usePollingKey } from './usePollingKey';
import LiveHeader from './LiveHeader';
import { isMeasured, runtimeTotals } from './aiOpsDerive';
import { NOT_MEASURED } from './KpiProvenance';

// ════════════════════════════════════════════════════════════════════════════════════════
// THE DECIDABLE PREDICATE, EXPORTED SO A GATE CAN DRIVE LOGIC RATHER THAN SCAN JSX.
//
// Same device as `finops/CallerAttribution.tsx`: this repo's record is that a `toContain`
// over raw source is satisfied by the comment describing the line, so the rule lives in a
// function a test can call with a payload and the JSX below is its only caller.
// ════════════════════════════════════════════════════════════════════════════════════════

/**
 * What a telemetry payload entitles the surface to render.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * FOUR STATES, AND THE FIRST VERSION OF THIS HAD FIVE — ONE OF WHICH COULD NEVER FIRE.
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * It split the degrade into `nothing_to_measure` (keyed on `source: "no-guardrails"` /
 * `"logging-disabled"`) and `read_failed` (`"unavailable-fallback"`), because those are
 * genuinely different facts: "there is nothing to block with" sends an operator to
 * configure a guardrail, "we cannot tell" sends them to check a permission, and telling
 * the first one the second is how someone spends an afternoon debugging a grant that is
 * fine.
 *
 * **THOSE `source` VALUES NEVER REACH THE BROWSER.** Both endpoints the components here
 * call are REGION FAN-OUTS that merge per-region service responses and REWRITE `source`
 * unconditionally:
 *
 *   api/routes/govern_guardrails.py:165        `return _merge(results, days)`
 *   api/routes/govern_guardrails.py:154        `source=f"bedrock-guardrails+cloudwatch ({n_live} region(s))"`
 *   api/routes/govern_invocation_safety.py:230 `return _merge(results, days)`
 *   api/routes/govern_invocation_safety.py:174 `source=f"bedrock-invocation-logs ({n_live} region(s))"`
 *
 * So `no-guardrails` and `logging-disabled` are SERVICE-INTERNAL tokens. A branch keyed on
 * them is dead code that reads as a feature — EXACTLY the same defect class as the two
 * phantom floor flags fixed in `enforce/ModelDenyApplyArm.tsx` the same day, and found the
 * same way: by reading the route rather than the service. Verified against
 * `client.ts` — `governGuardrailsApi.telemetry` calls `/api/v1/govern/guardrails/telemetry`
 * and `governInvocationSafetyApi.telemetry` calls
 * `/api/v1/govern/invocation-safety/telemetry`, i.e. the merged routes, not the services.
 *
 * ── WHERE THE DISTINCTION DOES SURVIVE: `note`. ───────────────────────────────────────
 * `merge_note` (`core/multiregion.py:198`) joins the provenance summary with
 * `combine_notes` (`:125`), which prefixes each region's own service note with its region
 * name. So the wire `note` really does carry
 * `us-east-1: No Bedrock guardrails configured in this account/region.` or
 * `us-east-1: Bedrock/CloudWatch unreachable or bedrock:ListGuardrails not granted.`
 *
 * THEREFORE THE REASON IS QUOTED, NEVER RE-DERIVED. One `not_measured` arm that surfaces
 * the server's own sentence is both simpler and strictly more honest than two arms this
 * code cannot actually tell apart. Re-deriving it from `regions` does not work either:
 * both causes land in `provenance().degraded` (`multiregion.py:194`).
 *
 * ── ONE MORE THING THE FLAG GETS WRONG, NAMED BECAUSE IT CANNOT BE FIXED FROM HERE ────
 * The invocation-safety response sets `live` FROM A ROW COUNT, at both levels:
 * `govern_invocation_safety_service.py:363` and `api/routes/govern_invocation_safety.py:173`
 * are both `live=total_calls > 0`. So a Logs Insights query that SUCCEEDED and found zero
 * invocations is published as `live: false` — a measured zero reported as unmeasured,
 * which is this file's own defect inverted. Its sibling gets it right and says so:
 * `_merge_records` publishes `live=True  # query returned — honest empty when no records
 * captured` (`service:447`, route `:216`).
 *
 * The frontend CANNOT repair it: on that arm `logging_enabled` is true and the region is
 * `reachable`-but-`degraded`, which is byte-for-byte what a failed query also produces, so
 * nothing in the payload discriminates. Withholding the number is the only honest move
 * available, and the `not_measured` wording is deliberately agnostic about which it was.
 * The real fix is one line in the backend (`live=True` on the success arm, matching the
 * records path) and is outside this file.
 *
 * `client_failed` gets NO badge at all: a fetch that threw is not a statement the server
 * made, so neither a Live nor a Demo claim is available. `pending` likewise.
 */
export type TelemetryGate =
  | { kind: 'measured' }
  | { kind: 'pending' }
  | { kind: 'client_failed'; headline: string; reason: string }
  | { kind: 'not_measured'; headline: string; reason: string };

/**
 * Classify a telemetry payload. PURE, so the gate drives it over real response shapes.
 *
 * `loading` is taken separately because both this file's `.catch()` handlers set the state
 * back to `null` — so `data === null` alone cannot distinguish an in-flight read from a
 * failed one, and telling a user the read "did not answer" while it is still answering is
 * its own false statement.
 *
 * `source` is deliberately NOT a parameter: see the type's docblock for why a
 * source-keyed branch here is dead code.
 */
export function telemetryGate(
  data: { live?: boolean | null; note?: string | null } | null,
  loading: boolean,
  what: string,
): TelemetryGate {
  if (loading) return { kind: 'pending' };
  if (data === null) {
    return {
      kind: 'client_failed',
      headline: `Unable to load ${what}`,
      // No server `note` exists on this arm, so nothing is quoted as if one did.
      reason: 'The request did not complete, so these figures are unknown rather than zero. '
        + 'Check AWS credentials and the CloudWatch permissions for this read.',
    };
  }
  if (data.live === true) return { kind: 'measured' };
  return {
    kind: 'not_measured',
    headline: `${what} was not measured`,
    // THE SERVER'S OWN SENTENCE, VERBATIM. It is the only place the cause survives the
    // region merge, and a paraphrase would be this surface guessing at a fact only the
    // server read. The fallback claims nothing it cannot support.
    reason: data.note
      ?? 'The response gave no reason, so whether the read failed or answered with nothing '
        + 'is unknown. Either way these figures are not a measurement.',
  };
}

/**
 * The degrade block that replaces the numbers.
 *
 * NO NUMBER AND NO COLOUR. Withholding the figure but keeping the amber/rose grade would
 * be the same assertion by other means — an emerald 0 and a bare 0 both say "clean".
 * A badge is shown only on the arm the SERVER stated; a client-side failure carries no
 * provenance claim of any kind.
 */
function TelemetryDegrade({ gate }: { gate: TelemetryGate }) {
  if (gate.kind === 'measured' || gate.kind === 'pending') return null;
  return (
    <div className="text-center py-6">
      <Icon name="exclamation-circle" className="w-8 h-8 mx-auto mb-2 text-slate-400" />
      <div className="flex items-center justify-center gap-2 mb-1">
        <span className="text-sm text-slate-500">{gate.headline}</span>
        {gate.kind !== 'client_failed' && (
          <MockDataBadge integration={gate.reason} />
        )}
      </div>
      <div className="text-xs text-slate-400 max-w-md mx-auto leading-snug">{gate.reason}</div>
      <div className="text-[10px] text-slate-400 mt-1.5">
        No figures are shown: a 0 here would read as a measurement nobody took.
      </div>
    </div>
  );
}

// ─────────────────────────── Live Guardrail Telemetry ───────────────────────────

export function LiveGuardrailTelemetry() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsGuardrailTelemetryResponse | null>(null);
  const pollKey = usePollingKey(60_000);

  useEffect(() => {
    let cancelled = false;
    governGuardrailsApi.telemetry(30)
      .then(d => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [pollKey]);

  // WAS `) : data ? (`, WHICH IS A TEST OF ARRIVAL, NOT OF MEASUREMENT. Both of the
  // service's `live: false` arms return a fully-formed object with zeroed counts, so the
  // old condition was true on a degrade and the five tiles below published
  // `Interventions 0` / `Intervention Rate 0.0%` with the badge correctly withheld one
  // element away. `measured` is the payload only when the server says the read succeeded.
  const gate = telemetryGate(data, loading, 'guardrail telemetry');
  const measured = gate.kind === 'measured' ? data : null;
  const live = measured !== null;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5 mb-6">
      <LiveHeader
        live={live}
        label={live ? 'Live · Guardrail Telemetry' : 'Guardrail Telemetry'}
        caption="intervention metrics from AWS CloudWatch (last 30 days)"
        autoRefresh
      />

      {loading ? (
        <div className="h-20 flex items-center justify-center text-xs text-slate-400">Loading guardrail metrics...</div>
      ) : measured ? (
        <div className="space-y-4">
          {/* Stats Row */}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <StatTile label="Guardrails" value={measured.total_guardrails} icon="shield-check" />
            <StatTile label="Invocations" value={formatNumber(measured.total_invocations)} icon="bolt" />
            <StatTile label="Interventions" value={formatNumber(measured.total_interventions)} icon="exclamation-triangle" color={measured.total_interventions > 0 ? 'text-amber-600' : undefined} />
            <StatTile label="Intervention Rate" value={`${measured.intervention_rate_pct.toFixed(1)}%`} icon="chart-bar" color={measured.intervention_rate_pct > 5 ? 'text-rose-600' : undefined} />
            <StatTile label="Active" value={measured.guardrails_with_metrics} icon="check-circle" sub="with metrics" />
          </div>

          {/* Guardrails Table */}
          {measured.guardrails.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <span className="text-[11px] font-semibold text-slate-700">Guardrails by Intervention Rate</span>
                {live && <LiveDataBadge />}
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left border-b border-slate-100">
                      <th className="font-medium pb-2">Guardrail</th>
                      <th className="font-medium pb-2 text-right">Invocations</th>
                      <th className="font-medium pb-2 text-right">Interventions</th>
                      <th className="font-medium pb-2 text-right">Rate</th>
                      <th className="font-medium pb-2 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {measured.guardrails.slice(0, 8).map((gr, i) => (
                      <tr key={gr.guardrail_id} className={i > 0 ? 'border-t border-slate-50' : ''}>
                        <td className="py-2 pr-2">
                          <div className="font-medium text-slate-800">{gr.name}</div>
                          <div className="text-[10px] text-slate-400 font-mono">{gr.guardrail_id}</div>
                        </td>
                        <td className="py-2 text-right text-slate-600">{gr.invocations.toLocaleString()}</td>
                        <td className="py-2 text-right text-slate-600">{gr.interventions.toLocaleString()}</td>
                        <td className="py-2 text-right">
                          <span className={`font-medium ${gr.intervention_rate_pct > 10 ? 'text-rose-600' : gr.intervention_rate_pct > 5 ? 'text-amber-600' : 'text-slate-600'}`}>
                            {gr.intervention_rate_pct.toFixed(1)}%
                          </span>
                        </td>
                        <td className="py-2 text-right">
                          <span className={`text-[9px] px-1.5 py-0.5 rounded ${gr.status === 'READY' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}>
                            {gr.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Policy Breakdown */}
          {measured.by_policy.length > 0 && (
            <div>
              <div className="text-[11px] font-semibold text-slate-700 mb-2">Interventions by Policy Type</div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                {measured.by_policy.map(p => (
                  <div key={p.policy_type} className="bg-slate-50 rounded-lg p-2.5">
                    <div className="text-[10px] text-slate-500 uppercase tracking-wide">{p.label}</div>
                    <div className="text-lg font-semibold text-slate-800">{p.interventions.toLocaleString()}</div>
                    <div className="text-[9px] text-slate-400">{p.dimension}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* REACHABLE ONLY ON THE MEASURED ARM NOW, and that is a narrowing of what it
              claims rather than a loss. `no-guardrails` is `live: false`, so an estate
              with none configured takes the degrade block below and reads the server's
              own sentence. This arm is the rarer and more interesting one: the read
              succeeded over a populated account and still listed no guardrail. */}
          {measured.guardrails.length === 0 && (
            <div className="text-center py-6 text-slate-400">
              <Icon name="shield-check" className="w-8 h-8 mx-auto mb-2" />
              <div className="text-sm">No guardrails configured</div>
              <div className="text-xs">Create guardrails in the Bedrock console to see telemetry</div>
            </div>
          )}
        </div>
      ) : (
        /* WAS a single hardcoded "Unable to load … check AWS credentials", which was the
           only non-measured arm and therefore ALSO what an estate with zero guardrails
           got told. Three facts, three renderings, and the server's own `note` carries
           which one applies. */
        <TelemetryDegrade gate={gate} />
      )}
    </div>
  );
}

// ─────────────────────────── Live Invocation Safety ───────────────────────────

export function LiveInvocationSafety() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsInvocationSafetyResponse | null>(null);
  const pollKey = usePollingKey(60_000);

  useEffect(() => {
    let cancelled = false;
    governInvocationSafetyApi.telemetry(7)
      .then(d => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [pollKey]);

  // `total_calls` WAS THE ONE UNGATED FIGURE IN THIS COMPONENT, beside five siblings that
  // were already `!= null`-gated — the per-NUMBER question answered five times out of six.
  // `govern_invocation_safety_service.py:166` (`logging-disabled`) and `:369`
  // (`unavailable-fallback`) both leave `total_calls` at its `0` default, so the tile read
  // "Total Calls 0" on an estate where logging was simply switched off. The five nullable
  // siblings were safe because the SERVICE sends them as null; `total_calls` is a plain
  // `int` with a default, which is why only this one needed the response-level gate.
  const gate = telemetryGate(data, loading, 'invocation safety telemetry');
  const measured = gate.kind === 'measured' ? data : null;
  const live = measured !== null;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5 mb-6">
      <LiveHeader
        live={live}
        label={live ? 'Live · Invocation Safety' : 'Invocation Safety'}
        caption="from Bedrock model invocation logging (last 7 days)"
        autoRefresh
      />

      {loading ? (
        <div className="h-20 flex items-center justify-center text-xs text-slate-400">Loading invocation data...</div>
      ) : measured ? (
        <div className="space-y-4">
          {/* Stats Row */}
          <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
            <StatTile label="Total Calls" value={formatNumber(measured.total_calls)} icon="bolt" />
            {/* Same `!= null` rule as the token tiles below, and for a sharper reason:
                these three come from `stopReason`, which lives in the invocation
                record's output body and is absent whenever content delivery is off. A
                dash here says "not measured"; a 0 would say "no guardrail fired", which
                is an affirmative safety claim nobody measured. */}
            <StatTile label="Completions" value={measured.completion_calls != null ? formatNumber(measured.completion_calls) : NOT_MEASURED} icon="check-circle" sub={measured.completion_calls != null ? undefined : 'not measured'} />
            <StatTile label="Interventions" value={measured.guardrail_intervened != null ? formatNumber(measured.guardrail_intervened) : NOT_MEASURED} icon="shield-check" color={(measured.guardrail_intervened ?? 0) > 0 ? 'text-amber-600' : undefined} sub={measured.guardrail_intervened != null ? undefined : 'not measured'} />
            <StatTile label="Intervention Rate" value={measured.intervention_rate_pct != null ? `${measured.intervention_rate_pct.toFixed(1)}%` : NOT_MEASURED} icon="chart-bar" sub={measured.intervention_rate_pct != null ? undefined : 'not measured'} />
            {/* `!= null`, never truthiness: a measured 0 is a real measurement (a
                window of guardrail-blocked calls consumes no tokens) and must still
                render as "0". `null` means Logs Insights omitted the column entirely,
                which is unmeasured, not zero. */}
            <StatTile
              label="Input Tokens"
              value={measured.input_tokens != null ? formatNumber(measured.input_tokens) : NOT_MEASURED}
              icon="arrow-right"
              sub={measured.input_tokens != null ? 'consumed' : 'not measured'}
            />
            <StatTile
              label="Output Tokens"
              value={measured.output_tokens != null ? formatNumber(measured.output_tokens) : NOT_MEASURED}
              icon="arrow-down"
              sub={measured.output_tokens != null ? 'generated' : 'not measured'}
            />
          </div>

          {/* By Model */}
          {measured.by_model.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <span className="text-[11px] font-semibold text-slate-700">By Model</span>
                {live && <LiveDataBadge />}
              </div>
              <div className="space-y-1.5">
                {measured.by_model.slice(0, 6).map(m => {
                  // null (unmeasured interventions) must not become a 0% rate.
                  const rate = m.guardrail_intervened != null && m.calls > 0
                    ? (m.guardrail_intervened / m.calls * 100)
                    : null;
                  return (
                    <div key={m.model_id} className="flex items-center gap-3 bg-slate-50 rounded-lg px-3 py-2">
                      <div className="flex-1 min-w-0">
                        <div className="text-[11px] font-medium text-slate-800 truncate">{m.model_id.split('.').pop()?.split('-').slice(0, 3).join('-')}</div>
                        <div className="text-[9px] text-slate-400 font-mono truncate">{m.model_id}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs font-medium text-slate-700">{m.calls.toLocaleString()} calls</div>
                        <div className={`text-[10px] ${(rate ?? 0) > 5 ? 'text-amber-600' : 'text-slate-500'}`}>
                          {rate != null
                            ? `${m.guardrail_intervened} blocked (${rate.toFixed(1)}%)`
                            : 'interventions not measured'}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Stop Reasons */}
          {measured.stop_reasons.length > 0 && (
            <div>
              <div className="text-[11px] font-semibold text-slate-700 mb-2">Stop Reasons</div>
              <div className="flex flex-wrap gap-2">
                {measured.stop_reasons.map(sr => (
                  <div key={sr.reason} className={`px-2.5 py-1.5 rounded-lg text-[10px] ${
                    sr.reason.toLowerCase().includes('guardrail') ? 'bg-amber-50 text-amber-700 border border-amber-200' :
                    sr.reason.toLowerCase().includes('error') ? 'bg-rose-50 text-rose-700 border border-rose-200' :
                    'bg-slate-50 text-slate-600 border border-slate-200'
                  }`}>
                    <span className="font-medium">{sr.reason}</span>
                    <span className="ml-1 text-[9px] opacity-70">{sr.count.toLocaleString()}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Trend Chart */}
          {measured.trend.length > 0 && (
            <div>
              <div className="text-[11px] font-semibold text-slate-700 mb-2">Daily Trend</div>
              <div className="flex items-end gap-1 h-16">
                {measured.trend.map((d, i) => {
                  const maxCalls = Math.max(...measured.trend.map(t => t.calls), 1);
                  const height = (d.calls / maxCalls * 100);
                  // 0 height for an unmeasured day, so the bar shows no intervention
                  // band rather than a fabricated empty one.
                  const interventionHeight = d.guardrail_intervened != null && d.calls > 0
                    ? (d.guardrail_intervened / d.calls * height)
                    : 0;
                  return (
                    <div key={d.date} className="flex-1 flex flex-col items-center">
                      <div className="w-full bg-slate-100 rounded-t relative" style={{ height: `${height}%`, minHeight: '4px' }}>
                        {interventionHeight > 0 && (
                          <div className="absolute bottom-0 left-0 right-0 bg-amber-400 rounded-t" style={{ height: `${interventionHeight}%` }} />
                        )}
                      </div>
                      {i % 2 === 0 && (
                        <div className="text-[8px] text-slate-400 mt-1">{new Date(d.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</div>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="flex items-center gap-4 mt-2 text-[9px] text-slate-500">
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded bg-slate-200" /> Calls</span>
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded bg-amber-400" /> Guardrail blocked</span>
              </div>
            </div>
          )}

          {/* MEASURED-ARM ONLY NOW. "Make Bedrock API calls to see telemetry" is advice
              for an idle account, and it used to be given on the `logging-disabled` arm
              too — where the calls may well have happened and simply were not recorded.
              Telling an operator to generate traffic when the fix is to switch logging on
              is a wrong instruction produced by the same fabricated zero. */}
          {measured.total_calls === 0 && (
            <div className="text-center py-6 text-slate-400">
              <Icon name="bolt" className="w-8 h-8 mx-auto mb-2" />
              <div className="text-sm">No invocation data</div>
              <div className="text-xs">Make Bedrock API calls to see telemetry</div>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <TelemetryDegrade gate={gate} />
          {/* KEPT, and only reachable here: the service returns early when logging is off,
              so `logging_enabled === false` and `live === true` cannot co-occur. This
              banner was inside the measured block, where it was dead, and the arm that
              needed it got "Check AWS credentials" instead — the wrong remedy for the
              commonest cause. It adds the console path the server's `note` does not. */}
          {data && !data.logging_enabled && (
            <div className="bg-amber-50 rounded-lg px-4 py-3 border border-amber-200 flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
              <div>
                <div className="text-xs font-medium text-amber-800">Model Invocation Logging Not Enabled</div>
                <div className="text-[10px] text-amber-700">Enable logging in Bedrock console → Settings → Model invocation logging for detailed analytics</div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Per-invocation metadata — rendered below the aggregates, own live/mock gating */}
      <InvocationRecordsSection />
    </div>
  );
}

// ─────────────────────────── Per-Invocation Metadata ───────────────────────────

/**
 * Per-invocation telemetry — METADATA ONLY.
 *
 * Renders one row per logged Bedrock invocation from
 * governInvocationSafetyApi.invocations(7, 100). Columns are strictly metadata
 * (time, model, operation, stop reason, token counts, guardrail signal). Prompt
 * and response content are never requested by the backend nor surfaced here.
 */
function InvocationRecordsSection() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsInvocationRecordsResponse | null>(null);
  const pollKey = usePollingKey(60_000);

  useEffect(() => {
    let cancelled = false;
    governInvocationSafetyApi.invocations(7, 100)
      .then(d => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [pollKey]);

  const live = !!data?.live;
  const records = data?.records ?? [];

  return (
    <div className="mt-5 pt-5 border-t border-slate-100">
      <div className="flex items-center gap-2 mb-1">
        <Icon name="table-cells" className="w-4 h-4 text-slate-400" />
        <span className="text-[11px] font-semibold text-slate-700">Recent Invocations</span>
        {!loading && (live ? <LiveDataBadge source="Bedrock invocation logs" /> : <MockDataBadge integration="Bedrock model invocation logging" />)}
        {live && data?.truncated && (
          <span className="text-[9px] text-slate-400">latest {records.length}</span>
        )}
        {/* No FloorCountBadge here — "latest N" already says the list is capped. What it
            does not say is which regions the N were drawn from: with a region missing,
            "latest 100" can be 100 rows from one region and read as the whole account. */}
        {live && <RegionCoverageBadge regions={data?.regions} noun="This list" />}
      </div>
      <div className="flex items-center gap-1 mb-3 text-[10px] text-slate-400">
        <Icon name="shield-check" className="w-3 h-3 flex-shrink-0" />
        <span>Metadata only — prompt and response content are never surfaced.</span>
      </div>

      {loading ? (
        <div className="h-16 flex items-center justify-center text-xs text-slate-400">Loading invocations...</div>
      ) : live && records.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-[11px]">
            <thead>
              <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left border-b border-slate-100">
                <th className="font-medium pb-2">Time</th>
                <th className="font-medium pb-2">Model</th>
                <th className="font-medium pb-2">Operation</th>
                <th className="font-medium pb-2">Stop reason</th>
                <th className="font-medium pb-2 text-right">Input tokens</th>
                <th className="font-medium pb-2 text-right">Output tokens</th>
                <th className="font-medium pb-2 text-right">Guardrail</th>
              </tr>
            </thead>
            <tbody>
              {records.map((r, i) => (
                <tr key={`${r.timestamp}-${i}`} className={i > 0 ? 'border-t border-slate-50' : ''}>
                  <td className="py-2 pr-3 text-slate-500 whitespace-nowrap">{formatTimestamp(r.timestamp)}</td>
                  <td className="py-2 pr-3">
                    <span className="font-medium text-slate-800" title={r.model_id}>{shortModel(r.model_id)}</span>
                  </td>
                  <td className="py-2 pr-3 text-slate-600">{r.operation || '—'}</td>
                  <td className="py-2 pr-3">
                    {r.stop_reason ? (
                      <span className={`px-1.5 py-0.5 rounded text-[10px] ${
                        r.stop_reason.toLowerCase().includes('guardrail') ? 'bg-amber-50 text-amber-700 border border-amber-200' :
                        r.stop_reason.toLowerCase().includes('error') ? 'bg-rose-50 text-rose-700 border border-rose-200' :
                        'bg-slate-50 text-slate-600 border border-slate-200'
                      }`}>{r.stop_reason}</span>
                    ) : (
                      <span className="text-slate-300">—</span>
                    )}
                  </td>
                  <td className="py-2 text-right text-slate-600">{r.input_tokens != null ? r.input_tokens.toLocaleString() : '—'}</td>
                  <td className="py-2 text-right text-slate-600">{r.output_tokens != null ? r.output_tokens.toLocaleString() : '—'}</td>
                  <td className="py-2 text-right">
                    {r.guardrail_intervened ? (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">
                        {r.guardrail_action || 'intervened'}
                      </span>
                    ) : (
                      <span className="text-slate-300">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : live ? (
        <div className="text-center py-6 text-slate-400">
          <Icon name="list-bullet" className="w-8 h-8 mx-auto mb-2" />
          <div className="text-sm">No invocations logged</div>
          <div className="text-xs">No model-invocation log records in the last 7 days</div>
        </div>
      ) : (
        <div className="text-center py-6 text-slate-400">
          <Icon name="exclamation-circle" className="w-8 h-8 mx-auto mb-2" />
          <div className="text-sm">Per-invocation telemetry unavailable</div>
          <div className="text-xs">{data?.note || 'Enable Bedrock model invocation logging to see per-call metadata'}</div>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────── Live Agent Metrics ───────────────────────────

export function LiveAgentMetrics() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsAgentRuntimeMetricsResponse | null>(null);
  const pollKey = usePollingKey(60_000);

  useEffect(() => {
    let cancelled = false;
    governAgentCoreApi.agentMetrics(7)
      .then(d => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [pollKey]);

  const live = !!data?.live;
  const agents = data?.by_agent ?? [];
  // NO FABRICATED NUMBER REACHES THIS COMPONENT — verified in the service, not assumed:
  // `govern_agentcore_service.py` returns `by_agent=[]` on BOTH `live: false` arms
  // (`:1053` no-data, `:1132` unavailable-fallback) and a populated list only at `:1126`
  // where `live=True`. So `agents.length > 0` happens to imply measured here and the tiles
  // are safe. The EMPTY-STATE SENTENCE was not: it told every non-measured arm to "Deploy
  // Bedrock Agents or AgentCore runtimes", which is the wrong remedy when the read failed
  // and when the estate already has 31 runtimes. The gate names which arm it is.
  const gate = telemetryGate(data, loading, 'agent runtime metrics');
  // Every per-runtime metric on the wire is `number | null`, where null means "CloudWatch was
  // queried for this series and answered with no datapoints" — NOT a measured zero. Plain
  // reduces cannot express that: `0 + null === 0` in JS, so a fleet of entirely unmeasured
  // runtimes would report a confident 0 invocations / 0 errors. `runtimeTotals` sums only the
  // measured rows, returns null when none were, and hands back how many contributed.
  const totals = runtimeTotals(agents);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <LiveHeader
        live={live}
        label={live ? 'Live · Agent Runtime Metrics' : 'Agent Runtime Metrics'}
        caption="from Bedrock Agents & AgentCore CloudWatch (last 7 days)"
        autoRefresh
      />

      {loading ? (
        <div className="h-20 flex items-center justify-center text-xs text-slate-400">Loading agent metrics...</div>
      ) : agents.length > 0 ? (
        <div className="space-y-4">
          {/* Stats Row */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {/* Row count is always measured — these are the runtimes CloudWatch listed. How many
                of them actually reported traffic is a different (and smaller) number. */}
            <StatTile
              label="Agents"
              value={agents.length}
              icon="cpu-chip"
              sub={`${totals.activeCount} with measured traffic`}
            />
            <FleetTotalTile label="Invocations" value={totals.invocations} icon="bolt" measuredRows={totals.measuredRows.invocations} totalRows={totals.totalCount} />
            <FleetTotalTile label="Sessions" value={totals.sessions} icon="user" measuredRows={totals.measuredRows.sessions} totalRows={totals.totalCount} />
            <FleetTotalTile label="Errors" value={totals.errors} icon="x-circle" measuredRows={totals.measuredRows.errors} totalRows={totals.totalCount} danger />
          </div>

          {/* Agent Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left border-b border-slate-100">
                  <th className="font-medium pb-2">Agent</th>
                  <th className="font-medium pb-2 text-right">Invocations</th>
                  <th className="font-medium pb-2 text-right">Avg Latency</th>
                  <th className="font-medium pb-2 text-right">Sessions</th>
                  <th className="font-medium pb-2 text-right">Errors</th>
                </tr>
              </thead>
              <tbody>
                {agents.slice(0, 10).map((agent, i) => (
                  <tr key={agent.runtime_name} className={i > 0 ? 'border-t border-slate-50' : ''}>
                    <td className="py-2 pr-2">
                      <div className="font-medium text-slate-800">{agent.runtime_name}</div>
                    </td>
                    {/* Each cell is nullable independently: a runtime can report a latency with no
                        invocation count, or vice versa. Render the em dash per cell, never a 0. */}
                    <td className="py-2 text-right text-slate-600">
                      {isMeasured(agent.invocations) ? agent.invocations.toLocaleString() : <Unmeasured what="invocation" />}
                    </td>
                    <td className="py-2 text-right text-slate-600">
                      {isMeasured(agent.avg_latency_ms) ? `${agent.avg_latency_ms.toFixed(0)}ms` : <Unmeasured what="latency" />}
                    </td>
                    <td className="py-2 text-right text-slate-600">
                      {isMeasured(agent.sessions) ? agent.sessions.toLocaleString() : <Unmeasured what="session" />}
                    </td>
                    <td className="py-2 text-right">
                      {/* The colour has to be decided INSIDE the measured branch. `null > 0` is
                          false, so an unmeasured runtime would otherwise take the calm slate arm
                          and render as a clean zero — the most reassuring wrong number here. */}
                      {isMeasured(agent.errors) ? (
                        <span className={agent.errors > 0 ? 'text-rose-600 font-medium' : 'text-slate-400'}>
                          {agent.errors.toLocaleString()}
                        </span>
                      ) : (
                        <Unmeasured what="error" />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : gate.kind === 'measured' ? (
        <div className="text-center py-6 text-slate-400">
          <Icon name="cpu-chip" className="w-8 h-8 mx-auto mb-2" />
          <div className="text-sm">No agent metrics</div>
          <div className="text-xs">Deploy Bedrock Agents or AgentCore runtimes to see metrics</div>
        </div>
      ) : (
        <TelemetryDegrade gate={gate} />
      )}
    </div>
  );
}

// ─────────────────────────── Utilities ───────────────────────────

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

/** Logs Insights @timestamp is "YYYY-MM-DD HH:MM:SS.mmm" (UTC). Render compactly. */
function formatTimestamp(ts: string): string {
  if (!ts) return '—';
  const iso = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}${ts.endsWith('Z') ? '' : 'Z'}`;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return ts;
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Collapse a (already-shortened) model id to its readable family segment. */
function shortModel(modelId: string): string {
  if (!modelId) return 'unknown';
  return modelId.split('.').pop()?.split('-').slice(0, 3).join('-') || modelId;
}

function StatTile({ label, value, icon, color, sub, variant = 'default' }: { label: string; value: string | number; icon: Parameters<typeof Icon>[0]['name']; color?: string; sub?: string; variant?: 'default' | 'muted' }) {
  const muted = variant === 'muted';
  return (
    <div className={`rounded-lg p-3 text-center ${muted ? 'bg-slate-50/80 border border-slate-200/60' : 'bg-slate-50'}`}>
      <div className="flex justify-center mb-1">
        <Icon name={icon} className="w-4 h-4 text-slate-400" />
      </div>
      <div className={`text-lg font-bold ${color || (muted ? 'text-slate-400' : 'text-slate-800')}`}>{value}</div>
      <div className={`text-[10px] uppercase tracking-wide ${muted ? 'text-slate-400' : 'text-slate-500'}`}>{label}</div>
      {sub && <div className="text-[9px] text-slate-400">{sub}</div>}
    </div>
  );
}

/**
 * A fleet total that can be absent.
 *
 * `value === null` means not one runtime in the list carried a measured value for this field,
 * so there is no total to state — the tile shows the em dash, `variant="muted"`. Never a 0
 * (that asserts a measurement nobody took) and never emerald or rose (an unmeasured error
 * count dressed as "0 errors" is the most reassuring possible wrong number).
 *
 * When only some rows were measured the number IS real but partial, so the sub-line carries
 * the denominator: a partial sum presented bare reads as the whole fleet.
 */
function FleetTotalTile({ label, value, icon, measuredRows, totalRows, danger = false }: {
  label: string;
  value: number | null;
  icon: Parameters<typeof Icon>[0]['name'];
  measuredRows: number;
  totalRows: number;
  /** Colour a measured positive value rose. A measured 0 stays neutral. */
  danger?: boolean;
}) {
  if (!isMeasured(value)) {
    return (
      <StatTile
        label={label}
        value={NOT_MEASURED}
        icon={icon}
        variant="muted"
        sub={`0 of ${totalRows} runtimes measured`}
      />
    );
  }
  return (
    <StatTile
      label={label}
      value={formatNumber(value)}
      icon={icon}
      color={danger && value > 0 ? 'text-rose-600' : undefined}
      sub={measuredRows < totalRows ? `${measuredRows} of ${totalRows} runtimes measured` : undefined}
    />
  );
}

/** Em dash for a per-runtime metric CloudWatch was asked for and returned no datapoints for. */
function Unmeasured({ what }: { what: string }) {
  return (
    <span
      className="text-slate-300 cursor-help"
      title={`CloudWatch returned no ${what} datapoints for this runtime in the window. Not a measured zero.`}
    >
      {NOT_MEASURED}
    </span>
  );
}

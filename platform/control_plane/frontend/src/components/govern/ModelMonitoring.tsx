/**
 * ModelMonitoring — Model quality monitoring
 *
 * Live CloudWatch runtime signals (invocations/latency/tokens) are real, and so is the
 * SageMaker Model Monitor panel (one real analyzer run, one real schema violation, four
 * real baseline feature profiles over a SYNTHETIC f1-f4 dataset — see `DATASET_CAVEAT`).
 *
 * THE PER-MODEL quality columns (safety, hallucination, drift) are seeded, and the reason
 * is NOT "until a CloudWatch/SageMaker Model Monitor source is wired", which is what this
 * docstring used to say. Both of those sources ARE wired and both return live data on this
 * very surface. What is missing is a per-model BREAKDOWN: measured 2026-11-16, all four
 * AVA/LLMQuality metrics carry `Dimensions: []`, so the quality signal is one fleet
 * aggregate. See `NO_PER_MODEL_QUALITY_REASON` below — the fix is in the producer, not here.
 *
 * ERROR RATE IS A LIVE FIELD THAT IS CURRENTLY MEASURED NULL, and the two are not the
 * same claim. Measured 2026-11-12 by driving `GET /govern/models/runtime-metrics?days=7`
 * against the running backend: `live: true`, `window_days: 7`, 10 rows in `by_model`, and
 * `error_rate_pct` null on **10 of 10** of them with `fleet_error_rate_pct` null too. The
 * response's own note gives the reason and the denominator: "0 of 22
 * InvocationClientErrors/InvocationServerErrors reads returned a datapoint". So the source
 * is wired and the series does not exist in AWS/Bedrock for these models.
 *
 * THE PER-MODEL TREND CHART AT THE BOTTOM CANNOT BE MADE LIVE, and the reason is the
 * response shape, not a missing wire-up. See `MeasuredModelStrip` below for the measured
 * field lists of both candidate endpoints: one window aggregate per model, and one
 * analyzer run. Neither carries a per-day series, so a 7/30/90-day axis drawn from them
 * would be interpolated. The charts therefore stay illustrative behind their
 * MockDataBadge, and the measured single-window values are published beside them instead.
 *
 * Features:
 * - Quality KPIs with thresholds (error rate, safety, hallucination, drift)
 * - Traffic light status (green/amber/red)
 * - Drill-down with the model's measured single-window counters + illustrative trend
 * - Intervention actions (tighten guardrails, pause model, route to human)
 */

import { useState, useMemo, useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';
import { MODELS, tooltipStyle } from './mockData';
import { useGovernModels } from './useGovernModels';
import { LiveDataBadge, MockDataBadge } from './DataSourceIndicator';
import LiveHeader from './LiveHeader';
import { Icon, type IconName } from './icons';
import { rowButtonProps } from './a11y';
import { bareModelId, stripProviderPrefix } from './modelKey';
import { governSageMakerApi, type AwsModelMonitorResponse, type AwsModelMetricsResponse } from '../../api/client';
// The shared em dash, so this file does not mint a fourth spelling of "not measured".
// `KpiProvenance` is already in this module's import closure via several siblings.
import { NOT_MEASURED } from './KpiProvenance';

/**
 * Why the safety / hallucination / drift columns are seeded PER MODEL, when a fleet-wide
 * safety number is measured and live on the sibling surface.
 *
 * ── THE BLOCKER IS A MISSING DIMENSION, NOT A MISSING WIRE ───────────────────────────
 * Measured 2026-11-16: `aws cloudwatch list-metrics --namespace AVA/LLMQuality
 * --region us-east-1` returns four metrics — groundedness_score, relevance_score,
 * coherence_score, harmful_rate — and EVERY ONE carries `Dimensions: []`. The producer
 * supports a ModelId dimension (`publish_metric` appends it when `model_id` is set) and
 * is not passing one, so the series is a single fleet aggregate. There is no breakdown
 * to read, which is a different problem from an unread breakdown.
 *
 * The SageMaker Model Monitor output cannot fill the gap either: it covers ONE endpoint
 * (ava-govern-fraud-endpoint) over four synthetic tabular features, not the Bedrock
 * models in this table.
 *
 * So the fix is upstream of this file: publish the metrics with a ModelId dimension.
 * Stated here as the badge reason so the next reader is pointed at the producer rather
 * than at a wire-up on this surface that is already done.
 */
const NO_PER_MODEL_QUALITY_REASON =
  'measured fleet-wide only, so no per-model value exists to read: all four AVA/LLMQuality '
  + 'metrics carry Dimensions: [] (no ModelId breakdown), and SageMaker Model Monitor covers '
  + 'one synthetic-feature endpoint rather than these Bedrock models. The fleet-wide safety '
  + 'number IS measured and is shown on the AI Quality Monitor surface. Making this column '
  + 'live means publishing the metrics with a ModelId dimension, which the producer already '
  + 'supports. '
  // ADDED 2026-11-17. THERE IS A PER-MODEL DRIFT ANSWER AND IT IS A DIFFERENT QUANTITY,
  // so this clause names it rather than letting a reader conclude none exists.
  // See `DRIFT_IS_TWO_DIFFERENT_QUANTITIES` for why it must not be wired into this column.
  + 'Separately: a per-model EVAL-SCORE drift IS measured -- a different quantity from this '
  + "column's data-quality drift percentage -- and it is rendered on the Evaluate section's "
  + 'Drift sub-tab, which owns its own on-demand read.';

/**
 * ══════════════════════════════════════════════════════════════════════════════════════
 * "DRIFT" NAMES TWO DIFFERENT QUANTITIES HERE, AND WIRING ONE INTO THE OTHER IS A DEFECT
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * An audit recommended "wire the Drift % column to `GET /govern/model-drift`". I measured
 * that endpoint on 2026-11-17 before implementing it, and the recommendation is a CATEGORY
 * ERROR -- it would have substituted a different measurement under an existing label.
 *
 *   THIS COLUMN      `driftScore`, `{ green: 2, amber: 5, unit: '%' }` -- a DATA-quality
 *                    drift percentage: how far an input feature distribution has moved.
 *
 *   THAT ENDPOINT    `drift: { baseline: { quality_mean: 0.99, safety_mean: 0.0034 },
 *                    latest: { quality_mean: 0.995, ... } }` -- the delta between two
 *                    EVALUATION JOBS' mean scores. `source: "/govern/evals/leaderboard +
 *                    /govern/models/onboarding"`. Not a percentage, not a distribution,
 *                    and not about input data at all.
 *
 * Rendering the second under the first's 2%/5% thresholds would publish a number that
 * looks like a drift percentage and is not one. Same error shape as borrowing the 90-day
 * eval horizon for the Model Monitor artifact (see `monitorArtifactAgeDays`): a fact
 * imported from the population next door, which is the most available mistake on this
 * surface because both populations are called "drift".
 *
 * IT IS ALSO ALREADY RENDERED. `drift/ModelDriftPanel.tsx` reads that endpoint and is
 * mounted at `ModelManagement.tsx:3142` behind `subTab === 'drift'`, with its own
 * explicit read -- which matters, because I measured the endpoint at **52 seconds cold**
 * (the audit reported 0.345s, which was a warm figure quoted without its state). A second
 * renderer would be a second place for the null-vs-zero rule to be got wrong, and the
 * repo's standing rule is to cross-reference rather than rebuild.
 *
 * So the honest change was a CROSS-REFERENCE, and it is gated at BOTH ENDS -- this
 * constant names the destination AND the destination is asserted to exist -- because this
 * repo's cross-reference history is two of them rotting when nothing checked the far side.
 */
export const DRIFT_IS_TWO_DIFFERENT_QUANTITIES = {
  /** What this surface's column means. */
  thisColumn: 'data-quality drift percentage (input feature distribution movement)',
  /** What `/govern/model-drift` means. */
  thatEndpoint: 'delta between two evaluation jobs mean scores',
  /** Where the second one is rendered. Asserted reachable by the gate. */
  renderedAt: { tab: 'evaluate', sub: 'drift' },
} as const;

// Quality thresholds - green/amber boundaries
const QUALITY_THRESHOLDS = {
  errorRate: { green: 0.5, amber: 2, label: 'Error Rate', unit: '%', icon: 'exclamation-triangle' as IconName, invert: false },
  guardrailIntervention: { green: 5, amber: 15, label: 'Guardrail Interventions', unit: '%', icon: 'shield-check' as IconName, invert: false },
  safetyScore: { green: 98, amber: 95, label: 'Safety Score', unit: '%', icon: 'check-circle' as IconName, invert: true },
  hallucinationRate: { green: 2, amber: 5, label: 'Hallucination Rate', unit: '%', icon: 'chat-bubble' as IconName, invert: false },
  latencyP99: { green: 3, amber: 5, label: 'Avg Latency', unit: 's', icon: 'arrow-path' as IconName, invert: false },
  driftScore: { green: 2, amber: 5, label: 'Model Drift', unit: '%', icon: 'chart-line' as IconName, invert: false },
};

type MetricKey = keyof typeof QUALITY_THRESHOLDS;
type Status = 'green' | 'amber' | 'red';

interface ModelMetrics {
  modelId: string;
  modelName: string;
  //: `errorRate` ALONE is nullable, and the precision matters. A live row can carry an
  //: unmeasured error rate -- measured in us-east-1, InvocationClientErrors /
  //: InvocationServerErrors / InvocationThrottles are absent from the AWS/Bedrock
  //: namespace entirely -- while the other five metrics are mock-sourced and always
  //: populated. Widening the whole Record to `number | null` was the first attempt and
  //: cascaded to twelve unrelated call sites, which is churn without honesty: it would
  //: force null checks on five values that can never be null.
  metrics: Record<Exclude<MetricKey, 'errorRate'>, number> & { errorRate: number | null };
  trend: { day: number; errorRate: number; safety: number; hallucination: number }[];
  /** True when error/latency are backed by a live CloudWatch by_model row. */
  isLive?: boolean;
  /** Which MetricKeys came from live CloudWatch (error rate, latency). */
  liveKeys?: MetricKey[];
  /** Live trailing-window invocation count (CloudWatch), when live. */
  invocations?: number;
}

/**
 * The fleet-pooled metrics, deliberately the SAME SHAPE as the per-model `metrics` above.
 *
 * A pooled value is unmeasured exactly when no per-model row contributed one, and only
 * `errorRate` can be in that position: the other five are mock-sourced and always
 * populated, which is the argument the comment above already makes against widening the
 * whole Record. Mirroring that shape is what keeps the null check to the two call sites
 * that genuinely need it instead of the twelve that do not.
 *
 * `tsc` is what makes this load-bearing rather than decorative: with `errorRate` typed
 * `number | null`, `getStatus(value, threshold)` and `{value}{unit}` will not compile
 * against it unless the caller narrows first — so the `avg([]) === 0` fabrication cannot
 * come back by someone deleting a runtime check.
 */
type FleetMetrics =
  Record<Exclude<MetricKey, 'errorRate'>, number> & { errorRate: number | null };

// Deterministic [0,1) pseudo-noise from an integer seed — keeps mock metrics
// stable across renders (no Math.random, which would re-randomize every render).
const noise = (i: number) => {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
};

// Mock metrics data - would come from CloudWatch in production
const MODEL_METRICS: ModelMetrics[] = MODELS.map((m, mi) => ({
  modelId: m.id,
  modelName: m.name,
  metrics: {
    errorRate: +(noise(mi * 17 + 1) * 1.5).toFixed(2),
    guardrailIntervention: +(noise(mi * 17 + 2) * 10 + 2).toFixed(1),
    safetyScore: +(95 + noise(mi * 17 + 3) * 4).toFixed(1),
    hallucinationRate: +(noise(mi * 17 + 4) * 4 + 1).toFixed(1),
    latencyP99: +(noise(mi * 17 + 5) * 3 + 1.5).toFixed(2),
    driftScore: +(noise(mi * 17 + 6) * 4).toFixed(1),
  },
  // 90 days of history so accuracy/drift trend is visible over time (not just a
  // week). The view slices this to the selected 7/30/90-day window. Day 0 is the
  // oldest; index N-1 is "today". A slow drift term makes the 90-day view show a
  // gentle trend rather than pure noise.
  trend: Array.from({ length: 90 }, (_, i) => {
    const drift = (i / 90) * 0.6; // mild worsening over the quarter
    return {
      day: i,
      errorRate: +(noise(mi * 17 + i * 3 + 10) * 1.2 + drift * 0.5).toFixed(2),
      safety: +(97 - noise(mi * 17 + i * 3 + 11) * 3 - drift).toFixed(1),
      hallucination: +(noise(mi * 17 + i * 3 + 12) * 3 + 1 + drift).toFixed(1),
    };
  }),
}));

// MetricKeys that CloudWatch AWS/Bedrock can source live (per-model). The rest
// (guardrail, safety, hallucination, drift) have no live source and stay
// illustrative until SageMaker Model Monitor / eval feeds are wired.
const LIVE_METRIC_KEYS: MetricKey[] = ['errorRate', 'latencyP99'];

/**
 * How old the Model Monitor artifact is, in whole days, or `null` if it cannot be told.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS: A 76-DAY-OLD RUN WAS RENDERING AS CURRENT UNDER A LIVE BADGE
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Measured by me 2026-11-17 against the running backend: `GET /govern/sagemaker/model-
 * monitor` answers `live: true`, `last_run: "2026-09-01T18:53:20.381000+00:00"`,
 * `last_run_status: "Completed"`, `violations_count: 1`, `baseline_record_count: 300`.
 * That `last_run` is **76 days ago**.
 *
 * The surface rendered it as `new Date(last_run).toLocaleString()` in a tile labelled
 * "Last run" -- a bare absolute timestamp and nothing else. I grepped the whole file
 * before writing this: there was no age arithmetic, no `Date.now()`, no staleness
 * threshold anywhere in it. Meanwhile the "Drift violations" tile paints ROSE on
 * `violations_count: 1` and the baseline table renders four real feature means, all
 * under an unqualified `LiveDataBadge`. A reader sees current-looking evidence.
 *
 * A DATE IS NOT AN AGE. "2026-09-01, 18:53:20" is a true statement that answers the wrong
 * question: nobody reading a drift panel is subtracting today's date in their head. The
 * number they need is the one that was missing.
 *
 * ── WHAT THIS DELIBERATELY DOES NOT DO: INVENT A VERDICT ──────────────────────────────
 *
 * `GET /govern/model-drift` publishes a real policy horizon -- `horizon_days: 90`, with
 * per-row notes like "Last evaluated 218d ago, beyond the 90d policy horizon" (measured
 * by me today: 16 stale / 12 fresh / 111 never evaluated over 139 series). It would be
 * easy to reuse that 90 here and have this tile declare the artifact "fresh".
 *
 * THAT WOULD BE A BORROWED THRESHOLD, AND IT WOULD BE WRONG. The 90 days is a cadence
 * policy for EVALUATION JOBS -- a different population answering a different question.
 * Applying it to a data-quality monitor artifact would publish a freshness verdict this
 * platform has never actually set, and 76 < 90 means the verdict would be reassuring.
 * That is the same error shape as reading "the seam exists in the template" as "the grant
 * exists in the account": a fact imported from the population next door.
 *
 * So this returns the AGE and no judgement. The reader is told how old the evidence is
 * and decides; the surface does not pretend to a policy it does not have. If someone sets
 * a real monitor-artifact horizon, publish it on the response and render it from there.
 */
export function monitorArtifactAgeDays(lastRun: string | null | undefined, now: Date = new Date()): number | null {
  if (typeof lastRun !== 'string' || lastRun.length === 0) return null;
  const t = Date.parse(lastRun);
  // `null`, never 0: an unparseable timestamp is an UNKNOWN age, and 0 would render as
  // "today" -- the most flattering possible reading of an artifact of unknown vintage.
  if (Number.isNaN(t)) return null;
  const days = Math.floor((now.getTime() - t) / 86_400_000);
  // A future timestamp means clock skew between this browser and the artifact, which is
  // also not knowledge. Do not clamp it to 0 and call it fresh.
  return days < 0 ? null : days;
}

/** "today" / "1 day ago" / "76 days ago", or an explicit unknown. */
export function formatArtifactAge(days: number | null): string {
  if (days === null) return 'age not known';
  if (days === 0) return 'today';
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

// Model-family tokens used to borrow illustrative quality (safety/hallucination/
// drift) for a live model_id from the closest mock model.
const FAMILY_RE = /haiku|sonnet|opus|nova|pro|lite|titan|llama|mistral|command|jamba/g;

function matchMockModel(liveModelId: string): ModelMetrics | undefined {
  const lid = liveModelId.toLowerCase();
  return MODEL_METRICS.find(mm => {
    const toks = mm.modelName.toLowerCase().match(FAMILY_RE) ?? [];
    return toks.length > 0 && toks.every(t => lid.includes(t));
  });
}

// Strip region + provider prefixes and the trailing version for a readable label.
//
// Display label only — not a join key, so it does not use `modelJoinKey`. But it DOES use
// the shared prefix strip: the local region regex here was missing `global.`, so for
// 'global.anthropic.claude-x' the following provider regex consumed `global.` as if it were
// the provider and the label read 'anthropic.claude-x'.
function prettyModelName(modelId: string): string {
  return stripProviderPrefix(bareModelId(modelId))
    .replace(/[-:]v?\d+(:\d+)?$/i, '');
}

/**
 * Where an intervention is actually performed, or why it cannot be.
 *
 * A DISCRIMINATED UNION RATHER THAN AN OPTIONAL FIELD, deliberately: a fourth intervention
 * cannot be added without someone deciding which of the two it is. An optional `to?: string`
 * would default a new card to "no control" silently, which is the shape this whole block is
 * being corrected for.
 */
export type InterventionControl =
  /** A real, gated surface. `reaches` names the AWS call so the claim is checkable. */
  | { kind: 'control'; to: string; cta: string; reaches: string }
  /** No control exists anywhere in this platform. `why` is REQUIRED. */
  | { kind: 'none'; why: string };

/**
 * ══════════════════════════════════════════════════════════════════════════════════════
 * THESE BUTTONS USED TO LIE, AND THIS IS THE WORST DEFECT CLASS IN THIS REPO
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Until 2026-11-16 each card ended in a rose `Execute` button whose entire handler was:
 *
 *     onClick={() => { setToast(`Executing intervention: ${intervention.label}`);
 *                      setTimeout(() => setToast(null), 2800); }}
 *
 * No request. No write. No badge anywhere in the panel. So clicking Execute under
 * "Pause Model — Activate circuit breaker. Stop all invocations." printed
 * **"Executing intervention: Pause Model"** and did nothing at all, on a card carrying a
 * `Critical` severity pill inside a panel headed "Emergency Interventions".
 *
 * A FABRICATED ACT IS WORSE THAN A FABRICATED NUMBER. A wrong number misinforms; a button
 * that reports an executed emergency control invites an operator to stop responding to a
 * live incident. And a `MockDataBadge` would not have fixed it — the badge vocabulary is
 * about where DATA came from, and there was no data here, only a claimed action.
 *
 * THE FIX IS NOT A SECOND ACT PATH. This repo's standing rule is
 * **"A URL may PRESELECT. A URL may never ACT."** (`ActOnAgentLink.tsx:7`), and the real
 * controls already exist and are already gated. So each card now ROUTES to the control that
 * performs it and says what that control reaches. The panel performs nothing itself.
 *
 * `Route to Human` is kept as an explicit, reasoned ABSENCE rather than deleted. An
 * unavailable control rendered as silence is the one thing an operator cannot interpret —
 * they cannot tell a missing feature from a feature they failed to find.
 */
/** Exported so its gate can assert on the VALUES rather than grep this file's text. A
 *  source assertion here would be satisfied by the docblock above, which quotes the
 *  deleted handler verbatim — the exact trap this repo records twice. */
export const INTERVENTIONS: {
  id: string;
  label: string;
  icon: IconName;
  severity: 'Critical' | 'High' | 'Medium';
  description: string;
  impact: string;
  control: InterventionControl;
}[] = [
  {
    id: 'tighten',
    label: 'Tighten Guardrails',
    icon: 'shield-check' as IconName,
    severity: 'Medium',
    description: 'Escalate content filters to HIGH. Enable all PII detection. Add denied topics.',
    impact: 'May increase intervention rate, reduces harmful outputs',
    control: {
      kind: 'control',
      // Outside the Govern module on purpose: guardrail templates are a Secure surface, and
      // duplicating an editor here would be the second act path the rule above forbids.
      to: '/secure/guardrails',
      cta: 'Open guardrail templates',
      reaches: 'PUT /api/v1/guardrails/{template_id}, then an explicit publish',
    },
  },
  {
    id: 'pause',
    label: 'Pause Model',
    icon: 'exclamation-triangle' as IconName,
    severity: 'Critical',
    description: 'Activate circuit breaker. Stop all invocations. Route to fallback.',
    impact: 'All requests blocked until manually resumed',
    control: {
      kind: 'control',
      // `enforce` is a canonical tab id, so this resolves directly rather than through
      // TAB_ALIASES. The destination mounts ModelDenyPlanPanel, which reads a plan on an
      // explicit action and only then offers a separately-gated apply.
      to: '/govern/models?tab=enforce',
      cta: 'Open the deny plan',
      reaches: 'iam:PutRolePolicy, after a plan is read and an apply is explicitly confirmed',
    },
  },
  {
    id: 'human',
    label: 'Route to Human',
    icon: 'eye' as IconName,
    severity: 'High',
    description: 'Enable human-in-the-loop for all decisions. Queue outputs for review.',
    impact: 'Increased latency (5-15 min per decision), reduced throughput',
    control: {
      kind: 'none',
      why:
        'No control exists. Nothing in this platform can insert a review step into a '
        + 'Bedrock invocation path, and no endpoint accepts such a request — so this card '
        + 'describes a capability AVA does not have, rather than one you have not found.',
    },
  },
];

/** Classify a MEASURED value. Callers must not call this with null.
 *
 *  Deliberately NOT widened to accept null. Returning `Status | null` was tried and
 *  pushed nulls into object-index positions across fourteen render sites (colour maps
 *  keyed by status), which is churn without honesty. The null check belongs at the call
 *  site, where the surface can say "not measured" in words -- 'green' for an unmeasured
 *  value would be the most flattering possible answer, classifying a model whose error
 *  series does not exist in AWS/Bedrock as healthy.
 */
function getStatus(value: number, threshold: typeof QUALITY_THRESHOLDS[MetricKey]): Status {
  if (threshold.invert) {
    if (value >= threshold.green) return 'green';
    if (value >= threshold.amber) return 'amber';
    return 'red';
  }
  if (value <= threshold.green) return 'green';
  if (value <= threshold.amber) return 'amber';
  return 'red';
}

const STATUS_COLORS: Record<Status, string> = {
  green: '#10b981',
  amber: '#f59e0b',
  red: '#ef4444',
};

const STATUS_BG: Record<Status, string> = {
  green: 'bg-emerald-50 border-emerald-200',
  amber: 'bg-amber-50 border-amber-200',
  red: 'bg-rose-50 border-rose-200',
};

// Run-status pill styling for the SageMaker analyzer processing job.
const RUN_STATUS_STYLE: Record<string, string> = {
  Completed: 'bg-emerald-100 text-emerald-700',
  InProgress: 'bg-blue-100 text-blue-700',
  Failed: 'bg-rose-100 text-rose-700',
  Stopping: 'bg-amber-100 text-amber-700',
  Stopped: 'bg-slate-200 text-slate-600',
};

// Colour a per-feature drift % by magnitude (data-quality convention).
function driftColor(pct?: number | null): string {
  if (pct == null) return '#94a3b8';
  const a = Math.abs(pct);
  if (a < 2) return '#10b981';
  if (a < 5) return '#f59e0b';
  return '#ef4444';
}

const fmtMean = (n?: number | null) =>
  n == null ? '—' : (Math.abs(n) >= 1000 || Number.isInteger(n) ? n.toLocaleString() : n.toFixed(3));

/**
 * DataQualityDriftPanel — live SageMaker Model Monitor data-quality drift.
 *
 * Reads the analyzer run's baseline vs captured constraints/statistics from S3
 * via governSageMakerApi.modelMonitor(). LiveDataBadge is gated on `.live`;
 * pending / unreachable states surface the backend's honest `.note` and never
 * show fabricated numbers. Model Monitor *scheduling* is in AWS maintenance mode
 * for this account, so drift is produced by an on-demand analyzer processing job.
 */
function DataQualityDriftPanel() {
  const [data, setData] = useState<AwsModelMonitorResponse | null>(null);
  const [loading, setLoading] = useState(true);

  // Single graceful fetch — a failure leaves data null so the panel badges the
  // source honestly rather than crashing the monitoring surface.
  useEffect(() => {
    let cancelled = false;
    governSageMakerApi.modelMonitor()
      .then(res => { if (!cancelled) setData(res); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const live = !!data?.live;
  // THE NARROWED PAYLOAD. `live` is a boolean, so it narrows nothing by itself -- which is
  // how the violations tile came to test `data == null` (arrival) instead of liveness.
  const monitorMeasured = live ? data : null;
  /**
   * The baseline feature count, or null when no read can be shown to have produced it.
   *
   * THE ONE FIGURE ON THIS PANEL THAT IS NOT PURELY `live`-GATED, and the asymmetry is
   * measured rather than convenient. `govern_sagemaker_service.py` passes the REAL count
   * read from `baseline-results/constraints.json` on two of its three `live: false` arms
   * (`:906` pending, `:921` no-output) and hard-codes 0 on the third (`:934`, the exception
   * arm). The response carries no per-field measured flag, so a 0 under `live: false` is
   * indistinguishable from the fabricated one — and is therefore withheld. A POSITIVE count
   * cannot have been fabricated by that arm, so it is shown with "read, but no drift run"
   * beside it. Suppressing it entirely would hide a real baseline on the commonest state of
   * this account; showing the 0 would publish "this baseline has no features", which is a
   * claim about the baseline nobody made.
   */
  const baselineFeatures =
    monitorMeasured ? monitorMeasured.baseline_features
      : data !== null && data.baseline_features > 0 ? data.baseline_features
        : null;
  const violations = data?.violations ?? [];
  const stats = data?.feature_stats ?? [];
  const configuredPending = !live && !!data?.monitor_configured;

  return (
    <div className="rounded-2xl border border-orange-200/70 bg-gradient-to-br from-orange-50/40 via-white to-white p-4 shadow-sm">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <Icon name="beaker" className="w-4 h-4 text-orange-500" />
          <h3 className="text-sm font-semibold text-slate-900">Data Quality Drift (SageMaker Model Monitor)</h3>
          {/* B1. The live detail no longer claims a comparison that did not happen. It
              said "baseline vs analyzed capture (constraint_violations.json +
              statistics.json)" — and measured 2026-11-16, `monitor-results/` holds ONLY
              `constraint_violations.json`. There is no monitor-run statistics.json
              (`NoSuchKey`, logged on every read), so nothing was compared "vs" anything:
              the schema checks ran, the distribution comparison did not. */}
          {live
            ? <LiveDataBadge
                source="SageMaker"
                detail={`${stats.length} baseline feature profile(s)`
                  + `${data?.baseline_record_count ? ` over ${data.baseline_record_count} records` : ''}`
                  + ` from baseline-results/statistics.json, plus the analyzer run's constraint_violations.json. `
                  // THE AGE RIDES ON THE PROVENANCE, not only in a tile. A `LiveDataBadge`
                  // asserts the data was measured; it says nothing about WHEN, and on this
                  // account the answer is 76 days ago. Without this clause the pill is a
                  // true statement that invites a false inference -- precisely the failure
                  // this badge vocabulary exists to prevent.
                  + `Measured by the analyzer run of ${data?.last_run
                    ? `${new Date(data.last_run).toLocaleDateString()} (${formatArtifactAge(monitorArtifactAgeDays(data.last_run))})`
                    : 'an unknown date'}, not from current traffic. `
                  // THE ARTIFACT'S OWN AGE, separate from the job's. Added once the backend
                  // stopped discarding S3 `LastModified` (it was in the `get_object`
                  // response all along). The job can re-run and re-read a baseline written
                  // months earlier, in which case the job's date would flatter the evidence.
                  // On this account they agree -- job end 18:53:20, baseline 18:43:35, both
                  // 76 days -- so this is published so a future DIVERGENCE is visible, not
                  // because one exists today.
                  + `The baseline statistics behind each mean were written ${data?.baseline_written_at
                    ? formatArtifactAge(monitorArtifactAgeDays(data.baseline_written_at))
                    : 'at an unknown time (the object was not readable)'}. `
                  + (data?.current_statistics_present
                    ? 'A monitor-run statistics.json exists, so per-feature drift is computed.'
                    : 'No monitor-run statistics.json exists, so per-feature drift is NOT computed.')}
              />
            : <MockDataBadge integration={`no SageMaker Model Monitor output was readable — ${data?.note ?? 'the S3 read did not come back live'}`} />}
        </div>
        {data?.monitored_endpoint && (
          <span className="text-[10px] text-slate-500 font-mono truncate max-w-[220px]" title={data.monitored_endpoint}>
            {data.monitored_endpoint}
          </span>
        )}
      </div>

      {loading ? (
        <div className="text-[11px] text-slate-400">Loading Model Monitor drift…</div>
      ) : (
        <>
          {/* Summary chips: endpoint, baseline features, violations, last run */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3">
              {/* `baseline_features` IS NOT ALWAYS UNMEASURED WHEN `live` IS FALSE, which is
                  why this tile is treated differently from the one beside it. Read out of
                  `govern_sagemaker_service.py`: the `sagemaker-model-monitor-pending` arm
                  (`:906`) and the no-output arm (`:921`) both pass the REAL
                  `baseline_features` they read from `baseline-results/constraints.json`,
                  while the exception arm (`:934`) hard-codes 0. The response publishes no
                  per-field flag, so those three are indistinguishable at a 0.
                  So: a POSITIVE count can only have come from a real read and is shown;
                  a 0 under `live: false` is withheld, because it is exactly the value the
                  failure arm fabricates. Conservative in the direction that matters — a
                  baseline with "0 features" is a claim about the baseline nobody made.
                  Hoisted into a const rather than inlined: the inline form needed a `data!`
                  to satisfy tsc because an optional chain narrows nothing, and a non-null
                  assertion inside a three-armed ternary is exactly where a later edit drops
                  the arm that made it true. */}
              <div className={`text-2xl font-bold tabular-nums ${baselineFeatures === null ? 'text-slate-400' : 'text-slate-900'}`}>
                {baselineFeatures === null ? NOT_MEASURED : baselineFeatures}
              </div>
              <div className="text-[11px] text-slate-500">
                Baseline features
                {!monitorMeasured && baselineFeatures !== null && (
                  <span className="block text-[9px] text-slate-400">read, but no drift run</span>
                )}
              </div>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3">
              {/* ── THE AUTHOR OF THE COMMENT BELOW STOPPED ONE STEP SHORT, 2026-11-20 ───
                  It read: "Slate when nothing was read. `(data?.violations_count ?? 0) > 0`
                  painted the em dash EMERALD, so a Model Monitor read that never answered
                  rendered as a green all-clear. A measured 0 still renders emerald."
                  Every word of that is true and the fix tested `data == null` — ARRIVAL,
                  not measurement. The emerald returned by the other door: all THREE of the
                  service's `live: false` arms (`:915` pending, `:928` no-output, `:941`
                  exception) hard-code `violations_count=0` on a fully-formed response, so
                  `data` is non-null and the tile went EMERALD 0 again. On a drift control
                  that reads as "no constraint was violated", which is the whole finding.
                  `live` is the test, and "a measured 0 still renders emerald" survives
                  intact — it is now the only state in which it does. */}
              <div className={`text-2xl font-bold tabular-nums ${!monitorMeasured ? 'text-slate-400' : monitorMeasured.violations_count > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                {monitorMeasured ? monitorMeasured.violations_count : NOT_MEASURED}
              </div>
              <div className="text-[11px] text-slate-500">
                Drift violations
                {!live && (
                  <span className="block text-[9px] text-slate-400">no analyzer output read</span>
                )}
              </div>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3">
              <div className="flex items-center gap-1.5">
                {data?.last_run_status
                  ? <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${RUN_STATUS_STYLE[data.last_run_status] ?? 'bg-slate-200 text-slate-600'}`}>{data.last_run_status}</span>
                  : <span className="text-slate-300 text-sm">—</span>}
              </div>
              <div className="text-[11px] text-slate-500 mt-1">Analyzer run</div>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3">
              {/* THE AGE LEADS AND THE TIMESTAMP SUPPORTS IT, which is the inversion this
                  fixes. The tile rendered only the absolute timestamp, so a 76-day-old
                  analyzer run read as current beside a rose violations count. See
                  `monitorArtifactAgeDays` for why no freshness VERDICT is published here:
                  the only horizon this platform declares belongs to a different
                  population. */}
              <div className="text-sm font-semibold text-slate-700 tabular-nums flex items-center gap-1">
                <Icon name="clock" className="w-3.5 h-3.5 text-slate-400" />
                {data?.last_run ? formatArtifactAge(monitorArtifactAgeDays(data.last_run)) : '—'}
              </div>
              <div className="text-[11px] text-slate-500 mt-1">
                Last run
                {data?.last_run && (
                  <span className="block text-[10px] text-slate-400 tabular-nums">
                    {new Date(data.last_run).toLocaleString()}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Not-live: surface the backend's honest note (pending or unreachable). */}
          {!live && data?.note && (
            <div className={`flex items-start gap-2 text-[11px] rounded-lg p-3 border mb-4 ${
              configuredPending ? 'text-purple-700 bg-purple-50/60 border-purple-200' : 'text-slate-600 bg-slate-50 border-slate-200'
            }`}>
              <Icon name={configuredPending ? 'clock' : 'information-circle'} className="w-4 h-4 mt-px shrink-0" />
              <span>{data.note}</span>
            </div>
          )}

          {/* Live + no findings: honest positive (baseline met, no drift). */}
          {live && violations.length === 0 && stats.length === 0 && (
            <div className="flex items-start gap-2 text-[11px] text-emerald-700 bg-emerald-50/60 rounded-lg p-3 border border-emerald-200 mb-4">
              <Icon name="check-circle" className="w-4 h-4 mt-px shrink-0" />
              <span>Monitor configured, drift results pending — no constraint violations or feature statistics returned for this run yet.</span>
            </div>
          )}

          {/* Violations table */}
          {violations.length > 0 && (
            <div className="mb-4">
              <div className="flex items-center gap-1.5 mb-2">
                <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-rose-500" />
                <span className="text-xs font-semibold text-slate-700">Constraint violations</span>
                <span className="text-[10px] text-slate-400">baseline constraints vs analyzed capture</span>
              </div>
              <div className="max-h-64 overflow-auto rounded-lg border border-slate-100">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/70">
                      <th scope="col" className="text-left py-2 px-3 font-medium">Feature</th>
                      <th scope="col" className="text-left py-2 px-3 font-medium">Check type</th>
                      <th scope="col" className="text-left py-2 px-3 font-medium">Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    {violations.map((v, i) => (
                      <tr key={`${v.feature}-${v.check_type}-${i}`} className="border-t border-slate-100 align-top">
                        <td className="py-2 px-3 font-medium text-slate-800">{v.feature || '—'}</td>
                        <td className="py-2 px-3">
                          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-100">
                            {v.check_type || '—'}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-slate-600">{v.description || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/*
            THE REAL BASELINE PROFILE SAGEMAKER COMPUTED — previously read and thrown away.
            `_compute_feature_stats` only emitted a row for features present in BOTH the
            baseline and a monitor-run statistics.json, and this account has no
            monitor-run statistics.json at all, so `feature_stats` was `[]` on a
            `live: true` response and this whole block was unreachable. 13,568 bytes of
            genuine per-feature statistics over 300 records never reached the screen.

            THE HEADING NO LONGER SAYS "DRIFT". With no current run there is nothing to
            diff, so calling this table "Feature drift" over a null Drift % column
            invited the reading that drift was measured and came back clean. It is a
            baseline profile, and the drift column is explicitly NOT COMPUTED.
          */}
          {stats.length > 0 && (
            <div>
              <div className="flex items-center gap-1.5 mb-2 flex-wrap">
                <Icon name="chart-line" className="w-3.5 h-3.5 text-orange-500" />
                <span className="text-xs font-semibold text-slate-700">
                  {data?.current_statistics_present ? 'Feature drift' : 'Baseline feature profile'}
                </span>
                <span className="text-[10px] text-slate-400">
                  numerical_statistics from baseline-results/statistics.json
                  {data?.baseline_record_count ? ` · ${data.baseline_record_count} records` : ''}
                </span>
                {/* THE SYNTHETIC-DATASET CAVEAT, ON SCREEN AND NOT ONLY ON A HOVER.
                    `f1 mean 24.5` under a bare Live badge is technically true and
                    substantively misleading — it is the midpoint of a generated 0-49
                    range. The chip keeps "synthetic features" visible next to the
                    numbers; the server's full sentence is the hover. */}
                {data?.dataset_caveat && (
                  <span
                    className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700 cursor-help"
                    title={data.dataset_caveat}
                  >
                    <Icon name="exclamation-triangle" className="w-3 h-3" />
                    synthetic features — real computation, not production data
                  </span>
                )}
              </div>
              <div className="max-h-64 overflow-auto rounded-lg border border-slate-100">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/70">
                      <th scope="col" className="text-left py-2 px-3 font-medium">Feature</th>
                      <th scope="col" className="text-left py-2 px-3 font-medium">Type</th>
                      <th scope="col" className="text-right py-2 px-3 font-medium">Baseline mean</th>
                      <th scope="col" className="text-right py-2 px-3 font-medium">Std dev</th>
                      <th scope="col" className="text-right py-2 px-3 font-medium">Range</th>
                      <th scope="col" className="text-right py-2 px-3 font-medium">Current mean</th>
                      <th scope="col" className="text-right py-2 px-3 font-medium">Drift %</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.map((s, i) => (
                      <tr key={`${s.feature}-${i}`} className="border-t border-slate-100">
                        <td className="py-2 px-3 font-medium text-slate-800">{s.feature}</td>
                        <td className="py-2 px-3 text-slate-500">{s.inferred_type ?? '—'}</td>
                        <td className="py-2 px-3 text-right tabular-nums text-slate-600">{fmtMean(s.baseline)}</td>
                        <td className="py-2 px-3 text-right tabular-nums text-slate-600">{fmtMean(s.baseline_std_dev)}</td>
                        <td className="py-2 px-3 text-right tabular-nums text-slate-500">
                          {s.baseline_min == null || s.baseline_max == null
                            ? '—'
                            : `${fmtMean(s.baseline_min)}–${fmtMean(s.baseline_max)}`}
                        </td>
                        {/* "not computed" in WORDS, not an em dash. A dash in a numeric
                            column reads as zero or as a loading state; both are wrong
                            here, and the zero reading is the flattering one. */}
                        <td className="py-2 px-3 text-right tabular-nums text-slate-600">
                          {s.current == null
                            ? <span className="text-[10px] italic text-slate-400">not computed</span>
                            : fmtMean(s.current)}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums font-semibold" style={{ color: driftColor(s.drift_pct) }}>
                          {s.drift_pct == null
                            ? <span className="text-[10px] italic text-slate-400 font-normal">not computed</span>
                            : `${s.drift_pct > 0 ? '+' : ''}${s.drift_pct.toFixed(2)}%`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {/* Why the two right-hand columns are empty, stated once under the table
                  rather than repeated per row. */}
              {!data?.current_statistics_present && (
                <div className="flex items-start gap-1.5 text-[10px] text-slate-500 mt-1.5">
                  <Icon name="information-circle" className="w-3 h-3 mt-px shrink-0" />
                  <span>
                    No monitor-run statistics.json exists in S3, so no distribution comparison ran
                    and drift is NOT COMPUTED rather than zero. The baseline's own
                    constraints.json has distribution comparison Enabled, so the config alone
                    would suggest otherwise — only the absent output shows it did not happen.
                  </span>
                </div>
              )}
            </div>
          )}

          {/* A COLLAPSED METHOD BLOCK WHOSE SUMMARY KEEPS THE DEGRADED CAPABILITY ON
              SCREEN. This was a permanently-visible method footer. The finding inside it —
              that Model Monitor SCHEDULING is in AWS maintenance mode for this account, so
              nothing here is on a schedule — is the one sentence that must not become
              hover-only, so it is the summary line and reads while the block is shut. The
              rest (how drift is produced, and which fields are live) is the explanation. */}
          <details className="group mt-3">
            <summary className="text-[10px] text-slate-600 cursor-pointer select-none">
              Model Monitor scheduling is in AWS maintenance mode for this account
              <span className="text-slate-400"> · method (click to expand)</span>
            </summary>
            <div className="text-[10px] text-slate-400 mt-1.5 italic">
              Drift is computed by an on-demand analyzer processing job and read from S3.
              Baseline feature count, violations, and per-feature means are live.
            </div>
          </details>
        </>
      )}
    </div>
  );
}

/**
 * MeasuredModelStrip — what CloudWatch actually measured for ONE model, over ITS window.
 *
 * ── WHY THIS EXISTS INSTEAD OF A LIVE TREND CHART ───────────────────────────────────
 * Both candidate endpoints were driven against the running backend on 2026-11-12 and
 * their response keys read off the wire, not off a type:
 *
 *   GET /govern/models/runtime-metrics?days=7 -> HTTP 200, `live: true`,
 *     `window_days: 7`, `source: "cloudwatch-aws-bedrock (1 region(s))"`.
 *     Top level: avg_latency_ms, by_model, error_reads_attempted, error_reads_measured,
 *     fleet_error_rate_pct, live, note, regions, source, total_invocations, window_days.
 *     Each `by_model` row: model_id, invocations, avg_latency_ms, client_errors,
 *     server_errors, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
 *     error_rate_pct, error_reads_attempted, error_reads_measured, active_regions.
 *     ONE scalar per field. No by_day, no trend, no datapoints, no timestamps at all.
 *
 *   GET /govern/sagemaker/model-monitor -> HTTP 200, `live: true`, ONE analyzer run
 *     (`last_run: "2026-09-01T18:53:20.381000+00:00"`, `last_run_status: "Completed"`,
 *     `violations_count: 1`). One run is one point, it is not per-model, and it predates
 *     even the 90-day axis by 72 days.
 *     CORRECTED 2026-11-16: this read `feature_stats: []` and that is no longer true --
 *     it now carries FOUR real baseline feature profiles (f1-f4, 300 records). The empty
 *     list was a defect, not the shape of the data: the service only emitted a row when
 *     a feature appeared in BOTH the baseline and a monitor-run statistics.json, and
 *     this account has no monitor-run statistics.json, so the intersection was always
 *     empty and SageMaker's real baseline was discarded. The CONCLUSION above is
 *     unaffected -- four feature profiles over one 2026-09-01 run are still not a
 *     per-day series per model -- but do not re-quote the `[]`.
 *
 * A chart needs a series. One window aggregate plus one stale analyzer run is not one,
 * so a 7/30/90-day per-model axis cannot be drawn from either without back-filling or
 * interpolating — fabricating data under a Live badge, which is the defect class this
 * repo treats as worst. The charts below therefore stay illustrative behind the
 * MockDataBadge they already carried, and this strip publishes the values that WERE
 * measured, labelled with `window_days` — the response's own window, never the chart's
 * selected one.
 *
 * ── FOUR ARMS, AND THE MIDDLE TWO ARE THE POINT ─────────────────────────────────────
 * Same shape as `DataQualityDriftPanel` above, which has a loading arm for the same
 * reason. An in-flight read, a failed read and an empty one are three different
 * statements and none of them may render as another:
 *   - loading       -> the read is still in flight. This arm is reachable: the panel
 *                      opens on a table click and the table is populated from the mock
 *                      set immediately, so a fast click lands before the fetch settles.
 *                      Without it the user would be told the read "did not come back
 *                      live" while it was still coming back.
 *   - not live      -> the read did not come back live: this model's activity is UNKNOWN,
 *                      and no badge is shown because no number is shown.
 *   - live, no row  -> CloudWatch answered for N models and this is not one of them. A
 *                      measured absence, stated with its denominator.
 *   - live + row    -> live tiles, with a measured 0 rendered as 0.
 *
 * ── ZERO EXTRA NETWORK READS ────────────────────────────────────────────────────────
 * The response handed in here is the one `useGovernModels` already fetched for the
 * runtime strip at the top of this surface. Nothing new is requested, and in particular
 * the trend-window buttons do NOT refetch: `useGovernModels(7, 3)` also drives a Cost
 * Explorer call, which bills per request, so wiring 7/30/90 to the live window would
 * charge the user for clicking a toggle.
 */
function MeasuredModelStrip({ metrics, modelId, trendWindow, loading }: {
  metrics: AwsModelMetricsResponse | null;
  modelId: string;
  trendWindow: number;
  loading: boolean;
}) {
  // Truthiness of `metrics?.live` narrows `metrics` to non-null inside the branch.
  const row = metrics?.live
    ? (metrics.by_model.find(r => r.model_id === modelId) ?? null)
    : null;
  const live = !!metrics?.live;
  const windowDays = metrics?.window_days ?? null;

  // In flight is not the same claim as failed, and it comes first so it cannot be
  // reported as either of the two absences below.
  if (loading) {
    return (
      <div className="text-[11px] text-slate-400 mb-4">Reading CloudWatch runtime metrics…</div>
    );
  }

  if (!row) {
    return (
      <div className={`flex items-start gap-2 text-[11px] rounded-lg p-3 border mb-4 ${
        live ? 'text-slate-600 bg-slate-50 border-slate-200' : 'text-amber-700 bg-amber-50/60 border-amber-200'
      }`}>
        <Icon name="information-circle" className="w-4 h-4 mt-px shrink-0" />
        {live && metrics
          ? (
            <span>
              CloudWatch AWS/Bedrock answered for {metrics.by_model.length} model
              {metrics.by_model.length === 1 ? '' : 's'} over the trailing {windowDays}d window and
              this one is not among them — it published no datapoints, which is a measured
              absence rather than a failed read.
            </span>
          )
          : (
            <span>
              CloudWatch AWS/Bedrock runtime metrics did not come back live, so this model's
              measured activity is unknown — not zero.
            </span>
          )}
      </div>
    );
  }

  // `invocations === 0` is MEASURED (5 of 10 rows read 0 on 2026-11-12), so it renders as
  // 0. Latency is the field that needs care: `govern_models.py _merge_runtime_metrics`
  // emits `avg_latency_ms = 0.0` for a model with traffic but no latency datapoint, so a 0
  // there means UNMEASURED and must not render as "0.00s" — the same trap the fleet
  // latency pooling below is written to avoid.
  const latencyUnmeasured = row.invocations > 0 && row.avg_latency_ms === 0;

  return (
    <div className="rounded-xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/40 via-white to-white p-3 mb-4">
      <div className="flex items-center flex-wrap gap-2 mb-2">
        <Icon name="chart-bar" className="w-3.5 h-3.5 text-emerald-600" />
        <span className="text-xs font-semibold text-slate-700">Measured for this model</span>
        <LiveDataBadge
          source="CloudWatch"
          detail={`AWS/Bedrock per-model counters for ${row.model_id} over the trailing ${windowDays}d window · regions read: ${row.active_regions.join(', ') || 'none reported'}`}
        />
        <span className="text-[10px] text-slate-500 tabular-nums">
          trailing {windowDays}d
          {windowDays !== trendWindow && (
            <span
              className="text-amber-600 cursor-help"
              title="The buttons on the right scope the illustrative charts only. This strip always states the window CloudWatch was actually read over, which comes back in the response as window_days."
            >
              {' '}· not the {trendWindow}d selected for the charts
            </span>
          )}
        </span>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3">
          <div
            className="text-xl font-bold text-indigo-600 tabular-nums cursor-help w-fit"
            title="Sum of the AWS/Bedrock Invocations datapoints for this model id in the window. A 0 here is measured: the model exists in the account and was not called."
          >
            {row.invocations.toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-500">Invocations</div>
        </div>

        {/* Slate, never emerald, when the error series was not read. A green 0% on an
            unmeasured error rate is the reassuring direction of the lie, and it is the
            exact defect the fleet tile above records having shipped once. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3">
          {row.error_rate_pct == null ? (
            <div
              className="text-[11px] italic text-slate-400 cursor-help w-fit py-1.5"
              title="Not measured — AWS/Bedrock returned no InvocationClientErrors/InvocationServerErrors datapoint for this model in the window, so the rate is unknown rather than 0%. Measured 2026-11-12: null on 10 of 10 rows. The read's own note is in the method line below."
            >
              not measured
            </div>
          ) : (
            <div className={`text-xl font-bold tabular-nums ${row.error_rate_pct > 2 ? 'text-rose-600' : 'text-emerald-600'}`}>
              {row.error_rate_pct}%
            </div>
          )}
          <div className="text-[11px] text-slate-500">Error rate</div>
        </div>

        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3">
          {row.invocations === 0 ? (
            <div
              className="text-xl font-bold text-slate-300 tabular-nums cursor-help w-fit"
              title="No invocations in the window, so there is no latency to report."
            >
              —
            </div>
          ) : latencyUnmeasured ? (
            <div
              className="text-[11px] italic text-slate-400 cursor-help w-fit py-1.5"
              title="Not measured — the model has traffic in the window but published no InvocationLatency datapoint. The backend emits 0.0 for that case, which is why it is not rendered as 0.00s."
            >
              not measured
            </div>
          ) : (
            <div
              className="text-xl font-bold text-slate-900 tabular-nums cursor-help w-fit"
              title="Invocation-weighted mean of the AWS/Bedrock InvocationLatency Average datapoints for this model in the window. It is a mean, not a p99."
            >
              {(row.avg_latency_ms / 1000).toFixed(2)}s
            </div>
          )}
          <div className="text-[11px] text-slate-500">Avg latency</div>
        </div>

        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3">
          <div
            className="text-sm font-semibold text-slate-700 tabular-nums cursor-help w-fit pt-1.5"
            title="InputTokenCount / OutputTokenCount sums for this model in the window. Cache read and cache write token counts came back null for every row on 2026-11-12 and are not shown rather than shown as 0."
          >
            {row.input_tokens.toLocaleString()} / {row.output_tokens.toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Tokens in / out</div>
        </div>
      </div>

      {/* THE LOAD-BEARING SENTENCE IS THE SUMMARY, so it reads while the block is shut —
          the same device as the drift panel's method block above. What must not become
          hover-only here is WHY the charts underneath are not live, because that is the
          question this strip exists to answer. The rest, including the backend's own
          note for this read (which nothing on this surface rendered before), is the
          explanation. */}
      <details className="group mt-2">
        <summary className="text-[10px] text-slate-600 cursor-pointer select-none">
          One value per field over the trailing {windowDays}d — there is no per-day series in
          this response, so no trend can be drawn from it
          <span className="text-slate-400"> · method (click to expand)</span>
        </summary>
        <div className="text-[10px] text-slate-400 mt-1.5 italic">
          GET /govern/models/runtime-metrics, joined to this row by model_id. Invocations,
          latency and token counts are CloudWatch AWS/Bedrock counters; a 0 is measured and
          renders as 0, while a dash or "not measured" means the datapoint is absent.
          {metrics?.note ? ` Read note: ${metrics.note}` : ''}
        </div>
      </details>
    </div>
  );
}

export default function ModelMonitoring() {
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [expandedMetric, setExpandedMetric] = useState<MetricKey | null>(null);
  const [showIntervention, setShowIntervention] = useState(false);
  const [trendWindow, setTrendWindow] = useState<7 | 30 | 90>(30);
  // `toast` removed 2026-11-16: see the note at the end of this component's JSX.

  // Live CloudWatch AWS/Bedrock runtime signals (real invocations/latency/errors).
  const { metrics: liveMetrics, metricsLive, loading: liveLoading } = useGovernModels(7, 3);
  // THE NARROWED PAYLOAD, so no tile can reach a figure without passing the liveness test
  // and no `!` assertion is needed to persuade tsc of what the gate already decided.
  // `metricsLive` is a plain boolean out of the hook, so it narrows nothing on its own --
  // which is part of how three tiles came to read `liveMetrics ?` (arrival) instead.
  const runtimeMeasured = metricsLive ? liveMetrics : null;

  // Per-model quality rows. When CloudWatch AWS/Bedrock returns live per-model
  // signals, error rate + latency (and invocation counts) come straight from
  // metrics.by_model; the remaining quality dimensions borrow illustrative
  // values from the closest mock model. Falls back to the full mock set when no
  // live rows are present, so the surface never crashes or shows fake "Live".
  const perModel = useMemo<ModelMetrics[]>(() => {
    const liveRows = liveMetrics?.live ? liveMetrics.by_model : [];
    if (liveRows.length === 0) {
      return MODEL_METRICS.map(m => ({ ...m, isLive: false }));
    }
    return liveRows.map((row, ri) => {
      const mock = matchMockModel(row.model_id) ?? MODEL_METRICS[ri % MODEL_METRICS.length];
      return {
        modelId: row.model_id,
        modelName: prettyModelName(row.model_id) || mock.modelName,
        metrics: {
          // null when no error series was measured, and this is the line that crashed
          // the entire Operations tab with "Cannot read properties of null (reading
          // 'toFixed')" once the backend stopped fabricating a 0.00%. `?? 0` would be
          // worse than the crash: 0% is the most flattering value an error rate can
          // take, so it would publish a perfect error rate for every model in an account
          // where InvocationClientErrors does not exist as a metric at all.
          errorRate: row.error_rate_pct === null ? null : +row.error_rate_pct.toFixed(2),
          latencyP99: +(row.avg_latency_ms / 1000).toFixed(2),
          guardrailIntervention: mock.metrics.guardrailIntervention,
          safetyScore: mock.metrics.safetyScore,
          hallucinationRate: mock.metrics.hallucinationRate,
          driftScore: mock.metrics.driftScore,
        },
        trend: mock.trend,
        isLive: true,
        liveKeys: LIVE_METRIC_KEYS,
        invocations: row.invocations,
      };
    });
  }, [liveMetrics]);

  // Live only when at least one row is CloudWatch-backed.
  const anyLive = perModel.some(m => m.isLive);
  const liveKeySet = anyLive ? new Set<MetricKey>(LIVE_METRIC_KEYS) : new Set<MetricKey>();

  // Aggregate fleet metrics across the (possibly live) per-model rows.
  const { fleetMetrics, latencyCoverage } = useMemo(() => {
    const totals: Record<MetricKey, number[]> = {
      errorRate: [],
      guardrailIntervention: [],
      safetyScore: [],
      hallucinationRate: [],
      latencyP99: [],
      driftScore: [],
    };

    perModel.forEach(m => {
      (Object.keys(totals) as MetricKey[]).forEach(key => {
        // An unmeasured metric contributes nothing to the distribution. Pushing a 0
        // would pull every summary statistic toward zero in proportion to how blind we
        // are — i.e. the less we measure, the better the fleet looks.
        const v = m.metrics[key];
        if (v !== null) totals[key].push(v);
      });
    });

    const avg = (arr: number[]) => (arr.length ? +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2) : 0);
    const result = Object.fromEntries(
      (Object.keys(totals) as MetricKey[]).map(key => [key, avg(totals[key])])
    ) as FleetMetrics;

    /*
     * THE EMPTY DISTRIBUTION IS NOT A ZERO, and `avg([])` returning 0 is where this
     * surface published its most flattering possible number.
     *
     * Found 2026-11-12 by driving `/govern/models/operate` in a browser. The loop above is
     * already careful — it excludes a null metric from the distribution, with a comment
     * saying that pushing 0 would make the fleet look better the blinder we are. But when
     * EVERY row is null the distribution is empty, and `avg` then returned 0 anyway,
     * reintroducing by fallback exactly what the filter existed to prevent.
     *
     * That is the live state, not a hypothetical: `GET /govern/models/runtime-metrics?days=7`
     * returns `live: true` with `error_rate_pct` null on 10 of 10 `by_model` rows and
     * `fleet_error_rate_pct: null`, and its note reads "Error rate NOT MEASURED: 0 of 22
     * InvocationClientErrors/InvocationServerErrors reads returned a datapoint, so
     * AWS/Bedrock publishes no error series for these models. Reported as null, NOT as 0% -
     * a 0% error rate is the most flattering reading." So the backend refused to send the
     * zero, in the payload, in words — and this `: 0` manufactured it one layer up. The
     * tile then rendered `0%` in emerald, badged CloudWatch, against `Target: <0.5%`:
     * a fabricated value, a health verdict derived from it, and live provenance on both.
     *
     * WHY ONLY errorRate GAINS A NULL. The per-model type at the top of this file already
     * makes exactly this distinction, and its comment records that widening the whole
     * Record to `number | null` was tried and "cascaded to twelve unrelated call sites,
     * which is churn without honesty: it would force null checks on five values that can
     * never be null". `FleetMetrics` therefore mirrors that shape rather than inventing a
     * new one — the five mock-sourced metrics are always populated, so a pooled value for
     * them is always defined.
     *
     * WHY `totals.errorRate.length` IS THE RIGHT TEST and `errorMeasuredInv` is not. A
     * length of 0 means no row carried a measured rate at all, which is the live-and-blind
     * case. `errorMeasuredInv === 0` ALSO holds on the pure-mock path (no invocation
     * denominator exists there) and on a live fleet whose measured models have no traffic —
     * and on the mock path the arithmetic mean above is a real, badged, illustrative value
     * that must keep rendering. Testing invocations instead would have blanked the mock
     * path, which is a different lie.
     */
    result.errorRate = totals.errorRate.length === 0 ? null : result.errorRate;

    // Error Rate is a pooled rate, so recompute it invocation-weighted as
    // Σ(rate_i × invocations_i) / Σ(invocations_i) = Σerrors / Σinvocations — never an
    // unweighted mean of per-model rates, which ignores each model's differing traffic.
    // Invocation counts are present on live CloudWatch rows; when absent (pure mock, no
    // denominator to pool by) fall back to the arithmetic mean above.
    // Every row with invocations > 0 carries a genuinely measured error_rate_pct (the
    // backend only emits 0.0 there when invocations are 0), so this numerator and
    // denominator already range over the same set of models.
    // TWO denominators, deliberately, because they answer different questions. The
    // latency coverage disclosure below needs ALL invocations; the error rate needs only
    // the invocations whose error rate was actually MEASURED. Dividing measured errors
    // by total traffic would understate the rate by exactly the fraction of traffic we
    // cannot see — the more blind we are, the healthier the fleet would look.
    const totalInvocations = perModel.reduce((a, m) => a + (m.invocations ?? 0), 0);
    const errorMeasuredInv = perModel.reduce(
      (a, m) => a + (m.metrics.errorRate === null ? 0 : (m.invocations ?? 0)), 0);
    if (errorMeasuredInv > 0) {
      const weightedErrors = perModel.reduce(
        (a, m) => a + (m.metrics.errorRate === null ? 0 : m.metrics.errorRate * (m.invocations ?? 0)), 0);
      result.errorRate = +(weightedErrors / errorMeasuredInv).toFixed(2);
    }

    // Latency is invocation-weighted too, but it must NOT share the error-rate
    // denominator. The backend emits avg_latency_ms = 0.0 for a model that has traffic
    // yet published no latency datapoint (govern_models.py `_merge_runtime_metrics`:
    // `lat = round(lat_weighted / lat_inv, 1) if lat_inv > 0 else 0.0`). Weighting those
    // rows over `totalInvocations` contributed 0 to the numerator while still counting
    // their invocations in the denominator, so a high-traffic model with no latency
    // telemetry dragged the fleet mean toward zero. It failed silently: the result was
    // still a plausible number of seconds, no per-model row looked wrong, and the only
    // visible symptom was disagreeing with the "Avg latency (fleet)" tile above — which
    // renders the backend's own correctly-weighted figure. Restricting both sums to the
    // latency-reporting rows reproduces the backend's fleet_lat_weighted / fleet_lat_inv.
    const latencyRows = perModel.filter(m => (m.invocations ?? 0) > 0 && m.metrics.latencyP99 > 0);
    const latencyInvocations = latencyRows.reduce((a, m) => a + (m.invocations ?? 0), 0);
    if (latencyInvocations > 0) {
      const weightedLatency = latencyRows.reduce((a, m) => a + m.metrics.latencyP99 * (m.invocations ?? 0), 0);
      result.latencyP99 = +(weightedLatency / latencyInvocations).toFixed(2);
    }

    // Coverage travels with the pooled latency so the KPI can disclose "N of M
    // reported" rather than imply the whole fleet was measured. null on the mock path,
    // where there is no invocation denominator and nothing was measured at all.
    const coverage = totalInvocations > 0
      ? {
          reported: latencyRows.length,
          total: perModel.filter(m => (m.invocations ?? 0) > 0).length,
        }
      : null;

    return { fleetMetrics: result, latencyCoverage: coverage };
  }, [perModel]);

  // Count statuses across the per-model rows.
  const statusCounts = useMemo(() => {
    const counts: Record<Status, number> = { green: 0, amber: 0, red: 0 };
    perModel.forEach(m => {
      (Object.keys(QUALITY_THRESHOLDS) as MetricKey[]).forEach(key => {
        // Unmeasured is not counted in ANY status bucket. Counting it as green would
        // inflate the healthy tally; counting it as red would invent findings. The
        // bucket totals therefore sum to the MEASURED population, not to every cell.
        const v = m.metrics[key];
        if (v === null) return;
        const status = getStatus(v, QUALITY_THRESHOLDS[key]);
        counts[status]++;
      });
    });
    return counts;
  }, [perModel]);

  // Best / Worst model for the expanded metric. The direction comes from that metric's
  // own `invert` flag rather than being hardcoded: safetyScore is invert:true (HIGHER is
  // better — green at >= 98%), every other metric in QUALITY_THRESHOLDS is invert:false
  // (lower is better). The panel used to take Math.min for "Best" and Math.max for
  // "Worst" unconditionally, so on safetyScore it published the fleet's LOWEST safety
  // score as the best model and the highest as the worst. It failed silently because
  // both figures were real per-model values in the right units — only the labels were
  // backwards, and the same getStatus() colour logic elsewhere on the page (which does
  // consult `invert`) disagreed with it. Reading the flag keeps every metric the panel
  // can display correct, including any inverted one added later.
  const expandedExtremes = useMemo(() => {
    if (!expandedMetric || perModel.length === 0) return null;
    // Rank only models whose value for THIS metric was measured. An unmeasured model
    // sorted as 0 would take the "lowest" slot and be presented as the best performer
    // on a number nobody read.
    const ranked = [...perModel]
      .filter(m => m.metrics[expandedMetric] !== null)
      .sort((a, b) => a.metrics[expandedMetric]! - b.metrics[expandedMetric]!);
    if (ranked.length === 0) return null;
    const lowest = ranked[0];
    const highest = ranked[ranked.length - 1];
    return QUALITY_THRESHOLDS[expandedMetric].invert
      ? { best: highest, worst: lowest }
      : { best: lowest, worst: highest };
  }, [expandedMetric, perModel]);

  const selectedModelData = selectedModel
    ? perModel.find(m => m.modelId === selectedModel)
    : null;

  // Slice the 90-day history to the selected window and label days as "-Nd".
  const windowedTrend = selectedModelData
    ? selectedModelData.trend.slice(-trendWindow).map((t, i, arr) => ({
        ...t,
        label: i === arr.length - 1 ? 'today' : `-${arr.length - 1 - i}d`,
      }))
    : [];

  return (
    <div className="space-y-6">
      {/* Live CloudWatch runtime strip — the real AWS/Bedrock signals (invocations,
          latency, errors, tokens). The quality KPIs below (safety, hallucination,
          drift) have no CloudWatch source and stay illustrative. */}
      <div className="rounded-2xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/50 via-white to-white p-4 shadow-sm">
        <LiveHeader
          live={metricsLive}
          label="Live runtime · CloudWatch AWS/Bedrock"
          caption={`real invocations, latency & errors · trailing ${liveMetrics?.window_days ?? 7}d`}
          autoRefresh
        />
        {/* ── THREE OF THESE FOUR TILES TESTED `liveMetrics ?`, WHICH IS ARRIVAL. 2026-11-20
            The error-rate tile (third) was already correct and carries two comments saying
            why; its three neighbours were not, and the badge on the first one was gated on
            `metricsLive` while the number beside it was not. Measured by reading
            `govern_models_service.py`: `:439` returns `by_agent`-equivalent
            `by_model=[], live=False, source="no-data"` and `:663` the same with
            `source="unavailable-fallback"`, both leaving `total_invocations` and
            `avg_latency_ms` at their 0 / 0.0 defaults. So a failed CloudWatch read
            published "Invocations 0 · Avg latency 0.0s · 0 Models emitting metrics" with no
            badge anywhere near them — a confident idle fleet.
            NOTE THE TWO ARMS ARE DIFFERENT FACTS: `no-data` means ListMetrics answered and
            no ModelId dimension emits at all; `unavailable-fallback` means it did not
            answer. Both are `live: false` and neither entitles a number. */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
            <div className="flex items-center gap-1.5">
              <div className={`text-2xl font-bold tabular-nums ${metricsLive ? 'text-indigo-600' : 'text-slate-400'}`}>{runtimeMeasured ? runtimeMeasured.total_invocations.toLocaleString() : NOT_MEASURED}</div>
              {metricsLive && <LiveDataBadge />}
            </div>
            <div className="text-xs text-slate-500">Invocations</div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
            <div className={`text-2xl font-bold tabular-nums ${metricsLive ? 'text-slate-900' : 'text-slate-400'}`}>{runtimeMeasured ? `${(runtimeMeasured.avg_latency_ms / 1000).toFixed(1)}s` : NOT_MEASURED}</div>
            <div className="text-xs text-slate-500">Avg latency (fleet)</div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
            {/* Slate when CloudWatch did not answer. The `?? 0` fell to the emerald arm, so
                the em dash rendered GREEN — the same defect LiveModelInventory records as
                "a green 0% here would be an all-clear nobody observed". A measured 0 is
                still emerald. */}
            {/* `fleet_error_rate_pct` is null when no error series was measured in any
                region. It must NOT render emerald: green on an unmeasured error rate
                asserts a clean fleet, which is the reassuring direction of the lie. */}
            <div className={`text-2xl font-bold tabular-nums ${liveMetrics?.fleet_error_rate_pct == null ? 'text-slate-400' : liveMetrics.fleet_error_rate_pct > 2 ? 'text-rose-600' : 'text-emerald-600'}`}>{liveMetrics?.fleet_error_rate_pct == null ? '—' : `${liveMetrics.fleet_error_rate_pct}%`}</div>
            <div className="text-xs text-slate-500">Error rate (fleet)</div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
            {/* AN ARRAY LENGTH, so no null check could ever have caught it: `by_model` is
                `[]` on both degrade arms and `.length` is a well-typed 0. "0 models
                emitting metrics" is a statement about the estate; an unread ListMetrics is
                not. */}
            <div className={`text-2xl font-bold tabular-nums ${metricsLive ? 'text-slate-900' : 'text-slate-400'}`}>{runtimeMeasured ? runtimeMeasured.by_model.length : NOT_MEASURED}</div>
            <div className="text-xs text-slate-500">Models emitting metrics</div>
          </div>
        </div>
        {!metricsLive && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600 leading-snug">
            <span className="font-medium">CloudWatch AWS/Bedrock runtime metrics were not measured.</span>{' '}
            {liveMetrics?.note
              ?? 'The read did not answer, so the fleet’s invocations, latency and emitting-model count are unknown rather than zero.'}
          </div>
        )}
        {runtimeMeasured && runtimeMeasured.by_model.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5 px-1">
            {runtimeMeasured.by_model.slice(0, 8).map(m => (
              <span key={m.model_id} className="text-[10px] px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-600">
                {m.model_id.replace(/^[a-z]+\./, '')} · {m.invocations.toLocaleString()} inv · {(m.avg_latency_ms / 1000).toFixed(1)}s
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Live SageMaker Model Monitor data-quality drift — baseline vs analyzed
          capture (real S3 output). Sits alongside the live CloudWatch strip; the
          quality KPIs below stay illustrative. */}
      <DataQualityDriftPanel />

      {/* Fleet Health Summary */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
        <div className="flex items-center justify-between mb-4">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Fleet Quality Monitor</h3>
              {anyLive && <LiveDataBadge source="CloudWatch" detail="Error rate & latency from AWS/Bedrock metrics" />}
              <MockDataBadge integration={`Safety, hallucination & drift: ${NO_PER_MODEL_QUALITY_REASON}`} />
            </div>
            {/* Was a paragraph restating the two badges beside the heading. The only thing
                it added over them is the model COUNT, so the count stays on screen and the
                full sentence is on the hover. */}
            <div
              className="text-xs text-slate-500 mt-0.5 w-fit cursor-help underline decoration-dotted decoration-slate-300"
              title={anyLive
                ? `Error rate & latency live from CloudWatch across ${perModel.length} models · safety/hallucination/drift illustrative`
                : `Illustrative quality metrics across ${perModel.length} models`}
            >
              {perModel.length} models · {anyLive ? 'error rate & latency measured' : 'illustrative'}
            </div>
          </div>
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2 text-xs">
              <span className="flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                {statusCounts.green} OK
              </span>
              <span className="flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-amber-500" />
                {statusCounts.amber} Warn
              </span>
              <span className="flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-rose-500" />
                {statusCounts.red} Crit
              </span>
            </div>
            <button
              onClick={() => setShowIntervention(!showIntervention)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                showIntervention
                  ? 'bg-rose-600 text-white'
                  : 'bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100'
              }`}
            >
              {showIntervention ? 'Close' : 'Interventions'}
            </button>
          </div>
        </div>

        {/* KPI Grid */}
        <div className="grid grid-cols-6 gap-3">
          {(Object.keys(QUALITY_THRESHOLDS) as MetricKey[]).map(key => {
            const threshold = QUALITY_THRESHOLDS[key];
            const value = fleetMetrics[key];
            const isExpanded = expandedMetric === key;

            /*
             * THE UNMEASURED TILE. `value` is null only when no per-model row carried this
             * metric, which today is the live error rate: AWS/Bedrock publishes no error
             * series for these models, so there is no rate to pool.
             *
             * It renders the words and no digit, in slate, with no status colour and no
             * CloudWatch tag — because all three of those were being asserted off a
             * fabricated 0. The target line is dropped too: a target is only meaningful
             * beside a measurement, and "Target: <0.5%" next to a blank reads as a miss.
             */
            if (value === null) {
              return (
                <button
                  key={key}
                  onClick={() => setExpandedMetric(isExpanded ? null : key)}
                  className={`p-3 rounded-lg border text-left transition-all bg-slate-50 border-slate-200 ${
                    isExpanded ? 'ring-2 ring-blue-500' : 'hover:shadow-md'
                  }`}
                  style={{ borderLeftWidth: '3px', borderLeftColor: '#cbd5e1' }}
                  title={'Not measured. AWS/Bedrock published no datapoint for this metric '
                    + 'over the window, so no fleet rate exists. This is an absence of data, '
                    + 'not a measurement of zero — a 0% here would be the most flattering '
                    + 'available reading.'}
                >
                  <Icon name={threshold.icon} className="w-5 h-5 mb-1 text-slate-400" />
                  <div className="text-sm font-semibold italic text-slate-400 py-1">
                    not measured
                  </div>
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide mt-1">
                    {threshold.label}
                  </div>
                  <div className="text-[8px] mt-0.5 font-medium uppercase tracking-wide text-slate-400">
                    No datapoint
                  </div>
                </button>
              );
            }

            const status = getStatus(value, threshold);

            return (
              <button
                key={key}
                onClick={() => setExpandedMetric(isExpanded ? null : key)}
                className={`p-3 rounded-lg border text-left transition-all ${
                  isExpanded
                    ? 'ring-2 ring-blue-500 ' + STATUS_BG[status]
                    : STATUS_BG[status] + ' hover:shadow-md'
                }`}
                style={{ borderLeftWidth: '3px', borderLeftColor: STATUS_COLORS[status] }}
              >
                <Icon name={threshold.icon} className="w-5 h-5 mb-1" />
                <div
                  className="text-xl font-bold tabular-nums"
                  style={{ color: STATUS_COLORS[status] }}
                >
                  {value}{threshold.unit}
                </div>
                <div className="text-[10px] text-slate-500 uppercase tracking-wide mt-1">
                  {threshold.label}
                </div>
                <div className="text-[9px] text-slate-400 mt-0.5">
                  Target: {threshold.invert ? '>' : '<'}{threshold.green}{threshold.unit}
                </div>
                <div className={`text-[8px] mt-0.5 font-medium uppercase tracking-wide ${liveKeySet.has(key) ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {liveKeySet.has(key) ? 'CloudWatch' : 'Illustrative'}
                </div>
                {/* Partial-coverage disclosure, in the module's "N of M reported" idiom:
                    a latency pooled over a subset of the fleet must say so instead of
                    reading as a fleet-wide measurement. */}
                {key === 'latencyP99' && latencyCoverage && latencyCoverage.reported < latencyCoverage.total && (
                  <div
                    className="text-[8px] mt-0.5 text-slate-500 tabular-nums"
                    title="Invocation-weighted across the models that published a CloudWatch latency datapoint. Models with traffic but no latency telemetry are excluded from both the numerator and the denominator."
                  >
                    {latencyCoverage.reported} of {latencyCoverage.total} reported
                  </div>
                )}
              </button>
            );
          })}
        </div>

        {/* Expanded Metric Detail */}
        {expandedMetric && (
          <div className="mt-4 p-4 bg-slate-50 rounded-lg border border-slate-200">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Icon name={QUALITY_THRESHOLDS[expandedMetric].icon} className="w-5 h-5" />
                <span className="text-sm font-semibold text-slate-900">
                  {QUALITY_THRESHOLDS[expandedMetric].label} — Fleet Detail
                </span>
              </div>
              <button
                onClick={() => setExpandedMetric(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <Icon name="x-mark" className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-4 mb-4">
              <div className="p-3 bg-white rounded-lg border border-slate-200">
                <div className="text-[10px] text-slate-500 uppercase">Fleet Average</div>
                {/*
                  The second of the two call sites that `FleetMetrics` forces to narrow.
                  Rendering a null here produced the string "%" with no number in front of
                  it — a blank that reads as a rendering bug rather than as an absence, so
                  it says which it is.
                */}
                {fleetMetrics[expandedMetric] === null ? (
                  <div
                    className="text-base font-semibold italic text-slate-400"
                    title="No per-model row carried a measured value for this metric, so there is no fleet average to report."
                  >
                    not measured
                  </div>
                ) : (
                  <div className="text-xl font-bold text-slate-900">
                    {fleetMetrics[expandedMetric]}{QUALITY_THRESHOLDS[expandedMetric].unit}
                  </div>
                )}
              </div>
              {/* "Best" is the metric's favourable extreme, which is the MAXIMUM for an
                  inverted metric (safety) and the minimum otherwise. The labels stay
                  fixed; only which model each one reads is direction-aware. */}
              <div className="p-3 bg-white rounded-lg border border-slate-200">
                <div className="text-[10px] text-slate-500 uppercase">Best Model</div>
                <div className="text-xl font-bold text-emerald-600" title={expandedExtremes?.best.modelName}>
                  {expandedExtremes
                    ? `${expandedExtremes.best.metrics[expandedMetric]}${QUALITY_THRESHOLDS[expandedMetric].unit}`
                    : '—'}
                </div>
              </div>
              <div className="p-3 bg-white rounded-lg border border-slate-200">
                <div className="text-[10px] text-slate-500 uppercase">Worst Model</div>
                <div className="text-xl font-bold text-rose-600" title={expandedExtremes?.worst.modelName}>
                  {expandedExtremes
                    ? `${expandedExtremes.worst.metrics[expandedMetric]}${QUALITY_THRESHOLDS[expandedMetric].unit}`
                    : '—'}
                </div>
              </div>
            </div>

            <div className="text-[10px] text-slate-500">
              Source: {liveKeySet.has(expandedMetric) ? 'Live CloudWatch AWS/Bedrock' : 'Illustrative — wire CloudWatch/SageMaker Model Monitor for live drift/quality'} ·
              Threshold: {QUALITY_THRESHOLDS[expandedMetric].invert ? '>' : '<'}{QUALITY_THRESHOLDS[expandedMetric].green}{QUALITY_THRESHOLDS[expandedMetric].unit} (green),
              {QUALITY_THRESHOLDS[expandedMetric].invert ? '>' : '<'}{QUALITY_THRESHOLDS[expandedMetric].amber}{QUALITY_THRESHOLDS[expandedMetric].unit} (amber)
              {expandedMetric === 'latencyP99' && latencyCoverage && (
                <> · Invocation-weighted, {latencyCoverage.reported} of {latencyCoverage.total} models reported latency telemetry</>
              )}
              {expandedMetric === 'errorRate' && <> · Invocation-weighted pooled rate</>}
            </div>
          </div>
        )}
      </div>

      {/* Intervention Panel */}
      {showIntervention && (
        <div className="bg-rose-50/50 backdrop-blur-sm rounded-xl border border-rose-200 p-5 shadow-sm">
          <h3 className="text-sm font-semibold text-rose-900 mb-1">Emergency Interventions</h3>
          {/* The panel states its own scope BEFORE the cards. Without this line a reader
              reasonably assumes a panel headed "Emergency Interventions" intervenes. */}
          <p className="text-[11px] text-rose-800/80 mb-4 max-w-3xl">
            This panel performs nothing. Each card describes an intervention and links to the
            control that carries it out, where one exists — a link may preselect a control, it
            may never apply one. The AWS call each control reaches is named on the card.
          </p>
          <div className="grid grid-cols-3 gap-4">
            {INTERVENTIONS.map(intervention => (
              <div
                key={intervention.id}
                className="p-4 bg-white rounded-xl border border-rose-200 hover:shadow-md transition-shadow"
              >
                <div className="flex items-center gap-2 mb-2">
                  <Icon name={intervention.icon} className="w-5 h-5" />
                  <span className="text-sm font-semibold text-slate-900">{intervention.label}</span>
                </div>
                <div className="text-xs text-slate-600 mb-3">{intervention.description}</div>
                <div className="text-[10px] text-slate-500 mb-3">
                  <span className="font-medium">Impact:</span> {intervention.impact}
                </div>
                <div className="text-[10px] text-slate-500 mb-3">
                  <span className="font-medium">
                    {intervention.control.kind === 'control' ? 'Reaches:' : 'No control:'}
                  </span>{' '}
                  {intervention.control.kind === 'control'
                    ? intervention.control.reaches
                    : intervention.control.why}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                    intervention.severity === 'Critical' ? 'bg-rose-100 text-rose-700' :
                    intervention.severity === 'High' ? 'bg-amber-100 text-amber-700' :
                    'bg-blue-100 text-blue-700'
                  }`}>
                    {intervention.severity}
                  </span>
                  {intervention.control.kind === 'control' ? (
                    // A LINK, not a button. The distinction is the whole correction: this
                    // navigates to a gated control and cannot itself write anything.
                    <Link
                      to={intervention.control.to}
                      className="px-3 py-1.5 text-xs font-medium bg-white text-rose-700 border border-rose-300 rounded-lg hover:bg-rose-50 transition-colors whitespace-nowrap"
                      title={`Opens the control that performs this. It reaches ${intervention.control.reaches}. Opening it applies nothing.`}
                    >
                      {intervention.control.cta} &rarr;
                    </Link>
                  ) : (
                    <span
                      className="px-3 py-1.5 text-xs font-medium text-slate-500 border border-slate-200 rounded-lg bg-slate-50 whitespace-nowrap"
                      title={intervention.control.why}
                    >
                      Not available
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Per-Model Metrics */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-slate-900">Per-Model Quality</h3>
            {anyLive && <LiveDataBadge source="CloudWatch" detail="Invocations, error rate & latency from AWS/Bedrock metrics" />}
            <MockDataBadge integration={`Guardrail, safety, hallucination & drift: ${NO_PER_MODEL_QUALITY_REASON}`} />
          </div>
          <div className="flex items-center gap-3">
            {/* A CLICKABLE cross-reference, not only a clause inside a tooltip. The
                per-model eval-score drift is measured and rendered on its own sub-tab; a
                reader who came here looking for per-model drift needs to be able to GET
                there, and a `title=` does not take anyone anywhere. `?tab=evaluate&sub=drift`
                resolves through the module's own alias map, which `test_model_tab_ia`
                already pins, so a renamed tab breaks this visibly. */}
            <Link
              to="/govern/models?tab=evaluate&sub=drift"
              className="text-xs text-blue-600 hover:text-blue-700 font-medium whitespace-nowrap"
              title="Per-model EVAL-SCORE drift (the delta between two evaluation jobs' mean scores) is measured and rendered there. It is a different quantity from this table's data-quality drift percentage, which has no per-model source."
            >
              Per-model eval drift &rarr;
            </Link>
            <span className="text-xs text-slate-400">Click row for trend details</span>
          </div>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th scope="col" className="text-left py-2.5 px-5 font-medium">Model</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Invocations</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Error %</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Guardrail %</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Safety</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Hallucination %</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Avg Latency</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Drift %</th>
              <th scope="col" className="text-center py-2.5 px-5 font-medium">Status</th>
            </tr>
          </thead>
          <tbody>
            {perModel.map(m => {
              const worstStatus = (Object.keys(QUALITY_THRESHOLDS) as MetricKey[]).reduce<Status>(
                (worst, key) => {
                  // An unmeasured metric cannot make a row's worst status better OR
                  // worse — it is simply not evidence either way, so skip it.
                  const v = m.metrics[key];
                  if (v === null) return worst;
                  const s = getStatus(v, QUALITY_THRESHOLDS[key]);
                  if (s === 'red') return 'red';
                  if (s === 'amber' && worst !== 'red') return 'amber';
                  return worst;
                },
                'green'
              );

              return (
                <tr
                  key={m.modelId}
                  {...rowButtonProps(
                    () => setSelectedModel(selectedModel === m.modelId ? null : m.modelId),
                    `${selectedModel === m.modelId ? 'Hide' : 'Show'} trend details for ${m.modelName}`,
                  )}
                  aria-expanded={selectedModel === m.modelId}
                  className={`border-t border-slate-100 hover:bg-slate-50/60 cursor-pointer transition-colors focus:outline-none focus:bg-blue-50/50 ${
                    selectedModel === m.modelId ? 'bg-blue-50/50' : ''
                  }`}
                >
                  <td className="py-2.5 px-5 font-medium text-slate-900">
                    <span className="flex items-center gap-1.5">
                      {m.isLive && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" title="Live CloudWatch signals" />}
                      {m.modelName}
                    </span>
                  </td>
                  <td className="py-2.5 px-3 text-center tabular-nums text-slate-700">
                    {m.invocations != null ? m.invocations.toLocaleString() : <span className="text-slate-300">—</span>}
                  </td>
                  {(Object.keys(QUALITY_THRESHOLDS) as MetricKey[]).map(key => {
                    const value = m.metrics[key];
                    const cellLive = m.liveKeys?.includes(key) ?? false;
                    // An unmeasured cell gets neutral grey and the words, never a
                    // status colour. Rendering it green would be the flattering lie and
                    // rendering `null%` is what this cell did before the type was fixed.
                    if (value === null) {
                      return (
                        <td key={key} className="py-2.5 px-3 text-center">
                          <span
                            className="text-[11px] italic text-slate-400"
                            title="Not measured — no series for this metric in the window, so the value is unknown rather than zero."
                          >
                            not measured
                          </span>
                        </td>
                      );
                    }
                    const status = getStatus(value, QUALITY_THRESHOLDS[key]);
                    return (
                      <td key={key} className="py-2.5 px-3 text-center">
                        <span
                          className="font-semibold tabular-nums"
                          style={{ color: STATUS_COLORS[status] }}
                          title={cellLive ? 'Live CloudWatch AWS/Bedrock' : 'Illustrative'}
                        >
                          {value}{QUALITY_THRESHOLDS[key].unit}
                        </span>
                      </td>
                    );
                  })}
                  <td className="py-2.5 px-5 text-center">
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                      worstStatus === 'green' ? 'bg-emerald-100 text-emerald-700' :
                      worstStatus === 'amber' ? 'bg-amber-100 text-amber-700' :
                      'bg-rose-100 text-rose-700'
                    }`}>
                      {worstStatus === 'green' ? 'Healthy' : worstStatus === 'amber' ? 'Warning' : 'Critical'}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Selected Model Trend */}
      {selectedModelData && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center flex-wrap gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                {selectedModelData.modelName} — {trendWindow}-day quality trend
              </h3>
              {/* "Illustrative" is the visible word and the method is on the hover, which is
                  this module's convention for a disclosure that would otherwise be body
                  copy. The badge beside it is the existing one and is still true. */}
              <span
                className="text-[9px] font-semibold uppercase tracking-wide text-amber-600 cursor-help"
                title={'The three series below are generated from a fixed seed, not read from AWS. Measured 2026-11-12 by driving both candidate endpoints: /govern/models/runtime-metrics returns one scalar per field over a single trailing window (no by_day, trend or datapoints key) and /govern/sagemaker/model-monitor returns one analyzer run, last completed 2026-09-01. Neither is a per-day series, and error rate came back null on 10 of 10 rows, so a 7/30/90-day axis for error rate, hallucination or safety would have to be back-filled. On a live row the series is borrowed from the nearest demo model, so it is not this model\'s own history either. What WAS measured for this model is in the strip above.'}
              >
                Illustrative
              </span>
              {/* THE BADGE KEPT ITS PILL AND LOST A WRONG CAUSE. It read "Integration
                  needed: Model monitoring: CloudWatch/SageMaker Model Monitor", which was
                  the honest guess when it was written and is now measurably wrong in the
                  direction that costs someone a day: both of those ARE connected and
                  returning live data on this very surface, so the next reader would go
                  looking for a wire-up that is already there. What is missing is the
                  SHAPE of what they return, so that is what the badge now names. */}
              <MockDataBadge integration="a per-day series per model, which no connected source returns. CloudWatch AWS/Bedrock gives one value per trailing window and SageMaker Model Monitor one analyzer run. A THIRD source now has the right SHAPE and still cannot fill this chart: AVA/LLMQuality does return a per-day series (48 daily datapoints back to 2026-09-14, re-measured 2026-11-16), but all four of its metrics carry Dimensions: [] — it is one fleet aggregate with no ModelId breakdown, so it cannot be split per model. The error rate, hallucination and safety series below are therefore still seeded" />
            </div>
            <div className="flex items-center gap-2">
              <div className="flex gap-1 p-0.5 bg-slate-100 rounded-lg" role="group" aria-label="Trend window">
                {([7, 30, 90] as const).map(w => (
                  <button
                    key={w}
                    onClick={() => setTrendWindow(w)}
                    className={`px-2 py-1 rounded text-[11px] font-medium transition-all ${
                      trendWindow === w ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    {w}d
                  </button>
                ))}
              </div>
              <button
                onClick={() => setSelectedModel(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <Icon name="x-mark" className="w-4 h-4" />
              </button>
            </div>
          </div>
          {/* What CloudWatch DID measure for this model, above the illustrative charts, so
              the two are never read as one dataset. Takes the already-fetched response —
              no new request, and none on a trend-window click. */}
          <MeasuredModelStrip
            metrics={liveMetrics}
            modelId={selectedModelData.modelId}
            trendWindow={trendWindow}
            loading={liveLoading}
          />

          <div className="grid grid-cols-2 gap-6">
            <div>
              <div className="text-xs text-slate-500 mb-2">
                Error Rate & Hallucination <span className="text-amber-600">· illustrative</span>
              </div>
              <ResponsiveContainer width="100%" height={150}>
                <BarChart data={windowedTrend}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="label" tick={{ fill: '#94a3b8', fontSize: 10 }} interval="preserveStartEnd" minTickGap={24} />
                  <YAxis tick={{ fill: '#94a3b8', fontSize: 10 }} />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Bar dataKey="errorRate" name="Error %" fill="#ef4444" />
                  <Bar dataKey="hallucination" name="Hallucination %" fill="#f59e0b" />
                </BarChart>
              </ResponsiveContainer>
            </div>
            <div>
              <div className="text-xs text-slate-500 mb-2">
                Safety Score <span className="text-amber-600">· illustrative</span>
              </div>
              <ResponsiveContainer width="100%" height={150}>
                <LineChart data={windowedTrend}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="label" tick={{ fill: '#94a3b8', fontSize: 10 }} interval="preserveStartEnd" minTickGap={24} />
                  <YAxis domain={[90, 100]} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Line type="monotone" dataKey="safety" stroke="#10b981" strokeWidth={2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      )}

      {/* The toast was DELETED 2026-11-16 with the fake Execute buttons, not merely
          disconnected. Its only writer was the handler that claimed to perform an
          intervention; leaving the renderer in place would be an invitation to wire a
          second confirmation message to something that again does not act. Nothing on this
          surface writes, so nothing on it needs to confirm. */}
    </div>
  );
}

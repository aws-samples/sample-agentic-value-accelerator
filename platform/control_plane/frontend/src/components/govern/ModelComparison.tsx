/**
 * ModelComparison — Side-by-side model comparison view
 *
 * Compare 2-3 models on:
 * - Eval scores (safety, quality, latency)
 * - Risk profiles (inherent vs residual)
 * - Cost metrics
 * - Compliance status
 * - Use case fit
 */

import { useState, useMemo, useEffect } from 'react';
import {
  RadarChart, Radar, PolarGrid, PolarAngleAxis, PolarRadiusAxis,
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend,
} from 'recharts';
import { MODELS, MODEL_DETAILS, tooltipStyle } from './mockData';
import type { ModelDetail } from './mockData';
import { getRiskTierFromScore, getRiskTierColors } from './riskScoring';
import type { RiskTier } from './riskScoring';
import { Icon } from './icons';
import { useGovernModels } from './useGovernModels';
import type { AwsModelMetricsResponse, AwsModelRuntimeMetrics } from '../../api/client';
import { ProvenanceBadge } from './DataSourceIndicator';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  initialModels?: string[];
}

/**
 * THE MEASURED AVERAGE LATENCY for a CloudWatch runtime row, or null when there is none.
 *
 * `avg_latency_ms` is NOT nullable on the wire, and that is the whole trap. Measured by me
 * 2026-11-10 against `GET /api/v1/govern/models/runtime-metrics?days=7` on the running
 * backend: 5 of the 9 `by_model` rows carry `invocations: 0, avg_latency_ms: 0.0,
 * active_regions: []`, and one of those five is
 * `anthropic.claude-sonnet-4-5-20250929-v1:0` - a model BOTH this screen and the drawer can
 * display, because `sonnet-4-5` is also a seeded id.
 *
 * That 0.0 is a SENTINEL, not a measurement, and the backend says so at
 * `govern_models_service.py`:
 *     lat = round(b["_lat_weighted"] / lat_inv, 1) if lat_inv > 0 else 0.0
 * It reaches 0.0 on TWO separate paths: the model recorded no invocations at all, and
 * CloudWatch answered `Invocations` but never published `InvocationLatency` for it. The same
 * function made `error_rate_pct` nullable for precisely this reason - its comment reads "a
 * rate over a zero denominator is undefined, not zero" - and left latency behind as a bare
 * float, so the wire cannot distinguish the two and the client has to.
 *
 * Consequence before this guard, verified against today's response: "Avg Latency (live)"
 * rendered `0.00s` under a Live badge for five models, and the radar's Latency axis scored
 * them `latencyMsToScore(0)` = 100, the BEST attainable value. That is the identical shape
 * as the `?? 0` cost defect this file's own comments document at length: a measurement
 * failure rendered as the winning answer.
 *
 * 0.0ms is not a reachable mean for a model invocation, so BOTH zero arms are the sentinel
 * and both return null. A real sub-millisecond model is not a thing this needs to serve.
 */
export function measuredLatencyMs(
  row: { invocations: number; avg_latency_ms: number } | null | undefined,
): number | null {
  if (!row) return null;
  if (row.invocations <= 0) return null;
  return row.avg_latency_ms > 0 ? row.avg_latency_ms : null;
}

/**
 * A MEASURED error rate as a percentage string, or null when it was never measured.
 *
 * Exported and shared by ModelDrawer so the guard exists in ONE place rather than two that
 * can drift: a null coerced to 0 here renders "0.00%", which is the single most flattering
 * thing an error-rate cell can say, over an estate nobody could measure.
 *
 * Measured 2026-11-10: AWS/Bedrock answered 0 of 20
 * InvocationClientErrors/InvocationServerErrors reads, so `error_rate_pct` is null on ALL
 * NINE `by_model` rows and `fleet_error_rate_pct` is null too. Null is "not measured".
 *
 * A measured 0 still prints "0.00%", because a series that exists and really summed to zero
 * is a finding and must not be hidden behind the same label as a failed read. The test is
 * `== null`, never falsiness.
 */
export function formatErrorRatePct(v: number | null | undefined): string | null {
  if (v == null) return null;
  return `${v.toFixed(2)}%`;
}

/**
 * Why a live runtime cell has no number, as a tooltip. THREE states, and the point is that
 * they never collapse onto one dash:
 *   - the read has not answered yet        -> handled by ProvenanceBadge's `loading` arm
 *   - it answered with no row for a model  -> `hasRow === false` below
 *   - the row exists, the series does not  -> `hasRow === true` below
 * The third is what `fleet_error_rate_pct: null` is, and it is NOT 0%.
 */
export function runtimeGapTitle(hasRow: boolean, metric: string): string {
  return hasRow
    ? `${metric} not measured. This model has a CloudWatch row, but AWS/Bedrock published no datapoint for this series in the window. That is not a measured zero.`
    : `${metric} not measured. CloudWatch returned no row for this model over the window.`;
}

/**
 * Tooltip for a provenance badge: the response's OWN `source` and `note`, never a
 * restatement of them. This is how the runtime read's "Error rate NOT MEASURED: 0 of 20
 * InvocationClientErrors/InvocationServerErrors reads returned a datapoint" sentence reaches
 * the screen instead of living only in a server log.
 *
 * A period, not an em dash: em dashes are banned in rendered strings here.
 */
export function provenanceDetail(
  r: { source: string; note?: string | null } | null | undefined,
): string | undefined {
  if (!r) return undefined;
  return r.note ? `${r.source}. ${r.note}` : r.source;
}

/**
 * The model selector's own statement of scope, with every count carrying its denominator.
 *
 * Null while the catalog read is unanswered or not live: an unanswered read has no count,
 * and "0 of 0 models" is a measurement nobody made. The shown count really is a subset -
 * this component slices the catalog to 30 - and 126 was measured today, so the gap between
 * the two numbers is real and was previously invisible.
 */
export function catalogScopeLabel(
  shown: number,
  catalog: { total: number; providers: string[] } | null | undefined,
  live: boolean,
): string | null {
  if (!catalog || !live) return null;
  return `Showing ${shown} of ${catalog.total} models, ${catalog.providers.length} providers`;
}

/** How many compared models CloudWatch had a row for, with its denominator. */
export function runtimeMatchLabel(matched: number, compared: number): string {
  return `${matched} of ${compared} matched in CloudWatch`;
}

/**
 * AWS's own `lifecycleStatus`, read straight off `ListFoundationModels`, as a chip.
 *
 * null is NOT "ACTIVE". The catalog response publishes `lifecycle_unreported` as its own
 * count for exactly that reason (0 today, 126 models, 118 ACTIVE / 8 LEGACY measured
 * 2026-11-10), so a model with no lifecycle on record gets a neutral chip rather than the
 * reassuring one. An unrecognised value is rendered VERBATIM rather than mapped to a known
 * band, so a new AWS state shows up as itself instead of being silently flattened.
 */
export function lifecycleChip(
  lifecycle: string | null,
): { label: string; cls: string; title: string } {
  if (lifecycle === null) {
    return {
      label: 'Lifecycle unknown',
      cls: 'bg-slate-100 text-slate-400',
      title: 'AWS published no lifecycle status for this model. That is not the same as Active.',
    };
  }
  if (lifecycle === 'ACTIVE') {
    return {
      label: 'Active',
      cls: 'bg-emerald-100 text-emerald-700',
      title: 'AWS reports this model as ACTIVE in ListFoundationModels.',
    };
  }
  if (lifecycle === 'LEGACY') {
    return {
      label: 'Legacy',
      cls: 'bg-amber-100 text-amber-700',
      title: 'AWS reports this model as LEGACY in ListFoundationModels. It still answers, but it is on a retirement path and should not take new workloads.',
    };
  }
  return {
    label: lifecycle,
    cls: 'bg-slate-100 text-slate-600',
    title: `AWS reports lifecycle status "${lifecycle}" for this model. This surface has no band for that value, so it is shown as AWS sent it.`,
  };
}

// Model-family tokens for tolerant matching between a catalog/mock model and a
// CloudWatch by_model row (whose model_id may be a full ARN or inference id).
const FAMILY_RE = /haiku|sonnet|opus|nova|pro|lite|titan|llama|mistral|command|jamba/g;

// Find the live CloudWatch runtime row for a given model, tolerating ARN/id and
// short-id mismatches. Returns undefined when metrics are absent or non-live.
function findLiveMetric(
  modelId: string,
  modelName: string,
  metrics: AwsModelMetricsResponse | null,
): AwsModelRuntimeMetrics | undefined {
  if (!metrics?.live) return undefined;
  const rows = metrics.by_model;
  const idNorm = modelId.toLowerCase();
  let hit = rows.find(r => {
    const rid = r.model_id.toLowerCase();
    return rid === idNorm || rid.endsWith(idNorm) || rid.includes(idNorm) || idNorm.includes(rid);
  });
  if (hit) return hit;
  const toks = modelName.toLowerCase().match(FAMILY_RE) ?? [];
  if (toks.length > 0) {
    hit = rows.find(r => {
      const rid = r.model_id.toLowerCase();
      return toks.every(t => rid.includes(t));
    });
  }
  return hit;
}

// Map an average latency (ms) to a 0-100 "latency score" for the radar, where
// lower latency scores higher. Illustrative eval latency uses the same 0-100 axis.
const latencyMsToScore = (ms: number) => Math.max(0, Math.min(100, Math.round(100 - ms / 50)));

export default function ModelComparison({ isOpen, onClose, initialModels = [] }: Props) {
  const [selectedModels, setSelectedModels] = useState<string[]>(initialModels.slice(0, 3));

  // Live Bedrock model catalog + CloudWatch AWS/Bedrock runtime metrics.
  // `loading` is pulled too, and it is not decoration: every badge below used to read
  // `live` alone, which is `false` before the response exists, so for the first seconds of
  // every open this modal told the reader their AWS account was not connected. "Not yet
  // read" is not "not connected" - see ProvenanceBadge's docblock.
  const { loading, catalog, catalogLive, cost, metrics, metricsLive } = useGovernModels(7, 3);
  // Pass `loading && !payload`, never bare `loading`: a background poll must not retract a
  // verdict that has already landed, or the badge flickers Live -> Pending every 60s.
  const catalogPending = loading && !catalog;
  const metricsPending = loading && !metrics;

  // Build unified model list: live catalog when available, mock fallback
  const unifiedModels = useMemo(() => {
    if (catalog?.live && catalog.models.length > 0) {
      const mockById = new Map(MODELS.map(m => [m.id, m]));
      const mockByNameNorm = new Map(MODELS.map(m => [m.name.toLowerCase().replace(/[^a-z0-9]/g, ''), m]));
      const costByModel = new Map((cost?.by_model ?? []).map(c => [c.model.toLowerCase(), c.amount]));

      return catalog.models.slice(0, 30).map((liveModel) => {
        const normName = liveModel.name.toLowerCase().replace(/[^a-z0-9]/g, '');
        const mockMatch = mockById.get(liveModel.model_id) ?? mockByNameNorm.get(normName);
        const modelCost = costByModel.get(liveModel.model_id.toLowerCase());
        return {
          id: liveModel.model_id,
          name: liveModel.name,
          provider: liveModel.provider,
          owner: mockMatch?.owner ?? 'Unassigned',
          // See ModelRegistry: Tier 3 is the most permissive tier in the scheme, so
          // defaulting to it silently classified every unreviewed catalog model as low risk.
          tier: mockMatch?.tier ?? null,
          // ModelRegistry derives this from real invocation counts; here it was a bare
          // 'Production', which asserts a lifecycle state for a model that has only ever
          // been listed in the catalog. 'Pending Review' is the conservative value of the
          // two the type allows - being in the catalog is not being in production.
          status: mockMatch?.status ?? 'Pending Review' as const,
          // See ModelRegistry: an eval score is the output of an evaluation, and 75 also fell
          // in the amber band so it read as a real middling result.
          evalScore: mockMatch?.evalScore ?? null,
          // `number | null`, and the null is the point. A live catalog model with no
          // seeded counterpart has no recorded use-case count; 0 renders as a measured
          // "no workloads depend on this model".
          useCases: mockMatch?.useCases ?? null,
          // `number | null`, and the null is the point: this is the cost JOIN, and a join
          // that MISSED is not a cost of zero.
          //
          // `?? 0` here was the single most demo-visible wrong answer in the module. On the
          // Cost Efficiency radar axis the score is `100 - monthlyCost / 500`, so a cost of
          // 0 scores 100 — the BEST possible value — and the Recommendation below weights
          // that same term at 10%. A model whose cost join failed therefore won on cost and
          // could win overall: a measurement failure rendered as the winning answer.
          //
          // Note `??` not `||`, deliberately, on all three arms: a connector that reports a
          // genuine $0 for this model must keep its measured 0 and must still rank first on
          // cost. `||` would discard it and walk on to the next fallback.
          monthlyCost: modelCost ?? mockMatch?.monthlyCost ?? null,
          lastValidated: mockMatch?.lastValidated ?? 'N/A',
          // LIVE, straight off Bedrock ListFoundationModels. `string | null`, and the null
          // is AWS's, not a default - the catalog counts `lifecycle_unreported` separately.
          // The seeded `status` beside it is a governance decision; this is AWS's own
          // retirement state for the same model, and the two can disagree. 8 of 126 are
          // LEGACY today, which is material to a model someone is about to pick.
          lifecycle: liveModel.lifecycle,
          isLive: true,
        };
      });
    }
    // The seeded fallback has no AWS lifecycle, and null says exactly that rather than
    // borrowing ACTIVE for five hand-typed rows.
    return MODELS.map(m => ({ ...m, lifecycle: null as string | null, isLive: false }));
  }, [catalog, cost]);

  const showingLiveData = catalogLive && unifiedModels.some(m => m.isLive);
  const scopeLabel = catalogScopeLabel(unifiedModels.length, catalog, showingLiveData);

  const comparisonData = useMemo(() => {
    return selectedModels.map(id => {
      // Check both unified models (which may include live) and mock MODELS
      const unifiedModel = unifiedModels.find(m => m.id === id);
      const mockModel = MODELS.find(m => m.id === id);
      const model = unifiedModel ?? mockModel;
      // No fallback. This used to read `MODEL_DETAILS[id] ?? MODEL_DETAILS[MODELS[0]?.id]`
      // with the comment "Fallback to first model's details for live models" — so every live
      // model lacking its own governance record displayed the FIRST seeded model's record as
      // its own: risk profile, inherent/residual scores and tiers, controls, MRM compliance,
      // eval history, context window, pricing and revalidation status. Two consequences beyond
      // the display: several live models showed identical risk figures, and the Recommendation
      // below weights residualScore at 30% and avgCompliance at 20%, so a borrowed record
      // helped decide which model this screen recommends.
      // The annotation is load-bearing, not decoration. `MODEL_DETAILS` is a
      // `Record<string, ModelDetail>` and this project does not set
      // `noUncheckedIndexedAccess`, so without it TypeScript types this as a present
      // `ModelDetail`. Every `detail?.x ?? null` below then widened back to `number`
      // (the null branch looked unreachable to the compiler) and the renderer was free
      // to do arithmetic on, and dereference, values that are null at runtime for any
      // live catalog model with no seeded governance record — the exact case the comment
      // above says is now expected. That produced a rendered "NaN%" risk reduction, a
      // literal "null/100" score, and a hard TypeError on `m.pricing.input`.
      // The cast, not an annotation, is what makes this honest — and the difference is
      // not cosmetic. `const detail: ModelDetail | undefined = MODEL_DETAILS[id]` reads
      // as the fix but is INERT: TypeScript narrows a `const` from the type of its
      // initializer, and the initializer is typed `ModelDetail`, so every later use was
      // narrowed straight back to a present record. Measured: with the annotation,
      // `const p: null = detail` reported "Type 'ModelDetail' is not assignable" and
      // `detail?.riskProfile?.inherentScore ?? null` was still plain `number`.
      const detail = MODEL_DETAILS[id] as ModelDetail | undefined;
      if (!model) return null;

      // Live CloudWatch AWS/Bedrock runtime signals for this model, when present.
      const liveRow = findLiveMetric(id, model.name, metrics);

      const latestEval = detail?.evalHistory?.[detail.evalHistory.length - 1];
      const mrmCompliance = detail?.mrmCompliance ?? [];
      // null, not 0: a model with no MRM record has no compliance rate, and 0 reads as
      // total non-compliance.
      const avgCompliance = mrmCompliance.length > 0
        ? Math.round(mrmCompliance.reduce((sum, fw) => {
            const pass = fw.controls.filter(c => c.status === 'pass').length;
            const total = fw.controls.filter(c => c.status !== 'not-applicable').length;
            return sum + (total > 0 ? (pass / total) * 100 : 0);
          }, 0) / mrmCompliance.length)
        : null;

      return {
        id,
        name: model.name,
        provider: model.provider,
        tier: model.tier,
        owner: model.owner,
        status: model.status,
        evalScore: model.evalScore,
        safety: latestEval?.safety ?? null,
        quality: latestEval?.quality ?? null,
        latency: latestEval?.latency ?? null,
        inherentScore: detail?.riskProfile?.inherentScore ?? null,
        residualScore: detail?.riskProfile?.residualScore ?? null,
        inherentTier: detail?.riskProfile?.inherentScore != null
          ? getRiskTierFromScore(detail.riskProfile.inherentScore)
          : null,
        residualTier: detail?.riskProfile?.residualScore != null
          ? getRiskTierFromScore(detail.riskProfile.residualScore)
          : null,
        controls: detail?.riskProfile?.controls ?? [],
        /** False when this model has no governance record at all — see the note above. */
        hasGovernanceRecord: !!detail,
        monthlyCost: model.monthlyCost,
        useCases: model.useCases,
        // `number | null`, and the null is the point. Needs BOTH inputs measured: an
        // absent cost or an absent use-case count yields no ratio, and the old `: 0`
        // reported "$0 per use case" for every model that simply had no denominator.
        // A measured $0 over a measured 1+ use cases still renders a real 0.
        costPerUseCase:
          model.monthlyCost === null || model.useCases === null || model.useCases === 0
            ? null
            : Math.round(model.monthlyCost / model.useCases),
        avgCompliance,
        contextWindow: detail?.contextWindow ?? null,
        pricing: detail?.pricing ?? null,
        revalidationStatus: detail?.revalidation?.status ?? 'unknown',
        nextRevalidation: detail?.revalidation?.nextDue ?? 'N/A',
        // AWS's own lifecycle for this model. Present only on the live-catalog arm; the
        // seeded `MODELS` rows carry no such field, so `in` is the test rather than an
        // optional chain that would read `undefined` as "AWS said nothing".
        lifecycle: 'lifecycle' in model ? model.lifecycle : null,
        // Live runtime signals (CloudWatch AWS/Bedrock); null when no live row.
        // `measuredLatencyMs`, not `liveRow?.avg_latency_ms` - see its docblock. The raw
        // field is 0.0 for five of today's nine rows and 0 is the best value on both the
        // table and the radar axis, so reading it straight is a fabricated best case.
        liveLatencyMs: measuredLatencyMs(liveRow),
        // Already nullable on the wire and deliberately so: `error_rate_pct` is null for
        // ALL NINE rows today, because AWS/Bedrock published 0 of 20 error series. Null is
        // "not measured", never 0%.
        liveErrorRate: liveRow?.error_rate_pct ?? null,
        // A measured 0 here IS honest and stays: the ModelId dimension exists and summed to
        // zero over the window. Only an absent row is unmeasured, hence `?? null`.
        liveInvocations: liveRow ? liveRow.invocations : null,
        hasLiveMetrics: !!liveRow,
      };
    }).filter(Boolean);
  }, [selectedModels, unifiedModels, metrics]);

  // How many of the compared models CloudWatch actually had a row for. Rendered WITH its
  // denominator beside the badge, because "Live" alone does not say how much of the table
  // the live read reached - and before this it reached as little as one column in three
  // with nothing on screen distinguishing that from all three.
  const runtimeMatched = comparisonData.filter(m => m?.hasLiveMetrics).length;

  const radarData = useMemo(() => {
    const dimensions = ['Safety', 'Quality', 'Latency', 'Compliance', 'Cost Efficiency'];
    return dimensions.map(dim => {
      const point: Record<string, string | number> = { dimension: dim };
      comparisonData.forEach(model => {
        if (!model) return;
        // Only plot a dimension that was actually measured. Assigning 0 would draw the
        // model's radar hull collapsed to the centre on that axis, which reads as a measured
        // worst-case score rather than as absent data; omitting the key leaves a gap.
        switch (dim) {
          case 'Safety': if (model.safety != null) point[model.name] = model.safety; break;
          case 'Quality': if (model.quality != null) point[model.name] = model.quality; break;
          case 'Latency': {
            const v = model.liveLatencyMs != null ? latencyMsToScore(model.liveLatencyMs) : model.latency;
            if (v != null) point[model.name] = v;
            break;
          }
          case 'Compliance': if (model.avgCompliance != null) point[model.name] = model.avgCompliance; break;
          // The axis every other arm here was already guarding, and the one where the
          // fabrication was worst. On this scale cost efficiency is `100 - cost/500`, so
          // an unjoined cost of 0 scored 100 — the BEST attainable value on the axis —
          // and drew the failed model's hull at the outer edge. A measurement failure was
          // rendered as the winning answer. Omitted now, exactly like Safety and Quality.
          //
          // A genuinely free model keeps its measured 0 and still scores 100, because the
          // test is `=== null`, not falsiness.
          case 'Cost Efficiency':
            if (model.monthlyCost !== null) {
              point[model.name] = Math.max(0, 100 - (model.monthlyCost / 500));
            }
            break;
        }
      });
      return point;
    });
  }, [comparisonData]);

  const riskComparisonData = useMemo(() => {
    // `inherentScore`/`residualScore` are deliberately null above for a model with no
    // governance record. `|| 0` put them back as a measured 0 — the LOWEST score in the
    // scheme — so an unassessed model charted as the least risky and its tooltip read
    // "Inherent Risk: 0". Recharts draws no bar for null, matching the omission this file
    // already uses for `avgCompliance`. A measured 0 still charts as 0.
    return comparisonData.map(model => ({
      name: model?.name.split(' ')[0] || '',
      inherent: model?.inherentScore ?? null,
      residual: model?.residualScore ?? null,
    }));
  }, [comparisonData]);

  const colors = ['#3b82f6', '#10b981', '#f59e0b'];

  // Esc-to-close, matching the shared Drawer convention.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm">
      <div className="bg-white rounded-2xl shadow-2xl w-[95vw] max-w-6xl max-h-[90vh] overflow-hidden flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between bg-gradient-to-r from-slate-50 to-blue-50">
          <div>
            <h2 className="text-xl font-semibold text-slate-900">Model Comparison</h2>
            {/* A `div`, matching the house header shape. It is the modal's affordance and
                its LIMIT (three models) rather than body copy, and the limit is what stops
                a reader hunting for a fourth slot, so it stays on screen. */}
            <div className="text-sm text-slate-500">Compare up to 3 models side-by-side</div>
          </div>
          <button onClick={onClose} className="p-2 hover:bg-slate-100 rounded-lg transition-colors" aria-label="Close">
            <Icon name="x-mark" className="w-5 h-5 text-slate-500" strokeWidth={2} />
          </button>
        </div>

        {/* Model Selector */}
        <div className="px-6 py-4 border-b border-slate-100 bg-slate-50/50">
          <div className="flex items-center gap-3">
            <span className="text-sm font-medium text-slate-700">Select models:</span>
            {/* LIVE: GET /api/v1/govern/models/catalog, source `bedrock-list-foundation-models`.
                126 models / 118 active / 18 providers, measured by curl 2026-11-10.
                Three arms, not two. The old ternary read `showingLiveData` alone, so the
                in-flight state rendered "Integration needed: Connect to AWS Bedrock" over an
                account that IS connected. The not-live arm keeps that exact sentence, because
                when the read really fails it is still the right instruction. */}
            <ProvenanceBadge
              loading={catalogPending}
              live={showingLiveData}
              source="Bedrock ListFoundationModels"
              integration="Connect to AWS Bedrock for live model catalog"
              detail={provenanceDetail(catalog)}
            />
            {/* A `div`, house style for a count line. Null until the catalog answers live:
                the selector slices to 30 and the catalog holds 126, and that gap was
                previously unstated anywhere on screen. */}
            {scopeLabel && (
              <span
                className="text-xs text-slate-500 tabular-nums"
                title="Counted from the catalog response itself: the models shown, with total and providers.length as the denominators. The slice is the first 30 in the order AWS returned them, so it is a sample of the catalog and not a ranking."
              >
                {scopeLabel}
              </span>
            )}
            <div className="flex gap-2 flex-wrap">
              {unifiedModels.map(m => (
                <button
                  key={m.id}
                  onClick={() => {
                    if (selectedModels.includes(m.id)) {
                      setSelectedModels(prev => prev.filter(id => id !== m.id));
                    } else if (selectedModels.length < 3) {
                      setSelectedModels(prev => [...prev, m.id]);
                    }
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${
                    selectedModels.includes(m.id)
                      ? 'bg-blue-600 text-white'
                      : selectedModels.length >= 3
                        ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
                        : 'bg-white border border-slate-200 text-slate-600 hover:border-blue-300'
                  }`}
                  disabled={!selectedModels.includes(m.id) && selectedModels.length >= 3}
                >
                  {m.name}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Comparison Content */}
        <div className="flex-1 overflow-y-auto p-6">
          {comparisonData.length === 0 ? (
            <div className="text-center py-20 text-slate-500">
              Select at least one model to compare
            </div>
          ) : (
            <div className="space-y-6">
              {/* Model Cards Row */}
              <div className={`grid gap-4 ${comparisonData.length === 1 ? 'grid-cols-1' : comparisonData.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}>
                {comparisonData.map((model, i) => model && (
                  <div key={model.id} className="bg-white rounded-xl border-2 p-4" style={{ borderColor: colors[i] }}>
                    <div className="flex items-start justify-between mb-3">
                      <div>
                        <div className="text-lg font-semibold text-slate-900">{model.name}</div>
                        <div className="text-xs text-slate-500">{model.provider} · {model.owner}</div>
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        {/* An untiered model used to fall through to the emerald Tier 3 style
                            and render an empty chip once `tier` became null. Neutral slate
                            and an explicit label: no tier is not the lowest tier. */}
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                            model.tier === 'Tier 1' ? 'bg-rose-100 text-rose-700' :
                            model.tier === 'Tier 2' ? 'bg-amber-100 text-amber-700' :
                            model.tier === 'Tier 3' ? 'bg-emerald-100 text-emerald-700' :
                            'bg-slate-100 text-slate-400'
                          }`}
                          title={model.tier ? undefined : 'No governance tier assigned. Tiering is a review decision recorded against the model.'}
                        >
                          {model.tier ?? 'Untiered'}
                        </span>
                        <span className={`text-[10px] px-2 py-0.5 rounded ${
                          model.status === 'Production' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
                        }`}>{model.status}</span>
                        {/* LIVE: AWS's own lifecycleStatus from ListFoundationModels, which
                            is a different claim from the governance `status` above it. A
                            LEGACY model sitting under a seeded "Production" chip is the
                            disagreement a reader most needs to see. */}
                        {(() => {
                          const lc = lifecycleChip(model.lifecycle);
                          return (
                            <span className={`text-[10px] px-2 py-0.5 rounded ${lc.cls}`} title={lc.title}>
                              {lc.label}
                            </span>
                          );
                        })()}
                      </div>
                    </div>

                    <div className="grid grid-cols-4 gap-2 text-center">
                      <div className="p-2 bg-slate-50 rounded-lg">
                        <div
                          className={`text-xl font-bold ${model.evalScore === null ? 'text-slate-400' : 'text-slate-900'}`}
                          title={model.evalScore === null ? 'Not evaluated — no evaluation has been run against this model.' : undefined}
                        >
                          {model.evalScore ?? '—'}
                        </div>
                        <div className="text-[9px] text-slate-500">Eval Score</div>
                      </div>
                      <div className="p-2 bg-slate-50 rounded-lg">
                        {/* Em dash, not "$0". Emerald `$0` is the most reassuring thing
                            this card can say and it was what an unjoined cost rendered. */}
                        <div
                          className={`text-xl font-bold ${model.monthlyCost === null ? 'text-slate-400' : 'text-emerald-600'}`}
                          title={model.monthlyCost === null
                            ? 'No cost measured — this model was not matched in Cost Explorer. This is not a finding of zero spend.'
                            : 'Measured 30-day spend attributed to this model'}
                        >
                          {model.monthlyCost === null ? '—' : `$${model.monthlyCost.toLocaleString()}`}
                        </div>
                        <div className="text-[9px] text-slate-500">Monthly</div>
                      </div>
                      <div className="p-2 bg-slate-50 rounded-lg">
                        <div
                          className={`text-xl font-bold ${model.useCases === null ? 'text-slate-400' : 'text-blue-600'}`}
                          title={model.useCases === null ? 'No use-case count on record for this model.' : undefined}
                        >
                          {model.useCases ?? '—'}
                        </div>
                        <div className="text-[9px] text-slate-500">Use Cases</div>
                      </div>
                      {/* LIVE: the only measured number on this card. CloudWatch AWS/Bedrock
                          `Invocations` over the window, from
                          GET /api/v1/govern/models/runtime-metrics. A 0 here is a real
                          measured zero (the ModelId dimension exists and summed to nothing
                          over the window) and is shown as 0; an absent row is not measured
                          and is shown as such. The three tiles beside it are seeded. */}
                      <div className="p-2 bg-slate-50 rounded-lg">
                        <div
                          className={`text-xl font-bold ${model.liveInvocations === null ? 'text-slate-400' : 'text-slate-900'}`}
                          title={model.liveInvocations === null
                            ? runtimeGapTitle(model.hasLiveMetrics, 'Invocations')
                            : `Measured by CloudWatch AWS/Bedrock over ${metrics?.window_days ?? 7} days. A zero means the metric answered and summed to zero, not that the read failed.`}
                        >
                          {model.liveInvocations === null
                            ? <span className="italic text-xs">Not measured</span>
                            : model.liveInvocations.toLocaleString()}
                        </div>
                        <div className="text-[9px] text-slate-500">Invocations ({metrics?.window_days ?? 7}d)</div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Charts Row */}
              <div className="grid grid-cols-2 gap-6">
                {/* Radar Chart */}
                <div className="bg-white rounded-xl border border-slate-200 p-4">
                  <div className="flex items-center gap-2 mb-3">
                    <h3 className="text-sm font-semibold text-slate-900">Multi-Dimension Comparison</h3>
                    {/* This badge used to be `anyRuntimeLive && <LiveDataBadge/>`, so on the
                        not-live arm it rendered NOTHING: the Latency axis silently fell back
                        to the seeded eval figure with no badge of any kind over it. Three
                        arms now, and the unbadged state is gone. */}
                    <ProvenanceBadge
                      loading={metricsPending}
                      live={metricsLive}
                      source="CloudWatch AWS/Bedrock"
                      integration="CloudWatch AWS/Bedrock runtime metrics for the live latency axis"
                      detail={provenanceDetail(metrics)}
                    />
                  </div>
                  <ResponsiveContainer width="100%" height={280}>
                    <RadarChart data={radarData}>
                      <PolarGrid stroke="#e2e8f0" />
                      <PolarAngleAxis dataKey="dimension" tick={{ fill: '#64748b', fontSize: 10 }} />
                      <PolarRadiusAxis angle={90} domain={[0, 100]} tick={{ fill: '#64748b', fontSize: 9 }} />
                      {comparisonData.map((model, i) => model && (
                        <Radar
                          key={model.id}
                          name={model.name}
                          dataKey={model.name}
                          stroke={colors[i]}
                          fill={colors[i]}
                          fillOpacity={0.2}
                        />
                      ))}
                      <Legend wrapperStyle={{ fontSize: '11px' }} />
                      <Tooltip contentStyle={tooltipStyle} />
                    </RadarChart>
                  </ResponsiveContainer>
                </div>

                {/* Risk Comparison */}
                <div className="bg-white rounded-xl border border-slate-200 p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-3">Risk Profile Comparison</h3>
                  <ResponsiveContainer width="100%" height={280}>
                    <BarChart data={riskComparisonData} layout="vertical" margin={{ left: 60 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis type="number" domain={[0, 100]} tick={{ fill: '#64748b', fontSize: 10 }} />
                      <YAxis type="category" dataKey="name" tick={{ fill: '#64748b', fontSize: 11 }} />
                      <Tooltip contentStyle={tooltipStyle} />
                      <Legend wrapperStyle={{ fontSize: '11px' }} />
                      <Bar dataKey="inherent" name="Inherent Risk" fill="#ef4444" radius={[0, 4, 4, 0]} />
                      <Bar dataKey="residual" name="Residual Risk" fill="#10b981" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* Detailed Comparison Table */}
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-slate-900">Detailed Comparison</h3>
                  {/* LIVE: GET /api/v1/govern/models/runtime-metrics?days=7, source
                      `cloudwatch-aws-bedrock`. `live` is the PAYLOAD's own flag, not
                      "a row matched" - those are two different claims and conflating them
                      badged a successful read as Demo whenever the fuzzy id match missed.
                      The match rate is now stated separately, with its denominator. */}
                  <ProvenanceBadge
                    loading={metricsPending}
                    live={metricsLive}
                    source="CloudWatch AWS/Bedrock"
                    integration="CloudWatch AWS/Bedrock runtime metrics for live latency/error/invocations"
                    detail={provenanceDetail(metrics)}
                  />
                  {metricsLive && comparisonData.length > 0 && (
                    <span
                      className="text-[11px] text-slate-500 tabular-nums"
                      title="A compared model is matched when its catalog id, or its model family tokens, resolve to a by_model row in the CloudWatch response. An unmatched model is not a model with zero traffic: nothing was read for it, and its live rows read Not measured."
                    >
                      {runtimeMatchLabel(runtimeMatched, comparisonData.length)}
                    </span>
                  )}
                </div>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-slate-100">
                      <th scope="col" className="text-left px-4 py-3 text-slate-500 font-medium">Metric</th>
                      {comparisonData.map((model, i) => model && (
                        <th scope="col" key={model.id} className="text-center px-4 py-3 font-medium" style={{ color: colors[i] }}>
                          {model.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {[
                      /* Every `v`-keyed row below takes `number | null` / `string | null`,
                         because the value reaches it through
                         `row.format(model[row.key] as never, model)` — and `as never`
                         silences the compiler on exactly these arms. They are not
                         type-checked, so the null handling has to be written by hand.
                         Before this, a model with no governance record rendered the
                         literal strings "null/100", "null%" and "$null" in a table whose
                         header can carry a Live badge. */
                      { label: 'Safety Score', key: 'safety', format: (v: number | null) => (v === null ? '—' : `${v}/100`) },
                      { label: 'Quality Score', key: 'quality', format: (v: number | null) => (v === null ? '—' : `${v}/100`) },
                      { label: 'Latency Score', key: 'latency', format: (v: number | null) => (v === null ? '—' : `${v}/100`) },
                      /* LIVE from AWS, and the three dashes below are now three DIFFERENT
                         statements rather than one ambiguous em dash. `runtimeGapTitle`
                         carries which of the two gaps it is. */
                      { label: 'AWS Lifecycle', key: 'lifecycle', format: (_: unknown, m: typeof comparisonData[0]) => {
                        const lc = lifecycleChip(m?.lifecycle ?? null);
                        return <span className={`text-xs font-semibold px-2 py-0.5 rounded ${lc.cls}`} title={lc.title}>{lc.label}</span>;
                      } },
                      { label: `Avg Latency (${metrics?.window_days ?? 7}d)`, key: 'liveLatency', format: (_: unknown, m: typeof comparisonData[0]) => (
                        m?.liveLatencyMs != null
                          ? <span title={`Invocation-weighted mean of CloudWatch AWS/Bedrock InvocationLatency over ${metrics?.window_days ?? 7} days.`}>{`${(m.liveLatencyMs / 1000).toFixed(2)}s`}</span>
                          : <span className="text-slate-400 italic" title={runtimeGapTitle(!!m?.hasLiveMetrics, 'Average latency')}>Not measured</span>
                      ) },
                      { label: `Error Rate (${metrics?.window_days ?? 7}d)`, key: 'liveError', format: (_: unknown, m: typeof comparisonData[0]) => (
                        formatErrorRatePct(m?.liveErrorRate) === null
                          ? <span className="text-slate-400 italic" title={runtimeGapTitle(!!m?.hasLiveMetrics, 'Error rate')}>Not measured</span>
                          : <span title="client_errors + server_errors over invocations, both read from CloudWatch AWS/Bedrock.">{formatErrorRatePct(m?.liveErrorRate)}</span>
                      ) },
                      { label: `Invocations (${metrics?.window_days ?? 7}d)`, key: 'liveInvocations', format: (_: unknown, m: typeof comparisonData[0]) => (
                        m?.liveInvocations != null
                          ? <span title={`CloudWatch AWS/Bedrock Invocations over ${metrics?.window_days ?? 7} days. A zero is measured: the metric answered and summed to zero.`}>{m.liveInvocations.toLocaleString()}</span>
                          : <span className="text-slate-400 italic" title={runtimeGapTitle(!!m?.hasLiveMetrics, 'Invocations')}>Not measured</span>
                      ) },
                      { label: 'Inherent Risk', key: 'inherentTier', format: (v: string | null) => v ?? 'Not assessed' },
                      { label: 'Residual Risk', key: 'residualTier', format: (v: string | null) => v ?? 'Not assessed' },
                      /* Needs BOTH scores. `(null - null) / null` is `0 / 0`, so this used
                         to render the literal "NaN%" — and it typechecked only because
                         the `MODEL_DETAILS` lookup claimed to always return a record. */
                      { label: 'Risk Reduction', key: 'reduction', format: (_: unknown, m: typeof comparisonData[0]) => (
                        m && m.inherentScore !== null && m.residualScore !== null && m.inherentScore !== 0
                          ? `${Math.round(((m.inherentScore - m.residualScore) / m.inherentScore) * 100)}%`
                          : '—'
                      ) },
                      { label: 'Avg Compliance', key: 'avgCompliance', format: (v: number | null) => (v === null ? '—' : `${v}%`) },
                      { label: 'Monthly Cost', key: 'monthlyCost', format: (v: number | null) => (v === null ? '—' : `$${v.toLocaleString()}`) },
                      { label: 'Cost per Use Case', key: 'costPerUseCase', format: (v: number | null) => (v === null ? '—' : `$${v.toLocaleString()}`) },
                      { label: 'Context Window', key: 'contextWindow', format: (v: string | null) => v ?? '—' },
                      /* `m.pricing` is null for a model with no governance record, so
                         `m.pricing.input` was a hard TypeError that would blank the whole
                         drawer — not a wrong number, a crash. The old type hid it. */
                      { label: 'Input Price', key: 'pricing', format: (_: unknown, m: typeof comparisonData[0]) => (m?.pricing ? `$${m.pricing.input}/1K` : '—') },
                      { label: 'Output Price', key: 'pricing', format: (_: unknown, m: typeof comparisonData[0]) => (m?.pricing ? `$${m.pricing.output}/1K` : '—') },
                      { label: 'Revalidation', key: 'revalidationStatus', format: (v: string | null) => v === 'current' ? <><Icon name="check" className="w-3.5 h-3.5 inline-block align-middle mr-0.5" />Current</> : v === 'due-soon' ? '! Due Soon' : v === 'overdue' ? <><Icon name="x-mark" className="w-3.5 h-3.5 inline-block align-middle mr-0.5" />Overdue</> : (v ?? '—') },
                      { label: 'Active Controls', key: 'controls', format: (_: unknown, m: typeof comparisonData[0]) => m ? `${m.controls.filter(c => c.status === 'active').length}/${m.controls.length}` : '-' },
                    ].map(row => (
                      <tr key={row.label} className="hover:bg-slate-50/50">
                        <td className="px-4 py-2.5 text-slate-600 font-medium">{row.label}</td>
                        {comparisonData.map((model, i) => {
                          if (!model) return <td key={i} className="text-center px-4 py-2.5">-</td>;
                          const modelKeyedRows = ['reduction', 'pricing', 'controls', 'lifecycle', 'liveLatency', 'liveError', 'liveInvocations'];
                          const value = modelKeyedRows.includes(row.key)
                            ? row.format(null as never, model)
                            : row.format((model as Record<string, unknown>)[row.key] as never, model);

                          const isRiskTier = row.key === 'inherentTier' || row.key === 'residualTier';
                          const rawTier = (model as Record<string, unknown>)[row.key] as RiskTier | null;
                          // Only colour a tier that EXISTS. `getRiskTierColors(null)` does
                          // not fail loudly: `getRiskTierConfigByName` ends in
                          // `|| RISK_TIER_CONFIG[3]`, and index 3 of that array is `Low`,
                          // so an unassessed model was handed the emerald Low palette and
                          // rendered a green risk chip. Neutral slate instead — absent is
                          // not the best band. (The shared fallback in riskScoring.ts is
                          // unchanged here: it has other callers and its own blast radius.)
                          const tierColors = isRiskTier && rawTier != null ? getRiskTierColors(rawTier) : null;

                          return (
                            <td key={model.id} className="text-center px-4 py-2.5">
                              {isRiskTier ? (
                                <span
                                  className={`text-xs font-semibold px-2 py-0.5 rounded ${
                                    tierColors ? `${tierColors.bg} ${tierColors.text}` : 'bg-slate-100 text-slate-400'
                                  }`}
                                  title={tierColors ? undefined : 'No risk assessment on record for this model.'}
                                >
                                  {value}
                                </span>
                              ) : (
                                <span className="text-slate-900">{value}</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Recommendation */}
              {comparisonData.length >= 2 && (
                <div className="bg-gradient-to-r from-blue-50 to-indigo-50 rounded-xl border border-blue-200 p-4">
                  <h3 className="text-sm font-semibold text-blue-900 mb-2">Recommendation</h3>
                  <div className="text-sm text-blue-800">
                    {(() => {
                      // Eval quality carries the heaviest weight in this ranking, so a model
                      // with no evaluation on record cannot be ranked - substituting a
                      // constant for it (this used to default to 75) meant the recommendation
                      // was driven by a placeholder for 40% of its weight. Rank only the
                      // models that have a real score, and say so when that is not enough.
                      const scorable = comparisonData.filter(
                        // Every weighted input must be real. residualScore carries 30% and
                        // avgCompliance 20%, and both come from the model's governance record
                        // — which live models without a MODEL_DETAILS entry do not have.
                        // Ranking on a missing record is what the removed
                        // `?? MODEL_DETAILS[MODELS[0].id]` fallback used to hide.
                        //
                        // `monthlyCost` is the fourth weighted input and it belongs in this
                        // list for the same reason as the other three. It carries 10% as
                        // `100 - cost/500`, so an unjoined cost contributed the maximum 10
                        // points — a model whose cost lookup failed was handed a perfect
                        // cost score and could be named the winner off a failed read. An
                        // unjoined model is EXCLUDED and reported as unranked below, not
                        // awarded first place.
                        //
                        // A real measured $0 passes this filter (`!== null`, not truthiness)
                        // and still earns the full 10 points, which is correct: free is the
                        // best possible cost.
                        (m): m is typeof m & { evalScore: number; residualScore: number; avgCompliance: number; monthlyCost: number } =>
                          !!m && m.evalScore !== null && m.residualScore !== null && m.avgCompliance !== null
                          && m.monthlyCost !== null,
                      );
                      const skipped = comparisonData.filter(
                        m => m && (m.evalScore === null || m.residualScore === null || m.avgCompliance === null
                          || m.monthlyCost === null),
                      ).length;

                      if (scorable.length < 2) {
                        return (
                          <>
                            Not enough evaluated models to make a recommendation.
                            {skipped > 0 && ` ${skipped} of the ${comparisonData.length} models being compared are missing an evaluation score, a residual-risk score, a compliance record or a measured cost — together 100% of the weight in this ranking.`}
                            {' '}Add a governance record and run an evaluation to compare them.
                          </>
                        );
                      }

                      const sorted = [...scorable].sort((a, b) => {
                        const scoreA = a.evalScore * 0.4 + (100 - a.residualScore) * 0.3 + a.avgCompliance * 0.2 + (100 - a.monthlyCost / 500) * 0.1;
                        const scoreB = b.evalScore * 0.4 + (100 - b.residualScore) * 0.3 + b.avgCompliance * 0.2 + (100 - b.monthlyCost / 500) * 0.1;
                        return scoreB - scoreA;
                      });
                      const best = sorted[0];
                      if (!best) return null;
                      return (
                        <>
                          <strong>{best.name}</strong> scores highest when weighting eval quality (40%), risk reduction (30%), compliance (20%), and cost efficiency (10%).
                          {best.residualTier === 'Low' && ' It has achieved Low residual risk through effective controls.'}
                          {best.avgCompliance >= 90 && ' Strong compliance posture across all frameworks.'}
                          {/* skipped is now "missing any weighted input", not just eval score. */}
                          {skipped > 0 && (
                            <span className="block mt-1 text-[11px] text-blue-700/80">
                              Ranked {scorable.length} of {comparisonData.length} models. {skipped} excluded for
                              missing an evaluation score, a residual-risk score, a compliance record or a
                              measured cost — they are not ranked below the others, they are unranked.
                            </span>
                          )}
                        </>
                      );
                    })()}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

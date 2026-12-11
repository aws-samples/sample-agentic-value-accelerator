/**
 * LiveModelInventory — the LIVE-from-AWS hero for the Model surfaces.
 *
 * Joins three real datasets (govern_models catalog + CloudWatch runtime metrics
 * + Bedrock by-model cost) into one honest table: what models the account can
 * actually invoke, which ones are actually being used (invocations/latency/
 * errors/tokens from CloudWatch), and what they cost (Cost Explorer). Everything
 * carries a live badge; graceful empty states when a source is unavailable.
 *
 * This is the AWS-grounded complement to the illustrative governance registry
 * below it (attestations, MRM compliance, tiers — legitimately internal state).
 */
import { useMemo } from 'react';
import { useGovernModels } from './useGovernModels';
import { LiveDataBadge, PendingDataBadge } from './DataSourceIndicator';
import LiveHeader from './LiveHeader';
import { bareModelId, modelJoinKey } from './modelKey';
import { lifecycleBucket, isDeprecated } from './modelLifecycleStatus';

/** Em dash for a value that was not measured. Never 0, never a blank cell. */
const NOT_MEASURED = '—';

/**
 * Per-tile provenance. `live` MUST be that tile's own source flag.
 *
 * The four tiles below join three independent datasets, and the strip used to badge
 * all of them off `anyLive = catalogLive || metricsLive || cost.live` — so one live
 * source vouched for three it knows nothing about, producing "LIVE · FROM YOUR AWS
 * ACCOUNT" over em dashes. A source that did not answer gets Pending, not Demo:
 * "Demo" would claim seeded data exists, and there is none here.
 */
function TileProvenance({ live, source, api }: { live: boolean; source: string; api: string }) {
  return live ? <LiveDataBadge source={source} /> : <PendingDataBadge api={api} />;
}

const usd0 = (n: number) => `$${Math.round(n).toLocaleString()}`;
const compact = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : `${n}`;

// Model lifecycle upgrade recommendations for LEGACY models
const UPGRADE_RECOMMENDATIONS: Record<string, string> = {
  'claude-3-opus': 'Claude Opus 4',
  'claude-3-sonnet': 'Claude Sonnet 4',
  'claude-3-haiku': 'Claude 3.5 Haiku',
  'claude-3.5-sonnet': 'Claude Sonnet 4',
  'titan-text-lite': 'Nova Lite',
  'titan-text-express': 'Nova Lite',
  'titan-text-premier': 'Nova Pro',
  'titan-embed-text-v1': 'Titan Text Embeddings V2',
  'titan-image-generator-v1': 'Titan Image Generator V2',
  'llama3-1-405b': 'Llama 3.2 90B',
  'llama3-1-70b': 'Llama 3.2 90B',
  'llama3-1-8b': 'Llama 3.2 11B',
  'command-r': 'Command R+',
  'stable-diffusion-xl': 'Stable Diffusion 3',
};

// Find upgrade recommendation for a model by checking if model name/id contains a known legacy key
const getUpgradeRecommendation = (modelId: string, modelName: string): string | null => {
  const normalizedId = modelId.toLowerCase();
  const normalizedName = modelName.toLowerCase();
  for (const [legacyKey, upgrade] of Object.entries(UPGRADE_RECOMMENDATIONS)) {
    if (normalizedId.includes(legacyKey) || normalizedName.includes(legacyKey)) {
      return upgrade;
    }
  }
  return null;
};

// Convert raw model IDs to friendly display names when catalog lookup fails
const MODEL_FRIENDLY_NAMES: Record<string, string> = {
  'amazon.titan-embed-text-v1': 'Titan Text Embeddings V1',
  'amazon.titan-embed-text-v2:0': 'Titan Text Embeddings V2',
  'amazon.titan-embed-image-v1': 'Titan Multimodal Embeddings',
  'amazon.titan-text-express-v1': 'Titan Text Express',
  'amazon.titan-text-lite-v1': 'Titan Text Lite',
  'amazon.titan-text-premier-v1:0': 'Titan Text Premier',
  'amazon.titan-image-generator-v1': 'Titan Image Generator V1',
  'amazon.titan-image-generator-v2:0': 'Titan Image Generator V2',
  'amazon.nova-pro-v1:0': 'Amazon Nova Pro',
  'amazon.nova-lite-v1:0': 'Amazon Nova Lite',
  'amazon.nova-micro-v1:0': 'Amazon Nova Micro',
  'anthropic.claude-3-5-sonnet-20241022-v2:0': 'Claude 3.5 Sonnet',
  'anthropic.claude-3-5-haiku-20241022-v1:0': 'Claude 3.5 Haiku',
  'anthropic.claude-3-opus-20240229-v1:0': 'Claude 3 Opus',
  'anthropic.claude-3-sonnet-20240229-v1:0': 'Claude 3 Sonnet',
  'anthropic.claude-3-haiku-20240307-v1:0': 'Claude 3 Haiku',
  'anthropic.claude-opus-4-20250514-v1:0': 'Claude Opus 4',
  'anthropic.claude-sonnet-4-20250514-v1:0': 'Claude Sonnet 4',
  'meta.llama3-2-90b-instruct-v1:0': 'Llama 3.2 90B',
  'meta.llama3-2-11b-instruct-v1:0': 'Llama 3.2 11B',
  'meta.llama3-2-3b-instruct-v1:0': 'Llama 3.2 3B',
  'meta.llama3-2-1b-instruct-v1:0': 'Llama 3.2 1B',
  'meta.llama3-1-405b-instruct-v1:0': 'Llama 3.1 405B',
  'meta.llama3-1-70b-instruct-v1:0': 'Llama 3.1 70B',
  'meta.llama3-1-8b-instruct-v1:0': 'Llama 3.1 8B',
  'cohere.command-r-plus-v1:0': 'Command R+',
  'cohere.command-r-v1:0': 'Command R',
  'cohere.embed-english-v3': 'Cohere Embed English V3',
  'cohere.embed-multilingual-v3': 'Cohere Embed Multilingual V3',
  'mistral.mistral-large-2407-v1:0': 'Mistral Large',
  'mistral.mistral-small-2409-v1:0': 'Mistral Small',
  'ai21.jamba-1-5-large-v1:0': 'Jamba 1.5 Large',
  'ai21.jamba-1-5-mini-v1:0': 'Jamba 1.5 Mini',
  'stability.stable-diffusion-xl-v1': 'Stable Diffusion XL',
  'stability.sd3-large-v1:0': 'Stable Diffusion 3',
};

// Extract provider from model ID (e.g. "amazon.titan-embed-text-v2:0" -> "Amazon")
const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  amazon: 'Amazon',
  anthropic: 'Anthropic',
  meta: 'Meta',
  cohere: 'Cohere',
  mistral: 'Mistral AI',
  ai21: 'AI21 Labs',
  stability: 'Stability AI',
};

// `bareModelId` replaces a local ARN-only strip here. Two gains: it also removes the
// cross-region prefix, so 'global.anthropic.claude-x' no longer reports its provider as
// "Global" (and 'us.…' no longer as "Us"); and it handles inference-profile ARNs, which the
// old `/foundation-model\/(.+)$/` match did not.
const extractProvider = (rawModelId: string): string => {
  const modelId = bareModelId(rawModelId);
  const providerMatch = modelId.match(/^([a-z0-9]+)\./i);
  if (providerMatch) {
    const provider = providerMatch[1].toLowerCase();
    return PROVIDER_DISPLAY_NAMES[provider] || provider.charAt(0).toUpperCase() + provider.slice(1);
  }
  return '—';
};

// Fallback: convert model ID to a readable name if not in the lookup table.
// MODEL_FRIENDLY_NAMES is keyed on BARE ids, so routing through `bareModelId` is what makes
// a regional/global id ('us.amazon.nova-pro-v1:0') hit the table at all.
const friendlyModelName = (rawModelId: string): string => {
  const modelId = bareModelId(rawModelId);

  // Check exact match first
  if (MODEL_FRIENDLY_NAMES[modelId]) return MODEL_FRIENDLY_NAMES[modelId];

  // Check lowercase match
  const lowerModelId = modelId.toLowerCase();
  for (const [key, value] of Object.entries(MODEL_FRIENDLY_NAMES)) {
    if (key.toLowerCase() === lowerModelId) return value;
  }

  // Fallback: clean up the model ID for display
  return modelId
    .replace(/^[a-z]+\./, '')           // remove provider prefix (amazon., anthropic., etc.)
    .replace(/[-_]/g, ' ')              // dashes/underscores to spaces
    .replace(/:[\d.]+$/, '')            // remove version suffix like :0 or :1.0
    .replace(/\s+v\d+$/, '')            // remove trailing v1, v2, etc.
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
};

export default function LiveModelInventory() {
  const { loading, catalog, metrics, cost, catalogLive, metricsLive } = useGovernModels(7, 3);

  // Join runtime metrics (the models actually being used) to catalog names + cost.
  const rows = useMemo(() => {
    const catByKey = new Map((catalog?.models ?? []).map(m => [modelJoinKey(m.name), m]));
    const catById = new Map((catalog?.models ?? []).map(m => [modelJoinKey(m.model_id), m]));
    const costByKey = new Map((cost?.by_model ?? []).map(c => [modelJoinKey(c.model), c.amount]));

    return (metrics?.by_model ?? []).map(m => {
      const key = modelJoinKey(m.model_id);
      const cat = catById.get(key) ?? catByKey.get(key);
      // Cost rows carry the CANONICAL Bedrock catalog display name (govern_cost
      // normalizes every CE USAGE_TYPE format to '<Family> <Tier> <Version>'), so
      // `modelJoinKey` alone bridges them to the model id — 'Claude Sonnet 4.5'
      // and 'anthropic.claude-sonnet-4-5-20250929-v1:0' both give
      // 'claude sonnet 4 5'. No extra CE-name normalizer is needed here. The
      // catalog-name fallback still covers SKUs whose id drops the family word
      // (e.g. cost 'DeepSeek-R1' vs id 'deepseek.r1-v1:0').
      const monthlyCost = costByKey.get(key) ?? (cat ? costByKey.get(modelJoinKey(cat.name)) : undefined);
      const modelName = cat?.name ?? friendlyModelName(m.model_id);
      // NULL, not 'ACTIVE'. Two different unknowns land here and neither is health:
      // the model may be absent from the catalog entirely (`cat` undefined), or present
      // with no lifecycle block published. Defaulting either to ACTIVE rendered a green
      // badge for a model whose status nobody had measured.
      const lifecycle = cat?.lifecycle ?? null;
      return {
        id: m.model_id,
        name: modelName,
        provider: cat?.provider ?? extractProvider(m.model_id),
        invocations: m.invocations,
        latencyMs: m.avg_latency_ms,
        errorPct: m.error_rate_pct,
        inTokens: m.input_tokens,
        outTokens: m.output_tokens,
        cost: monthlyCost,
        lifecycle,
        upgradeRecommendation: isDeprecated(lifecycle) ? getUpgradeRecommendation(m.model_id, modelName) : null,
      };
    });
  }, [catalog, metrics, cost]);

  // Count legacy models that are actually in use (have runtime metrics)
  const legacyModelsInUse = useMemo(() => rows.filter(r => isDeprecated(r.lifecycle)), [rows]);

  const costLive = !!cost?.live;
  const liveSourceCount = [catalogLive, metricsLive, costLive].filter(Boolean).length;
  const allLive = liveSourceCount === 3;

  /**
   * Is the fleet error rate a MEASUREMENT?
   *
   * `fleet_error_rate_pct` defaults to 0.0 on the backend's own unavailable-fallback
   * (`by_model: []`, `live: false`), and the tile's gate used to be "did a payload
   * arrive" — so a failed CloudWatch read published a reassuring emerald 0% error
   * rate. Three conditions, all necessary: the metrics read says it is live, there
   * were invocations to divide by (a rate over a zero denominator is not an
   * observation), and the only two fields the rate is computed from were actually
   * reported. The nullable read on the counters is deliberate: they are typed
   * non-nullable today, but if the contract ever reports "CloudWatch published no
   * datapoint" as null — the way `cache_read_tokens` already does — a healthy 0%
   * must not survive the change.
   */
  const errorRateMeasured = useMemo(() => {
    if (!metricsLive || !metrics || metrics.total_invocations <= 0) return false;
    const byModel = metrics.by_model ?? [];
    if (byModel.length === 0) return false;
    return byModel.every(m =>
      (m.client_errors as number | null | undefined) != null &&
      (m.server_errors as number | null | undefined) != null,
    );
  }, [metrics, metricsLive]);

  // Latency is genuinely measured (invocation-weighted on the backend), but only when
  // there were invocations — otherwise the backend returns 0.0 and the tile reads "0.0s".
  const latencyMeasured = !!metricsLive && !!metrics && metrics.total_invocations > 0 && metrics.avg_latency_ms > 0;

  return (
    /* Emerald is now a signal rather than decoration: the container was styled emerald
       unconditionally, which made "live from your AWS account" the visual default even
       when nothing answered. */
    <div className={`mb-8 rounded-2xl border p-4 shadow-sm bg-gradient-to-br via-white to-white ${
      allLive ? 'border-emerald-200/70 from-emerald-50/50' : 'border-slate-200/70 from-slate-50/60'
    }`}>
      <LiveHeader
        live={allLive}
        label={
          allLive
            ? 'Live · from your AWS account'
            : liveSourceCount > 0
              ? `Partially live · ${liveSourceCount} of 3 AWS sources answered`
              : 'Not live · no AWS source answered'
        }
        caption={
          `Bedrock catalog ${catalogLive ? 'live' : 'unavailable'} · ` +
          `CloudWatch runtime ${metricsLive ? 'live' : 'unavailable'} · ` +
          `Cost Explorer ${costLive ? 'live' : 'unavailable'}`
        }
        autoRefresh
      />

      {/* Legacy models warning banner */}
      {legacyModelsInUse.length > 0 && (
        <div className="mb-4 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3">
          <div className="flex-shrink-0 mt-0.5">
            <svg className="h-5 w-5 text-amber-500" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z" clipRule="evenodd" />
            </svg>
          </div>
          <div className="flex-1">
            <div className="text-sm font-medium text-amber-800">
              {legacyModelsInUse.length} legacy model{legacyModelsInUse.length > 1 ? 's' : ''} in active use
            </div>
            <div className="text-xs text-amber-700 mt-0.5">
              Legacy models may be deprecated soon. Review the models below and plan migrations to recommended alternatives to avoid service disruption.
            </div>
          </div>
        </div>
      )}

      {/* Summary tiles — each badged off ITS OWN source flag. Tile 1 is the Bedrock
          catalog; tiles 2-4 are all CloudWatch runtime metrics and used to carry no
          badge of their own, inheriting the strip-wide `anyLive`. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="flex items-center gap-1.5">
            <div className="text-2xl font-bold text-slate-900 tabular-nums">
              {catalogLive && catalog ? catalog.total : NOT_MEASURED}
            </div>
            <TileProvenance
              live={catalogLive && !!catalog}
              source="Bedrock ListFoundationModels"
              api="Bedrock ListFoundationModels — the catalog read did not answer, so no model count exists"
            />
          </div>
          <div className="text-xs text-slate-500">
            Bedrock models available{catalogLive && catalog ? ` · ${catalog.active} active` : ''}
          </div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="flex items-center gap-1.5">
            <div className={`text-2xl font-bold tabular-nums ${metricsLive && metrics ? 'text-indigo-600' : 'text-slate-400'}`}>
              {metricsLive && metrics ? compact(metrics.total_invocations) : NOT_MEASURED}
            </div>
            <TileProvenance
              live={metricsLive && !!metrics}
              source="CloudWatch AWS/Bedrock"
              api="CloudWatch AWS/Bedrock — the runtime-metrics read did not report live, so no invocation count was measured"
            />
          </div>
          <div className="text-xs text-slate-500">Invocations · {metrics?.window_days ?? 7}d</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="flex items-center gap-1.5">
            <div
              className={`text-2xl font-bold tabular-nums ${latencyMeasured ? 'text-slate-900' : 'text-slate-400'}`}
              title={latencyMeasured ? undefined : 'Not measured — no invocation in this window reported a latency datapoint. The backend returns 0.0 here, which is not a 0ms fleet latency.'}
            >
              {latencyMeasured && metrics ? `${(metrics.avg_latency_ms / 1000).toFixed(1)}s` : NOT_MEASURED}
            </div>
            <TileProvenance
              live={latencyMeasured}
              source="CloudWatch AWS/Bedrock InvocationLatency"
              api="CloudWatch AWS/Bedrock — no invocation-weighted latency was measured in this window"
            />
          </div>
          <div className="text-xs text-slate-500">Avg latency (fleet)</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="flex items-center gap-1.5">
            <div
              className={`text-2xl font-bold tabular-nums ${
                !errorRateMeasured ? 'text-slate-400'
                  : (metrics?.fleet_error_rate_pct ?? 0) > 2 ? 'text-rose-600'
                  : 'text-emerald-600'
              }`}
              title={errorRateMeasured
                ? 'Measured: (client errors + server errors) / invocations across the fleet window.'
                : 'Not measured — the fleet error rate is derived from per-model client/server error counts over a non-zero invocation count, and at least one of those was not reported. A green 0% here would be an all-clear nobody observed.'}
            >
              {errorRateMeasured && metrics ? `${metrics.fleet_error_rate_pct}%` : NOT_MEASURED}
            </div>
            <TileProvenance
              live={errorRateMeasured}
              source="CloudWatch AWS/Bedrock InvocationClientErrors + InvocationServerErrors"
              api="CloudWatch AWS/Bedrock — no error counters over a measured invocation count, so no rate exists"
            />
          </div>
          <div className="text-xs text-slate-500">Error rate (fleet)</div>
        </div>
      </div>

      {/* Per-model live table — models actually being invoked */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5">
        <div className="flex items-center gap-2.5 mb-3">
          <h3 className="text-sm font-semibold text-slate-900">Models In Use</h3>
          {metricsLive
            ? <LiveDataBadge source="CloudWatch AWS/Bedrock" />
            : <PendingDataBadge api="CloudWatch AWS/Bedrock — the runtime-metrics read did not report live" />}
          <span className="text-[11px] text-slate-400">real invocations from CloudWatch AWS/Bedrock, joined to catalog &amp; spend</span>
        </div>
        {loading ? (
          <div className="h-24 flex items-center justify-center text-xs text-slate-400">Loading…</div>
        ) : rows.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead>
                <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left">
                  <th scope="col" className="font-medium pb-2">Model</th>
                  <th scope="col" className="font-medium pb-2">Status</th>
                  <th scope="col" className="font-medium pb-2 text-right">Invocations</th>
                  <th scope="col" className="font-medium pb-2 text-right">Avg latency</th>
                  <th scope="col" className="font-medium pb-2 text-right">Error rate</th>
                  <th scope="col" className="font-medium pb-2 text-right">Tokens (in/out)</th>
                  <th scope="col" className="font-medium pb-2 text-right">Cost (3mo)</th>
                  {legacyModelsInUse.length > 0 && <th scope="col" className="font-medium pb-2">Recommended Upgrade</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.id} className={i > 0 ? 'border-t border-slate-100' : ''}>
                    <td className="py-2 pr-2 font-medium text-slate-800">
                      {r.name}
                      {r.provider !== '—' && <span className="text-[10px] text-slate-400 ml-1.5">{r.provider}</span>}
                    </td>
                    <td className="py-2 pr-2">
                      {lifecycleBucket(r.lifecycle) === 'LEGACY' ? (
                        <span className="group relative inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-100 text-amber-700 border border-amber-200">
                          <svg className="h-3 w-3" viewBox="0 0 20 20" fill="currentColor">
                            <path fillRule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z" clipRule="evenodd" />
                          </svg>
                          Legacy
                          <span className="invisible group-hover:visible absolute bottom-full left-1/2 -translate-x-1/2 mb-1 px-2 py-1 text-[10px] font-normal text-white bg-slate-800 rounded shadow-lg whitespace-nowrap z-10">
                            This model is deprecated and may be removed soon. Plan migration to avoid disruption.
                          </span>
                        </span>
                      ) : lifecycleBucket(r.lifecycle) === 'UNREPORTED' ? (
                        /* THREE states, not two. This branch used to fall into the green
                           "Active" badge below, so a model AWS published no lifecycle for
                           - or one absent from the catalog altogether - was rendered as
                           healthy. Slate, not emerald: unknown must not look like a pass. */
                        <span
                          className="group relative inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-200"
                          title="AWS published no lifecycle status for this model, or it is not in the governed catalog. Not assessed - not confirmed active."
                        >
                          Not reported
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-100 text-emerald-700 border border-emerald-200">
                          Active
                        </span>
                      )}
                    </td>
                    <td className="py-2 text-right tabular-nums font-semibold text-slate-900">{r.invocations.toLocaleString()}</td>
                    {/* Same rule as the fleet tiles: with no invocations there is no
                        latency and no error rate to report, and the backend returns 0.0
                        for both. "0.0s / 0%" on a model nobody called is a measurement
                        that was never taken. */}
                    <td className="py-2 text-right tabular-nums text-slate-500">
                      {r.invocations > 0 && r.latencyMs > 0
                        ? `${(r.latencyMs / 1000).toFixed(1)}s`
                        : <span className="text-slate-300 cursor-help" title="Not measured — no latency datapoint for this model in the window.">{NOT_MEASURED}</span>}
                    </td>
                    {/* TWO distinct reasons there is no error rate, and this cell used to
                        conflate them: no invocations (no denominator) versus invocations
                        but no error SERIES (the metric does not exist in this account's
                        AWS/Bedrock namespace at all). Both render unmeasured, but the
                        tooltip must not claim the first when it is the second. */}
                    <td className={`py-2 text-right tabular-nums ${r.errorPct !== null && r.invocations > 0 && r.errorPct > 2 ? 'text-rose-600' : 'text-slate-500'}`}>
                      {r.invocations > 0 && r.errorPct !== null
                        ? `${r.errorPct}%`
                        : <span className="text-slate-300 cursor-help" title={r.invocations > 0
                            ? 'Not measured — this model has invocations but no error-rate series was returned, so the rate is unknown rather than zero.'
                            : 'Not measured — this model recorded no invocations in the window, so there is no error rate.'}>{NOT_MEASURED}</span>}
                    </td>
                    <td className="py-2 text-right tabular-nums text-slate-500">{compact(r.inTokens)}/{compact(r.outTokens)}</td>
                    <td className="py-2 text-right tabular-nums text-slate-700">{r.cost != null ? usd0(r.cost) : '—'}</td>
                    {legacyModelsInUse.length > 0 && (
                      <td className="py-2 pl-2 text-[11px]">
                        {r.upgradeRecommendation ? (
                          <span className="text-indigo-600 font-medium">{r.upgradeRecommendation}</span>
                        ) : lifecycleBucket(r.lifecycle) === 'LEGACY' ? (
                          <span className="text-slate-400 italic">Check provider docs</span>
                        ) : null}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="flex items-start gap-2 text-[12px] text-slate-500 bg-slate-50 rounded-lg px-4 py-3">
            <span className="text-amber-500 mt-0.5">●</span>
            <div>
              <div className="font-medium text-slate-600">No model runtime metrics yet</div>
              <div className="text-[11px] mt-0.5">{metrics?.note ?? 'CloudWatch AWS/Bedrock has no invocation metrics for this account yet — invoke a model to populate this.'}</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

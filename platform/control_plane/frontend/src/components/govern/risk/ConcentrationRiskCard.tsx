/**
 * ConcentrationRiskCard - Third-Party Concentration Risk Analysis
 *
 * HKMA ART R.5.2 requires concentration risk to be ASSESSED. This card used to answer
 * that with the wrong measurement. Its headline was Amazon's share of the Bedrock
 * foundation-model CATALOG - 21 of 123 models, 17.1% - which is catalog AVAILABILITY,
 * i.e. what AWS offers in this region. Dependency is what you actually call. Measured on
 * the live account 2026-10-23:
 *
 *     catalog availability   Amazon   21 of  123 models        = 17.1%  -> tier "low"
 *     measured usage         Amazon 2194 of 2334 invocations    = 94.0%  -> tier "critical"
 *
 * A 76.9 percentage-point understatement, in the reassuring direction, spanning the full
 * distance from the bottom tier to the top under this card's own thresholds.
 *
 * Measures vendor concentration on axes that are kept STRICTLY SEPARATE because their
 * denominators are incommensurable:
 *
 *   1. USAGE axis   - share of measured Bedrock invocations. THE DEPENDENCY NUMBER.
 *   2. Catalog axis - share of the live Bedrock foundation-model catalog. Availability,
 *                     retained because "could we switch to someone else" is a real and
 *                     different question from "who are we relying on".
 *   3. Agent axis   - share of the agent inventory (currently a demo registry).
 *
 * The axes are never averaged, max()'d, or summed into a single "dependency %". The GAP
 * between the usage axis and the catalog axis is itself a governance finding, so blending
 * them would destroy the only thing worth reporting.
 *
 * The usage rollup is computed in the BACKEND
 * (`govern_invocations_service.build_usage_concentration`), not here, because grouping a
 * Bedrock model id onto a vendor needs domain knowledge a second consumer would
 * reimplement: ARN-prefix stripping, cross-region prefix stripping
 * (`us.`/`eu.`/`apac.`/`global.`), and a namespace->vendor map in which `moonshot` and
 * `moonshotai` are one vendor. This component does no string munging of model ids.
 *
 * SCOPE CAVEAT: 0 of 2334 invocations carry an agent id in either record shape, so the
 * usage axis is PROVIDER concentration and never per-agent concentration. The copy says
 * so, and `agent_attribution` carries the reason from the backend.
 *
 * Capability concentration is attributed PER MODEL from that model's own real
 * `output_modalities` array, so each model is counted once per capability it
 * actually provides. Agents carry no modality data and are excluded from the
 * capability axis entirely.
 *
 * Severity is assigned only when the population is large enough to support the
 * claim (MIN_POPULATION_FOR_SEVERITY) and the underlying inventory is live.
 * A vendor that is 1-of-1 in a demo inventory is reported as "not scored",
 * never as "100% critical".
 *
 * Data sources:
 * - governModelsApi.invocations(168) LIVE CloudWatch Logs Insights over
 *                              /aws/bedrock/model-invocations -> USAGE axis (dependency)
 * - governModelsApi.catalog()  LIVE Bedrock ListFoundationModels -> catalog + capability axes
 * - deploymentsApi.list()      live deployment inventory -> agent axis
 * - AGENT_REGISTRY (mockData)  demo agent inventory -> agent axis (demo, unscored)
 * - EXIT_STRATEGY_RECORDS      demo; no governance system of record is connected
 */

import { useState, useEffect, useMemo } from 'react';
import { deploymentsApi, governModelsApi } from '../../../api/client';
import type { Deployment } from '../../../types';
import type { AwsFoundationModelCatalog } from '../../../api/client';
import { AGENT_PROVIDER_CONFIG, AGENT_REGISTRY } from '../mockData';
import { Icon } from '../icons';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { RegionCoverageBadge } from '../RegionCoverageBadge';
import {
  deriveUsageConcentration,
  getConcentrationLevel,
  summarizeAlerts,
  tierStyle,
  formatPct,
  shareGapPp,
  TIER_STYLES,
  NOT_ASSESSED_STYLE,
  CRITICAL_THRESHOLD,
  HIGH_THRESHOLD,
  MEDIUM_THRESHOLD,
  type AlertProvenance,
  type InvocationAggregatesWithUsage,
  type UsageConcentrationView,
} from './concentrationDerive';

/** How many alert rows the banner renders before collapsing the rest. */
const VISIBLE_ALERT_ROWS = 3;

/**
 * The usage window. 168h is the maximum `/govern/models/invocations` serves
 * (`Query(..., le=168)`), while the log group retains 120 days - so the counts are a
 * FLOOR and the backend sets `window_is_floor`, which this card renders verbatim rather
 * than presenting the 7-day total as an all-time dependency.
 */
const USAGE_WINDOW_HOURS = 168;

import type { ConcentrationLevel } from './concentrationDerive';

type ExitStrategyStatus = 'documented' | 'planned' | 'none' | 'unknown';
type CapabilityType = 'llm' | 'embeddings' | 'image' | 'video' | 'speech';
type AxisKind = 'models' | 'agents';
type UnscoredReason = 'no-inventory' | 'population-too-small' | 'demo-inventory';

/**
 * A population smaller than this cannot support a concentration claim.
 * Without this guard a vendor that is 1-of-1 (or 2-of-2) reads "100% critical",
 * which is a denominator artifact rather than a governance finding.
 */
const MIN_POPULATION_FOR_SEVERITY = 10;

/** One vendor's share of ONE axis. Never combined with another axis. */
interface ShareMetric {
  count: number;
  total: number;
  /** Unrounded share. Used for bar widths and threshold tests. null when total === 0. */
  exactPct: number | null;
  /** Rounded share, for display only. null when total === 0. */
  pct: number | null;
  /** null when the share exists but cannot honestly be scored. */
  level: ConcentrationLevel | null;
  unscoredReason: UnscoredReason | null;
}

interface ProviderConcentration {
  provider: string;
  color: string;
  axis: AxisKind;
  share: ShareMetric;
  /** Real capabilities derived from model output modalities. Empty on the agent axis. */
  capabilities: CapabilityType[];
  exitStrategy: ExitStrategyStatus;
}

interface CapabilityProviderShare {
  name: string;
  count: number;
  exactPct: number;
  pct: number;
  color: string;
}

interface CapabilityConcentration {
  capability: CapabilityType;
  label: string;
  /** Number of models that actually emit this output modality. */
  population: number;
  providers: CapabilityProviderShare[];
  top: { name: string; count: number; pct: number } | null;
  level: ConcentrationLevel | null;
  unscoredReason: UnscoredReason | null;
}

interface RiskAlert {
  level: ConcentrationLevel;
  message: string;
  /**
   * `live-usage` = measured invocation dependency (the R.5.2 figure).
   * `live-models` = measured catalog availability.
   * `demo`       = at least one input is a fixture.
   * Kept distinct because `live-usage` and `live-models` are different measurements of
   * different things, and an alert must say which one it is reporting.
   *
   * Load-bearing, not decorative: `summarizeAlerts` counts ONLY the measured
   * provenances, so this field is what keeps a fixture out of the severity headline.
   * The type is imported from concentrationDerive so the two cannot drift apart.
   */
  provenance: AlertProvenance;
}

/**
 * Exit-strategy records. A FIXTURE, and the only exit-strategy data anywhere in this
 * repo — a repo-wide search found no alternative system of record: no vendor route
 * among the 59 `govern_*.py` modules, no table, no seed file, and every backend
 * `offboard` hit is DEPLOYMENT offboarding, not vendor exit.
 *
 * It stays because the panel is useful in a demo, under three constraints that are
 * enforced rather than documented:
 *
 *   1. It cannot drive a severity count, tier or headline. Alerts built from it are
 *      tagged `provenance: 'demo'`, and `summarizeAlerts` counts only measured
 *      provenances. (Before this, a hardcoded 'none' here could print
 *      "1 High-Risk Concentration Detected".)
 *   2. It is labelled seeded AT THE NUMBER, not merely in a panel header.
 *   3. Nothing derived from it is worded as a finding about the customer's estate.
 *
 * There is no AWS API to replace it with. Exit strategy is contractual; the closest
 * Bedrock gets is `GetFoundationModelAvailability` (authorization/entitlement/region
 * availability) and the `modelLifecycle` end-of-life dates, which are about whether a
 * model will still EXIST — a substitutability input, not an exit strategy. Those are
 * measured by `GET /govern/models/continuity` instead.
 *
 * Keys are normalized provider names (lowercased, whitespace-collapsed) so that the
 * real Bedrock provider strings ("Mistral AI", "Stability AI", "AI21 Labs") resolve
 * instead of silently falling through.
 * A provider absent from this table is 'unknown' (no record), NOT 'none'.
 */
const EXIT_STRATEGY_RECORDS: Record<string, ExitStrategyStatus> = {
  'anthropic': 'documented',
  'amazon': 'documented',
  'aws': 'documented',
  'openai': 'planned',
  'cohere': 'planned',
  'meta': 'none',
  'mistral ai': 'none',
  'ai21 labs': 'none',
  'stability ai': 'none',
};

function normalizeProviderName(provider: string): string {
  return provider.trim().toLowerCase().replace(/\s+/g, ' ');
}

function lookupExitStrategy(provider: string): ExitStrategyStatus {
  return EXIT_STRATEGY_RECORDS[normalizeProviderName(provider)] ?? 'unknown';
}

/**
 * Real Bedrock output modalities -> capability buckets. Nothing is inferred from
 * the provider name; this is read off each model's own `output_modalities`.
 */
const MODALITY_CAPABILITY: Record<string, CapabilityType> = {
  TEXT: 'llm',
  EMBEDDING: 'embeddings',
  IMAGE: 'image',
  VIDEO: 'video',
  SPEECH: 'speech',
  AUDIO: 'speech',
};

const CAPABILITY_ORDER: CapabilityType[] = ['llm', 'embeddings', 'image', 'video', 'speech'];

const capabilityLabels: Record<CapabilityType, string> = {
  llm: 'Text generation (LLM)',
  embeddings: 'Embeddings',
  image: 'Image generation',
  video: 'Video generation',
  speech: 'Speech / audio',
};

const capabilityIcons = {
  llm: 'sparkles',
  embeddings: 'cube',
  image: 'viewfinder-circle',
  video: 'play-circle',
  speech: 'megaphone',
} as const;

/** Stable per-provider colors so a vendor keeps one color across every panel. */
const PROVIDER_PALETTE = [
  '#6366f1', '#0ea5e9', '#14b8a6', '#f59e0b', '#ec4899', '#8b5cf6',
  '#10b981', '#f97316', '#06b6d4', '#a855f7', '#84cc16', '#ef4444',
];

function providerColor(provider: string): string {
  const normalized = normalizeProviderName(provider);
  // Exact label match only. A substring match would map "Amazon" onto "AWS".
  const agentConfig = Object.values(AGENT_PROVIDER_CONFIG).find(
    config => normalizeProviderName(config.label) === normalized
  );
  if (agentConfig) return agentConfig.color;
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) % 100000;
  }
  return PROVIDER_PALETTE[hash % PROVIDER_PALETTE.length];
}

/**
 * Builds a share metric with every division guarded. A zero population yields an
 * explicit "no inventory" state rather than a fabricated denominator of 1.
 */
function buildShare(count: number, total: number, inventoryIsLive: boolean): ShareMetric {
  if (total <= 0) {
    return { count, total, exactPct: null, pct: null, level: null, unscoredReason: 'no-inventory' };
  }
  const exactPct = (count / total) * 100;
  let unscoredReason: UnscoredReason | null = null;
  if (!inventoryIsLive) unscoredReason = 'demo-inventory';
  else if (total < MIN_POPULATION_FOR_SEVERITY) unscoredReason = 'population-too-small';
  return {
    count,
    total,
    exactPct,
    pct: Math.round(exactPct),
    level: unscoredReason ? null : getConcentrationLevel(exactPct),
    unscoredReason,
  };
}

/** Honest rounding: a non-zero count never renders as a flat "0%". */
function formatShare(share: ShareMetric): string {
  if (share.exactPct === null) return '—';
  if (share.count > 0 && share.pct === 0) return '<1%';
  return `${share.pct}%`;
}

function formatCapabilityShare(provider: CapabilityProviderShare): string {
  if (provider.count > 0 && provider.pct === 0) return '<1%';
  return `${provider.pct}%`;
}

// Single tier->style table, shared with the usage axis via concentrationDerive, so the
// same tier cannot be painted two different colours on the two halves of one card.
const concentrationColors = TIER_STYLES;

/** Neutral styling for "we did not score this" - never alarm-colored. */
const unscoredColors = NOT_ASSESSED_STYLE;

const unscoredReasonLabels: Record<UnscoredReason, string> = {
  'no-inventory': 'no inventory to measure',
  'population-too-small': `population under ${MIN_POPULATION_FOR_SEVERITY}`,
  'demo-inventory': 'demo inventory',
};

const exitStrategyColors: Record<ExitStrategyStatus, { bg: string; text: string; label: string; help: string }> = {
  documented: { bg: 'bg-emerald-50', text: 'text-emerald-700', label: 'Documented', help: 'Migration path documented' },
  planned: { bg: 'bg-amber-50', text: 'text-amber-700', label: 'Planned', help: 'Migration path planned, not documented' },
  none: { bg: 'bg-rose-50', text: 'text-rose-700', label: 'None', help: 'Reviewed: no exit strategy exists' },
  // Absence of a record is not a finding of absence.
  unknown: { bg: 'bg-slate-100', text: 'text-slate-600', label: 'No record', help: 'Not tracked in any connected system of record' },
};

// Severity ordering moved to `summarizeAlerts` in concentrationDerive, which owns both
// the ordering and the seeded/measured split. Keeping a second copy here is what let the
// render order and the count be computed from two different orderings of one list.

function ShareChip({ share }: { share: ShareMetric }) {
  if (share.level) {
    const colors = concentrationColors[share.level];
    return (
      <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${colors.bg} ${colors.text}`}>
        {formatShare(share)} · {share.level}
      </span>
    );
  }
  return (
    <span
      className={`px-2 py-0.5 rounded text-[10px] font-medium ${unscoredColors.bg} ${unscoredColors.text}`}
      title={`Not scored: ${share.unscoredReason ? unscoredReasonLabels[share.unscoredReason] : 'unknown reason'}`}
    >
      {formatShare(share)} · not scored
    </span>
  );
}

interface ConcentrationRiskCardProps {
  className?: string;
}

export default function ConcentrationRiskCard({ className = '' }: ConcentrationRiskCardProps) {
  const [loading, setLoading] = useState(true);
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [modelCatalog, setModelCatalog] = useState<AwsFoundationModelCatalog | null>(null);
  // Separate state, settled separately: a failed usage read must not blank the catalog
  // payload, and each axis keeps its OWN live/source/note rather than borrowing the
  // other's flag. `usageLoaded` distinguishes in-flight (-> Pending badge) from a read
  // that returned nothing (-> not measured).
  const [usageResp, setUsageResp] = useState<InvocationAggregatesWithUsage | null>(null);
  const [usageLoaded, setUsageLoaded] = useState(false);
  const [liveDataAvailable, setLiveDataAvailable] = useState(false);
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null);
  const [exitStrategyExpanded, setExitStrategyExpanded] = useState(false);
  const [usageExpanded, setUsageExpanded] = useState(false);

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true);
      try {
        const [deploymentsRes, modelsRes, usageRes] = await Promise.allSettled([
          deploymentsApi.list(),
          governModelsApi.catalog(),
          governModelsApi.invocations(USAGE_WINDOW_HOURS),
        ]);

        if (deploymentsRes.status === 'fulfilled') {
          setDeployments(deploymentsRes.value);
        }
        if (modelsRes.status === 'fulfilled') {
          setModelCatalog(modelsRes.value);
          // Governs the CATALOG-side panels only. Never implies a live agent or usage axis.
          setLiveDataAvailable(modelsRes.value.live === true);
        }
        if (usageRes.status === 'fulfilled') {
          setUsageResp(usageRes.value);
        } else {
          // A rejected read leaves usageResp null, which derives to "not measured" —
          // never to a 0% share.
          console.error('Usage concentration read failed:', usageRes.reason);
        }
        // The read has been attempted either way, so the panel stops saying "Pending".
        setUsageLoaded(true);
      } catch (err) {
        console.error('Failed to load concentration risk data:', err);
        setUsageLoaded(true);
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, []);

  // Pure derivation — see concentrationDerive.ts. Null/failed payload => UNMEASURED,
  // which is a different view from a measured empty window.
  const usage: UsageConcentrationView = useMemo(
    () => deriveUsageConcentration(usageResp, usageLoaded),
    [usageResp, usageLoaded],
  );

  const {
    modelConcentrations,
    agentConcentrations,
    capabilityConcentrations,
    alerts,
    totalModels,
    totalAgents,
    demoAgentCount,
    liveAgentCount,
    agentInventoryIsLive,
    modelsWithNoMappedCapability,
    catalogLive,
  } = useMemo(() => {
    const models = modelCatalog?.models ?? [];
    const isCatalogLive = modelCatalog?.live === true;

    // ─── Model axis + capability axis (both from the live catalog) ───
    const modelsByProvider: Record<string, number> = {};
    const capabilityCounts: Record<CapabilityType, Record<string, number>> = {
      llm: {}, embeddings: {}, image: {}, video: {}, speech: {},
    };
    const capabilityPopulation: Record<CapabilityType, number> = {
      llm: 0, embeddings: 0, image: 0, video: 0, speech: 0,
    };
    const providerCapabilities: Record<string, Set<CapabilityType>> = {};
    let unmappedModels = 0;

    models.forEach(model => {
      const provider = (model.provider ?? '').trim() || 'Unknown';
      modelsByProvider[provider] = (modelsByProvider[provider] ?? 0) + 1;

      // Attribute from THIS model's own real output modalities. One model is
      // counted once per capability it genuinely provides - never the provider's
      // whole footprint smeared across every capability it touches.
      const caps = new Set<CapabilityType>();
      (model.output_modalities ?? []).forEach(modality => {
        const cap = MODALITY_CAPABILITY[String(modality).trim().toUpperCase()];
        if (cap) caps.add(cap);
      });
      if (caps.size === 0) {
        unmappedModels += 1;
        return;
      }
      caps.forEach(cap => {
        capabilityCounts[cap][provider] = (capabilityCounts[cap][provider] ?? 0) + 1;
        capabilityPopulation[cap] += 1;
        (providerCapabilities[provider] ??= new Set<CapabilityType>()).add(cap);
      });
    });

    const modelTotal = models.length;

    // ─── Agent axis (demo registry + any live deployments) ───
    const agentsByProvider: Record<string, number> = {};
    let demoAgents = 0;
    AGENT_REGISTRY.forEach(agent => {
      const label = AGENT_PROVIDER_CONFIG[agent.provider ?? 'aws']?.label ?? 'Unknown';
      agentsByProvider[label] = (agentsByProvider[label] ?? 0) + 1;
      demoAgents += 1;
    });

    let liveAgents = 0;
    deployments.forEach(d => {
      const templateId = d.template_id?.toLowerCase() ?? '';
      let provider = 'AWS';
      if (templateId.includes('claude') || templateId.includes('anthropic')) {
        provider = 'Anthropic';
      } else if (templateId.includes('openai') || templateId.includes('gpt')) {
        provider = 'OpenAI';
      }
      agentsByProvider[provider] = (agentsByProvider[provider] ?? 0) + 1;
      liveAgents += 1;
    });

    const agentTotal = demoAgents + liveAgents;
    // An agent share can only be scored when NO part of the denominator is
    // fabricated. While the demo registry contributes, the axis stays unscored.
    const isAgentInventoryLive = demoAgents === 0 && liveAgents > 0;

    // ─── Per-axis provider rows. No union of the two disjoint provider sets. ───
    const modelRows: ProviderConcentration[] = Object.entries(modelsByProvider)
      .map(([provider, count]) => ({
        provider,
        color: providerColor(provider),
        axis: 'models' as AxisKind,
        share: buildShare(count, modelTotal, isCatalogLive),
        capabilities: CAPABILITY_ORDER.filter(cap => providerCapabilities[provider]?.has(cap)),
        exitStrategy: lookupExitStrategy(provider),
      }))
      .sort((a, b) => b.share.count - a.share.count || a.provider.localeCompare(b.provider));

    const agentRows: ProviderConcentration[] = Object.entries(agentsByProvider)
      .map(([provider, count]) => ({
        provider,
        color: providerColor(provider),
        axis: 'agents' as AxisKind,
        share: buildShare(count, agentTotal, isAgentInventoryLive),
        capabilities: [], // agents expose no modality data
        exitStrategy: lookupExitStrategy(provider),
      }))
      .sort((a, b) => b.share.count - a.share.count || a.provider.localeCompare(b.provider));

    // ─── Capability axis: model-only, real modalities, accumulated ───
    const capRows: CapabilityConcentration[] = CAPABILITY_ORDER.map(capability => {
      const population = capabilityPopulation[capability];
      const providers: CapabilityProviderShare[] = Object.entries(capabilityCounts[capability])
        .map(([name, count]) => ({
          name,
          count,
          exactPct: population > 0 ? (count / population) * 100 : 0,
          pct: population > 0 ? Math.round((count / population) * 100) : 0,
          color: providerColor(name),
        }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

      let unscoredReason: UnscoredReason | null = null;
      if (population === 0) unscoredReason = 'no-inventory';
      else if (!isCatalogLive) unscoredReason = 'demo-inventory';
      else if (population < MIN_POPULATION_FOR_SEVERITY) unscoredReason = 'population-too-small';

      const leader = providers[0];
      return {
        capability,
        label: capabilityLabels[capability],
        population,
        providers,
        top: leader ? { name: leader.name, count: leader.count, pct: leader.pct } : null,
        level: !unscoredReason && leader ? getConcentrationLevel(leader.exactPct) : null,
        unscoredReason,
      };
    });

    // ─── Alerts. Only from scored (live, sufficiently populated) axes. ───
    const riskAlerts: RiskAlert[] = [];

    // USAGE axis first — it is the dependency measurement R.5.2 asks for, so it leads.
    // Gated on `usage.live`, and the denominator is inside the message because a share
    // without its denominator is not a measurement. No fixture input touches this string.
    if (usage.live && usage.tier && usage.topProvider && usage.topSharePct !== null) {
      if (usage.tier === 'critical' || usage.tier === 'high') {
        riskAlerts.push({
          level: usage.tier,
          message:
            `${usage.topProvider} served ${formatPct(usage.topSharePct)} of ` +
            `${usage.denominator} measured invocations over ${usage.windowHours}h — ` +
            (usage.tier === 'critical'
              ? 'single-vendor usage dependency'
              : 'concentrated usage dependency') +
            (usage.floorReasons.length > 0 ? ' (floor; see window caveat)' : ''),
          provenance: 'live-usage',
        });
      }
    }

    modelRows.forEach(row => {
      if (row.share.level === 'critical') {
        riskAlerts.push({
          level: 'critical',
          message: `${row.provider} is available as ${formatShare(row.share)} of the ${modelTotal}-model catalog (${row.share.count} models) — catalog availability, not usage dependency`,
          provenance: 'live-models',
        });
      } else if (row.share.level === 'high') {
        riskAlerts.push({
          level: 'high',
          message: `${row.provider} is available as ${formatShare(row.share)} of the ${modelTotal}-model catalog (${row.share.count} models) — catalog availability, not usage dependency`,
          provenance: 'live-models',
        });
      }
    });

    capRows.forEach(cap => {
      if (!cap.top || (cap.level !== 'critical' && cap.level !== 'high')) return;
      riskAlerts.push({
        level: cap.level,
        message: `${cap.top.name} supplies ${cap.top.pct}% of ${cap.label.toLowerCase()} models (${cap.top.count} of ${cap.population}) — capability single-sourced`,
        provenance: 'live-models',
      });
    });

    // ─── Exit-strategy advisories. SEEDED, and never a severity finding. ───
    //
    // The trigger (a live >=30% catalog share) and the provider name are real Bedrock
    // data, but the ASSERTION — "this vendor has no exit strategy" — comes from
    // EXIT_STRATEGY_RECORDS, a nine-key literal below. Three things follow:
    //
    //  * `level` is 'medium', not 'high'. These rows are carried for inspection, and
    //    `summarizeAlerts` excludes every seeded alert from the count regardless, but
    //    a fixture should not even be labelled with a high-risk severity.
    //  * The wording is about the REGISTER, not about the estate. The old string read
    //    "No exit strategy on file for Meta (33% of model catalog)", which reads as a
    //    finding about the customer's vendor management. Nobody reviewed Meta. The
    //    status was typed into a literal in this file.
    //  * The seeded part is labelled AT THE NUMBER, not only in a banner header.
    modelRows.forEach(row => {
      if (
        row.exitStrategy === 'none' &&
        row.share.level !== null &&
        row.share.exactPct !== null &&
        row.share.exactPct >= MEDIUM_THRESHOLD
      ) {
        riskAlerts.push({
          level: 'medium',
          message:
            `Demo exit-strategy register carries "no exit strategy" [seeded] for ${row.provider}, ` +
            `whose live catalog share is ${formatShare(row.share)} of ${modelTotal} models [measured]. ` +
            'No exit-strategy system of record is connected, so this is not a finding about this estate.',
          provenance: 'demo',
        });
      }
    });

    // Severity ordering and the seeded/measured split both happen in
    // `summarizeAlerts` — see concentrationDerive. Sorting here as well would make the
    // render order depend on which of two places ran last.

    return {
      modelConcentrations: modelRows,
      agentConcentrations: agentRows,
      capabilityConcentrations: capRows,
      alerts: riskAlerts,
      totalModels: modelTotal,
      totalAgents: agentTotal,
      demoAgentCount: demoAgents,
      liveAgentCount: liveAgents,
      agentInventoryIsLive: isAgentInventoryLive,
      modelsWithNoMappedCapability: unmappedModels,
      catalogLive: isCatalogLive,
    };
  }, [deployments, modelCatalog, usage]);

  // Gate is `loading && !data`, never bare `loading`: a background refetch must not blank
  // a panel that already holds measured data back to a skeleton.
  if (loading && !modelCatalog && !usageResp) {
    return (
      <div className={`bg-white rounded-xl border border-slate-200 p-6 ${className}`}>
        <div className="animate-pulse space-y-4">
          <div className="h-5 bg-slate-200 rounded w-48" />
          <div className="h-32 bg-slate-100 rounded" />
        </div>
      </div>
    );
  }

  /**
   * The severity headline, the rendered rows and the provenance pills, all from one
   * pure function so they cannot disagree with each other.
   *
   * What changed: `highRiskCount` used to be a bare filter on `level` over the whole
   * alert list, with no provenance test, so the seeded exit-strategy alert could turn
   * the banner rose and print a "High-Risk Concentration Detected" that was a literal
   * in this file. `summary.highRiskCount` counts measured alerts only, and
   * `summary.visible` always contains every counted alert — so the previous failure
   * mode of counting a row that had collapsed into "+N more" cannot recur.
   */
  const summary = summarizeAlerts(alerts, VISIBLE_ALERT_ROWS);
  const highRiskCount = summary.highRiskCount;
  const scoredCapabilities = capabilityConcentrations.filter(c => c.level !== null).length;

  // Vendors appearing in the exit-strategy register, with each axis kept separate.
  const exitRegister = Array.from(
    new Map(
      [...modelConcentrations, ...agentConcentrations].map(row => [row.provider, row])
    ).keys()
  ).map(provider => {
    const modelRow = modelConcentrations.find(r => r.provider === provider) ?? null;
    const agentRow = agentConcentrations.find(r => r.provider === provider) ?? null;
    return {
      provider,
      color: (modelRow ?? agentRow)?.color ?? '#6366f1',
      modelShare: modelRow?.share ?? null,
      agentShare: agentRow?.share ?? null,
      exitStrategy: lookupExitStrategy(provider),
    };
  });

  const renderProviderRow = (row: ProviderConcentration) => {
    const rowKey = `${row.axis}:${row.provider}`;
    const isExpanded = expandedProvider === rowKey;
    const unitLabel = row.axis === 'models' ? 'models' : 'agents';

    return (
      <div key={rowKey}>
        <button
          onClick={() => setExpandedProvider(isExpanded ? null : rowKey)}
          className="w-full px-4 py-3 hover:bg-slate-50/50 transition-colors text-left"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-3 h-3 rounded" style={{ backgroundColor: row.color }} />
              <div>
                <div className="text-xs font-medium text-slate-900">{row.provider}</div>
                <div className="text-[10px] text-slate-500">
                  {row.share.count} of {row.share.total} {unitLabel}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <ShareChip share={row.share} />
              <Icon
                name={isExpanded ? 'chevron-up' : 'chevron-down'}
                className="w-3.5 h-3.5 text-slate-400"
              />
            </div>
          </div>

          {/* Single-axis bar. Width uses the unrounded share. */}
          <div className="mt-2 flex items-center gap-2">
            <span className="text-[9px] text-slate-400 w-12 capitalize">{unitLabel}</span>
            <div className="flex-1 h-1.5 bg-slate-100 rounded-full overflow-hidden">
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: `${Math.min(100, Math.max(0, row.share.exactPct ?? 0))}%`,
                  backgroundColor: row.color,
                }}
              />
            </div>
            <span className="text-[9px] text-slate-500 w-10 text-right">{formatShare(row.share)}</span>
          </div>
        </button>

        {isExpanded && (
          <div className="px-4 pb-3 bg-slate-50/30">
            <div className="grid grid-cols-2 gap-3 text-[10px]">
              <div>
                <div className="text-slate-500 mb-1">
                  Capabilities {row.axis === 'models' ? '(from model output modalities)' : ''}
                </div>
                {row.capabilities.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {row.capabilities.map(cap => (
                      <span key={cap} className="px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded">
                        {capabilityLabels[cap]}
                      </span>
                    ))}
                  </div>
                ) : (
                  <span className="text-slate-400">
                    {row.axis === 'agents'
                      ? 'Not applicable — agents carry no modality data'
                      : 'No output modality reported'}
                  </span>
                )}
              </div>
              <div>
                <div className="text-slate-500 mb-1">Exit Strategy</div>
                <span
                  className={`px-2 py-0.5 rounded ${exitStrategyColors[row.exitStrategy].bg} ${exitStrategyColors[row.exitStrategy].text}`}
                  title={exitStrategyColors[row.exitStrategy].help}
                >
                  {exitStrategyColors[row.exitStrategy].label}
                </span>
              </div>
            </div>
            {row.share.unscoredReason && (
              <p className="text-[10px] text-slate-500 mt-2">
                Share shown but not scored: {unscoredReasonLabels[row.share.unscoredReason]}.
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={`space-y-4 ${className}`}>
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-rose-400 to-rose-500 flex items-center justify-center">
            <Icon name="chart-bar" className="w-4 h-4 text-white" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Concentration Risk Analysis</h3>
            <p className="text-[10px] text-slate-500">
              Usage dependency, catalog availability and agent share are measured separately
              and never combined
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {/* Usage axis badge. `usage.badge` is 'pending' while in flight, 'live' only
              when a denominator was measured, 'demo' otherwise — so a failed read can
              never sit under a Live pill. */}
          {usage.badge === 'pending' ? (
            <PendingDataBadge api="GET /govern/models/invocations" />
          ) : usage.badge === 'live' ? (
            <LiveDataBadge
              source="CloudWatch Logs Insights"
              detail={`Usage dependency from ${usage.denominator} measured Bedrock invocations over ${usage.windowHours}h`}
            />
          ) : (
            <MockDataBadge integration="Enable Bedrock model-invocation logging to CloudWatch" />
          )}
          {liveDataAvailable ? (
            <LiveDataBadge source="Bedrock" detail="Model catalog from AWS Bedrock ListFoundationModels (catalog axis only)" />
          ) : (
            <MockDataBadge integration="Enable AWS Bedrock integration" />
          )}
          {/* Concentration is a share, so a missing region distorts it in both directions at
              once: the denominator shrinks, and a provider present only in that region drops
              out entirely. A share is more misleading under partial coverage than a count. */}
          {liveDataAvailable && (
            <RegionCoverageBadge regions={modelCatalog?.regions} noun="The model-share denominator" />
          )}
        </div>
      </div>

      {/* Alerts Banner */}
      {alerts.length > 0 ? (
        <div className={`rounded-lg border p-3 ${highRiskCount > 0 ? 'bg-rose-50 border-rose-200' : 'bg-amber-50 border-amber-200'}`}>
          <div className="flex items-start gap-2">
            <Icon
              name={highRiskCount > 0 ? 'exclamation-triangle' : 'bell-alert'}
              className={`w-4 h-4 mt-0.5 ${highRiskCount > 0 ? 'text-rose-600' : 'text-amber-600'}`}
            />
            <div className="flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <div className={`text-xs font-semibold ${highRiskCount > 0 ? 'text-rose-800' : 'text-amber-800'}`}>
                  {highRiskCount > 0
                    ? `${highRiskCount} High-Risk Concentration${highRiskCount !== 1 ? 's' : ''} Measured`
                    : 'No high-risk concentration measured · advisories below'}
                </div>
                {/*
                  Pills describe what is ON SCREEN. Previously a "Demo" pill and a green
                  "Live (Bedrock)" pill both rendered unconditionally, side by side, which
                  misled a reader in both directions at once: it implied a measured alert
                  might be seeded, and that a seeded one might be live. Both are now gated
                  on the provenance actually present in `summary.visible`.
                */}
                {summary.showSeededPill && (
                  <MockDataBadge integration="One or more advisories below are seeded fixtures — excluded from the count" />
                )}
                {summary.showLivePill && catalogLive && (
                  <LiveDataBadge source="Bedrock" detail="The counted alerts are computed from live Bedrock data" />
                )}
              </div>
              <ul className="mt-1 space-y-0.5">
                {summary.visible.map((alert, i) => {
                  const seeded = alert.provenance === 'demo';
                  return (
                    <li
                      key={i}
                      className={`text-[10px] ${
                        seeded
                          ? 'text-slate-600'
                          : alert.level === 'critical'
                            ? 'text-rose-700'
                            : 'text-amber-700'
                      }`}
                    >
                      {alert.message}
                      {/* Three-way, not a two-way ternary: a 'live-usage' alert must not be
                          labelled "demo input" by falling through the else arm. */}
                      <span className="text-slate-500 ml-1">
                        [
                        {alert.provenance === 'live-usage'
                          ? 'measured usage'
                          : alert.provenance === 'live-models'
                            ? 'live model catalog'
                            : 'demo input · not counted'}
                        ]
                      </span>
                    </li>
                  );
                })}
                {summary.hiddenCount > 0 && (
                  /*
                    Self-describing, because the previous "+N more alerts" could hide a row
                    that was still being counted in the red headline. `summarizeAlerts`
                    guarantees nothing counted is ever hidden, and this row states the
                    provenance mix so the claim is checkable on screen rather than trusted.
                  */
                  <li className="text-[10px] text-slate-500">
                    +{summary.hiddenCount} more advisor{summary.hiddenCount !== 1 ? 'ies' : 'y'}
                    {summary.hiddenSeededCount > 0 && ` (${summary.hiddenSeededCount} seeded)`}
                    {' '}— none of them counted in the headline above.
                  </li>
                )}
              </ul>
              {summary.seeded.length === 0 ? (
                <p className="text-[10px] text-slate-500 mt-1">
                  Every alert above is measured. The demo agent inventory and the
                  exit-strategy fixture are excluded from alerting.
                </p>
              ) : (
                <p className="text-[10px] text-slate-500 mt-1">
                  {summary.seeded.length} seeded advisor{summary.seeded.length !== 1 ? 'ies are' : 'y is'} shown
                  for inspection and excluded from the {highRiskCount}-alert count. A fixture
                  cannot raise a severity on this card.
                </p>
              )}
            </div>
          </div>
        </div>
      ) : usage.measured ? (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
          <div className="flex items-start gap-2">
            <Icon name="check-circle" className="w-4 h-4 mt-0.5 text-emerald-600" />
            <div className="flex-1">
              <div className="text-xs font-semibold text-emerald-800">No scored concentration alerts</div>
              <p className="text-[10px] text-emerald-700 mt-0.5">
                {usage.live
                  ? `No vendor exceeds ${HIGH_THRESHOLD}% of the ${usage.denominator} measured invocations in the last ${usage.windowHours}h.`
                  : `The ${usage.windowHours}h window held no attributable invocation, so no usage dependency could be scored.`}
                {' '}
                {catalogLive
                  ? `Separately, no vendor exceeds ${HIGH_THRESHOLD}% of the ${totalModels}-model catalog, and ${scoredCapabilities} of ${capabilityConcentrations.length} capability buckets were large enough to score.`
                  : 'The live model catalog is unavailable, so no catalog share could be scored.'}
                {' '}The agent inventory is demo data and is excluded from alerting.
              </p>
            </div>
          </div>
        </div>
      ) : (
        /* NOT ASSESSED. The usage read did not answer, so "no alerts" is not a clean bill
           of health — it is an absence of measurement, and must not be emerald. Without
           this explicit arm the ternary above falls through to its own opposite. */
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
          <div className="flex items-start gap-2">
            <Icon name="information-circle" className="w-4 h-4 mt-0.5 text-slate-500" />
            <div className="flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <div className="text-xs font-semibold text-slate-700">
                  Usage concentration NOT ASSESSED
                </div>
                {usage.badge === 'pending' ? (
                  <PendingDataBadge api="GET /govern/models/invocations" />
                ) : (
                  <MockDataBadge integration="Enable Bedrock model-invocation logging to CloudWatch" />
                )}
              </div>
              <p className="text-[10px] text-slate-600 mt-0.5">
                The invocation read did not answer, so no usage dependency was measured.
                This is not a finding that concentration is low.
                {usage.note ? ` ${usage.note}` : ''}
              </p>
            </div>
          </div>
        </div>
      )}

      {/*
        USAGE DEPENDENCY — the HKMA ART R.5.2 figure.

        Rendered above the catalog axis because it is the one that answers "who are we
        relying on". Deliberately a sibling panel to the catalog share below: the two are
        never averaged or blended, and the pp gap between them is printed as its own
        finding.
      */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/50">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h4 className="text-xs font-semibold text-slate-800">
              Usage Dependency · share of measured Bedrock invocations
            </h4>
            {usage.badge === 'pending' ? (
              <PendingDataBadge api="GET /govern/models/invocations" />
            ) : usage.badge === 'live' ? (
              <LiveDataBadge
                source="CloudWatch Logs Insights"
                detail={usage.source ?? '/aws/bedrock/model-invocations'}
              />
            ) : (
              <MockDataBadge integration="Enable Bedrock model-invocation logging to CloudWatch" />
            )}
          </div>
          <p className="text-[10px] text-slate-500 mt-0.5">
            What this estate actually called. Distinct from the catalog availability share
            below, which measures what Bedrock <em>offers</em>; a vendor publishing many
            models you never call is not a dependency. The two are never combined.
          </p>
        </div>

        {usage.measured ? (
          <div className="p-4 space-y-3">
            {/* Headline tier. `tierStyle(null)` is the explicit NOT ASSESSED arm — slate,
                never emerald, so an unmeasured tier cannot read as a clean result. */}
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-baseline gap-2">
                <span className="text-2xl font-semibold text-slate-900">
                  {formatPct(usage.topSharePct)}
                </span>
                <span className="text-xs text-slate-600">
                  {usage.topProvider ?? 'no vendor attributed'}
                </span>
              </div>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-medium capitalize ${tierStyle(usage.tier).bg} ${tierStyle(usage.tier).text}`}
                title={
                  usage.tier
                    ? `Tiered from a measured ${formatPct(usage.topSharePct)} usage share (critical >=${CRITICAL_THRESHOLD}%, high >=${HIGH_THRESHOLD}%, medium >=${MEDIUM_THRESHOLD}%)`
                    : 'NOT ASSESSED — no tier was assigned, which is not a finding of low concentration'
                }
              >
                {tierStyle(usage.tier).label}
              </span>
            </div>

            {/* THE DENOMINATOR. A share is only honest with this visible. */}
            <p className="text-[10px] text-slate-600">
              Denominator:{' '}
              <span className="font-medium text-slate-800">
                {usage.denominator ?? '—'} attributed invocation
                {usage.denominator === 1 ? '' : 's'}
              </span>{' '}
              over {usage.windowHours}h
              {usage.totalInvocations !== null && (
                <> · {usage.totalInvocations} invocation{usage.totalInvocations === 1 ? '' : 's'} seen</>
              )}
              {usage.unattributable !== null && usage.unattributable > 0 && (
                <>
                  {' '}· <span className="text-amber-700">{usage.unattributable} excluded</span> from the
                  denominator (no vendor namespace in the model id
                  {usage.unattributableModelIds.length > 0
                    ? `: ${usage.unattributableModelIds.join(', ')}`
                    : ''}
                  ) — excluded, not bucketed into a vendor
                </>
              )}
            </p>

            {/* FLOOR disclosure. Rendered whenever the counts are a lower bound. */}
            {usage.floorReasons.length > 0 && (
              <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5">
                <div className="flex items-center gap-1 text-[10px] font-medium text-amber-800">
                  <Icon name="exclamation-triangle" className="w-3 h-3" />
                  These counts are a FLOOR
                </div>
                <ul className="mt-0.5 space-y-0.5">
                  {usage.floorReasons.map((reason, i) => (
                    <li key={i} className="text-[10px] text-amber-700">
                      {reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Per-vendor rows. Own denominator, own tiers. */}
            {usage.providers.length > 0 ? (
              <div className="divide-y divide-slate-100">
                {usage.providers.map(p => (
                  <div key={p.namespace} className="py-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <div
                          className="w-2.5 h-2.5 rounded shrink-0"
                          style={{ backgroundColor: providerColor(p.provider) }}
                        />
                        <span className="text-xs font-medium text-slate-900 truncate">
                          {p.provider}
                        </span>
                        {!p.labelMapped && (
                          <span
                            className="text-[9px] px-1 py-0.5 rounded bg-slate-100 text-slate-500"
                            title={`"${p.namespace}" is not a provider name in the live model catalog, so this label is the raw Bedrock namespace rather than a confirmed vendor name. The grouping is still correct — only the display name is unconfirmed.`}
                          >
                            unmapped label
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-[10px] text-slate-500">
                          {p.invocations} of {usage.denominator}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-medium ${tierStyle(p.tier).bg} ${tierStyle(p.tier).text}`}
                        >
                          {formatPct(p.sharePct)} · {tierStyle(p.tier).label}
                        </span>
                      </div>
                    </div>
                    <div className="mt-1.5 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${Math.min(100, Math.max(0, p.sharePct ?? 0))}%`,
                          backgroundColor: providerColor(p.provider),
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[10px] text-slate-500">
                No invocation in this window resolved to a vendor namespace, so no usage
                share exists. This is not a finding of zero concentration.
              </p>
            )}

            {/* The two-axis gap — the finding this card previously hid. */}
            {usage.topProvider !== null &&
              usage.topSharePct !== null &&
              (() => {
                const catalogRow = modelConcentrations.find(r => r.provider === usage.topProvider);
                const catalogPct = catalogRow?.share.exactPct ?? null;
                const gap = shareGapPp(catalogPct, usage.topSharePct);
                if (gap === null || catalogRow === undefined) return null;
                return (
                  <p className="text-[10px] text-slate-600 border-t border-slate-100 pt-2">
                    {usage.topProvider} holds{' '}
                    <span className="font-medium">{formatShare(catalogRow.share)}</span> of the
                    catalog ({catalogRow.share.count} of {totalModels} models, tier{' '}
                    {catalogRow.share.level ?? 'not scored'}) but served{' '}
                    <span className="font-medium">{formatPct(usage.topSharePct)}</span> of measured
                    invocations (tier {usage.tier ?? 'NOT ASSESSED'}) — a{' '}
                    <span className="font-medium">
                      {gap > 0 ? '+' : ''}
                      {gap}pp
                    </span>{' '}
                    gap. Catalog availability is not dependency; both are shown, neither is
                    averaged into the other.
                  </p>
                );
              })()}

            {/* Scope caveat — provider, not per-agent. */}
            <button
              onClick={() => setUsageExpanded(!usageExpanded)}
              className="flex items-center gap-1 text-[10px] text-slate-500 hover:text-slate-700"
            >
              <Icon
                name={usageExpanded ? 'chevron-up' : 'chevron-down'}
                className="w-3 h-3"
              />
              What this number does and does not say
            </button>
            {usageExpanded && (
              <div className="rounded border border-slate-200 bg-slate-50 px-2.5 py-2 space-y-1">
                {usage.agentAttribution && (
                  <p className="text-[10px] text-slate-600">{usage.agentAttribution}</p>
                )}
                <p className="text-[10px] text-slate-600">
                  Grouping is performed in the backend from each model id&apos;s Bedrock vendor
                  namespace, after stripping the ARN prefix and any cross-region inference
                  prefix (<code>us.</code>, <code>eu.</code>, <code>apac.</code>,{' '}
                  <code>global.</code>). Identifiers with no vendor namespace — provisioned
                  and custom models — are excluded from the denominator rather than bucketed.
                </p>
                <p className="text-[10px] text-slate-600">
                  A tier is assigned only above{' '}
                  {usageResp?.usage_concentration?.min_invocations_for_tier ?? 10} attributed
                  invocations; below that a share is a denominator artifact, not a finding.
                </p>
                {usage.note && <p className="text-[10px] text-slate-500">{usage.note}</p>}
              </div>
            )}
          </div>
        ) : (
          /* NOT MEASURED — explicit arm, slate, no percentage, no tier. */
          <div className="px-4 py-6 text-center">
            <Icon name="information-circle" className="w-5 h-5 text-slate-300 mx-auto" />
            <p className="text-[10px] font-medium text-slate-600 mt-1">
              Usage dependency NOT ASSESSED
            </p>
            <p className="text-[10px] text-slate-500 mt-0.5 max-w-md mx-auto">
              {usage.badge === 'pending'
                ? 'Reading /aws/bedrock/model-invocations…'
                : 'The invocation read did not answer, so no share and no tier were computed. An unmeasured dependency is not a low one.'}
              {usage.note ? ` ${usage.note}` : ''}
            </p>
          </div>
        )}
      </div>

      {/* Main Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Vendor Dependency - two separate axes, never merged */}
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/50">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-slate-800">
                Catalog Availability &amp; Agent Inventory
              </h4>
              <MockDataBadge integration="Agent counts from demo registry — connect deployment inventory" />
            </div>
            {/* This panel deliberately no longer says "Dependency". It answers "what is
                available / what is registered", not "what are we relying on" — that is the
                Usage Dependency panel above. Mislabelling catalog share as dependency is
                the defect this card shipped. */}
            <p className="text-[10px] text-slate-500 mt-0.5">
              Availability and inventory, <strong>not</strong> usage dependency. Two separate
              denominators: catalog share is out of {totalModels} catalog models; agent share
              is out of {totalAgents} inventory agents. Neither is combined with the measured
              usage share above.
            </p>
          </div>

          <div className="max-h-80 overflow-y-auto">
            {/* Model axis */}
            <div className="px-4 py-2 bg-slate-50/70 border-b border-slate-100 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide">
                Model providers · share of {totalModels} models
              </span>
              {catalogLive ? (
                <LiveDataBadge source="Bedrock" detail="ListFoundationModels" />
              ) : (
                <MockDataBadge integration="Enable AWS Bedrock integration" />
              )}
            </div>
            {modelConcentrations.length > 0 ? (
              <div className="divide-y divide-slate-100">
                {modelConcentrations.map(renderProviderRow)}
              </div>
            ) : (
              <div className="px-4 py-6 text-center">
                <Icon name="exclamation-circle" className="w-5 h-5 text-slate-300 mx-auto" />
                <p className="text-[10px] text-slate-500 mt-1">
                  Model catalog unavailable — no model share can be computed.
                </p>
              </div>
            )}

            {/* Agent axis */}
            <div className="px-4 py-2 bg-slate-50/70 border-y border-slate-100 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide">
                Agent providers · share of {totalAgents} agents
              </span>
              <MockDataBadge integration="Agent inventory is demo data — connect deployment inventory" />
            </div>
            {agentConcentrations.length > 0 ? (
              <>
                {!agentInventoryIsLive && (
                  <p className="px-4 pt-2 text-[10px] text-slate-500">
                    {demoAgentCount} demo agent{demoAgentCount !== 1 ? 's' : ''} and {liveAgentCount} live
                    deployment{liveAgentCount !== 1 ? 's' : ''}. Shares are shown for transparency but are
                    not scored while any part of the denominator is demo data.
                  </p>
                )}
                <div className="divide-y divide-slate-100">
                  {agentConcentrations.map(renderProviderRow)}
                </div>
              </>
            ) : (
              <div className="px-4 py-6 text-center">
                <Icon name="exclamation-circle" className="w-5 h-5 text-slate-300 mx-auto" />
                <p className="text-[10px] text-slate-500 mt-1">
                  No agent inventory — no agent share can be computed.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Concentration by Capability - model-only */}
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/50">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-slate-800">Concentration by Capability</h4>
              {catalogLive ? (
                <LiveDataBadge source="Bedrock" detail="Capability shares derived from each model's output_modalities" />
              ) : (
                <MockDataBadge integration="Enable AWS Bedrock integration" />
              )}
            </div>
            <p className="text-[10px] text-slate-500 mt-0.5">
              Model-only — attributed per model from its real output modalities. Agents are excluded
              because they report no modality data.
              {modelsWithNoMappedCapability > 0 && (
                <> {modelsWithNoMappedCapability} model{modelsWithNoMappedCapability !== 1 ? 's' : ''} reported
                no recognized output modality and {modelsWithNoMappedCapability !== 1 ? 'are' : 'is'} excluded.</>
              )}
            </p>
          </div>
          <div className="p-4 space-y-4">
            {capabilityConcentrations.map(cap => {
              const colors = cap.level ? concentrationColors[cap.level] : unscoredColors;
              return (
                <div key={cap.capability}>
                  <div className="flex items-center justify-between mb-2 gap-2">
                    <div className="flex items-center gap-2">
                      <Icon name={capabilityIcons[cap.capability]} className="w-3.5 h-3.5 text-slate-400" />
                      <span className="text-xs font-medium text-slate-700">{cap.label}</span>
                      <span className="text-[10px] text-slate-400">{cap.population} models</span>
                    </div>
                    {cap.top ? (
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-medium ${colors.bg} ${colors.text}`}
                        title={
                          cap.unscoredReason
                            ? `Not scored: ${unscoredReasonLabels[cap.unscoredReason]}`
                            : `${cap.top.name} leads this capability`
                        }
                      >
                        {cap.top.name}: {cap.top.pct}% ({cap.top.count}/{cap.population})
                        {cap.unscoredReason ? ' · not scored' : ''}
                      </span>
                    ) : (
                      <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${unscoredColors.bg} ${unscoredColors.text}`}>
                        No models
                      </span>
                    )}
                  </div>

                  {cap.population > 0 ? (
                    <>
                      {/* Stacked bar - widths use unrounded shares so they sum to 100% */}
                      <div className="h-4 bg-slate-100 rounded-full overflow-hidden flex">
                        {cap.providers.map(p => (
                          <div
                            key={p.name}
                            className="h-full transition-all relative"
                            style={{ width: `${p.exactPct}%`, backgroundColor: p.color }}
                            title={`${p.name}: ${p.count} of ${cap.population} models (${formatCapabilityShare(p)})`}
                          >
                            {p.pct >= 15 && (
                              <span className="absolute inset-0 flex items-center justify-center text-[8px] text-white font-medium">
                                {p.pct}%
                              </span>
                            )}
                          </div>
                        ))}
                      </div>

                      {/* Legend */}
                      <div className="flex flex-wrap gap-2 mt-1.5">
                        {cap.providers.slice(0, 4).map(p => (
                          <div key={p.name} className="flex items-center gap-1 text-[9px] text-slate-500">
                            <div className="w-2 h-2 rounded" style={{ backgroundColor: p.color }} />
                            {p.name} {p.count}/{cap.population}
                          </div>
                        ))}
                        {cap.providers.length > 4 && (
                          <span className="text-[9px] text-slate-400">
                            +{cap.providers.length - 4} more
                          </span>
                        )}
                      </div>
                      {cap.unscoredReason && (
                        <p className="text-[9px] text-slate-400 mt-1">
                          Not scored: {unscoredReasonLabels[cap.unscoredReason]}.
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="text-[10px] text-slate-400">
                      {totalModels === 0
                        ? 'Model catalog unavailable — capability shares cannot be computed.'
                        : 'No models in the catalog emit this output modality.'}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Exit Strategy Summary - Collapsible */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <button
          onClick={() => setExitStrategyExpanded(!exitStrategyExpanded)}
          className="w-full px-4 py-3 flex items-center justify-between bg-slate-50/50 hover:bg-slate-100 transition-colors"
        >
          <div>
            <div className="flex items-center gap-2">
              <h4 className="text-xs font-semibold text-slate-800 text-left">Exit Strategy Status</h4>
              <MockDataBadge integration="Exit-strategy status from a governance system of record (not connected)" />
            </div>
            <p className="text-[10px] text-slate-500 mt-0.5 text-left">
              Vendor migration readiness. "No record" means untracked, not that no exit strategy exists.
            </p>
          </div>
          <Icon name={exitStrategyExpanded ? 'chevron-up' : 'chevron-down'} className="w-4 h-4 text-slate-400" />
        </button>
        {exitStrategyExpanded && (
          <div className="overflow-x-auto border-t border-slate-100">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/30">
                  <th scope="col" className="text-left px-4 py-2 font-medium text-slate-600">Vendor</th>
                  <th scope="col" className="text-left px-4 py-2 font-medium text-slate-600">
                    Model share
                    <span className="block text-[9px] font-normal text-slate-400">of {totalModels} models</span>
                  </th>
                  <th scope="col" className="text-left px-4 py-2 font-medium text-slate-600">
                    Agent share
                    <span className="block text-[9px] font-normal text-slate-400">of {totalAgents} demo agents</span>
                  </th>
                  <th scope="col" className="text-left px-4 py-2 font-medium text-slate-600">Exit Strategy</th>
                  <th scope="col" className="text-left px-4 py-2 font-medium text-slate-600">Model-share Risk</th>
                  <th scope="col" className="text-left px-4 py-2 font-medium text-slate-600">Recommended Action</th>
                </tr>
              </thead>
              <tbody>
                {exitRegister.map(entry => {
                  const exitColors = exitStrategyColors[entry.exitStrategy];
                  const modelLevel = entry.modelShare?.level ?? null;
                  const riskColors = modelLevel ? concentrationColors[modelLevel] : unscoredColors;
                  const modelPct = entry.modelShare?.exactPct ?? null;

                  let recommendation = 'Monitor';
                  if (entry.exitStrategy === 'unknown') {
                    recommendation = 'Establish exit-strategy record';
                  } else if (entry.exitStrategy === 'none' && modelPct !== null && modelPct >= 30) {
                    recommendation = 'Document exit strategy';
                  } else if (modelPct !== null && modelPct >= 70) {
                    recommendation = 'Diversify dependencies';
                  } else if (modelPct !== null && modelPct >= 50) {
                    recommendation = 'Evaluate alternatives';
                  } else if (entry.exitStrategy !== 'documented') {
                    recommendation = 'Document migration path';
                  }

                  return (
                    <tr key={entry.provider} className="border-b border-slate-50 hover:bg-slate-50/50">
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          <div className="w-2.5 h-2.5 rounded" style={{ backgroundColor: entry.color }} />
                          <span className="font-medium text-slate-900">{entry.provider}</span>
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        {entry.modelShare ? (
                          <>
                            <span className="text-slate-600">{formatShare(entry.modelShare)}</span>
                            <span className="text-slate-400 ml-1">
                              ({entry.modelShare.count} model{entry.modelShare.count !== 1 ? 's' : ''})
                            </span>
                          </>
                        ) : (
                          <span className="text-slate-400" title="No presence on the model axis">—</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        {entry.agentShare ? (
                          <>
                            <span className="text-slate-600">{formatShare(entry.agentShare)}</span>
                            <span className="text-slate-400 ml-1">
                              ({entry.agentShare.count} demo agent{entry.agentShare.count !== 1 ? 's' : ''})
                            </span>
                          </>
                        ) : (
                          <span className="text-slate-400" title="No presence on the agent axis">—</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-medium ${exitColors.bg} ${exitColors.text}`}
                          title={exitColors.help}
                        >
                          {exitColors.label}
                        </span>
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-medium capitalize ${riskColors.bg} ${riskColors.text}`}
                          title={
                            modelLevel
                              ? `Scored from ${formatShare(entry.modelShare!)} of the live model catalog`
                              : 'Not scored — no live model share available'
                          }
                        >
                          {modelLevel ?? 'not scored'}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{recommendation}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

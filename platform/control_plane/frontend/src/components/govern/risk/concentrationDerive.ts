/**
 * concentrationDerive — the two concentration axes, and the read states each can be in.
 *
 * THE DEFECT
 * ----------
 * `ConcentrationRiskCard` rendered "Amazon 17.1%" as third-party concentration. That
 * number is Amazon's slice of the Bedrock foundation-model CATALOG — 21 of 123 models
 * across 18 providers — i.e. what AWS OFFERS in this region. It is not dependency. A
 * vendor publishing many models you never call is not a concentration risk.
 *
 * Measured on the live account 2026-10-23, the dependency number is:
 *
 *     catalog availability   Amazon   21 of  123 models       = 17.1%  -> tier "low"
 *     measured usage         Amazon 2194 of 2334 invocations   = 94.0%  -> tier "critical"
 *
 * A 76.9 percentage-point understatement, in the reassuring direction, on the figure
 * HKMA ART R.5.2 requires to be assessed. Under the card's own thresholds (>=70 critical,
 * >=50 high, >=30 medium) that is the full distance from the bottom tier to the top.
 *
 * WHAT CHANGED
 * ------------
 * Both axes are now rendered, labelled distinctly, and NEVER averaged, max()'d or blended
 * — they answer different questions and the gap between them is itself the finding. The
 * usage rollup is computed in the BACKEND (`govern_invocations_service.build_usage_concentration`)
 * because grouping requires three pieces of Bedrock domain knowledge — ARN-prefix
 * stripping, cross-region prefix stripping (`us.`/`eu.`/`apac.`/`global.`), and a
 * namespace->vendor map where `moonshot` and `moonshotai` are one vendor. This module
 * only adapts that payload into render states; it does no string munging of model ids.
 *
 * Extracted as pure functions because vitest here has no jsdom, so component bodies
 * cannot be rendered and these rules would otherwise be unverifiable — the established
 * pattern in this module (see `policyDriftDerive.ts`).
 */

export type ConcentrationLevel = 'low' | 'medium' | 'high' | 'critical';

/**
 * The backend `usage_concentration` envelope, declared STRUCTURALLY here rather than
 * imported from `api/client.ts`.
 *
 * `api/client.ts` is edited concurrently by other work, so this module does not depend on
 * the new fields having landed there yet. Every added field is optional, which makes the
 * existing `AwsInvocationAggregatesResponse` assignable to `InvocationAggregatesWithUsage`
 * today and keeps it assignable once the interface in `client.ts` carries them. Nothing
 * here is cast; the compiler checks the shape either way.
 */
export interface ProviderUsageShareEnvelope {
  provider: string;
  namespace: string;
  label_mapped?: boolean;
  invocations: number;
  share_pct?: number | null;
  tier?: string | null;
  model_ids?: string[];
}

export interface UsageConcentrationEnvelope {
  providers?: ProviderUsageShareEnvelope[];
  attributed_invocations?: number | null;
  total_invocations?: number | null;
  unattributable_invocations?: number | null;
  unattributable_model_ids?: string[];
  top_provider?: string | null;
  top_share_pct?: number | null;
  tier?: string | null;
  window_hours?: number;
  window_is_floor?: boolean;
  models_truncated?: boolean;
  rollup_query_measured?: boolean;
  min_invocations_for_tier?: number;
  agent_attribution?: string;
  live?: boolean;
  source?: string;
  note?: string | null;
}

export interface InvocationAggregatesWithUsage {
  window_hours?: number;
  queries_measured?: number;
  queries_attempted?: number;
  usage_concentration?: UsageConcentrationEnvelope | null;
  source?: string;
  note?: string | null;
}

/** Style bundle for a tier chip. */
export interface TierStyle {
  bg: string;
  text: string;
  border: string;
  label: string;
}

/**
 * Tier thresholds. These MIRROR `_TIER_THRESHOLDS` in
 * `backend/src/services/govern_invocations_service.py`; both sides are pinned in tests
 * because one card now renders two axes and they must tier an identical share identically.
 */
export const CRITICAL_THRESHOLD = 70;
export const HIGH_THRESHOLD = 50;
export const MEDIUM_THRESHOLD = 30;

export function getConcentrationLevel(percentage: number): ConcentrationLevel {
  if (percentage >= CRITICAL_THRESHOLD) return 'critical';
  if (percentage >= HIGH_THRESHOLD) return 'high';
  if (percentage >= MEDIUM_THRESHOLD) return 'medium';
  return 'low';
}

export const TIER_STYLES: Record<ConcentrationLevel, TierStyle> = {
  critical: { bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200', label: 'critical' },
  high: { bg: 'bg-orange-50', text: 'text-orange-700', border: 'border-orange-200', label: 'high' },
  medium: { bg: 'bg-amber-50', text: 'text-amber-700', border: 'border-amber-200', label: 'medium' },
  low: { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200', label: 'low' },
};

/**
 * The style for "we did not assess this". Slate, and the label says NOT ASSESSED in so
 * many words.
 *
 * This exists because the renderer must have no fall-through arm that lands on a
 * reassuring verdict. A ternary chain of the shape
 * `tier === 'critical' ? rose : tier === 'high' ? orange : emerald` sends BOTH "low" and
 * "we never measured" to emerald — the same pixels for opposite findings. An earlier fix
 * on this surface had to add exactly this explicit arm for the same reason.
 */
export const NOT_ASSESSED_STYLE: TierStyle = {
  bg: 'bg-slate-100',
  text: 'text-slate-600',
  border: 'border-slate-200',
  label: 'NOT ASSESSED',
};

/**
 * Tier -> style, with the unmeasured case resolved EXPLICITLY and first.
 * Never returns an emerald style for a null/unknown tier.
 */
export function tierStyle(tier: string | null | undefined): TierStyle {
  if (tier === 'critical' || tier === 'high' || tier === 'medium' || tier === 'low') {
    return TIER_STYLES[tier];
  }
  return NOT_ASSESSED_STYLE;
}

/** True only for a tier that is both known AND the reassuring end of the scale. */
export function isReassuringTier(tier: string | null | undefined): boolean {
  return tier === 'low';
}

/**
 * Format a share. A null share is UNMEASURED and renders as an em dash — never "0%",
 * which is a measured finding this code is not entitled to report.
 */
export function formatPct(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || Number.isNaN(pct)) return '—';
  if (pct > 0 && pct < 1) return '<1%';
  return `${Math.round(pct * 10) / 10}%`;
}

/** Which badge a panel is entitled to render. */
export type BadgeKind = 'live' | 'demo' | 'pending';

export interface UsageProviderRow {
  provider: string;
  namespace: string;
  labelMapped: boolean;
  invocations: number;
  sharePct: number | null;
  tier: ConcentrationLevel | null;
}

export interface UsageConcentrationView {
  /** The per-model Logs Insights query actually completed. False => nothing was measured. */
  measured: boolean;
  /** Measured AND a non-zero denominator exists. Gates the Live badge. */
  live: boolean;
  badge: BadgeKind;
  tier: ConcentrationLevel | null;
  topProvider: string | null;
  topSharePct: number | null;
  /** THE DENOMINATOR. Published with every percentage; null when unmeasured. */
  denominator: number | null;
  totalInvocations: number | null;
  /** Excluded from the denominator (no vendor namespace), not bucketed into a vendor. */
  unattributable: number | null;
  unattributableModelIds: string[];
  providers: UsageProviderRow[];
  /** Human-readable reasons the counts are a lower bound. Empty when they are not. */
  floorReasons: string[];
  windowHours: number | null;
  /** Non-null only when the Logs Insights batch answered partially. */
  partialQueries: { measured: number; attempted: number } | null;
  note: string | null;
  source: string | null;
  /** Why this is provider concentration and not per-agent concentration. */
  agentAttribution: string | null;
}

/** The state before any read has returned, and after one that failed. Nothing measured. */
export const UNMEASURED_USAGE: UsageConcentrationView = {
  measured: false,
  live: false,
  badge: 'demo',
  tier: null,
  topProvider: null,
  topSharePct: null,
  denominator: null,
  totalInvocations: null,
  unattributable: null,
  unattributableModelIds: [],
  providers: [],
  floorReasons: [],
  windowHours: null,
  partialQueries: null,
  note: null,
  source: null,
  agentAttribution: null,
};

function asTier(tier: string | null | undefined): ConcentrationLevel | null {
  return tier === 'critical' || tier === 'high' || tier === 'medium' || tier === 'low' ? tier : null;
}

/**
 * Adapt the backend `usage_concentration` envelope into a render state.
 *
 * `null`/absent payload is UNMEASURED, not zero: a failed read and a measured empty
 * window produce different views, because `rollup_query_measured` distinguishes them.
 * `pending` is reserved for in-flight (`loaded === false`) so a skeleton is never badged
 * as demo data.
 */
export function deriveUsageConcentration(
  resp: InvocationAggregatesWithUsage | null | undefined,
  loaded = true,
): UsageConcentrationView {
  if (!loaded) return { ...UNMEASURED_USAGE, badge: 'pending' };

  const uc = resp?.usage_concentration;
  if (!uc || !uc.rollup_query_measured) {
    return {
      ...UNMEASURED_USAGE,
      note: uc?.note ?? resp?.note ?? null,
      source: uc?.source ?? resp?.source ?? null,
      windowHours: uc?.window_hours ?? resp?.window_hours ?? null,
    };
  }

  const denominator = typeof uc.attributed_invocations === 'number' ? uc.attributed_invocations : null;
  const live = uc.live === true && denominator !== null && denominator > 0;

  const floorReasons: string[] = [];
  if (uc.window_is_floor) {
    floorReasons.push(
      `The ${uc.window_hours}h window is the maximum this endpoint serves, while the log group retains 120 days — ` +
        'so these counts are a FLOOR and longer-range dependency is bounded by the request, not measured.',
    );
  }
  if (uc.models_truncated) {
    floorReasons.push('The per-model grouping hit its row cap, so the denominator undercounts.');
  }
  const qm = resp?.queries_measured;
  const qa = resp?.queries_attempted;
  const partial = typeof qm === 'number' && typeof qa === 'number' && qa > 0 && qm < qa;
  if (partial) {
    floorReasons.push(`Only ${qm} of ${qa} aggregate queries answered, so these counts are a FLOOR.`);
  }

  return {
    measured: true,
    live,
    // A measured-but-empty window is not entitled to a Live badge: there is no share.
    badge: live ? 'live' : 'demo',
    tier: asTier(uc.tier),
    topProvider: uc.top_provider ?? null,
    topSharePct: typeof uc.top_share_pct === 'number' ? uc.top_share_pct : null,
    denominator,
    totalInvocations: typeof uc.total_invocations === 'number' ? uc.total_invocations : null,
    unattributable: typeof uc.unattributable_invocations === 'number' ? uc.unattributable_invocations : null,
    unattributableModelIds: uc.unattributable_model_ids ?? [],
    providers: (uc.providers ?? []).map(p => ({
      provider: p.provider,
      namespace: p.namespace,
      labelMapped: p.label_mapped !== false,
      invocations: p.invocations,
      sharePct: typeof p.share_pct === 'number' ? p.share_pct : null,
      tier: asTier(p.tier),
    })),
    floorReasons,
    windowHours: uc.window_hours ?? null,
    partialQueries: partial ? { measured: qm as number, attempted: qa as number } : null,
    note: uc.note ?? null,
    source: uc.source ?? null,
    agentAttribution: uc.agent_attribution ?? null,
  };
}

/**
 * The gap between the two axes, for the copy that explains why both are shown.
 * null whenever either side is unmeasured — the gap is never computed off a default.
 */
export function shareGapPp(catalogPct: number | null, usagePct: number | null): number | null {
  if (catalogPct === null || usagePct === null) return null;
  return Math.round((usagePct - catalogPct) * 10) / 10;
}

/* ===========================================================================
 * ALERT SUMMARY — why a fixture must not reach a headline
 *
 * The banner used to compute its severity as
 *
 *     alerts.filter(a => a.level === 'critical' || a.level === 'high').length
 *
 * with no provenance filter at all. One alert in that list is assembled from
 * `EXIT_STRATEGY_RECORDS`, a nine-key literal in the card, and carries
 * `level: 'high'`. So a hardcoded `'none'` exit status on a vendor crossing a live
 * 30% catalog share flipped the whole banner from amber to rose and printed
 * "1 High-Risk Concentration Detected". Nothing was detected. It was typed.
 *
 * Three separate failures, fixed here as three separate rules:
 *
 *  1. A SEEDED ALERT CANNOT BE COUNTED. `highRiskCount` is computed only from
 *     measured provenance. A fixture may still be shown — it is useful — but it
 *     can never move a count, a tier or a colour.
 *
 *  2. A COUNTED ALERT CANNOT BE INVISIBLE. The card rendered `alerts.slice(0, 3)`
 *     after a severity sort, so with three or more live critical alerts the demo
 *     row collapsed into "+N more alerts" while still being counted in the red
 *     headline — counted and no longer inspectable. `visible` here is built so it
 *     always contains EVERY counted alert; the cap only ever truncates uncounted
 *     ones, and `hiddenMeasuredHighRisk` is 0 by construction (and asserted).
 *
 *  3. THE PILLS MUST DESCRIBE WHAT IS ON SCREEN. The banner rendered a "Demo"
 *     pill and a green "Live (Bedrock)" pill unconditionally, side by side, so a
 *     reader was misled in both directions at once. `showLivePill` /
 *     showSeededPill` are derived from `visible`.
 * ======================================================================== */

export type AlertProvenance = 'live-usage' | 'live-models' | 'demo';

/** Structural, so the card's own RiskAlert is assignable without an import cycle. */
export interface AlertLike {
  level: ConcentrationLevel;
  message: string;
  provenance: AlertProvenance;
}

/** Measured provenance. The ONLY kind entitled to drive a count or a colour. */
export function isMeasuredProvenance(p: AlertProvenance): boolean {
  return p === 'live-usage' || p === 'live-models';
}

/** 'high-risk' is reachable only from measured alerts. */
export type BannerSeverity = 'high-risk' | 'advisory' | 'none';

export interface AlertSummary {
  /** Measured critical+high only. Never incremented by a fixture. */
  highRiskCount: number;
  measured: AlertLike[];
  seeded: AlertLike[];
  /** Rendered rows, in order. Contains every counted alert, always. */
  visible: AlertLike[];
  hiddenCount: number;
  hiddenSeededCount: number;
  hiddenMeasuredCount: number;
  /** 0 by construction. Pinned in tests so rule 2 cannot silently regress. */
  hiddenMeasuredHighRisk: number;
  severity: BannerSeverity;
  /** Pills, derived from `visible` — not from the full list and not unconditional. */
  showLivePill: boolean;
  showSeededPill: boolean;
}

const EMPTY_SUMMARY: AlertSummary = {
  highRiskCount: 0,
  measured: [],
  seeded: [],
  visible: [],
  hiddenCount: 0,
  hiddenSeededCount: 0,
  hiddenMeasuredCount: 0,
  hiddenMeasuredHighRisk: 0,
  severity: 'none',
  showLivePill: false,
  showSeededPill: false,
};

function isHighRisk(level: ConcentrationLevel): boolean {
  return level === 'critical' || level === 'high';
}

/**
 * Partition alerts into what may be counted, what may be shown, and what is
 * collapsed — with the invariant that nothing counted is ever collapsed.
 *
 * `visibleLimit` bounds the rendered list. It is applied to the UNCOUNTED
 * remainder only: if there are more counted alerts than the limit, every one of
 * them still renders, because a headline a reader cannot audit is worse than a
 * long list.
 */
export function summarizeAlerts(alerts: AlertLike[], visibleLimit = 3): AlertSummary {
  if (!alerts || alerts.length === 0) return EMPTY_SUMMARY;

  const bySeverity = (a: AlertLike, b: AlertLike) => severityOrder[a.level] - severityOrder[b.level];

  const measured = alerts.filter(a => isMeasuredProvenance(a.provenance)).sort(bySeverity);
  const seeded = alerts.filter(a => !isMeasuredProvenance(a.provenance)).sort(bySeverity);

  // Counted == measured AND high-risk. This is the whole fix for rule 1.
  const counted = measured.filter(a => isHighRisk(a.level));
  const uncounted = [...measured.filter(a => !isHighRisk(a.level)), ...seeded];

  const remainingSlots = Math.max(0, visibleLimit - counted.length);
  const shownUncounted = uncounted.slice(0, remainingSlots);
  const hidden = uncounted.slice(remainingSlots);

  const visible = [...counted, ...shownUncounted];

  return {
    highRiskCount: counted.length,
    measured,
    seeded,
    visible,
    hiddenCount: hidden.length,
    hiddenSeededCount: hidden.filter(a => !isMeasuredProvenance(a.provenance)).length,
    hiddenMeasuredCount: hidden.filter(a => isMeasuredProvenance(a.provenance)).length,
    // Structurally impossible: `counted` is never sliced. Asserted in tests anyway,
    // because the guarantee lives in this function and a future edit could break it.
    hiddenMeasuredHighRisk: hidden.filter(
      a => isMeasuredProvenance(a.provenance) && isHighRisk(a.level),
    ).length,
    severity: counted.length > 0 ? 'high-risk' : 'advisory',
    showLivePill: visible.some(a => isMeasuredProvenance(a.provenance)),
    showSeededPill: visible.some(a => !isMeasuredProvenance(a.provenance)),
  };
}

const severityOrder: Record<ConcentrationLevel, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/* ===========================================================================
 * AI SERVICE CONTINUITY — HKMA ART R.5.2
 *
 * R.5.2 requires concentration, continuity, substitutability AND exit to be
 * assessed. This card answered the first limb and the repo implemented none of
 * the other three: a search found `continuity` only inside string literals — a
 * checklist label, a control description, a mock incident narrative — and zero
 * hits for `failover`, `RTO`, `RPO` or `SPOF` outside prose. No data model, no
 * field, no threshold, no computation. Meanwhile `compliance_catalog.json`
 * carries the R.5.2 text verbatim and `FrameworkReportsModule` renders a fully
 * formed "AI Service Continuity" requirement with remediation guidance: an
 * attestable label over an unmeasured surface.
 *
 * Three of the four limbs turned out to be measurable from Bedrock APIs AVA
 * already calls. The backend (`GET /govern/models/continuity`) does the reading;
 * this module only turns it into render state.
 *
 * The fourth limb — exit — is NOT measurable and is reported as such rather than
 * omitted. `limbsMeasured` can therefore never reach `limbsTotal`, which is why
 * `continuityVerdict` has no emerald arm at all.
 * ======================================================================== */

export interface ProfileFanoutEnvelope {
  id: string;
  type?: string;
  region_count?: number | null;
  regions?: string[];
  fanout_measurable?: boolean;
}

export interface ServingContinuityEnvelope {
  measured?: boolean;
  profiles_total?: number | null;
  multi_region_profiles?: number | null;
  single_region_profiles?: number | null;
  unmeasurable_profiles?: number | null;
  max_region_fanout?: number | null;
  profiles?: ProfileFanoutEnvelope[];
  note?: string | null;
}

export interface RouterFallbackEnvelope {
  name: string;
  fallback_model?: string | null;
  routed_model_count?: number;
  vendors?: string[];
  cross_vendor?: boolean | null;
}

export interface FailoverContinuityEnvelope {
  measured?: boolean;
  routers_total?: number | null;
  routers_with_fallback?: number | null;
  cross_vendor_fallback_routers?: number | null;
  same_vendor_fallback_routers?: number | null;
  routers?: RouterFallbackEnvelope[];
  note?: string | null;
}

export interface LifecycleRiskEnvelope {
  model_id: string;
  provider?: string;
  status?: string | null;
  legacy_at?: string | null;
  end_of_life_at?: string | null;
  days_to_end_of_life?: number | null;
}

export interface SubstitutabilityContinuityEnvelope {
  measured?: boolean;
  models_total?: number | null;
  active?: number | null;
  legacy?: number | null;
  lifecycle_unreported?: number | null;
  with_end_of_life_date?: number | null;
  soonest_end_of_life_at?: string | null;
  at_risk?: LifecycleRiskEnvelope[];
  note?: string | null;
}

export interface ModelContinuityEnvelope {
  limbs_total?: number;
  limbs_measured?: number;
  serving?: ServingContinuityEnvelope | null;
  failover?: FailoverContinuityEnvelope | null;
  substitutability?: SubstitutabilityContinuityEnvelope | null;
  exit_strategy?: { measured?: boolean; note?: string } | null;
  establishes?: string[];
  does_not_establish?: string[];
  live?: boolean;
  source?: string;
  note?: string | null;
}

export interface ContinuityView {
  /** At least one limb measured something. False => NOT ASSESSED, never "fine". */
  measured: boolean;
  badge: BadgeKind;
  /** null when nothing was measured — never 0, which would read as a measured zero. */
  limbsMeasured: number | null;
  limbsTotal: number;
  serving: ServingContinuityEnvelope | null;
  failover: FailoverContinuityEnvelope | null;
  substitutability: SubstitutabilityContinuityEnvelope | null;
  exitMeasured: boolean;
  exitNote: string | null;
  establishes: string[];
  doesNotEstablish: string[];
  note: string | null;
  source: string | null;
}

export const UNMEASURED_CONTINUITY: ContinuityView = {
  measured: false,
  badge: 'demo',
  limbsMeasured: null,
  limbsTotal: 4,
  serving: null,
  failover: null,
  substitutability: null,
  exitMeasured: false,
  exitNote: null,
  establishes: [],
  doesNotEstablish: [],
  note: null,
  source: null,
};

/**
 * Adapt the continuity envelope into render state.
 *
 * A limb is carried ONLY when it reported `measured: true`. An unmeasured limb
 * stays null rather than arriving as a bag of zeros, because
 * "no multi-region profile exists" and "we could not list profiles" are opposite
 * findings and a 0 publishes the first while meaning the second.
 */
export function deriveContinuity(
  resp: ModelContinuityEnvelope | null | undefined,
  loaded = true,
): ContinuityView {
  if (!loaded) return { ...UNMEASURED_CONTINUITY, badge: 'pending' };
  if (!resp) return UNMEASURED_CONTINUITY;

  const serving = resp.serving?.measured ? resp.serving : null;
  const failover = resp.failover?.measured ? resp.failover : null;
  const substitutability = resp.substitutability?.measured ? resp.substitutability : null;
  const anyMeasured = serving !== null || failover !== null || substitutability !== null;

  return {
    measured: anyMeasured,
    // A read that answered with zero measured limbs is not entitled to a Live pill.
    badge: anyMeasured && resp.live === true ? 'live' : 'demo',
    limbsMeasured: anyMeasured
      ? [serving, failover, substitutability].filter(l => l !== null).length
      : null,
    limbsTotal: typeof resp.limbs_total === 'number' ? resp.limbs_total : 4,
    serving,
    failover,
    substitutability,
    // Exit is never measurable; `true` here would be a bug, so it is not trusted blindly.
    exitMeasured: resp.exit_strategy?.measured === true,
    exitNote: resp.exit_strategy?.note ?? null,
    establishes: resp.establishes ?? [],
    doesNotEstablish: resp.does_not_establish ?? [],
    note: resp.note ?? null,
    source: resp.source ?? null,
  };
}

/**
 * The continuity verdict chip. There is NO emerald arm.
 *
 * Deliberate: the exit limb is not measurable from any AWS API, so a complete
 * assessment is unreachable and a green "continuity assured" would be a lie at
 * every input value. An unmeasured read is slate NOT ASSESSED; a partial read is
 * amber and says how partial. This is the same trap `tierStyle` was written to
 * avoid — a chain of the shape `full ? green : partial ? amber : green` sends both
 * "complete" and "we never looked" to the reassuring colour.
 */
export function continuityVerdict(view: ContinuityView): TierStyle {
  if (!view.measured || view.limbsMeasured === null) {
    return NOT_ASSESSED_STYLE;
  }
  return {
    bg: 'bg-amber-50',
    text: 'text-amber-700',
    border: 'border-amber-200',
    label: `PARTIAL · ${view.limbsMeasured} of ${view.limbsTotal} limbs measured`,
  };
}

/**
 * Format a measured count that may be absent.
 * An em dash for unmeasured; `0` only ever means a measured zero.
 */
export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  return String(n);
}

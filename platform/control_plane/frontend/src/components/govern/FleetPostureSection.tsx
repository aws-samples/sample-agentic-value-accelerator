/**
 * FleetPostureSection — Unified posture hero for Agent Fleet Governance.
 *
 * Combines the control-plane pillar tiles + FleetRiskPosture + 30-day trend into
 * one compact section. Surfaces gaps inline when meaningful issues exist.
 *
 * This superseded the standalone `ControlPlanePillars.tsx`, which was deleted
 * 2026-09-09 after it sat unimported.
 *
 * WHAT THE HEADLINE IS, AND WHAT IT WAS
 * -------------------------------------
 * The big number + letter grade is the GOVERNANCE POSTURE SCORE, from
 * `GET /api/v1/govern/posture-score/score`. Nothing else in the module may be rendered
 * in that spot, because that spot is read as the authoritative fleet verdict and sits
 * under a framework-alignment badge pair ("AWS Scoping Matrix", "OWASP").
 *
 * FleetOverview used to pass `controlStats.percentage` into it — the 11-item AVA
 * *platform control checklist* percentage, which is a different quantity with a
 * different denominator and no relationship to the posture model. On a load where the
 * aggregator's reads degraded, that checklist read 0/11, so this component published
 * "0 / grade F" for a fleet whose measured posture was 70.9 / grade C. `/govern/fleet`
 * never called the posture endpoint at all.
 *
 * Three consequences are now structural, not incidental:
 *  1. `score` is NULLABLE. null means "not measured" and renders an em dash with no
 *     grade, no arc, and no colour. A letter grade is a published judgement; it is never
 *     emitted from an absent or degraded read.
 *  2. A score that IS rendered carries its own coverage. The payload grades on
 *     `measured_weight_pct` of the model (30% on the reference estate, because
 *     dimensions scored from seeded input are excluded rather than averaged in), and a C
 *     at 30% coverage is a different statement from a C at 100%. Same disclosure
 *     `GovernPostureScore.tsx` and `operations/ControlTrends.tsx` already make.
 *  3. The badge is GATED. It was an unconditional `LiveDataBadge`, so whatever landed in
 *     `score` was stamped green. It is now a `ProvenanceBadge` over the posture
 *     payload's own `live` flag, with the in-flight read as a third arm.
 *
 * The five pillar tiles are a SEPARATE, independently-gated signal and do not feed the
 * headline. A pillar that is neither declared live nor declared illustrative is
 * unmeasured: it renders "—", is excluded from everything, and is counted in the
 * "N/5 measured" chip. It is never defaulted and never zeroed — the rule enforced in
 * `data/useDataReadiness.ts` (`scored`) and `data/dataReadinessEngine.ts` (`measured`).
 */

import { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { AreaChart, Area, ResponsiveContainer } from 'recharts';
import { getPostureColor } from './postureColor';
import { MockDataBadge, ProvenanceBadge } from './DataSourceIndicator';

interface ControlGap {
  dimension: string;
  gap: number;
  agentName?: string;
}

/** The five control-plane posture pillars. */
export type PosturePillarKey = 'registry' | 'access' | 'visualization' | 'interoperability' | 'security';

interface Props {
  /**
   * Governance posture score 0-100 from `governPostureScoreApi.score()`.
   *
   * `null` means NOT MEASURED — the endpoint has not answered, or answered without a
   * score. The gauge renders an em dash and no grade. Do not pass a substitute: the
   * checklist percentage that used to arrive here is what published "grade F" over a
   * measured 70.9.
   */
  score: number | null;
  /** Share of the posture model, by dimension weight, the score actually rests on. */
  scoreMeasuredWeightPct?: number | null;
  /** Dimensions that scored from seeded input and were excluded. Named in the tooltip. */
  scoreUnverifiedDimensions?: string[];
  /** True while the posture read is in flight AND no payload has landed yet. */
  scoreLoading?: boolean;
  /** The posture payload's OWN `live` flag. Never another payload's. */
  scoreLive?: boolean;
  /** Posture payload `source`, shown on the badge. */
  scoreSource?: string;
  pillarScores: Record<PosturePillarKey, number>;
  /**
   * The three guardrail status dots. NULL PER BUCKET means NOT MEASURED, never zero.
   *
   * These are template-derived counts, and `GET /guardrails` answers `[]` both for an
   * account with no guardrail templates and for a template table that could not be read —
   * so `useGuardrailMetrics` withholds them in the second case. Three literal zeros beside
   * emerald/amber/rose dots is the most confident-looking statement on this card, and it
   * used to be what an unreachable DynamoDB table rendered as.
   */
  statusCounts: { healthy: number | null; watch: number | null; gap: number | null };
  /** Why a null bucket above is null, in the words of whoever knows. Shown on hover. */
  statusCountsNote?: string | null;
  trendData: Array<{ day: string; trustScore: number }>;
  controlGaps: ControlGap[];
  onRemediateGap?: (gap: ControlGap) => void;
  /**
   * Pillar keys whose displayed score is an illustrative constant (e.g. a fixed
   * 80/40 or 70/30 boolean gate) rather than a value derived from a live signal.
   * These are flagged in the UI so a fabricated number never renders as "Live".
   */
  illustrativePillars?: PosturePillarKey[];
  /**
   * Pillar keys whose displayed score IS derived from a live measurement (a real
   * ratio over real counts). Drives the Live badge's detail copy so the badge can
   * only ever name the pillars that are actually live. Pillars in neither list are
   * unavailable and render as "—".
   */
  livePillars?: PosturePillarKey[];
  /** When true, the 30-day trend sparkline is simulated history (only "today" is live). */
  trendIllustrative?: boolean;
  /**
   * Inventory counters. Every one is `number | null`, and `null` renders "—".
   *
   * These are counts of things that exist in an AWS account, so a literal 0 is a strong
   * claim ("you have no Bedrock agents") and a degraded discovery read must not be able
   * to make it. This page showed "0 Bedrock Agents / 0 AgentCore" while its own
   * `agentcore/agents` response in the same page load carried 7 and 31 — the aggregator's
   * copy of that call had timed out and `?? 0` turned the miss into a confident zero.
   */
  metrics?: {
    totalAgents?: number | null;
    bedrockAgents?: number | null;
    agentcoreRuntimes?: number | null;
    activeGuardrails?: number | null;
    policiesEnforced?: number | null;
    eventsToday?: number | null;
    blockedToday?: number | null;
    useCases?: number | null;
    deployments?: number | null;
    modelsTracked?: number | null;
  };
}

const PILLARS = [
  { key: 'registry', label: 'Registry', shortLabel: 'Agents', description: 'Agent & model inventory', icon: 'M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4', color: '#3b82f6' },
  { key: 'access', label: 'Access Control', shortLabel: 'Access', description: 'Policies & permissions', icon: 'M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z', color: '#10b981' },
  { key: 'visualization', label: 'Monitoring', shortLabel: 'Monitor', description: 'Dashboards & alerts', icon: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z', color: '#8b5cf6' },
  { key: 'interoperability', label: 'Integrations', shortLabel: 'Integr.', description: 'External connections', icon: 'M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9', color: '#f59e0b' },
  { key: 'security', label: 'Security', shortLabel: 'Security', description: 'Controls & guardrails', icon: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z', color: '#ef4444' },
] as const;

const scoreColor = (score: number): string => getPostureColor(score);

/**
 * Renders a set of pillar keys as their human labels in PILLARS order
 * ("Registry, Access Control & Security"). The badge copy is derived from the
 * actual live/illustrative key sets via this helper so a badge can never
 * describe pillars other than the ones it is gating.
 */
function pillarLabelList(keys: readonly string[]): string {
  const set = new Set(keys);
  const labels = PILLARS.filter(p => set.has(p.key)).map(p => p.label);
  if (labels.length === 0) return '';
  if (labels.length === 1) return labels[0];
  return `${labels.slice(0, -1).join(', ')} & ${labels[labels.length - 1]}`;
}

function scoreGrade(score: number): string {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

/** What the headline gauge renders, resolved from the posture read. */
export interface FleetHeadline {
  /** True only when a real score is present. Gates the arc, the grade and the colour. */
  measured: boolean;
  /** The score, or null. Never substituted. */
  score: number | null;
  /** 'A'..'F', or '—' when nothing was measured. A grade is a published judgement. */
  grade: string;
  /** Coverage caption, e.g. "30% graded". null when coverage is unknown. */
  coverageLabel: string | null;
  /** Whether the caption must be shown — i.e. the grade rests on <100% of the model. */
  showCoverage: boolean;
}

/**
 * The headline rule, extracted so it is verifiable without rendering (this suite runs
 * vitest with no jsdom — see tests/test_trust_stack_layer_exclusion.ts for the pattern).
 *
 * Invariants:
 *  - score null  => measured false, grade '—', and no arc. NEVER grade 'F'.
 *  - score 0     => a measured zero, and 'F' is the honest grade for it.
 *  - coverage <100 => showCoverage true, so a letter grade cannot ship bare.
 */
export function resolveFleetHeadline(
  score: number | null,
  measuredWeightPct: number | null,
): FleetHeadline {
  const measured = score != null;
  return {
    measured,
    score,
    grade: measured ? scoreGrade(score) : '—',
    coverageLabel: measuredWeightPct != null ? `${Math.round(measuredWeightPct)}% graded` : null,
    showCoverage: measured && measuredWeightPct != null && measuredWeightPct < 100,
  };
}

/** Pillar coverage: how many of the five have any signal behind them. */
export function pillarCoverage(
  livePillars: readonly string[],
  illustrativePillars: readonly string[],
): { measured: number; total: number; unmeasured: string[] } {
  const live = new Set(livePillars);
  const illustrative = new Set(illustrativePillars);
  const unmeasured = PILLARS.filter(p => !live.has(p.key) && !illustrative.has(p.key));
  return {
    measured: PILLARS.length - unmeasured.length,
    total: PILLARS.length,
    unmeasured: unmeasured.map(p => p.key),
  };
}

export default function FleetPostureSection({
  score,
  scoreMeasuredWeightPct = null,
  scoreUnverifiedDimensions = [],
  scoreLoading = false,
  scoreLive = false,
  scoreSource = 'posture-score/score',
  pillarScores,
  statusCounts,
  statusCountsNote = null,
  trendData,
  controlGaps,
  onRemediateGap,
  metrics,
  illustrativePillars = [],
  livePillars = [],
  trendIllustrative = false,
}: Props) {
  const [hoveredPillar, setHoveredPillar] = useState<string | null>(null);

  const sparklineData = useMemo(() =>
    trendData.slice(-14).map(d => ({ value: d.trustScore })),
    [trendData]
  );

  const topGap = controlGaps[0];

  // Which pillars/trend are illustrative (not from a live signal) — used to avoid
  // stamping a blanket green "Live" over fabricated numbers.
  const illustrativeSet = new Set<string>(illustrativePillars);
  const liveSet = new Set<string>(livePillars);
  const hasIllustrative = illustrativePillars.length > 0 || trendIllustrative;

  // Badge copy is DERIVED from the live/illustrative key sets (never hardcoded), so
  // the Demo badge can only name the pillars that are actually illustrative.
  const liveLabels = pillarLabelList(livePillars);
  const illustrativeLabels = pillarLabelList(illustrativePillars);
  const illustrativeDetail = [
    illustrativeLabels ? `${illustrativeLabels} scoring` : '',
    trendIllustrative ? '30-day trend' : '',
  ].filter(Boolean).join(', ');

  // Pillar coverage. A pillar declared NEITHER live NOR illustrative is unmeasured and is
  // excluded from everything — the exclusion rule, applied to this row rather than to a
  // composite, because there is no pillar composite any more: the headline is the posture
  // score. Stating the count keeps the row from reading as five measured tiles when two
  // or three of them have nothing behind them.
  const coverage = pillarCoverage(livePillars, illustrativePillars);
  const measuredPillarCount = coverage.measured;
  const unmeasuredPillarLabels = pillarLabelList(coverage.unmeasured);

  // ── Headline score ────────────────────────────────────────────────────────
  // THREE states, and they are not interchangeable. `scoreLoading` is checked first:
  // while the posture read is in flight there is no verdict to render and no badge arm to
  // claim. A null score after the read settles is an honest "not measured" — never a 0,
  // which would arc the gauge to empty and stamp an F on it.
  const headline = resolveFleetHeadline(score, scoreMeasuredWeightPct);
  const scoreMeasured = headline.measured;
  const grade = headline.grade;
  const color = scoreMeasured && score != null ? scoreColor(score) : '#94a3b8';
  const coveragePct = scoreMeasuredWeightPct;
  const showCoverage = headline.showCoverage;
  const coverageLabel = headline.coverageLabel;
  const coverageTitle = coveragePct == null
    ? undefined
    : `Graded on ${Math.round(coveragePct)}% of the posture model by weight. Dimensions `
      + 'scored from seeded rather than live input are EXCLUDED from the score, not '
      + 'averaged in'
      + (scoreUnverifiedDimensions.length
          ? `: ${scoreUnverifiedDimensions.join(', ')}. `
          : '. ')
      + 'Open Governance Posture for the per-dimension breakdown.';
  const scoreDetail = scoreMeasured
    ? `Governance posture ${score} (grade ${grade}) from GET /api/v1/govern/posture-score/score`
      + (coveragePct == null ? '' : `, graded on ${Math.round(coveragePct)}% of the model by weight`)
    : 'No posture score was read, so no score or grade is shown.';
  const scoreUnavailableNote = scoreLoading
    ? 'Reading posture score…'
    : 'Posture score not read';

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <div className="w-6 h-6 rounded-lg bg-violet-100 flex items-center justify-center">
            <svg className="w-3.5 h-3.5 text-violet-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
            </svg>
          </div>
          <span className="text-sm font-semibold text-slate-900">Fleet Posture</span>
          {/* This badge speaks for the HEADLINE SCORE and nothing else. It was an
              unconditional LiveDataBadge, which stamped green over whatever arrived in
              `score`; it now reads the posture payload's own `live`, with the in-flight
              read as its own arm. The illustrative pillars/trend are disclosed by the
              separate Demo badge beside it, and the pillar row states its own coverage. */}
          <ProvenanceBadge
            loading={scoreLoading && score == null}
            live={scoreLive && scoreMeasured}
            source={scoreSource}
            integration={`${scoreSource} — posture score not confirmed live`}
            detail={scoreDetail}
            scope="score"
          />
          {/* `scope` because this chip and the ProvenanceBadge above it can both degrade
              to "Demo" at once, and the header then showed two identical amber chips
              covering DIFFERENT things — the headline score, and the illustrative
              pillars/trend. Naming each one's subject is what makes the pair legible
              instead of looking like the same badge rendered twice. */}
          {hasIllustrative && illustrativeDetail && (
            <MockDataBadge integration={illustrativeDetail} scope="pillars" />
          )}
          {measuredPillarCount < PILLARS.length && (
            <span
              className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 font-medium cursor-help"
              title={
                `${measuredPillarCount} of ${PILLARS.length} control-plane pillars have a `
                + `signal behind them. Unmeasured and excluded: ${unmeasuredPillarLabels}.`
                + (liveLabels ? ` Scored from live measurements: ${liveLabels}.` : '')
              }
            >
              {measuredPillarCount}/{PILLARS.length} pillars measured
            </span>
          )}
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-medium" title="Posture aligned to the AWS Generative AI Scoping Matrix">AWS</span>
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-medium" title="Posture aligned to OWASP Agentic AI threats">OWASP</span>
        </div>
        <Link to="/govern/risk" className="text-xs text-blue-600 hover:text-blue-700 font-medium">
          Risk Report →
        </Link>
      </div>

      {/* Main Content - Compact */}
      <div className="px-4 py-3">
        <div className="flex gap-4">
          {/* Score Gauge - Compact */}
          <div className="flex items-center gap-3 flex-shrink-0">
            <div className="flex flex-col items-center gap-0.5">
              <div className="relative w-16 h-16" title={scoreDetail}>
                <svg className="w-full h-full -rotate-90" viewBox="0 0 100 100">
                  <circle cx="50" cy="50" r="42" fill="none" stroke="#e2e8f0" strokeWidth="8" />
                  {/* No arc without a score. An arc at 0 length is indistinguishable from
                      a measured 0, which is the reading that produced "grade F". */}
                  {score != null && (
                    <circle
                      cx="50" cy="50" r="42"
                      fill="none"
                      stroke={color}
                      strokeWidth="8"
                      strokeLinecap="round"
                      strokeDasharray={`${score * 2.64} 264`}
                      className="transition-all duration-700"
                    />
                  )}
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center">
                  {score != null ? (
                    <>
                      <span className="text-lg font-bold" style={{ color }}>{score}</span>
                      <span className="text-[8px] font-bold px-1 rounded text-white" style={{ backgroundColor: color }}>
                        {grade}
                      </span>
                    </>
                  ) : (
                    <span className="text-lg font-bold text-slate-400">—</span>
                  )}
                </div>
              </div>
              {/* A grade letter never ships without the share of the model it rests on. */}
              {showCoverage && coverageLabel ? (
                <span className="text-[8px] text-amber-600 cursor-help leading-none" title={coverageTitle}>
                  {coverageLabel}
                </span>
              ) : (
                !scoreMeasured && (
                  <span className="text-[8px] text-slate-400 leading-none">{scoreUnavailableNote}</span>
                )
              )}
            </div>
            {/* Trend Sparkline - Inline */}
            <div
              className="w-20 h-12 relative"
              title={trendIllustrative ? 'Illustrative 30-day trend — simulated history; only today reflects the live score' : undefined}
            >
              {trendIllustrative && (
                <span
                  className="absolute top-0 right-0 z-10 w-1.5 h-1.5 rounded-full border border-dashed border-amber-400 bg-amber-100 cursor-help"
                  title="Illustrative — simulated history"
                />
              )}
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={sparklineData} margin={{ top: 2, right: 2, bottom: 2, left: 2 }}>
                  <defs>
                    <linearGradient id="sparkGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#6366f1" stopOpacity={0.4} />
                      <stop offset="100%" stopColor="#6366f1" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <Area type="monotone" dataKey="value" stroke="#6366f1" fill="url(#sparkGrad)" strokeWidth={1.5} dot={false} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Pillars - Compact inline */}
          <div className="flex-1 grid grid-cols-5 gap-1.5">
            {PILLARS.map(p => {
              const pillarScore = pillarScores[p.key as keyof typeof pillarScores];
              const isHovered = hoveredPillar === p.key;
              // Declared-ness decides what renders, NOT the value.
              //
              // A pillar in neither list has no signal behind it: "—", slate, no bar,
              // excluded from the coverage chip. A pillar that IS declared renders its
              // number even when that number is 0, because a live 0 is a measurement —
              // security at 0% means no controls are implemented, and hiding it behind an
              // em dash loses the finding. The previous gate was `pillarScore === 0`,
              // which conflated the two in both directions.
              const pillarUnavailable = !liveSet.has(p.key) && !illustrativeSet.has(p.key);
              return (
                <div
                  key={p.key}
                  className={`relative bg-slate-50 rounded px-2 py-1.5 border transition-all cursor-default ${
                    isHovered ? 'border-slate-300' : 'border-slate-100'
                  }`}
                  onMouseEnter={() => setHoveredPillar(p.key)}
                  onMouseLeave={() => setHoveredPillar(null)}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="flex items-center gap-0.5 text-[8px] font-medium text-slate-500">
                      {p.shortLabel}
                      {illustrativeSet.has(p.key) && (
                        <span
                          className="w-1.5 h-1.5 rounded-full border border-dashed border-amber-400 bg-amber-100 cursor-help"
                          title="Illustrative score — not yet derived from a live signal"
                        />
                      )}
                    </span>
                    <span
                      className="text-[9px] font-bold"
                      style={{ color: pillarUnavailable ? '#94a3b8' : scoreColor(pillarScore) }}
                      title={pillarUnavailable
                        ? 'Not measured — no live or illustrative signal backs this pillar, so it is excluded rather than shown as 0'
                        : undefined}
                    >
                      {pillarUnavailable ? '—' : `${pillarScore}%`}
                    </span>
                  </div>
                  <div className="h-1 bg-slate-200 rounded-full overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${pillarUnavailable ? 0 : pillarScore}%`,
                        backgroundColor: pillarUnavailable ? '#94a3b8' : p.color,
                      }}
                    />
                  </div>
                  {isHovered && (
                    <div className="absolute -bottom-1 left-1/2 -translate-x-1/2 translate-y-full bg-slate-800 text-white text-[9px] px-2 py-1 rounded whitespace-nowrap z-20 shadow-lg">
                      {p.label}: {p.description}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Status dots.
              A null bucket renders the dash and says why on hover. `?? 0` here would put
              the fabricated zero back: three zeros under three coloured dots is read as
              "we counted, and there is nothing", which is the one thing an unread
              guardrail template store cannot establish. A MEASURED 0 still prints as 0 —
              an account that configured no guardrails is a real finding. */}
          <div className="flex items-center gap-2 text-[9px] flex-shrink-0">
            {([
              { key: 'healthy', label: 'Active', dot: 'bg-emerald-500', value: statusCounts.healthy },
              { key: 'watch', label: 'Draft', dot: 'bg-amber-500', value: statusCounts.watch },
              { key: 'gap', label: 'Failed', dot: 'bg-rose-500', value: statusCounts.gap },
            ] as const).map(s => (
              <span
                key={s.key}
                className="flex items-center gap-1"
                title={s.value === null
                  ? `${s.label}: not measured. ${statusCountsNote ?? 'The guardrail read did not answer, so this is unknown rather than zero.'}`
                  : s.label}
              >
                <span className={`w-2 h-2 rounded-full ${s.dot}`} />
                <span className={`font-medium ${s.value === null ? 'text-slate-400' : 'text-slate-600'}`}>
                  {s.value === null ? '—' : s.value}
                </span>
              </span>
            ))}
          </div>
        </div>

        {/* Metrics Row - Compact */}
        {/* `?? 0` is GONE from every counter here. These are inventory counts, and a
            missing read rendering as 0 is an assertion that the resource does not exist —
            the page reported "0 Bedrock Agents / 0 AgentCore" beside its own live
            discovery response carrying 7 and 31. `null` now renders an em dash and says
            why on hover. */}
        <div className="flex items-center gap-4 mt-2 pt-2 border-t border-slate-100">
          {[
            { label: 'Use Cases', value: metrics?.useCases ?? null, color: 'text-blue-600' },
            { label: 'Deployments', value: metrics?.deployments ?? null, color: 'text-violet-600' },
            { label: 'Bedrock Agents', value: metrics?.bedrockAgents ?? null, color: 'text-orange-600', tooltip: 'Classic Bedrock Agents (bedrock-agent:ListAgents)' },
            { label: 'AgentCore', value: metrics?.agentcoreRuntimes ?? null, color: 'text-cyan-600', tooltip: 'AgentCore Runtimes (bedrock-agentcore-control:ListAgentRuntimes)' },
            { label: 'Guardrails', value: metrics?.activeGuardrails ?? null, color: 'text-emerald-600' },
            { label: 'Policies', value: metrics?.policiesEnforced ?? null, color: 'text-indigo-600' },
            { label: 'Blocked', value: metrics?.blockedToday ?? null, color: 'text-rose-600', highlight: true },
          ].map(m => (
            <div
              key={m.label}
              className="flex items-center gap-1.5"
              title={
                m.value == null
                  ? `${m.label}: not read. Shown as "—" rather than 0 so a failed or in-flight discovery call cannot read as an empty estate.`
                  : ('tooltip' in m ? m.tooltip : undefined)
              }
            >
              <span className={`text-sm font-bold ${
                m.value == null
                  ? 'text-slate-400'
                  : m.highlight && m.value > 0 ? 'text-rose-600' : m.color
              }`}>
                {m.value ?? '—'}
              </span>
              <span className="text-[9px] text-slate-500">{m.label}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Gaps Row (only if gaps exist) */}
      {controlGaps.length > 0 && (
        <div className="px-4 py-2 bg-amber-50 border-t border-amber-200">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-semibold text-amber-800 uppercase">
                Gaps ({controlGaps.length})
              </span>
              {topGap && (
                <span className="text-xs text-slate-700">
                  {topGap.dimension}
                  {topGap.agentName && <span className="text-slate-500"> · {topGap.agentName}</span>}
                  <span className="text-rose-600 font-medium"> · -{topGap.gap} pts</span>
                </span>
              )}
              {controlGaps.length > 1 && (
                <span className="text-[10px] text-slate-500">+{controlGaps.length - 1} more</span>
              )}
            </div>
            {onRemediateGap && topGap && (
              <button
                onClick={() => onRemediateGap(topGap)}
                className="text-[10px] px-2 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded transition-colors"
              >
                Remediate
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

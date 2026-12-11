/**
 * AgentSec05Conformance — the framework conformance record for AGENTSEC05
 * ("Agent observability and non-repudiation", AWS Well-Architected Agentic AI Lens).
 *
 * WHAT THIS PAGE IS
 * -----------------
 * The written record an auditor asks for: the maturity level with the note that justifies
 * it, the capability-intent clauses, every BP01 and BP02 implementation step with the
 * source that was read for it, and the hop-coverage matrix.
 *
 * THE HOP MATRIX IS THE POINT
 * ---------------------------
 * The hops are the boundaries an agent request crosses, and the server sends one row per
 * boundary it can speak to: caller to agent, agent to model, agent to tool, agent to
 * memory, agent to agent, and the async boundary. The page does not soften a gap: `none`
 * is labelled "None", carries its own glyph, and is counted in a headline that states how
 * many hops have no coverage at all. A partial trail is not a trail, and an auditor has to
 * be able to see that at a glance.
 *
 * It equally does not manufacture one. `none` and `unknown` are three-bucket-distinct
 * here — traced / untraced / unknown, and the three add to the row count — because `none`
 * means a read answered and the boundary is untraced, while `unknown` means no read
 * settled it. Only `none` is a finding. The headline count, the tile colour and the chip
 * all keep that split, so an absence of evidence never gets rendered as alarm.
 *
 * HONESTY RULES APPLIED HERE
 *   • Nothing is derived, estimated, interpolated or placeheld. `maturity_level: null`
 *     renders as "Not determined", never as 1 and never as 0.
 *   • `status` on clauses and steps is an OPEN vocabulary on the wire. Known values get a
 *     mapped chip; anything else is printed raw in mono rather than coerced into a status
 *     the server did not send.
 *   • The response's `note` is printed verbatim.
 *   • No client-side integrity hash, no "verified" or "attested" claim, and no prompt or
 *     completion content anywhere.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import GovernPageLayout from '../GovernPageLayout';
import AuditEmbedLayout from './AuditEmbedLayout';
import StatCard from '../StatCard';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import {
  governAuditPostureApi,
  type GovernAgentSec05ConformanceResponse,
  type GovernAgentSec05Hop,
  type GovernAgentSec05HopCoverage,
  type GovernAgentSec05Step,
} from '../../../api/client';

// ─────────────────────────── Constants ───────────────────────────

/** Unknown / not returned. Muted slate, never a 0 and never in a success colour. */
const UNKNOWN = '—';

const BP01_DOC = 'https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05-bp01.html';
const BP02_DOC = 'https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05-bp02.html';

/** The maturity scale is 1-5. 5 tick marks, labelled in words beside the number. */
const MATURITY_MAX = 5;

/**
 * The compliance-catalog census this page cites on screen, held as a constant rather than
 * written into prose so that a test can gate it against the catalog itself.
 *
 * Measured 2026-10-26 by walking `COMPLIANCE_CENTER_FRAMEWORKS` in components/govern/mockData.ts
 * — the single source of truth, from which backend/src/data/compliance_catalog.json is
 * generated — summing `frameworks[].categories[].controls[]` and searching every control id,
 * label and section for `agentsec`, `repudiation` and `hop`. The gate is
 * src/tests/test_hop_tally_and_rollup_scope.test.ts, so these three numbers cannot rot into a
 * rendered string while the catalog moves underneath them.
 */
export const CATALOG_CENSUS = {
  frameworks: 15,
  controls: 826,
  /** A MEASURED zero: the catalog was walked and holds no AGENTSEC05 row. */
  agentsec05Rows: 0,
} as const;

/**
 * Hop coverage. `none` is the common case and is rendered as a finding, not as a neutral
 * blank: an un-audited hop in an agent request path is exactly what AGENTSEC05 is about.
 * Colour is never the only signal — each state has its own glyph and its own word.
 */
const COVERAGE_CONFIG: Record<
  GovernAgentSec05HopCoverage,
  { label: string; tileLabel: string; icon: IconName; chip: string; meaning: string }
> = {
  full: {
    label: 'Full',
    tileLabel: 'Full coverage',
    icon: 'check-circle',
    chip: 'bg-emerald-50 text-emerald-700 border-emerald-300',
    meaning: 'Every event at this hop reaches an audit sink.',
  },
  partial: {
    label: 'Partial',
    tileLabel: 'Partial coverage',
    icon: 'circle-half',
    chip: 'bg-amber-50 text-amber-700 border-amber-300',
    meaning: 'Some events at this hop are recorded and some are not.',
  },
  none: {
    label: 'None',
    tileLabel: 'No coverage',
    icon: 'x-circle',
    chip: 'bg-rose-50 text-rose-700 border-rose-300',
    meaning: 'No event at this hop is recorded anywhere. There is no audit trail for it.',
  },
  // Distinct from `none` on all four axes — colour, glyph, word, and a dashed border — for
  // the same reason `cannot_determine` is distinct from `not_met` on the posture page.
  // `none` is a finding; this is an absence of evidence about whether there is a finding.
  unknown: {
    label: 'Unknown',
    tileLabel: 'No evidence held',
    icon: 'eye-slash',
    chip: 'bg-violet-50 text-violet-700 border-violet-300 border-dashed',
    meaning:
      'AVA holds no evidence either way, and no AWS configuration call can settle it. This is NOT a finding and must not be counted as one.',
  },
};

const COVERAGE_ORDER: GovernAgentSec05HopCoverage[] = ['full', 'partial', 'none', 'unknown'];

/**
 * Known status words, mapped to a chip. The wire type is `string`, so this is a lookup and
 * not an exhaustive union: an unrecognised value is rendered raw by `StatusChip` instead of
 * being bucketed into the nearest match.
 */
const STATUS_CHIP: Record<string, { label: string; icon: IconName; chip: string }> = {
  met: { label: 'Met', icon: 'check-circle', chip: 'bg-emerald-50 text-emerald-700 border-emerald-300' },
  implemented: { label: 'Implemented', icon: 'check-circle', chip: 'bg-emerald-50 text-emerald-700 border-emerald-300' },
  partial: { label: 'Partial', icon: 'circle-half', chip: 'bg-amber-50 text-amber-700 border-amber-300' },
  partially_met: { label: 'Partially met', icon: 'circle-half', chip: 'bg-amber-50 text-amber-700 border-amber-300' },
  in_progress: { label: 'In progress', icon: 'clock', chip: 'bg-blue-50 text-blue-700 border-blue-300' },
  not_met: { label: 'Not met', icon: 'x-circle', chip: 'bg-rose-50 text-rose-700 border-rose-300' },
  not_implemented: { label: 'Not implemented', icon: 'x-circle', chip: 'bg-rose-50 text-rose-700 border-rose-300' },
  none: { label: 'None', icon: 'x-circle', chip: 'bg-rose-50 text-rose-700 border-rose-300' },
  not_applicable: { label: 'Not applicable', icon: 'minus-circle', chip: 'bg-slate-100 text-slate-600 border-slate-300' },
  // "We were not allowed to look" is kept visually separate from "we looked and it is
  // absent", exactly as on the posture page: violet, an eye-slash, and a dashed border.
  cannot_determine: {
    label: 'Cannot determine',
    icon: 'eye-slash',
    chip: 'bg-violet-50 text-violet-700 border-dashed border-violet-400',
  },
  unknown: {
    label: 'Unknown',
    icon: 'eye-slash',
    chip: 'bg-violet-50 text-violet-700 border-dashed border-violet-400',
  },
};

/** 'not_met' / 'Not Met' / 'NOT MET' all look up the same entry. */
function statusKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

// ─────────────────────────── Data hook ───────────────────────────

/**
 * Stale-while-revalidate phase, mirroring `useFetchPhase` in components/govern/useAwsCost.ts:
 * `loading` means "nothing to display yet", `refreshing` means a re-read is in flight over
 * a record that is already on screen.
 */
function useFetchPhase() {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const loadedOnce = useRef(false);
  const begin = useCallback(() => {
    if (loadedOnce.current) setRefreshing(true);
    else setLoading(true);
  }, []);
  const end = useCallback(() => {
    loadedOnce.current = true;
    setLoading(false);
    setRefreshing(false);
  }, []);
  return { loading, refreshing, begin, end };
}

interface UseConformanceResult {
  loading: boolean;
  refreshing: boolean;
  data: GovernAgentSec05ConformanceResponse | null;
  error: string | null;
  refresh: () => void;
  live: boolean;
}

function useAgentSec05Conformance(): UseConformanceResult {
  const { loading, refreshing, begin, end } = useFetchPhase();
  const [data, setData] = useState<GovernAgentSec05ConformanceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    begin();
    governAuditPostureApi
      .conformance()
      .then(res => {
        if (cancelled) return;
        setData(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Previous content is dropped: a failed read must not leave an older conformance
        // record on screen looking current.
        setData(null);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) end();
      });
    return () => {
      cancelled = true;
    };
  }, [nonce, begin, end]);

  const refresh = useCallback(() => setNonce(n => n + 1), []);

  return { loading, refreshing, data, error, refresh, live: !!data?.live };
}

// ─────────────────────────── Small pieces ───────────────────────────

function Skeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 space-y-2">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="h-5 rounded bg-slate-100 animate-pulse" style={{ width: `${96 - i * 9}%` }} />
      ))}
    </div>
  );
}

function Unknown({ title }: { title: string }) {
  return (
    <span className="text-slate-400 cursor-help" title={title}>
      {UNKNOWN}
    </span>
  );
}

/**
 * One status word. Known vocabulary gets a mapped chip with a glyph; anything else is shown
 * raw in mono with a marker, because quietly mapping an unknown status onto "met" or "not
 * met" would be inventing a finding.
 */
function StatusChip({ status }: { status: string }) {
  if (!status) {
    return <Unknown title="The response carried no status for this row." />;
  }
  const cfg = STATUS_CHIP[statusKey(status)];
  if (!cfg) {
    return (
      <span
        className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-slate-100 text-slate-700 border-slate-300 font-mono whitespace-nowrap"
        title="This status is outside the known vocabulary, so it is shown exactly as the response sent it rather than mapped onto a known value."
      >
        <Icon name="exclamation-circle" className="w-3 h-3" />
        {status}
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${cfg.chip}`}
    >
      <Icon name={cfg.icon} className="w-3 h-3" />
      {cfg.label}
    </span>
  );
}

function CoverageChip({ coverage }: { coverage: GovernAgentSec05HopCoverage }) {
  const cfg = COVERAGE_CONFIG[coverage];
  if (!cfg) {
    return (
      <span
        className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-slate-100 text-slate-700 border-slate-300 font-mono whitespace-nowrap"
        title="This coverage value is outside full / partial / none, so it is shown exactly as the response sent it."
      >
        <Icon name="exclamation-circle" className="w-3 h-3" />
        {String(coverage)}
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${cfg.chip}`}
      title={cfg.meaning}
    >
      <Icon name={cfg.icon} className="w-3 h-3" />
      {cfg.label}
    </span>
  );
}

function SectionCard({
  title,
  subtitle,
  right,
  children,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-5 py-3 border-b border-slate-100 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
          {subtitle && <p className="text-[11px] text-slate-500 mt-0.5">{subtitle}</p>}
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

function DocLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[11px] text-indigo-600 hover:text-indigo-800 flex items-center gap-1 whitespace-nowrap"
    >
      {label}
      <Icon name="arrow-top-right-on-square" className="w-3 h-3" />
    </a>
  );
}

function EmptySection({ title, body }: { title: string; body: string }) {
  return (
    <div className="px-5 py-8 text-center">
      <Icon name="minus-circle" className="w-9 h-9 text-slate-300 mx-auto mb-2" />
      <div className="text-sm font-semibold text-slate-700">{title}</div>
      <p className="text-xs text-slate-500 max-w-xl mx-auto mt-1 leading-relaxed">{body}</p>
    </div>
  );
}

// ─────────────────────────── Maturity ───────────────────────────

/**
 * The maturity level, with its note. `null` is "Not determined" in words and in slate, with
 * every tick left unfilled — a null level must never be shown as 1 or as 0, and the note is
 * the only justification for whatever number is shown.
 */
function MaturityCard({ level, note }: { level: number | null; note: string }) {
  const determined = typeof level === 'number' && Number.isFinite(level);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="text-[10px] font-medium text-slate-500 uppercase tracking-wide">
            AGENTSEC05 maturity level
          </div>
          <div className="flex items-baseline gap-2 mt-1">
            {determined ? (
              <>
                <span className="text-3xl font-semibold text-slate-900">{level}</span>
                <span className="text-sm text-slate-400">of {MATURITY_MAX}</span>
              </>
            ) : (
              <span
                className="text-xl font-semibold text-slate-500 cursor-help"
                title="The response returned maturity_level: null. The level was not determined, which is not the same as level 0 or level 1."
              >
                Not determined
              </span>
            )}
          </div>

          {/* Tick marks carry a text label beside them, so the level is never conveyed by
              filled boxes alone. */}
          <div className="flex items-center gap-1.5 mt-3" role="img" aria-label={determined ? `Maturity level ${level} of ${MATURITY_MAX}` : 'Maturity level not determined'}>
            {Array.from({ length: MATURITY_MAX }).map((_, i) => {
              const filled = determined && i < (level as number);
              return (
                <span
                  key={i}
                  className={`h-2 w-8 rounded-full border ${
                    filled ? 'bg-indigo-500 border-indigo-500' : 'bg-slate-100 border-slate-200'
                  }`}
                />
              );
            })}
            <span className="text-[10px] text-slate-400 ml-1">
              {determined ? `level ${level}` : 'no level established'}
            </span>
          </div>
        </div>

        <div className="max-w-xl">
          <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">
            Why this level
          </div>
          {note ? (
            <p className="text-[11px] text-slate-600 leading-relaxed">{note}</p>
          ) : (
            <p className="text-[11px] text-slate-400 leading-relaxed">
              The response carried no maturity note, so there is no stated justification for the
              level shown. Treat the level as unsupported until the note is populated.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Steps table ───────────────────────────

function StepsTable({ steps }: { steps: GovernAgentSec05Step[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
            <th scope="col" className="px-4 py-2 text-left font-medium">Step</th>
            <th scope="col" className="px-4 py-2 text-left font-medium">Title</th>
            <th scope="col" className="px-4 py-2 text-left font-medium">Status</th>
            <th scope="col" className="px-4 py-2 text-left font-medium">Observed evidence</th>
            <th scope="col" className="px-4 py-2 text-left font-medium">Source</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {steps.map((step, idx) => (
            <tr key={`${step.step}-${idx}`} className="align-top hover:bg-slate-50/40">
              <td className="px-4 py-2.5 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                {step.step || <Unknown title="The response carried no step identifier." />}
              </td>
              <td className="px-4 py-2.5 text-xs font-medium text-slate-900 max-w-[220px]">
                {step.title || <Unknown title="The response carried no step title." />}
              </td>
              <td className="px-4 py-2.5">
                <StatusChip status={step.status} />
              </td>
              <td className="px-4 py-2.5 text-[11px] text-slate-700 leading-relaxed max-w-md whitespace-pre-wrap break-words">
                {step.evidence || <Unknown title="No observed value came back for this step." />}
              </td>
              <td className="px-4 py-2.5 max-w-xs">
                {step.source ? (
                  <code className="block text-[11px] font-mono text-slate-700 bg-slate-900/[0.03] border border-slate-200 rounded px-1.5 py-1 leading-relaxed whitespace-pre-wrap break-all">
                    {step.source}
                  </code>
                ) : (
                  <span className="text-[10px] text-rose-700">
                    no source named, so this row cannot be re-run
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Tally the step statuses so a section header states what it contains, not just how many. */
function stepTally(steps: GovernAgentSec05Step[]): string {
  if (steps.length === 0) return 'no steps returned';
  const counts = new Map<string, number>();
  for (const s of steps) {
    const key = statusKey(s.status || 'unknown');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, n]) => `${n} ${STATUS_CHIP[key]?.label.toLowerCase() ?? key}`)
    .join(' · ');
}

// ─────────────────────────── Hop matrix ───────────────────────────

/**
 * The hop tally. Four coverage words in, plus the three accounting terms the headline and
 * the finding banner are driven from.
 *
 * THREE BUCKETS, NEVER TWO
 * ------------------------
 * `covered + uncovered + unknown === total` for any payload using the known vocabulary, and
 * `uncovered` is `none` ALONE. That split is the entire point of the type: `none` is a read
 * that answered and found no trail, `unknown` is a read that settled nothing. Folding
 * `unknown` into `uncovered` would make a failed read indistinguishable from a measured
 * absence and would publish manufactured findings under a rose banner — the same class of
 * defect as a manufactured pass, and the exact defect `_hop_coverage` was fixed for on the
 * backend (`d = lg.data if lg.ok else {}` plus four `or 0`s published three false `none`s).
 *
 * `covered` counts `partial` as well as `full` because the three buckets have to add up to
 * the row count. It is NOT a pass claim: a partial trail is not a non-repudiation trail, and
 * `partial` keeps its own tile, its own amber and its own word on screen.
 */
export interface HopTally {
  full: number;
  partial: number;
  none: number;
  unknown: number;
  /**
   * Coverage words outside the four this page has a config for. The wire type is a union but
   * the wire is not, and `CoverageChip` already renders such a value raw rather than mapping
   * it onto a neighbour. It is counted here so the buckets stay accountable against `total`
   * instead of a row silently evaporating from the census.
   */
  unrecognised: number;
  /** `hops.length` — every row received, however it is worded. */
  total: number;
  /** `full + partial`: some trail exists at this boundary. Not a pass. */
  covered: number;
  /** MEASURED absence, `none` only. This is the finding count. */
  uncovered: number;
}

export function tallyHops(hops: readonly GovernAgentSec05Hop[]): HopTally {
  const counts: Record<GovernAgentSec05HopCoverage, number> = {
    full: 0,
    partial: 0,
    none: 0,
    unknown: 0,
  };
  let unrecognised = 0;

  for (const hop of hops) {
    // `hasOwnProperty`, not `in`: `'constructor' in counts` is TRUE through the prototype
    // chain, so `counts[hop.coverage] += 1` on an off-vocabulary word could append to a
    // function instead of bucketing the row. COVERAGE_CONFIG is the vocabulary because it is
    // exactly the set this page can render a word, a glyph and a meaning for.
    if (Object.prototype.hasOwnProperty.call(COVERAGE_CONFIG, hop.coverage)) {
      counts[hop.coverage] += 1;
    } else {
      unrecognised += 1;
    }
  }

  return {
    ...counts,
    unrecognised,
    total: hops.length,
    covered: counts.full + counts.partial,
    // `unknown` is deliberately NOT added here. This number is the finding count an auditor
    // reads first, and a hop we hold no evidence about is not a finding. Counting it would
    // inflate the finding count with absences of evidence.
    uncovered: counts.none,
  };
}

function HopMatrix({ hops }: { hops: GovernAgentSec05Hop[] }) {
  const tally = useMemo(() => tallyHops(hops), [hops]);
  const uncovered = tally.uncovered;

  return (
    <div className="space-y-3">
      {/* The headline an auditor reads first: how many hops have no trail at all. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
        {COVERAGE_ORDER.map(coverage => {
          const cfg = COVERAGE_CONFIG[coverage];
          // `HopTally` declares all four keys, so each is a number and `?? 0` would be dead.
          const count = tally[coverage];
          return (
            <StatCard
              key={coverage}
              label={cfg.tileLabel}
              value={count}
              sub={hops.length > 0 ? `of ${hops.length} hop${hops.length === 1 ? '' : 's'}` : 'no hops returned'}
              variant={
                count === 0
                  ? 'muted'
                  : coverage === 'full'
                    ? 'success'
                    : coverage === 'partial'
                      ? 'warning'
                      // `unknown` must not read as alarm. The fall-through arm used to tint
                      // "we hold no evidence" the same rose as "this boundary is untraced",
                      // and a false finding is exactly as dishonest as a false pass.
                      : coverage === 'unknown'
                        ? 'info'
                        : 'danger'
              }
              icon={
                <Icon
                  name={cfg.icon}
                  className={`w-4 h-4 ${
                    count === 0
                      ? 'text-slate-300'
                      : coverage === 'full'
                        ? 'text-emerald-500'
                        : coverage === 'partial'
                          ? 'text-amber-500'
                          : coverage === 'unknown'
                            ? 'text-violet-500'
                            : 'text-rose-500'
                  }`}
                />
              }
            />
          );
        })}
      </div>

      {uncovered > 0 && (
        <div className="rounded-xl border border-rose-200 bg-rose-50/60 px-4 py-3 flex items-start gap-2">
          <Icon name="exclamation-triangle" className="w-5 h-5 text-rose-500 flex-shrink-0 mt-0.5" />
          <div>
            <div className="text-sm font-semibold text-rose-900">
              {uncovered} of {hops.length} hop{hops.length === 1 ? '' : 's'}{' '}
              {uncovered === 1 ? 'has' : 'have'} no audit trail
            </div>
            <p className="text-[11px] text-rose-800 mt-1 leading-relaxed">
              An event at a hop marked None is not recorded anywhere, so it cannot be reconstructed
              after the fact and cannot be put in front of an auditor. A trail that covers some hops
              and not others is not a non-repudiation trail for the request as a whole.
            </p>
          </div>
        </div>
      )}

      <SectionCard
        title="Hop coverage matrix"
        subtitle="Each point in an agent request path where an event could be recorded, and whether it is."
        right={
          <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 whitespace-nowrap">
            {hops.length} hop{hops.length === 1 ? '' : 's'}
          </span>
        }
      >
        {hops.length === 0 ? (
          <EmptySection
            title="The response returned no hops"
            body="The conformance read answered with an empty hop list. That is an empty read, not full coverage, and no hop is invented to fill it."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
                  <th scope="col" className="px-4 py-2 text-left font-medium">Hop</th>
                  <th scope="col" className="px-4 py-2 text-left font-medium">Coverage</th>
                  <th scope="col" className="px-4 py-2 text-left font-medium">What it means</th>
                  <th scope="col" className="px-4 py-2 text-left font-medium">Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {hops.map((hop, idx) => {
                  const cfg = COVERAGE_CONFIG[hop.coverage];
                  return (
                    <tr
                      key={`${hop.hop}-${idx}`}
                      className={`align-top hover:bg-slate-50/40 ${hop.coverage === 'none' ? 'bg-rose-50/20' : ''}`}
                    >
                      <td className="px-4 py-2.5 text-xs font-medium text-slate-900">
                        {hop.hop || <Unknown title="The response carried no hop name." />}
                      </td>
                      <td className="px-4 py-2.5">
                        <CoverageChip coverage={hop.coverage} />
                      </td>
                      <td className="px-4 py-2.5 text-[11px] text-slate-600 leading-relaxed max-w-sm">
                        {cfg ? cfg.meaning : 'This coverage value is outside full, partial and none.'}
                      </td>
                      <td className="px-4 py-2.5 max-w-xs">
                        {hop.source ? (
                          <code className="block text-[11px] font-mono text-slate-700 bg-slate-900/[0.03] border border-slate-200 rounded px-1.5 py-1 leading-relaxed whitespace-pre-wrap break-all">
                            {hop.source}
                          </code>
                        ) : (
                          <span className="text-[10px] text-slate-500">
                            no source named for this hop
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
    </div>
  );
}

// ─────────────────────────── Rollup scope ───────────────────────────

/**
 * WHAT THIS PAGE IS NOT.
 *
 * A reader can reasonably assume that a framework-conformance page rolls up into the
 * Compliance Center, and this one does not. The reason is structural rather than a defect:
 * AGENTSEC05 comes from the AWS Well-Architected AGENTIC AI Lens, and AVA's compliance
 * catalog has no control row for it (see `CATALOG_CENSUS` for the measurement and its gate).
 * Leaving that unsaid lets an auditor read the rose finding banner above as something that
 * moves a compliance number somewhere, when nothing downstream consumes it.
 *
 * Calm, not alarm: slate, an information glyph, no rose. This is not a finding — it is the
 * scope of the findings above, and overstating scope is its own kind of dishonesty.
 */
function RollupScopeNote() {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm px-5 py-4 flex items-start gap-3">
      <Icon name="information-circle" className="w-5 h-5 text-slate-400 flex-shrink-0 mt-0.5" />
      <div className="space-y-2">
        <div className="text-sm font-semibold text-slate-900">
          Scope: this record does not reach the Compliance Center score
        </div>
        <p className="text-[11px] text-slate-600 leading-relaxed">
          AGENTSEC05 is a capability of the AWS Well-Architected <strong className="font-semibold">Agentic AI</strong> Lens.
          AVA's compliance catalog carries no control row for it: all {CATALOG_CENSUS.controls} controls
          across all {CATALOG_CENSUS.frameworks} frameworks were walked and {CATALOG_CENSUS.agentsec05Rows} AGENTSEC05
          rows were found. The only AWS lens the catalog holds is the Responsible AI Lens, which is a
          different lens. So a finding on this page moves no number in the Compliance Center — and
          equally, the absence of an AGENTSEC05 row there is not a pass.
        </p>
        <p className="text-[11px] text-slate-600 leading-relaxed">
          <code className="font-mono text-[10px] bg-slate-900/[0.04] border border-slate-200 rounded px-1 py-0.5">
            hop_coverage
          </code>{' '}
          drives the finding count above and nothing else. It is not an input to the maturity level
          shown at the top of this page, which is derived from control ids alone; it feeds no score
          and no rollup; and it is in no export.
        </p>
      </div>
    </div>
  );
}

// ─────────────────────────── Page ───────────────────────────

/**
 * `embedded` swaps the page chrome for a section header so this component can be mounted as
 * a TAB of an Audit & Incidents workspace as well as served on its own route. WRAPPER ONLY —
 * the measured maturity level, the BP01/BP02 steps, `hop_coverage` and its on-screen scope
 * note are rendered identically in both modes. Nothing about the measurement is conditional
 * on how the component is mounted, which is the only way two mount points can be trusted not
 * to state two different maturity levels.
 */
export default function AgentSec05Conformance({ embedded = false }: { embedded?: boolean } = {}) {
  const { loading, refreshing, data, error, refresh, live } = useAgentSec05Conformance();
  const Shell = embedded ? AuditEmbedLayout : GovernPageLayout;

  const clauses = data?.capability_intent ?? [];
  const bp01 = data?.bp01_steps ?? [];
  const bp02 = data?.bp02_steps ?? [];
  const hops = data?.hop_coverage ?? [];

  /**
   * The page badge, following the AuditEvidence precedent: `LiveDataBadge` is driven by the
   * response's own `live` field (and degrades to a Demo badge when it is false), but a read
   * that never landed gets an explicit Unavailable chip instead. A failed read is not demo
   * data, and badging it "Demo" would describe a record that is not on the page.
   */
  const badge = loading ? (
    <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
      <Icon name="spinner" className="w-3 h-3 animate-spin" />
      Reading source
    </span>
  ) : !data ? (
    <span
      className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-rose-50 text-rose-700 border border-rose-200 cursor-help"
      title="GET /api/v1/govern/audit/conformance did not return a record. Nothing is measured and nothing is shown."
    >
      <Icon name="exclamation-triangle" className="w-3 h-3" />
      Unavailable
    </span>
  ) : (
    <LiveDataBadge
      source={data.source || 'AWS configuration reads'}
      detail={`Conformance record read from ${data.source}: ${clauses.length} capability-intent clauses, ${bp01.length} BP01 steps, ${bp02.length} BP02 steps, ${hops.length} hops.`}
      live={live}
    />
  );

  return (
    <Shell
      title="AGENTSEC05 Conformance Record"
      description="The conformance record for the AWS Well-Architected Agentic AI Lens capability AGENTSEC05, Agent observability and non-repudiation. Maturity, capability intent, every BP01 and BP02 implementation step, and the hop-coverage matrix, each with the source that was read for it."
      backPath="/govern/audit"
      backLabel="Audit & Incidents"
      badge={badge}
      actions={
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={refresh}
            disabled={loading || refreshing}
            className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50 flex items-center gap-1"
          >
            <Icon name="arrow-path" className={`w-3 h-3 ${loading || refreshing ? 'animate-spin' : ''}`} />
            Re-read
          </button>
          <DocLink href={BP01_DOC} label="BP01 in the Agentic AI Lens" />
          <DocLink href={BP02_DOC} label="BP02 in the Agentic AI Lens" />
          <Link
            to="/govern/audit/posture"
            className="text-xs text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
          >
            Control evidence table
            <Icon name="arrow-right" className="w-3 h-3" />
          </Link>
        </div>
      }
    >
      <div className="space-y-4">
        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3">
            <div className="flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5" />
              <div>
                <div className="text-sm font-semibold text-rose-800">The conformance read did not complete</div>
                <p className="text-[11px] text-rose-700 mt-1 leading-relaxed break-words">{error}</p>
                <p className="text-[11px] text-rose-700 mt-1 leading-relaxed">
                  Nothing is rendered below. An unreachable endpoint is not a conformance record of
                  zero, and no previous reading is left on screen to stand in for this one.
                </p>
              </div>
            </div>
          </div>
        )}

        {data?.note && (
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3 flex items-start gap-2">
            <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide">
                Note from the source
              </div>
              <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">{data.note}</p>
            </div>
          </div>
        )}

        {loading ? (
          <Skeleton rows={7} />
        ) : !data ? (
          !error && (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8 text-center">
              <Icon name="document-magnifying-glass" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <div className="text-sm font-semibold text-slate-700 mb-1">No conformance record returned</div>
              <p className="text-xs text-slate-500 max-w-2xl mx-auto leading-relaxed">
                GET /api/v1/govern/audit/conformance produced no response body. Nothing is inferred in
                its place.
              </p>
            </div>
          )
        ) : (
          <>
            {refreshing && (
              <div className="flex items-center gap-1.5 text-[10px] text-slate-500">
                <Icon name="spinner" className="w-3 h-3 animate-spin" />
                Re-reading — everything below is the previous read
              </div>
            )}

            <MaturityCard level={data.maturity_level} note={data.maturity_note} />

            {/* 1. Capability intent */}
            <SectionCard
              title="Capability intent"
              subtitle="The clauses that make up the AGENTSEC05 capability statement, and what was observed against each."
              right={
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 whitespace-nowrap">
                  {clauses.length} clause{clauses.length === 1 ? '' : 's'}
                </span>
              }
            >
              {clauses.length === 0 ? (
                <EmptySection
                  title="The response returned no capability-intent clauses"
                  body="The conformance read answered with an empty clause list. No clause is invented to fill it."
                />
              ) : (
                <div className="divide-y divide-slate-100">
                  {clauses.map((clause, idx) => (
                    <div key={`${clause.clause}-${idx}`} className="px-5 py-3 flex items-start gap-3">
                      <div className="flex-shrink-0 mt-0.5">
                        <StatusChip status={clause.status} />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-slate-900 leading-relaxed">
                          {clause.clause || <Unknown title="The response carried no clause text." />}
                        </div>
                        <p className="text-[11px] text-slate-600 mt-1 leading-relaxed whitespace-pre-wrap break-words">
                          {clause.evidence || (
                            <Unknown title="No observed value came back for this clause." />
                          )}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </SectionCard>

            {/* 2. BP01 */}
            <SectionCard
              title="BP01 implementation steps"
              subtitle={`Comprehensive agent action logging. ${stepTally(bp01)}.`}
              right={<DocLink href={BP01_DOC} label="BP01 reference" />}
            >
              {bp01.length === 0 ? (
                <EmptySection
                  title="The response returned no BP01 steps"
                  body="The conformance read answered with an empty BP01 step list. No step is invented to fill it."
                />
              ) : (
                <StepsTable steps={bp01} />
              )}
            </SectionCard>

            {/* 3. BP02 */}
            <SectionCard
              title="BP02 implementation steps"
              subtitle={`Tamper-evident audit trails. ${stepTally(bp02)}.`}
              right={<DocLink href={BP02_DOC} label="BP02 reference" />}
            >
              {bp02.length === 0 ? (
                <EmptySection
                  title="The response returned no BP02 steps"
                  body="The conformance read answered with an empty BP02 step list. No step is invented to fill it."
                />
              ) : (
                <StepsTable steps={bp02} />
              )}
            </SectionCard>

            {/* 4. Hop coverage — what the customer actually asked about */}
            <HopMatrix hops={hops} />

            {/* 5. The scope of everything above: it stops here. */}
            <RollupScopeNote />

            <div className="text-[11px] text-slate-500">
              Source: <span className="font-mono">{data.source || <Unknown title="The response named no source." />}</span>
              {' · '}
              <span className="font-mono">GET /api/v1/govern/audit/conformance</span>
            </div>
          </>
        )}
      </div>
    </Shell>
  );
}

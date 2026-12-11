/**
 * NonRepudiationPosture — the control-by-control evidence table for AGENTSEC05
 * ("Agent observability and non-repudiation", AWS Well-Architected Agentic AI Lens).
 *
 * WHY THIS PAGE EXISTS
 * --------------------
 * The previous audit surface shipped four invented trace spans and a random number
 * labelled as a SHA-256 attestation. Nothing on this page is derived, estimated,
 * interpolated or placeheld. Every row is one observation read from live AWS
 * configuration, and every row carries `evidence_source`: the exact AWS API call that
 * produced it. That column is the point of the page — an auditor can re-run each call
 * themselves and get the same answer, which is why it is rendered in full, in mono,
 * with a copy button, and NOT hidden in a tooltip.
 *
 * THE DISTINCTION THIS PAGE MUST NOT LOSE
 * ---------------------------------------
 * `not_met` means we looked and the control is absent. `cannot_determine` means we were
 * not allowed to look (no permission, or the API was unreachable). Conflating them is the
 * worst failure an audit surface can have: one is a gap to remediate, the other is an
 * unknown that invalidates the reading. They therefore differ in colour AND in icon AND
 * in words, they are counted in separate tiles, and `cannot_determine` gets its own
 * banner when any row lands in it. Status is never conveyed by colour alone.
 *
 * WHAT IS DELIBERATELY ABSENT
 *   • No client-side integrity hash, no "verified" or "attested" claim. This page reports
 *     what AWS returned; it does not vouch for it.
 *   • No prompt or completion content. The endpoint returns none and none is rendered.
 *   • No fallback row set. An absent field renders as an explicit unknown state, and an
 *     unreachable endpoint renders as an unreachable endpoint, not as an empty posture.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import GovernPageLayout from '../GovernPageLayout';
import AuditEmbedLayout from './AuditEmbedLayout';
import StatCard, { type StatCardVariant } from '../StatCard';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import {
  governAuditPostureApi,
  type GovernAuditControl,
  type GovernAuditControlSeverity,
  type GovernAuditControlStatus,
  type GovernAuditPostureResponse,
} from '../../../api/client';

// ─────────────────────────── Constants ───────────────────────────

/** Unknown / not returned. Muted slate, never a 0 and never in a success colour. */
const UNKNOWN = '—';

const AGENTSEC05_DOC =
  'https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec05.html';

/**
 * The four statuses, with four distinct treatments.
 *
 * `not_met` (rose, x-circle) and `cannot_determine` (violet, eye-slash) are the pair that
 * must never look alike: different hue, different glyph, different word, and a different
 * one-line meaning spelled out in the legend. The `meaning` string is the plain-words
 * explanation an auditor reads; it is not a tooltip substitute for the label.
 */
const STATUS_CONFIG: Record<
  GovernAuditControlStatus,
  {
    label: string;
    icon: IconName;
    chip: string;
    tile: StatCardVariant;
    tileIcon: string;
    row: string;
    meaning: string;
  }
> = {
  met: {
    label: 'Met',
    icon: 'check-circle',
    chip: 'bg-emerald-50 text-emerald-700 border-emerald-300',
    tile: 'success',
    tileIcon: 'text-emerald-500',
    row: '',
    meaning: 'Observed in AWS configuration and satisfied.',
  },
  partial: {
    label: 'Partial',
    icon: 'circle-half',
    chip: 'bg-amber-50 text-amber-700 border-amber-300',
    tile: 'warning',
    tileIcon: 'text-amber-500',
    row: '',
    meaning: 'Observed in AWS configuration and only partly satisfied.',
  },
  not_met: {
    label: 'Not met',
    icon: 'x-circle',
    chip: 'bg-rose-50 text-rose-700 border-rose-300',
    tile: 'danger',
    tileIcon: 'text-rose-500',
    row: '',
    meaning: 'We looked, and the control is absent. This is a gap.',
  },
  cannot_determine: {
    label: 'Cannot determine',
    icon: 'eye-slash',
    // Dashed border as a third, non-colour signal: this row is not a measurement at all.
    chip: 'bg-violet-50 text-violet-700 border-dashed border-violet-400',
    tile: 'info',
    tileIcon: 'text-violet-500',
    row: 'bg-violet-50/30',
    meaning:
      'We were not able to look (permission denied, or the API could not be reached). This is an unknown, NOT a gap and NOT a pass.',
  },
};

/** Order the tiles and the filter in: good news first, unknowns last. */
const STATUS_ORDER: GovernAuditControlStatus[] = ['met', 'partial', 'not_met', 'cannot_determine'];

const SEVERITY_CONFIG: Record<GovernAuditControlSeverity, { label: string; chip: string }> = {
  high: { label: 'High', chip: 'bg-rose-100 text-rose-700 border-rose-200' },
  medium: { label: 'Medium', chip: 'bg-amber-100 text-amber-700 border-amber-200' },
  low: { label: 'Low', chip: 'bg-slate-100 text-slate-600 border-slate-200' },
};

const SEVERITY_WEIGHT: Record<GovernAuditControlSeverity, number> = { high: 0, medium: 1, low: 2 };

// ─────────────────────────── Data hook ───────────────────────────

/**
 * Stale-while-revalidate phase, mirroring `useFetchPhase` in components/govern/useAwsCost.ts:
 * `loading` means "nothing to display yet", `refreshing` means a re-read is in flight over
 * rows that are already on screen. A re-read must not blank an evidence table.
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

interface UseAuditPostureResult {
  loading: boolean;
  refreshing: boolean;
  data: GovernAuditPostureResponse | null;
  /** The thrown reason when the read did not land. Printed verbatim, never swallowed. */
  error: string | null;
  refresh: () => void;
  live: boolean;
}

function useAuditPosture(): UseAuditPostureResult {
  const { loading, refreshing, begin, end } = useFetchPhase();
  const [data, setData] = useState<GovernAuditPostureResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    begin();
    governAuditPostureApi
      .posture()
      .then(res => {
        if (cancelled) return;
        setData(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // The previous rows are dropped on failure: a failed read must not leave an older
        // posture on screen looking current.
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

function StatusChip({ status }: { status: GovernAuditControlStatus }) {
  const cfg = STATUS_CONFIG[status];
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

function SeverityChip({ severity }: { severity: GovernAuditControlSeverity }) {
  const cfg = SEVERITY_CONFIG[severity] ?? null;
  if (!cfg) {
    // An unrecognised severity is shown raw rather than silently bucketed as low.
    return (
      <span className="inline-flex items-center text-[10px] font-medium px-1.5 py-0.5 rounded border bg-slate-100 text-slate-600 border-slate-200 font-mono">
        {String(severity)}
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center text-[10px] font-semibold px-1.5 py-0.5 rounded border ${cfg.chip}`}>
      {cfg.label}
    </span>
  );
}

/**
 * Copy one AWS API call to the clipboard so the auditor can paste and re-run it.
 * Falls back to a visible "copy failed" state rather than pretending it worked.
 */
function CopyCall({ value }: { value: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const onCopy = useCallback(() => {
    if (!navigator.clipboard?.writeText) {
      setState('failed');
      return;
    }
    navigator.clipboard
      .writeText(value)
      .then(() => setState('copied'))
      .catch(() => setState('failed'));
  }, [value]);

  useEffect(() => {
    if (state === 'idle') return;
    const t = window.setTimeout(() => setState('idle'), 2000);
    return () => window.clearTimeout(t);
  }, [state]);

  return (
    <button
      type="button"
      onClick={onCopy}
      className="inline-flex items-center gap-1 text-[10px] text-slate-500 hover:text-slate-800 px-1.5 py-0.5 rounded border border-slate-200 bg-white hover:bg-slate-50 whitespace-nowrap"
      aria-label="Copy this AWS API call"
    >
      <Icon name={state === 'copied' ? 'check' : state === 'failed' ? 'exclamation-triangle' : 'clipboard'} className="w-3 h-3" />
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}
    </button>
  );
}

/** A field the response did not populate. Explicit, never a stand-in value. */
function Unknown({ title }: { title: string }) {
  return (
    <span className="text-slate-400 cursor-help" title={title}>
      {UNKNOWN}
    </span>
  );
}

// ─────────────────────────── Legend ───────────────────────────

/**
 * The legend is load-bearing, not decoration: it is where "we looked and it is absent" is
 * separated from "we were not allowed to look", in words, for every reader including one
 * who cannot distinguish the two hues.
 */
function StatusLegend() {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="text-[11px] font-semibold text-slate-700 uppercase tracking-wide mb-2">
        What each status means
      </div>
      <dl className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2">
        {STATUS_ORDER.map(status => (
          <div key={status} className="flex items-start gap-2">
            <dt className="flex-shrink-0 mt-0.5">
              <StatusChip status={status} />
            </dt>
            <dd className="text-[11px] text-slate-600 leading-relaxed">{STATUS_CONFIG[status].meaning}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// ─────────────────────────── Evidence table ───────────────────────────

function ControlRow({ control }: { control: GovernAuditControl }) {
  const cfg = STATUS_CONFIG[control.status];
  const unrecognisedStatus = !cfg;

  return (
    <tr className={`align-top ${cfg?.row ?? ''} hover:bg-slate-50/40`}>
      <td className="px-4 py-3">
        <div className="text-xs font-medium text-slate-900">{control.name || <Unknown title="The response carried no control name." />}</div>
        <div className="font-mono text-[10px] text-slate-400 mt-0.5 break-all">{control.id}</div>
      </td>

      <td className="px-4 py-3">
        {control.agentsec05_step ? (
          <span className="inline-flex items-center text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 whitespace-nowrap">
            {control.agentsec05_step}
          </span>
        ) : (
          <Unknown title="The response did not say which AGENTSEC05 step this control belongs to." />
        )}
      </td>

      <td className="px-4 py-3">
        {unrecognisedStatus ? (
          <span
            className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-slate-100 text-slate-700 border-slate-300 font-mono"
            title="The response returned a status outside the four known values. It is shown raw rather than mapped onto one of them."
          >
            <Icon name="exclamation-circle" className="w-3 h-3" />
            {String(control.status)}
          </span>
        ) : (
          <StatusChip status={control.status} />
        )}
      </td>

      <td className="px-4 py-3">
        <SeverityChip severity={control.severity} />
      </td>

      <td className="px-4 py-3">
        {control.evidence ? (
          <div className="text-[11px] text-slate-800 leading-relaxed max-w-md whitespace-pre-wrap break-words">
            {control.evidence}
          </div>
        ) : (
          <Unknown title="No observed value came back for this control." />
        )}
        {control.remediation && (
          <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 max-w-md">
            <Icon name="wrench-screwdriver" className="w-3 h-3 text-slate-400 flex-shrink-0 mt-0.5" />
            <div>
              <div className="text-[9px] font-semibold text-slate-500 uppercase tracking-wide">Remediation</div>
              <div className="text-[11px] text-slate-600 leading-relaxed">{control.remediation}</div>
            </div>
          </div>
        )}
      </td>

      {/* The most important column on the page: the call an auditor re-runs. */}
      <td className="px-4 py-3">
        {control.evidence_source ? (
          <div className="rounded-lg border border-slate-300 bg-slate-900/[0.03] px-2.5 py-2 max-w-sm">
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-[9px] font-semibold text-slate-500 uppercase tracking-wide">
                Re-run this call
              </span>
              <CopyCall value={control.evidence_source} />
            </div>
            <code className="block text-[11px] font-mono text-slate-800 leading-relaxed whitespace-pre-wrap break-all">
              {control.evidence_source}
            </code>
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-rose-300 bg-rose-50/60 px-2.5 py-2 max-w-sm">
            <div className="text-[10px] font-semibold text-rose-700">No source call returned</div>
            <p className="text-[10px] text-rose-700 leading-relaxed mt-0.5">
              This row names no AWS API call, so the observation above cannot be independently
              re-run. Treat it as unverifiable.
            </p>
          </div>
        )}
      </td>
    </tr>
  );
}

// ─────────────────────────── Page ───────────────────────────

type StatusFilter = 'all' | GovernAuditControlStatus;

/**
 * `embedded` swaps the page chrome for a section header so this component can be mounted as
 * a TAB of an Audit & Incidents workspace as well as served on its own route. It changes the
 * WRAPPER only: the badge, the Re-read control, the description and every row below are
 * identical in both modes, because the two mounts must never disagree about this measurement.
 * See AuditEmbedLayout for what the embedded wrapper keeps and drops.
 */
export default function NonRepudiationPosture({ embedded = false }: { embedded?: boolean } = {}) {
  const { loading, refreshing, data, error, refresh, live } = useAuditPosture();
  const [filter, setFilter] = useState<StatusFilter>('all');
  const Shell = embedded ? AuditEmbedLayout : GovernPageLayout;

  const controls = data?.controls ?? [];
  const summary = data?.summary ?? null;

  /**
   * Counts come from the response's own `summary`. The derived tally is computed only to
   * detect disagreement, which is surfaced rather than resolved — silently preferring one
   * of two different numbers is how an audit surface starts lying.
   */
  const derived = useMemo(() => {
    const tally: Record<GovernAuditControlStatus, number> = {
      met: 0,
      partial: 0,
      not_met: 0,
      cannot_determine: 0,
    };
    for (const c of controls) {
      if (c.status in tally) tally[c.status] += 1;
    }
    return tally;
  }, [controls]);

  const mismatch = useMemo(() => {
    if (!summary) return null;
    const diffs = STATUS_ORDER.filter(s => summary[s] !== derived[s]);
    return diffs.length > 0 ? diffs : null;
  }, [summary, derived]);

  const sorted = useMemo(() => {
    // High severity and unknowns surface first: both are what an auditor opens this for.
    const statusWeight: Record<string, number> = { cannot_determine: 0, not_met: 1, partial: 2, met: 3 };
    return [...controls].sort((a, b) => {
      const sw = (statusWeight[a.status] ?? 4) - (statusWeight[b.status] ?? 4);
      if (sw !== 0) return sw;
      const vw = (SEVERITY_WEIGHT[a.severity] ?? 3) - (SEVERITY_WEIGHT[b.severity] ?? 3);
      if (vw !== 0) return vw;
      return (a.agentsec05_step || '').localeCompare(b.agentsec05_step || '') || a.id.localeCompare(b.id);
    });
  }, [controls]);

  const visible = useMemo(
    () => (filter === 'all' ? sorted : sorted.filter(c => c.status === filter)),
    [sorted, filter],
  );

  const cannotDetermine = summary?.cannot_determine ?? derived.cannot_determine;
  const sourcelessRows = useMemo(() => controls.filter(c => !c.evidence_source).length, [controls]);

  /**
   * The page badge, following the AuditEvidence precedent: `LiveDataBadge` is driven by the
   * response's own `live` field (and degrades to a Demo badge when it is false), but a read
   * that never landed gets an explicit Unavailable chip instead. A failed read is not demo
   * data, and badging it "Demo" would describe rows that are not on the page.
   */
  const badge = loading ? (
    <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
      <Icon name="spinner" className="w-3 h-3 animate-spin" />
      Reading source
    </span>
  ) : !data ? (
    <span
      className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-rose-50 text-rose-700 border border-rose-200 cursor-help"
      title="GET /api/v1/govern/audit/posture did not return a posture. Nothing is measured and nothing is shown."
    >
      <Icon name="exclamation-triangle" className="w-3 h-3" />
      Unavailable
    </span>
  ) : (
    <LiveDataBadge
      source={data.source || 'AWS configuration reads'}
      detail={`${controls.length} control${controls.length === 1 ? '' : 's'} read from ${data.source}. Every row carries the AWS API call that produced it.`}
      live={live}
    />
  );

  return (
    <Shell
      title="Non-Repudiation Posture"
      description="Control-by-control audit-trail posture for AGENTSEC05, read from live AWS configuration. Each row names the AWS API call that produced it so an auditor can re-run the check independently."
      backPath="/govern/audit"
      backLabel="Audit & Incidents"
      badge={badge}
      actions={
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={refresh}
            disabled={loading || refreshing}
            className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50 flex items-center gap-1"
          >
            <Icon name="arrow-path" className={`w-3 h-3 ${loading || refreshing ? 'animate-spin' : ''}`} />
            Re-read
          </button>
          <a
            href={AGENTSEC05_DOC}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-slate-500 hover:text-slate-800 flex items-center gap-1"
          >
            AGENTSEC05 in the Agentic AI Lens
            <Icon name="arrow-top-right-on-square" className="w-3 h-3" />
          </a>
          <Link
            to="/govern/audit/conformance"
            className="text-xs text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
          >
            Conformance record
            <Icon name="arrow-right" className="w-3 h-3" />
          </Link>
        </div>
      }
    >
      <div className="space-y-4">
        {/* A read that threw says so, with the reason, and no rows are shown beneath it. */}
        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3">
            <div className="flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5" />
              <div>
                <div className="text-sm font-semibold text-rose-800">The posture read did not complete</div>
                <p className="text-[11px] text-rose-700 mt-1 leading-relaxed break-words">{error}</p>
                <p className="text-[11px] text-rose-700 mt-1 leading-relaxed">
                  Nothing is rendered below. An unreachable endpoint is not an empty posture, and no
                  previous reading is left on screen to stand in for this one.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* The response's own words, verbatim. */}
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
          <Skeleton rows={6} />
        ) : !data ? (
          !error && (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8 text-center">
              <Icon name="document-magnifying-glass" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <div className="text-sm font-semibold text-slate-700 mb-1">No posture read returned</div>
              <p className="text-xs text-slate-500 max-w-2xl mx-auto leading-relaxed">
                GET /api/v1/govern/audit/posture produced no response body. Nothing is inferred in its
                place.
              </p>
            </div>
          )
        ) : (
          <>
            {/* Summary tiles. cannot_determine is its own tile with its own colour and glyph —
                it is never folded into not_met. */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {STATUS_ORDER.map(status => {
                const cfg = STATUS_CONFIG[status];
                const count = summary ? summary[status] : derived[status];
                return (
                  <StatCard
                    key={status}
                    label={cfg.label}
                    value={count}
                    sub={
                      controls.length > 0
                        ? `of ${controls.length} control${controls.length === 1 ? '' : 's'}`
                        : 'no controls returned'
                    }
                    variant={count > 0 ? cfg.tile : 'muted'}
                    icon={<Icon name={cfg.icon} className={`w-4 h-4 ${count > 0 ? cfg.tileIcon : 'text-slate-300'}`} />}
                  />
                );
              })}
            </div>

            {/* The unknown bucket gets its own banner so it cannot be read as a pass or a gap. */}
            {cannotDetermine > 0 && (
              <div className="rounded-xl border border-dashed border-violet-400 bg-violet-50/60 px-4 py-3 flex items-start gap-2">
                <Icon name="eye-slash" className="w-5 h-5 text-violet-500 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-semibold text-violet-900">
                    {cannotDetermine} control{cannotDetermine === 1 ? '' : 's'} could not be determined
                  </div>
                  <p className="text-[11px] text-violet-800 mt-1 leading-relaxed">
                    These are not failures and they are not passes. The check could not be performed at
                    all, usually because the caller lacked permission for the API call named in the
                    source column, or that API could not be reached. Until the call succeeds, the state
                    of {cannotDetermine === 1 ? 'this control' : 'these controls'} is unknown, and the
                    posture summary above should be read as covering only the controls that were
                    actually observable.
                  </p>
                </div>
              </div>
            )}

            {/* A row with no source call is unverifiable; say so once, at the top. */}
            {sourcelessRows > 0 && (
              <div className="rounded-xl border border-rose-200 bg-rose-50/60 px-4 py-3 flex items-start gap-2">
                <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5" />
                <p className="text-[11px] text-rose-800 leading-relaxed">
                  {sourcelessRows} row{sourcelessRows === 1 ? '' : 's'} came back without an
                  evidence source, so the observation cannot be independently re-run. Those rows are
                  marked in the table and should not be relied on as evidence.
                </p>
              </div>
            )}

            {summary && mismatch && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3 flex items-start gap-2">
                <Icon name="exclamation-circle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
                <p className="text-[11px] text-amber-800 leading-relaxed">
                  The response summary and the returned rows disagree on{' '}
                  {mismatch.map(s => STATUS_CONFIG[s].label).join(', ')}. The tiles show the
                  server&apos;s own counts; the rows below are what was actually returned. Both are shown
                  rather than one being preferred.
                </p>
              </div>
            )}

            <StatusLegend />

            {/* Filter. Labelled in words; the chips carry icon and text, not colour alone. */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-slate-500 mr-1">Show</span>
              <button
                type="button"
                onClick={() => setFilter('all')}
                aria-pressed={filter === 'all'}
                className={`text-xs px-2.5 py-1 rounded-lg border flex items-center gap-1 ${
                  filter === 'all'
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                All
                <span className={`text-[10px] ${filter === 'all' ? 'text-white/70' : 'text-slate-400'}`}>
                  {controls.length}
                </span>
              </button>
              {STATUS_ORDER.map(status => {
                const cfg = STATUS_CONFIG[status];
                const count = derived[status];
                const active = filter === status;
                return (
                  <button
                    key={status}
                    type="button"
                    onClick={() => setFilter(active ? 'all' : status)}
                    aria-pressed={active}
                    disabled={count === 0}
                    className={`text-xs px-2.5 py-1 rounded-lg border flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed ${
                      active
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <Icon name={cfg.icon} className="w-3 h-3" />
                    {cfg.label}
                    <span className={`text-[10px] ${active ? 'text-white/70' : 'text-slate-400'}`}>{count}</span>
                  </button>
                );
              })}
              {refreshing && (
                <span className="ml-auto inline-flex items-center gap-1.5 text-[10px] text-slate-500">
                  <Icon name="spinner" className="w-3 h-3 animate-spin" />
                  Re-reading — rows below are the previous read
                </span>
              )}
            </div>

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-slate-100 flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Control evidence</h2>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    One row per control. The source column is the AWS API call that produced the
                    observation beside it.
                  </p>
                </div>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 whitespace-nowrap">
                  {visible.length} of {controls.length} shown
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
                      <th scope="col" className="px-4 py-2 text-left font-medium">Control</th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">AGENTSEC05 step</th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">Status</th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">Severity</th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">Observed evidence</th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">
                        Evidence source · AWS API call
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {visible.map(control => (
                      <ControlRow key={control.id} control={control} />
                    ))}
                    {visible.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-4 py-10 text-center">
                          {controls.length === 0 ? (
                            <>
                              <Icon name="document-magnifying-glass" className="w-9 h-9 text-slate-300 mx-auto mb-2" />
                              <div className="text-sm font-semibold text-slate-700">
                                The posture read returned no controls
                              </div>
                              <p className="text-xs text-slate-500 max-w-xl mx-auto mt-1 leading-relaxed">
                                The endpoint answered with an empty control list. That is a measured
                                zero controls, not a failed read, and no row is invented to fill it.
                              </p>
                            </>
                          ) : (
                            <span className="text-sm text-slate-500">
                              No control is in that status. {controls.length} control
                              {controls.length === 1 ? '' : 's'} were returned in total.
                            </span>
                          )}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="px-5 py-2 border-t border-slate-100 text-[11px] text-slate-500">
                Source: <span className="font-mono">{data.source || <Unknown title="The response named no source." />}</span>
                {' · '}
                <span className="font-mono">GET /api/v1/govern/audit/posture</span>
              </div>
            </div>
          </>
        )}
      </div>
    </Shell>
  );
}

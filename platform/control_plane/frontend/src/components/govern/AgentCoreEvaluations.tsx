/**
 * AgentCoreEvaluations — LIVE agentic evaluation for Bedrock AgentCore.
 *
 * Reads `GET /api/v1/govern/evals/agentcore`: the account's real evaluator catalog
 * (`ListEvaluators`), its real batch evaluation runs (`ListBatchEvaluations` +
 * `GetBatchEvaluation` per run), and its online evaluation configs.
 *
 * This surface used to render a fabricated fixture, including ARNs built from a
 * placeholder account id and per-evaluator scores manufactured by an FNV hash. See
 * the `agentEvalData.ts` header for the full list of what was deleted. Nothing on
 * this screen is derived or seeded any more except the clearly-badged test-set
 * generator, whose output is synthetic INPUT rather than a measurement.
 *
 * ## THE FINDING THIS SURFACE EXISTS TO RENDER
 *
 * Both batch evaluations on the reference account report `status: "COMPLETED"` with
 * `sessions_total: 0` and `scores_produced: false`. **A COMPLETED AgentCore batch
 * evaluation produced ZERO scores.** The cause is structural, not a broken job:
 * built-in evaluators read OpenTelemetry spans and need a span scope emitted by a
 * supported agent framework (e.g. Strands); a boto3 agent emits none. Measured A/B:
 * 60/60 boto3 invocations errored, 60/60 Strands invocations scored.
 *
 * So `status` never drives a verdict here — `scores_produced` does, through
 * `runScoreVerdict`, which has three arms (`scored` / `no-scores` / `unknown`) and no
 * fall-through. `null` is NOT ASSESSED: neither a pass nor a fail.
 *
 * The "Baseline Drift" view is gone and is deliberately not replaced. It compared a
 * run against a fabricated baseline; with zero live scores there is no drift series
 * to compute, and a derived stand-in would be the same defect in a new shape.
 */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
} from 'recharts';
import { Icon, type IconName } from './icons';
import { tooltipStyle } from './mockData';
import {
  generateTestSet, levelLabel, levelScope, levelColor, levelsPresent,
  isBuiltinEvaluator, runScoreVerdict, statusTone, shortEvaluatorName,
  PERSONAS, ISSUES,
  type AgentCoreEvaluationsResponse, type AgentCoreBatchEvaluation,
  type GeneratedTestCase, type RunScoreVerdict, type StatusTone,
} from './agentEvalData';
import UnifiedGuide, { AGENT_EVAL_GUIDE } from './UnifiedGuide';
import { rowButtonProps } from './a11y';
import { MockDataBadge, ProvenanceBadge } from './DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from './KpiProvenance';
import LiveHeader from './LiveHeader';
// The shared axios instance (default export of client.ts) carries the baseURL and the
// auth interceptors. It is imported directly because `client.ts` has no wrapper for
// this route yet and is owned by a concurrent change; the typed method and the wire
// interfaces belong there and will be folded in. `client.get` here is identical in
// behaviour to every other govern API call — same instance, same interceptors.
import client from '../../api/client';

type View = 'runs' | 'catalog' | 'generator';

const card = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm';
const panel = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden';

/** A null on the wire is an absent measurement, never a zero. */
const num = (v: number | null): string => (typeof v === 'number' ? v.toLocaleString() : NOT_MEASURED);

const fmtDate = (iso: string | null): string => {
  if (!iso) return NOT_MEASURED;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

/**
 * Presentation for the three verdict arms.
 *
 * `scored` is the ONLY emerald arm. `no-scores` is amber because a measured zero
 * deserves attention, not because anything failed. `unknown` reuses the repo's slate
 * not-measured vocabulary (same `minus-circle` as `NotMeasuredChip`) so an unread
 * detail call is visually distinct from a read one that found nothing.
 */
const VERDICT_META: Record<RunScoreVerdict, { label: string; icon: IconName; chip: string; title: string }> = {
  scored: {
    label: 'SCORED',
    icon: 'check-circle',
    chip: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    title: 'This run produced at least one evaluator score.',
  },
  'no-scores': {
    label: 'NO SCORES',
    icon: 'no-symbol',
    chip: 'bg-amber-50 text-amber-700 border-amber-200',
    title: 'Measured: the detail read answered and this run produced no evaluator score. A legitimate result, not a failed job.',
  },
  unknown: {
    label: 'NOT ASSESSED',
    icon: 'minus-circle',
    chip: 'bg-slate-100 text-slate-500 border-slate-200',
    title: 'GetBatchEvaluation did not answer for this run, so whether it scored anything is UNKNOWN — neither a pass nor a fail.',
  },
};

/** Status tones. There is no emerald arm: see `statusTone` in agentEvalData.ts. */
const TONE_CHIP: Record<StatusTone, string> = {
  neutral: 'bg-slate-100 text-slate-600 border-slate-200',
  warn: 'bg-amber-50 text-amber-700 border-amber-200',
  bad: 'bg-rose-50 text-rose-700 border-rose-200',
  busy: 'bg-sky-50 text-sky-700 border-sky-200',
};

export default function AgentCoreEvaluations() {
  const [view, setView] = useState<View>('runs');
  const [data, setData] = useState<AgentCoreEvaluationsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Cancellation guard: React StrictMode fires this effect twice in dev, and an
    // unmount mid-flight must not write into a dead component.
    let cancelled = false;
    // No `setLoading(true)` here: this effect runs once, on mount, where `loading` is
    // already its initial `true`. Setting it synchronously in the effect body would
    // only add a cascading render (react-hooks/set-state-in-effect).
    client
      .get<AgentCoreEvaluationsResponse>('/api/v1/govern/evals/agentcore')
      .then(res => {
        if (cancelled) return;
        setData(res.data);
        setError(null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        // Drop any previous payload. Leaving the last one on screen under a fresh
        // render would present a stale read as a current one.
        setData(null);
        setError(e instanceof Error ? e.message : 'Could not read AgentCore evaluations.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // `loading && !data`, never bare `loading`: once a payload has landed a later
  // request must not retract what is already on screen.
  const pending = loading && !data;

  return (
    <div className="space-y-6">
      <UnifiedGuide {...AGENT_EVAL_GUIDE} />

      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Agentic Evaluations — Bedrock AgentCore</h2>
            <ProvenanceBadge
              loading={pending}
              live={data?.live ?? false}
              source="AgentCore evaluations"
              detail={data?.source}
              integration="bedrock-agentcore ListEvaluators / ListBatchEvaluations"
            />
          </div>
          <p className="text-[11px] text-slate-500 mt-0.5">
            The account&apos;s real evaluator catalog, batch evaluation runs, and online monitors — read live from Bedrock AgentCore.
          </p>
        </div>
        <a
          href="https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/evaluations.html"
          target="_blank" rel="noopener noreferrer"
          className="text-[11px] text-blue-600 hover:text-blue-700 flex items-center gap-1"
        >
          AgentCore Evaluations docs
          <Icon name="arrow-top-right-on-square" className="w-3 h-3" />
        </a>
      </div>

      {/* Agentic evaluation is NOT model evaluation. Two different measurements. */}
      <div className="rounded-xl border border-blue-200/60 bg-blue-50/50 p-4">
        <div className="flex items-start gap-2.5">
          <Icon name="scale" className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
          <div className="text-[11px] text-slate-700 leading-relaxed">
            <span className="font-semibold text-slate-900">Agentic evaluation is not model evaluation.</span>{' '}
            A Bedrock <em>model</em> evaluation grades the text a model produces for a prompt. An AgentCore{' '}
            <em>agentic</em> evaluation grades an agent&apos;s behaviour over a session — which tool it selected, which
            parameters it extracted, whether the user&apos;s goal was met. They measure different things and neither
            substitutes for the other: a model that scores well can still be driven by an agent that calls the wrong tool.
            <div className="mt-1.5">
              Grading the underlying model instead?{' '}
              <Link to="/govern/models?tab=evaluations" className="text-blue-600 hover:text-blue-700 font-medium">
                Model Evaluations
              </Link>
            </div>
          </div>
        </div>
      </div>

      {/* Liveness + read floor */}
      <div>
        <LiveHeader
          live={data?.live ?? false}
          pending={pending}
          label={
            pending
              ? 'Reading — AgentCore evaluations'
              : data?.live
                ? `Live · AgentCore evaluations · ${data.region}`
                : 'AgentCore evaluations not read'
          }
          caption={data?.source ?? undefined}
          right={
            data ? (
              <span className="text-[10px] text-slate-500">
                <span className={data.reads_measured === data.reads_attempted ? 'text-emerald-600 font-medium' : 'text-amber-600 font-medium'}>
                  {data.reads_measured} of {data.reads_attempted} reads measured
                </span>
                {data.reads_measured < data.reads_attempted && (
                  <span className="text-slate-400"> · counts below are a floor</span>
                )}
              </span>
            ) : undefined
          }
        />

        {pending && (
          <div className={`${card} flex items-center gap-2 text-sm text-slate-500`}>
            <Icon name="arrow-path" className="w-4 h-4 animate-spin text-slate-400" />
            Reading the AgentCore evaluator catalog and batch evaluation runs…
          </div>
        )}

        {!pending && !data && (
          <div className={`${card} flex items-start gap-2.5`}>
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="text-sm text-slate-700">
              <div className="font-medium text-slate-900">AgentCore evaluations could not be read.</div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {error ?? 'The request did not complete.'} No count is shown, because none was measured.
              </div>
            </div>
          </div>
        )}
      </div>

      {data && (
        <>
          {/* View sub-nav */}
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-xl w-fit">
            {([
              ['runs', 'Runs'],
              ['catalog', 'Evaluator Catalog'],
              ['generator', 'Test-Set Generator'],
            ] as [View, string][]).map(([v, label]) => (
              <button
                key={v}
                onClick={() => setView(v)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                  view === v ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {view === 'runs' && <RunsView data={data} />}
          {view === 'catalog' && <CatalogView data={data} />}
          {view === 'generator' && <GeneratorView />}
        </>
      )}
    </div>
  );
}

/* ───────── KPI tile ───────── */
function Kpi({
  label, value, sub, unmeasured, accent,
}: {
  label: string;
  value: string;
  sub?: string;
  /** Present when the value is absent or carries no measurement — renders the slate chip. */
  unmeasured?: string;
  accent?: string;
}) {
  return (
    <div className={`${card} !p-4 flex flex-col gap-1`} style={accent ? { borderTop: `3px solid ${accent}` } : undefined}>
      <div className="text-[10px] font-medium text-slate-500 uppercase tracking-wide">{label}</div>
      <div className={`text-2xl font-semibold ${value === NOT_MEASURED ? 'text-slate-400' : 'text-slate-900'}`}>{value}</div>
      {unmeasured ? <NotMeasuredChip title={unmeasured} /> : sub ? <div className="text-[10px] text-slate-400">{sub}</div> : null}
    </div>
  );
}

/* ───────── Runs ───────── */
function RunsView({ data }: { data: AgentCoreEvaluationsResponse }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const runs = data.batch_evaluations;

  // The headline. `runs_with_scores` is coverage; `batch_evaluation_count` is not.
  const scored = data.runs_with_scores;
  const total = data.batch_evaluation_count;
  const haveCoverage = typeof scored === 'number' && typeof total === 'number';

  /**
   * Four explicit arms, so emerald is reachable ONLY when there is at least one run
   * and every one of them scored. The three-arm version painted a green check over
   * "0 of 0 runs produced a score" (nothing has ever been run) and over partial
   * coverage, which are both reassurance nobody measured.
   */
  const coverage: 'unknown' | 'no-runs' | 'zero' | 'partial' | 'full' = !haveCoverage
    ? 'unknown'
    : total === 0
      ? 'no-runs'
      : scored === 0
        ? 'zero'
        : scored < total
          ? 'partial'
          : 'full';

  const COVERAGE_META: Record<'no-runs' | 'zero' | 'partial' | 'full', { icon: IconName; iconClass: string; frame: string }> = {
    'no-runs': { icon: 'minus-circle', iconClass: 'text-slate-400', frame: 'border-slate-200/60 bg-white/80 backdrop-blur-sm' },
    zero: { icon: 'no-symbol', iconClass: 'text-amber-600', frame: 'border-amber-200/70 bg-amber-50/40' },
    partial: { icon: 'exclamation-circle', iconClass: 'text-amber-600', frame: 'border-amber-200/70 bg-amber-50/40' },
    full: { icon: 'check-circle', iconClass: 'text-emerald-600', frame: 'border-emerald-200/70 bg-emerald-50/40' },
  };

  return (
    <div className="space-y-4">
      {/* Measured zero, rendered as a result — not an error. */}
      {haveCoverage && coverage !== 'unknown' ? (
        <div className={`rounded-xl border p-5 shadow-sm ${COVERAGE_META[coverage].frame}`}>
          <div className="flex items-start gap-3">
            <Icon name={COVERAGE_META[coverage].icon} className={`w-5 h-5 shrink-0 mt-0.5 ${COVERAGE_META[coverage].iconClass}`} />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900">
                {coverage === 'no-runs'
                  ? 'No batch evaluation has been run in this region'
                  : `${scored} of ${total} run${total === 1 ? '' : 's'} produced a score`}
              </div>
              {coverage === 'zero' && (
                <div className="text-[12px] text-slate-800 mt-1 font-medium">
                  Every run reports a terminal status, yet none produced an evaluator score. This is a measured result,
                  not a failed read — do not read COMPLETED as success.
                </div>
              )}
              {coverage === 'partial' && (
                <div className="text-[12px] text-slate-800 mt-1 font-medium">
                  Some runs reached a terminal status without producing a score. A terminal status is not a measurement —
                  check the per-run verdict below.
                </div>
              )}
              {coverage === 'no-runs' && (
                <div className="text-[12px] text-slate-600 mt-1">
                  ListBatchEvaluations answered and returned nothing. Measured zero, not an unread source.
                </div>
              )}
              <div className="text-[11px] text-slate-600 mt-2 leading-relaxed">{data.framework_constraint}</div>
              {data.note && (
                <div className="text-[11px] text-slate-500 mt-2 leading-relaxed border-t border-slate-200/70 pt-2">
                  {data.note}
                </div>
              )}
              {data.runs_detail_read < data.runs_detail_attempted && (
                <div className="text-[10px] text-slate-500 mt-2">
                  Detail read for {data.runs_detail_read} of {data.runs_detail_attempted} attempted runs — the rest are
                  NOT ASSESSED below, not zero.
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className={`${card} flex items-start gap-3`}>
          <Icon name="minus-circle" className="w-5 h-5 text-slate-400 shrink-0 mt-0.5" />
          <div>
            <div className="text-sm font-semibold text-slate-900">Score coverage not assessed</div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              No batch-evaluation detail read answered, so how many runs produced a score is unknown. No ratio is shown.
            </div>
            <div className="text-[11px] text-slate-600 mt-2 leading-relaxed">{data.framework_constraint}</div>
          </div>
        </div>
      )}

      {/* KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi
          label="Batch runs"
          value={num(data.batch_evaluation_count)}
          sub="ListBatchEvaluations"
          unmeasured={data.batch_evaluation_count === null ? 'ListBatchEvaluations did not answer.' : undefined}
        />
        <Kpi
          label="Runs with a score"
          value={num(data.runs_with_scores)}
          sub={`detail read for ${data.runs_detail_read}/${data.runs_detail_attempted}`}
          unmeasured={data.runs_with_scores === null ? 'No GetBatchEvaluation detail read succeeded, so score coverage is unknown.' : undefined}
          accent={data.runs_with_scores === 0 ? '#f59e0b' : undefined}
        />
        <Kpi
          label="Online monitors"
          value={num(data.online_config_count)}
          sub="ListOnlineEvaluationConfigs"
          unmeasured={data.online_config_count === null ? 'ListOnlineEvaluationConfigs did not answer.' : undefined}
        />
        <Kpi
          label="Evaluators available"
          value={num(data.evaluator_count)}
          sub={
            typeof data.builtin_evaluator_count === 'number' && typeof data.third_party_evaluator_count === 'number'
              ? `${data.builtin_evaluator_count} built-in · ${data.third_party_evaluator_count} third-party`
              : undefined
          }
          unmeasured={data.evaluator_count === null ? 'ListEvaluators did not answer.' : undefined}
        />
      </div>

      {/* Runs table */}
      <div className={panel}>
        <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-900">Batch Evaluation Runs ({runs.length})</h3>
          <span className="text-[10px] text-slate-400">
            Verdict comes from <code className="font-mono">scores_produced</code>, never from status
          </span>
        </div>
        {runs.length === 0 ? (
          <div className="px-5 py-8 text-center text-sm text-slate-500">
            {data.batch_evaluation_count === 0
              ? 'No AgentCore batch evaluation exists in this region. Measured zero — nothing has been run yet.'
              : 'Batch evaluation runs were not read.'}
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                <th scope="col" className="py-2.5 px-5 text-left font-medium">Run</th>
                <th scope="col" className="py-2.5 px-3 text-left font-medium">Created</th>
                <th scope="col" className="py-2.5 px-3 text-center font-medium">Status</th>
                <th scope="col" className="py-2.5 px-3 text-center font-medium">Scored?</th>
                <th scope="col" className="py-2.5 px-3 text-right font-medium">Sessions</th>
                <th scope="col" className="py-2.5 px-3 text-center font-medium">Evaluators</th>
                <th scope="col" className="py-2.5 px-4 text-right font-medium w-8"></th>
              </tr>
            </thead>
            <tbody>
              {runs.map(run => (
                <RunRow
                  key={run.batch_evaluation_id}
                  run={run}
                  isExpanded={expanded === run.batch_evaluation_id}
                  onToggle={() => setExpanded(expanded === run.batch_evaluation_id ? null : run.batch_evaluation_id)}
                />
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function RunRow({ run, isExpanded, onToggle }: { run: AgentCoreBatchEvaluation; isExpanded: boolean; onToggle: () => void }) {
  const verdict = VERDICT_META[runScoreVerdict(run)];
  const tone = TONE_CHIP[statusTone(run.status)];

  return (
    <>
      <tr
        {...rowButtonProps(onToggle, `Toggle details for ${run.name || run.batch_evaluation_id}`)}
        aria-expanded={isExpanded}
        className={`border-t border-slate-100 cursor-pointer hover:bg-slate-50/60 transition-colors focus:outline-none focus:bg-blue-50/50 ${isExpanded ? 'bg-blue-50/30' : ''}`}
      >
        <td className="py-2.5 px-5 max-w-xs">
          <div className="font-medium text-slate-800 text-[12px] truncate">{run.name || NOT_MEASURED}</div>
          {/* The run id, not an ARN — the backend deliberately sends no ARN. */}
          <div className="font-mono text-[9px] text-slate-400 truncate">{run.batch_evaluation_id}</div>
        </td>
        <td className="py-2.5 px-3 text-[11px] text-slate-500 whitespace-nowrap">{fmtDate(run.created_at)}</td>
        <td className="py-2.5 px-3 text-center">
          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${tone}`} title="AgentCore run status. A terminal status says nothing about whether a score was produced.">
            {run.status || NOT_MEASURED}
          </span>
        </td>
        <td className="py-2.5 px-3 text-center">
          <span className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded border ${verdict.chip}`} title={verdict.title}>
            <Icon name={verdict.icon} className="w-3 h-3" />
            {verdict.label}
          </span>
        </td>
        <td className="py-2.5 px-3 text-right text-[11px] text-slate-600 whitespace-nowrap">
          {run.results_read ? num(run.sessions_total) : NOT_MEASURED}
          {run.results_read && run.sessions_total === 0 && (
            <span className="text-slate-400"> · none qualified</span>
          )}
        </td>
        <td className="py-2.5 px-3 text-center text-[11px] text-slate-500">{run.evaluator_ids.length}</td>
        <td className="py-2.5 px-4 text-right">
          <Icon name="chevron-down" className={`w-3.5 h-3.5 text-slate-400 inline transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
        </td>
      </tr>
      {isExpanded && (
        <tr>
          <td colSpan={7} className="bg-slate-50/70 px-5 py-4">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* Session accounting */}
              <div>
                <div className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide mb-2">Session Accounting</div>
                {run.results_read ? (
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
                    {([
                      ['Total', run.sessions_total],
                      ['Completed', run.sessions_completed],
                      ['Failed', run.sessions_failed],
                      ['Ignored', run.sessions_ignored],
                    ] as [string, number | null][]).map(([k, v]) => (
                      <div key={k} className="flex items-center justify-between bg-white rounded-lg px-2.5 py-1.5 border border-slate-200/70">
                        <dt className="text-slate-500">{k}</dt>
                        <dd className={`font-semibold ${typeof v === 'number' ? 'text-slate-800' : 'text-slate-400'}`}>{num(v)}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <div className="text-[11px] text-slate-500 bg-white rounded-lg p-3 border border-slate-200/70">
                    <NotMeasuredChip title="GetBatchEvaluation did not answer for this run." />
                    <div className="mt-1.5">
                      The per-run detail read did not answer, so every session count is unknown. They are not zero.
                    </div>
                  </div>
                )}
                {run.error_details.length > 0 && (
                  <div className="mt-3">
                    <div className="text-[10px] font-semibold text-rose-600 uppercase tracking-wide mb-1">
                      Error Details ({run.error_details.length})
                    </div>
                    <ul className="space-y-1">
                      {run.error_details.map((e, i) => (
                        <li key={i} className="text-[10px] text-rose-700 bg-rose-50 rounded px-2 py-1 border border-rose-200/70">{e}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {/* Evaluator scores */}
              <div>
                <div className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide mb-2">
                  Evaluator Scores ({run.evaluator_scores.length} of {run.evaluator_ids.length} requested evaluators reported)
                </div>
                {run.evaluator_scores.length > 0 ? (
                  <div className="space-y-1">
                    {run.evaluator_scores.map(s => (
                      <div key={s.evaluator_id} className="bg-white rounded-lg px-2.5 py-1.5 border border-slate-200/70">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-slate-800 truncate">{shortEvaluatorName(s.evaluator_id)}</span>
                          <span className={`text-[12px] font-semibold ${typeof s.average_score === 'number' ? 'text-slate-900' : 'text-slate-400'}`}>
                            {typeof s.average_score === 'number' ? s.average_score.toFixed(2) : NOT_MEASURED}
                          </span>
                        </div>
                        <div className="text-[9px] text-slate-400 mt-0.5">
                          evaluated {num(s.total_evaluated)} · failed {num(s.total_failed)}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px] text-slate-600 bg-white rounded-lg p-3 border border-slate-200/70">
                    {run.results_read
                      ? 'The detail read answered and no evaluator reported a score for this run. Measured zero.'
                      : 'The detail read did not answer, so no score is known either way.'}
                  </div>
                )}
                <div className="mt-3">
                  <div className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide mb-1">Evaluators Requested</div>
                  <div className="flex flex-wrap gap-1">
                    {run.evaluator_ids.length === 0
                      ? <span className="text-[10px] text-slate-400">{NOT_MEASURED}</span>
                      : run.evaluator_ids.map(id => (
                        <span key={id} className="font-mono text-[9px] px-1.5 py-0.5 rounded bg-white text-slate-600 border border-slate-200">{id}</span>
                      ))}
                  </div>
                </div>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

/* ───────── Evaluator catalog ───────── */
function CatalogView({ data }: { data: AgentCoreEvaluationsResponse }) {
  const evaluators = data.evaluators;
  const levels = levelsPresent(evaluators);

  // Composition over the live catalog. Real measured counts, so a chart is honest
  // here; it is skipped entirely when the catalog read returned nothing.
  const chartData = levels.map(level => {
    const inLevel = evaluators.filter(e => e.level === level);
    return {
      level: levelLabel(level),
      builtin: inLevel.filter(isBuiltinEvaluator).length,
      thirdParty: inLevel.filter(e => !isBuiltinEvaluator(e)).length,
    };
  });

  if (evaluators.length === 0) {
    return (
      <div className={`${card} flex items-start gap-3`}>
        <Icon name="minus-circle" className="w-5 h-5 text-slate-400 shrink-0 mt-0.5" />
        <div>
          <div className="text-sm font-semibold text-slate-900">Evaluator catalog not read</div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            {data.evaluator_count === 0
              ? 'ListEvaluators answered and returned no evaluator in this region.'
              : 'ListEvaluators did not answer, so the catalog is unknown. No count is shown.'}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className={card}>
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Catalog Composition</h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              {evaluators.length} evaluators returned by <code className="font-mono">ListEvaluators</code> in {data.region},
              grouped by AWS&apos;s scope axis. Third-party evaluators (DeepEval, AutoEval) are listed alongside the
              built-ins because AgentCore exposes them through the same catalog.
            </p>
          </div>
          <div className="flex items-center gap-3 text-[11px]">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: '#2563eb' }} />
              <span className="text-slate-600">{num(data.builtin_evaluator_count)} built-in</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: '#8b5cf6' }} />
              <span className="text-slate-600">{num(data.third_party_evaluator_count)} third-party</span>
            </span>
          </div>
        </div>
        <ResponsiveContainer width="100%" height={180}>
          <BarChart data={chartData} layout="vertical" margin={{ left: 5, right: 20, top: 5 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis type="number" allowDecimals={false} tick={{ fill: '#94a3b8', fontSize: 9 }} />
            <YAxis dataKey="level" type="category" width={110} tick={{ fill: '#475569', fontSize: 9 }} />
            <Tooltip contentStyle={tooltipStyle} />
            <Legend wrapperStyle={{ fontSize: 10 }} />
            <Bar dataKey="builtin" name="Built-in" stackId="a" fill="#2563eb" barSize={16} />
            <Bar dataKey="thirdParty" name="Third-party" stackId="a" fill="#8b5cf6" barSize={16} radius={[0, 4, 4, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>

      {levels.map(level => {
        const inLevel = evaluators.filter(e => e.level === level);
        const scope = levelScope(level);
        return (
          <div key={level} className={card}>
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: levelColor(level) }} />
              <h3 className="text-sm font-semibold text-slate-900">{levelLabel(level)}</h3>
              <span className="font-mono text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">{level}</span>
              {scope && <span className="text-[10px] text-slate-400">{scope}</span>}
              <span className="ml-auto text-[10px] text-slate-400">{inLevel.length} evaluators</span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
              {inLevel.map(e => {
                const builtin = isBuiltinEvaluator(e);
                return (
                  <div
                    key={e.evaluator_id}
                    className="bg-slate-50 rounded-lg p-2.5 border border-slate-100"
                    style={{ borderLeft: `3px solid ${levelColor(level)}` }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-[11px] font-semibold text-slate-800 min-w-0 truncate">{shortEvaluatorName(e.evaluator_id)}</div>
                      <span
                        className={`text-[8px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${
                          builtin ? 'bg-blue-50 text-blue-700 border-blue-200' : 'bg-violet-50 text-violet-700 border-violet-200'
                        }`}
                        title={builtin ? 'AWS built-in evaluator' : `Third-party evaluator surfaced through AgentCore (${e.evaluator_type})`}
                      >
                        {builtin ? 'Built-in' : 'Third-party'}
                      </span>
                    </div>
                    <div className="font-mono text-[9px] text-slate-400 truncate" title={e.evaluator_id}>{e.evaluator_id}</div>
                    <div className="text-[10px] text-slate-500 mt-1">{e.description || NOT_MEASURED}</div>
                    {e.status && e.status !== 'ACTIVE' && (
                      <div className="text-[9px] text-amber-600 mt-1">status: {e.status}</div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      <div className="rounded-xl border border-slate-200/60 bg-slate-50/60 p-4 flex items-start gap-2.5">
        <Icon name="information-circle" className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
        <div className="text-[11px] text-slate-600 leading-relaxed">
          Having an evaluator in the catalog is not the same as being able to use it. Built-in evaluators read
          OpenTelemetry spans and require a span scope emitted by a supported agent framework — see the Runs view for
          what that meant on this account.
        </div>
      </div>
    </div>
  );
}

/* ───────── Test-set generator ───────── */
function GeneratorView() {
  const [useCase, setUseCase] = useState('customer_care');
  const [difficulty, setDifficulty] = useState<'easy' | 'medium' | 'hard' | 'mixed'>('mixed');
  const [count, setCount] = useState(10);
  const [cases, setCases] = useState<GeneratedTestCase[]>([]);

  return (
    <div className="space-y-4">
      {/* This view produces INPUT. Nothing here has been run or scored. */}
      <div className="rounded-xl border border-dashed border-amber-300 bg-amber-50/50 p-4 flex items-start gap-2.5">
        <Icon name="wrench-screwdriver" className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
        <div className="text-[11px] text-slate-700 leading-relaxed">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-slate-900">Generated input — not results.</span>
            <MockDataBadge integration="AgentCore CreateBatchEvaluation (submit a generated set as a run)" />
          </div>
          <div className="mt-1">
            These rows are synthesised test cases to <em>feed</em> an evaluation. They are deterministic
            ({PERSONAS.length} personas &times; {ISSUES.length} issue templates), nothing here has been run against an
            agent, and no score on this tab is a measurement. Submitting a generated set to AgentCore is not wired up
            yet — export it and create the batch evaluation in AWS.
          </div>
        </div>
      </div>

      <div className={card}>
        <h3 className="text-sm font-semibold text-slate-900 mb-3">Generate Synthetic Test Set</h3>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-slate-600">Use case
            <select value={useCase} onChange={e => setUseCase(e.target.value)} className="block mt-1 px-3 py-1.5 border border-slate-200 rounded-lg text-sm">
              <option value="customer_care">Customer Care</option>
              <option value="disputes">Disputes</option>
              <option value="lending">Lending</option>
            </select>
          </label>
          <label className="text-xs text-slate-600">Difficulty
            <select value={difficulty} onChange={e => setDifficulty(e.target.value as typeof difficulty)} className="block mt-1 px-3 py-1.5 border border-slate-200 rounded-lg text-sm">
              <option value="easy">Easy</option><option value="medium">Medium</option><option value="hard">Hard</option><option value="mixed">Mixed</option>
            </select>
          </label>
          <label className="text-xs text-slate-600">Count
            <select value={count} onChange={e => setCount(Number(e.target.value))} className="block mt-1 px-3 py-1.5 border border-slate-200 rounded-lg text-sm">
              <option value={5}>5</option><option value={10}>10</option><option value={20}>20</option>
            </select>
          </label>
          <button
            onClick={() => setCases(generateTestSet(useCase, difficulty, count))}
            className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 transition-colors inline-flex items-center gap-1.5"
          >
            <Icon name="sparkles" className="w-4 h-4" />
            Generate
          </button>
        </div>
      </div>

      {cases.length > 0 && (
        <div className={panel}>
          <div className="px-5 py-3 border-b border-slate-100 flex items-center gap-2 text-[11px] text-slate-500">
            <MockDataBadge integration="AgentCore CreateBatchEvaluation" />
            {cases.length} generated test cases · inputs only, nothing scored
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                <th scope="col" className="py-2 px-5 text-left font-medium">ID</th>
                <th scope="col" className="py-2 px-3 text-left font-medium">Persona</th>
                <th scope="col" className="py-2 px-3 text-left font-medium">Issue</th>
                <th scope="col" className="py-2 px-3 text-center font-medium">Difficulty</th>
                <th scope="col" className="py-2 px-3 text-left font-medium">Expected Policy</th>
                <th scope="col" className="py-2 px-3 text-center font-medium">Escalate</th>
              </tr>
            </thead>
            <tbody>
              {cases.map(c => (
                <tr key={c.id} className="border-t border-slate-100">
                  <td className="py-2 px-5 font-mono text-[10px] text-slate-500">{c.id}</td>
                  <td className="py-2 px-3 text-[11px] text-slate-700">{c.persona.replace(/_/g, ' ')}</td>
                  <td className="py-2 px-3 text-[11px] text-slate-700">{c.issueTag}</td>
                  <td className="py-2 px-3 text-center">
                    <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${
                      c.difficulty === 'hard' ? 'bg-rose-100 text-rose-700' : c.difficulty === 'medium' ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600'
                    }`}>{c.difficulty}</span>
                  </td>
                  <td className="py-2 px-3 font-mono text-[10px] text-slate-500">{c.expectedPolicy}</td>
                  <td className="py-2 px-3 text-center text-[11px]">
                    {c.expectedEscalation ? <Icon name="check" className="w-3.5 h-3.5 inline text-slate-600" /> : <span className="text-slate-400">{NOT_MEASURED}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

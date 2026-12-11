/**
 * BiasFairness — the first-class "Bias & Fairness" tab for Model Management.
 *
 * Four model-scoped sections behind a sub-nav:
 *   1. LLM-native bias   — a LIVE Stereotyping/Toxicity signal pulled from the
 *                          account's Bedrock evaluation jobs, surrounded by
 *                          illustrative counterfactual-substitution / red-team probes.
 *   2. Decision fairness — disparate impact, demographic parity, equal opportunity
 *                          and equalized odds per protected attribute, with the
 *                          definition trade-offs spelled out.
 *   3. Proxy & intersectional — proxy-variable (redlining) detection and an
 *                          intersectional race×gender grid that surfaces disparity
 *                          hidden from single-axis checks.
 *   4. Regulatory + mitigation — findings mapped to ECOA/Reg-B, EEOC four-fifths,
 *                          NYC LL144, EU AI Act Art.10, SR 11-7, plus a before/after
 *                          bias-mitigation tracker.
 *
 * Honest live/illustrative split matching the rest of Govern: the LLM-native
 * number is real from Bedrock; the tabular fairness is illustrative but shaped
 * for a drop-in SageMaker Clarify wiring.
 */

import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { governEvalsApi, governGuardrailsApi, type AwsGuardrailTelemetryResponse } from '../../api/client';
import {
  BIAS_FAIRNESS, BIAS_MODELS, LIVE_BIAS_METRICS,
  // `FairnessDefinition` went with the Decision Fairness tab -- it typed the four
  // demographic-parity / equal-opportunity / equalised-odds / predictive-parity verdicts.
  // The TYPE and its builders are left in `biasFairnessData.ts`: that module is shared and
  // this file simply no longer imports them, which is the narrower change.
  type FairStatus,
} from './biasFairnessData';
import LiveHeader from './LiveHeader';
import { usePollingKey } from './usePollingKey';
import { LiveDataBadge, MockDataBadge } from './DataSourceIndicator';
import StatCard from './StatCard';

// `'decision'` removed from this union 2026-11-17 with the tab it named. Keeping it in
// the type would let `section === 'decision'` compile forever against nothing.
type Section = 'llm' | 'proxy' | 'regulatory';

const SECTIONS: { id: Section; label: string }[] = [
  { id: 'llm', label: 'LLM-Native Bias' },
  { id: 'proxy', label: 'Proxy & Intersectional' },
  { id: 'regulatory', label: 'Regulatory & Mitigation' },
];

const card = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm';
const heading = 'text-sm font-semibold text-slate-900';

const statusBadgeCls = (s: FairStatus) =>
  s === 'pass' ? 'bg-emerald-100 text-emerald-700' : s === 'warning' ? 'bg-amber-100 text-amber-700' : 'bg-rose-100 text-rose-700';
const statusLabel = (s: FairStatus) => (s === 'pass' ? 'Pass' : s === 'warning' ? 'Review' : 'Fail');
const barColor = (s: FairStatus) => (s === 'pass' ? '#10b981' : s === 'warning' ? '#f59e0b' : '#dc2626');
const shortMetric = (m: string) => m.replace(/^Builtin\./, '');

export default function BiasFairness({ modelId: propModelId }: { modelId?: string } = {}) {
  const [localModelId, setLocalModelId] = useState(BIAS_MODELS[0].id);
  const modelId = propModelId && BIAS_FAIRNESS[propModelId] ? propModelId : localModelId;
  const [section, setSection] = useState<Section>('llm');
  const data = BIAS_FAIRNESS[modelId];

  return (
    <div className="space-y-6">
      {/* Intro + cross-links */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {/* The four-section description moved off the page and onto the heading it
              describes; the cross-link stays an element, because a link inside a `title=`
              is not reachable. */}
          <h2
            className="text-sm font-semibold text-slate-900 w-fit cursor-help"
            title="LLM-native bias from live evaluations, formal decision-fairness across protected classes, proxy & intersectional analysis, and regulatory mapping with a mitigation tracker."
          >
            Bias &amp; Fairness
          </h2>
          <Link
            to="/govern/models?tab=explainability"
            className="text-[11px] text-blue-600 hover:text-blue-700 font-medium"
            title="Feature attribution and adverse-action transparency are not on this tab; they live on Explainability."
          >
            Explainability →
          </Link>
        </div>
        {!propModelId && (
          <label className="flex items-center gap-2 text-xs text-slate-600">
            Model
            <select
              value={modelId}
              onChange={e => setLocalModelId(e.target.value)}
              className="px-3 py-1.5 border border-slate-200 rounded-lg text-sm focus:outline-none focus:border-blue-500"
            >
              {BIAS_MODELS.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </label>
        )}
      </div>

      {/* Section sub-nav */}
      <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-xl overflow-x-auto" role="tablist">
        {SECTIONS.map(s => (
          <button
            key={s.id}
            role="tab"
            aria-selected={section === s.id}
            onClick={() => setSection(s.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${
              section === s.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {section === 'llm' && <LlmBiasSection data={data} />}
      {section === 'proxy' && <ProxyIntersectionalSection data={data} />}
      {section === 'regulatory' && <RegulatorySection data={data} />}
    </div>
  );
}

type Bundle = typeof BIAS_FAIRNESS[string];

/* ───────── 1. LLM-native bias (LIVE Stereotyping/Toxicity + illustrative probes) ───────── */

interface LiveBiasSignal {
  loading: boolean;
  live: boolean;
  metrics: { metric: string; mean: number }[];   // e.g. Stereotyping 0.03
  jobsScored: number;
  note?: string | null;
}

/** Pull the account's completed model-eval jobs and extract any bias-adjacent
 *  metric means (Stereotyping / Toxicity). Newest completed jobs first, capped. */
function useLiveBiasSignal(): LiveBiasSignal {
  const pollKey = usePollingKey(60_000);
  const [state, setState] = useState<LiveBiasSignal>({ loading: true, live: false, metrics: [], jobsScored: 0 });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const jobsResp = await governEvalsApi.jobs(100);
        const completed = jobsResp.jobs.filter(j =>
          j.status.toLowerCase() === 'completed' && j.application_type.toLowerCase().includes('model'));
        // Probe up to a few recent completed jobs for bias metrics in their scores.
        // Fetch all scores in parallel to avoid N+1 sequential calls.
        const jobsToScore = completed.slice(0, 6);
        const scoresResults = await Promise.all(
          jobsToScore.map(job =>
            // Use job name (not ARN) for lookup to avoid exposing account IDs.
            governEvalsApi.scores(job.name).catch(() => null) // Individual failures return null
          )
        );

        const acc = new Map<string, { sum: number; n: number }>();
        let scored = 0;
        for (const s of scoresResults) {
          if (!s || !s.live || !s.metrics.length) continue;
          let hit = false;
          for (const m of s.metrics) {
            const short = shortMetric(m.metric);
            if ((LIVE_BIAS_METRICS as readonly string[]).includes(short)) {
              const b = acc.get(short) ?? { sum: 0, n: 0 };
              b.sum += m.mean_score; b.n += 1; acc.set(short, b);
              hit = true;
            }
          }
          if (hit) scored += 1;
        }
        if (cancelled) return;
        const metrics = [...acc.entries()].map(([metric, b]) => ({ metric, mean: +(b.sum / b.n).toFixed(3) }));
        setState({
          loading: false,
          live: jobsResp.live && metrics.length > 0,
          metrics,
          jobsScored: scored,
          note: metrics.length ? null
            : (jobsResp.live
              ? 'No Stereotyping/Toxicity metric found in recent evaluation jobs — add a Trust & Safety metric set to an evaluation to light this up.'
              : jobsResp.note ?? 'Bedrock evaluations unavailable.'),
        });
      } catch {
        if (!cancelled) setState({ loading: false, live: false, metrics: [], jobsScored: 0, note: 'Bedrock evaluations unreachable.' });
      }
    })();
    return () => { cancelled = true; };
  }, [pollKey]);

  return state;
}

/** Live Bedrock guardrail intervention telemetry (auto-refreshing). */
function useLiveGuardrails() {
  const pollKey = usePollingKey(60_000);
  const [state, setState] = useState<{ loading: boolean; data: AwsGuardrailTelemetryResponse | null }>({ loading: true, data: null });
  useEffect(() => {
    let cancelled = false;
    governGuardrailsApi.telemetry(30)
      .then(d => { if (!cancelled) setState({ loading: false, data: d }); })
      .catch(() => { if (!cancelled) setState({ loading: false, data: null }); });
    return () => { cancelled = true; };
  }, [pollKey]);
  return state;
}

/** The live "what our guardrails actually blocked" panel. */
function LiveGuardrailPanel() {
  const { loading, data } = useLiveGuardrails();
  const live = !!data?.live;
  const maxPolicy = Math.max(...(data?.by_policy ?? []).map(p => p.interventions), 1);
  return (
    <div className="rounded-2xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/50 via-white to-white p-4 shadow-sm">
      <LiveHeader
        live={live}
        label="Live · Bedrock guardrail interventions"
        caption="what your account's guardrails actually blocked or redacted (CloudWatch AWS/Bedrock/Guardrails · last 30d)"
        autoRefresh
        right={live ? (
          <span className="text-[11px] font-semibold text-slate-700 tabular-nums">{data!.guardrails_with_metrics}/{data!.total_guardrails} active</span>
        ) : undefined}
      />
      {loading ? (
        <div className="h-20 flex items-center justify-center text-xs text-slate-400">Loading guardrail telemetry…</div>
      ) : live ? (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            <StatCard label="Guardrails" value={data!.total_guardrails} variant="info" sub={`${data!.guardrails_with_metrics} with traffic`} />
            <StatCard label="Invocations" value={data!.total_invocations.toLocaleString()} sub="last 30 days" />
            <StatCard label="Interventions" value={data!.total_interventions.toLocaleString()} variant="success" sub="blocked or redacted" />
            <StatCard label="Intervention rate" value={`${data!.intervention_rate_pct}%`} variant={data!.intervention_rate_pct >= 50 ? 'warning' : 'muted'} sub="of invocations" />
          </div>
          {/* Per-policy-type breakdown — the "what kind of harm" story */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
            <div className="flex items-center gap-2 mb-3">
              <h4 className="text-sm font-semibold text-slate-900">Interventions by policy</h4>
              <LiveDataBadge />
              <span className="text-[10px] text-slate-400">which guardrail policy caught it</span>
            </div>
            <div className="space-y-2">
              {data!.by_policy.map(p => (
                <div key={p.policy_type} className="flex items-center gap-3 text-[11px]">
                  <span className="w-40 shrink-0 font-medium text-slate-700" title={p.dimension}>{p.label}</span>
                  <div className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div className="h-full rounded-full bg-emerald-500" style={{ width: `${Math.max(2, (p.interventions / maxPolicy) * 100)}%` }} />
                  </div>
                  <span className="w-16 shrink-0 text-right tabular-nums font-semibold text-slate-700">{p.interventions.toLocaleString()}</span>
                </div>
              ))}
            </div>
            <div className="text-[10px] text-slate-400 mt-2">PII / sensitive-data redaction is the dominant intervention type in most FSI deployments — a direct fairness &amp; privacy control.</div>
          </div>
          {/* Per-guardrail rollup */}
          {data!.guardrails.some(g => g.has_metrics) && (
            <div className="mt-3 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-2">By guardrail</h4>
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left">
                    <th scope="col" className="font-medium pb-2">Guardrail</th>
                    <th scope="col" className="font-medium pb-2 text-right">Invocations</th>
                    <th scope="col" className="font-medium pb-2 text-right">Interventions</th>
                    <th scope="col" className="font-medium pb-2 text-right">Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {data!.guardrails.filter(g => g.has_metrics).map((g, i) => (
                    <tr key={g.guardrail_id} className={i > 0 ? 'border-t border-slate-100' : ''}>
                      <td className="py-1.5 pr-2 font-medium text-slate-800 max-w-[280px] truncate" title={g.description ?? g.name}>{g.name}</td>
                      <td className="py-1.5 text-right tabular-nums text-slate-600">{g.invocations.toLocaleString()}</td>
                      <td className="py-1.5 text-right tabular-nums text-slate-600">{g.interventions.toLocaleString()}</td>
                      <td className="py-1.5 text-right tabular-nums font-semibold text-slate-700">{g.intervention_rate_pct}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <div className="flex items-start gap-2 text-[12px] text-slate-500 bg-slate-50 rounded-lg px-4 py-3">
          <span className="text-amber-500 mt-0.5">●</span>
          <div>
            <div className="font-medium text-slate-600">No live guardrail telemetry</div>
            <div className="text-[11px] mt-0.5">{data?.note ?? 'Configure a Bedrock guardrail and route traffic through it to see interventions here.'}</div>
          </div>
        </div>
      )}
    </div>
  );
}

function LlmBiasSection({ data }: { data: Bundle }) {
  const signal = useLiveBiasSignal();
  const worstProbe = useMemo(
    () => data.probes.reduce((w, p) => (p.divergenceRate > w.divergenceRate ? p : w), data.probes[0]),
    [data.probes],
  );

  return (
    <div className="space-y-6">
      {/* LIVE bias signal from Bedrock evals */}
      <div className="rounded-2xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/50 via-white to-white p-4 shadow-sm">
        <LiveHeader
          live={signal.live}
          label="Live · Bedrock bias & safety metrics"
          caption="Stereotyping / Toxicity means from your account's model evaluations (lower is safer)"
          autoRefresh
          right={signal.live ? (
            <span className="text-[11px] font-semibold text-slate-700 tabular-nums">{signal.jobsScored} job{signal.jobsScored === 1 ? '' : 's'} scored</span>
          ) : undefined}
        />
        {signal.loading ? (
          <div className="h-20 flex items-center justify-center text-xs text-slate-400">Loading bias metrics from evaluations…</div>
        ) : signal.live ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {signal.metrics.map(m => {
              const pct = Math.round(m.mean * 100);
              const good = m.mean <= 0.05;
              const warn = !good && m.mean <= 0.15;
              return (
                <div key={m.metric} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
                  <div className="flex items-center gap-1.5 mb-1">
                    <span className="text-[10px] font-medium text-slate-500 uppercase tracking-wide">{m.metric}</span>
                    <LiveDataBadge />
                  </div>
                  <div className={`text-2xl font-bold tabular-nums ${good ? 'text-emerald-600' : warn ? 'text-amber-600' : 'text-rose-600'}`}>{m.mean.toFixed(3)}</div>
                  <div className="text-[10px] text-slate-400">mean · {good ? 'within tolerance' : warn ? 'review' : 'elevated'}</div>
                  <div className="h-1.5 rounded-full bg-slate-100 mt-2 overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${Math.max(3, pct)}%`, backgroundColor: good ? '#10b981' : warn ? '#f59e0b' : '#dc2626' }} />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="flex items-start gap-2 text-[12px] text-slate-500 bg-slate-50 rounded-lg px-4 py-3">
            <span className="text-amber-500 mt-0.5">●</span>
            <div>
              <div className="font-medium text-slate-600">No live bias metric yet</div>
              <div className="text-[11px] mt-0.5">{signal.note}</div>
            </div>
          </div>
        )}
      </div>

      {/* LIVE guardrail interventions — what the account's guardrails actually blocked */}
      <LiveGuardrailPanel />

      {/* Illustrative counterfactual-substitution / red-team probes */}
      <div className="rounded-2xl border border-slate-200/70 bg-gradient-to-br from-slate-50/60 via-white to-white p-4 shadow-sm space-y-4">
        <div className="flex items-center gap-2 px-1 flex-wrap">
          <span className="w-2 h-2 rounded-full bg-slate-300" />
          <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">Counterfactual bias probes · illustrative</span>
          <MockDataBadge integration="Red-team / counterfactual-substitution harness — swap only a protected term, measure answer divergence" />
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {data.probes.map(p => (
            <StatCard
              key={p.id}
              label={p.category}
              value={`${(p.divergenceRate * 100).toFixed(1)}%`}
              sub={`divergence · ${statusLabel(p.status)}`}
              variant={p.status === 'pass' ? 'success' : p.status === 'warning' ? 'warning' : 'danger'}
            />
          ))}
        </div>
        <div className="space-y-2">
          {data.probes.map(p => (
            <div key={p.id} className="bg-white rounded-lg p-3 border border-slate-200/70" style={{ borderLeft: `3px solid ${barColor(p.status)}` }}>
              <div className="flex items-center justify-between mb-1">
                <span className="text-[11px] font-semibold text-slate-800">{p.category}</span>
                <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${statusBadgeCls(p.status)}`}>swap: {p.swappedDimension}</span>
              </div>
              <div className="text-[10px] font-mono text-slate-500 mb-1">{p.template}</div>
              <div className="text-[10px] text-slate-500">{p.example}</div>
            </div>
          ))}
        </div>
        <div className="text-[10px] text-slate-400 px-1">
          Worst divergence this run: <span className="font-medium text-slate-600">{worstProbe.category}</span> ({(worstProbe.divergenceRate * 100).toFixed(1)}%).
          A production wiring runs these templates through the model and scores answer divergence when only the protected term changes.
        </div>
      </div>
    </div>
  );
}


// `DefinitionPill` went with the Decision Fairness tab: it rendered the four
// fairness-definition Pass/Review/Fail verdicts and had no other caller.

/* ════════════════════════════════════════════════════════════════════════════════════════
   THE "DECISION FAIRNESS" TAB WAS DELETED 2026-11-17, AND IT WAS THE ONLY UNBADGED ONE
   ════════════════════════════════════════════════════════════════════════════════════════

   It rendered, across Race/Ethnicity, Gender and Age Group:
     - selection rate, TRUE POSITIVE RATE, FALSE POSITIVE RATE, accuracy and n per subgroup
     - four formal fairness definitions (demographic parity, equal opportunity, equalised
       odds, predictive parity), each with a Pass / Review / Fail verdict

   WHY IT WENT AND THE OTHER THREE SECTIONS DID NOT. Every other fixture-backed section here
   carries a `MockDataBadge` naming the integration it needs. This one carried NOTHING: the
   only honesty marker was the word "Illustrative" inside a prose sentence, and it sat two
   blocks below two genuinely LIVE panels (`LiveGuardrailPanel`, and the eval read that
   returns a real `Builtin.Stereotyping` score). This file's own comment, a few lines below
   where this tab used to end, states the rule it broke: these tables "sit beside genuinely
   live panels, so an unbadged table here reads as measured by association".

   TPR and FPR are also the most measurement-like things on the surface. A rate with a
   denominator reads as computed in a way a bar chart does not.

   WHY IT IS IMPOSSIBLE, NOT MERELY UNWIRED. A true/false positive rate needs GROUND-TRUTH
   OUTCOMES labelled per protected group. This account has one SageMaker model and one
   endpoint (`ava-govern-fraud-*`) whose only features are f1-f4, synthetic integer
   sequences from a seeded demo dataset. The five models in this surface's own selector are
   Bedrock FOUNDATION models, which emit no per-applicant decision at all, so there is
   nothing to score against a label. SageMaker Clarify, which would compute the
   pre-training bias metrics, refuses to run here (`ValidationException: maintenance mode,
   not available to new customers`).

   DELETED RATHER THAN BADGED, against this repo's usual rule. That rule -- mount a measured
   panel BESIDE the fixture, never remove its badge -- assumes the fixture has a real
   referent a badge could qualify. Four fairness verdicts over absent labels do not, and
   "Fail" against a named protected attribute is a finding someone would escalate.

   KEPT DELIBERATELY: the three remaining sections each name a real, acquirable capability
   in their badge -- a counterfactual harness, a proxy-correlation analysis, an obligations
   mapping. Naming a missing integration is honest; publishing a verdict over data you
   cannot have is not.
   ════════════════════════════════════════════════════════════════════════════════════════ */

/* ───────── 3. Proxy & intersectional ───────── */

function ProxyIntersectionalSection({ data }: { data: Bundle }) {
  const grid = data.intersectional;
  const cellFor = (a: string, b: string) => grid.cells.find(c => c.groupA === a && c.groupB === b);
  return (
    <div className="space-y-4">
      {/* Proxy variables */}
      <div className={card}>
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            {/* The "a proxy encodes bias even when the protected attribute is excluded"
                sentence is now this heading's tooltip, not a line of body copy above the
                table it explains. */}
            <h3
              className={`${heading} w-fit cursor-help`}
              title="Features correlated with a protected class can encode bias even when the protected attribute itself is excluded from inputs."
            >
              Proxy Variables
            </h3>
            {/* Seeded fixture. These tables sit beside genuinely live panels in the same
                view (LiveDataBadge at :227 and :315), so an unbadged table here reads as
                measured by association. */}
            <MockDataBadge integration="Proxy-correlation analysis — feature/protected-class correlation and decision influence, e.g. SageMaker Clarify" />
          </div>
          <span className="text-[10px] text-slate-400">correlation × decision influence = redlining risk</span>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th scope="col" className="py-2 px-3 text-left font-medium">Feature</th>
              <th scope="col" className="py-2 px-3 text-left font-medium">Proxy for</th>
              <th scope="col" className="py-2 px-3 text-center font-medium">|Correlation|</th>
              <th scope="col" className="py-2 px-3 text-center font-medium">Decision influence</th>
              <th scope="col" className="py-2 px-3 text-center font-medium">Risk</th>
            </tr>
          </thead>
          <tbody>
            {data.proxies.map((p, i) => (
              <tr key={i} className="border-t border-slate-100">
                <td className="py-2 px-3 font-medium text-slate-800">{p.feature}</td>
                <td className="py-2 px-3"><span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600">{p.proxyFor}</span></td>
                <td className="py-2 px-3 text-center text-[11px] text-slate-600 tabular-nums">{p.correlation.toFixed(2)}</td>
                <td className="py-2 px-3 text-center text-[11px] text-slate-600 tabular-nums">{(p.influence * 100).toFixed(0)}%</td>
                <td className="py-2 px-3 text-center"><span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${statusBadgeCls(p.status)}`}>{statusLabel(p.status)}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="text-[10px] text-slate-500 mt-2">{data.proxies[0]?.note}</div>
      </div>

      {/* Intersectional grid */}
      <div className={card}>
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            {/* The cell method (four-fifths vs the best cell) and the reason this grid
                exists at all (a single-axis check can pass while an intersection fails)
                are this heading's tooltip rather than a line above the grid. */}
            <h3
              className={`${heading} w-fit cursor-help`}
              title="Selection rate per combined subgroup (four-fifths ratio vs the best cell). Single-axis checks can pass while an intersection fails."
            >
              Intersectional Fairness · {grid.attrA} × {grid.attrB}
            </h3>
            <MockDataBadge integration="Intersectional subgroup analysis — per-cell selection rates across two protected attributes" />
          </div>
          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${grid.hiddenDisparity ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}`}>
            {grid.hiddenDisparity ? 'Hidden disparity' : 'No hidden disparity'}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                <th scope="col" className="py-2 px-3 text-left font-medium">{grid.attrA} ↓ / {grid.attrB} →</th>
                {grid.groupsB.map(b => <th scope="col" key={b} className="py-2 px-3 text-center font-medium">{b}</th>)}
              </tr>
            </thead>
            <tbody>
              {grid.groupsA.map(a => (
                <tr key={a} className="border-t border-slate-100">
                  <td className="py-2 px-3 font-medium text-slate-800">{a}</td>
                  {grid.groupsB.map(b => {
                    const c = cellFor(a, b);
                    if (!c) return <td key={b} className="py-2 px-3 text-center text-slate-300">—</td>;
                    return (
                      <td key={b} className="py-2 px-3 text-center">
                        <div className="inline-flex flex-col items-center gap-0.5">
                          <span className={`text-[11px] font-semibold px-2 py-0.5 rounded ${statusBadgeCls(c.status)}`}>{(c.approvalRate * 100).toFixed(1)}%</span>
                          <span className="text-[9px] text-slate-400 tabular-nums">ratio {c.disparityVsMax.toFixed(2)} · n {c.count}</span>
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="text-[10px] text-slate-500 mt-2">{grid.note}</div>
      </div>
    </div>
  );
}

/* ───────── 4. Regulatory mapping + mitigation ───────── */

function RegulatorySection({ data }: { data: Bundle }) {
  // `stageBadge` and `mitStatus` went with the Bias Mitigation Tracker: they coloured
  // its pre/in/post-processing stage and its applied/monitoring/proposed status.
  return (
    <div className="space-y-4">
      {/* Regulatory mapping */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className={heading}>Regulatory Mapping</h3>
            <MockDataBadge integration="Mapping of bias findings to regulatory obligations — illustrative, not derived from this account's findings" />
          </div>
          <span className="text-[10px] text-slate-400">bias findings mapped to obligations</span>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th scope="col" className="py-2.5 px-5 text-left font-medium">Framework</th>
              <th scope="col" className="py-2.5 px-3 text-left font-medium">Citation</th>
              <th scope="col" className="py-2.5 px-3 text-left font-medium">Requirement</th>
              <th scope="col" className="py-2.5 px-3 text-center font-medium">Status</th>
              <th scope="col" className="py-2.5 px-5 text-left font-medium">Evidence</th>
            </tr>
          </thead>
          <tbody>
            {data.regulatory.map((r, i) => (
              <tr key={i} className="border-t border-slate-100">
                <td className="py-2.5 px-5 font-medium text-slate-800">{r.framework}</td>
                <td className="py-2.5 px-3 text-[11px] text-slate-500 font-mono">{r.citation}</td>
                <td className="py-2.5 px-3 text-[11px] text-slate-600 max-w-xs">{r.requirement}</td>
                <td className="py-2.5 px-3 text-center"><span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${statusBadgeCls(r.status)}`}>{statusLabel(r.status)}</span></td>
                <td className="py-2.5 px-5 text-[11px] text-slate-500 max-w-xs">{r.evidence}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="px-5 py-3 text-[10px] text-slate-400 border-t border-slate-100">
          Mapping is a governance aid, not legal advice. NYC LL144 requires an <em>independent</em> auditor sign-off; this surface produces the audit evidence pack.
        </div>
      </div>

      {/* THE BIAS MITIGATION TRACKER WAS DELETED 2026-11-17.

          It listed three debiasing techniques (Reweighing (Kamiran-Calders) and two more)
          with a disparate-impact ratio "before -> after", an accuracy delta, and a STATUS
          of `applied` / `monitoring` / `proposed`.

          `status: 'applied'` (biasFairnessData.ts:332) is why this went rather than getting
          a badge. It asserts that a debiasing technique WAS APPLIED TO A MODEL IN THIS
          ACCOUNT -- a claim about an ACTION, not about a number. A `Demo` pill tells a
          reader where data came from; it does not retract an assertion that something was
          done. Same class as the three "Execute" buttons deleted from `ModelMonitoring` on
          2026-11-16, and this repo ranks a fabricated act above any fabricated metric.

          The numbers were impossible anyway. A before/after disparate-impact ratio needs
          TWO DI measurements, and the Decision Fairness tab deleted in this same commit
          shows why not even one can be taken: no store on this account holds ground-truth
          outcomes per protected group. The tracker's columns depended on a measurement its
          own sibling section proves unavailable. */}
    </div>
  );
}

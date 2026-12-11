/**
 * ThreatModeling — threat-first modeling of autonomous capabilities.
 *
 * The gap this fills: the platform was threat-AWARE (OWASP T1–T17 tagged in the
 * risk register) but not threat-FIRST. Here you pick an autonomous capability
 * (web-search sub-agent, tool use, multi-agent delegation, code exec, …) and see
 * its OWASP threat exposure, which platform controls are RELEVANT to each threat,
 * and which of those AVA has no surface for at all — before deployment.
 *
 * WHAT THIS PAGE NO LONGER CLAIMS
 * -------------------------------
 * It used to render a "Peak Residual Risk" tile and a per-threat residual column,
 * computed as `inherent x 0.65 ^ (mapped controls AVA has a surface for)`. Nothing in
 * that expression came from the reader's AWS account, so the figures were byte
 * identical on every load, and the verdict chip they drove printed "Mitigated" next
 * to a threat's own "gap" marker. The measured fleet reading is 0 of 7 agents with
 * readable guardrail attachment protected, and 31 whose attachment cannot be read.
 *
 * So: inherent risk only, control chips labelled "surface exists" / "roadmap", and an
 * explicit statement of where per-agent coverage actually IS measured.
 *
 * Grounded in OWASP Agentic AI — Threats & Mitigations v1.1 (T1–T17) and mapped
 * to the platform's real controls (guardrails, autonomy gate, A2A ceiling, HITL,
 * audit log, Cedar policy, kill switch).
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts';
import GovernPageLayout from './GovernPageLayout';
import { MockDataBadge } from './DataSourceIndicator';
import StatCard from './StatCard';
import { Icon, type IconName } from './icons';
import {
  CAPABILITIES,
  scoreCapability,
  capabilityExposure,
  inherentBand,
  threatMeta,
  threatName,
  CONTROLS,
  COVERAGE_NOT_MEASURED,
  MAESTRO_LAYERS,
  MAESTRO_CROSS_LAYER,
  type ControlId,
} from './threatModelData';

const tooltipStyle = {
  background: 'rgba(255,255,255,0.98)', border: '1px solid #e2e8f0',
  borderRadius: 8, fontSize: 12, color: '#0f172a', boxShadow: '0 4px 12px rgba(15,23,42,0.08)',
};

/**
 * Inherent-severity presentation.
 *
 * There is deliberately no emerald arm. The previous `ragBadge` graded a FABRICATED
 * residual and its green arm was labelled "Mitigated", so T17 Supply Chain
 * Compromise — whose only non-roadmap control is a content-safety filter — rendered
 * an emerald "Mitigated" chip in the same cell as its own "gap" marker. These bands
 * describe exposure BEFORE controls; nothing in this column asserts a control works.
 */
const bandBadge: Record<string, string> = {
  moderate: 'bg-slate-100 text-slate-600',
  elevated: 'bg-amber-100 text-amber-700',
  severe: 'bg-rose-100 text-rose-700',
};
const bandLabel: Record<string, string> = {
  moderate: 'Moderate',
  elevated: 'Elevated',
  severe: 'Severe',
};
const bandDot: Record<string, string> = { moderate: '#94a3b8', elevated: '#f59e0b', severe: '#ef4444' };

export default function ThreatModeling() {
  const [view, setView] = useState<'capability' | 'maestro'>('capability');
  const [capId, setCapId] = useState(CAPABILITIES[0].id);
  const cap = CAPABILITIES.find(c => c.id === capId) ?? CAPABILITIES[0];
  const scored = scoreCapability(cap);
  const exposure = capabilityExposure(cap);

  // All distinct controls referenced by this capability's threats.
  const usedControlIds = Array.from(new Set(cap.threats.flatMap(t => t.controls))) as ControlId[];

  const inherentByThreat = scored.map(s => ({ name: s.threat, inherent: s.inherent }));

  return (
    <GovernPageLayout
      title="Threat Modeling"
      description="See how agents can be attacked — decompose by MAESTRO layer or capability, map to OWASP Agentic threats, and see which mitigating controls AVA ships a surface for. Inherent risk only; per-agent control coverage is measured in Trust Stack and Agentic Fleet, not here."
      badge={<MockDataBadge integration="MAESTRO (CSA) · OWASP Agentic AI Threats v1.1" />}
      backPath="/govern/safety"
      backLabel="AI Safety"
    >
      {/* View switcher: MAESTRO layers vs by-capability */}
      <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl mb-6 w-fit" role="tablist" aria-label="Threat model view">
        {([['maestro', 'MAESTRO Layers'], ['capability', 'By Capability']] as const).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={view === id}
            onClick={() => setView(id)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${
              view === id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {view === 'maestro' && (
        <div role="tabpanel">
          <p className="text-[12px] text-slate-600 max-w-3xl mb-4">
            MAESTRO (Multi-Agent Environment, Security, Threat, Risk &amp; Outcome) decomposes an agentic system into 7 layers. Each layer carries its own threat landscape; cross-layer threats span them. OWASP T-codes are the threat vocabulary placed on each layer.
          </p>
          {/* 7-layer stack */}
          <div className="space-y-2 mb-6">
            {MAESTRO_LAYERS.map(l => (
              <div key={l.id} className={`rounded-xl border p-4 ${l.id === 'sec-compliance' ? 'bg-indigo-50/60 border-indigo-200' : 'bg-white border-slate-200'}`}>
                <div className="flex items-start gap-3">
                  <div className="w-7 h-7 rounded-lg bg-slate-900 text-white flex items-center justify-center text-xs font-bold flex-shrink-0">L{l.n}</div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-slate-900">{l.name}</span>
                      {l.id === 'sec-compliance' && <span className="text-[9px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 font-medium">vertical · cuts across all</span>}
                    </div>
                    <p className="text-[11px] text-slate-500 mt-0.5">{l.blurb}</p>
                    <div className="flex flex-wrap gap-1 mt-2">
                      {l.threats.map(t => (
                        <span key={t} className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-medium">{t} · {threatName(t)}</span>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
          {/* Cross-layer threats */}
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900">Cross-Layer Threats</h3>
              <p className="text-[11px] text-slate-500 mt-0.5">Attacks that span layers — MAESTRO's core emphasis for multi-agent systems.</p>
            </div>
            <table className="w-full text-sm">
              <tbody className="divide-y divide-slate-100">
                {MAESTRO_CROSS_LAYER.map(c => (
                  <tr key={c.name} className="hover:bg-slate-50/40">
                    <td className="px-4 py-3 font-medium text-slate-900 w-56">{c.name}</td>
                    <td className="px-4 py-3 text-[11px] text-slate-500">{c.blurb}</td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1 justify-end">
                        {c.owasp.map(t => <span key={t} className="text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 font-medium">{t}</span>)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {view === 'capability' && (<div role="tabpanel">
      {/* Capability selector */}
      <div className="mb-6">
        <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Autonomous capability</div>
        <div className="flex flex-wrap gap-2">
          {CAPABILITIES.map(c => (
            <button
              key={c.id}
              onClick={() => setCapId(c.id)}
              className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium border transition-all ${
                c.id === capId ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-600 border-slate-200 hover:border-slate-300'
              }`}
            >
              <Icon name={c.icon as IconName} className="w-4 h-4" />
              {c.name}
            </button>
          ))}
        </div>
      </div>

      <p className="text-[12px] text-slate-600 max-w-3xl mb-4">{cap.description}</p>

      {/* Coverage-not-measured notice. This has to sit ABOVE the numbers: the whole
          failure mode was a reader taking a control inventory for a fleet reading. */}
      <div className="mb-5 rounded-xl border border-amber-300 bg-amber-50/70 px-4 py-3">
        <div className="flex items-start gap-2.5">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 flex-shrink-0" />
          <div className="min-w-0">
            <div className="text-[12px] font-semibold text-amber-900">Inherent risk only — control coverage is not measured here</div>
            <p className="text-[11px] text-amber-800 mt-0.5 max-w-3xl">{COVERAGE_NOT_MEASURED.note}</p>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <span className="text-[10px] text-amber-700 font-medium">Measured coverage lives here:</span>
              {COVERAGE_NOT_MEASURED.measuredAt.map(m => (
                <Link
                  key={m.to}
                  to={m.to}
                  className="text-[10px] font-medium px-2 py-0.5 rounded bg-white border border-amber-300 text-amber-800 hover:bg-amber-100 transition-colors"
                >
                  {m.label} →
                </Link>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Exposure summary. No residual tile — see the file header. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
        <StatCard label="Threats Modeled" value={scored.length} variant="info" sub="OWASP T-codes" />
        <StatCard label="Peak Inherent Risk" value={exposure.inherentMax} variant={inherentBand(exposure.inherentMax) === 'severe' ? 'danger' : 'warning'} sub="likelihood × impact, max 25" />
        <StatCard label="Mean Inherent Risk" value={exposure.meanInherent} variant="muted" sub={`across ${scored.length} threats`} />
        <StatCard label="Controls With No Surface" value={exposure.gaps} variant={exposure.gaps ? 'danger' : 'muted'} sub="threats mapping to a roadmap control" />
      </div>

      {/* Inherent risk chart */}
      <div className="grid grid-cols-1 lg:grid-cols-[2fr_1fr] gap-4 mb-6">
        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <h3 className="text-sm font-semibold text-slate-900">Inherent Risk by Threat</h3>
          <p className="text-[11px] text-slate-500 mb-3">Likelihood × impact for this capability, before any control. No residual series — nothing on this page measures control effectiveness.</p>
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={inherentByThreat} margin={{ left: 4, right: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
              <XAxis dataKey="name" tick={{ fill: '#475569', fontSize: 10 }} />
              <YAxis domain={[0, 25]} tick={{ fill: '#94a3b8', fontSize: 10 }} />
              <Tooltip contentStyle={tooltipStyle} />
              <Bar dataKey="inherent" fill="#6366f1" radius={[4, 4, 0, 0]} name="Inherent (L×I)" />
            </BarChart>
          </ResponsiveContainer>
          <div className="flex items-center gap-4 mt-1 text-[11px] text-slate-600">
            <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-indigo-500" />Inherent (likelihood × impact)</span>
          </div>
        </div>
        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <h3 className="text-sm font-semibold text-slate-900">Relevant Controls</h3>
          <p className="text-[11px] text-slate-500 mb-3">Whether AVA ships a surface for the control — not whether it is attached to your agents.</p>
          <div className="space-y-1.5">
            {usedControlIds.map(id => {
              const c = CONTROLS[id];
              return (
                <Link key={id} to={c.to} className="flex items-center justify-between gap-2 p-2 bg-slate-50 rounded-lg hover:bg-slate-100 transition-colors">
                  <span className="text-xs font-medium text-slate-800">{c.name}</span>
                  <span
                    className={`text-[9px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap ${c.built ? 'bg-slate-200 text-slate-700' : 'bg-amber-100 text-amber-700'}`}
                    title={c.built
                      ? 'AVA ships a surface for this control. This is NOT a statement that it is attached to, or enforced on, any agent in your fleet.'
                      : 'AVA ships no surface for this control today.'}
                  >
                    {c.built ? 'surface exists' : 'roadmap'}
                  </span>
                </Link>
              );
            })}
          </div>
        </div>
      </div>

      {/* Threat × control matrix */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-100">
          <h3 className="text-sm font-semibold text-slate-900">Threat → Relevant Controls</h3>
          <p className="text-[11px] text-slate-500 mt-0.5">The controls that would mitigate each threat, and whether AVA ships a surface for them. The severity column grades INHERENT exposure; it is withheld entirely for any threat whose control set has a roadmap gap, because a band there would read as a verdict on a control that does not exist.</p>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
              <th scope="col" className="px-4 py-2.5 text-left font-medium">Threat</th>
              <th scope="col" className="px-4 py-2.5 text-center font-medium">Inherent (L×I)</th>
              <th scope="col" className="px-4 py-2.5 text-left font-medium">Relevant Controls</th>
              <th scope="col" className="px-4 py-2.5 text-center font-medium">Inherent Severity</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {scored.map(s => {
              const meta = threatMeta(s.threat);
              const band = inherentBand(s.inherent);
              return (
                <tr key={s.threat} className="hover:bg-slate-50/40 align-top">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-bold text-slate-400">{s.threat}</span>
                      <span className="font-medium text-slate-900">{s.name}</span>
                    </div>
                    {meta && <div className="text-[10px] text-slate-500 max-w-md mt-0.5">{meta.description}</div>}
                  </td>
                  <td className="px-4 py-3 text-center">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full" style={{ background: bandDot[band] }} />
                      <span className="tabular-nums font-semibold text-slate-800">{s.inherent}</span>
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      {s.controls.map(c => (
                        <span key={c.id} className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${c.built ? 'bg-slate-100 text-slate-600' : 'bg-amber-50 text-amber-700 border border-amber-200'}`}>
                          {c.name}{c.built ? '' : ' (roadmap)'}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-center">
                    {/* Verdict suppressed on a coverage gap. T17 Supply Chain Compromise
                        used to print an emerald "Mitigated" here next to its own "gap"
                        marker, with Bedrock Guardrails — a content-safety filter — as its
                        only non-roadmap control. */}
                    {s.coverageGap ? (
                      <span
                        className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 cursor-help"
                        title={`No severity band is shown: ${s.controls.filter(c => !c.built).map(c => c.name).join(', ')} ${s.controls.filter(c => !c.built).length === 1 ? 'is' : 'are'} roadmap, so this threat's control set is incomplete in AVA today.`}
                      >
                        Coverage gap
                      </span>
                    ) : (
                      <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${bandBadge[band]}`}>
                        {bandLabel[band]}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      </div>)}
    </GovernPageLayout>
  );
}

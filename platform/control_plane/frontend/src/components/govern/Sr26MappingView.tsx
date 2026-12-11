/**
 * Sr26MappingView — SR 26-2 agent-aware model-risk mapping, in the UI.
 *
 * Shows how AVA satisfies the current US model-risk guidance of record (SR 26-2,
 * supersedes SR 11-7 and SR 21-8) for autonomous agents — each control reframed for
 * agents and bound to a live signal. The differentiator: the "Evaluate against live
 * signals" action resolves controls against the real audit log and shows both a
 * conformance % and an evidence-backed % (how much is proven vs attested).
 *
 * The instrument's provenance — including the fact that the letter itself never
 * mentions AI, so the agent reframing is AVA's reading of "model" and not the
 * letter's stated scope — lives in ./sr26Provenance and is rendered on both paths.
 *
 * Backend-first with an honest empty/offline state; creates a default mapping
 * on demand. FSI whitespace: MRM-credible vendors are model-centric.
 */
import { useEffect, useRef, useState } from 'react';
import GovernPageLayout from './GovernPageLayout';
import { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import StatCard from './StatCard';
import { governSr26Api, type Sr26Mapping } from '../../api/client';
import { Icon } from './icons';
import { roleGate } from './rbacGate';
import { useCallerRole } from './useCallerRole';
import {
  SR26_ATTACHMENT_URL,
  SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED,
  SR26_NOT_ENFORCEABLE,
  SR26_PROVENANCE_NOTE,
  SR26_SOURCE_URL,
  SR26_UNVERIFIED_CLAIMS,
} from './sr26Provenance';

const statusMeta: Record<string, { icon: string; badge: string }> = {
  pass: { icon: '✓', badge: 'bg-emerald-100 text-emerald-700' },
  'in-progress': { icon: '!', badge: 'bg-amber-100 text-amber-700' },
  fail: { icon: '✕', badge: 'bg-rose-100 text-rose-700' },
  'not-started': { icon: '—', badge: 'bg-slate-100 text-slate-500' },
  'not-applicable': { icon: '·', badge: 'bg-slate-100 text-slate-400' },
};

const sourceMeta: Record<string, { label: string; cls: string }> = {
  live: { label: 'live', cls: 'bg-emerald-100 text-emerald-700' },
  client_supplied: { label: 'supplied', cls: 'bg-blue-100 text-blue-700' },
  pending: { label: 'pending', cls: 'bg-slate-100 text-slate-500' },
};

export default function Sr26MappingView({ embedded = false }: { embedded?: boolean } = {}) {
  const [mapping, setMapping] = useState<Sr26Mapping | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'empty' | 'offline'>('loading');
  const [busy, setBusy] = useState(false);
  const [evalError, setEvalError] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    governSr26Api.list()
      .then(list => {
        if (!mounted.current) return;
        if (list && list.length > 0) { setMapping(list[0]); setState('ready'); }
        else setState('empty');
      })
      // A list failure is almost always "table not provisioned yet" (backend
      // reachable) — show the empty state + build action, which surfaces any
      // true backend failure itself.
      .catch(() => { if (mounted.current) setState('empty'); });
    return () => { mounted.current = false; };
  }, []);

  // Both writes here are `require_role(Role.OPERATOR)`
  // (`govern_sr26.py`: POST /mappings and POST /mappings/{id}/evaluate). Gated as one
  // because the two acts share a level, not because a panel-wide gate is the default.
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'OPERATOR', 'Writing the SR 26-2 mapping');
  const roleBlocked = !gate.allowed;

  async function createDefault() {
    setBusy(true);
    try {
      const m = await governSr26Api.create('FSI Agent MRM — SR 26-2', 'agt-00001');
      setMapping(m); setState('ready');
    } catch { setState('offline'); }
    finally { setBusy(false); }
  }

  async function evaluate() {
    if (!mapping || busy) return;
    setBusy(true);
    setEvalError(null);
    try {
      const m = await governSr26Api.evaluate(mapping.sr26_id, 3);
      if (mounted.current) setMapping(m);
    } catch {
      if (mounted.current) setEvalError('Evaluation failed — could not reach the live signal engine.');
    }
    finally { if (mounted.current) setBusy(false); }
  }

  const c = mapping?.computed;

  const body = (
      <div className="space-y-6">
        {state === 'loading' && (
          <div className="bg-white/80 rounded-xl border border-slate-200/60 shadow-sm p-6 text-center text-[12px] text-slate-400 animate-pulse">
            Loading SR 26-2 mapping…
          </div>
        )}

        {state === 'offline' && (
          <div className="text-[12px] text-amber-700 bg-amber-50/70 rounded-xl border border-amber-200 px-5 py-4">
            Backend unreachable or the SR 26-2 table isn't provisioned. This surface is backend-driven; start the control-plane backend (and its DynamoDB table) to load mappings.
          </div>
        )}

        {state === 'empty' && (
          <div className="bg-white/80 rounded-xl border border-slate-200/60 shadow-sm p-6 text-center">
            <div className="text-sm font-semibold text-slate-800 mb-1">No SR 26-2 mapping yet</div>
            <p className="text-[11px] text-slate-500 mb-3 max-w-md mx-auto">Create the default agent-reframed SR 26-2 control catalog (inventory, validation & effective challenge, ongoing monitoring, governance) to begin.</p>
            <button disabled={busy || roleBlocked} title={gate.reason ?? undefined} onClick={createDefault} className="text-[11px] font-medium px-3 py-1.5 rounded-lg bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50">Build default catalog</button>
            {gate.reason && (
              <div className="mt-3 flex items-start gap-2 text-left text-[11px] text-amber-800 bg-amber-50/70 border border-amber-200 rounded-lg px-3 py-2 max-w-md mx-auto">
                <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                <span>{gate.reason}</span>
              </div>
            )}
          </div>
        )}

        {state === 'ready' && mapping && (
          <>
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-semibold text-slate-900">{mapping.name}</div>
                <div className="text-[10px] text-slate-400">{mapping.standard} · {mapping.materiality_tier} · agent {mapping.agent_id ?? '(fleet)'}</div>
              </div>
              <button disabled={busy || roleBlocked} title={gate.reason ?? undefined} onClick={evaluate} className="text-[11px] font-medium px-3 py-1.5 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50">
                {busy ? 'Evaluating…' : 'Evaluate against live signals'}
              </button>
            </div>

            {gate.reason && (
              <div className="flex items-start gap-2 text-[11px] text-amber-800 bg-amber-50/70 border border-amber-200 rounded-lg px-3 py-2">
                <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                <span>{gate.reason}</span>
              </div>
            )}

            {evalError && <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{evalError}</div>}

            {c && (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <StatCard label="Controls" value={c.total_controls} />
                <StatCard label="Passed" value={c.passed} variant="success" />
                <StatCard label="Conformance" value={`${c.conformance_pct}%`} variant="info" />
                <StatCard label="Evidence-Backed" value={`${c.evidence_backed_pct}%`} variant={c.evidence_backed_pct > 0 ? 'success' : 'muted'} sub="proven, not attested" />
              </div>
            )}

            {mapping.pillars.map(p => (
              <div key={p.key} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
                <div className="px-5 py-2.5 border-b border-slate-100 text-sm font-semibold text-slate-900">{p.name}</div>
                <div className="divide-y divide-slate-100">
                  {p.controls.map(ctrl => {
                    const sm = statusMeta[ctrl.status] ?? statusMeta['not-started'];
                    const src = sourceMeta[ctrl.signal_source] ?? sourceMeta.pending;
                    return (
                      <div key={ctrl.id} className="px-5 py-3 flex items-start gap-3">
                        <span className={`text-[11px] font-bold w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 ${sm.badge}`}>{sm.icon}</span>
                        <div className="flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] font-semibold text-slate-800">{ctrl.id} · {ctrl.label}</span>
                            <span className={`text-[9px] px-1.5 py-0.5 rounded ${src.cls}`}>{src.label}</span>
                            {/* A hand-authored crosswalk label, NOT a resolved join. The
                                backend sets iso42001_ref on 4 controls as a plain string;
                                nothing looks it up, and the matching ISO ids existing in the
                                compliance catalog is a string coincidence rather than a
                                verified mapping. The tooltip says so, because a bare "↔ ISO-8.3"
                                beside a measured status reads as a system-verified equivalence
                                that would carry an auditor somewhere it should not. */}
                            {ctrl.iso42001_ref && (
                              <span
                                className="text-[9px] text-slate-500 cursor-help"
                                title={`Editorial cross-reference to ISO/IEC 42001 ${ctrl.iso42001_ref}, authored by hand. Nothing resolves or verifies this mapping, and satisfying this control is not evidence of satisfying the ISO clause.`}
                              >
                                ↔ {ctrl.iso42001_ref}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-slate-500 mt-0.5">{ctrl.agent_reframe}</div>
                          {ctrl.evaluated_value && <div className="text-[10px] text-slate-500 mt-0.5">signal: {ctrl.evaluated_value}</div>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </>
        )}
      </div>
  );

  // Hoisted so the embedded path can render it too. Dropping the badge when embedded left
  // this view sitting under ComplianceCenter's page-level provenance claim rather than its
  // own - a mapping that failed to load would inherit a Live header.
  const badge = state === 'ready' && mapping
    ? <LiveDataBadge source="SR 26-2 mapping API" detail="SR 26-2 mapping persisted in the control-plane backend (DynamoDB); conformance and evidence-backed % recomputed server-side" />
    : <MockDataBadge integration="SR 26-2 mapping — control-plane backend (DynamoDB)" />;

  /* The provenance of the INSTRUMENT, as distinct from the provenance of the data.
     `badge` above states where the mapping came from (the backend, or not); this states
     what is actually known about the supervisory letter the mapping claims to satisfy.
     Rendered on BOTH paths, because the one a user actually reaches is the embedded one
     and it previously carried no statement about the instrument at all — the only
     caveat in the component sat in the `!embedded` branch, which nothing renders. */
  const provenance = (
    <div className="space-y-2">
      <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
        {SR26_PROVENANCE_NOTE}{' '}
        <a
          href={SR26_SOURCE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-slate-700 underline hover:text-slate-900"
        >
          Read SR 26-2
        </a>
      </div>

      {/* THE SCOPE CARVE-OUT, rendered verbatim and not paraphrased.
       *
       * This view is titled "Agent Model Risk" and its description says the letter is
       * "reframed for autonomous agents" — so this page, more than any other, owes a reader
       * the instrument's own statement about agents. Footnote 3 of the ATTACHMENT places
       * generative and agentic AI expressly OUTSIDE scope, which means AVA's mapping is an
       * extension past a carve-out rather than an inference from a silent instrument.
       *
       * `SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED` was exported from ./sr26Provenance and
       * imported by NOTHING: the disclosure existed and reached no surface. The constant is
       * quoted rather than summarised because paraphrasing this footnote has already gone
       * wrong twice, in opposite directions.
       *
       * Neutral slate with an amber rule, not an alarm banner: the instrument is real and
       * this is a factual scope statement, so a severity treatment would overclaim in the
       * other direction. Same reasoning as the OsfiE23View provenance note.
       *
       * The link points at the ATTACHMENT, not the cover note. That distinction is the whole
       * reason this disclosure reads the way it does — `sr2602.htm` is a cover letter and
       * stopping there is what produced the refuted "never mentions AI" claim. */}
      <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 border-l-4 border-l-amber-400 rounded-lg px-3 py-2">
        <div className="font-semibold text-slate-800 mb-1">
          Scope carve-out: the guidance excludes agentic AI
        </div>
        <p className="leading-relaxed">{SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED}</p>
        <p className="leading-relaxed mt-1.5">{SR26_NOT_ENFORCEABLE}</p>
        <p className="leading-relaxed mt-1.5">
          Every control below is AVA&apos;s reframing of the guidance for autonomous agents, which
          the letter places outside its own scope. Treat it as AVA&apos;s model, not as a clause an
          examiner will cite.{' '}
          <a
            href={SR26_ATTACHMENT_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-slate-700 underline hover:text-slate-900"
          >
            Read the attached guidance (PDF)
          </a>
        </p>

        {/* The genuinely unresolved remainder, listed rather than left implied. Three
            buckets, not two: what the letter confirms, what it refutes, and what is still
            unattested. `SR26_UNVERIFIED_CLAIMS` was the second export in ./sr26Provenance
            that no surface imported. */}
        <div className="mt-2 pt-2 border-t border-slate-200">
          <div className="font-semibold text-slate-700 mb-1">Still unverified against a primary source</div>
          <ul className="list-disc pl-4 space-y-0.5">
            {SR26_UNVERIFIED_CLAIMS.map(claim => (
              <li key={claim} className="leading-relaxed">{claim}</li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );

  if (embedded) return (
    <div className="space-y-3">
      <div className="flex items-center justify-end">{badge}</div>
      {provenance}
      {body}
    </div>
  );

  return (
    <GovernPageLayout
      title="SR 26-2 — Agent Model Risk"
      description="Revised Guidance on Model Risk Management (SR 26-2, issued 17 April 2026 by the Federal Reserve, OCC and FDIC; supersedes SR 11-7 and SR 21-8), reframed for autonomous agents and evaluated against live signals."
      badge={badge}
    >
      {provenance}
      {body}
    </GovernPageLayout>
  );
}

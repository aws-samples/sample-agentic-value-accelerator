/**
 * Making agentic AI auditable, from grounding to proof.
 *
 * The operator's three questions, each with what AVA can actually evidence and what it
 * cannot, for internal audit, model risk, and AI risk and governance.
 *
 * THIS SURFACE'S HARDEST JOB IS NOT RENDERING - IT IS REFUSING TO REASSURE. An auditability
 * page published by the platform being audited starts with a credibility deficit, and the
 * only way to spend it well is to make the gaps as prominent as the coverage. Four rules
 * follow from that, and each is enforced by `test_auditability_statement_honesty.test.ts`:
 *
 *  1. `census_complete === false` means the CENSUS IS UNFINISHED. It does NOT mean nothing
 *     answers those questions. Rendering an unfinished census as three tidy empty pillars
 *     would read as "we have a three-part auditability story" - reassuring, and empty. So an
 *     incomplete census gets a prominent amber banner naming the unfinished pillars, and
 *     those pillars render NO coverage verdict at all rather than a neutral-looking one.
 *  2. `provenance.confirmed_by_operator` is false, and that is rendered, not buried. The
 *     QUESTIONS are the operator's; the MAPPING of AVA capability onto them is an inference.
 *  3. `measured_signal_count` is the number an auditor can rely on. `signal_count` includes
 *     declared and seeded content, which are legitimate and are not measurements, so the
 *     measured count is the one shown large and the total is shown as a qualifier.
 *  4. COVERAGE IS NEVER ASSURANCE. `met` means evidence can be produced; it does not mean
 *     the control works. The pillar header says so in words, every time, because this is the
 *     single misreading that would do real damage.
 *
 * No `LiveDataBadge` here, deliberately. `source` is `declared` - these are facts about the
 * codebase's capabilities, not a measurement of an account - and a Live badge would assert a
 * read that never happened. The honesty signal on this surface is the census banner plus the
 * provenance block, which say more than a badge could.
 */

import { useEffect, useMemo, useState } from 'react';
import { Icon, type IconName } from './icons';
import {
  governAuditabilityApi,
  type AuditabilityStatement as Statement,
  type AuditPillarView,
  type AuditSignal,
  type AuditSignalKind,
  type AuditPillarId,
} from '../../api/client';

/** Per-pillar presentation. A total record, so a fourth pillar will not compile without one. */
const PILLAR_CHROME: Record<AuditPillarId, { icon: IconName; accent: string; ring: string; label: string }> = {
  grounding: {
    icon: 'magnifying-glass',
    accent: 'text-sky-700 bg-sky-50 border-sky-200',
    ring: 'from-sky-500 to-sky-600',
    label: 'Grounding',
  },
  authority: {
    icon: 'shield-check',
    accent: 'text-violet-700 bg-violet-50 border-violet-200',
    ring: 'from-violet-500 to-violet-600',
    label: 'Authority',
  },
  proof: {
    icon: 'document-text',
    accent: 'text-emerald-700 bg-emerald-50 border-emerald-200',
    ring: 'from-emerald-500 to-emerald-600',
    label: 'Proof',
  },
};

/**
 * How each signal kind is shown. `seeded` is rose on purpose - it is demonstration content
 * and never evidence, so it must be visually separable at a glance rather than readable only
 * by hovering. The platform holds 759 seeded compliance verdicts that no aggregate counts,
 * and that separation is the standard this follows.
 */
const KIND_CHROME: Record<AuditSignalKind, { label: string; cls: string; hint: string }> = {
  measured: {
    label: 'Measured',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    hint: 'Read from an AWS API or a store at request time. The strongest evidence available.',
  },
  declared: {
    label: 'Declared',
    cls: 'bg-blue-50 text-blue-700 border-blue-200',
    hint: 'A human typed it into AVA. Real evidence of an ASSERTION and of nothing else.',
  },
  derived: {
    label: 'Derived',
    cls: 'bg-amber-50 text-amber-700 border-amber-200',
    hint: 'Computed from other signals, so it inherits their unmeasured parts.',
  },
  seeded: {
    label: 'Seeded',
    cls: 'bg-rose-50 text-rose-700 border-rose-200',
    hint: 'Demonstration content. NEVER evidence. Shown so it can be excluded, not counted.',
  },
};

const VERDICT_CHROME: Record<string, { icon: IconName; cls: string; label: string }> = {
  met: {
    icon: 'check-circle',
    cls: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    label: 'Evidence can be produced',
  },
  unmet: {
    icon: 'x-circle',
    cls: 'bg-rose-50 text-rose-800 border-rose-200',
    label: 'Evidence cannot be produced',
  },
  unmeasurable: {
    icon: 'exclamation-triangle',
    cls: 'bg-amber-50 text-amber-900 border-amber-200',
    label: 'Not determinable',
  },
};

const AUDIENCE_LABEL: Record<string, string> = {
  'internal-audit': 'Internal audit',
  'model-risk': 'Model risk',
  'ai-risk-and-governance': 'AI risk & governance',
};

function Card({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={`bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm ${className}`}
    >
      {children}
    </div>
  );
}

function SignalRow({ signal }: { signal: AuditSignal }) {
  const kind = KIND_CHROME[signal.kind];
  return (
    <div className="px-4 py-3 border-t border-slate-100 first:border-t-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-slate-800">{signal.name}</span>
            <span
              className={`text-[10px] font-bold px-1.5 py-0.5 rounded border tracking-wide ${kind.cls}`}
              title={kind.hint}
            >
              {kind.label}
            </span>
            {/* can_apply is TRI-STATE. null means read-only; false means plan-only, which is
                not the same as having no write at all. A POST is not an act. */}
            {signal.can_apply === true && (
              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded border bg-slate-800 text-white border-slate-800">
                Can apply
              </span>
            )}
            {signal.can_apply === false && (
              <span
                className="text-[10px] font-bold px-1.5 py-0.5 rounded border bg-slate-50 text-slate-600 border-slate-200"
                title="This control can only PLAN a change. A POST is not an act."
              >
                Plan only
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
            <span className="font-semibold text-slate-500">Reads: </span>
            {signal.reads}
          </p>
          {signal.note && (
            <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">{signal.note}</p>
          )}
        </div>
        <div className="shrink-0 text-right space-y-1">
          <code className="block text-[10px] text-slate-500 bg-slate-50 border border-slate-200 rounded px-1.5 py-0.5">
            {signal.route}
          </code>
          <div className="flex items-center justify-end gap-2 text-[10px]">
            {/* NULL IS NOT FALSE, and the three states are rendered as three things. An
                unverified reachability claim must not read as a negative one. */}
            {signal.screen_reachable === true && (
              <span className="text-emerald-700 font-semibold">On a screen</span>
            )}
            {signal.screen_reachable === false && (
              <span className="text-amber-700 font-semibold" title="API only - no rendered surface reaches it">
                API only
              </span>
            )}
            {signal.screen_reachable === null && (
              <span className="text-slate-400 font-semibold" title="Not traced. Unverified, which is not the same as absent.">
                Reach unverified
              </span>
            )}
            {!signal.carries_honesty_triple && (
              <span
                className="text-rose-700 font-semibold"
                title="No live/source/note triple, so this signal cannot tell an unreadable store from an empty one."
              >
                No honesty triple
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function PillarCard({ pillar, censusComplete }: { pillar: AuditPillarView; censusComplete: boolean }) {
  const chrome = PILLAR_CHROME[pillar.pillar];
  const verdict = pillar.coverage ? VERDICT_CHROME[pillar.coverage.verdict] : null;
  const unfinished = pillar.signals.length === 0 && !censusComplete;

  return (
    <Card>
      <div className="px-5 py-4 border-b border-slate-100">
        <div className="flex items-start gap-3">
          <div className={`shrink-0 w-9 h-9 rounded-lg bg-gradient-to-br ${chrome.ring} text-white flex items-center justify-center`}>
            <Icon name={chrome.icon} className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className={`inline-flex text-[10px] font-bold px-2 py-0.5 rounded-full border tracking-wider uppercase ${chrome.accent}`}>
              {chrome.label}
            </div>
            {/* The operator's question, VERBATIM. Never reworded - "is the context agents
                reason over correct?" is a narrower claim than "is the agent correct". */}
            <h3 className="text-base font-semibold text-slate-900 mt-1.5 leading-snug">
              {pillar.question}
            </h3>
            <p className="text-xs text-slate-600 mt-2 leading-relaxed">{pillar.scope}</p>
            <div className="flex items-center gap-1.5 mt-2.5 flex-wrap">
              <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Asked by</span>
              {pillar.audiences.map((a) => (
                <span
                  key={a}
                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700"
                  title={pillar.audience_concerns[a]}
                >
                  {AUDIENCE_LABEL[a] ?? a}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Coverage. Rendered ONLY when the statement has one - an unfinished pillar shows the
          unfinished state instead, because a neutral-looking placeholder would read as a
          measured "nothing to report". */}
      {verdict && pillar.coverage && (
        <div className={`px-5 py-3 border-b border-slate-100 ${verdict.cls}`}>
          <div className="flex items-start gap-2">
            <Icon name={verdict.icon} className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-bold">
                {verdict.label}
                {pillar.coverage.unmeasurable_kind && (
                  <span className="font-mono font-normal opacity-80"> · {pillar.coverage.unmeasurable_kind}</span>
                )}
              </div>
              <p className="text-[11px] mt-1 leading-relaxed opacity-90">{pillar.coverage.reason}</p>
            </div>
          </div>
        </div>
      )}

      {unfinished && (
        <div className="px-5 py-3 border-b border-slate-100 bg-amber-50/70">
          <div className="flex items-start gap-2 text-amber-900">
            <Icon name="information-circle" className="w-4 h-4 shrink-0 mt-0.5" />
            <p className="text-[11px] leading-relaxed">
              <span className="font-bold">The signal census for this pillar is unfinished.</span>{' '}
              No coverage verdict is shown because none has been determined. This is not a
              finding that nothing answers the question — that would be reported as
              <span className="font-mono"> unmeasurable&nbsp;·&nbsp;no-signal</span>.
            </p>
          </div>
        </div>
      )}

      {pillar.signals.length > 0 && (
        <>
          <div className="px-5 py-2.5 flex items-baseline gap-2 bg-slate-50/60 border-b border-slate-100">
            <span className="text-xl font-bold text-slate-900 tabular-nums">
              {pillar.measured_signal_count}
            </span>
            <span className="text-[11px] text-slate-600">
              measured signal{pillar.measured_signal_count === 1 ? '' : 's'}
            </span>
            {pillar.signal_count !== pillar.measured_signal_count && (
              <span className="text-[11px] text-slate-500">
                · {pillar.signal_count} total, including declared and seeded content that is
                not a measurement
              </span>
            )}
          </div>
          <div>
            {pillar.signals.map((s) => (
              <SignalRow key={s.id} signal={s} />
            ))}
          </div>
        </>
      )}

      {/* The auditor's unanswerable questions. Given the same prominence as coverage, which
          is the whole editorial stance of this page. */}
      {pillar.coverage && pillar.coverage.unanswerable.length > 0 && (
        <div className="px-5 py-4 border-t border-slate-100 bg-slate-50/40">
          <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-2">
            What an auditor would ask that AVA cannot answer
          </div>
          <ul className="space-y-1.5">
            {pillar.coverage.unanswerable.map((q) => (
              <li key={q} className="flex items-start gap-2 text-[11px] text-slate-700 leading-relaxed">
                <Icon name="x-circle" className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-500" />
                <span>{q}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {pillar.gaps.length > 0 && (
        <div className="px-5 py-4 border-t border-slate-100">
          <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-2">
            Named gaps
          </div>
          <div className="space-y-2.5">
            {pillar.gaps.map((g) => (
              <div key={g.id} className="rounded-lg border border-slate-200 bg-white px-3 py-2.5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800">{g.summary}</span>
                  <span className="shrink-0 text-[10px] font-mono text-slate-400">{g.id}</span>
                </div>
                <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
                  <span className="font-semibold text-slate-500">Remedy: </span>
                  {g.remedy}
                </p>
                {g.blocks.length > 0 && (
                  <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                    <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                      Blocks
                    </span>
                    {g.blocks.map((b) => (
                      <span key={b} className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-rose-50 text-rose-700">
                        {AUDIENCE_LABEL[b] ?? b}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

export default function AuditabilityStatementPage() {
  const [statement, setStatement] = useState<Statement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showProvenance, setShowProvenance] = useState(false);

  useEffect(() => {
    let cancelled = false;
    governAuditabilityApi
      .statement()
      .then((s) => {
        if (!cancelled) setStatement(s);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const totals = useMemo(() => {
    if (!statement) return null;
    return {
      measured: statement.pillars.reduce((n, p) => n + p.measured_signal_count, 0),
      all: statement.pillars.reduce((n, p) => n + p.signal_count, 0),
      gaps: statement.pillars.reduce((n, p) => n + p.gaps.length, 0),
    };
  }, [statement]);

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="max-w-5xl mx-auto px-6 py-8 space-y-5">
        <div>
          <div className="flex items-center gap-2 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
            <Icon name="scale" className="w-3.5 h-3.5" />
            Govern · Auditability
          </div>
          <h1 className="text-2xl font-bold text-slate-900 mt-1">
            Making agentic AI auditable, from grounding to proof
          </h1>
          {statement && (
            <p className="text-sm text-slate-600 mt-2 max-w-3xl leading-relaxed">
              {statement.purpose}
            </p>
          )}
          {/* THE SINGLE MOST IMPORTANT SENTENCE ON THE PAGE. Stated once, at the top, in
              plain words, because `met` being read as "the control works" is the one
              misreading that would do real damage. */}
          <p className="text-xs text-slate-500 mt-2 max-w-3xl leading-relaxed">
            Every verdict below reports whether <span className="font-semibold">evidence can be
            produced</span>. None of them says a control is effective — that is a separate
            question this page does not answer.
          </p>
        </div>

        {loading && (
          <Card className="px-5 py-4">
            <p className="text-sm text-slate-500">Loading the statement…</p>
          </Card>
        )}

        {error && (
          <Card className="px-5 py-4 border-rose-200">
            <div className="flex items-start gap-2 text-rose-800">
              <Icon name="x-circle" className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold">The statement could not be read.</p>
                <p className="text-[11px] mt-1 text-rose-700">{error}</p>
                <p className="text-[11px] mt-1 text-slate-600">
                  An unreadable statement is not an empty one — nothing below should be taken
                  as a finding about AVA's auditability.
                </p>
              </div>
            </div>
          </Card>
        )}

        {statement && (
          <>
            {/* The census banner. Prominent BECAUSE an unfinished census read as a finished
                one is the failure mode this whole surface guards against. */}
            {!statement.census_complete && (
              <Card className="px-5 py-4 border-amber-300 bg-amber-50/80">
                <div className="flex items-start gap-2.5 text-amber-900">
                  <Icon name="exclamation-triangle" className="w-5 h-5 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-sm font-bold">This statement is incomplete.</p>
                    <p className="text-xs mt-1 leading-relaxed">{statement.note}</p>
                  </div>
                </div>
              </Card>
            )}

            {totals && statement.census_complete && (
              <Card className="px-5 py-4">
                <div className="grid grid-cols-3 gap-5">
                  <div>
                    <div className="text-2xl font-bold text-slate-900 tabular-nums">{totals.measured}</div>
                    <div className="text-[11px] text-slate-600 mt-0.5">
                      measured signals across three pillars
                    </div>
                  </div>
                  <div>
                    <div className="text-2xl font-bold text-slate-900 tabular-nums">{totals.all}</div>
                    <div className="text-[11px] text-slate-600 mt-0.5">
                      signals in total, including declared and seeded
                    </div>
                  </div>
                  <div>
                    <div className="text-2xl font-bold text-slate-900 tabular-nums">{totals.gaps}</div>
                    <div className="text-[11px] text-slate-600 mt-0.5">named gaps with a stated remedy</div>
                  </div>
                </div>
              </Card>
            )}

            <div className="space-y-5">
              {statement.pillars.map((p) => (
                <PillarCard key={p.pillar} pillar={p} censusComplete={statement.census_complete} />
              ))}
            </div>

            {/* Provenance. Open by default when unconfirmed, because the reader needs to know
                which half of this page is the operator's and which half is an inference. */}
            <Card className="px-5 py-4">
              <button
                type="button"
                onClick={() => setShowProvenance((v) => !v)}
                className="w-full flex items-start justify-between gap-3 text-left"
              >
                <div className="flex items-start gap-2">
                  <Icon
                    name={statement.provenance.confirmed_by_operator ? 'check-circle' : 'information-circle'}
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      statement.provenance.confirmed_by_operator ? 'text-emerald-600' : 'text-amber-600'
                    }`}
                  />
                  <div>
                    <div className="text-sm font-semibold text-slate-800">
                      {statement.provenance.status}
                    </div>
                    <p className="text-[11px] text-slate-600 mt-1 max-w-3xl leading-relaxed">
                      The three questions are the operator's, quoted verbatim. Which AVA
                      capability answers which question is an inference by whoever wrote this
                      statement and is{' '}
                      <span className="font-semibold">
                        {statement.provenance.confirmed_by_operator ? 'operator-confirmed' : 'not operator-confirmed'}
                      </span>
                      .
                    </p>
                  </div>
                </div>
                <span className="shrink-0 text-[11px] font-semibold text-blue-600">
                  {showProvenance ? 'Hide detail' : 'What is settled, and what is not'}
                </span>
              </button>

              {showProvenance && (
                <div className="mt-4 grid md:grid-cols-2 gap-4">
                  <div>
                    <div className="text-[10px] font-bold text-emerald-700 uppercase tracking-wider mb-1.5">
                      Confirmed
                    </div>
                    <ul className="space-y-1.5">
                      {statement.provenance.confirmed.map((c) => (
                        <li key={c} className="flex items-start gap-2 text-[11px] text-slate-700 leading-relaxed">
                          <Icon name="check-circle" className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-500" />
                          <span>{c}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div>
                    <div className="text-[10px] font-bold text-amber-700 uppercase tracking-wider mb-1.5">
                      Not confirmed
                    </div>
                    <ul className="space-y-1.5">
                      {statement.provenance.not_confirmed.map((c) => (
                        <li key={c} className="flex items-start gap-2 text-[11px] text-slate-700 leading-relaxed">
                          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-500" />
                          <span>{c}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="md:col-span-2 pt-2 border-t border-slate-100">
                    <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                      Method
                    </div>
                    <p className="text-[11px] text-slate-600 leading-relaxed">
                      {statement.provenance.method}
                    </p>
                  </div>
                </div>
              )}
            </Card>
          </>
        )}
      </div>
    </div>
  );
}

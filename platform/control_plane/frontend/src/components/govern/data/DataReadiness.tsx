/**
 * DataReadiness — AI Data Readiness DERIVED SCORECARD
 *
 * The dimension scores are heuristic step-ladders derived from live AWS signals
 * (Guardrails, Invocation Logs, CloudTrail, AWS Config, Security Hub, Service
 * Approvals). The underlying signals are live, but the resulting 0-100 scores are
 * DERIVED estimates — this page badges them as "Derived", never as a live measurement.
 * Per-dimension status dots reflect whether the underlying signal was fetched live.
 *
 * No user deployment required - uses existing AWS data.
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  RadarChart, Radar, PolarGrid, PolarAngleAxis, PolarRadiusAxis,
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell,
} from 'recharts';
import { useDataReadiness } from './useDataReadiness';
import { computeMaturityAssessment } from './dataReadinessEngine';
import { MATURITY_QUESTIONS } from './dataGovernanceData';
import { readinessChartData, fullNameTooltipLabel } from './dataGovernanceDerive';

const tooltipStyle = { backgroundColor: '#fff', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '11px' };

/**
 * Neutral badge for a DERIVED scorecard: the underlying signals are live, but the
 * displayed score is a heuristic computed from them — not a direct measurement.
 */
function DerivedBadge({ detail }: { detail?: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300 cursor-help"
      title={detail || 'Derived scorecard — heuristic scores computed from live AWS signals, not direct measurements'}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
      Derived
    </span>
  );
}

export default function DataReadiness() {
  const readiness = useDataReadiness();

  // Only scored dimensions feed the radar / bar / status tallies. "Not measured"
  // dimensions (e.g. Data Quality without Glue DQ, PII Coverage with its constant
  // denominator) are shown as informational cards only, WITHOUT a score — a card that
  // still printed a number and a met/at-risk verdict would readmit through the detail
  // view exactly the figure the `scored` gate exists to keep out of the headline.
  const scoredDimensions = readiness.dimensions.filter(d => d.scored !== false);
  const notMeasuredDimensions = readiness.dimensions.filter(d => d.scored === false);

  const met = scoredDimensions.filter(d => d.status === 'met').length;
  const atRisk = scoredDimensions.filter(d => d.status === 'at-risk').length;
  const notMet = scoredDimensions.filter(d => d.status === 'not-met').length;

  /**
   * One abbreviation table feeds BOTH charts, so the radar and the bars can never
   * disagree about what a dimension is called.
   *
   * Both axes used to abbreviate with `d.name.split(' ').pop()`, which is not a
   * shortening but a collision: `Compliance Posture` and `Security Posture` both
   * rendered the identical tick `Posture`, and `Use Case Data Readiness` rendered
   * `Readiness` — a label a reader naturally takes for the overall readiness score.
   * `readinessChartData` uses an explicit per-dimension short label keyed on the
   * dimension id and carries `fullName` for the tooltip.
   */
  const chartData = readinessChartData(scoredDimensions);

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <Link to="/govern/data" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">
          ← Data Governance
        </Link>

        <div className="flex items-end justify-between mt-3 mb-6">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">AI Data Readiness</h1>
              <DerivedBadge detail="Derived scorecard — dimension scores are heuristics computed from live AWS signals, not direct measurements" />
              {readiness.liveSourcesCount > 0 ? (
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-medium">
                  {readiness.liveSourcesCount}/{readiness.totalSourcesCount} signals live
                </span>
              ) : (
                <span
                  className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium"
                  title="No live AWS signals available — score is not backed by live data (insufficient data / degraded)"
                >
                  Insufficient live data
                </span>
              )}
            </div>
            <p className="text-slate-500 mt-1 max-w-2xl">
              Derived scorecard: dimension scores are heuristics computed from live AWS signals. No additional setup required.
            </p>
          </div>
          <button
            onClick={readiness.refresh}
            className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
          >
            Refresh
          </button>
        </div>

        {readiness.loading ? (
          <div className="flex items-center justify-center h-64">
            <div className="flex flex-col items-center gap-3">
              <div className="w-8 h-8 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
              <span className="text-sm text-slate-500">Loading readiness data from AWS...</span>
            </div>
          </div>
        ) : readiness.error ? (
          <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl">
            <p className="text-sm text-rose-700">Error loading readiness data: {readiness.error}</p>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Maturity Self-Assessment */}
            <MaturityAssessment />

            {/* Hero banner */}
            <div className="p-5 rounded-xl bg-gradient-to-br from-cyan-50/80 to-blue-50/80 border border-cyan-200/60 shadow-sm">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-lg font-semibold text-cyan-800">AI Data Readiness Assessment</h3>
                  <p className="text-sm text-slate-600 mt-1">
                    Derived scorecard from {readiness.liveSourcesCount} live AWS signal sources. Target: {readiness.overallTarget}+ to be AI-Ready.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {/* `overallScore == null` means no dimension was measured. An em dash,
                      never "0/100" — a zero here reads as a measured governance failure. */}
                  {readiness.overallScore == null ? (
                    <span
                      className="px-3 py-1 rounded-full text-sm font-bold bg-slate-100 text-slate-500"
                      title="Not measured — no readiness dimension had a live signal to score. This is not a score of 0."
                    >
                      —/100
                    </span>
                  ) : (
                    <span className={`px-3 py-1 rounded-full text-sm font-bold ${
                      readiness.status === 'ai-ready' ? 'bg-emerald-100 text-emerald-700' :
                      readiness.status === 'partially-ready' ? 'bg-amber-100 text-amber-700' :
                      'bg-rose-100 text-rose-700'
                    }`}>
                      {readiness.overallScore}/100
                    </span>
                  )}
                  <span className="px-2 py-1 rounded bg-emerald-100 text-emerald-700 text-xs font-medium">{met} met</span>
                  <span className="px-2 py-1 rounded bg-amber-100 text-amber-700 text-xs font-medium">{atRisk} at-risk</span>
                  <span className="px-2 py-1 rounded bg-rose-100 text-rose-700 text-xs font-medium">{notMet} not met</span>
                </div>
              </div>
            </div>

            {/* Score + Radar + Bar */}
            <div className="grid grid-cols-[200px_1fr_1fr] gap-4">
              {/* Overall score card */}
              <div className="bg-white rounded-xl border border-slate-200 p-4 text-center border-t-4 border-t-cyan-500">
                <div className="text-xs text-slate-500">Overall Readiness</div>
                {readiness.overallScore == null ? (
                  <>
                    <div
                      className="text-5xl font-bold text-slate-300"
                      title="Not measured — no readiness dimension had a live signal to score. This is not a score of 0."
                    >
                      —
                    </div>
                    <span className="inline-block mt-2 px-3 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-600">
                      Not Measured
                    </span>
                  </>
                ) : (
                  <>
                    <div className={`text-5xl font-bold ${
                      readiness.status === 'ai-ready' ? 'text-emerald-600' :
                      readiness.status === 'partially-ready' ? 'text-amber-600' :
                      'text-rose-600'
                    }`}>
                      {readiness.overallScore}
                    </div>
                    <span className={`inline-block mt-2 px-3 py-1 rounded-full text-xs font-semibold ${
                      readiness.status === 'ai-ready' ? 'bg-emerald-100 text-emerald-700' :
                      readiness.status === 'partially-ready' ? 'bg-amber-100 text-amber-700' :
                      'bg-rose-100 text-rose-700'
                    }`}>
                      {readiness.status === 'ai-ready' ? 'AI-Ready' : readiness.status === 'partially-ready' ? 'Partially Ready' : 'Not Ready'}
                    </span>
                  </>
                )}
                <div className="mt-4 text-left">
                  <div className="text-[10px] text-slate-500 mb-1">Data sources:</div>
                  {readiness.dimensions.slice(0, 4).map(d => (
                    <div key={d.id} className="flex items-center gap-1 text-[9px] text-slate-600 mb-0.5">
                      <span className={`w-1.5 h-1.5 rounded-full ${d.live ? 'bg-emerald-500' : 'bg-slate-300'}`} title={d.live ? 'Live signal' : 'Signal unavailable'} />
                      {d.source}
                    </div>
                  ))}
                </div>
              </div>

              {/* Radar chart */}
              <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm p-4">
                <h4 className="text-xs font-semibold text-slate-700 mb-2">Readiness Radar</h4>
                <ResponsiveContainer width="100%" height={240}>
                  <RadarChart data={chartData}>
                    <PolarGrid stroke="#cbd5e1" />
                    <PolarAngleAxis dataKey="label" tick={{ fill: '#475569', fontSize: 9 }} />
                    <PolarRadiusAxis angle={90} domain={[0, 100]} tick={{ fill: '#475569', fontSize: 9 }} />
                    <Radar name="Current" dataKey="score" stroke="#0891b2" fill="#0891b2" fillOpacity={0.3} />
                    <Radar name="Target" dataKey="target" stroke="#d97706" fill="none" strokeDasharray="5 5" />
                    {/* The tick is abbreviated; the tooltip restores the full dimension name. */}
                    <Tooltip contentStyle={tooltipStyle} labelFormatter={fullNameTooltipLabel} />
                  </RadarChart>
                </ResponsiveContainer>
              </div>

              {/* Bar chart */}
              <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm p-4">
                <h4 className="text-xs font-semibold text-slate-700 mb-2">Dimension Scores</h4>
                <ResponsiveContainer width="100%" height={240}>
                  <BarChart
                    data={chartData}
                    layout="vertical"
                    margin={{ left: 70, right: 10, bottom: 5 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis type="number" domain={[0, 100]} tick={{ fill: '#475569', fontSize: 10 }} />
                    <YAxis type="category" dataKey="label" tick={{ fill: '#475569', fontSize: 9 }} width={80} />
                    {/* Same abbreviation table as the radar, same full name on hover. */}
                    <Tooltip contentStyle={tooltipStyle} labelFormatter={fullNameTooltipLabel} />
                    <Bar dataKey="score" name="Current" radius={[0, 4, 4, 0]}>
                      {scoredDimensions.map((d, i) => (
                        <Cell
                          key={i}
                          fill={d.status === 'met' ? '#10b981' : d.status === 'at-risk' ? '#f59e0b' : '#ef4444'}
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            {/* Dimension detail cards */}
            <div className="grid grid-cols-2 gap-4">
              {readiness.dimensions.map((d) => {
                const unscored = d.scored === false;
                return (
                <div
                  key={d.id}
                  className={`bg-white rounded-xl border p-4 border-l-4 ${
                    unscored ? 'border-l-slate-300' :
                    d.status === 'met' ? 'border-l-emerald-500' :
                    d.status === 'at-risk' ? 'border-l-amber-500' :
                    'border-l-rose-500'
                  } border-slate-200`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-semibold text-slate-900">{d.name}</h4>
                      <span className={`w-2 h-2 rounded-full ${d.live ? 'bg-emerald-500' : 'bg-slate-300'}`} title={d.live ? 'Live signal (score is derived)' : unscored ? 'Not measured' : 'Signal unavailable'} />
                    </div>
                    {/* An unscored dimension shows NO number and NO met/at-risk verdict.
                        Its `score` is excluded from the headline, the radar and the bars,
                        so printing it here would be the same unmeasured figure arriving by
                        a different route. The measured facts stay in sourceDetail/findings. */}
                    {unscored ? (
                      <span
                        className="text-[9px] px-1.5 py-0.5 rounded font-medium bg-slate-100 text-slate-600 cursor-help"
                        title={d.thresholdBasis || 'Not measured — excluded from the overall score, the radar and the bar chart.'}
                      >
                        not scored
                      </span>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span
                          className={`cursor-help text-lg font-bold ${
                            d.status === 'met' ? 'text-emerald-600' : d.status === 'at-risk' ? 'text-amber-600' : 'text-rose-600'
                          }`}
                          title={d.thresholdBasis || 'Derived score — a heuristic computed from live AWS signals, not a direct measurement'}
                        >
                          {d.score}
                        </span>
                        <span className="text-xs text-slate-500 cursor-help" title="Target is a module-defined heuristic, not configured policy">/ {d.target}</span>
                        <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${
                          d.status === 'met' ? 'bg-emerald-100 text-emerald-700' :
                          d.status === 'at-risk' ? 'bg-amber-100 text-amber-700' :
                          'bg-rose-100 text-rose-700'
                        }`}>
                          {d.status}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Progress bar — empty for an unscored dimension rather than drawn to a
                      figure that is not being counted. */}
                  <div className="w-full h-2 bg-slate-100 rounded-full mb-3">
                    {!unscored && (
                      <div
                        className={`h-2 rounded-full ${
                          d.status === 'met' ? 'bg-emerald-500' :
                          d.status === 'at-risk' ? 'bg-amber-500' :
                          'bg-rose-500'
                        }`}
                        style={{ width: `${d.score}%` }}
                      />
                    )}
                  </div>

                  <p className="text-xs text-slate-600 mb-2">{d.description}</p>

                  <div className="flex items-center gap-2 mb-2">
                    <span className="text-[9px] px-1.5 py-0.5 bg-blue-50 text-blue-700 rounded font-medium">{d.source}</span>
                    <span className="text-[9px] text-slate-500">{d.sourceDetail}</span>
                  </div>

                  {d.thresholdBasis && (
                    <div className="text-[9px] text-slate-400 mb-2 leading-snug">{d.thresholdBasis}</div>
                  )}

                  <div className="text-[10px] text-slate-500 mb-1 font-medium">Findings:</div>
                  {d.findings.map((f, i) => (
                    <div key={i} className="text-[10px] text-slate-600 mb-0.5 pl-2">• {f}</div>
                  ))}

                  <div className="text-[10px] text-blue-600 mt-2 mb-1 font-medium">Actions:</div>
                  {d.actions.slice(0, 2).map((a, i) => (
                    <div key={i} className="text-[10px] text-emerald-600 mb-0.5 pl-2">• {a}</div>
                  ))}
                </div>
                );
              })}
            </div>

            {/* Status callout. With no score there is no verdict to state — "Not Ready"
                would be an assertion about an estate nobody successfully measured. */}
            {readiness.overallScore == null ? (
              <div className="p-4 rounded-xl border bg-slate-50 border-slate-200">
                <p className="text-xs text-slate-700">
                  <strong>Not Measured</strong>{' '}
                  No readiness dimension had a live signal to score, so there is no overall
                  readiness figure — this is not a score of 0 and not a finding of "not ready".
                  Restore the AWS signal sources below to produce a derived score.
                </p>
              </div>
            ) : (
              <div className={`p-4 rounded-xl border ${
                readiness.status === 'ai-ready' ? 'bg-emerald-50 border-emerald-200' :
                readiness.status === 'partially-ready' ? 'bg-amber-50 border-amber-200' :
                'bg-rose-50 border-rose-200'
              }`}>
                <p className={`text-xs ${
                  readiness.status === 'ai-ready' ? 'text-emerald-800' :
                  readiness.status === 'partially-ready' ? 'text-amber-800' :
                  'text-rose-800'
                }`}>
                  <strong>
                    {readiness.status === 'ai-ready' ? 'AI-Ready!' :
                     readiness.status === 'partially-ready' ? 'Partially Ready' :
                     'Not Ready'}
                  </strong>
                  {' '}
                  {readiness.status === 'ai-ready'
                    ? `Your data governance posture scores ${readiness.overallScore}/100, exceeding the ${readiness.overallTarget} threshold. Derived from ${readiness.liveSourcesCount} live AWS signal sources.`
                    : readiness.status === 'partially-ready'
                      ? `Score ${readiness.overallScore}/100 (target: ${readiness.overallTarget}). Focus on dimensions marked "at-risk" or "not-met" to improve readiness.`
                      : `Score ${readiness.overallScore}/100 (target: ${readiness.overallTarget}). Multiple dimensions need attention before AI workloads are production-ready.`
                  }
                </p>
                <p className="text-[10px] text-slate-500 mt-2">
                  Pooled across the {scoredDimensions.length} scored dimension{scoredDimensions.length === 1 ? '' : 's'} of {readiness.dimensions.length}.
                  {notMeasuredDimensions.length > 0 && ` Excluded as not measured: ${notMeasuredDimensions.map(d => d.name).join(', ')}.`}
                  {' '}Dimension scores and targets are module-defined heuristics, not configured policy — hover a card's score for its basis.
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function MaturityAssessment() {
  const [answers, setAnswers] = useState<Record<number, number>>({});
  const [expanded, setExpanded] = useState(false);

  // Shared readiness/maturity engine: ONE consistent avgScore + level computation.
  const { answered, total, avgScore, level: maturityLevel } = computeMaturityAssessment(answers);

  return (
    <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-slate-50 transition-colors"
      >
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-500 to-blue-600 flex items-center justify-center">
            <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
          </div>
          <div className="text-left">
            <span className="text-xs font-semibold text-slate-800">Data Governance Maturity Self-Assessment</span>
            {answered === total && (
              <span
                className="ml-2 text-[9px] px-2 py-0.5 rounded font-semibold text-white"
                style={{ backgroundColor: maturityLevel.color }}
              >
                {maturityLevel.level}
              </span>
            )}
            <div className="text-[10px] text-slate-500">{expanded ? 'Click to collapse' : 'Optional: self-assess maturity level'}</div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-[10px] text-slate-500">{answered}/{total} answered</span>
          <div className="w-16 h-1.5 bg-slate-200 rounded-full">
            <div
              className="h-1.5 bg-blue-500 rounded-full transition-all"
              style={{ width: `${(answered / total) * 100}%` }}
            />
          </div>
          <svg
            className={`w-4 h-4 text-slate-500 transition-transform ${expanded ? 'rotate-180' : ''}`}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>

      {expanded && (
        <div className="px-4 pb-4 border-t border-slate-200">
          <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 mt-3">
            {MATURITY_QUESTIONS.map((q, qi) => (
              <div
                key={qi}
                className="p-3 bg-slate-50 rounded-lg"
                style={{
                  borderLeft: `3px solid ${
                    answers[qi]
                      ? answers[qi] >= 3 ? '#10b981' : answers[qi] >= 2 ? '#f59e0b' : '#ef4444'
                      : '#cbd5e1'
                  }`
                }}
              >
                <div className="text-[10px] font-semibold text-slate-800 mb-1">{q.dimension}</div>
                <div className="text-[9px] text-slate-600 mb-2">{q.question}</div>
                <div className="space-y-1">
                  {q.options.map((opt, oi) => (
                    <button
                      key={oi}
                      onClick={() => setAnswers(prev => ({ ...prev, [qi]: opt.score }))}
                      className={`w-full text-left px-2 py-1.5 text-[9px] rounded transition-colors ${
                        answers[qi] === opt.score
                          ? 'bg-blue-100 border border-blue-400 text-slate-800'
                          : 'bg-white border border-slate-200 text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {answered === total && (
            <div
              className="mt-4 p-4 bg-slate-50 rounded-lg border"
              style={{ borderColor: `${maturityLevel.color}40` }}
            >
              <div className="grid grid-cols-[120px_1fr] gap-4">
                <div className="text-center">
                  <div className="text-4xl font-bold" style={{ color: maturityLevel.color }}>
                    {avgScore.toFixed(1)}
                  </div>
                  <div className="text-xs font-semibold" style={{ color: maturityLevel.color }}>
                    {maturityLevel.level}
                  </div>
                  <div className="text-[9px] text-slate-500 mt-1">of 4.0</div>
                </div>
                <div>
                  <p className="text-xs text-slate-700 mb-2">{maturityLevel.desc}</p>
                  <div className="text-[10px] text-blue-600 font-semibold mb-1">Priority Actions:</div>
                  {maturityLevel.actions.map((a, i) => (
                    <div key={i} className="text-[10px] text-slate-600 mb-0.5 pl-2">• {a}</div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

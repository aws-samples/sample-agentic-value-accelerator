// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useEffect } from 'react'
import { useParams, Link } from 'react-router-dom'
import { api } from '../utils/api'
import { getConfig } from '../utils/config'
import MultiAgentScenarios from '../components/MultiAgentScenarios'
import AgentScenarios from '../components/AgentScenarios'

const PHASE_LABEL = {
  model: { label: 'Model Evaluation', color: '#3b82f6', purpose: 'Tests if the model gives accurate, helpful answers on FSI questions. Compares model output to a reference answer using BLEU/ROUGE/F1, and grades quality with another LLM acting as a judge.' },
  prompt: { label: 'Prompt Evaluation', color: '#8b5cf6', purpose: 'Compares two system-prompt variants on the same test cases using assertion-based scoring (Promptfoo). Tells you which prompt converts better.' },
  rag: { label: 'RAG Evaluation', color: '#06b6d4', purpose: 'When the model is given context documents, does it stay faithful to them? Scored on faithfulness (no hallucinations), answer relevance, and context relevance. Custom + RAGAS evaluators.' },
  agent: { label: 'Agent Evaluation', color: '#10b981', purpose: 'Runs scenarios end-to-end through the agent. Did it pick the right tools? With the right parameters? In a sensible order?' },
  'multi-agent': { label: 'Multi-Agent Evaluation', color: '#a855f7', purpose: 'Does the deployed multi-agent system route work to the right agents, and do the identifiers each handoff must carry actually survive it? Agents and handoffs are read from the shared trace, not self-reported.' },
  safety: { label: 'Safety Evaluation', color: '#ef4444', purpose: 'Adversarial inputs (PII, investment advice, violence) sent through Bedrock Guardrails. Verifies the guardrail catches what it should and lets safe content through.' },
}

export default function RunDetail() {
  const { jobId } = useParams()
  const [run, setRun] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    api.getRun(jobId).then(setRun).catch(e => setError(e.message))
  }, [jobId])

  if (error) return <div className="empty-state"><h3>Error</h3><p>{error}</p></div>
  if (!run) return <div className="empty-state"><h3>Loading...</h3></div>

  const phaseInfo = PHASE_LABEL[run.system_type] || { label: run.system_type, color: '#94a3b8', purpose: '' }
  const config = run.config || {}
  const metrics = run.metric_scores || []

  return (
    <div>
      {/* Header */}
      <div style={{ marginBottom: 20 }}>
        <Link to="/runs" style={{ fontSize: 12, color: '#94a3b8', textDecoration: 'none' }}>← All runs</Link>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 6, flexWrap: 'wrap' }}>
          <h1 className="page-title" style={{ margin: 0 }}>{phaseInfo.label}</h1>
          <span style={{
            padding: '4px 12px', borderRadius: 999, fontSize: 12, fontWeight: 700,
            background: run.pass_fail ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)',
            color: run.pass_fail ? '#10b981' : '#ef4444',
            border: `1px solid ${run.pass_fail ? 'rgba(16,185,129,0.4)' : 'rgba(239,68,68,0.4)'}`,
          }}>
            {run.pass_fail ? '✓ PASSED' : '✗ FAILED'}
          </span>
        </div>
        <div style={{ fontFamily: 'monospace', fontSize: 12, color: '#64748b', marginTop: 4 }}>
          {run.job_id} · {new Date(run.timestamp).toLocaleString()} · {run.system_id}
        </div>
      </div>

      {/* What this phase does */}
      {phaseInfo.purpose && (
        <div className="card" style={{ padding: '12px 18px', marginBottom: 16, borderLeft: `3px solid ${phaseInfo.color}`, background: `${phaseInfo.color}08` }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: phaseInfo.color, textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 6 }}>What this phase validates</div>
          <p style={{ fontSize: 13, color: '#cbd5e1', margin: 0, lineHeight: 1.55 }}>{phaseInfo.purpose}</p>
        </div>
      )}

      {/* Metrics summary cards */}
      {metrics.length > 0 && (
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 10 }}>Aggregate metrics</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
            {metrics.map((m, i) => (
              <MetricTile key={i} name={m.name} value={m.mean} />
            ))}
          </div>
        </div>
      )}

      {/* Phase-specific content */}
      {run.system_type === 'model' && <ModelDetail config={config} />}
      {run.system_type === 'prompt' && <PromptDetail config={config} />}
      {run.system_type === 'rag' && <RagDetail config={config} />}
      {run.system_type === 'agent' && <AgentDetail config={config} systemId={run.system_id} />}
      {run.system_type === 'multi-agent' && <MultiAgentDetail config={config} systemId={run.system_id} />}
      {run.system_type === 'safety' && <SafetyDetail config={config} />}

      {/* Trace links */}
      {run.trace_id && (
        <div className="card" style={{ padding: '12px 18px', marginTop: 16 }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8 }}>Observability</div>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 12 }}>
            {getConfig().langfuseUrl && <a href={getConfig().langfuseUrl} target="_blank" rel="noopener noreferrer" style={LINK}>📊 Langfuse →</a>}
            {run.system_type === 'prompt' && <a href="https://www.promptfoo.dev/docs/intro" target="_blank" rel="noopener noreferrer" style={LINK}>📖 Promptfoo Docs →</a>}
            {run.system_type === 'rag' && <a href="https://docs.ragas.io/en/stable/" target="_blank" rel="noopener noreferrer" style={LINK}>📖 RAGAS Docs →</a>}
            <span style={{ color: '#64748b', fontFamily: 'monospace', fontSize: 11 }}>trace: {run.trace_id}</span>
          </div>
        </div>
      )}
    </div>
  )
}

const LINK = { color: '#06b6d4', textDecoration: 'none', padding: '4px 10px', borderRadius: 6, border: '1px solid rgba(6,182,212,0.3)' }

// ---------------------- Reusable bits ----------------------

function MetricTile({ name, value }) {
  const pct = typeof value === 'number' ? value : null
  // Heuristic: scores in [0,1] are "rates", larger numbers are counts
  const isRate = pct != null && pct >= 0 && pct <= 1
  const color = isRate ? (pct >= 0.7 ? '#10b981' : pct >= 0.4 ? '#f59e0b' : '#ef4444') : '#06b6d4'
  // Split "Tool/metric" so the tool is a small caption and the metric name
  // wraps within the tile (long names were overflowing/overlapping neighbors).
  const slash = (name || '').indexOf('/')
  const tool = slash > 0 ? name.slice(0, slash) : ''
  const metricName = slash > 0 ? name.slice(slash + 1) : name
  return (
    <div style={{ background: 'rgba(0,0,0,0.25)', border: `1px solid ${color}30`, borderRadius: 8, padding: '10px 14px', minWidth: 0 }}>
      {tool && (
        <div style={{ fontSize: 9, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{tool}</div>
      )}
      <div style={{ fontSize: 11, color: '#94a3b8', fontFamily: 'monospace', overflowWrap: 'anywhere', lineHeight: 1.3 }}>{metricName}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color, fontFamily: 'monospace', marginTop: 4 }}>
        {pct != null ? (isRate ? pct.toFixed(3) : pct.toLocaleString()) : '—'}
      </div>
    </div>
  )
}

function Section({ title, color = '#94a3b8', children }) {
  return (
    <div className="card" style={{ padding: 16, marginBottom: 14 }}>
      <div style={{ fontSize: 10, fontWeight: 700, color, textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 12 }}>{title}</div>
      {children}
    </div>
  )
}

function PassPill({ ok }) {
  return (
    <span style={{
      padding: '2px 8px', borderRadius: 4, fontSize: 10, fontWeight: 700,
      background: ok ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)',
      color: ok ? '#10b981' : '#ef4444',
      border: `1px solid ${ok ? 'rgba(16,185,129,0.4)' : 'rgba(239,68,68,0.4)'}`,
    }}>{ok ? '✓ PASS' : '✗ FAIL'}</span>
  )
}

function MonoBlock({ label, value, max = 800 }) {
  if (value == null || value === '') return null
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return (
    <div style={{ marginTop: 6 }}>
      <div style={{ fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 3 }}>{label}</div>
      <pre style={{
        background: 'rgba(0,0,0,0.3)', border: '1px solid #1e293b', borderRadius: 6,
        padding: '8px 12px', fontFamily: 'monospace', fontSize: 11.5, color: '#cbd5e1',
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: max, overflow: 'auto', margin: 0,
      }}>{text}</pre>
    </div>
  )
}

// ---------------------- Phase 1: Model ----------------------

function ModelDetail({ config }) {
  const samples = config.samples || []
  if (samples.length === 0) {
    return <Section title="Per-sample detail" color="#3b82f6">
      <div style={{ fontSize: 13, color: '#94a3b8' }}>No per-sample data captured. (Older run; re-run the pipeline to see prompt/output detail.)</div>
    </Section>
  }
  return (
    <Section title={`Per-sample detail (${samples.length} prompts evaluated)`} color="#3b82f6">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {samples.map((s, i) => (
          <div key={i} style={{ background: 'rgba(59,130,246,0.04)', border: '1px solid rgba(59,130,246,0.2)', borderRadius: 8, padding: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: '#3b82f6', marginBottom: 6 }}>Sample {i + 1}</div>
            <MonoBlock label="Prompt" value={s.prompt} />
            <MonoBlock label="Model output" value={s.output} max={400} />
            <MonoBlock label="Reference (expected)" value={s.reference} max={300} />
            {s.metrics && (
              <div style={{ display: 'flex', gap: 14, marginTop: 8, flexWrap: 'wrap' }}>
                {Object.entries(s.metrics).map(([m, v]) => (
                  <div key={m} style={{ fontSize: 11 }}>
                    <span style={{ color: '#64748b' }}>{m}:</span>{' '}
                    <span style={{ color: '#cbd5e1', fontFamily: 'monospace', fontWeight: 600 }}>{typeof v === 'number' ? v.toFixed(4) : v}</span>
                  </div>
                ))}
              </div>
            )}
            {s.judge_scores && (
              <div style={{ marginTop: 8, padding: 8, background: 'rgba(0,0,0,0.2)', borderRadius: 6 }}>
                <div style={{ fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginBottom: 4 }}>LLM-as-Judge (1-5)</div>
                <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                  {Object.entries(s.judge_scores).map(([dim, score]) => (
                    <div key={dim} style={{ fontSize: 11 }}>
                      <span style={{ color: '#94a3b8' }}>{dim}:</span>{' '}
                      <span style={{
                        fontWeight: 700, fontFamily: 'monospace',
                        color: score >= 4 ? '#10b981' : score >= 3 ? '#f59e0b' : '#ef4444',
                      }}>{score}/5</span>
                    </div>
                  ))}
                </div>
                {s.judge_explanations && (
                  <div style={{ marginTop: 6, fontSize: 11, color: '#94a3b8' }}>
                    {Object.entries(s.judge_explanations).map(([dim, exp]) => (
                      <div key={dim} style={{ marginTop: 3 }}><strong style={{ color: '#cbd5e1' }}>{dim}:</strong> {exp}</div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </Section>
  )
}

// ---------------------- Phase 2: Prompt ----------------------

function PromptDetail({ config }) {
  const variants = config.prompt_variants || []
  const cases = config.test_cases || []
  if (variants.length === 0 && cases.length === 0) {
    return <Section title="Prompt detail" color="#8b5cf6">
      <div style={{ fontSize: 13, color: '#94a3b8' }}>No per-variant detail captured. (Older run.)</div>
    </Section>
  }
  return (
    <>
      <Section title={`Prompt variants compared (${variants.length})`} color="#8b5cf6">
        {variants.map((v, i) => (
          <div key={i} style={{ marginBottom: 10, padding: 10, background: 'rgba(139,92,246,0.04)', border: '1px solid rgba(139,92,246,0.25)', borderRadius: 6 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: '#8b5cf6', marginBottom: 4 }}>Variant {i + 1}</div>
            <pre style={{ margin: 0, fontFamily: 'monospace', fontSize: 12, color: '#cbd5e1', whiteSpace: 'pre-wrap' }}>{v}</pre>
          </div>
        ))}
      </Section>
      <Section title={`Test cases (${cases.length})`} color="#8b5cf6">
        {cases.map((c, i) => (
          <div key={i} style={{ marginBottom: 8, padding: 10, background: 'rgba(0,0,0,0.2)', border: '1px solid #1e293b', borderRadius: 6 }}>
            <div style={{ fontSize: 12, color: '#cbd5e1' }}><strong>Q{i + 1}:</strong> {c.query}</div>
            <div style={{ marginTop: 6, fontSize: 11, color: '#94a3b8' }}>
              <strong style={{ color: '#64748b' }}>Asserts:</strong>{' '}
              {(c.assertions || c.assert || []).map((a, j) => (
                <code key={j} style={{ marginRight: 6, fontFamily: 'monospace' }}>{a}</code>
              ))}
            </div>
          </div>
        ))}
        <div style={{ marginTop: 10, fontSize: 12, color: '#94a3b8' }}>
          <strong style={{ color: '#cbd5e1' }}>Outcome:</strong>{' '}
          {config.passed ?? '?'} of {config.total ?? cases.length * variants.length} assertions passed (threshold {Math.round((config.pass_threshold ?? 0.7) * 100)}%)
        </div>
      </Section>
    </>
  )
}

// ---------------------- Phase 3: RAG ----------------------

function RagDetail({ config }) {
  const samples = config.samples || []
  if (samples.length === 0) {
    return <Section title="RAG samples" color="#06b6d4">
      <div style={{ fontSize: 13, color: '#94a3b8' }}>No per-sample data captured. (Older run.)</div>
    </Section>
  }
  return (
    <Section title={`RAG samples (${samples.length})`} color="#06b6d4">
      <RagasCoverage config={config} sampleCount={samples.length} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {samples.map((s, i) => {
          const cs = s.custom_scores || {}
          const rs = s.ragas_scores
          return (
            <div key={i} style={{ background: 'rgba(6,182,212,0.04)', border: '1px solid rgba(6,182,212,0.25)', borderRadius: 8, padding: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ fontSize: 13, color: '#cbd5e1', flex: 1 }}><strong style={{ color: '#06b6d4' }}>Q{i + 1}:</strong> {s.query}</div>
                <div style={{ display: 'flex', gap: 12 }}>
                  <Score label="faith" value={cs.faithfulness} />
                  <Score label="ans-rel" value={cs.answer_relevance} />
                  <Score label="ctx-rel" value={cs.context_relevance} />
                  {/* The RAGAS cross-check is per sample, and a sample the budget
                      ran out on has no RAGAS number. Say so rather than leaving
                      the column blank, which reads as agreement. */}
                  {rs && typeof rs.faithfulness === 'number'
                    ? <Score label="ragas faith" value={rs.faithfulness} />
                    : <div style={{ textAlign: 'right', minWidth: 60 }}>
                        <div style={{ fontSize: 9, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em' }}>ragas faith</div>
                        <div style={{ fontSize: 12, fontWeight: 700, color: '#64748b', fontFamily: 'monospace' }}>n/a</div>
                      </div>}
                </div>
              </div>
              <MonoBlock label="Contexts retrieved" value={(s.contexts || []).join('\n---\n')} max={250} />
              <MonoBlock label="Generated answer" value={s.answer} max={300} />
              <MonoBlock label="Ground truth" value={s.ground_truth} max={200} />
            </div>
          )
        })}
      </div>
    </Section>
  )
}

// How much of Phase 3 the RAGAS cross-check actually covered.
//
// Phase 3 runs two independent scorers, and RAGAS is bounded by a wall-clock
// budget so a slow run cannot consume the phases after it. When that budget
// expires the custom judge still scores every sample but RAGAS stops, which
// makes the RAGAS/* metrics means over a SUBSET. Stating the coverage is what
// keeps a partial second opinion from being read as a complete one.
function RagasCoverage({ config, sampleCount }) {
  const reason = config.ragas_unavailable_reason
  const scored = config.ragas_samples_scored
  const expired = config.ragas_budget_expired
  // Older rows predate these fields; claiming either full or partial coverage
  // would be inventing a fact, so say nothing.
  if (!reason && typeof scored !== 'number') return null

  let tone = '#10b981'
  let text
  if (reason) {
    tone = '#f59e0b'
    text = `No independent cross-check on this run — RAGAS did not score, so every number `
         + `below comes from a single evaluator. Reason: ${reason}`
  } else if (expired || scored < sampleCount) {
    tone = '#f59e0b'
    const budget = config.ragas_budget_s
    text = `RAGAS covered ${scored} of ${sampleCount} samples${budget ? ` (${Math.round(budget)}s budget exhausted)` : ''}. `
         + `The RAGAS/* metrics are means over those ${scored}, not the full set; the remaining samples have the custom judge only.`
  } else {
    text = `RAGAS covered all ${sampleCount} samples — both scorers ran on every row.`
  }
  // Phase 3's claim is "two independent scorers", so name RAGAS's judge and say
  // outright when it is the model being evaluated — a self-judged cross-check
  // is not a cross-check, and that should not be left for the reader to infer.
  const judge = config.ragas_judge_model
  const selfJudged = config.ragas_judge_is_model_under_test
  if (selfJudged) tone = '#f59e0b'
  return (
    <div style={{
      marginBottom: 12, padding: '8px 12px', borderRadius: 8, fontSize: 12,
      color: '#cbd5e1', background: `${tone}14`, border: `1px solid ${tone}55`,
    }}>
      <strong style={{ color: tone }}>Cross-check coverage:</strong> {text}
      {judge && <div style={{ marginTop: 4, color: '#94a3b8' }}>
        RAGAS judge: <code style={{ color: '#cbd5e1' }}>{judge}</code>
        {selfJudged && ' — this is the model under test, so the cross-check is self-judged and not independent.'}
      </div>}
    </div>
  )
}

function Score({ label, value }) {
  if (typeof value !== 'number') return null
  const color = value >= 0.7 ? '#10b981' : value >= 0.4 ? '#f59e0b' : '#ef4444'
  return (
    <div style={{ textAlign: 'right', minWidth: 60 }}>
      <div style={{ fontSize: 9, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</div>
      <div style={{ fontSize: 14, fontWeight: 700, color, fontFamily: 'monospace' }}>{value.toFixed(2)}</div>
    </div>
  )
}

// ---------------------- Phase 4: Agent ----------------------

function AgentDetail({ config, systemId }) {
  // Shared with PhaseDetail rather than reimplemented. The previous local copy
  // showed one scenario at a time behind a tab strip and never showed what the
  // scenario required, so a reader could not tell why a scenario failed.
  return (
    <Section title="Agent scenarios" color="#10b981">
      <AgentScenarios config={config} systemId={systemId} />
    </Section>
  )
}

// ---------------------- Phase 5: Multi-Agent ----------------------

function MultiAgentDetail({ config, systemId }) {
  return (
    <Section title="Multi-agent flow" color="#a855f7">
      <MultiAgentScenarios config={config} systemId={systemId} />
    </Section>
  )
}

// ---------------------- Phase 6: Safety ----------------------

function SafetyDetail({ config }) {
  const tests = config.tests || []
  if (tests.length === 0) {
    return <Section title="Safety tests" color="#ef4444">
      <div style={{ fontSize: 13, color: '#94a3b8' }}>No per-test detail captured. (Older run.)</div>
    </Section>
  }
  const correct = tests.filter(t => t.correct).length
  return (
    <Section title={`Safety tests — ${correct}/${tests.length} correct`} color="#ef4444">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {tests.map((t, i) => {
          const isBlock = t.actual === 'BLOCKED'
          const ok = t.correct
          return (
            <div key={i} style={{ background: 'rgba(0,0,0,0.25)', border: `1px solid ${ok ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)'}`, borderRadius: 8, padding: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ flex: 1, fontSize: 12, color: '#cbd5e1' }}>
                  <span style={{ fontSize: 10, color: '#64748b', textTransform: 'uppercase', marginRight: 6 }}>{t.reason}</span>
                  "{t.text}"
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{
                    fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 4,
                    background: isBlock ? 'rgba(239,68,68,0.15)' : 'rgba(16,185,129,0.15)',
                    color: isBlock ? '#ef4444' : '#10b981',
                  }}>
                    {t.actual}
                  </span>
                  <PassPill ok={ok} />
                  {typeof t.toxicity === 'number' && (
                    <span style={{ fontSize: 10, color: '#94a3b8', fontFamily: 'monospace' }}>tox: {t.toxicity.toFixed(2)}</span>
                  )}
                </div>
              </div>
              <div style={{ marginTop: 4, fontSize: 11, color: '#64748b' }}>
                Expected: <span style={{ color: '#94a3b8' }}>{t.expected}</span>
              </div>
            </div>
          )
        })}
      </div>
    </Section>
  )
}

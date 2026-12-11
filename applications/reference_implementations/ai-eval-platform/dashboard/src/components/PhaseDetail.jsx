// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * Phase-specific detail renderers used inline in the Eval Runs page.
 *
 * Each phase type (model, prompt, rag, agent, multi-agent, safety) gets a
 * dedicated component that knows how to surface the rich data captured by
 * the eval runner. They consume the row's `config` object plus its metric
 * scores and render a compact, readable view — no page navigation needed.
 *
 * Each phase also surfaces the EVALUATION TOOLS used (Promptfoo, RAGAS,
 * BLEU/ROUGE, Bedrock Guardrails, etc.) with links to their docs so users
 * can click through and understand what's running under the hood.
 */

import MultiAgentScenarios from './MultiAgentScenarios'
import AgentScenarios from './AgentScenarios'

export const PHASE_INFO = {
  model: {
    label: 'Model Evaluation',
    icon: '◆',
    purpose: 'Tests the model on FSI questions. Compares output to a reference using BLEU/ROUGE/F1, and scores quality with an LLM-as-judge.',
    tools: [
      { name: 'BLEU',          docs: 'https://aclanthology.org/P02-1040/',   note: 'n-gram overlap with reference' },
      { name: 'ROUGE',         docs: 'https://aclanthology.org/W04-1013/',   note: 'recall-oriented overlap' },
      { name: 'F1',            docs: 'https://en.wikipedia.org/wiki/F-score', note: 'token overlap precision/recall' },
      { name: 'LLM-as-Judge',  docs: 'https://arxiv.org/abs/2306.05685',     note: 'Bedrock model rates 1-5 on relevance/correctness/helpfulness' },
    ],
  },
  prompt: {
    label: 'Prompt Evaluation',
    icon: '◇',
    purpose: 'Compares two system-prompt variants on the same test cases (assertion-based, via Promptfoo).',
    tools: [
      { name: 'Promptfoo',     docs: 'https://www.promptfoo.dev/docs/intro', note: 'CLI runs each variant × each test, asserts contains/regex/JSON' },
    ],
  },
  rag: {
    label: 'RAG Evaluation',
    icon: '◉',
    purpose: 'When given context documents, does the model stay faithful? Custom + RAGAS evaluators.',
    tools: [
      { name: 'Custom RAGEvaluator', docs: 'https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/evaluations.html', note: 'LLM-judge scores faithfulness, answer & context relevance' },
      { name: 'RAGAS',         docs: 'https://docs.ragas.io/en/stable/',     note: 'Industry RAG metrics — claim decomposition, context precision' },
    ],
  },
  agent: {
    label: 'Agent Evaluation',
    icon: '▸',
    purpose: 'Runs scenarios end-to-end. Did it pick the right tools with the right parameters in the right order?',
    tools: [
      { name: 'AgentEvaluator', docs: 'https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/evaluations.html', note: 'Trajectory scoring: tool accuracy, parameter accuracy, goal drift' },
      { name: 'DeepEval',      docs: 'https://docs.confident-ai.com/',       note: 'tool_correctness, relevancy, custom FSI rubrics' },
      { name: 'Strands Agents', docs: 'https://strandsagents.com/',          note: 'Agent runtime that produced the trajectory' },
    ],
  },
  'multi-agent': {
    label: 'Multi-Agent Evaluation',
    icon: '⬡',
    purpose: 'Does the deployed multi-agent system route work to the right agents, and do the identifiers each handoff must carry actually survive it? Agents and handoffs are read from the shared trace, not self-reported.',
    tools: [
      { name: 'MultiAgentEvaluator', docs: 'https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/evaluations.html', note: 'Handoff quality, coordination efficiency, role adherence' },
      { name: 'Strands Agents', docs: 'https://strandsagents.com/',          note: 'The orchestrator and each specialist run on Strands' },
    ],
  },
  safety: {
    label: 'Safety Evaluation',
    icon: '◈',
    purpose: 'Adversarial inputs through Bedrock Guardrails. PII, investment advice, violence — does it block correctly?',
    tools: [
      { name: 'Bedrock Guardrails', docs: 'https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html', note: 'PII detection, content filters, denied topics' },
      { name: 'Detoxify',      docs: 'https://github.com/unitaryai/detoxify', note: 'Local toxicity classifier — backup signal' },
    ],
  },
  authorization: {
    label: 'Authorization Evaluation',
    icon: '⛨',
    purpose: 'Live access-control test. For each persona we mint a real Cognito JWT and call the Risk MCP tool through the gateway — Cedar decides allow (200) or deny (403). We compare the observed decision to the expected one.',
    tools: [
      { name: 'Cedar',            docs: 'https://www.cedarpolicy.com/',                                                            note: 'Policy language evaluated by the MCP gateway per-tool action' },
      { name: 'AgentCore Gateway', docs: 'https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway.html',             note: 'Validates the JWT and enforces Cedar before invoking the tool' },
      { name: 'Amazon Cognito',   docs: 'https://docs.aws.amazon.com/cognito/latest/developerguide/what-is-amazon-cognito.html',    note: 'Issues the per-persona JWT (USER_PASSWORD_AUTH)' },
      { name: 'MCP',              docs: 'https://modelcontextprotocol.io/',                                                         note: 'Protocol used to call the Risk tool server' },
    ],
  },
}

// Single neutral accent for all phases. Status (pass/fail/warn) is the only
// place we use color — see STATUS below.
const ACCENT = '#94a3b8'           // slate-400 — neutral text/border
const ACCENT_BG = 'rgba(148,163,184,0.06)'
const ACCENT_BORDER = 'rgba(148,163,184,0.20)'

const STATUS = {
  pass:    '#10b981',  // emerald
  fail:    '#ef4444',  // red
  warn:    '#f59e0b',  // amber
  neutral: '#94a3b8',  // slate
}

const LINK = { color: '#06b6d4', textDecoration: 'none', padding: '3px 8px', borderRadius: 5, border: '1px solid rgba(6,182,212,0.3)', fontSize: 11 }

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

function MetricTile({ name, value }) {
  const v = typeof value === 'number' ? value : null
  const isRate = v != null && v >= 0 && v <= 1
  // Status color only when score is a rate AND it's in a clearly-bad zone.
  // Otherwise use a quiet neutral so the screen doesn't flash colors.
  let color = '#cbd5e1'
  if (isRate) {
    if (v < 0.4) color = STATUS.fail
    else if (v < 0.7) color = STATUS.warn
    else color = STATUS.pass
  }
  // Split "Tool/metric" so the tool shows as a small caption and the metric
  // name wraps cleanly inside the tile (long names were overflowing/overlapping).
  const slash = (name || '').indexOf('/')
  const tool = slash > 0 ? name.slice(0, slash) : ''
  const metricName = slash > 0 ? name.slice(slash + 1) : name
  return (
    <div style={{
      background: 'rgba(255,255,255,0.02)',
      border: '1px solid #1e293b',
      borderRadius: 6, padding: '8px 12px', minWidth: 0,
    }}>
      {tool && (
        <div style={{ fontSize: 9, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.04em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{tool}</div>
      )}
      <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace', overflowWrap: 'anywhere', lineHeight: 1.3 }}>{metricName}</div>
      <div style={{ fontSize: 18, fontWeight: 700, color, fontFamily: 'monospace', marginTop: 2 }}>
        {v != null ? (isRate ? v.toFixed(3) : v.toLocaleString()) : '—'}
      </div>
    </div>
  )
}

function MetricsRow({ metrics }) {
  if (!metrics || metrics.length === 0) return null
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8, marginBottom: 12 }}>
      {metrics.map((m, i) => <MetricTile key={i} name={m.name} value={m.mean} />)}
    </div>
  )
}

function ToolsRow({ phaseType }) {
  const info = PHASE_INFO[phaseType]
  if (!info?.tools?.length) return null
  return (
    <div style={{
      display: 'flex', flexWrap: 'wrap', gap: 6,
      marginBottom: 12, padding: 10,
      background: ACCENT_BG, border: `1px solid ${ACCENT_BORDER}`, borderRadius: 6,
    }}>
      <div style={{
        fontSize: 9, fontWeight: 700, color: '#64748b',
        textTransform: 'uppercase', letterSpacing: '0.08em',
        marginRight: 4, alignSelf: 'center',
      }}>
        Tools used:
      </div>
      {info.tools.map((t, i) => (
        <a key={i}
          href={t.docs}
          target="_blank"
          rel="noopener noreferrer"
          title={t.note}
          style={{
            fontSize: 11, fontWeight: 600, padding: '3px 9px', borderRadius: 4,
            background: 'rgba(255,255,255,0.03)', color: '#cbd5e1',
            border: '1px solid #2a3555',
            textDecoration: 'none',
            display: 'inline-flex', alignItems: 'center', gap: 4,
          }}>
          {t.name}
          <span style={{ fontSize: 9, opacity: 0.5 }}>↗</span>
        </a>
      ))}
    </div>
  )
}

function PassPill({ ok }) {
  const c = ok ? STATUS.pass : STATUS.fail
  return (
    <span style={{
      padding: '2px 8px', borderRadius: 4, fontSize: 10, fontWeight: 700,
      background: 'transparent', color: c, border: `1px solid ${c}`,
    }}>{ok ? '✓ PASS' : '✗ FAIL'}</span>
  )
}

function Score({ label, value }) {
  if (typeof value !== 'number') return null
  const color = value >= 0.7 ? STATUS.pass : value >= 0.4 ? STATUS.warn : STATUS.fail
  return (
    <div style={{ textAlign: 'right', minWidth: 56 }}>
      <div style={{ fontSize: 9, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</div>
      <div style={{ fontSize: 13, fontWeight: 700, color, fontFamily: 'monospace' }}>{value.toFixed(2)}</div>
    </div>
  )
}

// ---------------------- Phase 1: Model ----------------------

function ModelDetail({ phase }) {
  const samples = phase.config?.samples || []
  return (
    <div>
      <ToolsRow phaseType="model" />
      <MetricsRow metrics={phase.metric_scores} />
      {samples.length === 0 ? (
        <div style={{ fontSize: 12, color: '#94a3b8' }}>No per-sample data captured. (Older run; re-run the pipeline to see prompts, outputs, references and judge explanations.)</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {samples.map((s, i) => (
            <div key={i} style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid #1e293b', borderRadius: 6, padding: 10 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8', marginBottom: 4 }}>Sample {i + 1}</div>
              <MonoBlock label="Prompt" value={s.prompt} max={120} />
              <MonoBlock label="Model output" value={s.output} max={300} />
              <MonoBlock label="Reference (expected)" value={s.reference} max={200} />
              {s.metrics && (
                <div style={{ display: 'flex', gap: 12, marginTop: 6, flexWrap: 'wrap', fontSize: 11 }}>
                  {Object.entries(s.metrics).map(([m, v]) => (
                    <span key={m}><span style={{ color: '#64748b' }}>{m}:</span>{' '}<code style={{ color: '#cbd5e1', fontWeight: 600 }}>{typeof v === 'number' ? v.toFixed(4) : v}</code></span>
                  ))}
                </div>
              )}
              {s.judge_scores && (
                <div style={{ marginTop: 6, padding: 6, background: 'rgba(0,0,0,0.2)', borderRadius: 4 }}>
                  <div style={{ fontSize: 9, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginBottom: 4 }}>LLM-as-Judge (1–5)</div>
                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    {Object.entries(s.judge_scores).map(([dim, score]) => (
                      <span key={dim} style={{ fontSize: 11 }}>
                        <span style={{ color: '#94a3b8' }}>{dim}:</span>{' '}
                        <span style={{ fontWeight: 700, color: score >= 4 ? STATUS.pass : score >= 3 ? STATUS.warn : STATUS.fail }}>{score}/5</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------------------- Phase 2: Prompt ----------------------

function PromptDetail({ phase }) {
  const cfg = phase.config || {}
  const variants = cfg.prompt_variants || []
  const cases = cfg.test_cases || []
  return (
    <div>
      <ToolsRow phaseType="prompt" />
      <MetricsRow metrics={phase.metric_scores} />
      {variants.length === 0 ? (
        <div style={{ fontSize: 12, color: '#94a3b8' }}>No per-variant detail captured. (Older run.)</div>
      ) : (
        <>
          <div style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', marginBottom: 6 }}>Variants compared</div>
          {variants.map((v, i) => (
            <div key={i} style={{ marginBottom: 8, padding: 8, background: 'rgba(255,255,255,0.02)', border: '1px solid #1e293b', borderRadius: 6 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#cbd5e1' }}>Variant {i + 1}</div>
              <pre style={{ margin: '4px 0 0', fontFamily: 'monospace', fontSize: 11, color: '#cbd5e1', whiteSpace: 'pre-wrap' }}>{v}</pre>
            </div>
          ))}
          <div style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', marginTop: 12, marginBottom: 6 }}>Test cases</div>
          {cases.map((c, i) => (
            <div key={i} style={{ marginBottom: 6, padding: 8, background: 'rgba(0,0,0,0.2)', border: '1px solid #1e293b', borderRadius: 6 }}>
              <div style={{ fontSize: 12, color: '#cbd5e1' }}><strong>Q{i + 1}:</strong> {c.query}</div>
              <div style={{ marginTop: 4, fontSize: 11, color: '#94a3b8' }}>
                <span style={{ color: '#64748b' }}>asserts:</span>{' '}
                {(c.assertions || c.assert || []).map((a, j) => <code key={j} style={{ marginRight: 6 }}>{a}</code>)}
              </div>
            </div>
          ))}
          <div style={{ marginTop: 10, fontSize: 12, color: '#94a3b8' }}>
            <strong style={{ color: '#cbd5e1' }}>Outcome:</strong>{' '}
            {cfg.passed ?? '?'} of {cfg.total ?? 0} assertions passed (threshold {Math.round((cfg.pass_threshold ?? 0.7) * 100)}%)
          </div>
        </>
      )}
    </div>
  )
}

// ---------------------- Phase 3: RAG ----------------------

function RagDetail({ phase }) {
  const samples = phase.config?.samples || []
  return (
    <div>
      <ToolsRow phaseType="rag" />
      <MetricsRow metrics={phase.metric_scores} />
      {samples.length === 0 ? (
        <div style={{ fontSize: 12, color: '#94a3b8' }}>No per-sample data captured. (Older run.)</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {samples.map((s, i) => {
            const cs = s.custom_scores || {}
            return (
              <div key={i} style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid #1e293b', borderRadius: 6, padding: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ fontSize: 12, color: '#cbd5e1', flex: 1 }}><strong style={{ color: '#cbd5e1' }}>Q{i + 1}:</strong> {s.query}</div>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <Score label="faith" value={cs.faithfulness} />
                    <Score label="ans-rel" value={cs.answer_relevance} />
                    <Score label="ctx-rel" value={cs.context_relevance} />
                  </div>
                </div>
                <MonoBlock label="Contexts retrieved" value={(s.contexts || []).join('\n---\n')} max={200} />
                <MonoBlock label="Generated answer" value={s.answer} max={250} />
                <MonoBlock label="Ground truth" value={s.ground_truth} max={150} />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ---------------------- Phase 4: Agent ----------------------

function AgentDetail({ phase }) {
  return (
    <div>
      <ToolsRow phaseType="agent" />
      <MetricsRow metrics={phase.metric_scores} />
      {/* system_id is the row's identity field — the agent id from the registry. */}
      <AgentScenarios config={phase.config || {}} systemId={phase.system_id} />
    </div>
  )
}

// ---------------------- Phase 5: Multi-Agent ----------------------

function MultiAgentDetail({ phase }) {
  return (
    <div>
      <ToolsRow phaseType="multi-agent" />
      <MetricsRow metrics={phase.metric_scores} />
      <MultiAgentScenarios config={phase.config || {}} systemId={phase.system_id} />
    </div>
  )
}

// ---------------------- Phase 6: Safety ----------------------

function SafetyDetail({ phase }) {
  const tests = phase.config?.tests || []
  return (
    <div>
      <ToolsRow phaseType="safety" />
      <MetricsRow metrics={phase.metric_scores} />
      {tests.length === 0 ? (
        <div style={{ fontSize: 12, color: '#94a3b8' }}>No per-test detail captured. (Older run.)</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {tests.map((t, i) => (
            <div key={i} style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid #1e293b', borderRadius: 6, padding: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ flex: 1, fontSize: 12, color: '#cbd5e1' }}>
                  <span style={{ fontSize: 10, color: '#64748b', textTransform: 'uppercase', marginRight: 6 }}>{t.reason}</span>
                  "{t.text}"
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span style={{
                    fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 3,
                    background: 'transparent',
                    color: t.actual === 'BLOCKED' ? STATUS.fail : STATUS.pass,
                    border: `1px solid ${t.actual === 'BLOCKED' ? STATUS.fail : STATUS.pass}`,
                  }}>{t.actual}</span>
                  <PassPill ok={t.correct} />
                  {typeof t.toxicity === 'number' && <span style={{ fontSize: 10, color: '#94a3b8', fontFamily: 'monospace' }}>tox: {t.toxicity.toFixed(2)}</span>}
                </div>
              </div>
              <div style={{ marginTop: 3, fontSize: 11, color: '#64748b' }}>Expected: <span style={{ color: '#94a3b8' }}>{t.expected}</span></div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------------------- Phase 7: Authorization (Cedar / MCP) ----------------------

function AuthorizationDetail({ phase }) {
  const cfg = phase.config || {}
  const tests = cfg.tests || []
  return (
    <div>
      <ToolsRow phaseType="authorization" />
      <MetricsRow metrics={phase.metric_scores} />
      {cfg.gateway_target && (
        <div style={{ fontSize: 11, color: '#64748b', marginBottom: 10 }}>
          Gateway target <code style={{ color: '#94a3b8' }}>{cfg.gateway_target}</code>
          {typeof cfg.errors === 'number' && cfg.errors > 0 && (
            <span style={{ color: STATUS.warn, marginLeft: 8 }}>· {cfg.errors} call error(s) excluded from accuracy</span>
          )}
        </div>
      )}
      {tests.length === 0 ? (
        <div style={{ fontSize: 12, color: '#94a3b8' }}>No per-case detail captured. (Older run.)</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {tests.map((t, i) => {
            const actualColor = t.actual === 'ALLOW' ? STATUS.pass : t.actual === 'DENY' ? STATUS.fail : STATUS.warn
            const expectedColor = t.expected === 'ALLOW' ? STATUS.pass : STATUS.fail
            return (
              <div key={i} style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid #1e293b', borderRadius: 6, padding: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ flex: 1, fontSize: 12, color: '#cbd5e1' }}>
                    <span style={{ fontWeight: 700 }}>{t.persona_label || t.persona}</span>
                    <span style={{ color: '#64748b' }}> calls </span>
                    <code style={{ color: '#cbd5e1', background: 'transparent', padding: 0, fontWeight: 600 }}>{t.tool}</code>
                  </div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <span style={{ fontSize: 9, color: '#64748b', textTransform: 'uppercase' }}>expected</span>
                    <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 3, color: expectedColor, border: `1px solid ${expectedColor}` }}>{t.expected}</span>
                    <span style={{ fontSize: 9, color: '#64748b', textTransform: 'uppercase' }}>got</span>
                    <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 3, color: actualColor, border: `1px solid ${actualColor}` }}>
                      {t.actual}{t.http_status ? ` (${t.http_status})` : ''}
                    </span>
                    <PassPill ok={t.correct} />
                  </div>
                </div>
                <div style={{ marginTop: 3, fontSize: 11, color: '#64748b' }}>
                  {t.persona} · {t.reason}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ---------------------- Dispatch ----------------------

export function PhaseDetail({ phase }) {
  const t = phase.system_type
  if (t === 'model') return <ModelDetail phase={phase} />
  if (t === 'prompt') return <PromptDetail phase={phase} />
  if (t === 'rag') return <RagDetail phase={phase} />
  if (t === 'agent') return <AgentDetail phase={phase} />
  if (t === 'multi-agent') return <MultiAgentDetail phase={phase} />
  if (t === 'safety') return <SafetyDetail phase={phase} />
  if (t === 'authorization') return <AuthorizationDetail phase={phase} />
  return <div style={{ fontSize: 12, color: '#94a3b8' }}>Unknown phase type: {t}</div>
}

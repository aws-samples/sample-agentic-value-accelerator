// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * Phase 5 per-scenario detail: ground truth beside what was observed.
 *
 * Shared by RunDetail and PhaseDetail deliberately. Those two used to carry
 * separate copies of this panel, they drifted, and both ended up reading a config
 * key the runner had stopped writing — so every telemetry run rendered "No
 * multi-agent detail captured." One component, two call sites.
 *
 * The layout answers three questions in this order, because a score is
 * uninterpretable without them: what was REQUIRED, what actually HAPPENED, and
 * therefore what the VERDICT is. Every required item is marked matched or missing
 * rather than left for the reader to diff two comma-separated lists by eye.
 */

import { AgentIdentity } from './AgentScenarios'

const OK = '#22c55e'
const BAD = '#ef4444'
const MUTED = '#64748b'
const DIM = '#94a3b8'
const TEXT = '#cbd5e1'
const ACCENT = '#a855f7'

// Mirrors the runner's gate in main.py. Kept visible in the UI rather than
// implied, so a reader can see WHY a scenario failed instead of inferring it.
const GATE = { handoff_quality: 0.5, end_to_end_success: 0.5 }

const LABEL = {
  fontSize: 9, fontWeight: 700, color: MUTED,
  textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6,
}

// `context_passed` values changed shape: runs before handoff_values recorded a bare
// `true`, runs after record HOW the field matched ('value' | 'name'). Reading only
// the newer shape rendered a legacy carried field as a tick captioned "did not
// cross", which is the one thing a verdict panel must never do.
function carriedNote(how) {
  if (how === 'value') return 'matched by value'
  if (how === 'name') return 'matched by field name only'
  if (how) return 'carried (match type not recorded for this run)'
  return 'did not cross'
}

function Row({ ok, children, note }) {
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'baseline', fontSize: 12, lineHeight: 1.7 }}>
      <span style={{ color: ok ? OK : BAD, fontWeight: 700, width: 10, flexShrink: 0 }}>
        {ok ? '\u2713' : '\u2717'}
      </span>
      <span style={{ color: ok ? TEXT : BAD, fontFamily: 'monospace' }}>{children}</span>
      {note && <span style={{ color: MUTED, fontSize: 11 }}>{note}</span>}
    </div>
  )
}

function Panel({ title, tint, children }) {
  return (
    <div style={{
      flex: '1 1 300px', minWidth: 260, padding: '10px 12px',
      background: tint, border: '1px solid #1e293b', borderRadius: 6,
    }}>
      <div style={LABEL}>{title}</div>
      {children}
    </div>
  )
}

function ScenarioCard({ sc, index, total }) {
  const roles = sc.agent_roles || {}
  const trajectories = sc.agent_trajectories || {}
  const idle = sc.agents_without_tool_calls || []
  const scores = sc.scores || {}

  // Expected agents are the VALUES of expected_delegation; its keys are free-form
  // work labels. Deduped because two labels routinely map to the same agent, which
  // rendered as "fixed_income, fixed_income".
  const expectedAgents = [...new Set(Object.values(sc.expected_delegation || {}).filter(Boolean))]
  const observedAgents = sc.agents_observed || Object.keys(trajectories)
  const delegatedTo = [...new Set((sc.handoffs || []).map(h => h.to_agent).filter(Boolean))]

  // Which agent called which tool, so a missing tool can be attributed.
  const calledBy = {}
  Object.entries(trajectories).forEach(([agent, t]) => {
    ;(t.observed_tools || []).forEach(tool => {
      if (!calledBy[tool]) calledBy[tool] = []
      calledBy[tool].push(agent)
    })
  })
  const expectedTools = sc.expected_tools || []
  const observedTools = Object.keys(calledBy)
  const extraTools = observedTools.filter(t => !expectedTools.includes(t))

  const handoffFields = sc.handoff_fields || []
  const handoffValues = sc.handoff_values || {}
  // A field counts as carried if ANY observed handoff carried it.
  const carried = {}
  ;(sc.handoffs || []).forEach(h => {
    Object.entries(h.context_passed || {}).forEach(([f, how]) => { carried[f] = how })
  })

  const failedGates = Object.entries(GATE)
    .filter(([m, min]) => (scores[m] ?? 0) < min)
    .map(([m, min]) => `${m} ${Number(scores[m] ?? 0).toFixed(2)} < ${min}`)
  const passed = failedGates.length === 0

  return (
    <div style={{
      marginBottom: 16, paddingBottom: 14,
      borderBottom: index < total - 1 ? '1px solid #1e293b' : 'none',
    }}>
      {/* Task + verdict */}
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', marginBottom: 10 }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: ACCENT, flexShrink: 0 }}>
          [{index + 1}/{total}]
        </span>
        <span style={{ fontSize: 13, color: TEXT, flex: 1 }}>{sc.task}</span>
        <span style={{
          flexShrink: 0, fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 4,
          color: passed ? OK : BAD,
          background: passed ? 'rgba(34,197,94,0.10)' : 'rgba(239,68,68,0.10)',
          border: `1px solid ${passed ? 'rgba(34,197,94,0.4)' : 'rgba(239,68,68,0.4)'}`,
        }}>{passed ? 'PASS' : 'FAIL'}</span>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <Panel title="Ground truth — what the scenario requires" tint="rgba(168,85,247,0.04)">
          <div style={{ fontSize: 11, color: DIM, marginBottom: 4 }}>Delegate to</div>
          {expectedAgents.length
            ? expectedAgents.map(a => (
                <div key={a} style={{ fontSize: 12, fontFamily: 'monospace', color: TEXT, lineHeight: 1.7 }}>
                  {a}{roles[a] ? <span style={{ color: MUTED, fontFamily: 'inherit' }}> — {roles[a]}</span> : null}
                </div>
              ))
            : <div style={{ fontSize: 12, color: MUTED }}>not declared</div>}

          <div style={{ fontSize: 11, color: DIM, margin: '10px 0 4px' }}>Tools required</div>
          {expectedTools.length
            ? expectedTools.map(t => (
                <div key={t} style={{ fontSize: 12, fontFamily: 'monospace', color: TEXT, lineHeight: 1.7 }}>{t}</div>
              ))
            : <div style={{ fontSize: 12, color: MUTED }}>not declared — tool use is not scored</div>}

          <div style={{ fontSize: 11, color: DIM, margin: '10px 0 4px' }}>Handoff must carry</div>
          {handoffFields.length
            ? handoffFields.map(f => (
                <div key={f} style={{ fontSize: 12, fontFamily: 'monospace', color: TEXT, lineHeight: 1.7 }}>
                  {f}
                  {handoffValues[f] ? <span style={{ color: MUTED }}> = {String(handoffValues[f])}</span> : null}
                </div>
              ))
            : <div style={{ fontSize: 12, color: MUTED }}>not declared</div>}
        </Panel>

        <Panel title="Observed — what actually happened" tint="rgba(255,255,255,0.02)">
          <div style={{ fontSize: 11, color: DIM, marginBottom: 4 }}>Agents that ran</div>
          {observedAgents.length
            ? observedAgents.map(a => {
                const isIdle = idle.includes(a)
                const tools = (trajectories[a] || {}).observed_tools || []
                return (
                  <Row key={a} ok={!isIdle}
                       note={isIdle ? 'delegated to, but called no tools' : `${tools.length} tool call(s)`}>
                    {a}
                  </Row>
                )
              })
            : <div style={{ fontSize: 12, color: BAD }}>none</div>}
          {delegatedTo.length > 0 && (
            <div style={{ fontSize: 11, color: MUTED, marginTop: 4 }}>
              delegated to: {delegatedTo.join(', ')}
            </div>
          )}

          <div style={{ fontSize: 11, color: DIM, margin: '10px 0 4px' }}>Tool calls</div>
          {expectedTools.map(t => (
            <Row key={t} ok={!!calledBy[t]}
                 note={calledBy[t] ? `by ${calledBy[t].join(', ')}` : 'never called'}>
              {t}
            </Row>
          ))}
          {extraTools.map(t => (
            <div key={t} style={{ fontSize: 12, color: MUTED, fontFamily: 'monospace', lineHeight: 1.7, paddingLeft: 16 }}>
              {t}{expectedTools.length > 0 && <span style={{ fontFamily: 'inherit' }}> (not required)</span>}
            </div>
          ))}
          {expectedTools.length === 0 && observedTools.length === 0 && (
            <div style={{ fontSize: 12, color: MUTED }}>no tool calls observed</div>
          )}

          <div style={{ fontSize: 11, color: DIM, margin: '10px 0 4px' }}>Handoff context</div>
          {handoffFields.length === 0 && <div style={{ fontSize: 12, color: MUTED }}>nothing required</div>}
          {handoffFields.map(f => (
            <Row key={f} ok={!!carried[f]} note={carriedNote(carried[f])}>{f}</Row>
          ))}
        </Panel>
      </div>

      {/* Handoff edges */}
      {(sc.handoffs || []).length === 0 ? (
        <div style={{ marginTop: 8, fontSize: 12, color: BAD }}>
          No handoff observed between agents.
        </div>
      ) : (
        <div style={{ marginTop: 8, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {sc.handoffs.map((h, k) => (
            <span key={k} style={{
              fontSize: 11, color: DIM, fontFamily: 'monospace',
              padding: '3px 8px', background: 'rgba(168,85,247,0.06)',
              border: '1px solid rgba(168,85,247,0.25)', borderRadius: 4,
            }}>
              {h.from_agent} &rarr; {h.to_agent}
              {h.latency_ms ? ` · ${Math.round(h.latency_ms)}ms` : ''}
            </span>
          ))}
        </div>
      )}

      {/* Scores + why */}
      <div style={{ marginTop: 10, display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11 }}>
        {Object.entries(scores).map(([k, v]) => {
          const gated = k in GATE
          const bad = gated && (v ?? 0) < GATE[k]
          return (
            <span key={k} style={{ color: bad ? BAD : DIM }}>
              {k.replace(/_/g, ' ')}{' '}
              <strong style={{ color: bad ? BAD : TEXT }}>{Number(v ?? 0).toFixed(2)}</strong>
              {gated && <span style={{ color: MUTED }}> (gate {GATE[k]})</span>}
            </span>
          )
        })}
      </div>
      <div style={{ marginTop: 6, fontSize: 11, color: passed ? MUTED : BAD }}>
        {passed
          ? 'Passed: every gated metric is at or above its threshold.'
          : `Failed: ${failedGates.join('; ')}`}
      </div>
    </div>
  )
}

/**
 * Render Phase 5 detail from a results-row config.
 *
 * Accepts either shape: `per_scenario` (every scenario scored) or the flat
 * top-level keys the runner also writes for the first scored scenario.
 */
export default function MultiAgentScenarios({ config, systemId }) {
  const scenarios = config.per_scenario && config.per_scenario.length
    ? config.per_scenario
    : (config.agent_trajectories ? [{
        task: config.task,
        expected_delegation: config.expected_delegation,
        expected_tools: config.expected_tools,
        handoff_fields: config.handoff_fields,
        handoff_values: config.handoff_values,
        agent_roles: config.agent_roles,
        agents_observed: config.agents_observed,
        agents_without_tool_calls: config.agents_without_tool_calls,
        agent_trajectories: config.agent_trajectories,
        handoffs: config.handoffs,
        scores: null,
      }] : [])

  if (scenarios.length === 0) {
    const legacy = config.multi_agent
    return (
      <div style={{ fontSize: 12, color: DIM }}>
        {legacy
          ? `In-process role split: ${(legacy.agents || []).map(a => a.role).join(' \u2192 ')}. `
            + 'This run used the local fallback, not the deployed multi-agent system.'
          : 'This run recorded no per-agent detail.'}
      </div>
    )
  }

  const scored = scenarios.filter(s => s.scores)
  const legacyGroundTruth = scenarios.every(
    s => !(s.expected_delegation && Object.keys(s.expected_delegation).length)
      && !(s.expected_tools && s.expected_tools.length)
  )
  const passedCount = scored.filter(s =>
    Object.entries(GATE).every(([m, min]) => (s.scores[m] ?? 0) >= min)
  ).length

  return (
    <div>
      {/* Same identity header as phase 4, shared rather than reimplemented —
          these two panels have drifted apart once already. */}
      <AgentIdentity config={config} systemId={systemId} />
      {scored.length > 0 && (
        <div style={{ fontSize: 12, color: DIM, marginBottom: 12 }}>
          <strong style={{ color: passedCount === scored.length ? OK : BAD }}>
            {passedCount}/{scored.length} scenarios passed
          </strong>
          <span style={{ color: MUTED }}>
            {'  '}· the phase passes only if every scenario in the dataset passes
          </span>
        </div>
      )}
      {legacyGroundTruth && (
        <div style={{
          marginBottom: 12, padding: '8px 10px', fontSize: 11, color: DIM,
          background: 'rgba(148,163,184,0.06)', border: '1px solid #1e293b', borderRadius: 6,
        }}>
          This run recorded no <code>expected_delegation</code> or <code>expected_tools</code>, so
          delegation and tool use were not scored for it. Runs after those were added to
          the dataset score all of its scenarios; this row predates that.
        </div>
      )}
      {scenarios.map((sc, i) => (
        <ScenarioCard key={i} sc={sc} index={i} total={scenarios.length} />
      ))}
    </div>
  )
}

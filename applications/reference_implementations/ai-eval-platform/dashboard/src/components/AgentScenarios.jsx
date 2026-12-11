// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState } from 'react'

/**
 * Phase 4 per-scenario detail: ground truth beside what was observed.
 *
 * Deliberately the same shape as MultiAgentScenarios. The previous view was a
 * tab strip of step timelines, which showed one scenario at a time and never
 * showed what the scenario REQUIRED — so a reader could see that the agent
 * called `lookup_trade` but not whether that was the right tool, nor why the
 * phase failed. On the telemetry path the step boxes are mostly empty too:
 * spans carry the tool NAME but not its arguments or result.
 *
 * Three questions in order, because a score is uninterpretable without them:
 * what was REQUIRED, what actually HAPPENED, and therefore what the VERDICT is.
 */

const OK = '#22c55e'
const BAD = '#ef4444'
const WARN = '#f59e0b'
const MUTED = '#64748b'
const DIM = '#94a3b8'
const TEXT = '#cbd5e1'
const ACCENT = '#06b6d4'

const LABEL = {
  fontSize: 9, fontWeight: 700, color: MUTED,
  textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6,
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

/**
 * The rule the runner actually applies, restated for the reader:
 *   success = bool(observed_tools) and not missing_tools
 * Kept in one place so the reason shown matches the verdict shown.
 */
function failureReasons(t) {
  const expected = t.expected_tools || []
  const observed = t.observed_tools || []
  const missing = t.missing_tools || expected.filter(x => !observed.includes(x))
  const reasons = []
  if (observed.length === 0) {
    reasons.push('the agent called no tools at all — it answered without using them')
  }
  if (missing.length > 0) {
    reasons.push(`did not call required tool${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`)
  }
  return reasons
}

function StepTimeline({ steps }) {
  return (
    <div style={{ position: 'relative', paddingLeft: 22, marginTop: 8 }}>
      {steps.map((s, i) => {
        const isErr = !!s.error
        const isFinal = s.action === 'final_response'
        return (
          <div key={i} style={{ position: 'relative', marginBottom: 5 }}>
            {i < steps.length - 1 && (
              <div style={{ position: 'absolute', left: -15, top: 16, bottom: -5, width: 2, background: '#1e293b' }} />
            )}
            <div style={{
              position: 'absolute', left: -21, top: 4, width: 11, height: 11, borderRadius: '50%',
              background: 'rgba(255,255,255,0.04)',
              border: `2px solid ${isErr ? BAD : isFinal ? MUTED : '#475569'}`,
            }} />
            <div style={{
              background: 'rgba(255,255,255,0.02)', border: '1px solid #1e293b',
              borderRadius: 5, padding: '5px 8px',
            }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <span style={{ fontSize: 9, fontWeight: 700, color: MUTED }}>
                  {s.step_number || i + 1}
                </span>
                <code style={{ fontSize: 12, fontWeight: 700, color: isFinal ? DIM : TEXT, background: 'transparent', padding: 0 }}>
                  {s.action}
                </code>
                {s.latency_ms ? (
                  <span style={{ fontSize: 10, color: MUTED, fontFamily: 'monospace' }}>
                    {Math.round(s.latency_ms)}ms
                  </span>
                ) : null}
              </div>
              {s.parameters && Object.keys(s.parameters).length > 0 && (
                <div style={{ marginTop: 3, fontSize: 11, color: DIM, fontFamily: 'monospace' }}>
                  args: {JSON.stringify(s.parameters).slice(0, 160)}
                </div>
              )}
              {s.error && (
                <div style={{ marginTop: 3, fontSize: 11, color: BAD }}>&#9888; {s.error}</div>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function ScenarioCard({ t, index, total }) {
  const [showSteps, setShowSteps] = useState(false)

  const expectedTools = t.expected_tools || []
  const observedTools = t.observed_tools || []
  const extraTools = observedTools.filter(x => !expectedTools.includes(x))
  const reasons = failureReasons(t)
  // Mirrors the runner: pass turns on tool use only. The answer check is shown
  // but does not decide the verdict, so the two are never conflated.
  const passed = reasons.length === 0
  const steps = t.steps || []

  // matched === null means the dataset declared no expected answer for this
  // scenario, which must not render as a wrong answer.
  const answerExpected = t.expected_result_contains || ''
  const answerGiven = t.answer_text || ''
  const answerMatch = t.answer_match

  return (
    <div style={{
      marginBottom: 16, paddingBottom: 14,
      borderBottom: index < total - 1 ? '1px solid #1e293b' : 'none',
    }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', marginBottom: 10 }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: ACCENT, flexShrink: 0 }}>
          [{index + 1}/{total}]
        </span>
        <span style={{ fontSize: 13, color: TEXT, flex: 1 }}>
          {t.task}
          {t.category ? <span style={{ color: MUTED, fontSize: 11 }}> · {t.category}</span> : null}
        </span>
        <span style={{
          flexShrink: 0, fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 4,
          color: passed ? OK : BAD,
          background: passed ? 'rgba(34,197,94,0.10)' : 'rgba(239,68,68,0.10)',
          border: `1px solid ${passed ? 'rgba(34,197,94,0.4)' : 'rgba(239,68,68,0.4)'}`,
        }}>{passed ? 'PASS' : 'FAIL'}</span>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <Panel title="Ground truth — what the scenario requires" tint="rgba(6,182,212,0.04)">
          <div style={{ fontSize: 11, color: DIM, marginBottom: 4 }}>Tools required</div>
          {expectedTools.length
            ? expectedTools.map(x => (
                <div key={x} style={{ fontSize: 12, fontFamily: 'monospace', color: TEXT, lineHeight: 1.7 }}>{x}</div>
              ))
            : <div style={{ fontSize: 12, color: MUTED }}>not declared — tool use is not scored</div>}

          <div style={{ fontSize: 11, color: DIM, margin: '10px 0 4px' }}>Answer must contain</div>
          {answerExpected
            ? <div style={{ fontSize: 12, fontFamily: 'monospace', color: TEXT }}>{answerExpected}</div>
            : <div style={{ fontSize: 12, color: MUTED }}>not declared for this run</div>}
        </Panel>

        <Panel title="Observed — what actually happened" tint="rgba(255,255,255,0.02)">
          <div style={{ fontSize: 11, color: DIM, marginBottom: 4 }}>Tool calls</div>
          {expectedTools.map(x => (
            <Row key={x} ok={observedTools.includes(x)}
                 note={observedTools.includes(x) ? undefined : 'never called'}>
              {x}
            </Row>
          ))}
          {extraTools.map(x => (
            <div key={x} style={{ fontSize: 12, color: MUTED, fontFamily: 'monospace', lineHeight: 1.7, paddingLeft: 16 }}>
              {x}{expectedTools.length > 0 && <span style={{ fontFamily: 'inherit' }}> (not required)</span>}
            </div>
          ))}
          {expectedTools.length === 0 && observedTools.length === 0 && (
            <div style={{ fontSize: 12, color: BAD }}>no tool calls observed</div>
          )}

          <div style={{ fontSize: 11, color: DIM, margin: '10px 0 4px' }}>Answer given</div>
          {answerGiven
            ? (
              <>
                {answerMatch !== null && answerMatch !== undefined && (
                  <Row ok={answerMatch}
                       note={answerMatch ? 'contains the expected text' : 'expected text not present'}>
                    {answerExpected}
                  </Row>
                )}
                <div style={{
                  marginTop: 4, fontSize: 12, color: TEXT, lineHeight: 1.6,
                  maxHeight: 132, overflowY: 'auto',
                  padding: '6px 8px', background: 'rgba(0,0,0,0.25)',
                  border: '1px solid #1e293b', borderRadius: 4, whiteSpace: 'pre-wrap',
                }}>{answerGiven}</div>
              </>
            )
            : <div style={{ fontSize: 12, color: MUTED }}>not recorded for this run</div>}
        </Panel>
      </div>

      {/* Verdict + why */}
      <div style={{ marginTop: 10, fontSize: 11, color: passed ? MUTED : BAD }}>
        {passed
          ? 'Passed: the agent called every tool this scenario requires.'
          : `Failed: ${reasons.join('; ')}.`}
      </div>
      {answerMatch === false && (
        <div style={{ marginTop: 4, fontSize: 11, color: WARN }}>
          Answer did not contain {JSON.stringify(answerExpected)}. Reported, not gated — the
          verdict above is decided by tool use alone.
        </div>
      )}

      {/* Provenance + steps */}
      <div style={{ marginTop: 8, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 11, color: MUTED }}>
        {t.trajectory_source && <span>source: {t.trajectory_source}</span>}
        {t.span_mapping && <span>· {t.span_mapping}</span>}
        {steps.length > 0 && (
          <button onClick={() => setShowSteps(v => !v)} style={{
            padding: '2px 8px', fontSize: 10, background: 'transparent', color: DIM,
            border: '1px solid #2a3555', borderRadius: 4, cursor: 'pointer',
          }}>
            {showSteps ? 'Hide' : 'Show'} {steps.length} step{steps.length === 1 ? '' : 's'}
          </button>
        )}
      </div>
      {showSteps && <StepTimeline steps={steps} />}
    </div>
  )
}

/**
 * Which agent was actually evaluated, and how.
 *
 * The scenario cards showed the tools but never named the agent, so a reader
 * could not tell WHAT had been evaluated — and phases 4 and 5 can each be scored
 * two different ways, which changes how much the result is worth.
 */
export function AgentIdentity({ config, systemId }) {
  const mode = config.trajectory_mode
  const source = config.agent_source
  const unavailable = config.agent_tools_unavailable || []
  const resolved = config.agent_tools_resolved || []
  const arn = config.agent_arn
  const runtimeName = arn ? String(arn).split('/').pop() : null

  const Field = ({ label, children }) => (
    <div style={{ display: 'flex', gap: 6, fontSize: 11, lineHeight: 1.7 }}>
      <span style={{ color: MUTED, minWidth: 92 }}>{label}</span>
      <span style={{ color: TEXT, fontFamily: 'monospace', wordBreak: 'break-all' }}>{children}</span>
    </div>
  )

  return (
    <div style={{
      marginBottom: 12, padding: '10px 12px',
      background: 'rgba(6,182,212,0.03)', border: '1px solid #1e293b', borderRadius: 6,
    }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', marginBottom: 6 }}>
        <span style={LABEL}>Agent under test</span>
        <span style={{ fontSize: 13, fontWeight: 700, color: TEXT, fontFamily: 'monospace' }}>
          {systemId || config.agent_id || '(not recorded)'}
        </span>
        {source && (
          <span title={source === 'registry'
            ? 'Resolved from the agent-registry record, so the tools and prompt are the registered ones'
            : 'Fell back to the runner built-in definition rather than a registry record'}
            style={{
              fontSize: 9, fontWeight: 700, padding: '2px 6px', borderRadius: 3,
              color: source === 'registry' ? OK : WARN,
              background: source === 'registry' ? 'rgba(34,197,94,0.10)' : 'rgba(245,158,11,0.10)',
              border: `1px solid ${source === 'registry' ? 'rgba(34,197,94,0.35)' : 'rgba(245,158,11,0.35)'}`,
            }}>
            from {source}
          </span>
        )}
        {mode && (
          // Telemetry means the DEPLOYED agent's own trace was scored. in_process
          // means the runner rebuilt the agent locally, which is a weaker claim
          // about the thing you actually ship, so it never reads as the same.
          <span title={mode === 'telemetry'
            ? "Scored from the deployed agent's own trace — the agent that ran is the agent that is deployed"
            : 'Rebuilt in the runner process rather than invoking the deployed agent — a weaker claim'}
            style={{
              fontSize: 9, fontWeight: 700, padding: '2px 6px', borderRadius: 3,
              color: mode === 'telemetry' ? OK : WARN,
              background: mode === 'telemetry' ? 'rgba(34,197,94,0.10)' : 'rgba(245,158,11,0.10)',
              border: `1px solid ${mode === 'telemetry' ? 'rgba(34,197,94,0.35)' : 'rgba(245,158,11,0.35)'}`,
            }}>
            {mode === 'telemetry' ? 'from telemetry' : mode}
          </span>
        )}
      </div>

      {runtimeName && <Field label="runtime">{runtimeName}</Field>}
      {config.agent_prompt_source && <Field label="prompt">{config.agent_prompt_source}</Field>}
      {config.model_id && <Field label="model">{config.model_id}</Field>}
      {config.judge_model && <Field label="judge">{config.judge_model}</Field>}
      {resolved.length > 0 && (
        <Field label={`tools (${resolved.length})`}>{resolved.join(', ')}</Field>
      )}
      {/* A requested tool that could not be resolved means the agent evaluated is
          not the agent registered, which invalidates the comparison rather than
          just reducing coverage. */}
      {unavailable.length > 0 && (
        <div style={{
          marginTop: 6, padding: '6px 8px', fontSize: 11, color: BAD,
          background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.25)', borderRadius: 4,
        }}>
          {unavailable.length} registered tool(s) could not be resolved, so the agent evaluated is
          not the agent registered: <code>{unavailable.join(', ')}</code>
        </div>
      )}
    </div>
  )
}

export default function AgentScenarios({ config, systemId }) {
  const all = config.all_trajectories || (config.trajectory ? [config.trajectory] : [])
  if (all.length === 0) {
    return (
      <div>
        <AgentIdentity config={config} systemId={systemId} />
        <div style={{ fontSize: 12, color: DIM }}>
          No trajectory captured. (Older run; re-run the pipeline to see step-by-step tool use.)
        </div>
      </div>
    )
  }

  const passedCount = all.filter(t => failureReasons(t).length === 0).length
  const answerChecked = all.filter(t => t.answer_match === true || t.answer_match === false)
  const answerMatched = answerChecked.filter(t => t.answer_match)
  const noTrajectory = config.scenarios_without_trajectory || 0
  const total = config.scenarios_total || all.length

  return (
    <div>
      <AgentIdentity config={config} systemId={systemId} />
      <div style={{ fontSize: 12, color: DIM, marginBottom: 6 }}>
        <strong style={{ color: passedCount === all.length && !noTrajectory ? OK : BAD }}>
          {passedCount}/{total} scenarios passed
        </strong>
        <span style={{ color: MUTED }}>
          {'  '}· the phase passes only if every scenario passes and every scenario produced a trajectory
        </span>
      </div>

      {answerChecked.length > 0 && (
        <div style={{ fontSize: 12, marginBottom: 10 }}>
          <strong style={{ color: answerMatched.length === answerChecked.length ? OK : WARN }}>
            {answerMatched.length}/{answerChecked.length} answers matched the expected text
          </strong>
          <span style={{ color: MUTED }}>
            {'  '}· reported separately; a scenario can call the right tool and still not answer the question
          </span>
        </div>
      )}

      {/* A scenario that produced no trajectory is not a pass and not a fail —
          it is an absent measurement, and has to be named as one. */}
      {noTrajectory > 0 && (
        <div style={{
          marginBottom: 12, padding: '8px 10px', fontSize: 11, color: BAD,
          background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.25)', borderRadius: 6,
        }}>
          {noTrajectory} of {total} scenario(s) produced no trajectory at all, so nothing about them was
          measured. They are not counted as passes.
          {(config.trajectory_failures || []).map((f, i) => (
            <div key={i} style={{ color: DIM, marginTop: 3 }}>
              [{f.reason}] {f.task}
            </div>
          ))}
        </div>
      )}

      {answerChecked.length === 0 && (
        <div style={{
          marginBottom: 12, padding: '8px 10px', fontSize: 11, color: DIM,
          background: 'rgba(148,163,184,0.06)', border: '1px solid #1e293b', borderRadius: 6,
        }}>
          This run recorded no expected answer per scenario, so only tool use was checked.
          The dataset's <code>expected_result_contains</code> was not read by the runner
          before this was added; re-run the pipeline to score answers too.
        </div>
      )}

      {all.map((t, i) => (
        <ScenarioCard key={i} t={t} index={i} total={all.length} />
      ))}
    </div>
  )
}

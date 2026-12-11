// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState, useCallback, useEffect } from 'react'
import { api } from '../utils/api'

// Phase identity. The runner accepts these names in payload.phases; the UI and
// eval-results rows use the numbers. One mapping, used in both directions.
const typeToPhase = { 'model': 1, 'prompt': 2, 'rag': 3, 'agent': 4, 'multi-agent': 5, 'safety': 6, 'authorization': 7 }
const phaseToType = Object.fromEntries(Object.entries(typeToPhase).map(([k, v]) => [v, k]))
export const ALL_PHASE_IDS = Object.values(typeToPhase).sort((a, b) => a - b)

// Accepts phase names ('safety'), numbers (6), or the underscore spelling the
// DynamoDB rows use for phase 5. Empty/absent means every phase.
function normalizePhaseIds(phases) {
  if (!Array.isArray(phases) || phases.length === 0) return [...ALL_PHASE_IDS]
  const ids = new Set()
  for (const p of phases) {
    if (typeof p === 'number' && typeToPhase[phaseToType[p]]) { ids.add(p); continue }
    const key = String(p).trim().toLowerCase().replace(/_/g, '-')
    if (typeToPhase[key]) ids.add(typeToPhase[key])
    else if (/^[1-7]$/.test(key)) ids.add(Number(key))
  }
  return ids.size > 0 ? [...ids].sort((a, b) => a - b) : [...ALL_PHASE_IDS]
}

function initialPhases(selectedIds = ALL_PHASE_IDS, running = false) {
  const first = Math.min(...selectedIds)
  return ALL_PHASE_IDS.map(i => ({
    id: i,
    // A deselected phase is 'skipped', never 'idle' — 'idle' means "waiting to
    // run", and the difference is what stops a skipped phase reading as a pass.
    status: !selectedIds.includes(i) ? 'skipped' : (running && i === first ? 'executing' : 'idle'),
    metric: null,
    passFail: null,
  }))
}

// Singleton state — persists across tab switches (module-level)
let globalState = {
  isRunning: false,
  statusText: '',
  selectedPhases: [...ALL_PHASE_IDS],
  phases: initialPhases(),
  logs: [],
  sessionId: null,
  startTime: null,
  lastProgressAt: null,
  workerWarned: false,
  completedAt: null,
  error: null,
  history: [], // Previous completed/failed runs
}

let pollInterval = null
let listeners = new Set()

function notify() {
  listeners.forEach(fn => fn({ ...globalState }))
}

function addLog(text) {
  globalState.logs = [...globalState.logs, { text, time: new Date().toLocaleTimeString() }]
  notify()
}

function setPhase(phaseNum, updates) {
  globalState.phases = globalState.phases.map(p =>
    p.id === phaseNum ? { ...p, ...updates } : p
  )
  notify()
}

function saveToHistory() {
  const completedPhases = globalState.phases.filter(p => p.status === 'complete' || p.status === 'failed')
  if (completedPhases.length > 0 && globalState.startTime) {
    const existing = globalState.history.find(h => h.startTime === globalState.startTime)
    if (!existing) {
      globalState.history = [{
        startTime: globalState.startTime,
        endTime: Date.now(),
        sessionId: globalState.sessionId,
        phases: [...globalState.phases],
        // Kept so a past run renders against the phases it actually selected
        // rather than against all seven.
        selectedPhases: [...(globalState.selectedPhases || ALL_PHASE_IDS)],
        statusText: globalState.statusText,
        logsCount: globalState.logs.length,
        phasesCompleted: completedPhases.length,
        phasesSelected: (globalState.selectedPhases || ALL_PHASE_IDS).length,
        failed: globalState.phases.some(p => p.status === 'failed' || p.status === 'error'),
      }, ...globalState.history].slice(0, 20) // Keep last 20 runs
    }
  }
}

function stopAll() {
  if (pollInterval) { clearInterval(pollInterval); pollInterval = null }
  globalState.isRunning = false
  // Nothing may be left mid-flight once polling has stopped. A phase stuck on
  // 'executing' keeps its node spinning and its outgoing edge animating forever,
  // which is how a finished run went on looking like a running one. If we stopped
  // without a result for it, we do not know how it ended — say that, rather than
  // implying it is still in progress.
  globalState.phases = globalState.phases.map(p =>
    p.status === 'executing'
      ? { ...p, status: 'error', metric: p.metric || 'no result', passFail: false }
      : p
  )
  saveToHistory()
  notify()
}

function setError(msg) {
  globalState.error = msg
  globalState.isRunning = false
  globalState.statusText = `❌ Error: ${msg.slice(0, 80)}`
  globalState.phases = globalState.phases.map(p =>
    p.status === 'executing' ? { ...p, status: 'error' } : p
  )
  addLog(`❌ ERROR: ${msg}`)
  stopAll()
}

// Job ids we have already announced in the log, so a re-read does not re-log.
// This is presentation only — it must never gate whether a phase's status gets
// applied, which is what made the previous version drift.
const seenJobs = new Set()
// job_id -> metric caption, so the detail call happens once per phase, not once
// per poll tick.
const metricCache = new Map()

// Give up when PROGRESS stops, not when a clock runs out. A full seven-phase run
// on a slower model takes well over 15 minutes, and the old absolute cap killed
// the UI on runs that were proceeding normally. What actually indicates a stuck
// run is no new result for a long stretch — phase 4 waits on telemetry per
// scenario and phase 6 downloads a 418 MB model on a cold container, so the
// window has to accommodate those.
const POLL_STALL_MS = 10 * 60 * 1000       // no new phase result for 10 min
const POLL_ABSOLUTE_MS = 60 * 60 * 1000    // hard ceiling, whatever happens
// How long to keep re-reading results after the runner reports completion, before
// treating a still-missing phase as one that produced nothing. /api/runs scans
// DynamoDB and is eventually consistent, so the last rows can trail the stream
// closing by a few seconds.
const POST_COMPLETE_GRACE_MS = 45 * 1000

const normType = t => String(t || '').replace(/_/g, '-')

function finishRun(selected, note) {
  const isDone = p => p.status === 'complete' || p.status === 'failed'
  const states = globalState.phases.filter(p => selected.includes(p.id))
  const stalled = states.filter(p => !isDone(p))

  // A selected phase with no result is neither a pass nor a fail — it is an
  // absent measurement, and is reported as a problem rather than left pending.
  for (const p of stalled) {
    setPhase(p.id, { status: 'error', metric: 'no result', passFail: false })
    addLog(`❌ Phase ${p.id} produced no result — check the runner logs`)
  }

  const failedCount = globalState.phases.filter(p => p.status === 'failed').length
  const total = selected.length
  if (stalled.length > 0) {
    globalState.statusText = `❌ Complete — ${stalled.length} phase${stalled.length > 1 ? 's' : ''} produced no result`
  } else if (failedCount > 0) {
    globalState.statusText = `⚠ Complete — ${failedCount} of ${total} phase${total > 1 ? 's' : ''} failed validation`
  } else {
    globalState.statusText = `✅ All ${total} selected phase${total > 1 ? 's' : ''} passed`
  }
  addLog(note || 'Pipeline finished — all results in DynamoDB')
  stopAll()
}

/**
 * One poll pass. Deliberately IDEMPOTENT: it recomputes every phase's status
 * from the full set of rows for this run, rather than reacting to rows the
 * moment they are first seen.
 *
 * The previous version was incremental — it added a job id to `seenJobs` and
 * then awaited a detail fetch before applying the status. Any tick that
 * overlapped or failed in between left that row marked as seen with its status
 * never applied, so the phase stayed 'executing' for good: node spinning, edge
 * animating, completion never reached, and the run only ended at the 15-minute
 * cap. Recomputing from scratch means a missed or failed tick self-heals.
 *
 * The session record is also consulted, because it is authoritative about
 * whether the runner is still going. Row-watching alone cannot distinguish
 * "still working" from "finished without writing that row".
 */
async function pollOnce() {
  const selected = globalState.selectedPhases?.length ? globalState.selectedPhases : ALL_PHASE_IDS

  const runs = await api.listRuns({ limit: 50 })

  // Newest row per phase, restricted to THIS run and this selection.
  //
  // Attribution is by run_id, which the runner stamps on every row from the
  // id the API hands it. The timestamp window alone is not an identity: it
  // admits any row of a matching system_type written after this run started,
  // so a second concurrent run's results were adopted as this one's. Seen
  // directly — a run that started at 15:44:56 lit up phase 3 from another
  // run's row written at 15:45:03, half a minute before its own phase 1
  // finished.
  //
  // The time window remains the fallback for the two cases where an id
  // comparison is not available, because showing an empty pipeline for a run
  // that is really executing is the worse failure:
  //   - the row predates run_id (older runner image), or
  //   - we never learned our own id, because the invoke POST timed out at the
  //     gateway before returning one (see the 504 path in startPipeline).
  const rowFor = new Map()
  const myRunId = globalState.sessionId
  for (const r of runs) {
    if (myRunId && r.run_id) {
      if (r.run_id !== myRunId) continue
    } else if (new Date(r.timestamp).getTime() < globalState.startTime) {
      continue
    }
    const pn = typeToPhase[normType(r.system_type)]
    if (!pn || !selected.includes(pn)) continue
    const prev = rowFor.get(pn)
    if (!prev || r.timestamp > prev.timestamp) rowFor.set(pn, r)
  }

  // Apply status for every phase that has a row. Safe to repeat.
  for (const [pn, r] of [...rowFor.entries()].sort((a, b) => a[0] - b[0])) {
    const status = r.pass_fail === false ? 'failed' : 'complete'
    let metricText = metricCache.get(r.job_id)
    if (metricText === undefined) {
      metricText = r.pass_fail ? 'PASS' : 'FAIL'
      try {
        const detail = await api.getRun(r.job_id)
        if (detail.metric_scores?.length > 0) {
          const m = detail.metric_scores[0]
          const val = m.mean <= 1 ? (m.mean * 100).toFixed(0) + '%' : String(m.mean)
          metricText = `${m.name.split('/').pop()}: ${val}`
        }
        metricCache.set(r.job_id, metricText)
      } catch (e) {
        // Leave it uncached so the caption is retried next tick.
      }
    }
    const cur = globalState.phases.find(p => p.id === pn)
    if (cur && (cur.status !== status || cur.metric !== metricText)) {
      setPhase(pn, { status, metric: metricText, passFail: r.pass_fail })
    }
    if (!seenJobs.has(r.job_id)) {
      seenJobs.add(r.job_id)
      // A new result is the definition of progress; stall detection keys off this.
      globalState.lastProgressAt = Date.now()
      addLog(`${r.pass_fail === false ? '⚠' : '✅'} Phase ${pn} ${status}: ${r.job_id} → ${metricText}`)
    }
  }

  // NOTE: there is deliberately no "a later phase reported, so back-fill the
  // earlier ones as complete" step. The incremental version needed it to paper
  // over rows it had missed, and it did so by writing passFail: true — inventing
  // a passing result for a selected phase that had produced nothing. Since every
  // tick now reads every row, a phase's status comes only from its own row. If a
  // later phase has a row and an earlier selected one does not, that phase really
  // did produce nothing, and finishRun reports it as such.

  // Is the runner still going? The session record knows; the rows do not.
  let sessionStatus = null
  if (globalState.sessionId) {
    try {
      const s = await api.getPipelineStatus(globalState.sessionId)
      sessionStatus = s?.status || null
    } catch (e) {
      // Session unreadable — fall back to row-based completion below.
    }
  }

  const isDone = p => p.status === 'complete' || p.status === 'failed'
  const states = globalState.phases.filter(p => selected.includes(p.id))
  const allDone = states.every(isDone)

  if (allDone) {
    finishRun(selected)
    return
  }
  if (sessionStatus === 'error') {
    // The session record tracks the API worker, NOT the runner. The worker can
    // fail while the evaluation carries on — a read timeout on its streaming
    // connection did exactly that, and treating it as fatal abandoned a run that
    // went on to finish every phase. So only give up if nothing has been produced
    // at all; otherwise say so once and keep watching the results.
    if (rowFor.size === 0) {
      setError('the runner could not be started — see the runner logs')
      return
    }
    if (!globalState.workerWarned) {
      globalState.workerWarned = true
      addLog('⚠ The API worker stopped tracking this run (its connection timed out), '
           + 'but the evaluation is still producing results — continuing to watch.')
      globalState.statusText = 'Running (worker detached; watching results)'
      notify()
    }
  }
  if (sessionStatus === 'complete') {
    // The session flips to complete the instant the worker's stream closes, but
    // the final rows reach /api/runs slightly later — that endpoint scans
    // DynamoDB, which is eventually consistent. Concluding immediately reported
    // the last one or two phases as "produced no result" on a run that had in
    // fact written every row seconds earlier.
    //
    // So allow a grace window after completion and keep re-reading. Only once it
    // expires is a missing row treated as a phase that genuinely produced
    // nothing. Waiting a little to avoid calling a good run bad is worth it;
    // the opposite error is the one that misleads.
    if (!globalState.completedAt) {
      globalState.completedAt = Date.now()
      addLog('Runner finished — confirming the last results have landed…')
      globalState.statusText = 'Finishing — confirming results'
      notify()
      return
    }
    if (Date.now() - globalState.completedAt < POST_COMPLETE_GRACE_MS) {
      return  // keep polling; rows may still be surfacing
    }
    finishRun(selected, 'Runner finished — some selected phases produced no result')
    return
  }

  // Still running: show the next selected phase without a row as in progress.
  // Not simply highestWithRow+1 — selecting 1 and 6 must jump straight to 6.
  const next = selected.find(id => !isDone(globalState.phases.find(p => p.id === id)))
  if (next != null) {
    const p = globalState.phases.find(x => x.id === next)
    if (p && p.status !== 'executing') {
      setPhase(next, { status: 'executing' })
      globalState.statusText = `Phase ${next} executing...`
      notify()
    }
  }
}

function startPolling() {
  if (pollInterval) return // Don't double-poll
  // setInterval does not await an async callback, so slow ticks would otherwise
  // overlap and race each other. One in flight at a time.
  let ticking = false
  pollInterval = setInterval(async () => {
    if (ticking) return
    ticking = true
    try {
      // Stop on lack of PROGRESS rather than on elapsed time, so a legitimately
      // long run is not abandoned mid-flight.
      const now = Date.now()
      const since = now - (globalState.lastProgressAt || globalState.startTime || now)
      if (since > POLL_STALL_MS) {
        const mins = Math.round(since / 60000)
        addLog(`⏱ No new phase result for ${mins} min — stopping. `
             + 'Check the runner logs; is the eval runner deployed and DEMORUNNER_ARN set?')
        globalState.statusText = `⏱ Stalled — no result for ${mins} min`
        stopAll()
        return
      }
      if (globalState.startTime && now - globalState.startTime > POLL_ABSOLUTE_MS) {
        addLog('⏱ Run exceeded 60 min — stopping.')
        globalState.statusText = '⏱ Timed out waiting for results'
        stopAll()
        return
      }
      await pollOnce()
    } catch (e) {
      // Transient failure. Nothing is remembered from a failed tick, so the next
      // one recomputes the whole picture.
    } finally {
      ticking = false
    }
  }, 3000)
}

export function usePipelineState() {
  const [state, setState] = useState({ ...globalState })

  // Subscribe on mount, sync immediately, cleanup on unmount
  useEffect(() => {
    setState({ ...globalState })
    listeners.add(setState)
    return () => listeners.delete(setState)
  }, [])

  const startPipeline = useCallback(async (model = 'us.amazon.nova-pro-v1:0', config = {}) => {
    // Preserve history
    const prevHistory = globalState.history || []

    // Which phases this run covers. The runner applies the same default, so an
    // empty/absent selection means all seven on both sides.
    const selectedIds = normalizePhaseIds(config.phases)
    const phaseNote = selectedIds.length < ALL_PHASE_IDS.length
      ? ` · phases: ${selectedIds.join(', ')}`
      : ''

    // Reset state for new run
    globalState = {
      isRunning: true,
      statusText: `Invoking AgentCore Runtime (${model})...`,
      selectedPhases: selectedIds,
      phases: initialPhases(selectedIds, true),
      logs: [{ text: `Pipeline started — model: ${model}${config.dataset_id ? ` · dataset: ${config.dataset_id}` : ''}${config.agent_id ? ` · agent: ${config.agent_id}` : ''}${config.prompt_name ? ` · prompt: ${config.prompt_name}` : ''}${phaseNote}`, time: new Date().toLocaleTimeString() }],
      sessionId: null,
      startTime: Date.now() - 2000,
      // Stall detection measures time since the last NEW result, not since start.
      lastProgressAt: Date.now(),
      workerWarned: false,
      completedAt: null,
      error: null,
      history: prevHistory,
    }
    seenJobs.clear()
    metricCache.clear()
    if (pollInterval) { clearInterval(pollInterval); pollInterval = null }
    notify()

    // Invoke AgentCore — API Gateway has 30s timeout, AgentCore runs for minutes
    try {
      const resp = await api.invokePipeline(model, config)

      if (resp.status === 'error') {
        const errMsg = resp.error || 'Unknown error from AgentCore'
        const isFatal = errMsg.includes('AccessDenied') || errMsg.includes('Unauthorized') || errMsg.includes('Forbidden') || errMsg.includes('ValidationException')

        if (isFatal) {
          setError(errMsg)
          return
        }

        // Non-fatal — pipeline may still be running in AgentCore
        addLog(`⚠ API returned: ${errMsg.slice(0, 100)} — polling for results...`)
        globalState.statusText = 'Running (polling DynamoDB)...'
        notify()
        startPolling()
        return
      }

      // Check for access errors in output
      if (resp.output?.length > 0) {
        const fatalLine = resp.output.find(l => l.includes('AccessDenied') || l.includes('UnauthorizedClientException'))
        if (fatalLine) {
          const match = fatalLine.match(/"error":\s*"([^"]+)"/) || fatalLine.match(/"errorMessage":\s*"([^"]+)"/)
          setError(match ? match[1] : fatalLine.slice(0, 150))
          return
        }
      }

      globalState.sessionId = resp.session_id
      globalState.statusText = `Running · Session active`
      addLog(`Session: ${resp.session_id}`)
      notify()
      startPolling()

    } catch (err) {
      const msg = err.message || ''
      // Only a real gateway timeout (504) or a fetch timeout means "AgentCore is
      // still running in the background, poll for results". A 503 means the
      // runner isn't configured/available — that's a hard error, not a timeout,
      // so surface it instead of polling forever.
      const isTimeout = err.status === 504 || /timeout/i.test(msg)

      if (isTimeout) {
        addLog(`⚠ API Gateway timeout (expected) — pipeline running in background`)
        globalState.statusText = 'Running (polling DynamoDB)...'
        notify()
        startPolling()
      } else {
        setError(msg)
      }
    }
  }, [])

  const stopPipeline = useCallback(() => {
    globalState.statusText = '⏹ Stopped by user'
    addLog('⏹ Pipeline stopped by user')
    globalState.phases = globalState.phases.map(p =>
      p.status === 'executing' ? { ...p, status: 'idle' } : p
    )
    stopAll()
  }, [])

  return { ...state, startPipeline, stopPipeline }
}

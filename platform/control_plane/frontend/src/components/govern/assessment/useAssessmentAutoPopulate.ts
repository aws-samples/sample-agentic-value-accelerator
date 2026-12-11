/**
 * useAssessmentAutoPopulate — issues the sixteen reads, then hands them to a pure reducer.
 *
 * This hook used to BE the derivation: 500 lines of `if (x.status === 'fulfilled')` with
 * the signal rules inlined, four bare `} catch {}` blocks swallowing a whole module's
 * failure, and a dozen `|| 0` / `|| 1` defaults that turned an absent field into a
 * confident pre-filled answer. All of the decision-making now lives in
 * ./assessmentSignalDerive, which takes ALREADY-SETTLED reads and is therefore testable
 * without jsdom or a network — the established pattern here, and the only way to pin
 * "a rejected read produces NO signal" as a test rather than a code comment.
 *
 * What is left in the hook: issuing the calls, settling them, and React state. Note that
 * there is no longer a try/catch around the batch at all. `Promise.allSettled` cannot
 * reject, and every per-read failure is carried in the `SignalRead` union, so the only
 * way to lose a module's worth of signals is for the derivation itself to throw — which
 * should surface, not be swallowed into a grey "Not connected" chip.
 *
 * Timeouts: the budget is per read and names the endpoint in its rejection, because
 * "timed out" is the most likely reason a question has no signal and the user is told which
 * read it was.
 *
 * CONCURRENCY — CHANGED. These sixteen reads used to be one `Promise.allSettled` over
 * sixteen simultaneous requests with a 5s budget each. Measured against the local backend
 * straight after a container restart, that failed 16/16 on one trial and 13/16 on another,
 * and the casualties included endpoints that answer in 24ms, 55ms and 82ms when asked
 * alone. The 5s figure was not the defect: under a 16-way fan-out a per-read budget
 * measures service time PLUS fifteen siblings' queueing, and several of these handlers are
 * `async def` around blocking boto3/DynamoDB calls, so each one holds the event loop for
 * its whole duration.
 *
 * So the fix is the fan-out, not the number. `runBoundedBatch` starts at most
 * MAX_IN_FLIGHT_READS at a time. Measured cold, three trials each, container recreated
 * before every trial: failures out of 16 went from 16 / 13 / 14 to 2 / 1 / 2. Bounding
 * alone, with the 5s budget untouched, already took it to 3 — the budget change is the
 * smaller half of the fix and only defensible once the bound exists. Going LOWER was worse
 * (limit 2 gave 4 failures and doubled the wall clock), and a per-endpoint budget table was
 * tried and rejected because across cold runs the slowest read moved between five different
 * endpoints depending on which caches the backend's pre-warmer had reached. One or two reads
 * still exceed the budget and are reported as failed reads rather than papered over with a
 * bigger number; the remaining fix is on the backend. See boundedBatch.ts for the full
 * measurement set, the alternatives, and the trade-off.
 */

import { useState, useCallback } from 'react';
import {
  organizationDesignApi,
  operatingModelApi,
  businessCasesApi,
  deploymentsApi,
  governModelsApi,
  governAgentCoreApi,
  governGuardrailsApi,
  governPostureApi,
  governSecurityApi,
  governCostApi,
  governTrailApi,
  governFleetApi,
  governAuditApi,
  governEvalsApi,
  governInvocationSafetyApi,
} from '../../../api/client';
import type { AssessmentResponse, FrameworkId } from './governanceAssessmentFramework';
import {
  deriveAssessmentSignals,
  signalReadFromSettled,
  withSignalTimeout,
  READ_LABELS,
  type AssessmentReads,
  type AssessmentSignalSet,
  type AutoPopulateSignal,
} from './assessmentSignalDerive';
import { runBoundedBatch, settledByKey } from './boundedBatch';

export type {
  AutoPopulateSignal,
  AbsentSignal,
  ModuleStatus,
  AssessmentSignalSet,
  SignalRead,
} from './assessmentSignalDerive';

/**
 * Per-read budget.
 *
 * 25s, from measurement, and only defensible BECAUSE of MAX_IN_FLIGHT_READS below. At the
 * old 16-way fan-out this number was never about the endpoint at all: 5s failed reads that
 * answer in 24ms when asked alone. Bounded to four in flight, the per-read elapsed times
 * across three cold trials landed between 210ms and ~21s, so 25s covers the measured range
 * with a little headroom.
 *
 * DO NOT RAISE THIS to make a failing read pass. Raising it without bounding the fan-out is
 * the move that was measured useless at limit 16, and one or two reads still exceed 25s
 * here — `trail/ai-callers` and `fleet/summary`, whichever the pool starts last, both of
 * which answer in under 3.5s measured alone. That is backend contention (several of these
 * handlers are `async def` around blocking boto3/DynamoDB calls and hold the single event
 * loop), and reporting it as a failed read is how it stays visible instead of being absorbed
 * into a comfortable number. See boundedBatch.ts for the trials.
 *
 * Exported so a test can drive the timeout path with 1ms.
 */
export const READ_TIMEOUT_MS = 25000;

/**
 * How many of the sixteen reads may be in flight at once.
 *
 * The actual fix. Measured cold, container recreated before every trial, failures out of 16:
 * limit 16 at 5s → 16 / 13 / 14; limit 4 at the SAME 5s → 3. The bound is what makes a
 * per-read budget mean the endpoint's own service time instead of the whole batch's queue
 * depth.
 *
 * 4 and not 1: serialising all sixteen answered everything but cost 83s of wall clock cold,
 * against 12.6s at four. 4 and not 2: limit 2 measured WORSE — 4 failures and a 90s wall —
 * because the batch then runs long enough to collide with the backend's own background cache
 * pre-warmer, so the later reads lose the warm caches the earlier ones used. 4 and not 8:
 * the backend runs one uvicorn worker and several of these handlers block its event loop.
 */
export const MAX_IN_FLIGHT_READS = 4;

/**
 * Budget for the whole batch.
 *
 * Bounds what a user waits for when the backend is pathological, which a per-read budget
 * cannot: 16 reads at 4-in-flight worst-cases to 4 x 25s = 100s of per-read budgets alone.
 * Measured cold wall-clock at these settings was 45s, 50s and 52s across three trials, so
 * 90s is loose enough that it does not fire on a slow-but-working backend — which matters,
 * because a deadline expiry costs every unstarted read its signal.
 *
 * A read the deadline prevents from STARTING is reported as its own failure reason, never
 * as a timeout and never as an absent-but-successful read.
 */
export const BATCH_DEADLINE_MS = 90000;

export type AutoPopulateResult = AssessmentSignalSet;

/**
 * Issue all sixteen reads through the bounded pool and settle them.
 *
 * Still ONE batch, not five: the reads were never dependent on each other and splitting
 * them only created four places to forget a catch. What changed is that the pool decides
 * when each one starts. Order is the declaration order of `AssessmentReads`.
 *
 * `run` is a THUNK per read, not a promise. A promise would have been constructed — and the
 * request therefore issued — at array-literal time, which would leave all sixteen in flight
 * immediately and make the limit decorative. That is the one mistake that would silently
 * revert this fix while leaving every number in the comments above intact.
 */
async function fetchAssessmentReads(
  timeoutMs: number,
  limit: number = MAX_IN_FLIGHT_READS,
  batchDeadlineMs: number = BATCH_DEADLINE_MS,
): Promise<AssessmentReads> {
  // The pool runs over a HETEROGENEOUS task list, so its payload type is `unknown` — there
  // is no single `T` that sixteen different endpoints share. The payload types are recovered
  // below from `AssessmentReads` itself, which is the single declaration of what each read
  // returns, so no endpoint type is restated here and a wrong key is a compile error.
  const task = (key: keyof AssessmentReads, run: () => Promise<unknown>) => ({
    key,
    run: () => withSignalTimeout(run(), timeoutMs, READ_LABELS[key]),
  });

  const report = await runBoundedBatch<keyof AssessmentReads, unknown>(
    [
      task('orgDesigns', () => organizationDesignApi.list()),
      task('opModels', () => operatingModelApi.list()),
      task('businessCases', () => businessCasesApi.list()),
      task('deployments', () => deploymentsApi.list()),
      task('models', () => governModelsApi.catalog()),
      task('agents', () => governAgentCoreApi.agents()),
      task('guardrails', () => governGuardrailsApi.telemetry()),
      task('configCompliance', () => governPostureApi.configCompliance()),
      task('securityPosture', () => governSecurityApi.posture()),
      task('invocationSafety', () => governInvocationSafetyApi.telemetry()),
      task('costSummary', () => governCostApi.summary()),
      task('budgets', () => governCostApi.budgets()),
      task('trail', () => governTrailApi.aiCallers()),
      task('auditEvents', () => governAuditApi.list(undefined, 50)),
      task('evals', () => governEvalsApi.jobs()),
      task('fleetSummary', () => governFleetApi.summary()),
    ],
    { limit, timeoutMs, batchDeadlineMs },
  );

  // Back to `PromiseSettledResult`s so `signalReadFromSettled` is untouched: how a failed
  // read becomes an absent signal is deliberately NOT part of this change.
  const settled = settledByKey(report);

  /**
   * One read, with its payload type recovered from `AssessmentReads`.
   *
   * The single cast in this module, and it is confined to the boundary where the pool's
   * heterogeneous task list erases the payload type. It is safe in the direction that
   * matters: `signalReadFromSettled` does not inspect the payload at all — it only moves
   * `value` across — so this re-labels a value the pool carried verbatim rather than
   * asserting anything about its shape. Every actual field access happens in
   * `deriveAssessmentSignals`, which guards each one.
   */
  const read = <K extends keyof AssessmentReads>(key: K): AssessmentReads[K] =>
    signalReadFromSettled(settled[key]) as AssessmentReads[K];

  return {
    orgDesigns: read('orgDesigns'),
    opModels: read('opModels'),
    businessCases: read('businessCases'),
    deployments: read('deployments'),
    models: read('models'),
    agents: read('agents'),
    guardrails: read('guardrails'),
    configCompliance: read('configCompliance'),
    securityPosture: read('securityPosture'),
    invocationSafety: read('invocationSafety'),
    costSummary: read('costSummary'),
    budgets: read('budgets'),
    trail: read('trail'),
    auditEvents: read('auditEvents'),
    evals: read('evals'),
    fleetSummary: read('fleetSummary'),
  };
}

export function useAssessmentAutoPopulate() {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AutoPopulateResult | null>(null);

  const runAutoPopulate = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const reads = await fetchAssessmentReads(READ_TIMEOUT_MS);
      const data = deriveAssessmentSignals(reads, new Date().toISOString());
      setResult(data);
      return data;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to auto-populate assessment';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  }, []);

  /**
   * Write the measured signals into the response map.
   *
   * Three properties this has to hold, each of which the old version got wrong or lacked:
   *
   *  1. It only ever writes `AutoPopulateSignal`s. `AbsentSignal`s are a separate type
   *     and there is no code path that turns one into a response, which is the type-level
   *     guarantee that an unmeasured input cannot become a pre-filled answer.
   *  2. An existing response always wins. Unchanged, but it now matters more: a human
   *     answer must never be overwritten by a later "Refresh from AVA".
   *  3. The response records `origin: 'auto'` and the signal's `basis`, so the score can
   *     report how many of its inputs a person actually stood behind, and the wizard can
   *     show what the number was counted from rather than just a sparkle chip.
   *
   * Duplicate signals for one question are no longer possible by construction — the
   * derivation emits at most one per question id — but the highest-confidence-first sort
   * is kept so a future second rule cannot silently depend on push order.
   */
  const applySignalsToResponses = useCallback(
    (
      signals: AutoPopulateSignal[],
      existingResponses: Record<string, AssessmentResponse>,
    ): Record<string, AssessmentResponse> => {
      const updated = { ...existingResponses };
      const rank: Record<string, number> = { high: 3, medium: 2, low: 1 };
      const ordered = [...signals].sort(
        (a, b) => (rank[b.confidence] ?? 0) - (rank[a.confidence] ?? 0),
      );

      for (const signal of ordered) {
        if (updated[signal.questionId]) continue;
        updated[signal.questionId] = {
          questionId: signal.questionId,
          value: signal.suggestedValue,
          notes: `[Auto-populated from ${signal.source}] ${signal.reasoning}`,
          evidence: [signal.evidence],
          assessedAt: new Date().toISOString(),
          assessedBy: 'ava-auto-populate',
          origin: 'auto',
          signalBasis: signal.basis,
        };
      }

      return updated;
    },
    [],
  );

  return {
    isLoading,
    error,
    result,
    runAutoPopulate,
    applySignalsToResponses,
  };
}

/**
 * Frameworks the read evidence suggests, narrowed to the wizard's union.
 *
 * `suggestFrameworks` returns plain strings so the derivation stays decoupled from the
 * framework module; this is the one place that asserts they are `FrameworkId`s, and it
 * filters rather than casts, so a typo in the derivation drops the suggestion instead of
 * putting an unknown id into the user's selection.
 */
export function narrowSuggestedFrameworks(
  suggested: string[],
  known: readonly FrameworkId[],
): FrameworkId[] {
  const allowed = new Set<string>(known);
  return suggested.filter((s): s is FrameworkId => allowed.has(s));
}

export default useAssessmentAutoPopulate;

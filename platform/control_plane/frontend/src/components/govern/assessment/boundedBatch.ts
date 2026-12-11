/**
 * boundedBatch — run many async reads with a cap on how many are in flight at once.
 *
 * ## THE DEFECT THIS FIXES
 *
 * `useAssessmentAutoPopulate` issued all sixteen of its reads at the same instant and gave
 * each one a 5s budget. Measured against the local backend immediately after a container
 * restart, that failed 16 of 16 on one trial and 13 of 16 on another — and the reads that
 * failed included endpoints that answer in 24ms, 55ms and 82ms when asked on their own.
 *
 * The 5s number was therefore never the problem, and raising it would have been the wrong
 * fix. What a per-read timeout measures under a 16-way fan-out is not the endpoint's
 * service time, it is the endpoint's service time PLUS however long fifteen siblings held
 * the server. On this backend several of the sixteen handlers are `async def` wrapping
 * blocking boto3 and DynamoDB calls, so they occupy the single event loop for their whole
 * duration and everything else queues behind them. One 19-second read was enough to make
 * fifteen fast ones look dead.
 *
 * Bounding the fan-out makes the budget mean the thing it is written to mean. Measured
 * against the local backend, each trial preceded by a container recreate and a readiness
 * gate, failures out of 16:
 *
 *   limit 16, 5s   →  16, 13, 14      (the shipped behaviour; wall ~6s, all of it queueing)
 *   limit  4, 5s   →   3              (bound alone, budget untouched; 12.6s wall)
 *   limit  2, 25s  →   4              (WORSE, and 90s wall - see below)
 *   limit  4, 25s  →   2, 1, 2        (what ships; 45-52s wall)
 *
 * Lower is not better. At limit 2 the batch takes long enough to collide with the backend's
 * own background cache pre-warmer, so the later reads lose the warm caches the earlier ones
 * benefited from — four failures and double the wall clock. The useful parallelism on a
 * single-worker backend is small but not one.
 *
 * ## WHAT STILL FAILS, AND WHY IT IS NOT FIXED BY A BIGGER NUMBER
 *
 * One or two reads still exceed 25s, and they are the ones the pool happens to start last
 * (`trail/ai-callers` and `fleet/summary` in these trials) while three 10-20s reads are
 * running beside them. Both answer in 210ms-3.4s when measured alone. Raising the budget
 * to 30s would make these trials green and would be the wrong fix twice over: it treats a
 * contention symptom as an endpoint property, and it is the exact move that was measured
 * useless at limit 16. The real fix is on the backend — several of these sixteen handlers
 * are `async def` wrapping blocking boto3/DynamoDB calls and hold the single event loop for
 * their whole duration — and until that lands a failed read is DISCLOSED to the user as a
 * failed read, which is the honest outcome.
 *
 * ## WHY ONE BUDGET AND NOT A PER-ENDPOINT TABLE
 *
 * A per-endpoint budget table was tried first and abandoned, because the measurements say
 * "slow" is not a property of the endpoint. Across cold runs the slowest read moved between
 * `organization-designs` (53.9s), `cost/budgets` (17.9s), `trail/ai-callers` (19.9s),
 * `security/posture` (21.5s) and `fleet/summary` (25s+), depending entirely on which caches
 * the pre-warmer had reached first. `posture/config-compliance` took 160ms on one cold run
 * and 20.6s on another. A table keyed on endpoint would have encoded one run's cache state
 * as if it were a fact about the API.
 *
 * ## THE TRADE-OFF, STATED
 *
 * A generous budget means a genuinely dead endpoint is reported late rather than early. A
 * tight budget means a live endpoint is reported as dead. Only the second one fabricates:
 * it turns a slow answer into an absent signal, and an absent signal into a question the
 * assessment cannot pre-fill. So the budget is sized to the measured service time and the
 * total wait is bounded separately by `batchDeadlineMs`, whose expiry is itself reported as
 * a distinct outcome rather than folded into "timed out".
 *
 * ## WHAT THIS CANNOT DO
 *
 * A read that exceeds its budget is ABANDONED, not cancelled. `withSignalTimeout` races a
 * promise against a timer and the loser keeps running; cancelling would need an
 * `AbortSignal` threaded through `api/client.ts`. So the bound is on how many reads this
 * module STARTS concurrently, not on how many sockets are open — a read that times out may
 * still be contending when its successor begins. That is disclosed here rather than
 * asserted away, and it is why `peakInFlight` counts started-and-not-yet-settled work
 * (which is the quantity the bound actually controls).
 *
 * Pure and dependency-free, so it is testable without jsdom — the house constraint, and the
 * same reason `policyDriftDerive.ts` and `risk/concentrationDerive.ts` are separate modules.
 */

/** One unit of work. `key` is carried through so results can be reassembled in order. */
export interface BatchTask<K extends string, T> {
  key: K;
  /** Deferred on purpose: nothing starts until the pool has a free slot. */
  run: () => Promise<T>;
}

/** Why a task produced no value. Three distinct causes, never collapsed into one. */
export type BatchFailureReason =
  /** The underlying promise rejected. */
  | 'rejected'
  /** The task's own budget expired. It may still be running; see the module note. */
  | 'timeout'
  /** The whole batch's deadline expired before this task was ever started. */
  | 'deadline';

export type BatchOutcome<K extends string, T> =
  | { key: K; ok: true; value: T; elapsedMs: number }
  | { key: K; ok: false; reason: BatchFailureReason; error: unknown; elapsedMs: number };

export interface BoundedBatchOptions {
  /**
   * Maximum tasks STARTED and not yet settled. Must be >= 1.
   *
   * 4 on this backend. Measured, not guessed: at 16 a 24ms read failed a 5s budget; at 4
   * every read's elapsed time was within a factor of two of its solo service time.
   */
  limit: number;
  /** Per-task wall-clock budget, in ms. */
  timeoutMs: number;
  /**
   * Budget for the WHOLE batch, in ms. Tasks not yet started when it expires settle as
   * `reason: 'deadline'`, which is deliberately not 'timeout': nothing was attempted, so
   * saying "it timed out" would describe a request that was never made.
   *
   * Omit for no batch deadline.
   */
  batchDeadlineMs?: number;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Injected for tests. Defaults to `setTimeout`-backed sleep. */
  timeout?: <T>(promise: Promise<T>, ms: number) => Promise<T>;
  /**
   * Called whenever the in-flight count changes. The assertion that the bound holds is
   * made from here in tests, not from counting calls after the fact.
   */
  onInFlightChange?: (inFlight: number) => void;
}

export interface BoundedBatchReport<K extends string, T> {
  /** One outcome per task, in the order the tasks were given. */
  outcomes: BatchOutcome<K, T>[];
  /** The highest number of tasks started-and-unsettled at any instant. Never > `limit`. */
  peakInFlight: number;
  /** Wall-clock for the whole batch. */
  wallMs: number;
  /** True when `batchDeadlineMs` expired with tasks still unstarted. */
  deadlineHit: boolean;
}

/** The default per-task timeout: a rejected race, with the loser left running. */
function defaultTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)),
  ]);
}

/** Marker so a budget expiry is distinguishable from the task's own rejection. */
const TIMEOUT_MARKER = 'timed out';

function classify(error: unknown): BatchFailureReason {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.toLowerCase().includes(TIMEOUT_MARKER) ? 'timeout' : 'rejected';
}

/**
 * Run `tasks` with at most `limit` in flight, each under `timeoutMs`.
 *
 * Never rejects. Every task yields an outcome, including the ones that failed — the
 * `Promise.allSettled` property the caller depends on, preserved through the pool. A task
 * failure never cancels a sibling and never short-circuits the batch.
 */
export async function runBoundedBatch<K extends string, T>(
  tasks: readonly BatchTask<K, T>[],
  options: BoundedBatchOptions,
): Promise<BoundedBatchReport<K, T>> {
  const limit = Math.max(1, Math.floor(options.limit));
  const now = options.now ?? (() => Date.now());
  const withTimeout = options.timeout ?? defaultTimeout;
  const startedAt = now();
  const batchDeadline =
    options.batchDeadlineMs === undefined ? null : startedAt + options.batchDeadlineMs;

  const outcomes = new Array<BatchOutcome<K, T>>(tasks.length);
  let cursor = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let deadlineHit = false;

  const enter = () => {
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    options.onInFlightChange?.(inFlight);
  };
  const leave = () => {
    inFlight -= 1;
    options.onInFlightChange?.(inFlight);
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      if (index >= tasks.length) return;
      cursor += 1;
      const task = tasks[index];

      // Checked BEFORE the slot is taken, so a batch that is already over deadline does not
      // briefly inflate the in-flight count with work it is about to refuse.
      if (batchDeadline !== null && now() >= batchDeadline) {
        deadlineHit = true;
        outcomes[index] = {
          key: task.key,
          ok: false,
          reason: 'deadline',
          error: new Error(
            `${task.key}: not started — the batch deadline (${options.batchDeadlineMs}ms) expired first`,
          ),
          elapsedMs: 0,
        };
        continue;
      }

      const taskStart = now();
      enter();
      try {
        // `task.run()` is invoked HERE and not earlier. Calling it at construction time
        // would start every request immediately and make the limit decorative — the exact
        // bug the pool exists to prevent.
        const value = await withTimeout(task.run(), options.timeoutMs);
        outcomes[index] = { key: task.key, ok: true, value, elapsedMs: now() - taskStart };
      } catch (error) {
        outcomes[index] = {
          key: task.key,
          ok: false,
          reason: classify(error),
          error,
          elapsedMs: now() - taskStart,
        };
      } finally {
        leave();
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));

  return { outcomes, peakInFlight, wallMs: now() - startedAt, deadlineHit };
}

/**
 * Re-key a report's outcomes as `PromiseSettledResult`s.
 *
 * Lets the caller keep the `signalReadFromSettled` path it already had, so the batching
 * change does not also rewrite how a failed read becomes an absent signal. A `deadline`
 * outcome arrives as a rejection carrying a message that names the deadline, because the
 * consumer's contract is "a read that did not answer produces NO signal" and a batch
 * deadline is one more way not to answer.
 */
export function settledByKey<K extends string, T>(
  report: BoundedBatchReport<K, T>,
): Record<K, PromiseSettledResult<T>> {
  const out = {} as Record<K, PromiseSettledResult<T>>;
  for (const outcome of report.outcomes) {
    out[outcome.key] = outcome.ok
      ? { status: 'fulfilled', value: outcome.value }
      : { status: 'rejected', reason: outcome.error };
  }
  return out;
}

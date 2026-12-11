/**
 * The assessment batch's in-flight count must never exceed its bound.
 *
 * `useAssessmentAutoPopulate` issued all sixteen of its reads simultaneously with a 5s
 * budget each. Measured against the local backend straight after a container restart that
 * failed 16/16 on one trial and 13/16 on another — and the casualties included endpoints
 * that answer in 24ms, 55ms and 82ms when asked on their own. Under a 16-way fan-out a
 * per-read budget does not measure the endpoint, it measures the endpoint plus fifteen
 * siblings' queueing, and several of these handlers are `async def` wrapping blocking
 * boto3/DynamoDB calls that hold the single event loop for their whole duration.
 *
 * The bound is therefore the fix and the budget is a consequence of it. Measured cold, same
 * procedure: limit 16 / 5s → 13 of 16 failed; limit 4 / 5s → 3 failed; limit 4 / 20s → 0
 * failed. So the thing that must not regress is the BOUND, and the two ways it silently
 * regresses are pinned below:
 *
 *   - `run` becoming a promise instead of a thunk. A promise is constructed — and the
 *     request therefore issued — at array-literal time, which starts all sixteen
 *     immediately and makes `limit` decorative while leaving every comment intact.
 *   - A slot released before its task settles, which lets the pool overlap more work than
 *     the limit allows.
 *
 * Also pinned: `allSettled` semantics survive the pool (one failure never cancels a
 * sibling), and a batch-deadline expiry is its own outcome rather than a timeout — nothing
 * was attempted, so "it timed out" would describe a request that was never made.
 */

import { describe, it, expect } from 'vitest';
import { runBoundedBatch, settledByKey, type BatchTask } from '../components/govern/assessment/boundedBatch';

/** A task that resolves after `ms` of real time. */
function slow<T>(key: string, ms: number, value: T): BatchTask<string, T> {
  return { key, run: () => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms)) };
}

function failing(key: string, ms: number, message: string): BatchTask<string, never> {
  return {
    key,
    run: () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  };
}

describe('the in-flight count never exceeds the bound', () => {
  it('peaks at the limit, not at the task count', async () => {
    const tasks = Array.from({ length: 16 }, (_, i) => slow(`t${i}`, 5, i));
    const observed: number[] = [];
    const report = await runBoundedBatch(tasks, {
      limit: 4,
      timeoutMs: 1000,
      onInFlightChange: (n) => observed.push(n),
    });

    expect(report.peakInFlight).toBe(4);
    expect(Math.max(...observed)).toBeLessThanOrEqual(4);
    expect(report.outcomes).toHaveLength(16);
    expect(report.outcomes.every((o) => o.ok)).toBe(true);
  });

  it('holds the bound when one task is far slower than the rest', async () => {
    // The real shape: one 20-second read among fifteen fast ones. The slow task must not
    // let the pool run 15 others alongside it.
    // `unknown` payload: the real batch is heterogeneous (sixteen different endpoints), so
    // the pool must accept a mixed list rather than inferring one shared payload type.
    const tasks: BatchTask<string, unknown>[] = [
      slow('slow', 60, 'x'),
      ...Array.from({ length: 15 }, (_, i) => slow(`f${i}`, 1, i)),
    ];
    const observed: number[] = [];
    const report = await runBoundedBatch(tasks, {
      limit: 3,
      timeoutMs: 1000,
      onInFlightChange: (n) => observed.push(n),
    });
    expect(Math.max(...observed)).toBeLessThanOrEqual(3);
    expect(report.peakInFlight).toBeLessThanOrEqual(3);
  });

  it('starts nothing before the pool asks for it — `run` must be a thunk', async () => {
    let started = 0;
    const tasks: BatchTask<string, number>[] = Array.from({ length: 10 }, (_, i) => ({
      key: `t${i}`,
      run: () => {
        started += 1;
        return new Promise<number>((resolve) => setTimeout(() => resolve(i), 10));
      },
    }));

    // Nothing has run yet: constructing the array must not issue a request.
    expect(started).toBe(0);

    const promise = runBoundedBatch(tasks, { limit: 2, timeoutMs: 500 });
    // Immediately after kickoff at most `limit` tasks can have been invoked.
    expect(started).toBeLessThanOrEqual(2);
    await promise;
    expect(started).toBe(10);
  });

  it('serialises completely at limit 1', async () => {
    const order: string[] = [];
    const tasks: BatchTask<string, void>[] = ['a', 'b', 'c'].map((key) => ({
      key,
      run: async () => {
        order.push(`start:${key}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end:${key}`);
      },
    }));
    const report = await runBoundedBatch(tasks, { limit: 1, timeoutMs: 500 });
    expect(report.peakInFlight).toBe(1);
    expect(order).toEqual([
      'start:a', 'end:a',
      'start:b', 'end:b',
      'start:c', 'end:c',
    ]);
  });

  it('clamps a nonsense limit to at least 1 rather than deadlocking', async () => {
    const report = await runBoundedBatch([slow('a', 1, 1)], { limit: 0, timeoutMs: 100 });
    expect(report.outcomes).toHaveLength(1);
    expect(report.outcomes[0].ok).toBe(true);
  });
});

describe('allSettled semantics survive the pool', () => {
  it('never rejects, and one failure does not cancel a sibling', async () => {
    const report = await runBoundedBatch(
      [slow('ok1', 2, 'a'), failing('bad', 2, 'boom'), slow('ok2', 2, 'b')],
      { limit: 2, timeoutMs: 500 },
    );
    expect(report.outcomes).toHaveLength(3);
    const byKey = Object.fromEntries(report.outcomes.map((o) => [o.key, o]));
    expect(byKey.ok1.ok).toBe(true);
    expect(byKey.ok2.ok).toBe(true);
    expect(byKey.bad.ok).toBe(false);
  });

  it('preserves task order in the outcomes array', async () => {
    const tasks = ['z', 'y', 'x', 'w'].map((k, i) => slow(k, (4 - i) * 4, k));
    const report = await runBoundedBatch(tasks, { limit: 4, timeoutMs: 500 });
    // Declaration order, NOT completion order — the hook destructures by key off this.
    expect(report.outcomes.map((o) => o.key)).toEqual(['z', 'y', 'x', 'w']);
  });

  it('distinguishes a timeout from a rejection', async () => {
    const report = await runBoundedBatch(
      [slow('tooSlow', 80, 'never'), failing('threw', 1, 'boom')],
      { limit: 2, timeoutMs: 20 },
    );
    const byKey = Object.fromEntries(report.outcomes.map((o) => [o.key, o]));
    expect(byKey.tooSlow.ok).toBe(false);
    expect(byKey.tooSlow.ok === false && byKey.tooSlow.reason).toBe('timeout');
    expect(byKey.threw.ok === false && byKey.threw.reason).toBe('rejected');
  });
});

describe('the batch deadline is its own outcome, not a timeout', () => {
  it('reports unstarted tasks as `deadline`', async () => {
    // limit 1 with a deadline shorter than the second task's start.
    const report = await runBoundedBatch(
      [slow('first', 40, 1), slow('second', 5, 2), slow('third', 5, 3)],
      { limit: 1, timeoutMs: 500, batchDeadlineMs: 20 },
    );
    const byKey = Object.fromEntries(report.outcomes.map((o) => [o.key, o]));
    expect(report.deadlineHit).toBe(true);
    // `first` was started before the deadline and is allowed to finish on its own budget.
    expect(byKey.first.ok).toBe(true);
    // The others were never attempted. 'deadline', NOT 'timeout'.
    expect(byKey.second.ok === false && byKey.second.reason).toBe('deadline');
    expect(byKey.third.ok === false && byKey.third.reason).toBe('deadline');
    // Still one outcome per task: a skipped read is reported, never silently absent.
    expect(report.outcomes).toHaveLength(3);
  });

  it('does not fire when the batch finishes inside the deadline', async () => {
    const report = await runBoundedBatch(
      [slow('a', 2, 1), slow('b', 2, 2)],
      { limit: 2, timeoutMs: 200, batchDeadlineMs: 5000 },
    );
    expect(report.deadlineHit).toBe(false);
    expect(report.outcomes.every((o) => o.ok)).toBe(true);
  });
});

describe('settledByKey hands the hook back PromiseSettledResults', () => {
  it('maps successes and every failure kind onto fulfilled/rejected', async () => {
    const report = await runBoundedBatch(
      [slow('good', 2, { live: true }), failing('bad', 1, 'boom')],
      { limit: 2, timeoutMs: 200 },
    );
    const settled = settledByKey(report);
    expect(settled.good.status).toBe('fulfilled');
    expect(settled.good.status === 'fulfilled' && settled.good.value).toEqual({ live: true });
    expect(settled.bad.status).toBe('rejected');
  });

  it('turns a deadline skip into a rejection, so it produces NO signal', async () => {
    const report = await runBoundedBatch(
      [slow('first', 40, 1), slow('second', 5, 2)],
      { limit: 1, timeoutMs: 500, batchDeadlineMs: 20 },
    );
    const settled = settledByKey(report);
    // The consumer contract is "a read that did not answer produces no signal"; a batch
    // deadline is one more way of not answering and must not arrive as a fulfilled empty.
    expect(settled.second.status).toBe('rejected');
  });
});

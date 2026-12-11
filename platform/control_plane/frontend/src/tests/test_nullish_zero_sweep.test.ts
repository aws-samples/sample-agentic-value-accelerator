/**
 * `?? 0` fabricates a zero; `|| 0` fabricates one AND destroys a real one.
 *
 * The JS distinction is the OPPOSITE of Python's, and both halves are pinned here:
 *
 *   * `0 ?? fallback` CORRECTLY keeps a measured zero, so `?? 0` is dangerous only
 *     because it invents a `0` out of `null`/`undefined` — a measurement nobody made.
 *   * `0 || fallback` WRONGLY discards a measured zero, so `|| 0` is dangerous in both
 *     directions at once and is the worse form on a possibly-null numeric.
 *
 * Every test therefore comes in a pair: the unmeasured value is EXCLUDED and DISCLOSED,
 * and a MEASURED ZERO SURVIVES and still reads as `0`. The second half is the one that
 * gets forgotten, and it is half the invariant.
 *
 * Vitest here has no jsdom and no RTL, so only the pure derivation modules are
 * reachable — the same constraint `test_assessment_signal_absence.test.ts` documents.
 * The TSX render fixes from the same sweep are covered by `npm run typecheck` making
 * the nullable contract unavoidable at every call site, not by this file.
 */

import { describe, it, expect } from 'vitest';
import {
  deriveAssessmentSignals,
  READ_LABELS,
  type AssessmentReads,
  type SignalRead,
} from '../components/govern/assessment/assessmentSignalDerive';

// ─────────────────────────── Fixtures ───────────────────────────

const failed = (error: string): SignalRead<never> => ({ ok: false, error });

function setRead<K extends keyof AssessmentReads>(
  reads: AssessmentReads,
  key: K,
  read: SignalRead<never>,
): void {
  reads[key] = read as AssessmentReads[K];
}

/** Every read rejected, so a test can attach exactly the one payload it is about. */
function onlyFailed(): AssessmentReads {
  const keys = Object.keys(READ_LABELS) as (keyof AssessmentReads)[];
  const out = {} as AssessmentReads;
  for (const k of keys) setRead(out, k, failed('Network Error'));
  return out;
}

const absentFor = (set: ReturnType<typeof deriveAssessmentSignals>, id: string) =>
  set.absent.find((a) => a.questionId === id);
const signalFor = (set: ReturnType<typeof deriveAssessmentSignals>, id: string) =>
  set.signals.find((s) => s.questionId === id);

/**
 * A live guardrail telemetry payload carrying whatever count shape the test needs.
 *
 * `total_guardrails: null` with no `guardrails` array is the real shape behind the
 * defect: the backend answered and claimed liveness, but neither field was populated,
 * so how many guardrails exist was never measured.
 */
function guardrailReads(
  payload: Record<string, unknown>,
): AssessmentReads {
  const reads = onlyFailed();
  reads.guardrails = {
    ok: true,
    payload: {
      live: true,
      source: 'bedrock-guardrails+cloudwatch',
      ...payload,
    },
  } as AssessmentReads['guardrails'];
  return reads;
}

// ── An unreadable count must not take the "reports no guardrails" arm ─────────────

describe('guardrail count: unmeasured is not a measured zero', () => {
  it('UNMEASURED HALF — an absent count is `field-absent`, not `no-estate`', () => {
    // `(guardrailCount ?? 0) === 0` sent this down the no-estate arm, whose reason
    // says "live and reports no guardrails" — a measurement the payload never made.
    const set = deriveAssessmentSignals(
      guardrailReads({ total_guardrails: null, total_interventions: null, window_days: null }),
    );
    const absent = absentFor(set, 'ss-3');
    expect(absent).toBeDefined();
    expect(absent!.kind).toBe('field-absent');
    expect(absent!.reason).toMatch(/was not measured/i);
    expect(absent!.reason).not.toMatch(/reports no guardrails/i);
    // And it never becomes a signal: an absence is a different type from an answer.
    expect(signalFor(set, 'ss-3')).toBeUndefined();
  });

  it('MEASURED-ZERO HALF — a reported 0 still reads as "reports no guardrails"', () => {
    // An account with genuinely no guardrail is a real finding and must keep its own
    // arm. Fixing the null case may not collapse this one into it.
    const set = deriveAssessmentSignals(
      guardrailReads({ total_guardrails: 0, guardrails: [], total_interventions: 0, window_days: 30 }),
    );
    const absent = absentFor(set, 'ss-3');
    expect(absent).toBeDefined();
    expect(absent!.kind).toBe('no-estate');
    expect(absent!.reason).toMatch(/reports no guardrails/i);
  });

  it('a non-zero count still produces a real signal', () => {
    const set = deriveAssessmentSignals(
      guardrailReads({
        total_guardrails: 7,
        guardrails: new Array(7).fill({}),
        total_interventions: 9428,
        window_days: 30,
      }),
    );
    expect(absentFor(set, 'ss-3')?.kind).not.toBe('field-absent');
    expect(signalFor(set, 'ss-3') ?? absentFor(set, 'ss-3')).toBeDefined();
  });
});

// ── Evidence prose must not quote a number nobody reported ────────────────────────

describe('evidence prose never quotes a fabricated zero', () => {
  it('UNMEASURED HALF — an omitted interventions/window is named, not printed as 0', () => {
    const set = deriveAssessmentSignals(
      guardrailReads({
        total_guardrails: 7,
        guardrails: new Array(7).fill({}),
        total_interventions: null,
        window_days: null,
      }),
    );
    const all = [...set.signals, ...set.absent]
      .map((x) => `${(x as { reason?: string }).reason ?? ''} ${(x as { relatedEvidence?: string }).relatedEvidence ?? ''} ${(x as { basis?: string }).basis ?? ''}`)
      .join(' ');
    // The exact fabrications the `?? 0` sites used to emit.
    expect(all).not.toMatch(/0 interventions/);
    expect(all).not.toMatch(/over 0 days/);
    expect(all).not.toMatch(/last 0h/);
    expect(all).not.toMatch(/0 of 0/);
  });

  it('MEASURED-ZERO HALF — a reported 0 interventions IS printed as 0', () => {
    // A quiet window is a measurement. Suppressing it would be the mirror-image
    // dishonesty: inflating alarm is as wrong as suppressing it.
    const set = deriveAssessmentSignals(
      guardrailReads({
        total_guardrails: 7,
        guardrails: new Array(7).fill({}),
        total_interventions: 0,
        window_days: 30,
      }),
    );
    const all = [...set.signals, ...set.absent]
      .map((x) => `${(x as { reason?: string }).reason ?? ''} ${(x as { relatedEvidence?: string }).relatedEvidence ?? ''} ${(x as { basis?: string }).basis ?? ''}`)
      .join(' ');
    expect(all).toMatch(/0 .{0,30}intervention/i);
    expect(all).toMatch(/30/);
  });
});

// ── The JS semantics this whole sweep turns on, asserted rather than assumed ──────

describe('the operators themselves, so the reasoning above is not folklore', () => {
  it('`||` destroys a measured zero and `??` keeps it', () => {
    const measuredZero: number | null = 0;
    const unmeasured: number | null = null;

    // THE DANGEROUS FORM. `|| 0` cannot tell these two apart in either direction.
    expect(measuredZero || 0).toBe(unmeasured || 0);

    // `??` keeps the measured zero, which is why it is the safer coalesce - but it
    // still fabricates from null, which is why `?? 0` is a defect on an
    // unmeasured-means-null field.
    expect(measuredZero ?? 999).toBe(0);
    expect(unmeasured ?? 999).toBe(999);

    // THE ONLY HONEST TEST. `!= null` is true for 0 and false for null/undefined.
    expect(measuredZero != null).toBe(true);
    expect(unmeasured != null).toBe(false);
    expect(undefined != null).toBe(false);
  });

  it('the comparison traps measured in this codebase are real', () => {
    const n = null as unknown as number;
    // `null <= 2` and `null < 1` are TRUE: a nullish numeric silently passes a
    // threshold, which is how an unmeasured profile published as "no redundancy".
    expect(n <= 2).toBe(true);
    expect(n < 1).toBe(true);
    // `undefined` compares false in the same position, which is the SAFE direction -
    // so an optional field and a nullable one fail differently.
    expect((undefined as unknown as number) <= 2).toBe(false);
    // An empty array is truthy, so `if (arr)` never guards one.
    expect(Boolean([])).toBe(true);
    // `indexOf(null)` is -1, which sorts an unbanded finding as MOST severe.
    expect(['critical', 'high', 'medium'].indexOf(null as unknown as string)).toBe(-1);
  });
});

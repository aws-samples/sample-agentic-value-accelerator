/**
 * THE PROMOTION-DECISION PANEL'S STATES, RENDERED, AND THE PAIR THAT MUST NEVER COLLAPSE.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS DEFENDS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The backend separates two states that both produce an empty list:
 *
 *   records: [] + decisions_measured: true    a FINDING - no transition of this use case has
 *                                             been evaluated. Nothing is wrong with the read.
 *   records: [] + decisions_measured: false   UNKNOWN - the log could not be read.
 *
 * This repo already shipped those two as byte-identical once, on
 * `GET /govern/enforcement/decisions`, where a failed read and an empty audit trail returned
 * the same bytes - on an enforcement trail, which is the worst possible place for it. The
 * wire is closed now. THE SCREEN IS NOT CLOSED BY THAT: an unread log drawn as "clean" is the
 * same false assurance one layer up, and the component is the only place that can still be
 * wrong about it.
 *
 * So the four states are rendered and asserted MUTUALLY DISTINGUISHABLE - not that each
 * contains a phrase, but that each state's marker appears in exactly one of the four and in
 * NONE of the others. A per-state `toContain` would be satisfied by a component that rendered
 * the same paragraph four times.
 *
 * ── THE METHOD, AND THE CONSTRAINT THAT SHAPED THE COMPONENT ──────────────────────────────
 * `renderToStaticMarkup` from `react-dom/server` runs in plain node, needs no jsdom and no
 * new dependency. Its limits, from `test_use_case_conditions_honesty.test.ts` which
 * established the method here:
 *
 *   1. **SSR DOES NOT RUN `useEffect`.** A gate pointed at `UseCasePromotionDecisionsPanel`
 *      itself could only ever grade the "Reading the decision log…" line - it would never
 *      reach a single honesty state. That is why `DecisionLogBody` and
 *      `CounterfactualSummary` are exported as PURE components taking the response as a
 *      prop. The split exists for this gate.
 *   2. **A `.test.ts` cannot contain JSX** (the vitest `include` is `src/**\/*.test.ts`), so
 *      trees are built with `createElement`. That is the reason for the verbosity.
 *
 * ── AND THE MATCHER HAZARD ───────────────────────────────────────────────────────────────
 * `not.toBe('x')`, `not.toBeNull()` and `not.toEqual('x')` all PASS when the value is
 * `undefined`, so a deleted field reads as a pass. Every negative assertion here is paired
 * with a positive one on the same value, and `countOf` is used wherever a phrase could be
 * satisfied by a sibling occurrence.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import UseCasePromotionDecisionsPanel, {
  CounterfactualSummary,
  DecisionLogBody,
} from '../components/govern/portfolio/UseCasePromotionDecisionsPanel';
import type {
  CounterfactualReport,
  PromotionDecisionLog,
  PromotionDecisionRecord,
} from '../api/client';

function countOf(haystack: string, needle: string): number {
  if (needle.length === 0) throw new Error('countOf needs a non-empty needle');
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n += 1;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

function record(over: Partial<PromotionDecisionRecord> = {}): PromotionDecisionRecord {
  return {
    decision_id: 'pd-000000000001',
    recorded_at: '2026-12-01T07:00:00',
    use_case_id: 'uc-0000000001',
    from_stage: 'Submitted',
    to_stage: 'Risk Assessed',
    in_scope: true,
    scope_reason: 'in-scope',
    disposition: 'allow',
    matched_by: 'in-scope',
    enforcement_mode: 'advisory',
    would_block: false,
    allowed_on_unreadable_signal: false,
    requirements_not_evaluated: [],
    requirement_classes: { 'REQ-07': 'met' },
    actor: null,
    readiness_described_this_gate: true,
    ...over,
  };
}

function log(over: Partial<PromotionDecisionLog> = {}): PromotionDecisionLog {
  return {
    records: [],
    decisions_measured: true,
    live: true,
    source: 'promotion-decision-log',
    note: null,
    truncated: false,
    ...over,
  };
}

function report(over: Partial<CounterfactualReport> = {}): CounterfactualReport {
  return {
    considered: 4,
    in_scope: 3,
    would_allow: 1,
    would_pause: 0,
    would_refuse: 2,
    refusals_resting_on_unreadable_signals: 0,
    refusals_by_stage: { 'Risk Assessed': 2 },
    rows: [],
    decisions_measured: true,
    truncated: false,
    ...over,
  };
}

const draw = (node: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(node);

// ───────────────────── the four states are mutually distinguishable ─────────────────────

/** One marker per state. Each must appear in its own render and in NO other. */
const MARKERS: Record<string, string> = {
  loading: 'Reading the decision log',
  unmeasured: 'Not measured.',
  measuredEmpty: 'No transition evaluated yet.',
  populated: 'Risk Assessed',
};

describe('the four decision-log states', () => {
  const rendered: Record<string, string> = {
    loading: draw(createElement(DecisionLogBody, { log: null })),
    unmeasured: draw(
      createElement(DecisionLogBody, {
        log: log({ decisions_measured: false, live: false, truncated: null }),
      })
    ),
    measuredEmpty: draw(createElement(DecisionLogBody, { log: log() })),
    populated: draw(createElement(DecisionLogBody, { log: log({ records: [record()] }) })),
  };

  it('renders each state marker in exactly one state and in none of the others', () => {
    for (const owner of Object.keys(MARKERS)) {
      expect(countOf(rendered[owner], MARKERS[owner])).toBeGreaterThanOrEqual(1);
      for (const other of Object.keys(MARKERS)) {
        if (other === owner) continue;
        const n = countOf(rendered[other], MARKERS[owner]);
        expect(n).toBe(
          0,
        );
      }
    }
  });

  it('NEVER draws an unread log as an empty one', () => {
    // The pair this whole file exists for. Both render zero rows; they must not render the
    // same sentence, and the unread one must not borrow the finding's wording.
    expect(rendered.unmeasured).toContain('Not measured.');
    expect(rendered.unmeasured).toContain('not a statement that no decision exists');
    expect(countOf(rendered.unmeasured, 'No transition evaluated yet.')).toBe(0);

    expect(rendered.measuredEmpty).toContain('No transition evaluated yet.');
    expect(rendered.measuredEmpty).toContain('read successfully');
    expect(countOf(rendered.measuredEmpty, 'Not measured.')).toBe(0);
  });

  it('states the unread reason from the response rather than inventing one', () => {
    const withNote = draw(
      createElement(DecisionLogBody, {
        log: log({
          decisions_measured: false,
          live: false,
          note: 'the promotion decision log could not be read',
        }),
      })
    );
    expect(withNote).toContain('the promotion decision log could not be read');
  });

  it('falls back to an explicit unknown sentence when the response carries no note', () => {
    expect(rendered.unmeasured).toContain('unknown');
  });

  it('treats an ABSENT `decisions_measured` as unmeasured, not as measured', () => {
    // FOUND BY MUTATION: narrowing the guard from `!== true` to `=== false` survived,
    // because nothing here fed a response MISSING the field. That is the tri-state hole in
    // its usual form - absent silently meaning fine - and the same shape the backend's
    // truncation flag had to be fixed for. A response that omits the field tells us
    // nothing, so it must take the unknown branch.
    const absent = { ...log(), decisions_measured: undefined } as unknown as PromotionDecisionLog;
    const drawn = draw(createElement(DecisionLogBody, { log: absent }));
    expect(drawn).toContain('Not measured.');
    expect(countOf(drawn, 'No transition evaluated yet.')).toBe(0);
  });
});

// ───────────────────── truncation ─────────────────────

describe('a capped history', () => {
  it('says the counts are floors, and only when actually capped', () => {
    const capped = draw(
      createElement(DecisionLogBody, { log: log({ records: [record()], truncated: true }) })
    );
    expect(capped).toContain('capped');
    expect(capped).toContain('floor');

    const complete = draw(
      createElement(DecisionLogBody, { log: log({ records: [record()], truncated: false }) })
    );
    expect(countOf(complete, 'capped')).toBe(0);
    // Paired positive: the complete render must still have drawn the row, or the negative
    // above would pass on an empty tree.
    expect(complete).toContain('Risk Assessed');
  });

  it('treats an UNKNOWN truncation as not-capped rather than capped', () => {
    // `truncated: null` means nobody looked. Drawing the capped warning would assert a cap
    // that was never measured; drawing nothing is the honest default here because the
    // unmeasured banner above already owns that case.
    const unknown = draw(
      createElement(DecisionLogBody, { log: log({ records: [record()], truncated: null }) })
    );
    expect(countOf(unknown, 'capped')).toBe(0);
    expect(unknown).toContain('Risk Assessed');
  });
});

// ───────────────────── the advisory framing ─────────────────────

describe('a row', () => {
  it('marks a would-be refusal WITHOUT claiming it happened', () => {
    const wouldBlock = draw(
      createElement(DecisionLogBody, {
        log: log({ records: [record({ disposition: 'allow', would_block: true })] }),
      })
    );
    expect(wouldBlock).toContain('would block');
    // The actual disposition must still read as allowed - the policy is advisory.
    expect(wouldBlock).toContain('Allowed');
    expect(countOf(wouldBlock, 'Refused')).toBe(0);
  });

  it('does not say "would block" when enforcement would have allowed it', () => {
    const plain = draw(createElement(DecisionLogBody, { log: log({ records: [record()] }) }));
    expect(countOf(plain, 'would block')).toBe(0);
    expect(plain).toContain('Allowed'); // paired positive
  });

  it('flags a gate allowed on an unreadable signal', () => {
    const feo = draw(
      createElement(DecisionLogBody, {
        log: log({ records: [record({ allowed_on_unreadable_signal: true })] }),
      })
    );
    expect(feo).toContain('unreadable signal');

    const clean = draw(createElement(DecisionLogBody, { log: log({ records: [record()] }) }));
    expect(countOf(clean, 'unreadable signal')).toBe(0);
    expect(clean).toContain('Allowed');
  });

  it('NAMES the requirements that were never evaluated rather than counting them', () => {
    const partial = draw(
      createElement(DecisionLogBody, {
        log: log({
          records: [record({ requirements_not_evaluated: ['REQ-08', 'REQ-09'] })],
        }),
      })
    );
    expect(partial).toContain('REQ-08');
    expect(partial).toContain('REQ-09');
    expect(partial).toContain('NOT');

    const full = draw(createElement(DecisionLogBody, { log: log({ records: [record()] }) }));
    expect(countOf(full, 'were NOT')).toBe(0);
    expect(full).toContain('Allowed');
  });

  it('renders all three dispositions distinguishably', () => {
    const drawn = (d: 'allow' | 'pause' | 'deny') =>
      draw(
        createElement(DecisionLogBody, { log: log({ records: [record({ disposition: d })] }) })
      );
    const allow = drawn('allow');
    const pause = drawn('pause');
    const deny = drawn('deny');

    expect(allow).toContain('Allowed');
    expect(pause).toContain('Paused');
    expect(deny).toContain('Refused');
    expect(countOf(allow, 'Refused')).toBe(0);
    expect(countOf(deny, 'Allowed')).toBe(0);
    expect(countOf(pause, 'Allowed')).toBe(0);
  });
});

// ───────────────────── the counterfactual ─────────────────────

describe('the counterfactual summary', () => {
  it('renders the unreadable-signal qualifier even when it is ZERO', () => {
    // THE ASSERTION THIS SECTION EXISTS FOR. A candidate refusing 40 of 50 looks strict; if
    // 38 of those rest on failed READS it is broken. Hiding the qualifier at zero hides it
    // exactly when a reader has learned to stop looking for it.
    const zero = draw(
      createElement(CounterfactualSummary, {
        report: report({ refusals_resting_on_unreadable_signals: 0 }),
      })
    );
    expect(zero).toContain('rest on a signal AVA could not read');
    expect(zero).toContain('0 of 2');
  });

  it('renders the zero qualifier VISIBLY, not merely present in the markup', () => {
    /**
     * FOUND BY MUTATION, AND IT IS A LIMIT OF THE METHOD ITSELF. Replacing the conditional
     * class with `hidden={count === 0}` SURVIVED: `renderToStaticMarkup` still emits the
     * text, just with a `hidden` attribute, so every `toContain` above passed while the
     * number would be invisible on screen.
     *
     * `hidden`, `display:none` and `sr-only` all keep text in the markup. Asserting text
     * PRESENCE is therefore not asserting VISIBILITY, and any gate in this repo built on
     * rendered text shares the gap. The narrowest fix that actually closes it: assert the
     * qualifier's text is present AND that the summary carries none of the three ways to
     * hide it.
     */
    const zero = draw(
      createElement(CounterfactualSummary, {
        report: report({ refusals_resting_on_unreadable_signals: 0 }),
      })
    );
    expect(zero).toContain('rest on a signal AVA could not read');
    for (const hider of ['hidden', 'display:none', 'display: none', 'sr-only']) {
      expect(countOf(zero, hider)).toBe(0);
    }
  });

  it('renders it when non-zero too', () => {
    const some = draw(
      createElement(CounterfactualSummary, {
        report: report({ refusals_resting_on_unreadable_signals: 2 }),
      })
    );
    expect(some).toContain('2 of 2');
    expect(some).toContain('rest on a signal AVA could not read');
  });

  it('says the totals are not a measurement over an UNMEASURED history', () => {
    const unmeasured = draw(
      createElement(CounterfactualSummary, { report: report({ decisions_measured: false }) })
    );
    expect(unmeasured).toContain('unmeasured');
    expect(unmeasured).toContain('not a measurement');

    const measured = draw(createElement(CounterfactualSummary, { report: report() }));
    expect(countOf(measured, 'not a measurement')).toBe(0);
    expect(measured).toContain('in policy scope'); // paired positive
  });

  it('says the totals are FLOORS over a capped history', () => {
    const capped = draw(
      createElement(CounterfactualSummary, { report: report({ truncated: true }) })
    );
    expect(capped).toContain('floors');

    const complete = draw(createElement(CounterfactualSummary, { report: report() }));
    expect(countOf(complete, 'floors')).toBe(0);
    expect(complete).toContain('in policy scope');
  });

  it('reports the in-scope denominator, because out-of-scope rows cannot be refused', () => {
    const r = draw(
      createElement(CounterfactualSummary, { report: report({ considered: 9, in_scope: 4 }) })
    );
    expect(r).toContain('4 of 9');
    expect(r).toContain('in policy scope');
  });
});

// ───────────────────── the role gate ─────────────────────

/**
 * FOUND BY MUTATION: replacing `!gate.allowed` with `false` survived, because nothing here
 * rendered the panel itself - only its two exported bodies. The gate branch does NOT depend
 * on the fetch, so SSR reaches it even though `useEffect` never runs; the log simply stays
 * null and the body renders its loading line, which is harmless for this assertion.
 *
 * WHAT IS BEING DEFENDED is the recorded lesson from `UseCaseConditionsPanel`: passing
 * `gate.allowed` as a boolean "would satisfy a census while the blocker sentence - the only
 * thing that tells a read-only user why the control is dead - never reaches the component".
 * And `role-unknown` is a THIRD state: a failed identity read is not read-only permission,
 * and its reason says so in different words.
 */
describe('the counterfactual control is role-gated', () => {
  const panelWith = (gate: { allowed: boolean; blocker: string; reason: string }) =>
    draw(
      createElement(UseCasePromotionDecisionsPanel, {
        useCaseId: 'uc-0000000001',
        gate: gate as never,
      })
    );

  it('renders the gate REASON rather than the control when not allowed', () => {
    const denied = panelWith({
      allowed: false,
      blocker: 'role-too-low',
      reason: 'Scoring a candidate policy needs the operator role.',
    });
    expect(denied).toContain('Scoring a candidate policy needs the operator role.');
    expect(countOf(denied, 'Score the current policy')).toBe(0);
  });

  it('distinguishes role-unknown from read-only, because unknown is not permission', () => {
    const unknown = panelWith({
      allowed: false,
      blocker: 'role-unknown',
      reason: 'Your role could not be read, so whether you may take this act is UNKNOWN.',
    });
    expect(unknown).toContain('could not be read');
    expect(unknown).toContain('UNKNOWN');
    expect(unknown).toContain('data-blocker="role-unknown"');
    // ...and it must NOT be the read-only wording, or the two states have collapsed.
    expect(countOf(unknown, 'needs the operator role')).toBe(0);
  });

  it('offers the control when allowed, and says it writes nothing', () => {
    const allowed = panelWith({ allowed: true, blocker: 'none', reason: '' });
    expect(allowed).toContain('Score the current policy');
    expect(allowed).toContain('Nothing is written');
  });
});

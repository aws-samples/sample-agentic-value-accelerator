/**
 * THE FOUR CONDITION STATES, RENDERED, AND THE PAIR THAT MUST NEVER COLLAPSE.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS DEFENDS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The platform this methodology came from checked "All conditions verified" as
 * `all(c['status'] == 'Active' for c in conditions) if conditions else True`, so a use case
 * with NOTHING recorded PASSED. The backend model now refuses to be constructed with
 * `all_verified=True` and `total=0`, which closes the wire. It does NOT close the screen: a
 * `null` verdict drawn as a tick, a dash, or nothing at all is the same false pass one layer
 * up, and the component is the only place that can be wrong about it now.
 *
 * So this file renders `ConditionsVerdictBlock` at each of the four states and asserts the
 * FOUR ARE MUTUALLY DISTINGUISHABLE - not that each contains a phrase, but that each
 * state's marker appears in exactly one of the four and in none of the others. A per-state
 * `toContain` would be satisfied by a component that rendered the same paragraph four times.
 *
 * ── THE METHOD, AND WHY IT IS A RENDER RATHER THAN A SOURCE MATCH ─────────────────────────
 * `renderToStaticMarkup` from `react-dom/server` runs in plain node, needs no `jsdom` and no
 * new dependency - `react-dom` ships with the app. This is the method
 * `test_rbac_role_affordance_rendered.test.ts` established here and its two limits apply
 * unchanged:
 *
 *   1. **SSR DOES NOT RUN `useEffect`.** So the panel's own fetch never happens, which is
 *      exactly why the honesty blocks are exported as PURE components taking the response as
 *      a prop. A gate that could only reach them through `UseCaseConditionsPanel` would
 *      grade the "Reading the conditions store…" line.
 *   2. **A `.test.ts` cannot contain JSX** (the vitest `include` is `src/**\/*.test.ts`), so
 *      the trees are built with `createElement`. That is the reason for the verbosity.
 *
 * A third limit, stated rather than discovered: a control behind a toggle is NOT in a static
 * render. `ConditionRow`'s verify form and `AttributionForm` are therefore graded by being
 * rendered DIRECTLY, not by clicking into them.
 *
 * ── COUNTS, NOT PRESENCE ─────────────────────────────────────────────────────────────────
 * `countOf` is used wherever a phrase could be satisfied by a sibling occurrence - the most
 * common defect in this repo's gates. Three examples that matter here: the dead-read case
 * must render the shared no-verdict sentence EXACTLY TWICE (once per requirement, and a
 * component that rendered one row would otherwise pass); the unverified case must render its
 * ratio EXACTLY TWICE (headline and verdict row); and the empty-live case must render its
 * "no verdict" explanation exactly once, never beside a pass.
 *
 * ── AND THE MATCHER HAZARD ───────────────────────────────────────────────────────────────
 * `not.toBe('x')`, `not.toBeNull()` and `not.toEqual('x')` all PASS when the value is
 * `undefined`, so a DELETION goes green under them. Every negative assertion below is paired
 * with a positive one on the same value in the same `it()`. `toBeNull()` (without `not`)
 * FAILS on `undefined` and is therefore safe, which is why the anchor rejections use it.
 */
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  normalizeUcAnchor,
  UC_ANCHOR_RE,
  type ApprovalRequest,
} from '../components/approvals/api';
import {
  attributionTruncationNote,
  AttributionForm,
  RequestAttribution,
} from '../components/approvals/ApprovalQueueLanding';
import {
  AddConditionForm,
  AttributedApprovalsBlock,
  ConditionRow,
  ConditionsList,
  conditionWriteRefusal,
  ConditionsVerdictBlock,
} from '../components/govern/portfolio/UseCaseConditionsPanel';
import { ROLE, roleGate } from '../components/govern/rbacGate';
import type {
  ApprovalCondition,
  UseCaseApprovalsResponse,
  UseCaseConditionsResponse,
} from '../api/client';
import { codeOnly } from './sourceText';

// ─── helpers ────────────────────────────────────────────────────────────────

/** The TEXT a user reads, with every attribute discarded. Mirrors the RBAC render gate. */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#x2F;/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Non-overlapping occurrences of `needle`. Throws on an empty needle rather than looping. */
function countOf(haystack: string, needle: string): number {
  if (needle.length === 0) throw new Error('countOf needs a non-empty needle');
  let n = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return n;
    n += 1;
    from = at + needle.length;
  }
}

/** The text immediately following a label, so a verdict can be read against its own row. */
function textAfter(text: string, label: string, chars = 90): string {
  const at = text.indexOf(label);
  if (at === -1) throw new Error(`label "${label}" is not on screen`);
  return text.slice(at + label.length, at + label.length + chars);
}

function conditionsResponse(over: Partial<UseCaseConditionsResponse> = {}): UseCaseConditionsResponse {
  return {
    use_case_id: 'uc-0123456789',
    conditions: [],
    total: 0,
    verified: 0,
    unverified: 0,
    documented: false,
    all_verified: null,
    live: true,
    source: 'dynamodb',
    note: null,
    ...over,
  };
}

function condition(over: Partial<ApprovalCondition> = {}): ApprovalCondition {
  return {
    condition_id: 'ucc-abcdef123456',
    use_case_id: 'uc-0123456789',
    text: 'Quarterly bias re-test signed off by the model owner before each release',
    set_by: 'imposer@example.net',
    set_at: '2026-11-01T09:00:00Z',
    state: 'unverified',
    verified_by: null,
    verified_at: null,
    verification_note: null,
    source_approval_request_id: null,
    ...over,
  };
}

function approvalsResponse(over: Partial<UseCaseApprovalsResponse> = {}): UseCaseApprovalsResponse {
  return {
    use_case_id: 'uc-0123456789',
    approvals: [],
    total: 0,
    pending: 0,
    approved: 0,
    denied: 0,
    withdrawn: 0,
    decided_recorded: 0,
    decided_auto: 0,
    decided_unknown: 0,
    decided_review_bodies: [],
    decision_recorded: false,
    unattributed_decided: 0,
    unattributed_total: 0,
    store_total: 0,
    truncated: false,
    live: true,
    source: 'dynamodb',
    note: null,
    ...over,
  };
}

function queueRow(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    request_id: 'req-1',
    resource_kind: 'agent',
    resource_id: 'r-1',
    resource_label: 'Thing',
    action: 'register',
    justification: 'because',
    policy_id: '',
    policy_name: '',
    required_role: 'OPERATOR',
    quorum: 1,
    sla_hours: 48,
    requested_by: 'alice@example.net',
    status: 'pending',
    decisions: [],
    created_at: '2026-11-16T00:00:00Z',
    updated_at: '2026-11-16T00:00:00Z',
    expires_at: '2026-11-18T00:00:00Z',
    ...over,
  } as ApprovalRequest;
}

const render = (node: ReactNode) => visibleText(renderToStaticMarkup(node));

// ─── the four states ────────────────────────────────────────────────────────

/**
 * ONE FIXTURE PER STATE, and every one CROSSES THE BRANCH the component reads.
 *
 * `unread` and `measuredAbsence` both carry an EMPTY list and `total: 0` on purpose: that
 * pair is identical in the rows and differs only in `live`, which is the whole point. A
 * fixture set where the empty cases differed in their row counts would let a component that
 * ignored `live` pass.
 */
const STATES = {
  unread: conditionsResponse({
    live: false,
    source: 'unavailable',
    documented: null,
    all_verified: null,
    note: 'The conditions table did not answer: ProvisionedThroughputExceededException.',
  }),
  measuredAbsence: conditionsResponse({
    live: true,
    total: 0,
    verified: 0,
    unverified: 0,
    documented: false,
    all_verified: null,
  }),
  someUnverified: conditionsResponse({
    live: true,
    conditions: [condition(), condition({ condition_id: 'ucc-000000000002' })],
    total: 5,
    verified: 3,
    unverified: 2,
    documented: true,
    all_verified: false,
  }),
  allVerified: conditionsResponse({
    live: true,
    conditions: [condition({ state: 'verified', verified_by: 'checker@example.net', verified_at: '2026-11-10T00:00:00Z' })],
    total: 3,
    verified: 3,
    unverified: 0,
    documented: true,
    all_verified: true,
  }),
} as const;

type StateName = keyof typeof STATES;
const STATE_NAMES = Object.keys(STATES) as StateName[];

/**
 * The marker that must appear in exactly ONE state's render, EXACTLY ONCE.
 *
 * Chosen so no marker is a substring of another, and so each names the thing the state
 * actually is rather than a phrase the component happens to carry.
 *
 * THE FIRST VERSION OF THIS TABLE WAS WRONG AND THE IDENTITY CAUGHT IT. `someUnverified`'s
 * marker was the bare `are still unverified.`, which the component legitimately renders
 * TWICE - once as the headline finding and once as the REQ-29 verdict - so the "exactly one"
 * arm failed on correct code. The markers are now anchored to the clause that makes each
 * unique to its own sentence. That is worth recording, because the lazy fix would have been
 * to relax the assertion to `>= 1`, which is the assertion this whole table exists to avoid.
 */
const MARKERS: Record<StateName, string> = {
  unread: 'unknown rather than none',
  measuredAbsence: 'measured absence rather than a clean sheet',
  someUnverified: 'recorded conditions are still unverified.',
  allVerified: 'recorded conditions has been verified.',
};

describe('the four condition states are rendered DISTINCTLY', () => {
  const rendered: Record<StateName, string> = Object.fromEntries(
    STATE_NAMES.map(n => [n, render(createElement(ConditionsVerdictBlock, { data: STATES[n] }))]),
  ) as Record<StateName, string>;

  it('every state renders SOMETHING, so the identity below is not vacuous', () => {
    // The fixture-does-not-cross-the-branch failure, closed first: an identity over four
    // empty strings would hold trivially.
    for (const name of STATE_NAMES) {
      expect(rendered[name].length).toBeGreaterThan(200);
    }
    expect(STATE_NAMES).toHaveLength(4);
  });

  it('each state marker appears in EXACTLY ONE state, and in none of the other three', () => {
    // A 4x4 accounting identity rather than four `toContain`s. A component that rendered one
    // paragraph for every state would satisfy four presence assertions and fail this.
    for (const owner of STATE_NAMES) {
      for (const other of STATE_NAMES) {
        const n = countOf(rendered[other], MARKERS[owner]);
        if (owner === other) {
          expect(n, `${MARKERS[owner]} in ${other}`).toBe(1);
        } else {
          expect(n, `${MARKERS[owner]} leaked into ${other}`).toBe(0);
        }
      }
    }
  });

  it('the DEAD READ renders the no-verdict sentence exactly TWICE, once per requirement', () => {
    const text = rendered.unread;
    // EXACTLY TWO. `documented` and `all_verified` are null for the same reason here, and a
    // component that rendered only one of the two rows would pass a `toContain`.
    expect(countOf(text, 'No verdict — nothing was measured')).toBe(2);
    expect(countOf(text, 'REQ-21')).toBe(1);
    expect(countOf(text, 'REQ-29')).toBe(1);
    // The empty list must NOT read as an absence of conditions. Negative paired with the
    // positive that proves the component rendered at all.
    expect(text).not.toContain('no approval conditions recorded');
    expect(text).toContain('Nothing is listed below because nothing was measured');
    // And it must not wear a Live badge. `live={false}` degrades to the Demo pill.
    expect(countOf(text, 'Demo')).toBe(1);
    expect(text).not.toContain('Live (');
    // The server's own reason reaches the screen rather than being swallowed.
    expect(text).toContain('ProvisionedThroughputExceededException');
  });

  it('the MEASURED ABSENCE says REQ-21 is unmet AND, separately, that REQ-29 has no verdict', () => {
    const text = rendered.measuredAbsence;
    // One fact, two different answers - this is the case where they diverge.
    expect(textAfter(text, 'Conditions documented')).toContain('No — the store was read and found none');
    expect(textAfter(text, 'All conditions verified')).toContain('No verdict — there is nothing to verify');
    // SAID SEPARATELY AND EXPLICITLY, exactly once, in its own notice.
    expect(countOf(text, 'has NO verdict here, because an empty set has nothing for the claim to range over')).toBe(1);
    expect(countOf(text, 'This is not a pass.')).toBe(1);
    // It is a measured state, so it DOES carry a Live badge - the opposite of the dead read.
    expect(text).toContain('Live (dynamodb)');
    expect(text).not.toContain('Demo');
  });

  it('SOME UNVERIFIED renders the ratio twice — headline and verdict — and no null verdict', () => {
    const text = rendered.someUnverified;
    // TWICE: the headline states the finding, the REQ-29 row states the verdict. One
    // occurrence would mean one of the two is missing.
    expect(countOf(text, '2 of 5')).toBe(2);
    expect(countOf(text, 'No — 2 of 5 are still unverified.')).toBe(1);
    expect(textAfter(text, 'Conditions documented')).toContain('Yes — at least one condition is recorded');
    // Negative paired with a positive on the same row.
    expect(text).not.toContain('No verdict');
    expect(textAfter(text, 'All conditions verified')).toContain('No — 2 of 5');
  });

  it('ALL VERIFIED is the ONLY state that renders a pass, and it names its denominator', () => {
    const text = rendered.allVerified;
    expect(countOf(text, 'Yes — all 3 recorded conditions carry a verification')).toBe(1);
    expect(countOf(text, 'Every one of the 3 recorded conditions has been verified.')).toBe(1);
    expect(text).not.toContain('No verdict');
    expect(textAfter(text, 'All conditions verified')).toContain('Yes — all 3');
    // The three other states must NOT contain this pass sentence. The positive above plus
    // these three negatives is what makes the pass exclusive rather than merely present.
    for (const other of ['unread', 'measuredAbsence', 'someUnverified'] as StateName[]) {
      expect(countOf(rendered[other], 'carry a verification with an actor and an instant')).toBe(0);
    }
  });
});

describe('all_verified === null with total === 0 is NOT a pass', () => {
  // The single most important case in the file: it is the exact state the source platform
  // reported as green.
  const text = render(createElement(ConditionsVerdictBlock, { data: STATES.measuredAbsence }));

  it('renders no affirmative verdict anywhere on screen', () => {
    // Every affirmative spelling the component is capable of producing, asserted absent -
    // and paired with the positive that says what IS there, so a component that rendered
    // nothing at all cannot satisfy this.
    expect(text).not.toContain('Yes — all');
    expect(text).not.toContain('Yes — every');
    expect(text).not.toContain('has been verified.');
    expect(countOf(text, 'No verdict — there is nothing to verify')).toBe(1);
  });

  it('does not render the verdict as a bare dash, which is the other way to say nothing', () => {
    // A dash with no explanation is what an operator cannot interpret, and it is what the
    // component renders for an UNREAD metric - so it must not appear on a MEASURED state.
    expect(textAfter(text, 'All conditions verified')).not.toContain('—  ');
    expect(textAfter(text, 'All conditions verified')).toContain('nothing to verify');
  });

  it('names the vacuous-truth defect it exists to prevent, so the reason survives a reword', () => {
    expect(countOf(text, 'vacuous truth')).toBe(1);
    expect(text).toContain('Reporting a pass would be');
  });
});

// ─── the approval decision floors ───────────────────────────────────────────

describe('a zero decision count never renders without its unattributed remainder', () => {
  it('a clean zero still publishes the store-wide floor beside it', () => {
    const text = render(createElement(AttributedApprovalsBlock, {
      data: approvalsResponse({ decision_recorded: false, decided_recorded: 0, unattributed_decided: 11, store_total: 40, unattributed_total: 29 }),
    }));
    // The FLOOR is unconditional. Both halves on screen: the count and the remainder.
    expect(countOf(text, 'a FLOOR, not a total')).toBe(1);
    expect(countOf(text, '11 recorded decision(s) store-wide carry no use-case attribution')).toBe(1);
    expect(text).toContain('any of them could be about this use case');
    expect(textAfter(text, 'Approval decision recorded')).toContain('No — a complete read');
  });

  it('auto-approvals are counted SEPARATELY and never satisfy the verdict', () => {
    const text = render(createElement(AttributedApprovalsBlock, {
      data: approvalsResponse({ total: 4, approved: 4, decided_recorded: 0, decided_auto: 4, decision_recorded: false, store_total: 40 }),
    }));
    // Four approved rows and the verdict is still NO. A component that counted `approved`
    // would render a pass here, which is the defect `decided_auto` exists to prevent.
    expect(textAfter(text, 'Approval decision recorded')).toContain('No — a complete read');
    expect(countOf(text, 'decisions nobody took and can never satisfy REQ-20')).toBe(1);
    expect(text).not.toContain('Yes — at least one approve/deny decision');
    expect(text).toContain('4 auto-approval(s) are counted separately');
  });

  it('a TRUNCATED read has no verdict at all, and says every figure is a floor', () => {
    const text = render(createElement(AttributedApprovalsBlock, {
      data: approvalsResponse({ truncated: true, decision_recorded: null, decided_recorded: 2, store_total: 500 }),
    }));
    expect(textAfter(text, 'Approval decision recorded')).toContain('No verdict — the read did not reach the end');
    expect(countOf(text, 'every figure above is a floor')).toBe(1);
    expect(text).not.toContain('a complete read of the queue found');
  });

  it('a DEAD read reports unknown rather than zero, and wears the Demo pill', () => {
    const text = render(createElement(AttributedApprovalsBlock, {
      data: approvalsResponse({ live: false, source: 'unavailable', decision_recorded: null, note: 'No approval table is configured.' }),
    }));
    expect(countOf(text, 'Every figure is unknown rather than zero.')).toBe(1);
    expect(text).toContain('No approval table is configured.');
    // Negative paired with a positive: no floor arithmetic is published at all here.
    expect(text).not.toContain('a FLOOR, not a total');
    expect(text).toContain('Approval decisions: —');
    expect(countOf(text, 'Demo')).toBe(1);
  });

  it('an empty review-body list says REQ-17 is a DIFFERENT question, not that it passed', () => {
    const empty = render(createElement(AttributedApprovalsBlock, { data: approvalsResponse({ store_total: 7 }) }));
    expect(countOf(empty, 'No body has recorded a decision for this use case.')).toBe(1);
    expect(empty).toContain('that is a different question from whether any decision exists');
    const named = render(createElement(AttributedApprovalsBlock, {
      data: approvalsResponse({ decided_review_bodies: ['AI Governance Committee', 'MRM Committee'], decided_recorded: 2, decision_recorded: true }),
    }));
    // Crossing the branch in both directions: the populated case must name both bodies and
    // must NOT carry the empty sentence.
    expect(countOf(named, 'MRM Committee')).toBe(1);
    expect(countOf(named, 'AI Governance Committee')).toBe(1);
    expect(named).not.toContain('No body has recorded a decision');
  });
});

// ─── 409 and 503 are different answers ──────────────────────────────────────

describe('conditionWriteRefusal keeps 409 and 503 apart', () => {
  const refusal = (status: number, detail: string) =>
    conditionWriteRefusal({ response: { status, data: { detail } } });

  it('409 says the state already moved, and surfaces the server detail', () => {
    const msg = refusal(409, 'Condition ucc-abc is already verified by checker@example.net.');
    expect(msg).toContain('Already verified (409)');
    expect(msg).toContain('already verified by checker@example.net');
    // Paired negative on the same value: it must not borrow the 503 wording.
    expect(msg).not.toContain('could not be read (503)');
    expect(msg).toContain('overwrite the only evidence');
  });

  it('503 says nothing about the request is wrong, and is NOT a conflict', () => {
    const msg = refusal(503, 'The conditions store did not answer.');
    expect(msg).toContain('could not be read (503)');
    expect(msg).toContain('The conditions store did not answer.');
    expect(msg).toContain('Nothing about this request is wrong');
    expect(msg).not.toContain('Already verified');
  });

  it('the two messages share no sentence, so neither can be mistaken for the other', () => {
    const conflict = refusal(409, 'x');
    const outage = refusal(503, 'y');
    expect(conflict).not.toBe(outage);
    // THE LOAD-BEARING HALF: they must differ in the ADVICE, not merely in the status
    // number. A 409 tells the operator the state has already moved and the first
    // verification is deliberately kept; a 503 tells them nothing is wrong and to retry.
    // Each assertion is paired with the negative that the other's advice is absent.
    expect(conflict).toContain('kept on purpose');
    expect(conflict).not.toContain('try again');
    expect(outage).toContain('try again');
    expect(outage).not.toContain('kept on purpose');
  });

  it('404 and 422 keep their own wording, and an unknown shape still says something', () => {
    expect(refusal(404, 'no such condition')).toContain('(404)');
    expect(refusal(422, 'text too short')).toContain('Refused (422)');
    expect(refusal(422, 'text too short')).toContain('text too short');
    // No response at all: the Error message is used rather than an empty string.
    const bare = conditionWriteRefusal(new Error('Network Error'));
    expect(bare).toBe('Network Error');
  });
});

// ─── the anchor predicate ───────────────────────────────────────────────────

describe('normalizeUcAnchor', () => {
  it('accepts " UC-A1B2C3D4E5 " and returns it trimmed and lowercased', () => {
    // The order inside the function is load-bearing: lowercasing AFTER the test would reject
    // this, because the pattern is lowercase-only.
    expect(normalizeUcAnchor(' UC-A1B2C3D4E5 ')).toBe('uc-a1b2c3d4e5');
    expect(normalizeUcAnchor('uc-0123456789')).toBe('uc-0123456789');
  });

  it('rejects "uc-xyz", "uc-" and "" — and `toBeNull` is used because it fails on undefined', () => {
    // `not.toBeNull()` would PASS on `undefined`, so the rejections are asserted positively
    // as null. Each is paired with a real acceptance in the same `it()` so a function that
    // returned null for everything cannot pass.
    expect(normalizeUcAnchor('uc-xyz')).toBeNull();
    expect(normalizeUcAnchor('uc-')).toBeNull();
    expect(normalizeUcAnchor('')).toBeNull();
    expect(normalizeUcAnchor('uc-00000000ff')).toBe('uc-00000000ff');
  });

  it('crosses the length boundary in BOTH directions, which a 10-char-only fixture cannot', () => {
    expect(normalizeUcAnchor('uc-012345678')).toBeNull();     // 9
    expect(normalizeUcAnchor('uc-0123456789')).toBe('uc-0123456789'); // 10
    expect(normalizeUcAnchor('uc-01234567890')).toBeNull();   // 11
  });

  it('rejects non-hex letters and a missing prefix, so the pattern is not merely a length check', () => {
    expect(normalizeUcAnchor('uc-ghijklmnop')).toBeNull();
    expect(normalizeUcAnchor('0123456789')).toBeNull();
    expect(normalizeUcAnchor('xx-0123456789')).toBeNull();
    expect(normalizeUcAnchor('uc-abcdefabcd')).toBe('uc-abcdefabcd');
  });

  it('is the ONE definition of the anchor in the whole frontend', () => {
    // A duplicated predicate is what this repo has paid for repeatedly. The population is
    // the filesystem rather than a hand-kept list, so a second copy added anywhere under
    // `src/` fails this without anybody remembering to enrol it.
    const SRC = join(process.cwd(), 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry)) files.push(full);
      }
    };
    walk(SRC);
    expect(files.length).toBeGreaterThan(300);
    const rel = (f: string) => relative(SRC, f).split('\\').join('/');
    const carries = (f: string) => /uc-\[0-9a-f/.test(readFileSync(f, 'utf8'));

    // THE SELF-EXEMPTION IS ASSERTED, NOT ASSUMED. This file quotes the pattern twice (the
    // census predicate and the `UC_ANCHOR_RE.source` check below), so it would accuse
    // itself. Excluding `src/tests/` silently would also swallow a real second definition
    // added in a test helper, so the excluded set is pinned to EXACTLY this one file - the
    // same shape `test_dead_surfaces_removed.test.ts` uses for its own exemption.
    const exempt = files.filter(f => rel(f).startsWith('tests/') && carries(f)).map(rel);
    expect(exempt).toEqual(['tests/test_use_case_conditions_honesty.test.ts']);

    const withAnchorRegex = files
      .filter(f => !rel(f).startsWith('tests/'))
      .filter(carries)
      .map(rel);
    expect(withAnchorRegex).toEqual(['components/approvals/api.ts']);
    // And the constant really is the pattern, so the census above is about the right thing.
    expect(UC_ANCHOR_RE.source).toBe('^uc-[0-9a-f]{10}$');
    expect(UC_ANCHOR_RE.test('uc-a1b2c3d4e5')).toBe(true);
    expect(UC_ANCHOR_RE.test('UC-A1B2C3D4E5')).toBe(false);
  });

  /**
   * THE SPARSE-WIRE RULE, asserted at the SOURCE and labelled as such.
   *
   * `''` and `null` are both wrong on the wire for these two attributes - the server stores
   * them sparsely and omits the key, because "a sentinel in a join key is a fabricated
   * join". The honest way to grade this is a request interception, and the axios instance in
   * `components/approvals/api.ts` is module-private, so this is a SOURCE gate and its reach
   * is stated rather than implied: it proves the conditional construct is written, not that
   * a request carried it.
   *
   * Asserted over `codeOnly` and on the WHOLE construct rather than a fragment, because a
   * positive source assertion over raw text is satisfied by the comment that describes the
   * line - a defect this repo has paid for three times.
   */
  it('neither write path can put a blank review_body or anchor on the wire', () => {
    const API = codeOnly(readFileSync(
      join(process.cwd(), 'src/components/approvals/api.ts'), 'utf8',
    ));
    expect(countOf(
      API,
      "...(review_body && review_body.trim() ? { review_body: review_body.trim() } : {})",
    )).toBe(1);
    // And the required anchor is passed straight through, so the call cannot send a blank.
    expect(countOf(API, 'scope_use_case_id,')).toBe(1);

    const QUEUE = codeOnly(readFileSync(
      join(process.cwd(), 'src/components/approvals/ApprovalQueueLanding.tsx'), 'utf8',
    ));
    // The CREATE path, where blank is legitimate: the key is omitted, never sent empty.
    expect(countOf(QUEUE, '...(normalizedScope ? { scope_use_case_id: normalizedScope } : {})')).toBe(1);
    expect(countOf(QUEUE, "...(reviewBody.trim() ? { review_body: reviewBody.trim() } : {})")).toBe(1);
    // Paired negative: no site sends either key unconditionally.
    expect(QUEUE).not.toContain('scope_use_case_id: scopeUseCaseId,');
    expect(QUEUE).not.toContain('review_body: reviewBody,');
  });

  it('every UI site that validates an anchor IMPORTS the helper rather than re-typing it', () => {
    const QUEUE = codeOnly(readFileSync(
      join(process.cwd(), 'src/components/approvals/ApprovalQueueLanding.tsx'), 'utf8',
    ));
    // TWO call sites: the create form and the attribution form. Counted, because one
    // `toContain` is satisfied by either copy - and by the import line on its own.
    expect(countOf(QUEUE, 'normalizeUcAnchor(')).toBe(2);
    expect(QUEUE).toContain("from './api'");
  });
});

// ─── an unattributed row says so ────────────────────────────────────────────

describe('an unattributed approval row renders as unattributed, not blank', () => {
  const gate = roleGate(ROLE.OPERATOR, 'OPERATOR', 'Attributing an approval to a use case');

  /**
   * Is the element actually VISIBLE? Added after a surviving mutation.
   *
   * `visibleText` strips tags, so it cannot tell a rendered chip from one carrying `hidden` -
   * the markup still contains the words. A text-only assertion therefore passed over a
   * mutation that hid the chip outright, which is the whole defect this describe block exists
   * to catch. So the chip's opening TAG is read as well as its text, the same way
   * `isDisabled` reads the button's.
   */
  function chipTag(markup: string, label: string): string {
    const at = markup.indexOf(label);
    if (at === -1) throw new Error(`no chip labelled "${label}" in the render`);
    const open = markup.lastIndexOf('<span', at);
    if (open === -1) throw new Error(`"${label}" is not inside a <span>`);
    return markup.slice(open, markup.indexOf('>', open) + 1);
  }

  function isHidden(tag: string): boolean {
    const withoutProse = tag.replace(/\sclass="[^"]*"/g, '').replace(/\stitle="[^"]*"/g, '');
    return /\shidden(=|\s|>|\/)/.test(withoutProse);
  }

  it('says it cannot be joined to a use case, exactly once, with the reason', () => {
    const markup = renderToStaticMarkup(createElement(RequestAttribution, {
      r: queueRow(), gate, onAttributed: () => {},
    }));
    const text = visibleText(markup);
    expect(countOf(text, 'Unattributed — not joined to a use case')).toBe(1);
    // VISIBLE, not merely present in the markup. Paired: the tag exists AND is not hidden.
    const tag = chipTag(markup, 'Unattributed');
    expect(tag.startsWith('<span')).toBe(true);
    expect(isHidden(tag)).toBe(false);
    // THE REASON, which is what makes it interpretable rather than a label. In the title, so
    // the raw markup is read.
    expect(countOf(markup, 'cannot be joined to a use case and no use-case approval gate can count it')).toBe(1);
    // NOT BLANK: paired negative and positive on the same field. The anchor chip is absent
    // AND the unattributed chip plus the writer are present.
    expect(text).not.toContain('Use case uc-');
    expect(countOf(text, 'Attribute to use case')).toBe(1);
  });

  it('an ATTRIBUTED row names the anchor instead, and drops the unattributed wording', () => {
    // The branch crossed in the other direction. Without this row, a component that always
    // rendered "Unattributed" would pass the test above.
    const text = render(createElement(RequestAttribution, {
      r: queueRow({ scope_use_case_id: 'uc-a1b2c3d4e5', review_body: 'MRM Committee' }),
      gate,
      onAttributed: () => {},
    }));
    expect(countOf(text, 'uc-a1b2c3d4e5')).toBe(1);
    expect(countOf(text, 'MRM Committee')).toBe(1);
    expect(text).not.toContain('Unattributed');
    expect(countOf(text, 'Change attribution')).toBe(1);
  });

  it('an attributed row with NO review body says that too, rather than leaving a gap', () => {
    const text = render(createElement(RequestAttribution, {
      r: queueRow({ scope_use_case_id: 'uc-a1b2c3d4e5' }), gate, onAttributed: () => {},
    }));
    // The sparse field again: absent must read as a measured absence, not as whitespace.
    expect(countOf(text, 'no review body recorded')).toBe(1);
    expect(text).not.toContain('reviewed by');
    expect(countOf(text, 'uc-a1b2c3d4e5')).toBe(1);
  });
});

// ─── the write affordance ───────────────────────────────────────────────────

describe('the attribution form blocks what the server would refuse, and says why', () => {
  const operator = roleGate(ROLE.OPERATOR, 'OPERATOR', 'Attributing an approval to a use case');
  const viewer = roleGate(ROLE.VIEWER, 'OPERATOR', 'Attributing an approval to a use case');
  const unknown = roleGate(null, 'OPERATOR', 'Attributing an approval to a use case');

  const form = (gate: typeof operator, initialAnchor: string) => renderToStaticMarkup(
    createElement(AttributionForm, {
      requestId: 'req-1',
      initialAnchor,
      initialReviewBody: '',
      gate,
      onCancel: () => {},
      onAttributed: () => {},
    }),
  );

  /** The `<button>` tag whose label matches, so a whole-markup match cannot stand in. */
  function buttonTag(markup: string, label: string): string {
    const at = markup.indexOf(label);
    if (at === -1) throw new Error(`no control labelled "${label}"`);
    const open = markup.lastIndexOf('<button', at);
    return markup.slice(open, markup.indexOf('>', open) + 1);
  }

  /**
   * Is it REALLY disabled? A substring match is unfailable here: every button in this
   * codebase carries `disabled:bg-...` Tailwind classes inside `class=`.
   */
  function isDisabled(tag: string): boolean {
    const withoutProse = tag.replace(/\sclass="[^"]*"/g, '').replace(/\stitle="[^"]*"/g, '');
    return /\sdisabled(=|\s|>|\/)/.test(withoutProse);
  }

  it('an OPERATOR with a VALID anchor gets an ENABLED control and no blocker on screen', () => {
    // The baseline. Without a row where the gate lets the caller through, every assertion
    // below would be trivially satisfied.
    const markup = form(operator, 'uc-a1b2c3d4e5');
    expect(isDisabled(buttonTag(markup, 'Attribute'))).toBe(false);
    const text = visibleText(markup);
    expect(text).toContain('Attribute');
    expect(text).not.toContain('is not a use case id');
    expect(text).not.toContain('needs the operator role');
  });

  it('a BLANK anchor is refused here even though blank is legitimate on the create form', () => {
    const markup = form(operator, '');
    expect(isDisabled(buttonTag(markup, 'Attribute'))).toBe(true);
    const text = visibleText(markup);
    expect(countOf(text, 'cannot clear one, so leaving it blank is ambiguous')).toBe(1);
    expect(text).not.toContain('is not a use case id');
  });

  it('a MALFORMED anchor is blocked client-side with the shape, not sent for a 422', () => {
    const markup = form(operator, 'uc-xyz');
    expect(isDisabled(buttonTag(markup, 'Attribute'))).toBe(true);
    const text = visibleText(markup);
    expect(countOf(text, '"uc-xyz" is not a use case id')).toBe(1);
    expect(text).toContain('10 lowercase hex characters');
    // The two blockers are DIFFERENT sentences; neither borrows the other.
    expect(text).not.toContain('leaving it blank is ambiguous');
  });

  it('a VIEWER gets the blocker SENTENCE, not just a dead button', () => {
    const markup = form(viewer, 'uc-a1b2c3d4e5');
    expect(isDisabled(buttonTag(markup, 'Attribute'))).toBe(true);
    const text = visibleText(markup);
    expect(text).toContain('needs the operator role');
    // Paired positive on the same value: the control it explains is on screen.
    expect(countOf(text, 'Attribute')).toBe(1);
  });

  it('an UNKNOWN role is its own third state and must not read as read-only', () => {
    const markup = form(unknown, 'uc-a1b2c3d4e5');
    expect(isDisabled(buttonTag(markup, 'Attribute'))).toBe(true);
    const text = visibleText(markup);
    expect(text).toContain('Your role could not be read');
    expect(text).toContain('unknown is not permission');
    // THE LOAD-BEARING NEGATIVE: the insufficient-role sentence must NOT appear, or the two
    // states have been collapsed. Paired with the positive above on the same render.
    expect(text).not.toContain('and the server refuses anything lower');
  });
});

describe('the condition-recording form states its character floor rather than dying silently', () => {
  const operator = roleGate(ROLE.OPERATOR, 'OPERATOR', 'Recording an approval condition');
  const viewer = roleGate(ROLE.VIEWER, 'OPERATOR', 'Recording an approval condition');

  const addForm = (gate: typeof operator) => renderToStaticMarkup(
    createElement(AddConditionForm, { useCaseId: 'uc-0123456789', gate, onAdded: () => {} }),
  );

  it('an empty form NAMES the requirement and the count typed so far', () => {
    const text = visibleText(addForm(operator));
    expect(countOf(text, 'At least 12 characters are required and 0 have been typed.')).toBe(1);
    expect(text).toContain('cannot be discharged or disputed later');
    // Paired: the requirement is stated AND the control is genuinely disabled.
    const markup = addForm(operator);
    const open = markup.lastIndexOf('<button', markup.indexOf('Record condition'));
    const tag = markup.slice(open, markup.indexOf('>', open) + 1)
      .replace(/\sclass="[^"]*"/g, '');
    expect(/\sdisabled(=|\s|>|\/)/.test(tag)).toBe(true);
  });

  it('a VIEWER sees the role blocker as well as the character floor', () => {
    const text = visibleText(addForm(viewer));
    expect(text).toContain('needs the operator role');
    expect(countOf(text, 'At least 12 characters are required')).toBe(1);
  });
});

describe('a truncated attribution history is DISCLOSED, never silently applied', () => {
  const result = (over: Record<string, unknown>) => ({
    request_id: 'req-1', resource_kind: 'agent', resource_id: 'r-1', resource_label: 'Thing',
    action: 'register', justification: '', policy_id: '', policy_name: '',
    required_role: 'OPERATOR', quorum: 1, sla_hours: 48, requested_by: 'a@example.net',
    status: 'pending', decisions: [], created_at: '', updated_at: '', expires_at: '',
    ...over,
  } as Parameters<typeof attributionTruncationNote>[0]);

  it('relays the SERVER sentence when the bound was hit', () => {
    const note = attributionTruncationNote(result({
      attribute_history_truncated: true,
      attribute_history_note: 'Only the most recent 20 attribution entries are retained.',
    }));
    expect(note).toBe('Only the most recent 20 attribution entries are retained.');
  });

  it('falls back to its own sentence rather than returning null when the note is absent', () => {
    // The dangerous half: a truncation flagged with no note must still SAY something, or the
    // disclosure disappears whenever the backend omits its message.
    const note = attributionTruncationNote(result({ attribute_history_truncated: true }));
    expect(note).toContain('Older attribution hops were dropped');
    expect(note).toContain('CURRENT attribution is unaffected');
  });

  it('returns null when nothing was truncated, so no notice is invented', () => {
    // `toBeNull` rather than `not.toBeTruthy`: it FAILS on undefined, and is paired with a
    // real non-null above so a function returning null for everything cannot pass.
    expect(attributionTruncationNote(result({}))).toBeNull();
    expect(attributionTruncationNote(result({ attribute_history_truncated: false }))).toBeNull();
    expect(attributionTruncationNote(result({ attribute_history_truncated: true }))).not.toBeNull();
    expect(attributionTruncationNote(result({ attribute_history_truncated: true }))?.length ?? 0)
      .toBeGreaterThan(40);
  });
});

describe('the condition list refuses to render rows out of a failed read', () => {
  const gate = roleGate(ROLE.OPERATOR, 'OPERATOR', 'Recording an approval condition');
  const list = (data: UseCaseConditionsResponse) => renderToStaticMarkup(createElement(
    ConditionsList, { useCaseId: 'uc-0123456789', data, gate, onVerified: () => {} },
  ));

  it('renders nothing when live is false, EVEN IF the payload carries rows', () => {
    // The response type permits rows beside `live: false`, and a surface that rendered them
    // would publish stale content under a Demo badge. The fixture deliberately crosses that
    // branch - an empty-list fixture could not distinguish the gate from the row count.
    const markup = list(conditionsResponse({
      live: false, documented: null, all_verified: null,
      conditions: [condition()], total: 1, verified: 0, unverified: 1,
    }));
    expect(markup).toBe('');
  });

  it('renders the rows when the read SUCCEEDED, so the gate above is not vacuous', () => {
    const markup = list(conditionsResponse({
      live: true, conditions: [condition()], total: 1, verified: 0, unverified: 1,
      documented: true, all_verified: false,
    }));
    expect(markup).not.toBe('');
    expect(visibleText(markup)).toContain('Quarterly bias re-test');
    expect(countOf(visibleText(markup), 'Record verification')).toBe(1);
  });

  it('renders nothing for a live read with no rows, which the verdict block explains instead', () => {
    expect(list(STATES.measuredAbsence)).toBe('');
  });
});

describe('a condition row names who verified it, or says nobody has', () => {
  const gate = roleGate(ROLE.OPERATOR, 'OPERATOR', 'Recording an approval condition');
  const row = (c: ApprovalCondition) => render(createElement(ConditionRow, {
    useCaseId: 'uc-0123456789', condition: c, gate, onVerified: () => {},
  }));

  it('an UNVERIFIED condition says it is outstanding and offers the verify control', () => {
    const text = row(condition());
    expect(countOf(text, 'Unverified — outstanding since it was imposed.')).toBe(1);
    expect(countOf(text, 'Record verification')).toBe(1);
    expect(text).not.toContain('Verified by');
    expect(text).toContain('Set by imposer@example.net');
  });

  it('a VERIFIED condition names the actor and the date, and drops the verify control', () => {
    const text = row(condition({
      state: 'verified',
      verified_by: 'checker@example.net',
      verified_at: '2026-11-10T12:00:00Z',
      verification_note: 'Re-test evidence attached.',
    }));
    expect(countOf(text, 'Verified by checker@example.net on 2026-11-10')).toBe(1);
    expect(countOf(text, 'Re-test evidence attached.')).toBe(1);
    expect(text).not.toContain('Record verification');
    expect(text).toContain('Set by imposer@example.net');
  });

  it('a verified condition with no note SAYS so, rather than trailing off', () => {
    const text = row(condition({
      state: 'verified', verified_by: 'checker@example.net', verified_at: '2026-11-10T12:00:00Z',
    }));
    expect(countOf(text, 'no evidence note recorded')).toBe(1);
    expect(text).toContain('Verified by checker@example.net');
  });
});

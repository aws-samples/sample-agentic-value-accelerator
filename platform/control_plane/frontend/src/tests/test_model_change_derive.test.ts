/**
 * Gates for the model change record (Evidence > Change record).
 *
 * VALUE assertions on `changes/modelChangeDerive.ts` for everything a type cannot express,
 * plus SOURCE assertions on `changes/ModelChangeTimeline.tsx` and `ModelManagement.tsx`
 * for the wiring and for the two shorthands that would quietly undo the honesty rules.
 *
 * ── WHAT EACH FIXTURE HAS TO CROSS, because a fixture that does not cross the branch is
 *    the recurring way a gate in this repo turns out to be unfailable ───────────────────
 *
 *   · the decider partition needs a FORCED row, an ELECTIVE row AND an UNRECOGNISED
 *     token in the same assertion set; a fixture of one kind cannot tell the three apart
 *     and `decider()` returning a constant would pass it;
 *   · the successor verdict needs all FOUR arms — `true`, `false`, `null`, and no
 *     successor at all. A fixture where `successor_verified` is the same value in every
 *     row is exactly the shape that cannot distinguish them;
 *   · the truncation gate needs MORE rows than the cap and also FEWER, or `capped` could
 *     be hard-coded either way;
 *   · the read arms need a live-and-empty payload AND a not-live payload AND a failure,
 *     because the whole point is that those three do not render alike.
 *
 * Every gate here was mutation-proven to RED before being committed; see the commit
 * message for the mutation list and verdicts.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import {
  CHANGE_TYPES,
  CHANGE_VISUALS,
  FILTER_ALL,
  MEASURED_EMPTY,
  NOT_RECORDED,
  READ_FAILED,
  SUCCESSOR_FAILED,
  SUCCESSOR_UNVERIFIED,
  SUCCESSOR_VERIFIED,
  TIMELINE_CAP,
  applyFilter,
  changeTotals,
  changeVisual,
  dayOf,
  decider,
  deciderDisagreement,
  deciderOfDecidedBy,
  filterChips,
  isKnownChangeType,
  linkChips,
  matchesFilter,
  occurredMs,
  retrospectiveNote,
  sameFilter,
  sortByOccurredDesc,
  stateDiff,
  successorLegLines,
  successorView,
  timeOf,
  timelineRead,
  visibleRows,
} from '../components/govern/changes/modelChangeDerive';
import {
  EVIDENCE_SUB_TABS,
  EVIDENCE_SUB_TAB_DEFAULT,
  evidenceSubTabParam,
  isEvidenceSubTabId,
  resolveEvidenceSubTab,
} from '../components/govern/ModelManagement';
import { codeOnly } from './sourceText';

import type { ModelChangeLog, ModelChangeRecord } from '../api/client';
import type { ReadFailure } from '../components/govern/operations/readFailure';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const TIMELINE = codeOnly(readFileSync(join(GOVERN, 'changes', 'ModelChangeTimeline.tsx'), 'utf8'));
const DERIVE = codeOnly(readFileSync(join(GOVERN, 'changes', 'modelChangeDerive.ts'), 'utf8'));
const SHELL = codeOnly(readFileSync(join(GOVERN, 'ModelManagement.tsx'), 'utf8'));

let seq = 0;
function rec(over: Partial<ModelChangeRecord> = {}): ModelChangeRecord {
  seq += 1;
  return {
    change_id: `chg-${seq}`,
    model_id: 'anthropic.claude-sonnet-4-0',
    change_type: 'approved',
    occurred_at: '2026-10-01T12:00:00Z',
    actor: 'alice@example.com',
    reason: null,
    before: null,
    after: null,
    justified_by_job: null,
    successor_model_id: null,
    successor_verified: null,
    rollback_to: null,
    approval_decision_id: null,
    audit_event_id: null,
    schema_version: 1,
    ...over,
  };
}

/**
 * A `GET /govern/models/changes` payload.
 *
 * Defaults are the HEALTHY ones (`live`, `changes_measured`, not truncated) so every arm
 * below has to opt INTO the degrade it is testing — the opposite default would let a
 * mutation that broke the happy path pass by accident.
 */
function log(over: Partial<ModelChangeLog> = {}): ModelChangeLog {
  return {
    records: [],
    total: 0,
    stored_total: 0,
    by_change_type: null,
    with_successor: 0,
    successor_verified: 0,
    successor_failed: 0,
    successor_unknown: 0,
    justified: 0,
    reversible: 0,
    aws_decided: 0,
    with_before_state: 0,
    retrospective: 0,
    audit_backed: 0,
    audit_events_measured: true,
    audit_action: 'model-change',
    changes_measured: true,
    store: 'fsi-control-plane-govern-model-changes',
    scan_truncated: false,
    filtered_by_model_id: null,
    filtered_by_change_type: null,
    live: true,
    source: 'dynamodb',
    ...over,
  };
}

const failure: ReadFailure = {
  kind: 'not-found',
  message: 'The model change log read has no endpoint on this backend. Nothing was measured.',
  detail: null,
};

// ════════════════════════════════════════════════════════════════════════════════
// 1. FORCED vs ELECTIVE vs UNKNOWN — the one thing this surface has to get right
// ════════════════════════════════════════════════════════════════════════════════

describe('an AWS-forced change and a change we elected are not the same event', () => {
  it('exactly one change type is forced, and it is the AWS end of life', () => {
    const forced = CHANGE_TYPES.filter((t) => decider(t) === 'forced');
    expect(forced).toEqual(['aws_end_of_life']);
    // ...and the rest are elective, so the partition is not vacuously one-sided.
    const elective = CHANGE_TYPES.filter((t) => decider(t) === 'elective');
    expect(elective).toEqual([
      'approved', 'decommissioned', 'migrated', 'routing_changed', 'threshold_changed',
    ]);
    expect(forced.length + elective.length).toBe(CHANGE_TYPES.length);
  });

  it('the forced row differs from EVERY elective row in icon, rail and decider words', () => {
    const forced = CHANGE_VISUALS.aws_end_of_life;
    const elective = CHANGE_TYPES
      .filter((t) => t !== 'aws_end_of_life')
      .map((t) => CHANGE_VISUALS[t]);
    expect(elective.length).toBe(5);
    for (const e of elective) {
      expect(e.icon, `${e.label} must not share the forced icon`).not.toBe(forced.icon);
      expect(e.rowClass, `${e.label} must not share the forced rail`).not.toBe(forced.rowClass);
      expect(e.deciderLabel).not.toBe(forced.deciderLabel);
      expect(e.deciderDetail).not.toBe(forced.deciderDetail);
    }
    // The bolt is the forced-only icon, by inspection of the whole vocabulary.
    expect(forced.icon).toBe('bolt');
    expect(CHANGE_TYPES.filter((t) => CHANGE_VISUALS[t].icon === 'bolt')).toEqual(['aws_end_of_life']);
    // The rail is amber on the forced arm and on no other.
    expect(forced.rowClass).toContain('border-amber-500');
    for (const e of elective) expect(e.rowClass).not.toContain('border-amber-500');
  });

  it('the distinction is STATED on both arms, not merely coloured', () => {
    expect(CHANGE_VISUALS.aws_end_of_life.deciderLabel).toBe('AWS decided');
    expect(CHANGE_VISUALS.migrated.deciderLabel).toBe('We decided');
    // The long form carries the actual claim, in both directions, so a reader who hovers
    // either chip learns the whole distinction and not half of it.
    expect(CHANGE_VISUALS.aws_end_of_life.deciderDetail).toContain('AWS DECIDED THIS');
    expect(CHANGE_VISUALS.aws_end_of_life.deciderDetail).toContain('not reversible here');
    expect(CHANGE_VISUALS.aws_end_of_life.deciderDetail).toContain('Elective');
    expect(CHANGE_VISUALS.migrated.deciderDetail).toContain('WE DECIDED THIS');
    expect(CHANGE_VISUALS.migrated.deciderDetail).toContain('own timetable');
    expect(CHANGE_VISUALS.migrated.deciderDetail).toContain('imposed from outside');
  });

  it('every type has a non-empty meaning, so no chip hovers to nothing', () => {
    for (const t of CHANGE_TYPES) {
      expect(CHANGE_VISUALS[t].meaning.length, t).toBeGreaterThan(40);
      expect(CHANGE_VISUALS[t].label.length, t).toBeGreaterThan(2);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 2. AN UNRECOGNISED TOKEN IS NEITHER — the dangerous default is `elective`
// ════════════════════════════════════════════════════════════════════════════════

describe('a change type this build does not know is counted as neither', () => {
  it('decider() returns a THIRD value and never defaults to elective', () => {
    for (const junk of ['quarantined', 'APPROVED', 'approved ', '', 'aws_eol', null, undefined, 7]) {
      expect(decider(junk), String(junk)).toBe('unknown');
      expect(decider(junk), String(junk)).not.toBe('elective');
      expect(decider(junk), String(junk)).not.toBe('forced');
    }
    // ...and it DOES answer for the ones it knows, so the guard is not always-unknown.
    expect(decider('approved')).toBe('elective');
    expect(decider('aws_end_of_life')).toBe('forced');
  });

  it('isKnownChangeType is exact — no case folding, no trimming', () => {
    expect(isKnownChangeType('approved')).toBe(true);
    expect(isKnownChangeType('Approved')).toBe(false);
    expect(isKnownChangeType(' approved')).toBe(false);
    expect(isKnownChangeType(123)).toBe(false);
  });

  it('the unrecognised row shows the RAW token and is visibly a question', () => {
    const v = changeVisual('model_quarantined_by_policy');
    expect(v.type).toBeNull();
    expect(v.decider).toBe('unknown');
    expect(v.label).toContain('model_quarantined_by_policy');
    expect(v.label).toContain('Unrecognised');
    expect(v.deciderLabel).toBe('decider unknown');
    // Dashed, so it does not read as a finding at a glance.
    expect(v.rowClass).toContain('border-dashed');
    expect(v.rowClass).not.toBe(CHANGE_VISUALS.migrated.rowClass);
    expect(v.rowClass).not.toBe(CHANGE_VISUALS.aws_end_of_life.rowClass);
    expect(v.icon).not.toBe(CHANGE_VISUALS.aws_end_of_life.icon);
    // And it says why it cannot take a side.
    expect(v.deciderDetail).toContain('NEITHER');
    expect(v.deciderDetail).toContain('newer than this UI');
  });

  it('a hostile change_type cannot become a row-wide label', () => {
    const v = changeVisual('x'.repeat(4096));
    expect(v.label.length).toBeLessThan(80);
    expect(v.decider).toBe('unknown');
    // A non-string or empty token degrades to the house "not recorded" wording.
    expect(changeVisual(null).label).toContain(NOT_RECORDED);
    expect(changeVisual('').label).toContain(NOT_RECORDED);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 3. THE TRI-STATE SUCCESSOR VERDICT — all four arms, in one fixture
// ════════════════════════════════════════════════════════════════════════════════

describe('a named successor that failed verification is visibly flagged', () => {
  // THE FIXTURE CROSSES EVERY ARM. A fixture carrying one value of `successor_verified`
  // could not distinguish them and a constant implementation would pass it.
  const rows = [
    rec({ change_type: 'migrated', successor_model_id: 'claude-sonnet-4-6', successor_verified: true }),
    rec({ change_type: 'migrated', successor_model_id: 'claude-sonnet-4-5', successor_verified: false }),
    rec({ change_type: 'migrated', successor_model_id: 'claude-opus-4-1', successor_verified: null }),
    rec({ change_type: 'routing_changed', successor_model_id: null, successor_verified: null }),
  ];

  it('the four arms are four distinct states', () => {
    expect(rows.map((r) => successorView(r).state))
      .toEqual(['verified', 'failed', 'unverified', 'none']);
  });

  it('null is NOT false — the two most tempting shorthands are both wrong', () => {
    const nullArm = successorView(rows[2]);
    const falseArm = successorView(rows[1]);
    // `verified ? ok : failed` collapses null onto FAILED and cries wolf.
    expect(nullArm.state).not.toBe('failed');
    expect(nullArm.label).toBe(SUCCESSOR_UNVERIFIED);
    expect(nullArm.label).not.toBe(SUCCESSOR_FAILED);
    // `verified !== false ? ok : failed` collapses null onto VERIFIED and reprints the
    // sonnet-4-5 defect this field exists to prevent.
    expect(nullArm.state).not.toBe('verified');
    expect(nullArm.label).not.toBe(SUCCESSOR_VERIFIED);
    // And the two are not merely differently worded: only ONE of them raises the alarm.
    expect(falseArm.alarming).toBe(true);
    expect(nullArm.alarming).toBe(false);
    expect(successorView(rows[0]).alarming).toBe(false);
    expect(successorView(rows[3]).alarming).toBe(false);
  });

  it('an absent wire field behaves as null, not as a pass', () => {
    // A backend that omits `successor_verified` entirely must not read as verified.
    const bare = { successor_model_id: 'claude-haiku-4-5', successor_verified: undefined as unknown as boolean | null };
    expect(successorView(bare).state).toBe('unverified');
    expect(successorView(bare).alarming).toBe(false);
  });

  it('the failed arm is loud and names the precedent; the null arm says the check did not run', () => {
    const failed = successorView(rows[1]);
    expect(failed.chipClass).toContain('rose');
    expect(failed.chipClass).toContain('font-semibold');
    expect(failed.label).toContain('FAILED');
    expect(failed.detail).toContain('sonnet-4-5');
    expect(failed.detail).toContain('LEGACY');
    expect(failed.detail).toContain('Do not migrate');

    const unverified = successorView(rows[2]);
    expect(unverified.chipClass).toContain('dashed');
    expect(unverified.chipClass).not.toContain('rose');
    expect(unverified.detail).toContain('DID NOT RUN');
    expect(unverified.detail).toContain('NOT a failure');

    const verified = successorView(rows[0]);
    expect(verified.chipClass).toContain('emerald');
    expect(verified.detail).toContain('ACTIVE');
    expect(verified.detail).toContain('evaluated');
    expect(verified.detail).toContain('approved');
  });

  it('an empty-string successor id is "none", not a successor called ""', () => {
    expect(successorView({ successor_model_id: '', successor_verified: false }).state).toBe('none');
  });

  it('the three chips cannot be confused with one another', () => {
    const classes = rows.slice(0, 3).map((r) => successorView(r).chipClass);
    expect(new Set(classes).size).toBe(3);
    const labels = rows.slice(0, 3).map((r) => successorView(r).label);
    expect(new Set(labels).size).toBe(3);
  });

  it('the totals count the three arms separately', () => {
    const t = changeTotals(rows);
    expect(t.successorVerified).toBe(1);
    expect(t.successorFailed).toBe(1);
    expect(t.successorUnverified).toBe(1);
    expect(t.withoutSuccessor).toBe(1);
    expect(t.successorVerified + t.successorFailed + t.successorUnverified + t.withoutSuccessor)
      .toBe(t.total);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 4. MEASURED-EMPTY vs FAILED READ
// ════════════════════════════════════════════════════════════════════════════════

describe('an empty register and an unanswered read are different findings', () => {
  it('a live, measured payload with zero rows is a MEASURED ZERO', () => {
    const r = timelineRead({ loading: false, failure: null, payload: log() });
    expect(r.kind).toBe('empty');
    expect(r.headline).toBe(MEASURED_EMPTY);
    expect(r.live).toBe(true);
    expect(r.detail).toContain('MEASURED ZERO');
    expect(r.rows).toEqual([]);
  });

  it('a transport failure is NOT an empty history', () => {
    const r = timelineRead({ loading: false, failure, payload: null });
    expect(r.kind).toBe('failed');
    expect(r.headline).toBe(READ_FAILED);
    expect(r.live).toBe(false);
    expect(r.detail).toBe(failure.message);
  });

  it('the two headlines are not interchangeable', () => {
    expect(MEASURED_EMPTY).not.toBe(READ_FAILED);
    expect(READ_FAILED).toContain('not an empty history');
    expect(MEASURED_EMPTY).not.toContain('did not answer');
  });

  it('a payload that answered but reported itself NOT LIVE lands on failed, not empty', () => {
    // The dangerous case: `records: []` with `live: false` would otherwise publish
    // "nothing ever changed" on the strength of a read that told us it could not see.
    const r = timelineRead({
      loading: false,
      failure: null,
      payload: log({ live: false, note: 'decision store table not provisioned' }),
    });
    expect(r.kind).toBe('failed');
    expect(r.kind).not.toBe('empty');
    expect(r.live).toBe(false);
    expect(r.detail).toBe('decision store table not provisioned');
  });

  it('TWO flags have to hold: changes_measured false is also a failed read', () => {
    // The second half of the same defect, and the one a `live`-only check would miss.
    // The backend's own field comment: when `changes_measured` is false every count on the
    // response is null rather than zero. A live response from a store that did not answer
    // therefore still has no history to report.
    const r = timelineRead({
      loading: false,
      failure: null,
      payload: log({ live: true, changes_measured: false, note: null }),
    });
    expect(r.kind).toBe('failed');
    expect(r.kind).not.toBe('empty');
    expect(r.live).toBe(false);
    expect(r.detail).toContain('did not answer');
    expect(r.detail).toContain('null rather than zero');
    // ...and it does NOT borrow the not-live wording, because the two causes differ.
    expect(r.detail).not.toContain('not live');
  });

  it('rows under an unmeasured store are discarded, not rendered', () => {
    // The worst arm available: rows present, store flag false. Rendering them under a Live
    // badge would publish a page of history as if it were the register.
    const r = timelineRead({
      loading: false,
      failure: null,
      payload: log({ records: [rec(), rec()], changes_measured: false }),
    });
    expect(r.kind).toBe('failed');
    expect(r.rows).toEqual([]);
    expect(r.storedTotal).toBeNull();
  });

  it('loading has no verdict and never borrows either of the other two', () => {
    const r = timelineRead({
      loading: true,
      failure: null,
      payload: log({ records: [rec()] }),
    });
    expect(r.kind).toBe('reading');
    expect(r.live).toBe(false);
    expect(r.rows).toEqual([]);
    expect(r.headline).not.toBe(MEASURED_EMPTY);
    expect(r.headline).not.toBe(READ_FAILED);
  });

  it('a failure outranks a stale payload', () => {
    const r = timelineRead({
      loading: false,
      failure,
      payload: log({ records: [rec(), rec()] }),
    });
    expect(r.kind).toBe('failed');
    expect(r.rows).toEqual([]);
  });

  it('rows arrive only on the rows arm, and the headline counts them', () => {
    const one = timelineRead({ loading: false, failure: null, payload: log({ records: [rec()] }) });
    expect(one.kind).toBe('rows');
    expect(one.headline).toBe('1 model change recorded');
    const two = timelineRead({
      loading: false, failure: null, payload: log({ records: [rec(), rec()] }),
    });
    expect(two.headline).toBe('2 model changes recorded');
    expect(two.rows.length).toBe(2);
    expect(two.live).toBe(true);
  });

  it('a truncated scan is disclosed as a FLOOR, and a complete one says nothing', () => {
    const truncated = timelineRead({
      loading: false,
      failure: null,
      payload: log({ records: [rec()], scan_truncated: true, stored_total: 40 }),
    });
    expect(truncated.kind).toBe('rows');
    expect(truncated.floorNote).not.toBeNull();
    expect(truncated.floorNote).toContain('FLOOR');
    expect(truncated.floorNote).toContain('PAGE');
    expect(truncated.storedTotal).toBe(40);

    const complete = timelineRead({
      loading: false, failure: null, payload: log({ records: [rec()] }),
    });
    expect(complete.floorNote).toBeNull();
    // A truncated EMPTY read is still a disclosure, not a clean zero.
    const emptyTruncated = timelineRead({
      loading: false, failure: null, payload: log({ scan_truncated: true }),
    });
    expect(emptyTruncated.kind).toBe('empty');
    expect(emptyTruncated.floorNote).not.toBeNull();
  });

  it('a null stored_total stays null on BOTH answering arms — not zero', () => {
    // BOTH arms, because they are two separate return statements and a `?? 0` added to
    // either one is invisible from the other. Found by mutation: the first version of this
    // gate only crossed the `rows` arm, so an `?? 0` on the `empty` arm passed 73/73.
    const withRows = timelineRead({
      loading: false, failure: null, payload: log({ records: [rec()], stored_total: null }),
    });
    expect(withRows.kind).toBe('rows');
    expect(withRows.storedTotal).toBeNull();
    expect(withRows.storedTotal).not.toBe(0);

    const empty = timelineRead({
      loading: false, failure: null, payload: log({ records: [], stored_total: null }),
    });
    expect(empty.kind).toBe('empty');
    expect(empty.storedTotal).toBeNull();
    expect(empty.storedTotal).not.toBe(0);

    // ...and a MEASURED zero stored_total is still a zero on both, so the assertions
    // above are about nullability and not about the number.
    expect(timelineRead({
      loading: false, failure: null, payload: log({ records: [rec()], stored_total: 0 }),
    }).storedTotal).toBe(0);
    expect(timelineRead({ loading: false, failure: null, payload: log() }).storedTotal).toBe(0);

    // And a null is not printed as a denominator at all.
    expect(visibleRows(withRows.rows, FILTER_ALL, TIMELINE_CAP, withRows.storedTotal).summary)
      .not.toContain('in the store');
  });

  it('the store total is printed whenever it exceeds the rows in hand', () => {
    const rows = [rec(), rec()];
    const v = visibleRows(rows, FILTER_ALL, TIMELINE_CAP, 40);
    expect(v.summary).toContain('40 in the store, this read returned 2');
    // ...and not when it does not, so a complete read carries no spurious caveat.
    expect(visibleRows(rows, FILTER_ALL, TIMELINE_CAP, 2).summary).not.toContain('in the store');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 4b. THE DECIDER CROSS-CHECK, and the retrospective-snapshot disclosure
// ════════════════════════════════════════════════════════════════════════════════

describe('the frontend mapping is cross-checked against the backend decided_by', () => {
  it('agreement is silent, in both directions', () => {
    expect(deciderDisagreement(rec({ change_type: 'aws_end_of_life', decided_by: 'aws' }))).toBeNull();
    expect(deciderDisagreement(rec({ change_type: 'migrated', decided_by: 'governance' }))).toBeNull();
    expect(deciderDisagreement(rec({ change_type: 'approved', decided_by: 'governance' }))).toBeNull();
  });

  it('a CONTRADICTION is reported, in both directions', () => {
    const theirsAws = deciderDisagreement(rec({ change_type: 'migrated', decided_by: 'aws' }));
    expect(theirsAws).not.toBeNull();
    expect(theirsAws).toContain('CONTRADICTION');
    expect(theirsAws).toContain('our decision');
    expect(theirsAws).toContain('aws');
    const theirsGov = deciderDisagreement(rec({ change_type: 'aws_end_of_life', decided_by: 'governance' }));
    expect(theirsGov).not.toBeNull();
    expect(theirsGov).toContain('AWS-forced');
  });

  it('an absent decided_by is NOT a contradiction — an older backend is not a defect', () => {
    expect(deciderDisagreement(rec({ change_type: 'migrated' }))).toBeNull();
  });

  it('a type this build does not model is NOT a contradiction either', () => {
    // Here `decided_by` genuinely knows and `decider()` honestly does not. Flagging it
    // would make every forward-compatible row look broken.
    expect(deciderDisagreement(rec({ change_type: 'quarantined', decided_by: 'aws' }))).toBeNull();
    expect(deciderOfDecidedBy('aws')).toBe('forced');
    expect(deciderOfDecidedBy('governance')).toBe('elective');
    expect(deciderOfDecidedBy(undefined)).toBe('unknown');
    expect(deciderOfDecidedBy(null)).toBe('unknown');
  });

  it('a retrospective before-snapshot is disclosed on === false only', () => {
    expect(retrospectiveNote(rec({ before_precedes_change: false }))).toContain('POST-change');
    expect(retrospectiveNote(rec({ before_precedes_change: false }))).toContain('not as evidence');
    // null = not measured, and an absent field is not a finding. Neither may raise it.
    expect(retrospectiveNote(rec({ before_precedes_change: null }))).toBeNull();
    expect(retrospectiveNote(rec({ before_precedes_change: true }))).toBeNull();
    expect(retrospectiveNote(rec())).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 4c. THE SUCCESSOR LEGS — the method travels with the verdict
// ════════════════════════════════════════════════════════════════════════════════

describe('the three verification legs are carried verbatim', () => {
  const verification = {
    successor_model_id: 'claude-sonnet-4-5',
    verdict: 'failed' as const,
    verified_at: '2026-11-04T10:00:00Z',
    active: 'fail' as const,
    evaluated: 'pass' as const,
    approved: 'unknown' as const,
    evidence: [
      'active: lifecycle LEGACY, eol 2027-04-08 (catalog read answered, 124 models)',
      'evaluated: 3 of 3 jobs COMPLETED',
      'approved: decision store did not answer (0 of 0 read)',
    ],
  };

  it('every leg and every evidence line reaches the verdict detail', () => {
    const view = successorView({
      successor_model_id: 'claude-sonnet-4-5',
      successor_verified: false,
      successor_verification: verification,
    });
    expect(view.state).toBe('failed');
    for (const line of verification.evidence) expect(view.detail).toContain(line);
    expect(view.detail).toContain('ACTIVE: fail');
    expect(view.detail).toContain('evaluated: pass');
    expect(view.detail).toContain('approved: unknown');
    expect(view.detail).toContain('2026-11-04T10:00:00Z');
    // The denominators came with the numbers rather than being paraphrased away.
    expect(view.detail).toContain('0 of 0 read');
    // And the leg wording says what an `unknown` leg means.
    expect(view.detail).toContain('not a failure');
  });

  it('the legs travel on the NULL arm too, where they say WHICH leg was unread', () => {
    const view = successorView({
      successor_model_id: 'claude-opus-4-1',
      successor_verified: null,
      successor_verification: { ...verification, verdict: 'unknown', active: 'unknown' },
    });
    expect(view.state).toBe('unverified');
    expect(view.detail).toContain('ACTIVE: unknown');
    expect(view.detail).toContain('DID NOT RUN');
  });

  it('a row with no verification still gets its verdict wording and no leg line', () => {
    const view = successorView({ successor_model_id: 'x', successor_verified: null });
    expect(view.state).toBe('unverified');
    expect(view.detail).toContain('DID NOT RUN');
    expect(view.detail).not.toContain('Legs at');
    expect(successorLegLines(null)).toEqual([]);
    expect(successorLegLines(undefined)).toEqual([]);
  });

  it('a verification with no verified_at says so rather than printing a blank instant', () => {
    expect(successorLegLines({ ...verification, verified_at: null })[0]).toContain(NOT_RECORDED);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 5. TIME — an unparseable timestamp is not 1 January 1970
// ════════════════════════════════════════════════════════════════════════════════

describe('timestamps', () => {
  it('a missing or unparseable occurred_at is NOT RECORDED, never an epoch date', () => {
    for (const bad of [null, undefined, '', 'yesterday', 'not-a-date']) {
      expect(occurredMs(bad), String(bad)).toBeNull();
      expect(dayOf(bad), String(bad)).toBe(NOT_RECORDED);
      expect(dayOf(bad), String(bad)).not.toBe('1970-01-01');
      expect(timeOf(bad), String(bad)).toBe('');
    }
    expect(dayOf('2026-10-24T09:05:00Z')).toBe('2026-10-24');
    expect(timeOf('2026-10-24T09:05:00Z')).toBe('09:05Z');
  });

  it('newest first, and an unparseable row sorts LAST rather than to 1970', () => {
    const rows = [
      rec({ change_id: 'old', occurred_at: '2026-01-01T00:00:00Z' }),
      rec({ change_id: 'broken', occurred_at: 'garbage' }),
      rec({ change_id: 'new', occurred_at: '2026-11-01T00:00:00Z' }),
      rec({ change_id: 'mid', occurred_at: '2026-06-01T00:00:00Z' }),
    ];
    expect(sortByOccurredDesc(rows).map((r) => r.change_id))
      .toEqual(['new', 'mid', 'old', 'broken']);
    // And the input is not mutated — the caller's array order is its own.
    expect(rows.map((r) => r.change_id)).toEqual(['old', 'broken', 'new', 'mid']);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 6. TRUNCATION — slice plus `Showing n of m`, never a "show more"
// ════════════════════════════════════════════════════════════════════════════════

describe('truncation', () => {
  // THE FIXTURE CROSSES THE CAP IN BOTH DIRECTIONS.
  const many = Array.from({ length: TIMELINE_CAP + 5 }, (_, i) =>
    rec({ change_id: `c${i}`, occurred_at: `2026-10-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z` }));
  const few = [rec(), rec(), rec()];

  it('above the cap: sliced, counted, and the onward path is named', () => {
    const v = visibleRows(many, FILTER_ALL);
    expect(v.shown).toBe(TIMELINE_CAP);
    expect(v.matched).toBe(TIMELINE_CAP + 5);
    expect(v.hidden).toBe(5);
    expect(v.capped).toBe(true);
    expect(v.summary).toContain(`Showing ${TIMELINE_CAP} of ${TIMELINE_CAP + 5}`);
    expect(v.summary).toContain(`beyond the ${TIMELINE_CAP}-row cap`);
    expect(v.summary).toContain('narrow with a filter');
  });

  it('below the cap: nothing hidden and no cap sentence', () => {
    const v = visibleRows(few, FILTER_ALL);
    expect(v.shown).toBe(3);
    expect(v.hidden).toBe(0);
    expect(v.capped).toBe(false);
    expect(v.summary).toBe('Showing 3 of 3 changes');
    expect(v.summary).not.toContain('cap');
  });

  it('a narrowed filter still publishes the whole register as a denominator', () => {
    const mixed = [
      rec({ change_type: 'aws_end_of_life' }),
      rec({ change_type: 'approved' }),
      rec({ change_type: 'approved' }),
    ];
    const v = visibleRows(mixed, { kind: 'decider', decider: 'forced' });
    expect(v.shown).toBe(1);
    expect(v.matched).toBe(1);
    expect(v.total).toBe(3);
    expect(v.summary).toContain('Showing 1 of 1 matching');
    expect(v.summary).toContain('3 recorded in total');
  });

  it('the visible rows are the NEWEST, not the first the backend happened to send', () => {
    const v = visibleRows(many, FILTER_ALL);
    const shownIds = new Set(v.rows.map((r) => r.change_id));
    const dropped = many.filter((r) => !shownIds.has(r.change_id));
    const newestDropped = Math.max(...dropped.map((r) => occurredMs(r.occurred_at) ?? 0));
    const oldestShown = Math.min(...v.rows.map((r) => occurredMs(r.occurred_at) ?? 0));
    expect(oldestShown).toBeGreaterThanOrEqual(newestDropped);
  });

  it('there is no "show more" on this surface', () => {
    expect(TIMELINE).not.toMatch(/showAll|showMore|Show more|See all/);
    // ...and no inner scroll standing in for one.
    expect(TIMELINE).not.toMatch(/overflow-y-(auto|scroll)/);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 7. TOTALS AND FILTERS
// ════════════════════════════════════════════════════════════════════════════════

describe('totals and filters', () => {
  const rows = [
    rec({ change_type: 'aws_end_of_life', model_id: 'm-a' }),
    rec({ change_type: 'aws_end_of_life', model_id: 'm-b' }),
    rec({ change_type: 'approved', model_id: 'm-a' }),
    rec({ change_type: 'migrated', model_id: 'm-a' }),
    rec({ change_type: 'tombstoned_by_policy', model_id: 'm-c' }),
  ];

  it('the three decider buckets partition the register exactly', () => {
    const t = changeTotals(rows);
    expect(t.total).toBe(5);
    expect(t.forced).toBe(2);
    expect(t.elective).toBe(2);
    expect(t.unrecognised).toBe(1);
    expect(t.forced + t.elective + t.unrecognised).toBe(t.total);
  });

  it('an empty register totals to zeros rather than throwing', () => {
    const t = changeTotals([]);
    expect(t.total).toBe(0);
    expect(t.forced).toBe(0);
    expect(t.elective).toBe(0);
    expect(t.unrecognised).toBe(0);
  });

  it('each filter kind selects what it says', () => {
    expect(applyFilter(rows, FILTER_ALL).length).toBe(5);
    expect(applyFilter(rows, { kind: 'decider', decider: 'forced' }).length).toBe(2);
    expect(applyFilter(rows, { kind: 'decider', decider: 'elective' }).length).toBe(2);
    expect(applyFilter(rows, { kind: 'decider', decider: 'unknown' }).length).toBe(1);
    expect(applyFilter(rows, { kind: 'type', type: 'approved' }).length).toBe(1);
    expect(applyFilter(rows, { kind: 'type', type: 'tombstoned_by_policy' }).length).toBe(1);
    expect(applyFilter(rows, { kind: 'model', modelId: 'm-a' }).length).toBe(3);
    expect(applyFilter(rows, { kind: 'model', modelId: 'nope' }).length).toBe(0);
    expect(matchesFilter(rows[0], { kind: 'type', type: 'approved' })).toBe(false);
  });

  it('sameFilter compares the payload, not just the kind', () => {
    expect(sameFilter(FILTER_ALL, { kind: 'all' })).toBe(true);
    expect(sameFilter({ kind: 'type', type: 'approved' }, { kind: 'type', type: 'approved' })).toBe(true);
    expect(sameFilter({ kind: 'type', type: 'approved' }, { kind: 'type', type: 'migrated' })).toBe(false);
    expect(sameFilter({ kind: 'decider', decider: 'forced' }, { kind: 'decider', decider: 'elective' })).toBe(false);
    expect(sameFilter({ kind: 'model', modelId: 'm-a' }, { kind: 'model', modelId: 'm-b' })).toBe(false);
    expect(sameFilter(FILTER_ALL, { kind: 'type', type: 'approved' })).toBe(false);
  });

  it('the chips offer the forced/elective split first and surface unknown tokens', () => {
    const chips = filterChips(rows);
    const labels = chips.map((c) => c.label);
    expect(labels[0]).toBe('All (5)');
    expect(labels[1]).toBe('AWS-forced (2)');
    expect(labels[2]).toBe('Our decisions (2)');
    expect(labels[3]).toBe('Unrecognised (1)');
    // One chip per type PRESENT, and the unknown token is discoverable by its raw name.
    expect(labels.some((l) => l.startsWith('AWS end of life (2)'))).toBe(true);
    expect(labels.some((l) => l.startsWith('Approved (1)'))).toBe(true);
    expect(labels.some((l) => l.includes('tombstoned_by_policy'))).toBe(true);
    // ...and NOT one per absent type.
    expect(labels.some((l) => l.startsWith('Threshold changed'))).toBe(false);
    for (const c of chips) expect(c.detail.length, c.label).toBeGreaterThan(20);
  });

  it('the unrecognised chip disappears when there is nothing unrecognised', () => {
    const clean = [rec({ change_type: 'approved' }), rec({ change_type: 'aws_end_of_life' })];
    expect(filterChips(clean).map((c) => c.label).some((l) => l.startsWith('Unrecognised'))).toBe(false);
  });

  it('the model chip appears only when a row actually matches the selected model', () => {
    // The pill selects from the mock MODELS registry; `model_id` here is a backend id. A
    // chip that matched nothing would read as a filter that hides everything.
    expect(filterChips(rows, 'm-a').map((c) => c.label).some((l) => l.startsWith('m-a (3)'))).toBe(true);
    expect(filterChips(rows, 'gpt-nope').map((c) => c.filter.kind).includes('model')).toBe(false);
    expect(filterChips(rows, null).map((c) => c.filter.kind).includes('model')).toBe(false);
    expect(filterChips(rows, '').map((c) => c.filter.kind).includes('model')).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 8. SNAPSHOTS — "not captured" is not "nothing changed"
// ════════════════════════════════════════════════════════════════════════════════

describe('before / after snapshots', () => {
  it('neither snapshot recorded is ABSENT, and says what it does not prove', () => {
    const d = stateDiff(null, null);
    expect(d.kind).toBe('absent');
    expect(d.fields).toEqual([]);
    expect(d.note).toContain('UNKNOWN');
    expect(d.note).toContain('not the same as nothing having moved');
  });

  it('two identical snapshots are IDENTICAL, which is a different claim', () => {
    const d = stateDiff({ status: 'ACTIVE' }, { status: 'ACTIVE' });
    expect(d.kind).toBe('identical');
    expect(d.kind).not.toBe('absent');
    expect(d.fields.length).toBe(1);
    expect(d.fields[0].changed).toBe(false);
    expect(d.note).not.toBe(stateDiff(null, null).note);
    expect(d.note).toContain('Fields outside the snapshot may still have');
  });

  it('a real change lists the fields that moved and the ones that did not', () => {
    const d = stateDiff(
      { status: 'ACTIVE', approver: 'alice', tier: 2 },
      { status: 'DECOMMISSIONED', approver: 'alice', tier: 2 },
    );
    expect(d.kind).toBe('changed');
    expect(d.fields.map((f) => f.field)).toEqual(['approver', 'status', 'tier']);
    expect(d.fields.filter((f) => f.changed).map((f) => f.field)).toEqual(['status']);
    expect(d.note).toBe('1 of 3 captured fields moved.');
  });

  it('one-sided snapshots are their own kinds, and the missing side reads NOT RECORDED', () => {
    const after = stateDiff(null, { status: 'ACTIVE' });
    expect(after.kind).toBe('after-only');
    expect(after.fields[0].before).toBe(NOT_RECORDED);
    const before = stateDiff({ status: 'ACTIVE' }, null);
    expect(before.kind).toBe('before-only');
    expect(before.fields[0].after).toBe(NOT_RECORDED);
    expect(new Set([after.kind, before.kind, stateDiff(null, null).kind]).size).toBe(3);
  });

  it('a null field value reads NOT RECORDED, and a false or zero reads as itself', () => {
    const d = stateDiff({ a: null, b: false, c: 0, d: '' }, { a: 1, b: false, c: 0, d: '' });
    const byField = Object.fromEntries(d.fields.map((f) => [f.field, f]));
    expect(byField.a.before).toBe(NOT_RECORDED);
    expect(byField.b.before).toBe('false');
    expect(byField.c.before).toBe('0');
    expect(byField.d.before).toBe('""');
    // Only `a` moved: a false and a 0 that did not change must not be reported as changes.
    expect(d.fields.filter((f) => f.changed).map((f) => f.field)).toEqual(['a']);
  });

  it('a non-object snapshot is treated as absent rather than crashing the row', () => {
    expect(stateDiff('oops', 12).kind).toBe('absent');
    expect(stateDiff([1, 2], null).kind).toBe('absent');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 9. LINKAGE — an absent cross-reference is rendered, not dropped
// ════════════════════════════════════════════════════════════════════════════════

describe('cross-references', () => {
  it('all four links are returned whether present or not', () => {
    const chips = linkChips(rec({ justified_by_job: 'job-7', approval_decision_id: null }));
    expect(chips.map((c) => c.label)).toEqual(['eval job', 'approval', 'audit event', 'rollback to']);
    expect(chips[0].present).toBe(true);
    expect(chips[0].value).toBe('job-7');
    expect(chips[1].present).toBe(false);
    expect(chips[1].value).toBe(NOT_RECORDED);
  });

  it('the eval-job absence names its consequence', () => {
    const chips = linkChips(rec());
    expect(chips[0].detail).toContain('an approval nobody measured');
    expect(chips[3].detail).toContain('does not mean the change is irreversible');
  });

  it('an empty string is absent, not a link to ""', () => {
    expect(linkChips(rec({ audit_event_id: '' }))[2].present).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 10. THE SURFACE — the shorthands that would undo the rules above
// ════════════════════════════════════════════════════════════════════════════════

describe('the rendered surface', () => {
  it('the derive compares successor_verified by identity, never by truthiness', () => {
    expect(DERIVE).toContain('row.successor_verified === true');
    expect(DERIVE).toContain('row.successor_verified === false');
    // The two collapsing forms, neither of which may appear.
    expect(DERIVE).not.toMatch(/successor_verified\s*\?/);
    expect(DERIVE).not.toMatch(/successor_verified\s*\?\?/);
    expect(DERIVE).not.toMatch(/!row\.successor_verified/);
    expect(DERIVE).not.toMatch(/successor_verified\s*\|\|/);
  });

  it('the surface branches on the four read arms separately', () => {
    for (const arm of ['reading', 'failed', 'empty', 'rows']) {
      expect(TIMELINE, arm).toContain(`read.kind === '${arm}'`);
    }
    // The empty arm uses the house card; the failed arm is dashed and amber. Sharing one
    // block would be the defect.
    expect(TIMELINE).toContain('border-2 border-dashed border-amber-300');
    expect(TIMELINE).toContain('MEASURED_EMPTY');
  });

  it('the banner is raised by the FAILED count and never by the unverified one', () => {
    expect(TIMELINE).toContain('totals.successorFailed > 0');
    expect(TIMELINE).not.toContain('totals.successorUnverified > 0');
    // ...and the unverified count is still SHOWN, in the banner's own body, so the weaker
    // claim is not deleted in the course of making the strong one loud.
    expect(TIMELINE).toContain('totals.successorUnverified');
  });

  it('the read is settled, not swallowed, so a 404 is classified', () => {
    expect(TIMELINE).toContain('settleRead(');
    expect(TIMELINE).not.toMatch(/\.catch\(\(\) =>/);
    expect(TIMELINE).toContain('governModelChangesApi.list');
  });

  it('the three disclosures the backend publishes are all rendered', () => {
    // A floor shown as a total, a contradiction hidden in a tooltip, or a retrospective
    // snapshot presented as evidence would each be a quiet fabrication.
    expect(TIMELINE).toContain('read.floorNote !== null');
    expect(TIMELINE).toContain('counts are a floor');
    expect(TIMELINE).toContain('disagreement !== null');
    expect(TIMELINE).toContain('deciderDisagreement(row)');
    expect(TIMELINE).toContain('retrospective !== null');
    expect(TIMELINE).toContain('retrospectiveNote(row)');
    expect(TIMELINE).toContain('row.state_capture_note');
    // The store's own denominator reaches the summary line.
    expect(TIMELINE).toContain('read.storedTotal');
  });

  it('the canonical model id stays on screen even when a display name exists', () => {
    expect(TIMELINE).toContain('row.display_name || row.model_id');
    expect(TIMELINE).toMatch(/row\.display_name &&[\s\S]{0,200}\{row\.model_id\}/);
  });

  it('provenance goes through ProvenanceBadge rather than a hand-rolled ternary', () => {
    expect(TIMELINE).toContain('<ProvenanceBadge');
    expect(TIMELINE).toContain('loading={read.kind === \'reading\'}');
    expect(TIMELINE).toContain('live={read.live}');
  });

  it('the row renders all four forced-vs-elective signals', () => {
    // rail + fill from the derive, the icon, the decider words, and the statement.
    expect(TIMELINE).toContain('visual.rowClass');
    expect(TIMELINE).toContain('name={visual.icon}');
    expect(TIMELINE).toContain('{visual.deciderLabel}');
    expect(TIMELINE).toContain('title={visual.deciderDetail}');
    // The legend states the distinction once at the top as well.
    expect(TIMELINE).toContain('function DeciderLegend(');
    expect(TIMELINE).toContain('AWS decided — a deadline, not a choice');
    expect(TIMELINE).toContain('We decided — reversible here');
  });

  it('the house card shell is the normative one, and rounded-2xl is not used', () => {
    expect(TIMELINE).toContain("const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm'");
    expect(TIMELINE).not.toContain('rounded-2xl');
  });

  it('no emoji, and the icons come from the Icon component', () => {
    expect(TIMELINE).toContain("from '../icons'");
    // eslint-disable-next-line no-control-regex
    expect(TIMELINE).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  });

  it('zero paragraphs, which is also pinned by the module prose ratchet', () => {
    expect((TIMELINE.match(/<p[ >]/g) ?? []).length).toBe(0);
    expect((DERIVE.match(/<p[ >]/g) ?? []).length).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 11. THE WIRING — Evidence > Change record
// ════════════════════════════════════════════════════════════════════════════════

describe('the sub-tab is registered the way the house registers sub-tabs', () => {
  it('changes is an evidence sub-tab id and round-trips through the url', () => {
    expect(EVIDENCE_SUB_TABS as readonly string[]).toContain('changes');
    expect(isEvidenceSubTabId('changes')).toBe(true);
    expect(evidenceSubTabParam('changes')).toBe('changes');
    expect(resolveEvidenceSubTab('changes')).toBe('changes');
    // It is NOT the default, so no existing inbound link is re-pointed at it.
    expect(EVIDENCE_SUB_TAB_DEFAULT).not.toBe('changes');
    expect(resolveEvidenceSubTab(null)).toBe(EVIDENCE_SUB_TAB_DEFAULT);
    // ...and it does not answer for another namespace's token.
    expect(isEvidenceSubTabId('monitoring')).toBe(false);
  });

  it('the strip has a button and the panel has an arm, so neither is orphaned', () => {
    expect(SHELL).toContain("onClick={() => onSubTabChange('changes')}");
    expect(SHELL).toContain('controls="panel-changes"');
    expect(SHELL).toMatch(/subTab === 'changes' &&[\s\S]{0,200}<ModelChangeTimeline/);
    // Mounted exactly once, and lazily like every other route-level child here.
    expect(SHELL.split('<ModelChangeTimeline').length - 1).toBe(1);
    expect(SHELL).toContain("lazy(() => import('./changes/ModelChangeTimeline'))");
  });

  it('the selected model is passed as a filter scope, not as a scoped read', () => {
    expect(SHELL).toContain('scopeModelId={modelId}');
    expect(TIMELINE).toContain('scopeModelId');
    // The request itself carries no model id: scoping it would empty the register
    // whenever the pill's population and the wire's ids disagree.
    expect(TIMELINE).not.toMatch(/list\(\{[^}]*modelId/);
  });
});
